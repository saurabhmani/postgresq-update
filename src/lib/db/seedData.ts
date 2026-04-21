/**
 * Quantorus365 — Seed historical market data
 *
 * Downloads ~2 years of daily EOD candles from Yahoo Finance for the
 * default backtest universe and writes them to the `candles` table.
 *
 *   npm run db:seed-data
 *
 * Without this, the signal engine has zero candles and every run
 * fails with `Insufficient candles: 0 < 80`. Safe to re-run — symbols
 * with >=200 candles already loaded are skipped.
 */

import fs from 'fs';
import path from 'path';

// Load .env.local first
try {
  const envFile = fs.readFileSync(path.resolve(process.cwd(), '.env.local'), 'utf-8');
  for (const line of envFile.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!process.env[k]) process.env[k] = v;
    }
  }
} catch {}

import 'tsconfig-paths/register';

async function main() {
  const { seedHistoricalData } = await import('@/lib/backtesting/data/seedHistoricalData');
  const { DEFAULT_BACKTEST_CONFIG } = await import('@/lib/backtesting/config/defaults');
  const { pg } = await import('./postgres');

  const range = process.argv[2] ?? '2y';
  const universe = DEFAULT_BACKTEST_CONFIG.universe;
  const benchmark = DEFAULT_BACKTEST_CONFIG.benchmarkSymbol;
  const symbols = Array.from(new Set([...universe, benchmark]));

  console.log(`── Quantorus365 seed historical data ──`);
  console.log(`Symbols:  ${symbols.length} (${universe.length} universe + 1 benchmark)`);
  console.log(`Range:    ${range}`);
  console.log('');

  const t0 = Date.now();
  const result = await seedHistoricalData(symbols, {
    range,
    onProgress: (p) => {
      const icon = p.status === 'ok' ? '✓' : p.status === 'skipped' ? '⏭' : '✗';
      console.log(`  ${icon} ${p.symbol.padEnd(20)} ${p.status.padEnd(8)} candles=${p.candlesLoaded}${p.error ? ` error=${p.error}` : ''}`);
    },
  });

  const elapsed = Date.now() - t0;
  console.log('');
  console.log(`── Summary (${elapsed}ms) ──`);
  console.log(`  seeded:  ${result.seeded}`);
  console.log(`  skipped: ${result.skipped} (already had ≥200 candles)`);
  console.log(`  failed:  ${result.failed}`);
  console.log(`  total candles written: ${result.totalCandles}`);

  await pg.close();
  process.exit(result.failed === symbols.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error('[seed-data] FAILED:', err);
  try {
    const { pg } = await import('./postgres');
    await pg.close();
  } catch {}
  process.exit(1);
});
