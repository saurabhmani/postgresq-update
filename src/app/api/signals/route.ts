/**
 * GET /api/signals
 *
 * All signals come from the centralized q365_signals table.
 * Pipeline writes once → all pages read from here.
 *
 * Actions:
 *   ?action=top     — top N signals by opportunity score (default)
 *   ?action=all     — all active signals
 *   ?action=stats   — 7-day signal statistics
 *   ?action=instrument&symbol=TCS — live per-instrument deep analysis (keeps real-time search)
 *   ?action=history&symbol=TCS    — signal history for a symbol
 */
import { NextRequest, NextResponse }  from 'next/server';
import { requireSession }             from '@/lib/session';
import { db }                         from '@/lib/db';
import {
  getActiveSignals,
  getTopSignals,
  getSignalStats,
  getStrategyBreakdowns,
  getStrategyBreakdownsBatch,
}                                     from '@/lib/signal-engine/repository/readSignals';
import {
  generateSignal,
  opportunityScore,
}                                     from '@/lib/signal-engine/live/analyzeInstrument';
import { applyLiveSanity }            from '@/lib/signal-engine/live/validateAgainstLive';
import { checkCandleFreshness }       from '@/lib/signal-engine/live/candleFreshnessGuard';
import { getTicker, tryGetLiveTick, isFresh }  from '@/lib/marketData/kiteTicker';
import { fetchFromYahooCached }        from '@/lib/marketData/priceCache';
import { getMarketStatus }             from '@/lib/marketData/marketHours';

export const dynamic   = 'force-dynamic';
export const revalidate = 0;

// ── Live-price enrichment ───────────────────────────────────────
//
// CRITICAL CONTRACT:
//
//   q365_signals.ltp  = IMMUTABLE snapshot of price at signal
//                        generation time. This is the ENTRY.
//                        Never overwrite it.
//
//   row.livePrice     = the current market price. Populated here
//                        per request. Changes every tick.
//
//   row.livePChange   = current % change for live display.
//
// The UI must render ENTRY from `ltp` (frozen) and CURRENT from
// `livePrice` (fresh). Mutating `row.ltp` in place with a live
// quote used to make "entry price" drift with the market in the
// UI table — the exact bug this separation prevents.
//
// LIVE-PRICE RESOLUTION: Kite primary, Yahoo fallback. Those are
// the only two upstreams permitted anywhere in the system.
//   1. tryGetLiveTick(symbol) → Kite tick cache, strict freshness
//   2. If Kite has no fresh tick → fetchFromYahooCached(symbol)
//   3. If both miss → livePrice = null (UI renders '—')
//
// When livePrice is null, the UI must fall back to rendering
// the frozen entry with a visual "stale" indicator — NOT a
// different price from a different source.
async function enrichWithLiveLtp<
  T extends {
    tradingsymbol?: string;
    symbol?: string;
    ltp?: number | null;
    pct_change?: number | null;
    livePrice?:   number | null;
    livePChange?: number | null;
    liveSource?:  string | null;
    liveTickTs?:  number | null;
  }
