-- Migration 0004: Human Decisions (append-only telemetry & preference training table for review_memory)
-- Idempotent: safe to re-run against production D1 (memory-mesh-memory-db).
-- Note: input field `order` is stored in column `decision_order` to avoid SQL reserved keyword quoting.

CREATE TABLE IF NOT EXISTS human_decisions (
  id TEXT PRIMARY KEY,
  mem_id TEXT NOT NULL,
  action TEXT NOT NULL,
  note TEXT,
  dwell_ms INTEGER,
  edited INTEGER,
  category TEXT,
  namespace TEXT,
  confidence_before REAL,
  decision_order INTEGER,
  decided_at TEXT,
  device TEXT,
  actor_ns TEXT NOT NULL,
  actor_label TEXT,
  result_mem_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_human_decisions_mem ON human_decisions(mem_id, created_at);

CREATE INDEX IF NOT EXISTS idx_human_decisions_action_created ON human_decisions(action, created_at);
