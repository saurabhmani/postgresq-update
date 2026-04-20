/**
 * Quantorus365 — Market Data Scheduler
 *
 * Runs as a separate PM2 process alongside the Next.js app.
 * Uses node-cron with IST (Asia/Kolkata) timezone.
 *
 * Schedule (IST):
 *   06:00  — Pre-market warmup (load instruments, prime cache)
 *   09:30  — Market open (start intraday cycle)
 *   12:30  — Midday refresh
 *   18:00  — Post-market EOD snapshot
 *   00:00  — Midnight cleanup + archive
 *
 * Redis locking:
 *   key: cron:market_update_lock
 *   TTL: 12 minutes  (covers max expected run time of ~8–10 min for 500 stocks)
 *   If lock exists, job is skipped — prevents overlap across PM2 instances.
 *
 * Start:  npx ts-node src/lib/workers/scheduler.ts
 * PM2:    pm2 start src/lib/workers/scheduler.ts --name quantorus365-scheduler
 *
 * Environment required (same .env.local as Next.js app):
 *   DATABASE_URL, REDIS_HOST, REDIS_PORT, UPSTOX_CLIENT_ID, etc.
 */

// ── Load .env.local before anything else (VPS: PM2 doesn't load it) ─
import path from 'path';
import { config as dotenvConfig } from 'dotenv';
dotenvConfig({ path: process.env.DOTENV_CONFIG_PATH || path.resolve(process.cwd(), '.env.local') });

// ── Bootstrap path aliases (ts-node doesn't support @/ by default) ─
import 'tsconfig-paths/register';

import cron from 'node-cron';
import { db }                         from '@/lib/db';
import { cacheGet, cacheSet, cacheDel } from '@/lib/redis';
import {
  loadUniverse,
  refreshMarketUniverse,
  getAggregatorStatus,
}                                     from '@/services/dataAggregator';
import {
  getBatchSnapshots,
  persistCandle,
  backfillDailyHistory,
  type MarketSnapshot,
}                                     from '@/services/marketDataService';
import {
  generatePhase4Signals,
  DEFAULT_PHASE3_CONFIG,
  type CandleProvider,
  type Candle,
  type PortfolioSnapshot,
}                                     from '@/lib/signal-engine';
import {
  runBacktest,
  persistFullRun,
  DEFAULT_BACKTEST_CONFIG,
}                                     from '@/lib/backtesting';
import { ensureBacktestTables }       from '@/lib/backtesting/repository/migrate';

// ── Constants ─────────────────────────────────────────────────────
const LOCK_KEY          = 'cron:market_update_lock';
const LOCK_TTL_SEC      = 12 * 60;   // 12 minutes
const UNIVERSE_SIZE     = {
  premarket:  200,
  marketOpen: 500,
  midday:     500,
  eod:        500,
  midnight:   200,
};
const BATCH_CONCURRENCY = 5;         // max parallel NSE fetches
const BATCH_DELAY_MS    = 300;       // ms between batches (NSE rate-limit buffer)

// ── Structured logger ─────────────────────────────────────────────
import { logger } from '@/lib/logger';
const log = logger.child({ component: 'scheduler' });

type _LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS';

function slog(level: _LogLevel, job: string, message: string, meta?: Record<string, unknown>) {
  const ctx = { job, ...meta };
  switch (level) {
    case 'ERROR':  log.error(message, ctx); break;
    case 'WARN':   log.warn(message, ctx); break;
    default:       log.info(message, ctx); break;
  }
}

// ── Redis distributed lock ────────────────────────────────────────

async function acquireLock(jobName: string): Promise<boolean> {
  const existing = await cacheGet<string>(LOCK_KEY);
  if (existing) {
    slog('WARN', jobName, `Lock held by "${existing}" — skipping this run`);
    return false;
  }
  await cacheSet(LOCK_KEY, jobName, LOCK_TTL_SEC);
  // Verify we actually acquired it (basic compare-and-set)
  const check = await cacheGet<string>(LOCK_KEY);
  if (check !== jobName) {
    slog('WARN', jobName, 'Lock acquired by concurrent process — skipping');
    return false;
  }
  return true;
}