>(rows: T[]): Promise<T[]> {
  if (rows.length === 0) return rows;

  const t0 = Date.now();

  // KITE PRIMARY, YAHOO FALLBACK.
  //
  //   1. tryGetLiveTick(symbol) → Kite tick cache, strict freshness
  //      (3s default from MAX_KITE_AGE_MS).
  //   2. If Kite has no fresh tick → fetchFromYahooCached(symbol).
  //      Yahoo is 15-min delayed for equities; acceptable here
  //      because the UI renders source='yahoo' with a Y badge, so
  //      the user can see the data is delayed rather than stale.
  //   3. If Yahoo also fails → livePrice = null. The UI renders '—'
  //      (it explicitly does NOT reuse the frozen entry price).
  //
  // Concurrency: Yahoo fallback is fetched in parallel with a cap
  // so enriching 111 rows doesn't serialize into a 30s request.
  // The priceCache layer adds 2s TTL + in-flight dedup on top.
  const YAHOO_CONCURRENCY = 10;

  // Pass 1 — Kite cache (sync, O(rows))
  const needsYahoo: Array<{ row: typeof rows[number]; sym: string }> = [];
  for (const row of rows) {
    const sym = (row.tradingsymbol ?? row.symbol ?? '').toString().toUpperCase();
    if (!sym) {
      row.livePrice   = null;
      row.livePChange = null;
      row.liveSource  = 'none';
      continue;
    }
    const tick = tryGetLiveTick(sym);
    // Freshness rules:
    //   • tick ≤ 3s old     → serve from Kite ("live")
    //   • tick 3–30s old    → serve from Kite but flag as "aging"
    //                          so the UI shows an amber dot
    //   • tick > 30s old    → treat as STALE; emit a [STALE] log
    //                          line once per stale hit and force
    //                          the row through the Yahoo fallback
    //   • no tick at all    → straight to Yahoo (silent)
    const STALE_MS = 30_000;
    if (tick && tick.lastPrice != null && isFresh(tick)) {
      row.livePrice   = tick.lastPrice;
      row.livePChange = tick.pChange ?? null;
      row.liveSource  = 'kite';
      row.liveTickTs  = tick.ts ?? null;
    } else if (tick && tick.lastPrice != null && isFresh(tick, STALE_MS)) {
      // Aging but still within 30s — trust the last Kite tick.
      row.livePrice   = tick.lastPrice;
      row.livePChange = tick.pChange ?? null;
      row.liveSource  = 'kite';
      row.liveTickTs  = tick.ts ?? null;
    } else {
      if (tick && tick.ts) {
        const ageMs = Date.now() - tick.ts;
        if (ageMs > STALE_MS) {
          console.log(
            `[STALE] symbol=${sym} kite_age=${Math.round(ageMs / 1000)}s ` +
            `threshold=30s → falling back to yahoo`,
          );
        }
      }
      row.livePrice   = null;
      row.livePChange = null;
      row.liveSource  = null;
      row.liveTickTs  = null;
      needsYahoo.push({ row, sym });
    }
  }

  // Pass 2 — Yahoo fallback (bounded parallel)
  if (needsYahoo.length > 0) {
    let cursor = 0;
    async function worker(): Promise<void> {
      while (true) {
        const i = cursor++;
        if (i >= needsYahoo.length) return;
        const { row, sym } = needsYahoo[i];
        try {
          const res = await fetchFromYahooCached(sym);
          if (res.price != null) {
            row.livePrice   = res.price;
            row.livePChange = res.pChange ?? null;
            row.liveSource  = 'yahoo';
          } else {
            row.liveSource = 'none';
          }
        } catch {
          row.liveSource = 'none';
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(YAHOO_CONCURRENCY, needsYahoo.length) }, worker),
    );
  }

  const bySource: Record<string, number> = {};
  let totalLive = 0;
  for (const r of rows) {
    const src = (r.liveSource ?? 'none').toString();
    bySource[src] = (bySource[src] ?? 0) + 1;
    if (r.livePrice != null) totalLive++;
  }
  const parts = Object.entries(bySource)
    .map(([k, v]) => `${k}=${v}`)
    .join('  ');
  const kiteCount   = bySource.kite  ?? 0;
  const yahooCount  = bySource.yahoo ?? 0;
  const noneCount   = bySource.none  ?? 0;
  const kiteRatio   = rows.length > 0 ? Math.round((kiteCount  / rows.length) * 100) : 0;
  const yahooRatio  = rows.length > 0 ? Math.round((yahooCount / rows.length) * 100) : 0;

  // Honest freshness label that reflects the three real states:
  //
  //   LIVE        — Kite WebSocket ticks are flowing (≥50% rows)
  //   NEAR_LIVE   — market is OPEN and Yahoo is serving (<1m lag,
  //                 works without a Kite login; still actionable)
  //   LAST_CLOSE  — market is CLOSED, Yahoo returns last-traded
  //                 price from the previous session (expected;
  //                 nothing is "real-time" when nothing trades)
  //   NO_DATA     — both upstreams missed the row
  //
  // The previous log printed `real_time=NO ✗` whenever Kite wasn't
  // the majority source, which looked like a failure in a closed
  // market or a dropped Kite login — but the Yahoo fallback was
  // working fine. This labelling tells the truth instead.
  const market = getMarketStatus();
  let freshnessLabel: string;
  if (kiteCount > 0 && kiteCount >= rows.length * 0.5) {
    freshnessLabel = 'LIVE (kite)';
  } else if (yahooCount > 0 && market.isOpen) {
    freshnessLabel = 'NEAR_LIVE (yahoo, kite-login=' +
      (kiteCount > 0 ? 'partial' : 'missing') + ')';
  } else if (yahooCount > 0) {
    freshnessLabel = 'LAST_CLOSE (market closed — yahoo)';
  } else if (noneCount === rows.length) {
    freshnessLabel = 'NO_DATA (both upstreams failed)';
  } else {
    freshnessLabel = 'PARTIAL';
  }

  console.log(
    `[DATA SOURCE] path=LIVE  channel=KITE+YAHOO  rows=${rows.length}  ` +
    `live=${totalLive}  ${parts}  ` +
    `status=${freshnessLabel}  elapsed=${Date.now() - t0}ms`,
  );
  console.log(
    `[DATA] kite_ratio=${kiteRatio}%  yahoo_ratio=${yahooRatio}%  ` +
    `market=${market.isOpen ? 'OPEN' : 'CLOSED'}`,
  );

  return rows;
}

