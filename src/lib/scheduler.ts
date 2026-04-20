// ════════════════════════════════════════════════════════════════
//  Market-data scheduler
//
//  Orchestrates periodic refreshes of the canonical watchlist
//  through MarketDataProvider. It is the ONLY thing in the system
//  that should wake up on a clock to pull quotes — everything else
//  reads from the cache or the provider on demand.
//
//  Schedule (IST — cron runs in Asia/Kolkata tz):
//    09:20               pre-open warmup (1 pull for every symbol)
//    09:30 → 15:30 @ 10m intraday refresh loop
//    15:35               post-close sync (persist latest close)
//
//  Each run logs:
//    { processed, succeeded, failed, bySource, stale, elapsedMs }
// ════════════════════════════════════════════════════════════════

import cron, { ScheduledTask } from 'node-cron';
import { logger } from '@/lib/logger';
import MarketDataProvider from '@/providers/MarketDataProvider';
import { persistSnapshot } from '@/services/LiveQuoteService';
import type { ProviderSource } from '@/types/market';

const log = logger.child({ component: 'marketScheduler' });

// Default watchlist — the scheduler shouldn't hardcode the universe.
// Override via env (comma-separated) or by calling configureWatchlist
// from the app bootstrap once you've loaded NIFTY 500 from DB.
const DEFAULT_WATCHLIST = (process.env.SCHEDULER_WATCHLIST ??
  'RELIANCE,TCS,HDFCBANK,INFY,ICICIBANK,SBIN,HINDUNILVR,ITC,LT,KOTAKBANK')
  .split(',').map(s => s.trim()).filter(Boolean);

let watchlist: string[] = DEFAULT_WATCHLIST;

export function configureWatchlist(symbols: string[]): void {
  watchlist = [...new Set(symbols.map(s => s.trim().toUpperCase()).filter(Boolean))];
  log.info('watchlist updated', { count: watchlist.length });
}

// ── Core pass ───────────────────────────────────────────────────────

interface RunReport {
  label: string;
  processed: number;
  succeeded: number;
  failed: number;
  stale: number;
  bySource: Record<ProviderSource, number>;
  elapsedMs: number;
}

async function runPass(label: string): Promise<RunReport> {
  const start = Date.now();
  const bySource: Record<ProviderSource, number> = { indian: 0, cache: 0, yahoo: 0, db: 0 };
  let succeeded = 0, failed = 0, stale = 0;

  // Parallelism bounded to keep us well under IndianAPI rate limits.
  const CONCURRENCY = 4;
  const queue = [...watchlist];

  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      const sym = queue.shift();
      if (!sym) return;
      try {
        const resp = await MarketDataProvider.getLiveSnapshot(sym);
        bySource[resp.source] += 1;
        if (resp.data_quality === 'stale') stale += 1;
        succeeded += 1;

        // Persist to Postgres (and MySQL if dual-write is configured).
        // Wrapped in its own try so a DB hiccup doesn't stop the read
        // side — the snapshot already went to the in-proc cache.
        try {
          await persistSnapshot(resp);
        } catch (persistErr) {
          log.warn('scheduler persist failed', {
            symbol: resp.data.symbol,
            source: resp.source,
            quality: resp.data_quality,
            error: persistErr instanceof Error ? persistErr.message : String(persistErr),
          });
        }
      } catch (err) {
        failed += 1;
        log.warn('scheduler quote failed', {
          symbol: sym,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  await Promise.all(workers);

  const report: RunReport = {
    label,
    processed: watchlist.length,
    succeeded,
    failed,
    stale,
    bySource,
    elapsedMs: Date.now() - start,
  };
  log.info('scheduler pass complete', report);
  return report;
}

// ── Cron registration ───────────────────────────────────────────────

const IST = 'Asia/Kolkata';
const tasks: ScheduledTask[] = [];

export function startScheduler(): void {
  if (tasks.length > 0) {
    log.warn('scheduler already started — ignoring duplicate start');
    return;
  }

  // 09:20 IST — pre-open warmup (populate cache before UI opens)
  tasks.push(cron.schedule('20 9 * * 1-5', () => { void runPass('warmup'); }, { timezone: IST }));

  // Every 10 min from 09:30 to 15:30 IST, Mon-Fri.
  // Cron fields: min hour * * dow → "*/10 9-15 * * 1-5" overshoots
  // the close, so we gate inside the handler as well.
  tasks.push(
    cron.schedule('*/10 9-15 * * 1-5', () => {
      const now = new Date(new Date().toLocaleString('en-US', { timeZone: IST }));
      const hm = now.getHours() * 60 + now.getMinutes();
      if (hm < 9 * 60 + 30 || hm > 15 * 60 + 30) return;
      void runPass('intraday');
    }, { timezone: IST }),
  );

  // 15:35 IST — post-close sync
  tasks.push(cron.schedule('35 15 * * 1-5', () => { void runPass('post-close'); }, { timezone: IST }));

  log.info('scheduler started', {
    timezone: IST,
    watchlist: watchlist.length,
    cronJobs: tasks.length,
  });
}

export function stopScheduler(): void {
  for (const t of tasks) t.stop();
  tasks.length = 0;
  log.info('scheduler stopped');
}

// One-shot manual trigger — exposed for ops endpoints and tests.
export { runPass as runSchedulerPassOnce };
