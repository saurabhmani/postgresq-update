// ════════════════════════════════════════════════════════════════
//  Execution engine DB schema
//
//  Three tables govern the live trading pipeline end-to-end:
//
//    q365_exec_signals   — every signal the strategy engine emits.
//                          Immutable log; a row is created before
//                          risk checks so we can audit rejections.
//
//    q365_exec_trades    — one row per order sent to the broker.
//                          Keyed by broker order_id (unique). The
//                          postback webhook updates this row as
//                          the order moves COMPLETE / CANCELLED /
//                          REJECTED. Includes 'role' so entry,
//                          stop, and target orders for the same
//                          position are linked.
//
//    q365_exec_positions — open + closed positions. One row per
//                          round-trip. Updated on entry fill,
//                          updated again on exit fill, pnl computed
//                          on close.
//
//  ensureExecutionSchema() is idempotent — called from bootTicker
//  once per process. It CREATE TABLE IF NOT EXISTS, so existing
//  installations are safe.
// ════════════════════════════════════════════════════════════════

import { logger } from '@/lib/logger';
import { db } from '@/lib/db';

const log = logger.child({ component: 'executionSchema' });

let schemaEnsured = false;

export async function ensureExecutionSchema(): Promise<void> {
  if (schemaEnsured) return;

  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_exec_signals (
      id              SERIAL PRIMARY KEY,
      symbol          VARCHAR(64)   NOT NULL,
      side            TEXT          NOT NULL CHECK (side IN ('BUY','SELL')),
      price           DECIMAL(12,4) NOT NULL,
      confidence      DECIMAL(6,2)  NULL,
      strategy        VARCHAR(64)   NULL,
      stop_loss       DECIMAL(12,4) NULL,
      target_1        DECIMAL(12,4) NULL,
      engine_entry    DECIMAL(12,4) NULL,
      volume          BIGINT        NULL,
      outcome         VARCHAR(32)   NOT NULL DEFAULT 'emitted',
      outcome_reason  VARCHAR(255)  NULL,
      created_at      TIMESTAMP     NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_exec_signals_symbol_ts ON q365_exec_signals(symbol, created_at)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_exec_signals_outcome ON q365_exec_signals(outcome)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_exec_trades (
      id                SERIAL PRIMARY KEY,
      order_id          VARCHAR(64)   NOT NULL,
      parent_order_id   VARCHAR(64)   NULL,
      symbol            VARCHAR(64)   NOT NULL,
      side              TEXT          NOT NULL CHECK (side IN ('BUY','SELL')),
      role              TEXT          NOT NULL DEFAULT 'ENTRY' CHECK (role IN ('ENTRY','STOP','TARGET')),
      quantity          INT           NOT NULL,
      requested_price   DECIMAL(12,4) NULL,
      average_price     DECIMAL(12,4) NULL,
      filled_quantity   INT           NOT NULL DEFAULT 0,
      pending_quantity  INT           NULL,
      status            VARCHAR(32)   NOT NULL,
      status_message    VARCHAR(255)  NULL,
      product           VARCHAR(16)   NULL,
      order_type        VARCHAR(16)   NULL,
      trigger_price     DECIMAL(12,4) NULL,
      position_id       INT           NULL,
      signal_id         INT           NULL,
      dry_run           BOOLEAN       NOT NULL DEFAULT TRUE,
      error             TEXT          NULL,
      placed_at         TIMESTAMP     NOT NULL DEFAULT NOW(),
      exchange_ts       TIMESTAMP     NULL,
      updated_at        TIMESTAMP     NOT NULL DEFAULT NOW(),
      UNIQUE (order_id)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_exec_trades_symbol ON q365_exec_trades(symbol)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_exec_trades_status ON q365_exec_trades(status)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_exec_trades_position ON q365_exec_trades(position_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_exec_trades_signal ON q365_exec_trades(signal_id)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS q365_exec_positions (
      id                SERIAL PRIMARY KEY,
      symbol            VARCHAR(64)   NOT NULL,
      side              TEXT          NOT NULL CHECK (side IN ('BUY','SELL')),
      quantity          INT           NOT NULL,
      filled_quantity   INT           NOT NULL DEFAULT 0,
      requested_price   DECIMAL(12,4) NULL,
      entry_price       DECIMAL(12,4) NULL,
      exit_price        DECIMAL(12,4) NULL,
      stop_loss         DECIMAL(12,4) NULL,
      target_1          DECIMAL(12,4) NULL,
      pnl               DECIMAL(14,4) NULL,
      pnl_pct           DECIMAL(10,4) NULL,
      status            TEXT          NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','OPEN','CLOSED','CANCELLED')),
      exit_reason       VARCHAR(32)   NULL,
      entry_order_id    VARCHAR(64)   NULL,
      stop_order_id     VARCHAR(64)   NULL,
      target_order_id   VARCHAR(64)   NULL,
      entry_signal_id   INT           NULL,
      strategy          VARCHAR(64)   NULL,
      dry_run           BOOLEAN       NOT NULL DEFAULT TRUE,
      opened_at         TIMESTAMP     NOT NULL DEFAULT NOW(),
      filled_at         TIMESTAMP     NULL,
      closed_at         TIMESTAMP     NULL
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_exec_positions_symbol_status ON q365_exec_positions(symbol, status)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_exec_positions_status ON q365_exec_positions(status)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_q365_exec_positions_entry_order ON q365_exec_positions(entry_order_id)`);

  schemaEnsured = true;
  console.log('[execution] schema ensured (signals/trades/positions)');
}