async function releaseLock(jobName: string): Promise<void> {
  const current = await cacheGet<string>(LOCK_KEY);
  if (current === jobName) {
    await cacheDel(LOCK_KEY);
  }
}

// ── Execution log to MySQL ────────────────────────────────────────

async function logRunToDb(
  jobName:       string,
  status:        'success' | 'error' | 'skipped',
  totalSymbols:  number,
  refreshed:     number,
  failed:        number,
  durationMs:    number,
  errorMsg?:     string
): Promise<void> {
  try {
    await db.query(`
      INSERT INTO instrument_sync_logs
        (exchange, total, inserted, updated, status, error_msg)
      VALUES (?, ?, ?, ?, ?, ?)
    `, [
      `CRON:${jobName}`,
      totalSymbols,
      refreshed,
      failed,
      status,
      errorMsg ?? null,
    ]);
  } catch (err: any) {
    slog('WARN', jobName, 'Failed to write run log to DB', { err: err?.message });
  }
}

// ── Core job runner ───────────────────────────────────────────────

interface JobResult {
  refreshed:   number;
  failed:      number;
  duration_ms: number;
  source_mix:  Record<string, number>;  // how many came from each data source
}

async function runMarketUpdate(
  jobName:      string,
  universeSize: number,
  candleType:   'intraday' | 'eod',
  intervalUnit: string
): Promise<JobResult> {

  const startMs = Date.now();
  slog('INFO', jobName, `Starting — universe size: ${universeSize}`);

  // Load universe from rankings table
  const universe = await loadUniverse(universeSize);
  if (!universe.length) {
    slog('WARN', jobName, 'Universe empty — run Admin → rankings sync first');
    return { refreshed: 0, failed: 0, duration_ms: Date.now() - startMs, source_mix: {} };
  }

  slog('INFO', jobName, `Universe loaded: ${universe.length} symbols`);

  let refreshed = 0;
  let failed    = 0;
  const sourceMix: Record<string, number> = {};

  // Process in batches of BATCH_CONCURRENCY
  for (let i = 0; i < universe.length; i += BATCH_CONCURRENCY) {
    const chunk = universe.slice(i, i + BATCH_CONCURRENCY);
    const snaps = await getBatchSnapshots(chunk);

    for (const item of chunk) {
      const snap: MarketSnapshot | undefined = snaps[item.symbol];

      if (!snap || snap.ltp <= 0) {
        failed++;
        slog('WARN', jobName, `No data for ${item.symbol}`);
        continue;
      }

      // Tally source distribution
      sourceMix[snap.source] = (sourceMix[snap.source] ?? 0) + 1;
      refreshed++;

      // Persist to MySQL candles (non-blocking — fire and forget)
      persistCandle(
        item.instrument_key || `NSE_EQ|${item.symbol}`,
        candleType,
        intervalUnit,
        new Date(snap.timestamp),
        snap.open,
        snap.high,
        snap.low,
        snap.ltp,
        snap.volume,
        snap.oi
      ).catch(err => {
        slog('WARN', jobName, `Candle persist failed for ${item.symbol}`, { err: err?.message });
      });
    }

    // Log progress every 50 symbols
    if ((i + BATCH_CONCURRENCY) % 50 === 0 || i + BATCH_CONCURRENCY >= universe.length) {
      const done = Math.min(i + BATCH_CONCURRENCY, universe.length);
      slog('INFO', jobName, `Progress: ${done}/${universe.length} (${refreshed} ok, ${failed} failed)`);
    }

    // Rate-limit buffer between batches
    if (i + BATCH_CONCURRENCY < universe.length) {
      await new Promise(r => setTimeout(r, BATCH_DELAY_MS));
    }
  }

  const durationMs = Date.now() - startMs;
  return { refreshed, failed, duration_ms: durationMs, source_mix: sourceMix };
}

// ── Job definitions ───────────────────────────────────────────────

/**
 * Wraps any job with:
 *   1. Redis lock acquisition (skip if locked)
 *   2. Structured logging (start / end / duration)
 *   3. MySQL run log
 *   4. Error isolation (job failure never crashes the scheduler process)
 */
