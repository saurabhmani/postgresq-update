// ════════════════════════════════════════════════════════════════
//  Backtesting Engine — Full Database Schema (8 tables)
// ════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

let _migrated = false;

/** Ensure tables exist (idempotent, runs once per process) */
export async function ensureBacktestTables(): Promise<void> {
  if (_migrated) return;
  await migrateBacktestTables();
  _migrated = true;
}

export async function migrateBacktestTables(): Promise<void> {
  // 1. Backtest runs
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_runs (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL UNIQUE,
      name            VARCHAR(255)  NOT NULL,
      description     TEXT,
      config_json     JSONB         NOT NULL,
      status          VARCHAR(20)   NOT NULL DEFAULT 'queued',
      started_at      TIMESTAMP     NOT NULL,
      completed_at    TIMESTAMP     NULL,
      duration_ms     INT           NULL,
      error           TEXT          NULL,
      summary_json    JSONB         NULL,
      strategy_breakdown_json JSONB NULL,
      regime_breakdown_json   JSONB NULL,
      signal_count    INT           DEFAULT 0,
      trade_count     INT           DEFAULT 0,
      created_by      VARCHAR(100)  NULL,
      tags_json       JSONB         NULL
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_runs_status ON backtest_runs(status)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_runs_started ON backtest_runs(started_at DESC)`);

  // 2. Backtest signals
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_signals (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL,
      signal_id       VARCHAR(64)   NOT NULL,
      symbol          VARCHAR(50)   NOT NULL,
      date            DATE          NOT NULL,
      bar_index       INT           NOT NULL,
      direction       VARCHAR(10)   NOT NULL,
      strategy        VARCHAR(50)   NOT NULL,
      regime          VARCHAR(30),
      confidence_score SMALLINT,
      confidence_band VARCHAR(30),
      risk_score      SMALLINT,
      sector          VARCHAR(50),
      entry_zone_low  DECIMAL(12,2),
      entry_zone_high DECIMAL(12,2),
      stop_loss       DECIMAL(12,2),
      target1         DECIMAL(12,2),
      target2         DECIMAL(12,2),
      target3         DECIMAL(12,2),
      risk_per_unit   DECIMAL(12,2),
      reward_risk     DECIMAL(6,2),
      status          VARCHAR(20)   DEFAULT 'pending',
      bars_waited     INT           DEFAULT 0,
      reasons_json    JSONB,
      features_json   JSONB,
      manipulation_score        SMALLINT NULL,
      manipulation_band         VARCHAR(20) NULL,
      excluded_by_manipulation  BOOLEAN NOT NULL DEFAULT FALSE,
      manipulation_scenario     VARCHAR(60) NULL
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_signals_run ON backtest_signals(run_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_signals_symbol ON backtest_signals(symbol)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_signals_strat ON backtest_signals(strategy)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_signals_date ON backtest_signals(date)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_signals_manip ON backtest_signals(manipulation_band)`);

  // Phase 3 — idempotent ALTER for existing installs that pre-date the
  // manipulation columns. MySQL has no ADD COLUMN IF NOT EXISTS so we
  // probe information_schema first and skip on duplicate.
  await addBacktestSignalColumnIfMissing('manipulation_score', 'SMALLINT NULL');
  await addBacktestSignalColumnIfMissing('manipulation_band', 'VARCHAR(20) NULL');
  await addBacktestSignalColumnIfMissing('excluded_by_manipulation', 'BOOLEAN NOT NULL DEFAULT FALSE');
  await addBacktestSignalColumnIfMissing('manipulation_scenario', 'VARCHAR(60) NULL');

  // Enrichment — keeps backtest_signals aligned with q365_signals so
  // feedback and backtest analytics can bucket by the same volatility
  // regime labels. `sector` was already on the CREATE TABLE above.
  await addBacktestSignalColumnIfMissing('volatility_state', 'VARCHAR(20) NULL');

  // 3. Backtest trades
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_trades (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL,
      trade_id        VARCHAR(64)   NOT NULL,
      signal_id       VARCHAR(64),
      symbol          VARCHAR(50)   NOT NULL,
      sector          VARCHAR(50),
      direction       VARCHAR(10)   NOT NULL,
      strategy        VARCHAR(50)   NOT NULL,
      regime          VARCHAR(30),
      confidence_score SMALLINT,
      confidence_band VARCHAR(30),
      signal_date     DATE,
      entry_date      DATE,
      exit_date       DATE,
      bars_to_entry   INT DEFAULT 0,
      bars_in_trade   INT DEFAULT 0,
      entry_price     DECIMAL(12,2),
      exit_price      DECIMAL(12,2),
      stop_loss       DECIMAL(12,2),
      target1         DECIMAL(12,2),
      target2         DECIMAL(12,2),
      target3         DECIMAL(12,2),
      position_size   INT DEFAULT 0,
      position_value  DECIMAL(14,2) DEFAULT 0,
      risk_amount     DECIMAL(12,2) DEFAULT 0,
      slippage_cost   DECIMAL(10,2) DEFAULT 0,
      commission_cost DECIMAL(10,2) DEFAULT 0,
      gross_pnl       DECIMAL(14,2) DEFAULT 0,
      net_pnl         DECIMAL(14,2) DEFAULT 0,
      return_pct      DECIMAL(8,4)  DEFAULT 0,
      return_r        DECIMAL(8,4)  DEFAULT 0,
      outcome         VARCHAR(20),
      exit_reason     VARCHAR(30),
      mfe_pct         DECIMAL(8,4)  DEFAULT 0,
      mae_pct         DECIMAL(8,4)  DEFAULT 0,
      mfe_r           DECIMAL(8,4)  DEFAULT 0,
      mae_r           DECIMAL(8,4)  DEFAULT 0,
      target1_hit     BOOLEAN DEFAULT FALSE,
      target2_hit     BOOLEAN DEFAULT FALSE,
      target3_hit     BOOLEAN DEFAULT FALSE,
      stop_hit        BOOLEAN DEFAULT FALSE,
      target1_hit_bar INT NULL,
      target2_hit_bar INT NULL,
      target3_hit_bar INT NULL,
      stop_hit_bar    INT NULL
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_trades_run ON backtest_trades(run_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_trades_symbol ON backtest_trades(symbol)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_trades_strat ON backtest_trades(strategy)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_trades_outcome ON backtest_trades(outcome)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_trades_date ON backtest_trades(signal_date)`);

  // 4. Signal outcomes
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_signal_outcomes (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL,
      signal_id       VARCHAR(64)   NOT NULL,
      trade_id        VARCHAR(64)   NULL,
      entry_triggered BOOLEAN       DEFAULT FALSE,
      bars_to_entry   INT           NULL,
      target1_hit     BOOLEAN       DEFAULT FALSE,
      target2_hit     BOOLEAN       DEFAULT FALSE,
      target3_hit     BOOLEAN       DEFAULT FALSE,
      stop_hit        BOOLEAN       DEFAULT FALSE,
      max_fav_excursion_pct DECIMAL(8,4) DEFAULT 0,
      max_adv_excursion_pct DECIMAL(8,4) DEFAULT 0,
      return_bar5_pct DECIMAL(8,4)  NULL,
      return_bar10_pct DECIMAL(8,4) NULL,
      outcome_label   VARCHAR(30)   NOT NULL,
      evaluated_at    TIMESTAMP     DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_signal_outcomes_run ON backtest_signal_outcomes(run_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_signal_outcomes_signal ON backtest_signal_outcomes(signal_id)`);

  // 5. Metrics key-value store
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_metrics (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL,
      metric_key      VARCHAR(100)  NOT NULL,
      metric_value    DECIMAL(14,4) NOT NULL,
      metric_unit     VARCHAR(20)   DEFAULT '',
      category        VARCHAR(30)   NOT NULL,
      description     VARCHAR(255),
      UNIQUE (run_id, metric_key)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_metrics_run ON backtest_metrics(run_id)`);

  // 6. Calibration snapshots
  await db.query(`
    CREATE TABLE IF NOT EXISTS calibration_snapshots (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL,
      bucket          VARCHAR(20)   NOT NULL,
      strategy        VARCHAR(50)   DEFAULT 'all',
      regime          VARCHAR(30)   DEFAULT 'all',
      sample_size     INT           DEFAULT 0,
      expected_hit_rate DECIMAL(5,4) DEFAULT 0,
      actual_hit_rate DECIMAL(5,4)  DEFAULT 0,
      avg_mfe_pct     DECIMAL(8,4)  DEFAULT 0,
      avg_mae_pct     DECIMAL(8,4)  DEFAULT 0,
      calibration_state VARCHAR(30),
      modifier_suggestion DECIMAL(5,2) DEFAULT 0,
      computed_at     TIMESTAMP     DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_calibration_snapshots_run ON calibration_snapshots(run_id)`);

  // 7. Equity curve
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_equity_curve (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL,
      date            DATE          NOT NULL,
      equity          DECIMAL(14,2) NOT NULL,
      cash            DECIMAL(14,2) NOT NULL,
      open_position_value DECIMAL(14,2) DEFAULT 0,
      drawdown_pct    DECIMAL(8,4)  DEFAULT 0,
      open_positions  INT           DEFAULT 0,
      day_pnl         DECIMAL(12,2) DEFAULT 0,
      UNIQUE (run_id, date)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_equity_curve_run ON backtest_equity_curve(run_id)`);

  // 8. Audit logs
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_audit_logs (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL,
      timestamp       TIMESTAMP     NOT NULL,
      bar_index       INT           NOT NULL,
      action          VARCHAR(40)   NOT NULL,
      symbol          VARCHAR(50)   NULL,
      message         TEXT,
      payload_json    JSONB
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_audit_logs_run ON backtest_audit_logs(run_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_audit_logs_action ON backtest_audit_logs(action)`);

  // 9. Performance metrics (Section 2)
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_performance_metrics (
      id                  SERIAL PRIMARY KEY,
      run_id              VARCHAR(64)   NOT NULL UNIQUE,
      total_runtime_ms    INT           NOT NULL,
      memory_rss_mb       INT           NULL,
      memory_heap_mb      INT           NULL,
      signals_per_sec     DECIMAL(10,2) DEFAULT 0,
      trades_per_sec      DECIMAL(10,2) DEFAULT 0,
      symbols_processed   INT           DEFAULT 0,
      trading_days        INT           DEFAULT 0,
      ms_per_trading_day  DECIMAL(10,2) DEFAULT 0,
      created_at          TIMESTAMP     DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_performance_metrics_run ON backtest_performance_metrics(run_id)`);

  // 10. Add user_id to backtest_runs if missing (Section 7) — idempotent
  try {
    await db.query(`ALTER TABLE backtest_runs ADD COLUMN user_id INT NULL`);
  } catch {
    // column already exists — fine
  }
  try {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_runs_user ON backtest_runs(user_id)`);
  } catch {
    // index already exists — fine
  }

  // 11. Production indexes for hot queries (Section 8) — idempotent
  const indexCreations = [
    `CREATE INDEX IF NOT EXISTS idx_backtest_signals_run_sigid ON backtest_signals(run_id, signal_id)`,
    `CREATE INDEX IF NOT EXISTS idx_backtest_trades_run_sigid ON backtest_trades(run_id, signal_id)`,
    `CREATE INDEX IF NOT EXISTS idx_backtest_signal_outcomes_run_sigid ON backtest_signal_outcomes(run_id, signal_id)`,
  ];
  for (const ddl of indexCreations) {
    try { await db.query(ddl); } catch { /* index already exists */ }
  }

  // 12. Section 1 — extended performance columns (idempotent).
  const perfColumns = [
    `ALTER TABLE backtest_performance_metrics ADD COLUMN preload_ms INT NULL`,
    `ALTER TABLE backtest_performance_metrics ADD COLUMN simulation_ms INT NULL`,
    `ALTER TABLE backtest_performance_metrics ADD COLUMN avg_ms_per_symbol DECIMAL(10,2) NULL`,
    `ALTER TABLE backtest_performance_metrics ADD COLUMN max_ms_per_symbol INT NULL`,
    `ALTER TABLE backtest_performance_metrics ADD COLUMN concurrency INT NULL`,
  ];
  for (const ddl of perfColumns) {
    try { await db.query(ddl); } catch { /* column exists */ }
  }

  // 13. Phase 5 — news analytics per backtest run (one row per impact bucket)
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_news_analytics (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL,
      bucket          VARCHAR(30)   NOT NULL,
      trades          INT           NOT NULL DEFAULT 0,
      win_rate        DECIMAL(5,4)  DEFAULT 0,
      expectancy_r    DECIMAL(8,4)  DEFAULT 0,
      avg_mfe         DECIMAL(8,4)  DEFAULT 0,
      avg_mae         DECIMAL(8,4)  DEFAULT 0,
      profit_factor   DECIMAL(8,4)  DEFAULT 0,
      avg_conf_mod    DECIMAL(5,2)  DEFAULT 0,
      insight         TEXT,
      created_at      TIMESTAMP     DEFAULT NOW(),
      UNIQUE (run_id, bucket)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_news_analytics_run ON backtest_news_analytics(run_id)`);

  // 14. Phase 5 — news effectiveness comparison (with-news vs without-news)
  await db.query(`
    CREATE TABLE IF NOT EXISTS backtest_news_effectiveness (
      id              SERIAL PRIMARY KEY,
      run_id          VARCHAR(64)   NOT NULL UNIQUE,
      baseline_win_rate      DECIMAL(5,4) DEFAULT 0,
      news_aware_win_rate    DECIMAL(5,4) DEFAULT 0,
      win_rate_delta         DECIMAL(5,4) DEFAULT 0,
      baseline_expectancy_r  DECIMAL(8,4) DEFAULT 0,
      news_aware_expectancy_r DECIMAL(8,4) DEFAULT 0,
      expectancy_delta       DECIMAL(8,4) DEFAULT 0,
      news_effectiveness_score DECIMAL(5,2) DEFAULT 0,
      news_adds_value        BOOLEAN      DEFAULT FALSE,
      summary                TEXT,
      created_at             TIMESTAMP    DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_backtest_news_effectiveness_run ON backtest_news_effectiveness(run_id)`);

  // Phase 5 — add news columns to backtest_signals if missing
  const newsSignalCols = [
    { name: 'news_impact_score',       def: 'SMALLINT NULL' },
    { name: 'news_confidence_modifier', def: 'SMALLINT NULL' },
    { name: 'news_risk_penalty',       def: 'SMALLINT NULL' },
    { name: 'news_event_risk_score',   def: 'SMALLINT NULL' },
    { name: 'news_sentiment',          def: "VARCHAR(20) NULL" },
    { name: 'excluded_by_news_filter', def: 'BOOLEAN DEFAULT FALSE' },
  ];
  for (const col of newsSignalCols) {
    await addBacktestSignalColumnIfMissing(col.name, col.def);
  }

  // Phase 5 — add pnl_r to backtest_signal_outcomes if missing
  await addBacktestSignalColumnIfMissing('pnl_r', 'DECIMAL(8,4) DEFAULT 0');
}

/** Idempotent helper to add columns to backtest tables. */
async function addBacktestSignalColumnIfMissing(name: string, def: string): Promise<void> {
  // Try backtest_signals first, then backtest_signal_outcomes
  for (const table of ['backtest_signals', 'backtest_signal_outcomes']) {
    try {
      await db.query(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
    } catch {
      // Column already exists or table doesn't have it — fine.
    }
  }
}
