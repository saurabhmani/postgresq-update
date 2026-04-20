// ════════════════════════════════════════════════════════════════
//  IndianAPIAdapter — PRIMARY source
//
//  Responsibilities:
//    • Single-purpose: HTTP to indianapi.in and nothing else.
//    • Normalizes every payload into the canonical types from
//      /src/types/market.ts before returning.
//    • Never decides fallback policy — that's MarketDataProvider's
//      job. This adapter only returns data or throws.
//
//  ─────────────────────────────────────────────────────────────────
//  ⚠  INTEGRATION CHECKLIST — CONFIRM BEFORE PRODUCTION CUTOVER:
//
//    1. INDIANAPI_BASE_URL    → set in .env
//    2. INDIANAPI_KEY         → set in .env (sent as X-Api-Key header)
//    3. Endpoint paths below  → match the plan you subscribed to.
//       The shapes here reflect the public sample payloads from
//       indianapi.in docs at time of writing — verify against the
//       dashboard response samples before shipping.
//    4. Field names in response mappers → verify with a live
//       `curl` for one symbol and one historical range.
//
//  If any assumption is wrong, the fix is a one-file change HERE —
//  MarketDataProvider + engines are insulated by the type contract.
// ════════════════════════════════════════════════════════════════

import axios, { AxiosError, AxiosInstance } from 'axios';
import { logger } from '@/lib/logger';
import type {
  CorporateIntel,
  Fundamentals,
  HistoricalCandle,
  HistoricalRange,
  HistoricalSeries,
  IndustryPeer,
  MarketSnapshot,
  MoversBucket,
  MoversResult,
  SymbolSearchHit,
} from '@/types/market';

const log = logger.child({ adapter: 'IndianAPI' });

const BASE_URL = process.env.INDIANAPI_BASE_URL ?? 'https://stock.indianapi.in';
const API_KEY  = process.env.INDIANAPI_KEY ?? '';
const TIMEOUT_MS = Number(process.env.INDIANAPI_TIMEOUT_MS ?? 2000);

if (!API_KEY) {
  // Soft warn: we don't want to crash an `npm run build` on CI that
  // doesn't have the key. The adapter will throw at call time instead.
  log.warn('INDIANAPI_KEY is not set — adapter will throw on every call until configured');
}

function http(): AxiosInstance {
  return axios.create({
    baseURL: BASE_URL,
    timeout: TIMEOUT_MS,
    headers: {
      'X-Api-Key': API_KEY,
      Accept: 'application/json',
    },
  });
}

// ── Raw response shapes (as documented by indianapi.in) ─────────────
//
// These are intentionally `any`-looking — we trust them only enough
// to extract the fields the mappers below actually reference, and the
// mapper itself is the authoritative contract. If IndianAPI changes
// a field name, only the mapper needs fixing.

interface RawStock {
  companyName?: string;
  tickerId?: string;
  currentPrice?: { BSE?: string; NSE?: string };
  percentChange?: string;
  yearHigh?: string;
  yearLow?: string;
  dayHigh?: string;
  dayLow?: string;
  volume?: string;
  open?: string;
  previousClose?: string;
  // Fundamentals (getCorporateIntel)
  industry?: string;
  sector?: string;
  marketCap?: string | number;
  peRatio?: string | number;
  eps?: string | number;
  dividendYield?: string | number;
  bookValue?: string | number;
  roe?: string | number;
  debtToEquity?: string | number;
}

function num(v: unknown): number {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function bestPrice(raw: RawStock): number {
  return num(raw.currentPrice?.NSE) || num(raw.currentPrice?.BSE);
}

// ── Public adapter surface ──────────────────────────────────────────

export class IndianAPIError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'IndianAPIError';
  }
}

async function request<T>(path: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!API_KEY) {
    throw new IndianAPIError('INDIANAPI_KEY not configured');
  }
  try {
    const res = await http().get<T>(path, { params });
    return res.data;
  } catch (err) {
    const ax = err as AxiosError;
    const status = ax.response?.status;
    throw new IndianAPIError(
      `GET ${path} failed: ${ax.message}${status ? ` (status=${status})` : ''}`,
      status,
    );
  }
}

/**
 * Live snapshot for a single NSE/BSE symbol.
 * Endpoint assumption: GET /stock?name=<symbol>
 */
