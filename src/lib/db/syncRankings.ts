/**
 * Quantorus365 — Populate the `rankings` table.
 *
 * The /api/ticker strip reads from rankings. On a fresh DB (or outside
 * market hours when the NSE movers feed is empty) rankings may be
 * empty and the ticker returns 0 items. Running this script triggers
 * `syncRankingsFromNse()` which:
 *
 *   1. Tries the NSE live movers feed (gainers/losers)
 *   2. Falls back to Yahoo Finance for NIFTY50 symbols
 *
 * and writes the result to `rankings`.
 *
 *   npm run db:sync-rankings
 */

import fs from 'fs';
import path from 'path';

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
  const { syncRankingsFromNse } = await import('@/services/dataSync');
  const { pg } = await import('./postgres');

  console.log('── Quantorus365 rankings sync ──');
  const t0 = Date.now();
  const result = await syncRankingsFromNse();
  const elapsed = Date.now() - t0;

  console.log(`  inserted: ${result.inserted}`);
  console.log(`  message:  ${result.message}`);
  console.log(`── done in ${elapsed}ms ──`);

  const { rows } = await pg.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM rankings`);
  console.log(`  rankings row count: ${rows[0]?.n ?? 0}`);

  await pg.close();
  process.exit(result.inserted > 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('[sync-rankings] FAILED:', err);
  try { const { pg } = await import('./postgres'); await pg.close(); } catch {}
  process.exit(1);
});
