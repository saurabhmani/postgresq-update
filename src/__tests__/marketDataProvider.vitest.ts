// ════════════════════════════════════════════════════════════════
//  MarketDataProvider — Phase-1 DoD test suite
//
//  Covers:
//    • Fallback chain ordering (Kite → Indian → cache → Yahoo → DB)
//    • Signal-critical stale rejection (StaleDataError thrown)
//    • Cache TTL hit path
//    • Provider envelope shape (source + data_quality + trail)
//
//  Each test stubs the adapter modules so we can assert the
//  ordering and fall-through logic without any network.
// ════════════════════════════════════════════════════════════════

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Every adapter module is mocked — we only want to test the provider.
vi.mock('@/providers/adapters/KiteAdapter', () => ({
  getQuote: vi.fn(),
  getHistorical: vi.fn(),
  searchSymbol: vi.fn(),
  getMovers: vi.fn(),
  getCorporateIntel: vi.fn(),
  getFundamentals: vi.fn(),
  getIndustryPeers: vi.fn(),
}));
vi.mock('@/providers/adapters/IndianAPIAdapter', () => ({
  getQuote: vi.fn(),
  getHistorical: vi.fn(),
  searchSymbol: vi.fn(),
  getMovers: vi.fn(),
  getCorporateIntel: vi.fn(),
  getFundamentals: vi.fn(),
  getIndustryPeers: vi.fn(),
}));
vi.mock('@/providers/adapters/YahooAdapter', () => ({
  getQuote: vi.fn(),
  getHistorical: vi.fn(),
  searchSymbol: vi.fn(),
  getMovers: vi.fn(),
  getCorporateIntel: vi.fn(),
  getIndustryPeers: vi.fn(),
}));

// Imports AFTER vi.mock so the mocked versions take effect.
import MarketDataProvider, { registerDbRepo } from '@/providers/MarketDataProvider';
import * as Kite from '@/providers/adapters/KiteAdapter';
import * as Indian from '@/providers/adapters/IndianAPIAdapter';
import * as Yahoo from '@/providers/adapters/YahooAdapter';
import { cache } from '@/lib/cache';
import { StaleDataError, type MarketSnapshot } from '@/types/market';
import { breaker } from '@/providers/resilience';

function makeSnap(symbol: string, price: number): MarketSnapshot {
  return {
    symbol, price, ltp: price,
    change: 0, changePercent: 0, volume: 100,
    open: price, high: price, low: price, prevClose: price,
    timestamp: Date.now(),
  };
}

function resetBreakerFor(...providers: string[]): void {
  // The breaker carries per-provider state across tests. We reset
  // by getting a reference and stamping each record back to 'closed'.
  // Cheapest: do an exec of a no-op to fail the breaker back to
  // closed if it's open. But easier: the breaker module exports
  // `breaker.health()`; since we don't have a reset, we just reach
  // in and clear it by emptying the internal map via the closest
  // public surface — calling exec with a resolved promise.
  for (const p of providers) {
    // Fake a success to close any half-open/open state.
    void breaker.exec(p, async () => undefined).catch(() => undefined);
  }
}

