// ════════════════════════════════════════════════════════════════
//  getLivePrice — Kite primary, Yahoo fallback
//
//  Data flow (STRICT order — no parallelism, no mixing):
//
//    1. Kite WebSocket (in-memory tick cache)
//       Active only if ticker is 'open' AND a tick for the symbol
//       exists in cache AND age < MAX_KITE_AGE_MS. Returns O(1).
//
//    2. Yahoo Finance (REST)  ← tried only if Kite has no fresh tick
//
//  If both fail → { price: null, source: 'none', error: ... }
// ════════════════════════════════════════════════════════════════

import { getTicker, isFresh, tryGetLiveTick } from './kiteTicker';
import { fetchFromYahooCached as fetchFromYahoo } from './priceCache';
import { isMarketOpen } from './marketHours';
import { logger } from '@/lib/logger';

const log = logger.child({ component: 'getLivePrice' });

export type PriceSource = 'kite' | 'yahoo' | 'none';

export type PriceResponse = {
  price:   number | null;
  change?: number;
  pChange?: number;
  volume?: number;
  open?:   number;
  high?:   number;
  low?:    number;
  close?:  number;
  ageMs?:  number;
  source:  PriceSource;
  /** True when the tick is from Kite but older than the live-freshness
   *  threshold — e.g. market closed, last trade was Friday. UI should
   *  render a "(last traded)" badge rather than a live heartbeat. */
  stale?:  boolean;
  error?:  string;
};

// Freshness threshold for "Kite is active" on a specific symbol.
// 3s is the default — tight enough to reject stale data during an
// outage, loose enough to tolerate quiet names that tick every
// couple of seconds. Tune via MAX_KITE_AGE_MS env (1000-10000).
const MAX_KITE_AGE_MS =
  Number(process.env.MAX_KITE_AGE_MS) || 3_000;

/**
 * Returns true only if the WebSocket is open AND a fresh tick
 * exists in the in-memory cache for the given symbol. This is
 * the single predicate that gates whether fallback runs.
 */
export function isKiteActive(symbol: string): boolean {
  const ticker = getTicker();
  if (ticker.getStatus().state !== 'open') return false;
  // Single source of truth for freshness — `isFresh` reads the
  // same MAX_KITE_AGE_MS env var this file references above.
  return isFresh(ticker.getTickBySymbolSync(symbol), MAX_KITE_AGE_MS);
}

/**
 * The single public entry point for live prices. Delegates to
 * Kite first (sync, O(1)). Only if Kite is not active do we touch
 * the REST fallbacks, and even then only sequentially.
 *
 * The return shape is deliberately the same across all three
 * sources so callers never need to branch on `source`.
 */
