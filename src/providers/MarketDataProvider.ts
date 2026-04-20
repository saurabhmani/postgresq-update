// ════════════════════════════════════════════════════════════════
//  MarketDataProvider — the ONE entry point for all market data
//
//  Every engine, service, and API route in Quantorus365 must read
//  market data through this module. Direct calls to IndianAPI or
//  Yahoo adapters are forbidden by architectural contract — the
//  provider owns the fallback chain, the cache, and the quality
//  labels that signal-critical consumers rely on.
//
//  Fallback chain (strict, ordered):
//    1. IndianAPI (primary)           → source='indian'     quality='live'
//    2. in-memory cache within TTL    → source='cache'      quality='cached-fresh'
//    3. Yahoo (15-min delayed)        → source='yahoo'      quality='fallback-delayed'
//    4. PostgreSQL last-known value   → source='db'         quality='stale'
//
//  Signal-critical callers (passing { signalCritical: true }) MUST
//  reject quality='stale'. When all upstreams fail AND the DB has no
//  snapshot, a StaleDataError is thrown rather than returning a lie.
// ════════════════════════════════════════════════════════════════

import { logger } from '@/lib/logger';
import { cache, quoteCacheKey, historicalCacheKey, moversCacheKey, corporateIntelCacheKey } from '@/lib/cache';
import { guarded, breaker, type ProviderHealth } from './resilience';
import { withProviderFrame } from '@/lib/marketData/enforcer';
import * as Kite from './adapters/KiteAdapter';
import * as IndianAPI from './adapters/IndianAPIAdapter';
import * as Yahoo from './adapters/YahooAdapter';

// Kite is synchronous/in-process — the "network timeout" for its
// breaker is just how long we're willing to wait for the tick-store
// lookup + predicate. 150ms is generous for an O(1) map read.
const KITE_ENABLED = (process.env.ENABLE_KITE_ADAPTER ?? 'true').toLowerCase() !== 'false';

// Read-side feature flag. When set, the DB tier is tried BEFORE
// Yahoo — useful once the scheduler has populated
// market.snapshots_current so we stop hitting Yahoo for symbols
// already cached in Postgres. Default: false → chain unchanged.
const USE_POSTGRES_READ = (process.env.USE_POSTGRES ?? 'false').toLowerCase() === 'true';
import type {
  CorporateIntel,
  DataQuality,
  Fundamentals,
  HistoricalRange,
  HistoricalSeries,
  IndustryPeer,
  MarketSnapshot,
  MoversResult,
  ProviderResponse,
  ProviderSource,
  SymbolSearchHit,
} from '@/types/market';
import { StaleDataError } from '@/types/market';

const log = logger.child({ component: 'MarketDataProvider' });

// The DB layer is intentionally injectable. Today it's a no-op
// (PostgreSQL cutover is a separate project); once the migration
// lands, wire this to a real repository module without touching any
// other call site.
export interface MarketDataDbRepo {
  getQuote?(symbol: string): Promise<MarketSnapshot | null>;
  getHistorical?(symbol: string, range: HistoricalRange): Promise<HistoricalSeries | null>;
  getMovers?(): Promise<MoversResult | null>;
  getCorporateIntel?(symbol: string): Promise<CorporateIntel | null>;
}

let dbRepo: MarketDataDbRepo = {};
export function registerDbRepo(repo: MarketDataDbRepo): void {
  dbRepo = repo;
}

// Options honored by every provider method.
export interface GetOptions {
  /** When true, stale (source='db') responses are rejected by throwing. */
  signalCritical?: boolean;
  /** When true, skip cache read on the way in (still write on success). */
  forceRefresh?: boolean;
}

// ── Helpers ─────────────────────────────────────────────────────────

interface AttemptLog { source: ProviderSource; ok: boolean; error?: string; ms?: number }

function wrap<T>(
  data: T,
  source: ProviderSource,
  quality: DataQuality,
  trail: AttemptLog[],
): ProviderResponse<T> {
  return { data, source, data_quality: quality, fetched_at: Date.now(), trail };
}

