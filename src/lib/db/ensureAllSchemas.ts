// ════════════════════════════════════════════════════════════════
//  Master Auto-Migration — Creates all tables on first call
//
//  This is the single source of truth for auto-creating every
//  table the app needs. Called automatically by API routes via
//  the `ensureAllSchemas()` export.
//
//  SAFE: Every DDL uses `CREATE TABLE IF NOT EXISTS` — running
//  this multiple times does nothing on existing tables.
//
//  IDEMPOTENT: Runs only once per process (cached in-memory).
//  Set `force: true` to re-run.
//
//  DIALECT: PostgreSQL. DDL was ported from MySQL:
//    • AUTO_INCREMENT → SERIAL / BIGSERIAL
//    • DATETIME → TIMESTAMP, CURRENT_TIMESTAMP → NOW()
//    • ENUM(...) → TEXT + CHECK (col IN (...))
//    • JSON → JSONB
//    • Inline INDEX / FULLTEXT → separate CREATE INDEX statements
//    • ON UPDATE CURRENT_TIMESTAMP dropped (no trigger — auto-update
//      semantics lost; callers already set updated_at explicitly in
//      most code paths).
// ════════════════════════════════════════════════════════════════

import { db } from '../db';
import { migrateMarketData } from './migrateMarketData';

let _ensured = false;