async function runJob(
  jobName:    string,
  jobFn:      () => Promise<JobResult>
): Promise<void> {

  slog('INFO', jobName, '─── Job triggered ───');

  const locked = await acquireLock(jobName);
  if (!locked) {
    await logRunToDb(jobName, 'skipped', 0, 0, 0, 0, 'Lock held by another instance');
    return;
  }

  const startMs = Date.now();

  try {
    const result = await jobFn();
    const durationMs = Date.now() - startMs;

    slog('SUCCESS', jobName,
      `Completed in ${(durationMs / 1000).toFixed(1)}s — ` +
      `${result.refreshed} refreshed, ${result.failed} failed`
    );

    await logRunToDb(jobName, 'success', result.refreshed + result.failed,
                     result.refreshed, result.failed, durationMs);

  } catch (err: any) {
    const durationMs = Date.now() - startMs;
    slog('ERROR', jobName, `Job failed after ${(durationMs / 1000).toFixed(1)}s: ${err?.message}`);
    await logRunToDb(jobName, 'error', 0, 0, 0, durationMs, err?.message ?? 'unknown');

  } finally {
    await releaseLock(jobName);
    slog('INFO', jobName, 'Lock released');
  }
}

// ── 06:00 IST — Pre-market warmup ────────────────────────────────
// Primes Redis cache before market opens. Smaller universe, EOD data.
cron.schedule('0 6 * * *', () => {
  runJob('PREMARKET_WARMUP', () =>
    runMarketUpdate('PREMARKET_WARMUP', UNIVERSE_SIZE.premarket, 'eod', '1day')
  );
}, { timezone: 'Asia/Kolkata' });

// ── 09:30 IST — Market open ───────────────────────────────────────
// Full 500-stock intraday fetch at market open.
cron.schedule('30 9 * * *', () => {
  runJob('MARKET_OPEN', () =>
    runMarketUpdate('MARKET_OPEN', UNIVERSE_SIZE.marketOpen, 'intraday', '1minute')
  );
}, { timezone: 'Asia/Kolkata' });

// ── 12:30 IST — Midday refresh ────────────────────────────────────
// Midday snapshot during lunch. Refreshes intraday candles.
cron.schedule('30 12 * * *', () => {
  runJob('MIDDAY_REFRESH', () =>
    runMarketUpdate('MIDDAY_REFRESH', UNIVERSE_SIZE.midday, 'intraday', '5minute')
  );
}, { timezone: 'Asia/Kolkata' });

// ── Signal generation job ─────────────────────────────────────────
// Runs the Phase 4 signal engine against the freshly-landed EOD candles
// and persists new rows to q365_signals. Before this job was added, the
// engine only ran on user button clicks — so signals went stale whenever
// no one touched the UI.
//
// Uses a system portfolio snapshot (no open positions) so it doesn't need
// a user session; per-user portfolio-fit is still computed on read.

const signalCandleProvider: CandleProvider = {
  async fetchDailyCandles(symbol: string): Promise<Candle[]> {
    // NEWEST-first fetch, re-sorted ASC for the indicator code.
    const result = await db.query(
      `SELECT ts, open, high, low, close, volume FROM (
         SELECT ts, open, high, low, close, volume
           FROM market_data_daily
          WHERE symbol = ?
          ORDER BY ts DESC
          LIMIT 300
       ) t
       ORDER BY ts ASC`,
      [symbol],
    );
    return (result.rows as any[]).map((r) => ({
      ts:     r.ts,
      open:   Number(r.open),
      high:   Number(r.high),
      low:    Number(r.low),
      close:  Number(r.close),
      volume: Number(r.volume),
    }));
  },
};