describe('MarketDataProvider', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Drop any cache state between tests so symbols don't bleed.
    for (const sym of ['RELIANCE', 'TCS', 'INFY', 'X']) {
      await cache.del(`quote:${sym}`);
    }
    // De-register any DB repo from previous tests.
    registerDbRepo({});
    resetBreakerFor('kite', 'indian', 'yahoo');
  });

  it('returns Kite result when available (source=kite, quality=live)', async () => {
    vi.mocked(Kite.getQuote).mockResolvedValue(makeSnap('RELIANCE', 2500));
    const resp = await MarketDataProvider.getLiveSnapshot('RELIANCE');
    expect(resp.source).toBe('kite');
    expect(resp.data_quality).toBe('live');
    expect(resp.data.price).toBe(2500);
    expect(Kite.getQuote).toHaveBeenCalledOnce();
    expect(Indian.getQuote).not.toHaveBeenCalled();
    expect(Yahoo.getQuote).not.toHaveBeenCalled();
  });

  it('falls through Kite → IndianAPI when Kite has no tick', async () => {
    vi.mocked(Kite.getQuote).mockRejectedValue(new Error('kite: no tick'));
    vi.mocked(Indian.getQuote).mockResolvedValue(makeSnap('RELIANCE', 2501));
    const resp = await MarketDataProvider.getLiveSnapshot('RELIANCE');
    expect(resp.source).toBe('indian');
    expect(resp.data_quality).toBe('near-live');
    expect(resp.data.price).toBe(2501);
  });

  it('falls through Kite+Indian → Yahoo when both fail', async () => {
    vi.mocked(Kite.getQuote).mockRejectedValue(new Error('kite fail'));
    vi.mocked(Indian.getQuote).mockRejectedValue(new Error('indian down'));
    vi.mocked(Yahoo.getQuote).mockResolvedValue(makeSnap('RELIANCE', 2498));
    const resp = await MarketDataProvider.getLiveSnapshot('RELIANCE');
    expect(resp.source).toBe('yahoo');
    expect(resp.data_quality).toBe('fallback-delayed');
    // trail should show indian attempted and failed before yahoo
    expect(resp.trail?.some(t => t.source === 'indian' && !t.ok)).toBe(true);
    expect(resp.trail?.some(t => t.source === 'yahoo' && t.ok)).toBe(true);
  });

  it('serves from provider cache on second call (source=cache)', async () => {
    // First call populates cache via IndianAPI path.
    vi.mocked(Kite.getQuote).mockRejectedValue(new Error('no kite'));
    vi.mocked(Indian.getQuote).mockResolvedValueOnce(makeSnap('TCS', 4000));
    const first = await MarketDataProvider.getLiveSnapshot('TCS');
    expect(first.source).toBe('indian');

    // Now make Kite AND Indian fail, but cache should hit BEFORE Yahoo.
    vi.mocked(Indian.getQuote).mockRejectedValue(new Error('indian down'));
    const second = await MarketDataProvider.getLiveSnapshot('TCS');
    expect(second.source).toBe('cache');
    expect(second.data_quality).toBe('cached-fresh');
    expect(Yahoo.getQuote).not.toHaveBeenCalled();
  });

  it('throws StaleDataError when signalCritical=true and all upstreams fail', async () => {
    vi.mocked(Kite.getQuote).mockRejectedValue(new Error('kite fail'));
    vi.mocked(Indian.getQuote).mockRejectedValue(new Error('indian fail'));
    vi.mocked(Yahoo.getQuote).mockRejectedValue(new Error('yahoo fail'));
    // No DB repo registered → provider has no last-known fallback.
    await expect(
      MarketDataProvider.getLiveSnapshot('INFY', { signalCritical: true }),
    ).rejects.toBeInstanceOf(StaleDataError);
  });

  it('serves from DB as last resort when non-critical', async () => {
    vi.mocked(Kite.getQuote).mockRejectedValue(new Error('kite fail'));
    vi.mocked(Indian.getQuote).mockRejectedValue(new Error('indian fail'));
    vi.mocked(Yahoo.getQuote).mockRejectedValue(new Error('yahoo fail'));
    registerDbRepo({
      getQuote: async (sym) => makeSnap(sym, 999),
    });
    const resp = await MarketDataProvider.getLiveSnapshot('X');
    expect(resp.source).toBe('db');
    expect(resp.data_quality).toBe('stale');
    expect(resp.data.price).toBe(999);
  });

  it('DB hit still throws StaleDataError when signalCritical=true', async () => {
    vi.mocked(Kite.getQuote).mockRejectedValue(new Error('kite'));
    vi.mocked(Indian.getQuote).mockRejectedValue(new Error('indian'));
    vi.mocked(Yahoo.getQuote).mockRejectedValue(new Error('yahoo'));
    registerDbRepo({
      getQuote: async (sym) => makeSnap(sym, 999),
    });
    await expect(
      MarketDataProvider.getLiveSnapshot('X', { signalCritical: true }),
    ).rejects.toBeInstanceOf(StaleDataError);
  });
});
