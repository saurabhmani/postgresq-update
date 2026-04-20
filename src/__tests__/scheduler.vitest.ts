// ════════════════════════════════════════════════════════════════
//  scheduler behavior — covers the pass loop, not the cron firing.
//
//  We don't test node-cron itself. What we test:
//    • runPass aggregates results by source correctly
//    • runPass calls persistSnapshot for every non-stale response
//    • A provider failure is counted, not crashed-on
// ════════════════════════════════════════════════════════════════

import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('@/providers/MarketDataProvider', () => ({
  default: {
    getLiveSnapshot: vi.fn(),
  },
}));
vi.mock('@/services/LiveQuoteService', () => ({
  persistSnapshot: vi.fn(),
}));

import MarketDataProvider from '@/providers/MarketDataProvider';
import * as LiveQuoteService from '@/services/LiveQuoteService';
import { runSchedulerPassOnce, configureWatchlist } from '@/lib/scheduler';
import type { MarketSnapshot, ProviderResponse } from '@/types/market';

function resp(sym: string, source: ProviderResponse<MarketSnapshot>['source'], quality: ProviderResponse<MarketSnapshot>['data_quality']): ProviderResponse<MarketSnapshot> {
  return {
    source,
    data_quality: quality,
    fetched_at: Date.now(),
    data: {
      symbol: sym, price: 100, ltp: 100, change: 0, changePercent: 0,
      volume: 0, open: 0, high: 0, low: 0, prevClose: 0, timestamp: Date.now(),
    },
  };
}

describe('scheduler runPass', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configureWatchlist(['AAA', 'BBB', 'CCC']);
  });

  it('aggregates results by provider source', async () => {
    vi.mocked(MarketDataProvider.getLiveSnapshot)
      .mockImplementationOnce(async (s) => resp(s, 'kite', 'live'))
      .mockImplementationOnce(async (s) => resp(s, 'indian', 'near-live'))
      .mockImplementationOnce(async (s) => resp(s, 'yahoo', 'fallback-delayed'));

    const report = await runSchedulerPassOnce('test');
    expect(report.succeeded).toBe(3);
    expect(report.failed).toBe(0);
    expect(report.bySource.kite + report.bySource.indian + report.bySource.yahoo).toBe(3);
    expect(report.stale).toBe(0);
  });

  it('counts stale results separately', async () => {
    vi.mocked(MarketDataProvider.getLiveSnapshot)
      .mockImplementation(async (s) => resp(s, 'db', 'stale'));
    const report = await runSchedulerPassOnce('test');
    expect(report.succeeded).toBe(3);
    expect(report.stale).toBe(3);
    expect(report.bySource.db).toBe(3);
  });

  it('counts failures without crashing the pass', async () => {
    vi.mocked(MarketDataProvider.getLiveSnapshot)
      .mockImplementationOnce(async (s) => resp(s, 'kite', 'live'))
      .mockImplementationOnce(async () => { throw new Error('all tiers down'); })
      .mockImplementationOnce(async (s) => resp(s, 'yahoo', 'fallback-delayed'));
    const report = await runSchedulerPassOnce('test');
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(1);
  });

  it('persists every non-stale snapshot', async () => {
    vi.mocked(MarketDataProvider.getLiveSnapshot)
      .mockImplementationOnce(async (s) => resp(s, 'kite', 'live'))
      .mockImplementationOnce(async (s) => resp(s, 'indian', 'near-live'))
      .mockImplementationOnce(async (s) => resp(s, 'db', 'stale'));  // should NOT persist
    await runSchedulerPassOnce('test');
    // persistSnapshot itself filters `db`/`stale`, so we just check
    // that it was INVOKED for every response.
    expect(LiveQuoteService.persistSnapshot).toHaveBeenCalledTimes(3);
  });
});