// ── Freshness probe ─────────────────────────────────────────────
// Assembles a single object describing exactly where every layer
// of the data pipeline stands in time:
//
//   server_now                current server wall clock
//   signal_latest_generated   most recent q365_signals.generated_at
//   signal_oldest_generated   oldest among the rows returned
//   signal_age_minutes        (server_now - signal_latest_generated)/60s
//   candle_latest_ts          max(ts) in market_data_daily — i.e. the
//                             newest daily bar the pipeline COULD have
//                             consumed on its last run
//   candle_age_hours          (server_now - candle_latest_ts)/3600s
//   tick_ws_state             kite WS state
//   tick_subscribed           symbols the ticker is subscribed to
//   tick_newest_age_ms        age of the newest tick in the cache
//   tick_oldest_age_ms        age of the oldest tick in the cache
//
// The UI and server log consume this directly so there is ONE
// place to look when the question "is this data from today?"
// comes up. If any field disagrees with the wall clock the
// answer is self-evident.
async function buildFreshnessProbe(rows: any[]) {
  const serverNow = Date.now();

  // 1. Signal freshness — derived from the rows we're about to return
  let signalLatest: number | null = null;
  let signalOldest: number | null = null;
  for (const r of rows) {
    const ts = r?.generated_at ? new Date(r.generated_at).getTime() : null;
    if (!ts || Number.isNaN(ts)) continue;
    if (signalLatest == null || ts > signalLatest) signalLatest = ts;
    if (signalOldest == null || ts < signalOldest) signalOldest = ts;
  }

  // 2. Candle freshness — max(ts) in market_data_daily. This is the
  //    newest daily bar the pipeline could have consumed. If this
  //    is yesterday's date you KNOW the engine ran on yesterday.
  let candleLatest: number | null = null;
  try {
    const r = await db.query(
      `SELECT EXTRACT(EPOCH FROM MAX(ts))::bigint AS ts FROM market_data_daily`,
    );
    const raw = (r.rows[0] as any)?.ts;
    candleLatest = raw ? Number(raw) * 1000 : null;
  } catch (e: any) {
    console.warn('[API/signals] candle freshness probe failed:', e?.message);
  }

  // 3. Tick freshness — scan the ticker's in-memory cache
  let tickNewestAge: number | null = null;
  let tickOldestAge: number | null = null;
  let tickerStatus: any = null;
  try {
    const ticker = getTicker();
    tickerStatus = ticker.getStatus();
    // Sample up to first 30 cached ticks to avoid walking thousands
    const anyTicker = ticker as any;
    const map: Map<any, any> | undefined = anyTicker.ticks;
    if (map && typeof map.values === 'function') {
      let i = 0;
      for (const t of map.values()) {
        if (!t?.ts) continue;
        const age = serverNow - t.ts;
        if (tickNewestAge == null || age < tickNewestAge) tickNewestAge = age;
        if (tickOldestAge == null || age > tickOldestAge) tickOldestAge = age;
        if (++i >= 30) break;
      }
    }
  } catch {}

  const market = getMarketStatus();

  const probe = {
    server_now:             new Date(serverNow).toISOString(),
    market_open:             market.isOpen,
    market_state:            market.state,
    market_label:            market.label,
    signal_latest_generated: signalLatest ? new Date(signalLatest).toISOString() : null,
    signal_oldest_generated: signalOldest ? new Date(signalOldest).toISOString() : null,
    signal_age_minutes:      signalLatest ? Math.round((serverNow - signalLatest) / 60_000) : null,
    candle_latest_ts:        candleLatest ? new Date(candleLatest).toISOString() : null,
    candle_age_hours:        candleLatest ? Math.round((serverNow - candleLatest) / 3_600_000 * 10) / 10 : null,
    tick_ws_state:           tickerStatus?.state ?? 'unknown',
    tick_subscribed:         tickerStatus?.subscribed ?? 0,
    tick_cached:             tickerStatus?.ticksCached ?? 0,
    tick_newest_age_ms:      tickNewestAge,
    tick_oldest_age_ms:      tickOldestAge,
  };

  return probe;
}

