/**
 * Quantorus365 — Unified database setup.
 *
 * ONE command to bring a fresh Postgres database to a runnable state:
 *
 *   npm run db:setup
 *
 * Runs, in order:
 *   1. SQL migrations from migrations/postgres/*.sql (via ops._migrations tracking)
 *   2. ensureAllSchemas() — core/portfolio/signal/news/manipulation tables + all
 *      idempotent ALTER TABLE ADD COLUMN IF NOT EXISTS statements that patch
 *      any drift on pre-existing databases
 *   3. ensureSignalEngineSchemas() — Phase 3/4 audit tables + market_data_daily VIEW
 *   4. seedUsers() — only if SEED_ADMIN_PASSWORD / SEED_JOHN_PASSWORD /
 *      SEED_PRIYA_PASSWORD are present in .env.local; otherwise skipped silently
 *
 * Safe to re-run: every step is idempotent.
 */

import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';

// ── Load .env.local BEFORE any @/ import touches config ────────────
try {
  const envFile = fs.readFileSync(path.resolve(process.cwd(), '.env.local'), 'utf-8');
  for (const line of envFile.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!process.env[key]) process.env[key] = val;
    }
  }
} catch { /* env file optional in CI */ }

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations/postgres');

// ── Step 1: SQL migrations ─────────────────────────────────────────
async function runMigrations(): Promise<{ applied: number; skipped: number; drift: number }> {
  const { pg } = await import('./postgres');

  if (!fs.existsSync(MIGRATIONS_DIR)) {
    console.log(`[setup] migrations dir not found (${MIGRATIONS_DIR}) — skipping SQL migration step`);
    return { applied: 0, skipped: 0, drift: 0 };
  }

  await pg.query(`
    CREATE SCHEMA IF NOT EXISTS ops;
    CREATE TABLE IF NOT EXISTS ops._migrations (
      version     TEXT        PRIMARY KEY,
      filename    TEXT        NOT NULL,
      checksum    TEXT        NOT NULL,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const { rows: appliedRows } = await pg.query<{ version: string; checksum: string }>(
    `SELECT version, checksum FROM ops._migrations`,
  );
  const applied = new Map(appliedRows.map(r => [r.version, r.checksum]));

  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.sql') && !f.startsWith('_'))
    .sort();

  let appliedCount = 0;
  let skippedCount = 0;
  let driftCount = 0;

  for (const filename of files) {
    const m = filename.match(/^(\d+)_/);
    if (!m) {
      console.warn(`[setup] skipping ${filename} — no numeric prefix`);
      continue;
    }
    const version = m[1];
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');

    const existing = applied.get(version);
    if (existing) {
      if (existing !== checksum) {
        driftCount++;
        console.warn(
          `[setup] ⚠ drift in ${filename} — file changed since last apply. ` +
          `Add a new migration instead of editing.`
        );
      }
      skippedCount++;
      continue;
    }

    console.log(`[setup] applying migration ${filename}`);
    await pg.tx(async (client) => {
      await client.query(sql);
      await client.query(
        `INSERT INTO ops._migrations (version, filename, checksum)
         VALUES ($1, $2, $3)
         ON CONFLICT (version) DO UPDATE SET
           filename   = EXCLUDED.filename,
           checksum   = EXCLUDED.checksum,
           applied_at = NOW()`,
        [version, filename, checksum],
      );
    });
    appliedCount++;
  }

  return { applied: appliedCount, skipped: skippedCount, drift: driftCount };
}

// ── Step 2/3: Schemas (ensureAll + signal-engine) ──────────────────
async function runEnsureSchemas(): Promise<{ coreOk: boolean; signalEngineOk: boolean; coreFailed: number }> {
  const { ensureSchemasSafely } = await import('./ensureSchemasSafely');
  const r = await ensureSchemasSafely();
  if (r.coreError) console.warn(`[setup] core schemas error: ${r.coreError}`);
  if (r.signalEngineError) console.warn(`[setup] signal-engine schemas error: ${r.signalEngineError}`);
  return { coreOk: r.coreOk, signalEngineOk: r.signalEngineOk, coreFailed: r.coreFailed };
}

// ── Step 4: Seed users (optional) ──────────────────────────────────
async function runSeedUsers(): Promise<{ created: number; skipped: number; noOp: boolean }> {
  const { pg } = await import('./postgres');

  const admin = process.env.SEED_ADMIN_PASSWORD;
  const john = process.env.SEED_JOHN_PASSWORD;
  const priya = process.env.SEED_PRIYA_PASSWORD;

  if (!admin && !john && !priya) {
    return { created: 0, skipped: 0, noOp: true };
  }

  const USERS = [
    admin ? { email: 'admin@quantorus365.in', name: 'Admin',      password: admin, role: 'admin' } : null,
    john  ? { email: 'john@quantorus365.in',  name: 'John Doe',   password: john,  role: 'user'  } : null,
    priya ? { email: 'priya@quantorus365.in', name: 'Priya Shah', password: priya, role: 'user'  } : null,
  ].filter((u): u is { email: string; name: string; password: string; role: string } => u !== null);

  let created = 0;
  let skipped = 0;
  for (const u of USERS) {
    if (u.password.length < 8) {
      console.warn(`[setup] SEED password for ${u.email} is shorter than 8 chars — skipped`);
      continue;
    }
    const { rows } = await pg.query<{ id: number }>(
      `SELECT id FROM users WHERE email = $1`,
      [u.email],
    );
    if (rows.length > 0) {
      skipped++;
      continue;
    }
    const hash = await bcrypt.hash(u.password, 12);
    await pg.query(
      `INSERT INTO users (email, name, password_hash, role, is_active)
       VALUES ($1, $2, $3, $4, TRUE)`,
      [u.email, u.name, hash, u.role],
    );
    console.log(`[setup] seeded user ${u.email} [${u.role}]`);
    created++;
  }

  return { created, skipped, noOp: false };
}

// ── Main ───────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  console.log('── Quantorus365 DB setup ──');
  console.log(`Host:     ${process.env.PGHOST ?? '(from POSTGRES_URL)'}`);
  console.log(`Database: ${process.env.PGDATABASE ?? '(from POSTGRES_URL)'}`);
  console.log(`User:     ${process.env.PGUSER ?? '(from POSTGRES_URL)'}`);
  console.log('');

  console.log('[1/3] Running SQL migrations…');
  const mig = await runMigrations();
  console.log(`      applied=${mig.applied} skipped=${mig.skipped} drift=${mig.drift}`);

  console.log('[2/3] Ensuring schemas (core + signal engine)…');
  const ens = await runEnsureSchemas();
  console.log(`      core_ok=${ens.coreOk} signal_engine_ok=${ens.signalEngineOk} core_failed=${ens.coreFailed}`);

  console.log('[3/3] Seeding users (if SEED_*_PASSWORD set)…');
  const seed = await runSeedUsers();
  if (seed.noOp) {
    console.log('      no SEED_*_PASSWORD env vars — skipped');
  } else {
    console.log(`      created=${seed.created} skipped=${seed.skipped}`);
  }

  const elapsed = Date.now() - t0;
  // Drift is a warning (a migration file was edited post-apply), not a
  // fatal error. The DB still works because the edited DDL's result is
  // already in place. Only real failures (DDL errors, unreachable PG)
  // mark the run as incomplete.
  const allOk = ens.coreOk && ens.signalEngineOk;

  console.log('');
  console.log(`── Summary (${elapsed}ms) ──`);
  console.log(`  ${allOk ? '✓' : '✗'} Database is ${allOk ? 'READY' : 'INCOMPLETE'}`);
  if (mig.drift > 0) {
    console.log(`     (warning: ${mig.drift} migration file(s) drifted — harmless, but if you want to clear it, create a new migration that re-applies the change)`);
  }
  if (!allOk) {
    if (ens.coreFailed > 0) console.log(`     ${ens.coreFailed} DDL statement(s) failed — see warnings above`);
    if (!ens.signalEngineOk) console.log('     signal-engine schemas failed — see warnings above');
  }

  const { pg } = await import('./postgres');
  await pg.close();

  process.exit(allOk ? 0 : 1);
}

main().catch(async (err) => {
  console.error('[setup] FAILED:', err);
  try {
    const { pg } = await import('./postgres');
    await pg.close();
  } catch { /* ignore */ }
  process.exit(1);
});
