// ════════════════════════════════════════════════════════════════
//  Signal Engine — MySQL Migration (Centralized Pipeline)
//
//  Tables:
//    q365_signals                — all generated signals
//    q365_signal_reasons         — reasons & warnings per signal
//    q365_signal_feature_snapshots — feature snapshots for audit
// ════════════════════════════════════════════════════════════════

import { db } from '../db';

const TABLES = [
  // ── Main signals table ─────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_signals (
    id                BIGSERIAL PRIMARY KEY,
    instrument_key    VARCHAR(100)  NOT NULL,
    symbol            VARCHAR(50)   NOT NULL,
    exchange          VARCHAR(10)   NOT NULL DEFAULT 'NSE',
    direction         VARCHAR(10)   NOT NULL,
    timeframe         VARCHAR(20)   NOT NULL DEFAULT 'swing',
    signal_type       VARCHAR(50)   NOT NULL,

    confidence_score  INTEGER       NOT NULL,
    confidence_band   VARCHAR(30)   NOT NULL,
    risk_score        INTEGER       NOT NULL,
    risk_band         VARCHAR(30)   NOT NULL,
    opportunity_score INTEGER       NOT NULL DEFAULT 0,
    portfolio_fit_score INTEGER     DEFAULT NULL,
    regime_alignment  INTEGER       DEFAULT NULL,

    entry_price       DECIMAL(12,2) NOT NULL,
    stop_loss         DECIMAL(12,2) NOT NULL,
    target1           DECIMAL(12,2) NOT NULL,
    target2           DECIMAL(12,2) DEFAULT NULL,
    risk_reward       DECIMAL(5,1)  NOT NULL DEFAULT 0.0,

    market_regime     VARCHAR(30)   NOT NULL,
    market_stance     VARCHAR(30)   DEFAULT 'selective',
    scenario_tag      VARCHAR(50)   DEFAULT NULL,

    factor_scores_json JSONB        DEFAULT NULL,
    ltp               DECIMAL(12,2) DEFAULT NULL,
    pct_change        DECIMAL(8,2)  DEFAULT NULL,

    status            VARCHAR(20)   NOT NULL DEFAULT 'active',
    batch_id          VARCHAR(50)   DEFAULT NULL,
    generated_at      TIMESTAMP     NOT NULL,
    created_at        TIMESTAMP     NOT NULL DEFAULT NOW()
  )`,

  // ── Reasons & Warnings ─────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_signal_reasons (
    id          BIGSERIAL PRIMARY KEY,
    signal_id   BIGINT        NOT NULL,
    reason_type VARCHAR(20)   NOT NULL,
    message     TEXT          NOT NULL,
    factor_key  VARCHAR(50)   DEFAULT NULL,
    contribution DECIMAL(5,3) DEFAULT NULL,
    created_at  TIMESTAMP     NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_reasons_signal FOREIGN KEY (signal_id)
      REFERENCES q365_signals(id) ON DELETE CASCADE
  )`,

  // ── Feature Snapshots (audit / backtest) ───────────────────
  `CREATE TABLE IF NOT EXISTS q365_signal_feature_snapshots (
    id            BIGSERIAL PRIMARY KEY,
    signal_id     BIGINT NOT NULL,
    features_json JSONB  NOT NULL,
    created_at    TIMESTAMP NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_snapshots_signal FOREIGN KEY (signal_id)
      REFERENCES q365_signals(id) ON DELETE CASCADE
  )`,

  // ── Phase 3: Trade Plans ──────────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_signal_trade_plans (
    id              BIGSERIAL PRIMARY KEY,
    signal_id       BIGINT         NOT NULL,
    entry_type      VARCHAR(40)    NOT NULL,
    entry_zone_low  DECIMAL(12,2)  NOT NULL,
    entry_zone_high DECIMAL(12,2)  NOT NULL,
    stop_loss       DECIMAL(12,2)  NOT NULL,
    initial_risk_per_unit DECIMAL(12,4) NOT NULL,
    target1         DECIMAL(12,2)  NOT NULL,
    target2         DECIMAL(12,2)  NOT NULL,
    target3         DECIMAL(12,2)  NOT NULL,
    rr_target1      DECIMAL(6,2)   NOT NULL,
    rr_target2      DECIMAL(6,2)   NOT NULL,
    rr_target3      DECIMAL(6,2)   NOT NULL,
    created_at      TIMESTAMP      NOT NULL DEFAULT NOW()
  )`,

  // ── Phase 3: Position Sizing ──────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_signal_position_sizing (
    id              BIGSERIAL PRIMARY KEY,
    signal_id       BIGINT         NOT NULL,
    capital_model   VARCHAR(30)    NOT NULL,
    portfolio_capital DECIMAL(14,2) NOT NULL,
    risk_budget_pct DECIMAL(6,4)   NOT NULL,
    risk_budget_amount DECIMAL(12,2) NOT NULL,
    initial_risk_per_unit DECIMAL(12,4) NOT NULL,
    position_size_units INTEGER    NOT NULL,
    gross_position_value DECIMAL(14,2) NOT NULL,
    validation_status VARCHAR(20)  NOT NULL,
    warnings_json   JSONB          DEFAULT NULL,
    created_at      TIMESTAMP      NOT NULL DEFAULT NOW()
  )`,

  // ── Phase 3: Portfolio Fit ────────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_signal_portfolio_fit (
    id              BIGSERIAL PRIMARY KEY,
    signal_id       BIGINT         NOT NULL,
    fit_score       INTEGER        NOT NULL,
    sector_exposure_impact VARCHAR(20) NOT NULL,
    direction_impact VARCHAR(20)   NOT NULL,
    capital_availability VARCHAR(20) NOT NULL,
    correlation_cluster VARCHAR(50) DEFAULT NULL,
    correlation_penalty DECIMAL(5,2) DEFAULT 0,
    portfolio_decision VARCHAR(30)  NOT NULL,
    penalties_json  JSONB          DEFAULT NULL,
    created_at      TIMESTAMP      NOT NULL DEFAULT NOW()
  )`,

  // ── Phase 3: Execution Readiness ──────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_signal_execution_readiness (
    id              BIGSERIAL PRIMARY KEY,
    signal_id       BIGINT         NOT NULL,
    status          VARCHAR(40)    NOT NULL,
    action_tag      VARCHAR(30)    NOT NULL,
    priority_rank   INTEGER        DEFAULT NULL,
    approval_decision VARCHAR(20)  NOT NULL,
    reasons_json    JSONB          DEFAULT NULL,
    created_at      TIMESTAMP      NOT NULL DEFAULT NOW()
  )`,

  // ── Phase 3: Signal Lifecycle ─────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_signal_lifecycle (
    id              BIGSERIAL PRIMARY KEY,
    signal_id       BIGINT         NOT NULL,
    state           VARCHAR(20)    NOT NULL,
    reason          VARCHAR(255)   NOT NULL,
    changed_at      TIMESTAMP      NOT NULL,
    created_at      TIMESTAMP      NOT NULL DEFAULT NOW()
  )`,
];

// Indexes extracted from the CREATE TABLEs above — Postgres indexes are
// globally scoped so each index name is prefixed with the table name to
// avoid collisions with indexes declared in other repository files.
const INDEXES = [
  // q365_signals
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_symbol ON q365_signals(symbol)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_direction ON q365_signals(direction)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_status ON q365_signals(status)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_generated ON q365_signals(generated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_confidence ON q365_signals(confidence_score DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_batch ON q365_signals(batch_id)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_opportunity ON q365_signals(opportunity_score DESC)`,
  // q365_signal_reasons
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_reasons_signal ON q365_signal_reasons(signal_id)`,
  // q365_signal_feature_snapshots
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_feature_snapshots_signal ON q365_signal_feature_snapshots(signal_id)`,
  // q365_signal_trade_plans
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_trade_plans_signal ON q365_signal_trade_plans(signal_id)`,
  // q365_signal_position_sizing
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_position_sizing_signal ON q365_signal_position_sizing(signal_id)`,
  // q365_signal_portfolio_fit
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_portfolio_fit_signal ON q365_signal_portfolio_fit(signal_id)`,
  // q365_signal_execution_readiness
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_execution_readiness_signal ON q365_signal_execution_readiness(signal_id)`,
  // q365_signal_lifecycle
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_lifecycle_signal ON q365_signal_lifecycle(signal_id)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_lifecycle_state ON q365_signal_lifecycle(state)`,
];

export async function migrateSignalEngine(): Promise<void> {
  console.log('[SignalEngine] Running migration...');

  for (const ddl of TABLES) {
    await db.query(ddl);
  }

  for (const idx of INDEXES) {
    await db.query(idx);
  }

  // ── Provenance columns (idempotent ALTERs) ──────────────────
  // Added during the Phase 1 cutover so every persisted signal
  // records which engine path produced it. Columns are nullable
  // to stay backward-compatible with historical rows.
  await ensureColumn('q365_signals', 'engine_phase',       "VARCHAR(10) NULL");
  await ensureColumn('q365_signals', 'engine_version',     "VARCHAR(30) NULL");
  await ensureColumn('q365_signals', 'generation_source',  "VARCHAR(40) NULL");
  await ensureColumn('q365_signals', 'code_build',         "VARCHAR(60) NULL");

  // ── Enrichment columns (idempotent ALTERs) ──────────────────
  // Added so the feedback loop and backtest analytics can bucket
  // performance by sector and volatility regime without resorting
  // to 'unknown'/null placeholders. Both columns are nullable for
  // backward-compat with historical rows; new rows are populated
  // by saveSignals.ts from getSector() and features.volatility.atrPct.
  await ensureColumn('q365_signals', 'sector',           "VARCHAR(50) NULL");
  await ensureColumn('q365_signals', 'volatility_state', "VARCHAR(20) NULL");

  console.log('[SignalEngine] Migration complete — 8 tables ready (3 base + 5 Phase 3) + provenance + enrichment');
}

/** Add a column to a table only if it's missing. Safe to call repeatedly. */
async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const { rows } = await db.query<{ column_name: string }>(
    `SELECT column_name FROM INFORMATION_SCHEMA.COLUMNS
     WHERE table_schema = CURRENT_SCHEMA() AND table_name = ? AND column_name = ?`,
    [table, column],
  );
  if (rows.length === 0) {
    await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    console.log(`[SignalEngine] Added column ${table}.${column}`);
  }
}

// Allow direct execution: npx ts-node src/lib/db/migrateSignalEngine.ts
if (require.main === module) {
  migrateSignalEngine()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