export async function GET(req: NextRequest) {
  try { await requireSession(); }
  catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }); }

  const { searchParams } = req.nextUrl;
  const action       = searchParams.get('action') || 'top';
  const symParam     = searchParams.get('symbol')?.trim().replace(/\s+/g, '') || null;
  const keyParam     = searchParams.get('key')?.trim().replace(/\s+/g, '') || null;
  const limit        = Math.min(parseInt(searchParams.get('limit') || '20'), 10000);
  const forceRefresh = searchParams.get('forceRefresh') === 'true';

  const reqStart = Date.now();

  // Auto-refresh: when the client asks for fresh signals, look at the
  // most recent generated_at on disk. If it's older than 5 min (or there
  // are no rows at all), trigger the pipeline in-process so the GET
  // below returns rows generated in this same request. This replaces
  // the missing local cron — production has PM2 firing the scheduler
  // every few minutes, localhost does not, so /signals would otherwise
  // keep showing whatever batch was last written manually.
  if (forceRefresh && (action === 'top' || action === 'all')) {
    try {
      const { rows: freshRows } = await db.query(
        `SELECT EXTRACT(EPOCH FROM MAX(generated_at))::bigint AS ts
         FROM q365_signals
         WHERE status IN ('active','watchlist','flagged')`
      );
      const latestTs = (freshRows[0] as any)?.ts ? Number((freshRows[0] as any).ts) : 0;
      const ageSec = latestTs ? Math.floor(Date.now() / 1000) - latestTs : Infinity;
      console.log(`[API/signals] forceRefresh: latest generated_at age=${Number.isFinite(ageSec) ? ageSec + 's' : 'never'}`);

      if (ageSec > 3600) {
        // Stale signals (>1h). Kick off the pipeline in the background
        // and let THIS request return the existing rows immediately —
        // a 90-second blocking pipeline makes the /signals page look
        // frozen on "Loading signals from database". The client's
        // next poll will pick up the freshly-written batch once the
        // background task finishes. A per-process guard prevents
        // concurrent refresh runs from piling up.
        if (!(globalThis as any).__signalsPipelineInFlight) {
          (globalThis as any).__signalsPipelineInFlight = true;
          const pipeStart = Date.now();
          (async () => {
            try {
              const candleFresh = await checkCandleFreshness();
              if (!candleFresh.ok) {
                console.warn('[API/signals] background refresh SKIPPED — stale candles:', candleFresh.reason);
                return;
              }
              console.log('[API/signals] data is stale (>1h) — triggering pipeline in background');
              const [{ generatePhase4Signals, DEFAULT_PHASE3_CONFIG }, { migrateSignalEngine }, { ensureSignalEngineSchemas }] = await Promise.all([
                import('@/lib/signal-engine'),
                import('@/lib/db/migrateSignalEngine'),
                import('@/lib/signal-engine/repository/ensureSchemas'),
              ]);
              await migrateSignalEngine().catch(() => {});
              await ensureSignalEngineSchemas().catch(() => {});

              const candleProvider = {
                async fetchDailyCandles(symbol: string) {
                  // NEWEST 300, re-sorted ASC. Plain ASC+LIMIT returns oldest.
                  const r = await db.query(
                    `SELECT ts, open, high, low, close, volume FROM (
                       SELECT ts, open, high, low, close, volume
                       FROM market_data_daily WHERE symbol = ?
                       ORDER BY ts DESC LIMIT 300
                     ) t
                     ORDER BY ts ASC`,
                    [symbol],
                  );
                  return r.rows.map((row: any) => ({
                    ts: row.ts,
                    open: Number(row.open), high: Number(row.high),
                    low: Number(row.low),   close: Number(row.close),
                    volume: Number(row.volume),
                  }));
                },
              };
              const portfolio = {
                capital: DEFAULT_PHASE3_CONFIG.defaultCapital,
                cashAvailable: DEFAULT_PHASE3_CONFIG.defaultCapital,
                openPositions: [],
                pendingSignals: [],
              };
              const result = await generatePhase4Signals(
                candleProvider as any, portfolio as any,
                undefined, undefined, undefined, undefined,
                { generationSource: 'api:signals:auto-refresh' },
              );
              console.log(`[API/signals] background pipeline complete  ${Date.now() - pipeStart}ms  signals=${result.signals.length}`);
            } catch (pipeErr: any) {
              console.warn('[API/signals] background refresh failed:', pipeErr?.message);
            } finally {
              (globalThis as any).__signalsPipelineInFlight = false;
            }
          })();
        } else {
          console.log('[API/signals] background refresh already in flight — skipping trigger');
        }
      } else {
        console.log('[API/signals] data is fresh — skipping pipeline');
      }
    } catch (e: any) {
      console.warn('[API/signals] freshness probe failed:', e?.message);
    }
  }

  try {
    // ── Single instrument — live analysis (keep for deep search) ──
    if (action === 'instrument' && (symParam || keyParam)) {
      const identifier = symParam ?? keyParam!;
      const sym  = identifier.includes('|') ? identifier.split('|')[1].toUpperCase() : identifier.toUpperCase();
      const ikey = identifier.includes('|') ? identifier : `NSE_EQ|${sym}`;

      const dbResult = await db.query(
        `SELECT tradingsymbol, exchange, instrument_key FROM instruments
         WHERE tradingsymbol=? OR instrument_key=? LIMIT 1`,
        [sym, ikey]
      ).catch(() => ({ rows: [] }));

      const inst = (dbResult.rows[0] as any) ?? {
        tradingsymbol: sym, exchange: 'NSE', instrument_key: ikey,
      };
      if (!inst.tradingsymbol) {
        return NextResponse.json({ error: 'Instrument not found' }, { status: 404 });
      }

      const signal = await generateSignal(inst.instrument_key, inst.tradingsymbol, inst.exchange);
      if (!signal) {
        return NextResponse.json({ error: 'No data available' }, { status: 503 });
      }

      if (signal.rejection_reasons.length > 0) {
        return NextResponse.json({
          signal:            null,
          approved:          false,
          rejection_reasons: signal.rejection_reasons,
          rejection_codes:   signal.rejection_codes,
          soft_warnings:     signal.soft_warnings,
          factor_scores:     signal.factor_scores,
          confidence_score:  signal.confidence,
          composite_score:   Math.round(signal.score_raw * 100),
          portfolio_fit:     signal.portfolio_fit,
          conviction_band:   signal.conviction_band,
          regime:            signal.regime,
          scenario_tag:      signal.scenario_tag,
          market_stance:     signal.market_stance,
        });
      }

      return NextResponse.json({
        signal,
        approved:           true,
        opportunity_score:  opportunityScore(signal),
        conviction_band:    signal.conviction_band,
        confidence_score:   signal.confidence,
        risk_score:         signal.risk_score,
        portfolio_fit_score:signal.portfolio_fit,
        scenario_tag:       signal.scenario_tag,
        market_stance:      signal.market_stance,
        regime_alignment:   signal.regime_alignment,
      });
    }

    // ── Top signals from DB ──────────────────────────────────────
    if (action === 'top') {
      const signals = await getTopSignals(limit);
      const audits  = await getStrategyBreakdownsBatch(
        signals.map((s: any) => s.id).filter(Boolean),
      );
      const enriched = await enrichWithLiveLtp(signals.map((s: any) => {
        const audit = audits.get(s.id);
        return {
          ...s,
          winning_strategy: audit?.winning_strategy ?? null,
          strategies:       audit?.strategies ?? [],
        };
      }));
      // Reconcile frozen signals against the live tick: penalise
      // soft adverse moves, drop hard ones and stopped-out rows.
      applyLiveSanity(enriched as any[]);
      const filtered = (enriched as any[]).filter(r => !r.live_invalidated);
      const freshness = await buildFreshnessProbe(filtered);
      return NextResponse.json(
        { signals: filtered, count: filtered.length, source: 'database', freshness },
        { headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } },
      );
    }

    // ── All active signals from DB ───────────────────────────────
    if (action === 'all') {
      // Fetch a wider window than we'll return so the post-query
      // sort + cap reflects the full universe, not the top of an
      // arbitrary DB ORDER BY. limit param caps the final return,
      // not the upstream fetch.
      const fetchWindow = Math.max(limit, 200);
      const signals = await getActiveSignals(fetchWindow);
      const totalGenerated = signals.length;

      const audits  = await getStrategyBreakdownsBatch(
        signals.map((s: any) => s.id).filter(Boolean),
      );
      const enriched = await enrichWithLiveLtp(signals.map((s: any) => {
        const audit = audits.get(s.id);
        return {
          ...s,
          winning_strategy: audit?.winning_strategy ?? null,
          strategies:       audit?.strategies ?? [],
        };
      }));
      applyLiveSanity(enriched as any[]);
      const droppedCount = (enriched as any[]).filter(r => r.live_invalidated).length;
      const filtered = (enriched as any[]).filter(r => !r.live_invalidated);
      if (droppedCount > 0) {
        console.log(`[API/signals] live-sanity dropped ${droppedCount}/${enriched.length} rows (adverse live move / stopped out)`);
      }

      // ── Post-generation filter + ranking ─────────────────────
      // The pipeline now retains the FULL distribution. Apply the
      // quality floor here (FINAL_CONFIDENCE_FLOOR = 50), then
      // sort by confidence desc with opportunity_score as a stable
      // tiebreaker, then take the top 50.
      const { DEFAULT_PHASE1_CONFIG, FINAL_CONFIDENCE_FLOOR } = await import('@/lib/signal-engine/constants/signalEngine.constants');

      const afterFilter = filtered.filter((r: any) => {
        const c = Number(r.confidence_score ?? r.confidence ?? 0);
        return c >= FINAL_CONFIDENCE_FLOOR;
      });
      const ranked = [...afterFilter].sort((a, b) => {
        const ac = Number(a.confidence_score ?? a.confidence ?? 0);
        const bc = Number(b.confidence_score ?? b.confidence ?? 0);
        if (bc !== ac) return bc - ac;
        const ao = Number(a.opportunity_score ?? 0);
        const bo = Number(b.opportunity_score ?? 0);
        return bo - ao;
      });
      const shown = ranked.slice(0, 50);

      console.log('[SIGNAL ENGINE]', {
        universe:    DEFAULT_PHASE1_CONFIG.universe.length,
        generated:   totalGenerated,
        afterFilter: afterFilter.length,
        returned:    shown.length,
      });

      const freshness = await buildFreshnessProbe(shown);
      return NextResponse.json(
        { signals: shown, count: shown.length, total_generated: totalGenerated, source: 'database', freshness },
        { headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } },
      );
    }

    // ── Strategy breakdown audit for one signal ──────────────────
    if (action === 'breakdowns') {
      const id = Number(searchParams.get('id') ?? searchParams.get('signal_id') ?? '0');
      if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 });
      const audit = await getStrategyBreakdowns(id);
      return NextResponse.json(audit);
    }

    // ── Signal stats (7-day) ─────────────────────────────────────
    if (action === 'stats') {
      const stats = await getSignalStats();
      return NextResponse.json(stats);
    }

    // ── Signal history for a symbol ──────────────────────────────
    if (action === 'history') {
      const sym = symParam ?? keyParam ?? '';
      if (!sym) return NextResponse.json({ error: 'symbol required' }, { status: 400 });
      const { rows } = await db.query(`
        SELECT direction, signal_type, confidence_score, confidence_band,
               risk_score, risk_band, opportunity_score,
               entry_price, stop_loss, target1, risk_reward,
               market_regime, market_stance, scenario_tag,
               generated_at
        FROM q365_signals
        WHERE symbol=?
        ORDER BY generated_at DESC LIMIT 20
      `, [sym.toUpperCase()]);
      return NextResponse.json({ history: rows, symbol: sym });
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err: any) {
    console.error('[/api/signals]', err?.message);
    return NextResponse.json({ error: 'Server error', details: err?.message }, { status: 500 });
  }
}
