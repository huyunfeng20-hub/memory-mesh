-- Migration 0006: SMS read-only archive (M03X bridge -> D1 -> MCP read tools)
-- One-way inbound only; no send/delete path. OTP codes are returned only by
-- sms_get_otp for the immediate login; audit logs never store bodies/codes.
-- Idempotent: safe to re-run against production D1 (memory-mesh-memory-db).

CREATE TABLE IF NOT EXISTS sms_messages (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  from_addr TEXT NOT NULL,
  body TEXT NOT NULL,
  received_at TEXT,
  device_id TEXT,
  is_otp INTEGER NOT NULL DEFAULT 0,
  otp_code TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sms_messages_created ON sms_messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_messages_otp ON sms_messages(is_otp, created_at DESC);
