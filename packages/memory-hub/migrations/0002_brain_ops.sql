-- Migration 0002: Brain Ops (Memory Inbox append-only + Compute Router state)
-- Idempotent: safe to re-run against production D1 (memory-mesh-memory-db).

CREATE TABLE IF NOT EXISTS memory_inbox (
  id TEXT PRIMARY KEY,
  from_ns TEXT NOT NULL,
  from_label TEXT,
  source_agent TEXT,
  kind TEXT NOT NULL DEFAULT 'other',
  content TEXT NOT NULL,
  importance INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'pending',
  content_hash TEXT NOT NULL,
  result_note TEXT,
  processed_by TEXT,
  processed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_inbox_status_created ON memory_inbox(status, created_at);

CREATE INDEX IF NOT EXISTS idx_inbox_hash ON memory_inbox(content_hash, status);

CREATE TABLE IF NOT EXISTS compute_state (
  pool TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'unknown',
  remaining REAL,
  unit TEXT,
  exhausted_until TEXT,
  reset_at TEXT,
  extra_json TEXT,
  verified_at TEXT,
  source TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