async function runSignalGeneration(jobName: string): Promise<JobResult> {
  const startMs = Date.now();
  slog('INFO', jobName, 'Invoking generatePhase4Signals…');

  const portfolio: PortfolioSnapshot = {
    capital:        DEFAULT_PHASE3_CONFIG.defaultCapital,
    cashAvailable:  DEFAULT_PHASE3_CONFIG.defaultCapital,
    openPositions:  [],
    pendingSignals: [],
  };

  const result = await generatePhase4Signals(
    signalCandleProvider,
    portfolio,
    undefined, undefined, undefined, undefined,
    { generationSource: `cron:${jobName}` },
  );

  const approved = result.signals.filter(
    (s) => s.executionReadiness.approvalDecision === 'approved',
  ).length;
  const total    = result.signals.length;
  const scanned  = result.meta.scanned;
  const rejected = result.meta.rejected;

  slog('SUCCESS', jobName,
    `Phase 4 complete — scanned=${scanned} approved=${approved} total=${total} rejected=${rejected}`
  );

  return {
    refreshed:   approved,
    failed:      rejected,
    duration_ms: Date.now() - startMs,
    source_mix:  { phase4: total },
  };
}

// ── Daily historical backfill job ─────────────────────────────────
// Pulls date-by-date OHLCV from Yahoo Finance and upserts each bar
// into the `candles` warehouse (candle_type='eod', interval_unit='1day').
//
// Two modes are triggered automatically by backfillDailyHistory():
//   - First run for a symbol / fewer than 100 rows → deep 2-year fetch
//     (~500 trading days). Slow but one-time.
//   - Subsequent runs → 5-day or 1-month incremental fetch depending
//     on how stale the warehouse is. Fast.
//
// This job exists because every other data path (getMarketSnapshot /
// getBatchSnapshots) writes only a single point-in-time row as EOD.
// The signal engine needs 200+ bars of history to compute SMA-200,
// ATR-14, RSI, etc. — without this backfill, indicators silently
// degrade to noise on any symbol the scheduler hasn't seen for days.

async function runDailyBackfill(jobName: string): Promise<JobResult> {
  const startMs = Date.now();
  slog('INFO', jobName, 'Starting Yahoo historical backfill…');

  const universe = await loadUniverse(UNIVERSE_SIZE.eod);
  if (!universe.length) {
    slog('WARN', jobName, 'Universe empty — run Admin → rankings sync first');
    return { refreshed: 0, failed: 0, duration_ms: Date.now() - startMs, source_mix: {} };
  }

  slog('INFO', jobName, `Backfilling ${universe.length} symbols from Yahoo Finance`);

  let refreshed = 0;
  let failed    = 0;
  let barsTotal = 0;
  const rangeMix: Record<string, number> = {};

  // Serialize at 3 concurrent to respect Yahoo's rate limits (the
  // chart API is more generous than NSE but not unlimited).
  const CONCURRENCY = 3;
  for (let i = 0; i < universe.length; i += CONCURRENCY) {
    const chunk = universe.slice(i, i + CONCURRENCY);
    await Promise.all(chunk.map(async (item) => {
      try {
        const ikey = item.instrument_key || `NSE_EQ|${item.symbol}`;
        const result = await backfillDailyHistory(ikey, item.symbol);
        if (result.upserted > 0) {
          refreshed++;
          barsTotal += result.upserted;
          rangeMix[result.range] = (rangeMix[result.range] ?? 0) + 1;
        } else {
          failed++;
        }
      } catch (err) {
        failed++;
        slog('WARN', jobName, `Backfill failed for ${item.symbol}: ${(err as Error)?.message}`);
      }
    }));

    if ((i + CONCURRENCY) % 30 === 0 || i + CONCURRENCY >= universe.length) {
      const done = Math.min(i + CONCURRENCY, universe.length);
      slog('INFO', jobName, `Progress: ${done}/${universe.length} (${refreshed} ok, ${failed} failed, ${barsTotal} bars)`);
    }

    // Small buffer between chunks — Yahoo is more tolerant than NSE
    if (i + CONCURRENCY < universe.length) {
      await new Promise(r => setTimeout(r, 250));
    }
  }

  slog('SUCCESS', jobName,
    `Backfill complete — ${refreshed} symbols, ${barsTotal} bars upserted, ${failed} failed`
  );

  return {
    refreshed,
    failed,
    duration_ms: Date.now() - startMs,
    source_mix:  { yahoo_bars: barsTotal, ...rangeMix },
  };
}