const ALL_TABLES: string[] = [
  // ── CORE ─────────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    email VARCHAR(255) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    name VARCHAR(255) DEFAULT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    totp_secret VARCHAR(255) DEFAULT NULL,
    totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    failed_login_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TIMESTAMP DEFAULT NULL,
    last_login_at TIMESTAMP DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  // Idempotent column adds for pre-existing installs where the users
  // table was created before these columns were added.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret VARCHAR(255) DEFAULT NULL`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMP DEFAULT NULL`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP DEFAULT NULL`,

  `CREATE TABLE IF NOT EXISTS user_sessions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    token VARCHAR(255) NOT NULL UNIQUE,
    device VARCHAR(255) DEFAULT NULL,
    ip_address VARCHAR(50) DEFAULT NULL,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS device VARCHAR(255) DEFAULT NULL`,
  `ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS ip_address VARCHAR(50) DEFAULT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_user_sessions_token ON user_sessions (token)`,
  `CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions (expires_at)`,

  `CREATE TABLE IF NOT EXISTS instruments (
    id SERIAL PRIMARY KEY,
    tradingsymbol VARCHAR(50) NOT NULL,
    instrument_key VARCHAR(60) DEFAULT NULL,
    exchange VARCHAR(20) NOT NULL DEFAULT 'NSE',
    name VARCHAR(200) DEFAULT NULL,
    sector VARCHAR(80) DEFAULT 'Other',
    industry VARCHAR(120) DEFAULT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (tradingsymbol, exchange)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_instruments_sector ON instruments (sector)`,

  // ── RANKINGS (top movers / gainers for ticker strip) ─────────────
  `CREATE TABLE IF NOT EXISTS rankings (
    id SERIAL PRIMARY KEY,
    instrument_key VARCHAR(150) NOT NULL UNIQUE,
    tradingsymbol VARCHAR(50) NOT NULL,
    name VARCHAR(255) DEFAULT NULL,
    exchange VARCHAR(20) NOT NULL DEFAULT 'NSE',
    score DECIMAL(10,4) DEFAULT NULL,
    rank_position INTEGER DEFAULT NULL,
    pct_change DECIMAL(10,4) DEFAULT 0,
    ltp DECIMAL(14,4) DEFAULT 0,
    volume BIGINT DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_rankings_score ON rankings (score DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_rankings_tradingsymbol ON rankings (tradingsymbol)`,

  // ── TRADE SETUPS (generated long/short setups) ───────────────────
  `CREATE TABLE IF NOT EXISTS trade_setups (
    id SERIAL PRIMARY KEY,
    instrument_key VARCHAR(150) NOT NULL UNIQUE,
    tradingsymbol VARCHAR(50) NOT NULL,
    exchange VARCHAR(20) NOT NULL DEFAULT 'NSE',
    direction VARCHAR(10) NOT NULL,
    entry_price DECIMAL(14,4) NOT NULL,
    stop_loss DECIMAL(14,4) DEFAULT NULL,
    target1 DECIMAL(14,4) DEFAULT NULL,
    target2 DECIMAL(14,4) DEFAULT NULL,
    risk_reward DECIMAL(10,4) DEFAULT NULL,
    confidence DECIMAL(6,2) DEFAULT NULL,
    timeframe VARCHAR(20) DEFAULT NULL,
    reason TEXT DEFAULT NULL,
    scenario_tag VARCHAR(80) DEFAULT NULL,
    regime VARCHAR(60) DEFAULT NULL,
    expires_at TIMESTAMP DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_trade_setups_created ON trade_setups (created_at DESC)`,

  // ── TRADE JOURNAL (user-entered trades) ──────────────────────────
  `CREATE TABLE IF NOT EXISTS trade_journal (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    tradingsymbol VARCHAR(50) NOT NULL,
    exchange VARCHAR(20) NOT NULL DEFAULT 'NSE',
    direction VARCHAR(10) NOT NULL,
    entry_price DECIMAL(14,4) NOT NULL,
    exit_price DECIMAL(14,4) DEFAULT NULL,
    quantity INTEGER NOT NULL,
    entry_date TIMESTAMP NOT NULL,
    exit_date TIMESTAMP DEFAULT NULL,
    strategy VARCHAR(80) DEFAULT NULL,
    timeframe VARCHAR(20) DEFAULT NULL,
    notes TEXT DEFAULT NULL,
    outcome VARCHAR(20) DEFAULT NULL,
    pnl DECIMAL(14,2) DEFAULT NULL,
    pnl_pct DECIMAL(10,4) DEFAULT NULL,
    emotion_entry VARCHAR(40) DEFAULT NULL,
    emotion_exit VARCHAR(40) DEFAULT NULL,
    tags JSONB DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_trade_journal_user ON trade_journal (user_id, entry_date DESC)`,

  // ── AUDIT (structured event log + legacy fallback) ───────────────
  `CREATE TABLE IF NOT EXISTS audit_events (
    id BIGSERIAL PRIMARY KEY,
    event_type VARCHAR(80) NOT NULL,
    actor_id INTEGER DEFAULT NULL,
    actor_type VARCHAR(40) DEFAULT NULL,
    decision_id VARCHAR(80) DEFAULT NULL,
    portfolio_id INTEGER DEFAULT NULL,
    instrument_id INTEGER DEFAULT NULL,
    resource_type VARCHAR(60) DEFAULT NULL,
    resource_id VARCHAR(120) DEFAULT NULL,
    action VARCHAR(80) DEFAULT NULL,
    details JSONB DEFAULT NULL,
    ip_address VARCHAR(50) DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_events_type_time ON audit_events (event_type, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events (actor_id)`,

  `CREATE TABLE IF NOT EXISTS audit_logs (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER DEFAULT NULL,
    action VARCHAR(80) NOT NULL,
    resource_type VARCHAR(60) DEFAULT NULL,
    resource_id INTEGER DEFAULT NULL,
    metadata JSONB DEFAULT NULL,
    ip_address VARCHAR(50) DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs (user_id, created_at DESC)`,

  // ── SIGNAL QUALITY EVENTS (rejection reasons tracked by performanceTracker) ─
  `CREATE TABLE IF NOT EXISTS signal_quality_events (
    id BIGSERIAL PRIMARY KEY,
    event_type VARCHAR(40) NOT NULL,
    symbol VARCHAR(50) DEFAULT NULL,
    details TEXT DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sqe_type_time ON signal_quality_events (event_type, created_at DESC)`,

  // Note: `market_data_daily` is a VIEW projected over `candles` —
  // it's defined in src/lib/signal-engine/repository/ensureSchemas.ts.
  // Do NOT create it here (would conflict with the view) and do NOT
  // try to index it (Postgres does not allow indexes on views).
  //
  // `candles` and `market_data_snapshots` are created by
  // migrateMarketData() which is called below in ensureAllSchemas().
  // Keeping the market data DDL in its dedicated migration file
  // avoids drift between CLI migration and auto-migration paths.

  // ── PORTFOLIO ─────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS portfolios (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    name VARCHAR(100) NOT NULL DEFAULT 'Default',
    capital DECIMAL(14,2) NOT NULL DEFAULT 1000000,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_portfolios_user ON portfolios (user_id)`,

  `CREATE TABLE IF NOT EXISTS portfolio_positions (
    id SERIAL PRIMARY KEY,
    portfolio_id INTEGER NOT NULL,
    instrument_id INTEGER,
    instrument_key VARCHAR(150),
    tradingsymbol VARCHAR(50) NOT NULL,
    exchange VARCHAR(20),
    quantity INTEGER NOT NULL,
    buy_price DECIMAL(14,4) NOT NULL,
    avg_cost DECIMAL(12,2),
    current_price DECIMAL(14,4) DEFAULT NULL,
    market_value DECIMAL(14,2),
    unrealized_pnl DECIMAL(14,2),
    realized_pnl DECIMAL(14,2) DEFAULT 0,
    as_of TIMESTAMP,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_portfolio_positions_portfolio ON portfolio_positions (portfolio_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pp_instrument_id ON portfolio_positions (instrument_id)`,

  // ── SIGNAL ENGINE CORE ────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_signals (
    id BIGSERIAL PRIMARY KEY,
    symbol VARCHAR(50) NOT NULL,
    instrument_key VARCHAR(60) DEFAULT NULL,
    exchange VARCHAR(20) NOT NULL DEFAULT 'NSE',
    direction VARCHAR(10) NOT NULL,
    timeframe VARCHAR(20) NOT NULL DEFAULT 'daily',
    signal_type VARCHAR(60) NOT NULL,
    confidence_score INTEGER NOT NULL DEFAULT 0,
    confidence_band VARCHAR(30) DEFAULT NULL,
    risk_score INTEGER NOT NULL DEFAULT 0,
    risk_band VARCHAR(30) DEFAULT NULL,
    entry_price DECIMAL(14,4) NOT NULL DEFAULT 0,
    stop_loss DECIMAL(14,4) NOT NULL DEFAULT 0,
    target1 DECIMAL(14,4) NOT NULL DEFAULT 0,
    target2 DECIMAL(14,4) NOT NULL DEFAULT 0,
    risk_reward DECIMAL(6,2) NOT NULL DEFAULT 0,
    market_regime VARCHAR(40) DEFAULT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    generated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    opportunity_score INTEGER DEFAULT NULL,
    scenario_tag VARCHAR(60) DEFAULT NULL,
    market_stance VARCHAR(40) DEFAULT NULL,
    factor_scores_json JSONB DEFAULT NULL,
    sector VARCHAR(80) DEFAULT NULL,
    volatility_state VARCHAR(30) DEFAULT NULL,
    engine_phase VARCHAR(20) DEFAULT NULL,
    engine_version VARCHAR(20) DEFAULT NULL,
    generation_source VARCHAR(100) DEFAULT NULL,
    code_build VARCHAR(40) DEFAULT NULL,
    batch_id VARCHAR(60) DEFAULT NULL,
    portfolio_fit_score DECIMAL(10,4) DEFAULT NULL,
    regime_alignment DECIMAL(10,4) DEFAULT NULL,
    ltp DECIMAL(14,4) DEFAULT NULL,
    pct_change DECIMAL(10,4) DEFAULT NULL,
    action_type VARCHAR(30) DEFAULT NULL,
    signal_subtype VARCHAR(60) DEFAULT NULL,
    strategy_group VARCHAR(60) DEFAULT NULL,
    strategy_display VARCHAR(120) DEFAULT NULL,
    strength_tag VARCHAR(40) DEFAULT NULL,
    market_context_tag VARCHAR(60) DEFAULT NULL
  )`,
  // Idempotent ADDs for pre-existing installs where q365_signals was
  // created before these columns existed.
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS portfolio_fit_score DECIMAL(10,4) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS regime_alignment DECIMAL(10,4) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS ltp DECIMAL(14,4) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS pct_change DECIMAL(10,4) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS action_type VARCHAR(30) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS signal_subtype VARCHAR(60) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS strategy_group VARCHAR(60) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS strategy_display VARCHAR(120) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS strength_tag VARCHAR(40) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS market_context_tag VARCHAR(60) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS engine_phase VARCHAR(20) DEFAULT NULL`,
  // If a prior run created engine_phase as INTEGER, widen it to VARCHAR so
  // string values like "phase1" from saveSignals can be stored.
  `ALTER TABLE q365_signals ALTER COLUMN engine_phase TYPE VARCHAR(20) USING engine_phase::VARCHAR`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS engine_version VARCHAR(20) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS generation_source VARCHAR(100) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS code_build VARCHAR(40) DEFAULT NULL`,
  `ALTER TABLE q365_signals ADD COLUMN IF NOT EXISTS batch_id VARCHAR(60) DEFAULT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_symbol_status ON q365_signals (symbol, status)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_status_gen ON q365_signals (status, generated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_batch ON q365_signals (batch_id)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signals_generation_source ON q365_signals (generation_source)`,

  `CREATE TABLE IF NOT EXISTS q365_signal_reasons (
    id BIGSERIAL PRIMARY KEY,
    signal_id BIGINT NOT NULL,
    reason_type TEXT NOT NULL CHECK (reason_type IN ('reason','warning')),
    message VARCHAR(500) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_reasons_signal ON q365_signal_reasons (signal_id)`,

  `CREATE TABLE IF NOT EXISTS q365_signal_feature_snapshots (
    id BIGSERIAL PRIMARY KEY,
    signal_id BIGINT NOT NULL,
    features_json JSONB NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (signal_id)
  )`,

  `CREATE TABLE IF NOT EXISTS q365_signal_lifecycle (
    id BIGSERIAL PRIMARY KEY,
    signal_id BIGINT NOT NULL,
    state VARCHAR(30) NOT NULL,
    reason VARCHAR(200) DEFAULT NULL,
    changed_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_lifecycle_signal ON q365_signal_lifecycle (signal_id)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_lifecycle_state ON q365_signal_lifecycle (state)`,

  `CREATE TABLE IF NOT EXISTS q365_strategy_breakdowns (
    id BIGSERIAL PRIMARY KEY,
    signal_id BIGINT NOT NULL,
    strategy_name VARCHAR(60) NOT NULL,
    matched BOOLEAN NOT NULL DEFAULT FALSE,
    confidence_score INTEGER NOT NULL DEFAULT 0,
    risk_score INTEGER NOT NULL DEFAULT 0,
    regime_fit DECIMAL(5,2) DEFAULT NULL,
    rs_alignment DECIMAL(5,2) DEFAULT NULL,
    sector_fit DECIMAL(5,2) DEFAULT NULL,
    structural_quality DECIMAL(5,2) DEFAULT NULL,
    rejection_reason VARCHAR(300) DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (signal_id, strategy_name)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_strategy_breakdowns_signal ON q365_strategy_breakdowns (signal_id)`,

  `CREATE TABLE IF NOT EXISTS q365_signal_outcomes (
    id BIGSERIAL PRIMARY KEY,
    signal_id BIGINT NOT NULL,
    entry_triggered BOOLEAN NOT NULL DEFAULT FALSE,
    bars_to_entry INTEGER DEFAULT NULL,
    target1_hit BOOLEAN NOT NULL DEFAULT FALSE,
    target2_hit BOOLEAN NOT NULL DEFAULT FALSE,
    target3_hit BOOLEAN NOT NULL DEFAULT FALSE,
    stop_hit BOOLEAN NOT NULL DEFAULT FALSE,
    max_fav_excursion_pct DECIMAL(8,4) DEFAULT NULL,
    max_adv_excursion_pct DECIMAL(8,4) DEFAULT NULL,
    pnl_r DECIMAL(8,4) DEFAULT NULL,
    return_bar5_pct DECIMAL(8,4) DEFAULT NULL,
    return_bar10_pct DECIMAL(8,4) DEFAULT NULL,
    outcome_label VARCHAR(40) DEFAULT NULL,
    evaluated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (signal_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_outcomes_evaluated ON q365_signal_outcomes (evaluated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_signal_outcomes_outcome ON q365_signal_outcomes (outcome_label)`,

  `CREATE TABLE IF NOT EXISTS q365_signal_explanations (
    id BIGSERIAL PRIMARY KEY,
    signal_id BIGINT NOT NULL,
    explanation_json JSONB NOT NULL,
    context_json JSONB DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (signal_id)
  )`,

  `CREATE TABLE IF NOT EXISTS q365_strategy_performance_snapshots (
    id BIGSERIAL PRIMARY KEY,
    strategy_name VARCHAR(60) NOT NULL,
    regime VARCHAR(40) NOT NULL,
    volatility_state VARCHAR(30) DEFAULT 'Normal',
    sector VARCHAR(80) DEFAULT NULL,
    sample_size INTEGER NOT NULL DEFAULT 0,
    win_rate DECIMAL(6,4) NOT NULL DEFAULT 0,
    target1_hit_rate DECIMAL(6,4) NOT NULL DEFAULT 0,
    avg_pnl_r DECIMAL(8,4) NOT NULL DEFAULT 0,
    avg_mfe DECIMAL(8,4) NOT NULL DEFAULT 0,
    avg_mae DECIMAL(8,4) NOT NULL DEFAULT 0,
    environment_fit VARCHAR(30) NOT NULL DEFAULT 'insufficient_data',
    computed_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_strategy_perf_strategy_regime ON q365_strategy_performance_snapshots (strategy_name, regime)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_strategy_perf_computed ON q365_strategy_performance_snapshots (computed_at)`,

  `CREATE TABLE IF NOT EXISTS q365_confidence_calibration (
    id BIGSERIAL PRIMARY KEY,
    bucket VARCHAR(20) NOT NULL,
    strategy_name VARCHAR(60) DEFAULT 'all',
    regime VARCHAR(40) DEFAULT 'all',
    sample_size INTEGER NOT NULL DEFAULT 0,
    target1_hit_rate DECIMAL(6,4) NOT NULL DEFAULT 0,
    avg_mfe DECIMAL(8,4) NOT NULL DEFAULT 0,
    calibration_state VARCHAR(40) NOT NULL DEFAULT 'insufficient_data',
    computed_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_conf_calib_bucket ON q365_confidence_calibration (bucket)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_conf_calib_computed ON q365_confidence_calibration (computed_at)`,

  `CREATE TABLE IF NOT EXISTS q365_adaptive_recommendations (
    id BIGSERIAL PRIMARY KEY,
    strategy_name VARCHAR(60) NOT NULL,
    regime VARCHAR(40) NOT NULL,
    volatility_state VARCHAR(30) DEFAULT 'Normal',
    sector VARCHAR(80) DEFAULT NULL,
    environment_fit VARCHAR(30) NOT NULL DEFAULT 'insufficient_data',
    recommended_modifier INTEGER NOT NULL DEFAULT 0,
    reason VARCHAR(500) DEFAULT NULL,
    sample_size INTEGER NOT NULL DEFAULT 0,
    evidence_strength VARCHAR(20) NOT NULL DEFAULT 'weak',
    computed_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_adaptive_strategy_regime ON q365_adaptive_recommendations (strategy_name, regime)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_adaptive_computed ON q365_adaptive_recommendations (computed_at)`,

  `CREATE TABLE IF NOT EXISTS q365_learning_job_runs (
    id BIGSERIAL PRIMARY KEY,
    job_name VARCHAR(80) NOT NULL,
    status TEXT NOT NULL DEFAULT 'success' CHECK (status IN ('success','failed','running')),
    duration_ms INTEGER NOT NULL DEFAULT 0,
    counts_json JSONB DEFAULT NULL,
    error_msg TEXT DEFAULT NULL,
    run_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_learning_run_at ON q365_learning_job_runs (run_at)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_learning_job_name ON q365_learning_job_runs (job_name, run_at)`,

  // ── NEWS INTELLIGENCE ─────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_news_events (
    id BIGSERIAL PRIMARY KEY,
    source_id VARCHAR(20) NOT NULL,
    external_id VARCHAR(200) NOT NULL,
    dedup_hash VARCHAR(64) NOT NULL,
    title VARCHAR(500) NOT NULL,
    body TEXT,
    url VARCHAR(1000) NOT NULL,
    category VARCHAR(40) NOT NULL DEFAULT 'general',
    sentiment VARCHAR(30) NOT NULL DEFAULT 'neutral',
    sentiment_score DECIMAL(6,3) NOT NULL DEFAULT 0,
    published_at TIMESTAMP NOT NULL,
    fetched_at TIMESTAMP NOT NULL DEFAULT NOW(),
    symbols_json JSONB DEFAULT NULL,
    sectors_json JSONB DEFAULT NULL,
    macro_factors_json JSONB DEFAULT NULL,
    commodities_json JSONB DEFAULT NULL,
    is_processed BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (dedup_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_events_source ON q365_news_events (source_id)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_events_category ON q365_news_events (category)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_events_published ON q365_news_events (published_at)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_events_sentiment ON q365_news_events (sentiment)`,

  `CREATE TABLE IF NOT EXISTS q365_news_scores (
    id BIGSERIAL PRIMARY KEY,
    news_event_id BIGINT NOT NULL,
    symbol VARCHAR(50) NOT NULL,
    trust_score INTEGER NOT NULL DEFAULT 0,
    trust_tier VARCHAR(30) DEFAULT 'unknown',
    sentiment_score DECIMAL(6,3) NOT NULL DEFAULT 0,
    sentiment_magnitude DECIMAL(6,3) NOT NULL DEFAULT 0,
    sentiment_direction VARCHAR(20) DEFAULT 'neutral',
    importance_score INTEGER NOT NULL DEFAULT 0,
    novelty_score INTEGER NOT NULL DEFAULT 0,
    novelty_is_breaking BOOLEAN NOT NULL DEFAULT FALSE,
    freshness_score INTEGER NOT NULL DEFAULT 0,
    freshness_band VARCHAR(20) DEFAULT NULL,
    directness_score INTEGER NOT NULL DEFAULT 0,
    directness_match VARCHAR(30) DEFAULT NULL,
    manipulation_score INTEGER NOT NULL DEFAULT 0,
    manipulation_flags_json JSONB DEFAULT NULL,
    symbol_impact_score INTEGER NOT NULL DEFAULT 0,
    event_risk_score INTEGER NOT NULL DEFAULT 0,
    manipulation_risk_boost INTEGER NOT NULL DEFAULT 0,
    dimensions_json JSONB DEFAULT NULL,
    scored_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (news_event_id, symbol)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_scores_symbol ON q365_news_scores (symbol)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_scores_scored ON q365_news_scores (scored_at)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_scores_impact ON q365_news_scores (symbol_impact_score)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_scores_manip_boost ON q365_news_scores (manipulation_risk_boost)`,

  `CREATE TABLE IF NOT EXISTS q365_news_ingestion_logs (
    id BIGSERIAL PRIMARY KEY,
    total_fetched INTEGER NOT NULL DEFAULT 0,
    duplicates_skipped INTEGER NOT NULL DEFAULT 0,
    new_events INTEGER NOT NULL DEFAULT 0,
    errors_json JSONB DEFAULT NULL,
    source_breakdown_json JSONB DEFAULT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    ran_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_ingestion_ran ON q365_news_ingestion_logs (ran_at)`,

  `CREATE TABLE IF NOT EXISTS q365_news_calibration (
    id BIGSERIAL PRIMARY KEY,
    dimension VARCHAR(40) NOT NULL,
    dimension_value VARCHAR(100) NOT NULL,
    sample_size INTEGER NOT NULL DEFAULT 0,
    win_rate DECIMAL(6,4) NOT NULL DEFAULT 0,
    avg_pnl_r DECIMAL(8,4) NOT NULL DEFAULT 0,
    avg_mfe DECIMAL(8,4) NOT NULL DEFAULT 0,
    avg_mae DECIMAL(8,4) NOT NULL DEFAULT 0,
    target1_hit_rate DECIMAL(6,4) NOT NULL DEFAULT 0,
    target2_hit_rate DECIMAL(6,4) NOT NULL DEFAULT 0,
    stop_rate DECIMAL(6,4) NOT NULL DEFAULT 0,
    sentiment_accuracy DECIMAL(6,4) NOT NULL DEFAULT 0,
    calibrated_trust DECIMAL(6,4) NOT NULL DEFAULT 0,
    calibration_state VARCHAR(40) NOT NULL DEFAULT 'insufficient_data',
    computed_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_calib_dim ON q365_news_calibration (dimension, dimension_value)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_calib_computed ON q365_news_calibration (computed_at)`,

  `CREATE TABLE IF NOT EXISTS q365_news_adaptive_recommendations (
    id BIGSERIAL PRIMARY KEY,
    dimension VARCHAR(40) NOT NULL,
    dimension_value VARCHAR(100) NOT NULL,
    current_modifier INTEGER NOT NULL DEFAULT 0,
    recommended_modifier INTEGER NOT NULL DEFAULT 0,
    trust_adjustment INTEGER NOT NULL DEFAULT 0,
    reason VARCHAR(500) DEFAULT NULL,
    sample_size INTEGER NOT NULL DEFAULT 0,
    evidence_strength VARCHAR(20) NOT NULL DEFAULT 'weak',
    computed_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_adaptive_dim ON q365_news_adaptive_recommendations (dimension, dimension_value)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_news_adaptive_computed ON q365_news_adaptive_recommendations (computed_at)`,

  // ── MANIPULATION ENGINE ───────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_manipulation_snapshots (
    id BIGSERIAL PRIMARY KEY,
    symbol VARCHAR(50) NOT NULL,
    snapshot_date DATE NOT NULL,
    manipulation_score INTEGER NOT NULL DEFAULT 0,
    suspicion_band VARCHAR(20) NOT NULL DEFAULT 'low',
    explanation VARCHAR(500) DEFAULT NULL,
    features_json JSONB DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (symbol, snapshot_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_manip_snapshots_band ON q365_manipulation_snapshots (suspicion_band)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_manip_snapshots_created ON q365_manipulation_snapshots (created_at)`,

  `CREATE TABLE IF NOT EXISTS q365_manipulation_events (
    id BIGSERIAL PRIMARY KEY,
    snapshot_id BIGINT NOT NULL,
    event_type VARCHAR(60) NOT NULL,
    severity VARCHAR(20) NOT NULL DEFAULT 'low',
    detector_label VARCHAR(120) DEFAULT NULL,
    detector_score INTEGER NOT NULL DEFAULT 0,
    triggered BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_manip_events_snapshot ON q365_manipulation_events (snapshot_id)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_manip_events_event_type ON q365_manipulation_events (event_type)`,

  `CREATE TABLE IF NOT EXISTS q365_manipulation_detector_results (
    id BIGSERIAL PRIMARY KEY,
    snapshot_id BIGINT NOT NULL,
    detector_name VARCHAR(60) NOT NULL,
    score INTEGER NOT NULL DEFAULT 0,
    triggered BOOLEAN NOT NULL DEFAULT FALSE,
    details_json JSONB DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_manip_detector_snapshot ON q365_manipulation_detector_results (snapshot_id)`,

  `CREATE TABLE IF NOT EXISTS q365_manipulation_penalties (
    id BIGSERIAL PRIMARY KEY,
    signal_id VARCHAR(60) NOT NULL,
    snapshot_id BIGINT NOT NULL,
    confidence_penalty INTEGER NOT NULL DEFAULT 0,
    risk_penalty INTEGER NOT NULL DEFAULT 0,
    rejection_flag BOOLEAN NOT NULL DEFAULT FALSE,
    reason VARCHAR(500) DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_manip_penalties_signal ON q365_manipulation_penalties (signal_id)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_manip_penalties_snapshot ON q365_manipulation_penalties (snapshot_id)`,

  // ── BACKTESTING ───────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS q365_backtest_runs (
    id BIGSERIAL PRIMARY KEY,
    run_id VARCHAR(60) NOT NULL UNIQUE,
    name VARCHAR(200) NOT NULL,
    description TEXT,
    config_json JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'queued',
    started_at TIMESTAMP DEFAULT NULL,
    completed_at TIMESTAMP DEFAULT NULL,
    duration_ms INTEGER DEFAULT NULL,
    error TEXT DEFAULT NULL,
    summary_json JSONB DEFAULT NULL,
    signal_count INTEGER NOT NULL DEFAULT 0,
    trade_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_q365_backtest_status ON q365_backtest_runs (status)`,
  `CREATE INDEX IF NOT EXISTS idx_q365_backtest_created ON q365_backtest_runs (created_at)`,

  // ── INSTITUTIONAL ALERTS ──────────────────────────────────────
  // Structured alert store with dedup + suppression built in.
  // alert_key is a deterministic SHA-256 over the identifying tuple
  // (category, severity, source, dedup_key) so duplicate inserts
  // short-circuit via upsert (suppression counter).
  `CREATE TABLE IF NOT EXISTS q365_alerts (
    id BIGSERIAL PRIMARY KEY,
    alert_id VARCHAR(40) NOT NULL UNIQUE,
    category VARCHAR(60) NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warning','critical')),
    message TEXT NOT NULL,
    source VARCHAR(80) NOT NULL,
    dedup_key VARCHAR(200) NOT NULL,
    dedup_hash CHAR(64) NOT NULL,
    suppression_state TEXT NOT NULL DEFAULT 'active' CHECK (suppression_state IN ('active','suppressed','muted')),
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    first_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMP DEFAULT NULL,
    payload JSONB DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (dedup_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_alerts_severity ON q365_alerts (severity, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_alerts_category ON q365_alerts (category, last_seen_at)`,
  `CREATE INDEX IF NOT EXISTS idx_alerts_state ON q365_alerts (suppression_state)`,

  // ── SYSTEM CONFIG ─────────────────────────────────────────────
  // Column names MUST be key_name / key_value — systemConfigService.ts,
  // /api/admin/route.ts, setup.ts and migrateQ365.ts all read/write
  // those exact names. An earlier revision of this file used
  // config_key / config_value which caused schema drift on any
  // database where ensureAllSchemas ran before migrateQ365; the
  // drift repair in migrateQ365.ts renames the bad columns back
  // to the canonical form.
  `CREATE TABLE IF NOT EXISTS system_thresholds (
    id SERIAL PRIMARY KEY,
    key_name VARCHAR(100) NOT NULL UNIQUE,
    key_value VARCHAR(200) NOT NULL,
    description VARCHAR(500) DEFAULT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_system_thresholds_key_name ON system_thresholds (key_name)`,
];

const SEED_STATEMENTS: Array<{ sql: string; params?: any[] }> = [
  {
    // MySQL `INSERT IGNORE` → Postgres `ON CONFLICT DO NOTHING`.
    // There is no unique constraint on job_name here, so this will
    // happily insert duplicates on every boot — but the seed is
    // non-blocking and callers only read the latest row per job.
    // TODO(pg-migration): add a unique index on (job_name) if we
    // actually want dedup, or switch the seed to a proper upsert.
    sql: `INSERT INTO q365_learning_job_runs (job_name, status, duration_ms, run_at) VALUES
      ('evaluateSignalOutcomes', 'success', 0, NOW()),
      ('updateConfidenceCalibration', 'success', 0, NOW()),
      ('updateStrategyPerformanceSnapshots', 'success', 0, NOW()),
      ('updateAdaptiveRecommendations', 'success', 0, NOW()),
      ('updateManipulationCalibration', 'success', 0, NOW())
      ON CONFLICT DO NOTHING`,
  },
];

export interface EnsureSchemasResult {
  created: number;
  failed:  number;
  cached:  boolean;  // returned from cache without running DDL this call
}

/**
 * Ensure every table required by the app exists.
 * Runs once per process (cached). Safe to call from any API route.
 * Never throws — logs errors and continues so a single bad DDL doesn't
 * block the entire app from booting.
 *
 * Returns a counts object so callers (CLI wrappers, monitoring) can
 * tell the difference between "all clean" and "30 DDLs failed silently".
 */
export async function ensureAllSchemas(force = false): Promise<EnsureSchemasResult> {
  if (_ensured && !force) {
    return { created: 0, failed: 0, cached: true };
  }

  let created = 0;
  let failed = 0;

  // 1. Run all core DDLs
  for (const ddl of ALL_TABLES) {
    try {
      await db.query(ddl);
      created++;
    } catch (err) {
      failed++;
      const tableName = ddl.match(/CREATE (?:TABLE|INDEX) IF NOT EXISTS (\w+)/i)?.[1] ?? 'unknown';
      console.error(`[ensureAllSchemas] Failed to create ${tableName}:`, (err as Error).message);
    }
  }

  // 2. Delegate market data tables to their dedicated migration module
  //    (single source of truth — same code path CLI uses)
  try {
    await migrateMarketData();
    created += 2; // candles + market_data_snapshots
  } catch (err) {
    failed++;
    console.error('[ensureAllSchemas] migrateMarketData failed:', (err as Error).message);
  }

  // 3. Seed minimal rows so dashboards have something to render
  for (const seed of SEED_STATEMENTS) {
    try {
      await db.query(seed.sql, seed.params);
    } catch {
      // seed failures are non-blocking
    }
  }

  console.log(`[ensureAllSchemas] Ready. ${created} DDL executed, ${failed} failed.`);
  // Only cache a CLEAN run. If any DDL failed, leave _ensured=false so
  // the next API call retries — otherwise a transient failure at boot
  // (Postgres not ready, auth flake) permanently poisons the cache and
  // every subsequent request hits "column does not exist / relation
  // does not exist" errors that Next 14 surfaces as "reading 'bind'"
  // crashes. The cost of re-running when tables already exist is zero
  // (CREATE TABLE IF NOT EXISTS is a no-op after the first success).
  if (failed === 0) {
    _ensured = true;
  } else {
    console.warn(
      `[ensureAllSchemas] NOT caching — ${failed} DDL(s) failed. ` +
      `Next API request will retry.`,
    );
  }
  return { created, failed, cached: false };
}

/** Force re-run on next call (for admin reset endpoint). */
export function resetSchemaCache(): void {
  _ensured = false;
}