function rejectIfStale<T>(resp: ProviderResponse<T>, signalCritical: boolean): ProviderResponse<T> {
  if (signalCritical && (resp.data_quality === 'stale' || resp.source === 'db')) {
    throw new StaleDataError(resp);
  }
  return resp;
}

async function tryStep<T>(
  source: ProviderSource,
  trail: AttemptLog[],
  fn: () => Promise<T>,
): Promise<T | null> {
  const started = Date.now();
  try {
    const out = await fn();
    trail.push({ source, ok: true, ms: Date.now() - started });
    return out;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    trail.push({ source, ok: false, error: message, ms: Date.now() - started });
    log.warn('provider step failed', { source, error: message });
    return null;
  }
}

// ── getLiveSnapshot / getQuote ──────────────────────────────────────

export async function getLiveSnapshot(
  symbol: string,
  opts: GetOptions = {},
): Promise<ProviderResponse<MarketSnapshot>> {
  const sym = symbol.trim().toUpperCase();
  const key = quoteCacheKey(sym);
  const trail: AttemptLog[] = [];

  // 0. Kite (WebSocket in-process) — sub-second. Only counted
  // when Kite returns a USABLE tick (fresh during market hours,
  // any last-traded tick when market is closed). Cheap miss: no
  // network, so it's fine to always try first.
  if (KITE_ENABLED) {
    const kiteHit = await tryStep('kite', trail, () =>
      withProviderFrame(() =>
        guarded('kite', () => Kite.getQuote(sym), { timeoutMs: 150, attempts: 1 }),
      ),
    );
    if (kiteHit) {
      await cache.set(key, kiteHit);
      return rejectIfStale(wrap(kiteHit, 'kite', 'live', trail), !!opts.signalCritical);
    }
  }

  // 1. IndianAPI — wrapped in provider frame so any downstream
  // legacy helper with an `assertProviderFrame` guard sees an
  // authorized context. Labeled 'near-live' (not 'live') because
  // REST responses are seconds old, not tick-level — signals
  // should distinguish the two when judging freshness budgets.
  const live = await tryStep('indian', trail, () =>
    withProviderFrame(() =>
      guarded('indian', () => IndianAPI.getQuote(sym), { timeoutMs: 2000, attempts: 3 }),
    ),
  );
  if (live) {
    await cache.set(key, live);
    return rejectIfStale(wrap(live, 'indian', 'near-live', trail), !!opts.signalCritical);
  }

  // 2. Cache (skip if forceRefresh)
  if (!opts.forceRefresh) {
    const cached = await cache.get<MarketSnapshot>(key);
    if (cached) {
      trail.push({ source: 'cache', ok: true });
      return rejectIfStale(wrap(cached, 'cache', 'cached-fresh', trail), !!opts.signalCritical);
    }
  }

  // Optional PG-read tier — active only when USE_POSTGRES=true AND a
  // repo is registered. Slots in BEFORE Yahoo so once the scheduler
  // populates snapshots_current we stop paying the Yahoo round-trip.
  // Result is still tagged source='db' / quality='stale' so
  // signalCritical callers reject it — the flag is a latency
  // optimization, not a quality override.
  if (USE_POSTGRES_READ && dbRepo.getQuote) {
    const pgHit = await tryStep('db', trail, async () => {
      const row = await dbRepo.getQuote!(sym);
      if (!row) throw new Error('no row for symbol');
      return row;
    });
    if (pgHit) {
      return rejectIfStale(wrap(pgHit, 'db', 'stale', trail), !!opts.signalCritical);
    }
  }

  // 3. Yahoo
  const yah = await tryStep('yahoo', trail, () =>
    withProviderFrame(() =>
      guarded('yahoo', () => Yahoo.getQuote(sym), { timeoutMs: 2000, attempts: 2 }),
    ),
  );
  if (yah) {
    await cache.set(key, yah);
    return rejectIfStale(wrap(yah, 'yahoo', 'fallback-delayed', trail), !!opts.signalCritical);
  }

  // 4. DB (only when flag is off — when it's on we already tried)
  const dbHit = USE_POSTGRES_READ ? null : await tryStep('db', trail, async () => {
    if (!dbRepo.getQuote) throw new Error('db repo not registered');
    const row = await dbRepo.getQuote(sym);
    if (!row) throw new Error('no row for symbol');
    return row;
  });
  if (dbHit) {
    return rejectIfStale(wrap(dbHit, 'db', 'stale', trail), !!opts.signalCritical);
  }

  throw new StaleDataError(wrap(
    { symbol: sym, price: 0, ltp: 0, change: 0, changePercent: 0, volume: 0, open: 0, high: 0, low: 0, prevClose: 0, timestamp: 0 } as MarketSnapshot,
    'db',
    'stale',
    trail,
  ));
}