export async function getLivePrice(symbol: string): Promise<PriceResponse> {
  if (!symbol || typeof symbol !== 'string') {
    return { price: null, source: 'none', error: 'symbol required' };
  }
  const sym = symbol.trim().toUpperCase();

  // Post-Phase-2: delegate to MarketDataProvider. The provider's
  // chain is Kite → IndianAPI → cache → Yahoo → DB, which matches
  // this function's old semantics for both live-market (Kite first)
  // and off-hours (falls through to IndianAPI / Yahoo). The only
  // subtle mapping is that the legacy "stale: true" flag used to
  // appear when serving last-known Kite data off-hours; now the
  // provider treats that as a normal Kite hit (source='kite'), so
  // we set stale=false unless the provider itself labels it stale.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { default: MarketDataProvider } = require('@/providers/MarketDataProvider') as
    typeof import('@/providers/MarketDataProvider');

  try {
    const resp = await MarketDataProvider.getLiveSnapshot(sym);
    const s = resp.source;
    const mappedSource: PriceSource =
      s === 'kite' || s === 'indian' ? 'kite' :
      s === 'cache' || s === 'yahoo' ? 'yahoo' :
      'none';
    console.log(`[DATA] getLivePrice ${sym} source=${s} mapped=${mappedSource} price=${resp.data.price}`);
    console.log(`[FINAL] ${sym} source=${mappedSource}`);
    log.debug('getLivePrice via provider', { symbol: sym, providerSource: s, mappedSource, price: resp.data.price });
    return {
      price:   resp.data.price || null,
      change:  resp.data.change,
      pChange: resp.data.changePercent,
      volume:  resp.data.volume,
      open:    resp.data.open,
      high:    resp.data.high,
      low:     resp.data.low,
      close:   resp.data.prevClose,
      ageMs:   resp.data.timestamp ? Date.now() - resp.data.timestamp : undefined,
      source:  mappedSource,
      stale:   resp.data_quality === 'stale',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn('getLivePrice provider error', { symbol: sym, error: message });
    return { price: null, source: 'none', error: message };
  }
}

// Legacy inner body retained below as a reference for reviewers —
// DO NOT call; the delegating implementation above is the only
// path. This function used to contain the Kite → Yahoo ladder
// directly before Phase-2 consolidation.
/* istanbul ignore next */ async function _legacy_getLivePrice_reference(symbol: string): Promise<PriceResponse> {
  const sym = symbol.trim().toUpperCase();
  const flow: string[] = [];

  // ── Layer 1: Kite WebSocket — fresh tick (market open path) ──
  console.log(`[DATA] TRY_KITE ${sym}`);
  const tick = tryGetLiveTick(sym);
  if (tick) {
    console.log(`[DATA] KITE_SUCCESS ${sym} price=${tick.lastPrice}`);
    // [VERIFY] line — manual spot-check against Google Finance LTP.
    // Grep for `[VERIFY]` during market hours to compare.
    console.log(`[VERIFY] ${sym} kite=${tick.lastPrice} google_check=manual`);
    console.log(`[FINAL] ${sym} source=kite`);
    log.debug('Price served from Kite', { symbol: sym, price: tick.lastPrice });
    return {
      price:   tick.lastPrice,
      change:  tick.change,
      pChange: tick.pChange,
      volume:  tick.volume,
      open:    tick.open,
      high:    tick.high,
      low:     tick.low,
      close:   tick.close,
      ageMs:   Date.now() - tick.ts,
      source:  'kite',
    };
  }
  console.log(`[DATA] KITE_FAILED ${sym}`);
  flow.push('kite=✗');

  // ── Layer 1b: Kite cached LTP when market is CLOSED ─────────
  // Weekend / after-hours: Kite will not deliver a fresh tick
  // because NSE is silent. The ticker's in-memory cache still
  // holds the last trade of the most recent session — that is
  // THE canonical "last traded price", and it is what the UI
  // should render (matches what Google Finance shows off-hours).
  // Falling through to Yahoo here would replace 2322.50 with a
  // delayed derivative and introduce the mismatch the operator
  // reported. Only applied when the market is not open; during
  // session hours a stale Kite tick for a single symbol is a
  // real freshness issue that must not be hidden.
  if (!isMarketOpen()) {
    const cached = getTicker().getTickBySymbolSync(sym);
    if (cached && cached.lastPrice != null) {
      const ageMs = Date.now() - cached.ts;
      console.log(
        `[DATA] KITE_LAST_TRADED ${sym} price=${cached.lastPrice} ` +
        `ageMs=${ageMs} (market closed — LTP carried forward)`
      );
      console.log(`[FINAL] ${sym} source=kite(stale)`);
      log.debug('Last traded Kite price served (market closed)', {
        symbol: sym, price: cached.lastPrice, ageMs,
      });
      return {
        price:   cached.lastPrice,
        change:  cached.change,
        pChange: cached.pChange,
        volume:  cached.volume,
        open:    cached.open,
        high:    cached.high,
        low:     cached.low,
        close:   cached.close,
        ageMs,
        source:  'kite',
        stale:   true,
      };
    }
  }

  // ── Layer 2: Yahoo ──────────────────────────────────────────
  console.log(`[DATA] TRY_YAHOO ${sym}`);
  const yahoo = await fetchFromYahoo(sym);
  if (yahoo.price != null) {
    console.log(`[DATA] YAHOO_SUCCESS ${sym} price=${yahoo.price}`);
    console.log(`[WARNING] ${sym} using YAHOO (delayed data)`);
    console.log(`[FINAL] ${sym} source=yahoo`);
    log.debug('Price served from Yahoo', { symbol: sym, flow: flow.join(' > '), price: yahoo.price });
    return yahoo;
  }
  console.log(`[DATA] YAHOO_FAILED ${sym}`);
  flow.push('yahoo=✗');

  // ── All sources failed ──────────────────────────────────────
  console.log(`[FINAL] ${sym} source=none`);
  log.warn('All price sources failed', { symbol: sym, flow: flow.join(' > ') });
  return {
    price: null,
    source: 'none',
    error: 'price_unavailable',
  };
}