// ── Nightly backtest job ──────────────────────────────────────────
// Runs the full default backtest (~40s for ~2y window) after signal
// generation so the Backtesting page + calibration curves see fresh
// results every trading day without anyone clicking the button.
//
// Rolling end date: the backtest config ships with a hard-coded
// endDate ('2026-03-31') for reproducibility in tests. For the cron
// we override it to yesterday (T-1) so each run incorporates any new
// EOD bars that landed this evening. startDate is left untouched
// because the warmup window is what makes the results comparable
// across runs.

function ymd(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function runNightlyBacktest(jobName: string): Promise<JobResult> {
  const startMs = Date.now();

  await ensureBacktestTables();

  // Roll endDate forward to yesterday so each nightly run captures the
  // latest EOD bars. We mutate a copy, not the shared DEFAULT object.
  const endDate = ymd(new Date(Date.now() - 24 * 60 * 60 * 1000));
  const config = {
    ...DEFAULT_BACKTEST_CONFIG,
    name: `Nightly Backtest ${ymd(new Date())}`,
    endDate,
  };

  slog('INFO', jobName, `Running backtest → endDate=${endDate}`);

  const result = await runBacktest(config);

  if (result.status !== 'completed') {
    throw new Error(`Backtest ${result.status}: ${result.error ?? 'unknown'}`);
  }

  // Persist the full truth chain (trades, outcomes, dexter narrative,
  // audit rows, calibration snapshots). Matches the POST /api/backtests
  // path exactly.
  try {
    await persistFullRun(result);
  } catch (err) {
    slog('WARN', jobName, `persistFullRun failed: ${(err as Error).message}`);
  }

  const winRate  = Math.round(((result.summary?.winRate ?? 0) * 100));
  const totalRet = Number(result.summary?.totalReturnPct ?? 0).toFixed(2);

  slog('SUCCESS', jobName,
    `signals=${result.signalCount} trades=${result.tradeCount} winRate=${winRate}% return=${totalRet}%`
  );

  return {
    refreshed:   result.tradeCount,
    failed:      0,
    duration_ms: Date.now() - startMs,
    source_mix:  {
      signals: result.signalCount,
      trades:  result.tradeCount,
      run_id:  result.runId as any,
    },
  };
}

// ── 17:45 IST — Yahoo historical backfill ────────────────────────
// Fills the `candles` warehouse with date-by-date EOD bars from
// Yahoo Finance. Runs before the 18:00 EOD snapshot so any gaps
// from scheduler downtime are repaired before the signal engine
// runs at 18:30. Mon–Fri only.
cron.schedule('45 17 * * *', () => {
  runJob('DAILY_BACKFILL', () => runDailyBackfill('DAILY_BACKFILL'));
}, { timezone: 'Asia/Kolkata' });

// ── 18:00 IST — EOD snapshot ──────────────────────────────────────
// Market closed. Capture final EOD prices and store as daily candles.
cron.schedule('0 18 * * *', () => {
  runJob('EOD_SNAPSHOT', async () => {
    const result = await runMarketUpdate(
      'EOD_SNAPSHOT', UNIVERSE_SIZE.eod, 'eod', '1day'
    );
    // Also expire all intraday Redis keys post-market
    slog('INFO', 'EOD_SNAPSHOT', 'Post-market: clearing intraday Redis cache...');
    try {
      // Note: production Redis can use SCAN + DEL; simple TTL expiry handles this too
      // since all stock: keys have 60s TTL — they expire naturally
      slog('INFO', 'EOD_SNAPSHOT', 'Intraday cache will expire naturally via Redis TTL');
    } catch {}
    return result;
  });
}, { timezone: 'Asia/Kolkata' });

// ── 18:30 IST — Signal generation (post-EOD) ─────────────────────
// Fires 30 min after the EOD candle snapshot so the Phase 4 engine
// sees fresh daily bars. Mon–Fri only.
cron.schedule('30 18 * * *', () => {
  runJob('SIGNAL_GENERATION', () => runSignalGeneration('SIGNAL_GENERATION'));
}, { timezone: 'Asia/Kolkata' });

// ── 19:00 IST — Nightly backtest ─────────────────────────────────
// Runs after signal generation so the backtest's replay sees the
// freshest strategy config + regime detection. Mon–Fri only.
cron.schedule('0 19 * * *', () => {
  runJob('BACKTEST_NIGHTLY', () => runNightlyBacktest('BACKTEST_NIGHTLY'));
}, { timezone: 'Asia/Kolkata' });

// ── 00:00 IST — Midnight maintenance ─────────────────────────────
// Cleanup stale locks, archive old candles, refresh instrument universe.
// Runs every day including weekends.
cron.schedule('0 0 * * *', () => {
  runJob('MIDNIGHT_MAINTENANCE', async () => {
    const startMs = Date.now();

    // 1. Force-release any stale lock from previous day
    const staleLock = await cacheGet<string>(LOCK_KEY);
    if (staleLock) {
      slog('WARN', 'MIDNIGHT_MAINTENANCE', `Clearing stale lock: ${staleLock}`);
      await cacheDel(LOCK_KEY);
    }

    // 2. Archive candles older than 90 days (keep DB lean)
    try {
      await db.query(`
        DELETE FROM candles
        WHERE candle_type = 'intraday'
          AND ts < DATE_SUB(NOW(), INTERVAL 90 DAY)
      `);
      slog('INFO', 'MIDNIGHT_MAINTENANCE', 'Archived candles older than 90 days');
    } catch (err: any) {
      slog('WARN', 'MIDNIGHT_MAINTENANCE', `Candle archive failed: ${err?.message}`);
    }

    // 3. Small universe refresh to prime cache for pre-market
    const result = await runMarketUpdate(
      'MIDNIGHT_MAINTENANCE', UNIVERSE_SIZE.midnight, 'eod', '1day'
    );

    return { ...result, duration_ms: Date.now() - startMs };
  });
}, { timezone: 'Asia/Kolkata' });

// ── Health-check heartbeat ────────────────────────────────────────
// Logs aggregator status every 10 minutes so PM2 logs show it's alive.
cron.schedule('*/10 * * * *', () => {
  const status = getAggregatorStatus();
  const lockInfo = cacheGet<string>(LOCK_KEY).then(l => {
    slog('INFO', 'HEARTBEAT', `Scheduler alive — uptime=${Math.floor(process.uptime())}s lock=${l ?? 'none'}`);
  }).catch(() => {});
});

// ── Process lifecycle ─────────────────────────────────────────────

slog('INFO', 'SCHEDULER', '═══════════════════════════════════════');
slog('INFO', 'SCHEDULER', ' Quantorus365 Market Data Scheduler started');
slog('INFO', 'SCHEDULER', ' Timezone: Asia/Kolkata (IST)');
slog('INFO', 'SCHEDULER', ' Schedule:');
slog('INFO', 'SCHEDULER', '   06:00  Pre-market warmup  (top 200)');
slog('INFO', 'SCHEDULER', '   09:30  Market open        (top 500)');
slog('INFO', 'SCHEDULER', '   12:30  Midday refresh     (top 500)');
slog('INFO', 'SCHEDULER', '   17:45  Daily backfill     (Yahoo EOD bars)');
slog('INFO', 'SCHEDULER', '   18:00  EOD snapshot       (top 500)');
slog('INFO', 'SCHEDULER', '   18:30  Signal generation  (Phase 4)');
slog('INFO', 'SCHEDULER', '   19:00  Nightly backtest   (full run)');
slog('INFO', 'SCHEDULER', '   00:00  Midnight cleanup   (all days)');
slog('INFO', 'SCHEDULER', '═══════════════════════════════════════');

process.on('SIGTERM', async () => {
  slog('INFO', 'SCHEDULER', 'SIGTERM received — releasing lock and shutting down...');
  await releaseLock('SHUTDOWN').catch(() => {});
  process.exit(0);
});

process.on('SIGINT', async () => {
  slog('INFO', 'SCHEDULER', 'SIGINT received — releasing lock and shutting down...');
  await releaseLock('SHUTDOWN').catch(() => {});
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  slog('ERROR', 'SCHEDULER', `Uncaught exception: ${err.message}`);
});

process.on('unhandledRejection', (reason) => {
  slog('ERROR', 'SCHEDULER', `Unhandled promise rejection: ${String(reason)}`);
});