/** Convenience alias matching the canonical MarketQuote contract. */
export const getQuote = getLiveSnapshot;

// ── getHistorical ───────────────────────────────────────────────────

export async function getHistorical(
  symbol: string,
  range: HistoricalRange,
  opts: GetOptions = {},
): Promise<ProviderResponse<HistoricalSeries>> {
  const sym = symbol.trim().toUpperCase();
  const key = historicalCacheKey(sym, range);
  const trail: AttemptLog[] = [];

  const primary = await tryStep('indian', trail, () =>
    withProviderFrame(() => guarded('indian', () => IndianAPI.getHistorical(sym, range))),
  );
  if (primary && primary.candles.length > 0) {
    await cache.set(key, primary);
    return rejectIfStale(wrap(primary, 'indian', 'near-live', trail), !!opts.signalCritical);
  }

  if (!opts.forceRefresh) {
    const cached = await cache.get<HistoricalSeries>(key);
    if (cached) {
      trail.push({ source: 'cache', ok: true });
      return rejectIfStale(wrap(cached, 'cache', 'cached-fresh', trail), !!opts.signalCritical);
    }
  }

  const yah = await tryStep('yahoo', trail, () =>
    withProviderFrame(() => guarded('yahoo', () => Yahoo.getHistorical(sym, range))),
  );
  if (yah && yah.candles.length > 0) {
    await cache.set(key, yah);
    return rejectIfStale(wrap(yah, 'yahoo', 'fallback-delayed', trail), !!opts.signalCritical);
  }

  const dbHit = await tryStep('db', trail, async () => {
    if (!dbRepo.getHistorical) throw new Error('db repo not registered');
    const row = await dbRepo.getHistorical(sym, range);
    if (!row) throw new Error('no series for symbol');
    return row;
  });
  if (dbHit) return rejectIfStale(wrap(dbHit, 'db', 'stale', trail), !!opts.signalCritical);

  throw new StaleDataError(wrap({ symbol: sym, range, candles: [] }, 'db', 'stale', trail));
}

// ── searchSymbols ───────────────────────────────────────────────────

export async function searchSymbols(query: string): Promise<ProviderResponse<SymbolSearchHit[]>> {
  const trail: AttemptLog[] = [];
  const primary = await tryStep('indian', trail, () =>
    withProviderFrame(() => guarded('indian', () => IndianAPI.searchSymbol(query))),
  );
  if (primary && primary.length > 0) return wrap(primary, 'indian', 'near-live', trail);
  const yah = await tryStep('yahoo', trail, () =>
    withProviderFrame(() => guarded('yahoo', () => Yahoo.searchSymbol(query))),
  );
  if (yah && yah.length > 0) return wrap(yah, 'yahoo', 'fallback-delayed', trail);
  return wrap([], 'db', 'stale', trail);
}

// ── getMovers ───────────────────────────────────────────────────────

export async function getMovers(opts: GetOptions = {}): Promise<ProviderResponse<MoversResult>> {
  const key = moversCacheKey();
  const trail: AttemptLog[] = [];

  const primary = await tryStep('indian', trail, () =>
    withProviderFrame(() => guarded('indian', () => IndianAPI.getMovers())),
  );
  if (primary) {
    await cache.set(key, primary);
    return rejectIfStale(wrap(primary, 'indian', 'near-live', trail), !!opts.signalCritical);
  }

  if (!opts.forceRefresh) {
    const cached = await cache.get<MoversResult>(key);
    if (cached) {
      trail.push({ source: 'cache', ok: true });
      return rejectIfStale(wrap(cached, 'cache', 'cached-fresh', trail), !!opts.signalCritical);
    }
  }

  // Yahoo does not support Indian movers — skip straight to DB.
  const dbHit = await tryStep('db', trail, async () => {
    if (!dbRepo.getMovers) throw new Error('db repo not registered');
    const row = await dbRepo.getMovers();
    if (!row) throw new Error('no movers');
    return row;
  });
  if (dbHit) return rejectIfStale(wrap(dbHit, 'db', 'stale', trail), !!opts.signalCritical);

  throw new StaleDataError(wrap({ gainers: [], losers: [], mostActive: [] }, 'db', 'stale', trail));
}

