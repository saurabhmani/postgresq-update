// ════════════════════════════════════════════════════════════════
//  LiveQuoteService — the ONLY helper engines should use for quotes
//
//  Rationale for existence:
//    Callers frequently want the price number or the Quote shape —
//    not the full ProviderResponse wrapper. This service keeps the
//    provider invocation in ONE place while giving ergonomic helpers
//    to engines that don't care about source/quality.
//
//  Engines that DO care about quality (signals, alerts) should still
//  call MarketDataProvider.getLiveSnapshot directly and inspect the
//  envelope — the helpers below are for read-only UI-ish paths.
// ════════════════════════════════════════════════════════════════

import MarketDataProvider from '@/providers/MarketDataProvider';
import type { MarketSnapshot, ProviderResponse } from '@/types/market';

export async function getSnapshot(symbol: string): Promise<ProviderResponse<MarketSnapshot>> {
  return MarketDataProvider.getLiveSnapshot(symbol);
}

export async function getSnapshotStrict(symbol: string): Promise<MarketSnapshot> {
  const resp = await MarketDataProvider.getLiveSnapshot(symbol, { signalCritical: true });
  return resp.data;
}

export async function getPrice(symbol: string): Promise<number> {
  const resp = await MarketDataProvider.getLiveSnapshot(symbol);
  return resp.data.price;
}

export async function getPriceMap(symbols: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const CONCURRENCY = 4;
  const queue = [...symbols];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) {
        const sym = queue.shift();
        if (!sym) return;
        try {
          const resp = await MarketDataProvider.getLiveSnapshot(sym);
          out[sym.toUpperCase()] = resp.data.price;
        } catch {
          /* skip — absence is handled by caller */
        }
      }
    }),
  );
  return out;
}