export async function getQuote(symbol: string): Promise<MarketSnapshot> {
  const sym = symbol.trim().toUpperCase();
  const raw = await request<RawStock>('/stock', { name: sym });

  const price      = bestPrice(raw);
  const prevClose  = num(raw.previousClose);
  const change     = prevClose > 0 ? price - prevClose : 0;
  const changePct  = num(raw.percentChange) ||
                     (prevClose > 0 ? (change / prevClose) * 100 : 0);

  return {
    symbol: sym,
    price,
    ltp: price,
    change,
    changePercent: changePct,
    volume: num(raw.volume),
    open: num(raw.open),
    high: num(raw.dayHigh),
    low:  num(raw.dayLow),
    prevClose,
    timestamp: Date.now(),
  };
}

/**
 * Historical OHLCV candles.
 * Endpoint assumption: GET /historical_data?stock_name=<sym>&period=<range>
 */
export async function getHistorical(
  symbol: string,
  range: HistoricalRange,
): Promise<HistoricalSeries> {
  const sym = symbol.trim().toUpperCase();
  const raw = await request<{
    datasets?: Array<{ metric?: string; values?: Array<[string, string]> }>;
  }>('/historical_data', { stock_name: sym, period: range });

  // IndianAPI returns parallel arrays keyed by metric (Price / Volume
  // / etc). We align them by date. If the shape differs on your plan,
  // this is the one block to rewrite.
  const byDate = new Map<string, Partial<HistoricalCandle> & { t: number }>();
  for (const ds of raw.datasets ?? []) {
    const metric = (ds.metric ?? '').toLowerCase();
    for (const [dateStr, valueStr] of ds.values ?? []) {
      const t = Date.parse(dateStr);
      if (!Number.isFinite(t)) continue;
      const bucket = byDate.get(dateStr) ?? { t };
      const v = num(valueStr);
      if (metric.includes('price')) bucket.c = v;
      else if (metric.includes('volume')) bucket.v = v;
      else if (metric.includes('high')) bucket.h = v;
      else if (metric.includes('low'))  bucket.l = v;
      else if (metric.includes('open')) bucket.o = v;
      byDate.set(dateStr, bucket);
    }
  }

  const candles: HistoricalCandle[] = [...byDate.values()]
    .map(b => ({
      t: b.t,
      o: b.o ?? b.c ?? 0,
      h: b.h ?? b.c ?? 0,
      l: b.l ?? b.c ?? 0,
      c: b.c ?? 0,
      v: b.v ?? 0,
    }))
    .sort((a, b) => a.t - b.t);

  return { symbol: sym, range, candles };
}

/** Endpoint assumption: GET /industry_search?query=<q> */
export async function searchSymbol(query: string): Promise<SymbolSearchHit[]> {
  const raw = await request<Array<{ symbol?: string; companyName?: string; exchange?: string; type?: string }>>(
    '/industry_search',
    { query },
  );
  return (raw ?? [])
    .filter(h => h.symbol)
    .map(h => ({
      symbol: String(h.symbol).toUpperCase(),
      name: h.companyName ?? h.symbol ?? '',
      exchange: h.exchange,
      type: h.type,
    }));
}

/** Endpoint assumption: GET /trending */
export async function getMovers(): Promise<MoversResult> {
  const raw = await request<{
    trending_stocks?: { top_gainers?: RawStock[]; top_losers?: RawStock[] };
  }>('/trending');
  const mapBucket = (s: RawStock): MoversBucket => ({
    symbol: String(s.tickerId ?? '').toUpperCase(),
    price: bestPrice(s),
    changePercent: num(s.percentChange),
  });
  return {
    gainers:    (raw.trending_stocks?.top_gainers ?? []).map(mapBucket),
    losers:     (raw.trending_stocks?.top_losers  ?? []).map(mapBucket),
    mostActive: [],  // not exposed on trending endpoint
  };
}

