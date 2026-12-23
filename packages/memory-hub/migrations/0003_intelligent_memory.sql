-- Migration 0003: Intelligent Memory Phases 5-9
-- Idempotent where possible; note SQLite ALTER TABLE ADD COLUMN fails if column exists,
-- so run statements individually or via migration runner.

ALTER TABLE memories ADD COLUMN kind TEXT NOT NULL DEFAULT 'fact';
ALTER TABLE memories ADD COLUMN review_state TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE memories ADD COLUMN ref_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memories ADD COLUMN last_referenced_at TEXT;
ALTER TABLE memories ADD COLUMN verify_status TEXT;
ALTER TABLE memories ADD COLUMN verify_note TEXT;

CREATE INDEX IF NOT EXISTS idx_memories_review_state ON memories(review_state, status, updated_at);

CREATE TABLE IF NOT EXISTS working_context (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  task_key TEXT NOT NULL,
  summary TEXT NOT NULL,
  ttl_expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(namespace, task_key)
);

CREATE INDEX IF NOT EXISTS idx_working_ctx_ns_exp ON working_context(namespace, ttl_expires_at);
