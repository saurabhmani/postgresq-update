/**
 * Quantorus365 — Seed Users (PostgreSQL)
 * Run: npm run db:seed-users
 * Safe to re-run — skips users that already exist.
 *
 * Requires in .env.local:
 *   SEED_ADMIN_PASSWORD, SEED_JOHN_PASSWORD, SEED_PRIYA_PASSWORD
 */
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';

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
} catch {}

function requirePwd(envKey: string): string {
  const v = process.env[envKey];
  if (!v || v.length < 8) {
    throw new Error(`${envKey} not set in .env.local (or shorter than 8 chars)`);
  }
  return v;
}

const USERS = [
  { email: 'admin@quantorus365.in', name: 'Admin',      password: requirePwd('SEED_ADMIN_PASSWORD'), role: 'admin' },
  { email: 'john@quantorus365.in',  name: 'John Doe',   password: requirePwd('SEED_JOHN_PASSWORD'),  role: 'user'  },
  { email: 'priya@quantorus365.in', name: 'Priya Shah', password: requirePwd('SEED_PRIYA_PASSWORD'), role: 'user'  },
];

async function seedUsers() {
  const { pg } = await import('./postgres');
  const { ensureAllSchemas } = await import('./ensureAllSchemas');

  console.log('Ensuring schemas...');
  await ensureAllSchemas();

  console.log('Seeding users...\n');

  for (const u of USERS) {
    const { rows: existing } = await pg.query<{ id: number }>(
      `SELECT id FROM users WHERE email = $1`,
      [u.email],
    );
    if (existing.length > 0) {
      console.log(`⏭  Skipped  ${u.email} (already exists)`);
      continue;
    }
    const hash = await bcrypt.hash(u.password, 12);
    await pg.query(
      `INSERT INTO users (email, name, password_hash, role, is_active)
       VALUES ($1, $2, $3, $4, TRUE)`,
      [u.email, u.name, hash, u.role],
    );
    console.log(`✓  Created  ${u.email}  [${u.role}]`);
  }

  console.log('\n✅ Done.');
  await pg.close();
}

seedUsers().catch((err) => {
  console.error(err);
  process.exit(1);
});