/** Endpoint assumption: GET /stock?name=<sym> (same payload as getQuote) */
export async function getCorporateIntel(symbol: string): Promise<CorporateIntel> {
  const sym = symbol.trim().toUpperCase();
  const raw = await request<RawStock>('/stock', { name: sym });
  return {
    symbol: sym,
    companyName: raw.companyName ?? sym,
    sector:   raw.sector,
    industry: raw.industry,
    marketCap:     num(raw.marketCap)      || undefined,
    pe:            num(raw.peRatio)        || undefined,
    eps:           num(raw.eps)            || undefined,
    dividendYield: num(raw.dividendYield)  || undefined,
    bookValue:     num(raw.bookValue)      || undefined,
    roe:           num(raw.roe)            || undefined,
    debtToEquity:  num(raw.debtToEquity)   || undefined,
  };
}

/**
 * Fundamentals — aggregates valuation, profitability, leverage, growth,
 * forecasts, and analyst targets into one normalized response.
 *
 * We intentionally fan out to three endpoints in parallel — /stock,
 * /stock_forecasts, /stock_target_price — because no single endpoint
 * returns everything this interface advertises. Callers get a
 * best-effort merge; missing fields stay `undefined` (never zeroed).
 */
export async function getFundamentals(symbol: string): Promise<Fundamentals> {
  const sym = symbol.trim().toUpperCase();
  interface RawForecast {
    revenue_growth_yoy?: number | string;
    earnings_growth_yoy?: number | string;
  }
  interface RawTarget {
    target_price?: number | string;
    rating_avg?: number | string;
    analyst_count?: number | string;
  }

  const [stock, forecasts, targets] = await Promise.all([
    request<RawStock & { pb?: unknown; ps?: unknown; peg?: unknown;
                         evToEbitda?: unknown; roa?: unknown; roce?: unknown;
                         netMargin?: unknown; operatingMargin?: unknown;
                         interestCoverage?: unknown; payoutRatio?: unknown;
                       }>('/stock', { name: sym }).catch(() => ({} as RawStock)),
    request<RawForecast>('/stock_forecasts',    { stock_name: sym }).catch(() => ({} as RawForecast)),
    request<RawTarget>('/stock_target_price', { stock_name: sym }).catch(() => ({} as RawTarget)),
  ]);

  return {
    symbol: sym,
    companyName: stock.companyName ?? sym,
    pe:            num((stock as RawStock).peRatio) || undefined,
    pb:            num((stock as { pb?: unknown }).pb) || undefined,
    ps:            num((stock as { ps?: unknown }).ps) || undefined,
    peg:           num((stock as { peg?: unknown }).peg) || undefined,
    evToEbitda:    num((stock as { evToEbitda?: unknown }).evToEbitda) || undefined,
    roe:           num(stock.roe) || undefined,
    roa:           num((stock as { roa?: unknown }).roa) || undefined,
    roce:          num((stock as { roce?: unknown }).roce) || undefined,
    netMargin:     num((stock as { netMargin?: unknown }).netMargin) || undefined,
    operatingMargin: num((stock as { operatingMargin?: unknown }).operatingMargin) || undefined,
    debtToEquity:  num(stock.debtToEquity) || undefined,
    interestCoverage: num((stock as { interestCoverage?: unknown }).interestCoverage) || undefined,
    revenueGrowthYoY:  num(forecasts.revenue_growth_yoy)  || undefined,
    earningsGrowthYoY: num(forecasts.earnings_growth_yoy) || undefined,
    dividendYield: num(stock.dividendYield) || undefined,
    payoutRatio:   num((stock as { payoutRatio?: unknown }).payoutRatio) || undefined,
    analystTargetPrice: num(targets.target_price)  || undefined,
    analystRatingAvg:   num(targets.rating_avg)    || undefined,
    analystCount:       num(targets.analyst_count) || undefined,
    asOf: Date.now(),
  };
}

/** Endpoint assumption: GET /industry_peers?stock_name=<sym> */
export async function getIndustryPeers(symbol: string): Promise<IndustryPeer[]> {
  const sym = symbol.trim().toUpperCase();
  const raw = await request<Array<RawStock>>('/industry_peers', { stock_name: sym });
  return (raw ?? []).map(p => ({
    symbol: String(p.tickerId ?? '').toUpperCase(),
    name: p.companyName ?? '',
    price: bestPrice(p),
    changePercent: num(p.percentChange),
    marketCap: num(p.marketCap) || undefined,
    pe:        num(p.peRatio)   || undefined,
  }));
}
