// ════════════════════════════════════════════════════════════════
//  Idempotent schema ensure for the news-engine layer.
//
//  Called once per process by any code path that needs the
//  news intelligence tables to exist (ingestion pipeline,
//  API routes, scheduler, etc).
// ════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

let _ensured = false;

export async function ensureNewsSchemas(): Promise<void> {
  if (_ensured) return;

  const ddl = [
    // ── Core news events table ─────────────────────────────────
    // One row per unique news item. Dedup via UNIQUE(dedup_hash).
    // All downstream processing reads from this table — raw text
    // never leaks into scoring or signal layers.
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
      sentiment_score DECIMAL(4,3) NOT NULL DEFAULT 0.000,
      published_at TIMESTAMP NOT NULL,
      fetched_at TIMESTAMP NOT NULL,
      symbols_json JSONB,
      sectors_json JSONB,
      macro_factors_json JSONB,
      commodities_json JSONB,
      is_processed BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (dedup_hash)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_events_source ON q365_news_events(source_id)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_events_published ON q365_news_events(published_at)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_events_category ON q365_news_events(category)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_events_sentiment ON q365_news_events(sentiment)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_events_processed ON q365_news_events(is_processed)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_events_external ON q365_news_events(source_id, external_id)`,

    // ── Entity links ───────────────────────────────────────────
    // Many-to-many relationship: each news event can link to
    // multiple entities (symbols, sectors, macro factors, commodities).
    // One row per (event, entity_type, entity_value) triple.
    `CREATE TABLE IF NOT EXISTS q365_news_entity_links (
      id BIGSERIAL PRIMARY KEY,
      news_event_id BIGINT NOT NULL,
      entity_type VARCHAR(20) NOT NULL,
      entity_value VARCHAR(100) NOT NULL,
      confidence SMALLINT NOT NULL DEFAULT 50,
      match_method VARCHAR(20) NOT NULL DEFAULT 'keyword',
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (news_event_id, entity_type, entity_value)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_entity_links_event ON q365_news_entity_links(news_event_id)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_entity_links_entity ON q365_news_entity_links(entity_type, entity_value)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_entity_links_symbol ON q365_news_entity_links(entity_value)`,

    // ── News score cards ─────────────────────────────────────
    // One row per (news_event, symbol) pair. Stores the full
    // multi-dimensional score card computed by Phase 2 scoring.
    // Composite fields (symbol_impact, event_risk, manipulation_boost)
    // are denormalized for fast queries — dimension JSON is the
    // audit trail.
    `CREATE TABLE IF NOT EXISTS q365_news_scores (
      id BIGSERIAL PRIMARY KEY,
      news_event_id BIGINT NOT NULL,
      symbol VARCHAR(50) NOT NULL,
      trust_score SMALLINT NOT NULL DEFAULT 0,
      trust_tier VARCHAR(20) NOT NULL DEFAULT 'unknown',
      sentiment_score SMALLINT NOT NULL DEFAULT 0,
      sentiment_magnitude SMALLINT NOT NULL DEFAULT 0,
      sentiment_direction VARCHAR(10) NOT NULL DEFAULT 'neutral',
      importance_score SMALLINT NOT NULL DEFAULT 0,
      novelty_score SMALLINT NOT NULL DEFAULT 0,
      novelty_is_breaking BOOLEAN NOT NULL DEFAULT FALSE,
      freshness_score SMALLINT NOT NULL DEFAULT 0,
      freshness_band VARCHAR(20) NOT NULL DEFAULT 'stale',
      directness_score SMALLINT NOT NULL DEFAULT 0,
      directness_match VARCHAR(30) NOT NULL DEFAULT 'none',
      manipulation_score SMALLINT NOT NULL DEFAULT 0,
      manipulation_flags_json JSONB,
      symbol_impact_score SMALLINT NOT NULL DEFAULT 0,
      event_risk_score SMALLINT NOT NULL DEFAULT 0,
      manipulation_risk_boost SMALLINT NOT NULL DEFAULT 0,
      dimensions_json JSONB,
      scored_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (news_event_id, symbol)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_scores_symbol ON q365_news_scores(symbol)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_scores_impact ON q365_news_scores(symbol_impact_score DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_scores_risk ON q365_news_scores(event_risk_score DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_scores_event ON q365_news_scores(news_event_id)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_scores_scored ON q365_news_scores(scored_at)`,

    // ── Signal ↔ News linkage ──────────────────────────────────
    // Many-to-many: which news events influenced which signals.
    // Populated during Phase 4 signal generation, after
    // enrichSignalWithNews() resolves the modifier.
    `CREATE TABLE IF NOT EXISTS q365_signal_news_linkage (
      id BIGSERIAL PRIMARY KEY,
      signal_id BIGINT NOT NULL,
      news_event_id BIGINT NOT NULL,
      symbol VARCHAR(50) NOT NULL,
      impact_contribution SMALLINT NOT NULL DEFAULT 0,
      trust_at_linkage SMALLINT NOT NULL DEFAULT 50,
      sentiment_at_linkage SMALLINT NOT NULL DEFAULT 0,
      modifier_applied SMALLINT NOT NULL DEFAULT 0,
      linkage_type VARCHAR(30) NOT NULL DEFAULT 'direct_symbol',
      linkage_confidence SMALLINT NOT NULL DEFAULT 50,
      signal_generated_at TIMESTAMP,
      news_event_published_at TIMESTAMP,
      scoring_version VARCHAR(20) NOT NULL DEFAULT 'v1',
      linked_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (signal_id, news_event_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_news_linkage_signal ON q365_signal_news_linkage(signal_id)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_news_linkage_news ON q365_signal_news_linkage(news_event_id)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_news_linkage_symbol ON q365_signal_news_linkage(symbol)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_news_linkage_linked ON q365_signal_news_linkage(linked_at)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_signal_news_linkage_type ON q365_signal_news_linkage(linkage_type)`,

    // ── News calibration (by category) ───────────────────────
    // Aggregated outcome statistics per news category.
    // Recomputed daily by the learning scheduler.
    `CREATE TABLE IF NOT EXISTS q365_news_calibration (
      id BIGSERIAL PRIMARY KEY,
      dimension VARCHAR(20) NOT NULL,
      dimension_value VARCHAR(50) NOT NULL,
      sample_size INT NOT NULL DEFAULT 0,
      win_rate DECIMAL(5,4) DEFAULT 0,
      avg_pnl_r DECIMAL(8,4) DEFAULT 0,
      avg_mfe DECIMAL(8,4) DEFAULT 0,
      avg_mae DECIMAL(8,4) DEFAULT 0,
      target1_hit_rate DECIMAL(5,4) DEFAULT 0,
      target2_hit_rate DECIMAL(5,4) DEFAULT 0,
      stop_rate DECIMAL(5,4) DEFAULT 0,
      sentiment_accuracy DECIMAL(5,4) DEFAULT 0,
      calibrated_trust SMALLINT DEFAULT 50,
      calibration_state VARCHAR(30) NOT NULL DEFAULT 'insufficient_data',
      computed_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_calibration_dim ON q365_news_calibration(dimension, dimension_value)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_calibration_computed ON q365_news_calibration(computed_at)`,

    // ── News adaptive recommendations ────────────────────────
    // Bounded suggestions for modifier/trust adjustments.
    // All auditable — no auto rule rewrite.
    `CREATE TABLE IF NOT EXISTS q365_news_adaptive_recommendations (
      id BIGSERIAL PRIMARY KEY,
      dimension VARCHAR(20) NOT NULL,
      dimension_value VARCHAR(50) NOT NULL,
      current_modifier SMALLINT NOT NULL DEFAULT 0,
      recommended_modifier SMALLINT NOT NULL DEFAULT 0,
      trust_adjustment SMALLINT NOT NULL DEFAULT 0,
      reason TEXT,
      sample_size INT NOT NULL DEFAULT 0,
      evidence_strength VARCHAR(20) NOT NULL DEFAULT 'weak',
      computed_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_adaptive_recommendations_dim ON q365_news_adaptive_recommendations(dimension, dimension_value)`,
    `CREATE INDEX IF NOT EXISTS idx_q365_news_adaptive_recommendations_computed ON q365_news_adaptive_recommendations(computed_at)`,

    // ── Ingestion audit log ────────────────────────────────────
    // One row per pipeline run. Tracks counts, errors, timing
    // for observability and debugging.
    `CREATE TABLE IF NOT EXISTS q365_news_ingestion_log (
      id BIGSERIAL PRIMARY KEY,
      run_at TIMESTAMP NOT NULL,
      total_fetched INT NOT NULL DEFAULT 0,
      duplicates_skipped INT NOT NULL DEFAULT 0,
      new_events INT NOT NULL DEFAULT 0,
      errors_json JSONB,
      source_breakdown_json JSONB,
      duration_ms INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    )`,
  ];

  for (const sql of ddl) {
    await db.query(sql);
  }

  _ensured = true;
  console.log('[ensureNewsSchemas] News intelligence tables ensured.');
}
