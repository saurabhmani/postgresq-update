// ════════════════════════════════════════════════════════════════
//  Idempotent schema ensure for the signal-engine layer.
//
//  Called once per process by any code path that needs the
//  Phase 3/4 audit tables to exist (signalPipeline, Phase4 pipeline,
//  validation tests, etc).
// ════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { ensurePhase4Tables } from './savePhase4Artifacts';
import { migratePhase2Tables } from './saveStrategyBreakdowns';
import { ensureNewsSchemas } from '@/lib/news-engine/repository/ensureNewsSchemas';

let _ensured = false;

export async function ensureSignalEngineSchemas(): Promise<void> {
  if (_ensured) return;

  // Phase 3 tables
  const phase3Ddl = [
    `CREATE TABLE IF NOT EXISTS q365_signal_trade_plans (
      id BIGSERIAL PRIMARY KEY,
      signal_id BIGINT NOT NULL,
      entry_type VARCHAR(40) NOT NULL,
      entry_zone_low DECIMAL(12,2) NOT NULL,
      entry_zone_high DECIMAL(12,2) NOT NULL,
      stop_loss DECIMAL(12,2) NOT NULL,
      initial_risk_per_unit DECIMAL(12,4) NOT NULL,
      target1 DECIMAL(12,2) NOT NULL,
      target2 DECIMAL(12,2) NOT NULL,
      target3 DECIMAL(12,2) NOT NULL,
      rr_target1 DECIMAL(6,2) NOT NULL,
      rr_target2 DECIMAL(6,2) NOT NULL,
      rr_target3 DECIMAL(6,2) NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_trade_plans_signal ON q365_signal_trade_plans(signal_id)`,

    `CREATE TABLE IF NOT EXISTS q365_signal_position_sizing (
      id BIGSERIAL PRIMARY KEY,
      signal_id BIGINT NOT NULL,
      capital_model VARCHAR(30) NOT NULL,
      portfolio_capital DECIMAL(14,2) NOT NULL,
      risk_budget_pct DECIMAL(6,4) NOT NULL,
      risk_budget_amount DECIMAL(12,2) NOT NULL,
      initial_risk_per_unit DECIMAL(12,4) NOT NULL,
      position_size_units INTEGER NOT NULL,
      gross_position_value DECIMAL(14,2) NOT NULL,
      validation_status VARCHAR(20) NOT NULL,
      warnings_json JSONB,
      created_at TIMESTAMP DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_position_sizing_signal ON q365_signal_position_sizing(signal_id)`,

    `CREATE TABLE IF NOT EXISTS q365_signal_portfolio_fit (
      id BIGSERIAL PRIMARY KEY,
      signal_id BIGINT NOT NULL,
      fit_score INTEGER NOT NULL,
      sector_exposure_impact VARCHAR(20) NOT NULL,
      direction_impact VARCHAR(20) NOT NULL,
      capital_availability VARCHAR(20) NOT NULL,
      correlation_cluster VARCHAR(50),
      correlation_penalty DECIMAL(5,2) DEFAULT 0,
      portfolio_decision VARCHAR(30) NOT NULL,
      penalties_json JSONB,
      created_at TIMESTAMP DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_portfolio_fit_signal ON q365_signal_portfolio_fit(signal_id)`,

    `CREATE TABLE IF NOT EXISTS q365_signal_execution_readiness (
      id BIGSERIAL PRIMARY KEY,
      signal_id BIGINT NOT NULL,
      status VARCHAR(40) NOT NULL,
      action_tag VARCHAR(30) NOT NULL,
      priority_rank INTEGER,
      approval_decision VARCHAR(20) NOT NULL,
      reasons_json JSONB,
      created_at TIMESTAMP DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_execution_readiness_signal ON q365_signal_execution_readiness(signal_id)`,

    `CREATE TABLE IF NOT EXISTS q365_signal_lifecycle (
      id BIGSERIAL PRIMARY KEY,
      signal_id BIGINT NOT NULL,
      state VARCHAR(20) NOT NULL,
      reason VARCHAR(255) NOT NULL,
      changed_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_lifecycle_signal ON q365_signal_lifecycle(signal_id)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_lifecycle_state ON q365_signal_lifecycle(state)`,

    // Risk breakdown persistence — one row per (signal, Phase3 run).
    // Durable record of standalone/portfolio/total split and the
    // human-readable factors that drove the band, so the number on
    // q365_signals.risk_score can be reconstructed and audited.
    `CREATE TABLE IF NOT EXISTS q365_signal_risk_snapshots (
      id BIGSERIAL PRIMARY KEY,
      signal_id BIGINT NOT NULL,
      standalone_risk_score INTEGER NOT NULL,
      portfolio_risk_score INTEGER NOT NULL,
      total_risk_score INTEGER NOT NULL,
      risk_band VARCHAR(30) NOT NULL,
      risk_factors_json JSONB,
      created_at TIMESTAMP DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_risk_snapshots_signal ON q365_signal_risk_snapshots(signal_id)`,
  ];

  for (const ddl of phase3Ddl) {
    await db.query(ddl);
  }

  // ── q365_signals additive column migration ─────────────────
  //
  // The live q365_signals table was created before the Phase 1/4
  // provenance + enrichment work landed, so these 6 columns are
  // missing on any DB that wasn't freshly seeded. `saveSignals`
  // INSERTs all 6 unconditionally — without them every Phase 4 run
  // fails at the INSERT, signalIdMap comes back empty, and every
  // downstream writer (explanations, strategy breakdowns, Phase 3
  // artifacts) silently skips. This block closes the drift.
  //
  // All columns are nullable so the ALTER is safe on tables with
  // existing data — old rows keep NULL, new rows get the values
  // saveSignals writes. Per-column existence check via
  // INFORMATION_SCHEMA so we work on every Postgres version.
  const signalsExtras: Array<{ name: string; ddl: string }> = [
    { name: 'sector',            ddl: `ADD COLUMN sector VARCHAR(50) NULL` },
    { name: 'volatility_state',  ddl: `ADD COLUMN volatility_state VARCHAR(30) NULL` },
    { name: 'engine_phase',      ddl: `ADD COLUMN engine_phase VARCHAR(30) NULL` },
    { name: 'engine_version',    ddl: `ADD COLUMN engine_version VARCHAR(30) NULL` },
    { name: 'code_build',        ddl: `ADD COLUMN code_build VARCHAR(60) NULL` },
    { name: 'generation_source', ddl: `ADD COLUMN generation_source VARCHAR(80) NULL` },
    // These two are read by readSignals.getActiveSignals / getTopSignals.
    // Any q365_signals table that predates Phase 3 is missing them and
    // every `/api/signals?action=all` request on that DB throws
    // `Unknown column 's.portfolio_fit_score' in 'field list'`, which
    // bubbles up as an uncaught Next.js 500.
    { name: 'portfolio_fit_score', ddl: `ADD COLUMN portfolio_fit_score SMALLINT NULL` },
    { name: 'regime_alignment',    ddl: `ADD COLUMN regime_alignment VARCHAR(30) NULL` },
  ];

  const { rows: existingCols } = await db.query<{ column_name: string }>(
    `SELECT column_name FROM INFORMATION_SCHEMA.COLUMNS
      WHERE table_schema = CURRENT_SCHEMA() AND table_name = 'q365_signals'`,
  );
  const present = new Set(existingCols.map((r) => r.column_name));

  for (const col of signalsExtras) {
    if (present.has(col.name)) continue;
    try {
      await db.query(`ALTER TABLE q365_signals ${col.ddl}`);
      console.log(`[ensureSchemas] q365_signals: added column ${col.name}`);
    } catch (err) {
      // Race: another process added the column between the SELECT
      // and the ALTER. Treat "already exists" as success.
      const msg = (err as Error).message || '';
      if (msg.includes('already exists') || msg.includes('Duplicate column')) continue;
      throw err;
    }
  }

  // ── market_data_daily VIEW ──────────────────────────────────
  //
  // Several code paths (learningScheduler outcome evaluator, legacy
  // dashboard readers, runEnd2End) query a `market_data_daily` table
  // that does not exist on the live DB — daily bars live in `candles`
  // with `candle_type='eod'` and `interval_unit='1day'`, keyed on
  // `instrument_key` (e.g. `NSE_EQ|RELIANCE`).
  //
  // Rather than touch every query site, we expose a VIEW that projects
  // the legacy `market_data_daily(symbol, ts, open, high, low, close,
  // volume)` shape over the real candle store. `CREATE OR REPLACE VIEW`
  // is idempotent, the view is read-only, and Postgres plans it cheaply
  // because the underlying indexes on `(instrument_key, ts)` still apply.
  //
  // Symbol extraction: match everything after the last `|`, matching
  // MySQL's SUBSTRING_INDEX(..., -1) semantics. Works for both
  // `NSE_EQ|SYM` and `NSE_INDEX|SYM` layouts.
  // If `market_data_daily` already exists as a BASE TABLE (legacy
  // installs created it before we switched to a VIEW), Postgres will
  // refuse `CREATE OR REPLACE VIEW`. Detect and rename the old table
  // out of the way so the VIEW can take its place. We rename (not drop)
  // to preserve any historical rows — they'll sit in
  // `market_data_daily_legacy` and can be inspected or dropped manually
  // once confirmed superseded by `candles`.
  try {
    const { rows: tblRows } = await db.query<{ table_type: string }>(
      `SELECT table_type FROM INFORMATION_SCHEMA.TABLES
        WHERE table_schema = CURRENT_SCHEMA() AND table_name = 'market_data_daily'`,
    );
    const kind = tblRows[0]?.table_type;
    if (kind === 'BASE TABLE') {
      // Drop any prior legacy rename target, then move the old table.
      await db.query(`DROP TABLE IF EXISTS market_data_daily_legacy`).catch(() => {});
      await db.query(`ALTER TABLE market_data_daily RENAME TO market_data_daily_legacy`);
      console.warn(
        '[ensureSchemas] market_data_daily was a BASE TABLE — renamed to ' +
        'market_data_daily_legacy so the VIEW projecting `candles` can be created.'
      );
    }
  } catch (err) {
    console.warn(
      '[ensureSchemas] market_data_daily table-kind probe failed:',
      (err as Error).message,
    );
  }

  await db.query(
    `CREATE OR REPLACE VIEW market_data_daily AS
       SELECT substring(instrument_key from '[^|]+$') AS symbol,
              instrument_key,
              ts,
              open,
              high,
              low,
              close,
              volume
         FROM candles
        WHERE candle_type = 'eod'
          AND interval_unit = '1day'`,
  ).catch((err) => {
    console.warn('[ensureSchemas] market_data_daily view creation failed:', (err as Error).message);
  });

  // Phase 2 tables (strategy breakdowns, conflicts) — previously
  // defined but never invoked from any ensure path, so the tables
  // were missing on live DBs and every saveStrategyBreakdowns call
  // threw silently inside the Phase 2 persistence try/catch.
  await migratePhase2Tables();

  // Phase 4 tables (outcomes, explanations, decision memory, commentary)
  await ensurePhase4Tables();

  // News Intelligence Engine tables (events, entity links, ingestion log)
  await ensureNewsSchemas();

  _ensured = true;
}
