// ════════════════════════════════════════════════════════════════
//  priceCache — TTL cache + in-flight dedup for REST price sources
//
//  Applied to NSE and Yahoo ONLY. Kite is never cached here; it
//  already serves from an in-memory WebSocket tick map, and adding
//  a TTL on top would make real-time data stale.
//
//  Two layers:
//    1. Result cache  — { value, expiresAt } keyed by symbol.
//                       Hits skip the upstream fetch entirely.
//    2. In-flight map — Map<symbol, Promise<PriceResponse>>.
//                       Concurrent callers for the same symbol
//                       share a single in-progress fetch instead
//                       of stampeding the upstream.
//
//  TTL default: 2s (tunable via PRICE_CACHE_TTL_MS, clamped 1-9s).
//  Set PRICE_CACHE_TTL_MS=9000 when using YAHOO_FALLBACK_POLL_MS=10000
//  so each 10s poll cycle always forces a fresh Yahoo fetch.
// ════════════════════════════════════════════════════════════════

import type { PriceResponse } from './getLivePrice';

const TTL_MS = (() => {
  const raw = Number(process.env.PRICE_CACHE_TTL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 2_000;
  return Math.min(Math.max(raw, 1_000), 9_000);
})();

type Entry = { value: PriceResponse; expiresAt: number };

function createCache(label: string, fetcher: (sym: string) => Promise<PriceResponse>) {
  const results  = new Map<string, Entry>();
  const inflight = new Map<string, Promise<PriceResponse>>();

  return async function cachedFetch(symbol: string): Promise<PriceResponse> {
    const key = symbol.trim().toUpperCase();
    const now = Date.now();

    const hit = results.get(key);
    if (hit && hit.expiresAt > now) {
      return hit.value;
    }

    const pending = inflight.get(key);
    if (pending) return pending;

    const promise = fetcher(key)
      .then((res) => {
        if (res.price != null) {
          results.set(key, { value: res, expiresAt: Date.now() + TTL_MS });
        }
        return res;
      })
      .finally(() => {
        inflight.delete(key);
      });

    inflight.set(key, promise);
    return promise;
  };
}

import { fetchFromYahoo } from './yahoo';

export const fetchFromYahooCached = createCache('yahoo', fetchFromYahoo);
