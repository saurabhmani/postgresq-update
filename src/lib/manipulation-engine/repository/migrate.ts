// ════════════════════════════════════════════════════════════════
//  Manipulation Engine — Schema Migration (3 tables)
//
//  Idempotent: safe to call on every process boot. The tables are
//  intentionally namespaced `q365_manipulation_*` to avoid clashing
//  with the legacy `manipulation_alerts` table used by the older
//  manipulation-detection subsystem.
// ════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

let _migrated = false;

export async function ensureManipulationEngineTables(): Promise<void> {
  if (_migrated) return;
  await migrateManipulationEngineTables();
  _migrated = true;
}

export async function migrateManipulationEngineTables(): Promise<void> {
  // 1. Event log — one row per triggered detector per symbol per day.
  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_manipulation_events (
      id            SERIAL PRIMARY KEY,
      symbol        VARCHAR(50)   NOT NULL,
      event_date    DATE          NOT NULL,
      event_type    VARCHAR(60)   NOT NULL,
      severity      VARCHAR(10)   NOT NULL,
      confidence    DECIMAL(4,3)  NOT NULL,
      score         DECIMAL(6,2)  NOT NULL,
      evidence_json JSONB         NULL,
      created_at    TIMESTAMP     DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_events_symbol ON q365_manipulation_events(symbol)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_events_date ON q365_manipulation_events(event_date)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_events_type ON q365_manipulation_events(event_type)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_events_sym_dt ON q365_manipulation_events(symbol, event_date)`);

  // 2. Daily per-symbol snapshot with aggregate score + feature payload.
  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_manipulation_snapshots (
      id                  SERIAL PRIMARY KEY,
      symbol              VARCHAR(50)   NOT NULL,
      snapshot_date       DATE          NOT NULL,
      manipulation_score  DECIMAL(6,2)  NOT NULL,
      suspicion_band      VARCHAR(20)   NOT NULL,
      feature_json        JSONB         NULL,
      triggered_events_json JSONB       NULL,
      explanation         VARCHAR(500)  NULL,
      created_at          TIMESTAMP     DEFAULT NOW(),
      UNIQUE (symbol, snapshot_date)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_snapshots_symbol ON q365_manipulation_snapshots(symbol)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_snapshots_date ON q365_manipulation_snapshots(snapshot_date)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_snapshots_band ON q365_manipulation_snapshots(suspicion_band)`);

  // 3. Link table — signal engine records which signals were touched by
  //    which snapshot (and what penalty/warning was applied if any).
  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_signal_manipulation_links (
      id                      SERIAL PRIMARY KEY,
      signal_id               VARCHAR(64)   NOT NULL,
      symbol                  VARCHAR(50)   NOT NULL,
      manipulation_snapshot_id INT          NOT NULL,
      penalty_applied         DECIMAL(5,2)  DEFAULT 0,
      warning_added           VARCHAR(500)  NULL,
      created_at              TIMESTAMP     DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_signal_manipulation_links_signal ON q365_signal_manipulation_links(signal_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_signal_manipulation_links_symbol ON q365_signal_manipulation_links(symbol)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_signal_manipulation_links_snap ON q365_signal_manipulation_links(manipulation_snapshot_id)`);

  // ── Phase 2 tables ────────────────────────────────────────────

  // 4. Per-detector results: one row per detector per snapshot. Allows
  //    surveillance UI to show the full breakdown without re-parsing
  //    the snapshot's triggered_events_json.
  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_manipulation_detector_results (
      id            SERIAL PRIMARY KEY,
      snapshot_id   INT           NOT NULL,
      detector_name VARCHAR(60)   NOT NULL,
      triggered     BOOLEAN       NOT NULL,
      severity      VARCHAR(10)   NOT NULL,
      score         DECIMAL(6,2)  NOT NULL,
      evidence_json JSONB         NULL,
      created_at    TIMESTAMP     DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_detector_results_snap ON q365_manipulation_detector_results(snapshot_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_detector_results_name ON q365_manipulation_detector_results(detector_name)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_detector_results_trig ON q365_manipulation_detector_results(triggered)`);

  // 5. Penalty log: one row per signal that was penalized or rejected
  //    because of a manipulation snapshot. Critical for audit trail.
  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_manipulation_penalties (
      id                  SERIAL PRIMARY KEY,
      signal_id           VARCHAR(64)   NOT NULL,
      snapshot_id         INT           NOT NULL,
      confidence_penalty  DECIMAL(5,2)  NOT NULL DEFAULT 0,
      risk_penalty        DECIMAL(5,2)  NOT NULL DEFAULT 0,
      rejection_flag      BOOLEAN       NOT NULL DEFAULT FALSE,
      reason              VARCHAR(500)  NULL,
      created_at          TIMESTAMP     DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_penalties_signal ON q365_manipulation_penalties(signal_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_penalties_snap ON q365_manipulation_penalties(snapshot_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_penalties_reject ON q365_manipulation_penalties(rejection_flag)`);

  // ── Phase 3 tables ────────────────────────────────────────────

  // 6. Watchlist (current state). One row per (symbol, watchlist_type).
  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_manipulation_watchlists (
      id              SERIAL PRIMARY KEY,
      symbol          VARCHAR(50)   NOT NULL,
      watchlist_type  VARCHAR(40)   NOT NULL,
      score_at_add    DECIMAL(6,2)  NOT NULL,
      band_at_add     VARCHAR(20)   NOT NULL,
      reason          VARCHAR(500)  NULL,
      added_at        TIMESTAMP     DEFAULT NOW(),
      cooling_off_until DATE        NULL,
      UNIQUE (symbol, watchlist_type)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_watchlists_type ON q365_manipulation_watchlists(watchlist_type)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_watchlists_added ON q365_manipulation_watchlists(added_at)`);

  // 7. Watchlist change history (immutable audit log).
  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_manipulation_watchlist_history (
      id              SERIAL PRIMARY KEY,
      symbol          VARCHAR(50)   NOT NULL,
      watchlist_type  VARCHAR(40)   NOT NULL,
      change_type     VARCHAR(20)   NOT NULL,
      score           DECIMAL(6,2)  NULL,
      band            VARCHAR(20)   NULL,
      reason          VARCHAR(500)  NULL,
      changed_at      TIMESTAMP     DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_watchlist_history_symbol ON q365_manipulation_watchlist_history(symbol)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_watchlist_history_type ON q365_manipulation_watchlist_history(watchlist_type)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_watchlist_history_change ON q365_manipulation_watchlist_history(change_type)`);

  // 8. Calibration snapshots: bucketed performance vs suspicion score.
  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_manipulation_calibration_snapshots (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NULL,
      snapshot_date   DATE          NOT NULL,
      bucket_band     VARCHAR(20)   NOT NULL,
      sample_size     INT           NOT NULL,
      win_rate        DECIMAL(5,2)  NULL,
      avg_pnl_pct     DECIMAL(7,3)  NULL,
      false_breakout_rate DECIMAL(5,2) NULL,
      created_at      TIMESTAMP     DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_calibration_snapshots_run ON q365_manipulation_calibration_snapshots(run_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_calibration_snapshots_date ON q365_manipulation_calibration_snapshots(snapshot_date)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_manipulation_calibration_snapshots_band ON q365_manipulation_calibration_snapshots(bucket_band)`);

  // ── Idempotent ALTER: event triage status ─────────────────
  //
  // Added during the manipulation split-brain cleanup so the /api/manipulation
  // PATCH endpoint (previously backed by the old manipulation_alerts table)
  // can mutate engine event rows. Default 'new' matches the legacy AlertStatus
  // initial value, so pre-existing rows surface as actionable, not resolved.
  // TODO(pg-migration): verify information_schema query semantics on Postgres;
  // DATABASE() is MySQL-specific — replaced with current_schema() here.
  const { rows: cols } = await db.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'q365_manipulation_events'
        AND column_name = 'status'`,
  );
  if (cols.length === 0) {
    await db.query(
      `ALTER TABLE q365_manipulation_events
         ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'new'`,
    ).catch((err) => {
      console.warn('[manipulation-engine] status column ALTER failed:', err?.message);
    });
    await db.query(
      `CREATE INDEX IF NOT EXISTS idx_q365_manipulation_events_status ON q365_manipulation_events(status)`,
    ).catch((err) => {
      console.warn('[manipulation-engine] status index CREATE failed:', err?.message);
    });
  }
}