// ── getCorporateIntel ───────────────────────────────────────────────

export async function getCorporateIntel(
  symbol: string,
  opts: GetOptions = {},
): Promise<ProviderResponse<CorporateIntel>> {
  const sym = symbol.trim().toUpperCase();
  const key = corporateIntelCacheKey(sym);
  const trail: AttemptLog[] = [];

  const primary = await tryStep('indian', trail, () =>
    withProviderFrame(() => guarded('indian', () => IndianAPI.getCorporateIntel(sym))),
  );
  if (primary) {
    await cache.set(key, primary);
    return rejectIfStale(wrap(primary, 'indian', 'near-live', trail), !!opts.signalCritical);
  }

  if (!opts.forceRefresh) {
    const cached = await cache.get<CorporateIntel>(key);
    if (cached) {
      trail.push({ source: 'cache', ok: true });
      return rejectIfStale(wrap(cached, 'cache', 'cached-fresh', trail), !!opts.signalCritical);
    }
  }

  const dbHit = await tryStep('db', trail, async () => {
    if (!dbRepo.getCorporateIntel) throw new Error('db repo not registered');
    const row = await dbRepo.getCorporateIntel(sym);
    if (!row) throw new Error('no intel for symbol');
    return row;
  });
  if (dbHit) return rejectIfStale(wrap(dbHit, 'db', 'stale', trail), !!opts.signalCritical);

  throw new StaleDataError(wrap({ symbol: sym, companyName: sym } as CorporateIntel, 'db', 'stale', trail));
}

// ── getFundamentals ─────────────────────────────────────────────────

export async function getFundamentals(
  symbol: string,
  opts: GetOptions = {},
): Promise<ProviderResponse<Fundamentals>> {
  const sym = symbol.trim().toUpperCase();
  const trail: AttemptLog[] = [];
  const primary = await tryStep('indian', trail, () =>
    withProviderFrame(() => guarded('indian', () => IndianAPI.getFundamentals(sym))),
  );
  if (primary) {
    return rejectIfStale(wrap(primary, 'indian', 'near-live', trail), !!opts.signalCritical);
  }
  // Yahoo does not expose a comparable fundamentals endpoint for Indian
  // equities; skip to DB. DB tier is optional (not every deployment
  // stores fundamentals historically).
  throw new StaleDataError(wrap({ symbol: sym, companyName: sym, asOf: 0 } as Fundamentals, 'db', 'stale', trail));
}

// ── getIndustryPeers ────────────────────────────────────────────────

export async function getIndustryPeers(symbol: string): Promise<ProviderResponse<IndustryPeer[]>> {
  const sym = symbol.trim().toUpperCase();
  const trail: AttemptLog[] = [];
  const primary = await tryStep('indian', trail, () =>
    withProviderFrame(() => guarded('indian', () => IndianAPI.getIndustryPeers(sym))),
  );
  if (primary) return wrap(primary, 'indian', 'near-live', trail);
  return wrap([], 'db', 'stale', trail);
}

// ── Health surface ──────────────────────────────────────────────────

export function getProviderHealth(): ProviderHealth[] {
  return breaker.health();
}

// Default export for ergonomic single-import usage from engines.
export const MarketDataProvider = {
  getLiveSnapshot,
  getQuote,
  getHistorical,
  searchSymbols,
  getMovers,
  getCorporateIntel,
  getFundamentals,
  getIndustryPeers,
  getProviderHealth,
  registerDbRepo,
};

export default MarketDataProvider;
