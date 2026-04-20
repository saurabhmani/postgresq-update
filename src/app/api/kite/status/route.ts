// ════════════════════════════════════════════════════════════════
//  GET /api/kite/status
//
//  Lightweight, unauth health probe for the UI banner. Distinct
//  from /api/kite/diagnose which is heavier and requires a session.
//  This one is safe to poll every few seconds from any client.
//
//  Shape:
//    {
//      connected:        boolean,        // ws state === 'open'
//      loginRequired:    boolean,        // dead-token flag on ticker
//      kiteAuth:         'ok' | 'expired' | 'login_required',
//      tokenAgeMinutes:  number | null,  // null when no row exists
//      subscribed:       number,
//      ticksCached:      number,
//      packetsReceived:  number,
//      lastConnectedAt:  string | null,  // ISO
//      lastError:        string | null,
//    }
// ════════════════════════════════════════════════════════════════

import { NextResponse } from 'next/server';
import { getTicker } from '@/lib/marketData/kiteTicker';
import { getTickStore } from '@/lib/marketData/tickStore';
import { getKiteStatus } from '@/lib/marketData/kiteSession';
import {
  installTickFreshnessGuard,
  getMarketFreshness,
} from '@/lib/marketData/tickFreshnessGuard';
import {
  installTickMonitor,
} from '@/lib/marketData/tickMonitor';
import { db } from '@/lib/db';
import { getMarketStatus } from '@/lib/marketData/marketHours';
import { toIST, toISTFull, toPair } from '@/lib/utils/istTime';

// The guard is a bus listener — installing it from this route is
// safe (idempotent) and guarantees lastTickTime is populated even
// on deployments where instrumentation.ts hasn't fired yet.
installTickFreshnessGuard();
// The monitor adds per-tick / periodic structured logs and is also
// idempotent. Installing from this route guarantees logs are live
// as soon as anyone polls /api/kite/status.
installTickMonitor();

export const dynamic    = 'force-dynamic';
export const revalidate = 0;

export async function GET() {
  const ticker = getTicker();
  const s = ticker.getStatus();
  const tickStore = getTickStore();
  const tickStoreSize: number = tickStore.size();
  const kiteAuth = await getKiteStatus();
  const freshness = getMarketFreshness();
  const mkt = getMarketStatus();

  let tokenAgeMinutes: number | null = null;
  try {
    const apiKey = process.env.KITE_API_KEY?.trim();
    if (apiKey) {
      const { rows } = await db.query<{ created_at: Date }>(
        `SELECT created_at FROM kite_tokens
         WHERE api_key = ?
         ORDER BY (user_id = 0) DESC, updated_at DESC
         LIMIT 1`,
        [apiKey],
      );
      const row = (rows as any[])[0];
      if (row?.created_at) {
        tokenAgeMinutes = Math.floor(
          (Date.now() - new Date(row.created_at).getTime()) / 60_000,
        );
      }
    }
  } catch {
    // Non-fatal — just leave tokenAgeMinutes null.
  }

  // ── Real-time tick age ────────────────────────────────────────
  // The freshness guard only updates its cache when a tick arrives;
  // between ticks we need to compute the live age from the
  // stored ts + current wall clock so the UI dot updates every
  // poll without waiting for another packet.
  const nowMs  = Date.now();
  const lastTs = freshness.lastTickTs ?? null;
  const liveAgeMs = lastTs != null ? Math.max(0, nowMs - lastTs) : null;

  // Tick rate — ticks/sec averaged over the last 10s window. Pulled
  // directly off the ticker; fall back to 0 when the counter isn't
  // present (older ticker instances).
  const tickRatePerSec: number =
    (s as any).tickRatePerSec ?? (s as any).ratePerSec ?? 0;

  // Validation per the spec:
  //   • market OPEN  → tickRatePerSec > 10  AND  tickAgeMs < 2000
  //   • market CLOSED → status = "Market Closed" (no tick checks)
  let realtimeOk: boolean;
  let realtimeReason: string;
  if (!mkt.isOpen) {
    realtimeOk = true;
    realtimeReason = 'Market Closed';
  } else if (!s.state || s.state !== 'open') {
    realtimeOk = false;
    realtimeReason = 'Kite WebSocket not connected';
  } else if (liveAgeMs == null) {
    realtimeOk = false;
    realtimeReason = 'No ticks received yet';
  } else if (liveAgeMs >= 2000) {
    realtimeOk = false;
    realtimeReason = `Stale: tickAge=${liveAgeMs}ms (>2000ms)`;
  } else if (tickRatePerSec <= 10) {
    realtimeOk = false;
    realtimeReason = `Low rate: ${tickRatePerSec}/sec (≤10)`;
  } else {
    realtimeOk = true;
    realtimeReason = 'OK';
  }

  const pair = toPair(lastTs);

  // ── Structured logs ───────────────────────────────────────────
  // [TIME] gives humans both UTC (for correlation with server logs
  //        across timezones) and IST (the tape trader's wall clock).
  // [WS]   condenses the tick health into a single grep target:
  //        tickAge + rate + ok/fail verdict.
  console.log(
    `[TIME] lastTickUTC=${pair.utc ?? '—'} lastTickIST=${pair.ist ?? '—'} ` +
    `serverNowIST=${toIST(nowMs)}`,
  );
  console.log(
    `[WS] tickAge=${liveAgeMs == null ? '—' : liveAgeMs + 'ms'} ` +
    `rate=${tickRatePerSec}/sec state=${s.state} ` +
    `market=${mkt.isOpen ? 'OPEN' : 'CLOSED'} ` +
    `realtime=${realtimeOk ? 'OK' : 'FAIL'} reason="${realtimeReason}"`,
  );

  return NextResponse.json(
    {
      connected:       s.state === 'open',
      subscribedCount: s.subscribed,
      ticksReceived:   freshness.ticksReceived,
      // Backward-compatible UTC field
      lastTickTime:    pair.utc,
      // New IST variants for the UI
      lastTickTimeUTC: pair.utc,
      lastTickTimeIST: pair.ist,
      lastTickIST:     pair.ist,
      loginRequired:   s.loginRequired,

      marketState:     freshness.state,
      tickAgeMs:       liveAgeMs,
      tickRatePerSec,
      staleReason:     freshness.reason ?? null,
      marketHoursState: mkt.state,
      marketLabel:      mkt.label,
      marketIsOpen:     mkt.isOpen,

      // Real-time acceptance verdict
      realtimeOk,
      realtimeReason,

      // Server wall clock in both zones — useful for UI clock
      serverNowUTC: new Date(nowMs).toISOString(),
      serverNowIST: toIST(nowMs),
      serverNowISTFull: toISTFull(nowMs),

      kiteAuth,
      tokenAgeMinutes,
      ticksCached:      s.ticksCached,
      tickStoreSize,
      packetsReceived:  s.packetsReceived,
      undersizedPackets: (s as any).undersizedPackets ?? 0,
      lastConnectedAt: s.lastConnectedAt
        ? new Date(s.lastConnectedAt).toISOString()
        : null,
      lastConnectedAtIST: toIST(s.lastConnectedAt ?? null),
      lastError:       s.lastError,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
