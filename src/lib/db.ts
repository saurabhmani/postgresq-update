// ════════════════════════════════════════════════════════════════
//  `@/lib/db` — Postgres-backed adapter (MySQL removed).
//
//  Historically this file was a MySQL pool with a Postgres-syntax
//  shim on top. As of the Phase-2 cutover, there is no MySQL at
//  runtime: every call here delegates to the pg pool in
//  src/lib/db/postgres.ts.
//
//  Callers still write MySQL-flavored SQL in many places (148 import
//  sites). To keep those working during the progressive rewrite,
//  this adapter translates the common MySQL idioms on the way in:
//
//    - `?`          → `$1, $2, ...`
//    - `` `ident` ``→ `ident`                (backticks stripped)
//    - IFNULL(..)   → COALESCE(..)
//    - CURDATE()    → CURRENT_DATE
//    - UTC_TIMESTAMP() → (NOW() AT TIME ZONE 'UTC')
//    - DATE_SUB(NOW(), INTERVAL n unit) → (NOW() - INTERVAL 'n unit')
//    - DATE_ADD(NOW(), INTERVAL n unit) → (NOW() + INTERVAL 'n unit')
//
//  What this adapter does NOT translate (it throws a clear error so
//  the call site can be migrated by hand):
//
//    - ON DUPLICATE KEY UPDATE — needs a conflict target; rewrite to
//      `ON CONFLICT (col) DO UPDATE SET x = EXCLUDED.x`.
//
//  The `insertId` field is populated only when the SQL ends with
//  `RETURNING id`. MySQL's ResultSetHeader.insertId has no Postgres
//  equivalent — add `RETURNING id` at the call site.
// ════════════════════════════════════════════════════════════════

import { pg } from '@/lib/db/postgres';
import type { QueryResultRow } from 'pg';

export { pg, getPg, getPostgresConfig } from '@/lib/db/postgres';

/** Convert MySQL `?` placeholders to Postgres `$1, $2, ...`, skipping
 *  `?` characters inside string literals. */
function convertPlaceholders(sql: string): string {
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  for (let j = 0; j < sql.length; j++) {
    const ch = sql[j];
    const prev = j > 0 ? sql[j - 1] : '';
    if (inSingle) {
      out += ch;
      if (ch === "'" && prev !== '\\') inSingle = false;
    } else if (inDouble) {
      out += ch;
      if (ch === '"' && prev !== '\\') inDouble = false;
    } else if (ch === "'") {
      inSingle = true;
      out += ch;
    } else if (ch === '"') {
      inDouble = true;
      out += ch;
    } else if (ch === '?') {
      out += `$${++i}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function stripBackticks(sql: string): string {
  return sql.replace(/`([a-zA-Z_][a-zA-Z0-9_]*)`/g, '$1');
}

function convertIfnull(sql: string): string {
  return sql.replace(/\bIFNULL\s*\(/gi, 'COALESCE(');
}

function convertCurdate(sql: string): string {
  return sql.replace(/\bCURDATE\s*\(\s*\)/gi, 'CURRENT_DATE');
}

function convertUtcTimestamp(sql: string): string {
  return sql.replace(/\bUTC_TIMESTAMP\s*\(\s*\)/gi, "(NOW() AT TIME ZONE 'UTC')");
}

function convertDateArith(sql: string): string {
  return sql
    .replace(
      /\bDATE_SUB\s*\(\s*NOW\s*\(\s*\)\s*,\s*INTERVAL\s+(\d+)\s+(\w+)\s*\)/gi,
      (_, n, unit) => `(NOW() - INTERVAL '${n} ${unit}')`,
    )
    .replace(
      /\bDATE_ADD\s*\(\s*NOW\s*\(\s*\)\s*,\s*INTERVAL\s+(\d+)\s+(\w+)\s*\)/gi,
      (_, n, unit) => `(NOW() + INTERVAL '${n} ${unit}')`,
    );
}

function assertNoOnDuplicateKey(sql: string): void {
  if (/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/i.test(sql)) {
    throw new Error(
      'ON DUPLICATE KEY UPDATE is not supported on PostgreSQL. ' +
      'Rewrite to `ON CONFLICT (col) DO UPDATE SET x = EXCLUDED.x`. ' +
      `Query: ${sql.slice(0, 240).replace(/\s+/g, ' ')}...`,
    );
  }
}

function translate(sql: string): string {
  assertNoOnDuplicateKey(sql);
  let out = sql;
  out = convertDateArith(out);
  out = convertUtcTimestamp(out);
  out = convertCurdate(out);
  out = convertIfnull(out);
  out = stripBackticks(out);
  out = convertPlaceholders(out);
  return out;
}

export interface DbResult<T> {
  rows: T[];
  insertId?: number;
  affectedRows?: number;
}

export const db = {
  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<DbResult<T>> {
    const translated = translate(text);
    const res = await pg.query<T>(translated, params);
    return {
      rows: res.rows,
      insertId: res.insertId,
      affectedRows: res.affectedRows,
    };
  },
};

export default db;
