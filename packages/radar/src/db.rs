use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use worker::D1Database;

use crate::auth::{generate_random_hex, sha256_hex};

const DEFAULT_DEVICE_SCOPES: [&str; 5] = [
    "global:read",
    "ns:rw",
    "handoff:rw",
    "writing:read",
    "bootstrap:read",
];

#[derive(Debug, Deserialize)]
struct CountRow {
    c: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct MemoryStatsRow {
    total_memories: Option<i64>,
    global_active: Option<i64>,
    pending_conflicts: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize)]
struct HeartbeatRow {
    node: Option<String>,
    status: Option<String>,
    last_seen: Option<String>,
    today_writes: Option<i64>,
    today_dedups: Option<i64>,
    meta_json: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct HandoffRow {
    id: Option<String>,
    from_ns: Option<String>,
    to_ns: Option<String>,
    title: Option<String>,
    status: Option<String>,
    created_at: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct AuditRow {
    id: Option<String>,
    actor: Option<String>,
    namespace: Option<String>,
    action: Option<String>,
    detail: Option<String>,
    created_at: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct TokenRow {
    id: Option<String>,
    label: Option<String>,
    namespace: Option<String>,
    token_prefix: Option<String>,
    revoked: Option<i64>,
    last_used_at: Option<String>,
}

async fn query_count(db: &D1Database, sql: &str) -> Result<i64, String> {
    let row = db
        .prepare(sql)
        .first::<CountRow>(None)
        .await
        .map_err(|e| format!("D1 count query failed: {e}"))?;
    Ok(row.and_then(|r| r.c).unwrap_or(0))
}

pub async fn fetch_radar_state(db: &D1Database) -> Result<Value, String> {
    // Collapse 3 separate full-table scans of `memories` into 1 conditional-aggregation query.
    let mem_stats = db
        .prepare(
            "SELECT \
               COUNT(*) AS total_memories, \
               COALESCE(SUM(CASE WHEN namespace = 'global' AND status = 'active' THEN 1 ELSE 0 END), 0) AS global_active, \
               COALESCE(SUM(CASE WHEN status = 'pending_conflict' THEN 1 ELSE 0 END), 0) AS pending_conflicts \
             FROM memories",
        )
        .first::<MemoryStatsRow>(None)
        .await
        .map_err(|e| format!("D1 memories stats query failed: {e}"))?;
    let total_memories = mem_stats
        .as_ref()
        .and_then(|r| r.total_memories)
        .unwrap_or(0);
    let global_active = mem_stats
        .as_ref()
        .and_then(|r| r.global_active)
        .unwrap_or(0);
    let pending_conflicts = mem_stats
        .as_ref()
        .and_then(|r| r.pending_conflicts)
        .unwrap_or(0);

    let pending_cards = query_count(
        db,
        "SELECT COUNT(*) as c FROM quiz_cards WHERE status='pending'",
    )
    .await?;
    let saved_ideas = query_count(db, "SELECT COUNT(*) as c FROM content_ideas").await?;

    let heartbeats: Vec<HeartbeatRow> = db
        .prepare("SELECT node, status, last_seen, today_writes, today_dedups, meta_json FROM agent_heartbeats ORDER BY last_seen DESC")
        .all()
        .await
        .map_err(|e| format!("D1 heartbeats query failed: {e}"))?
        .results()
        .map_err(|e| format!("D1 heartbeats decode failed: {e}"))?;

    let handoffs: Vec<HandoffRow> = db
        .prepare("SELECT id, from_ns, to_ns, title, status, created_at FROM handoffs ORDER BY created_at DESC LIMIT 12")
        .all()
        .await
        .map_err(|e| format!("D1 handoffs query failed: {e}"))?
        .results()
        .map_err(|e| format!("D1 handoffs decode failed: {e}"))?;

    let audits: Vec<AuditRow> = db
        .prepare("SELECT id, actor, namespace, action, detail, created_at FROM audit_logs ORDER BY created_at DESC LIMIT 15")
        .all()
        .await
        .map_err(|e| format!("D1 audits query failed: {e}"))?
        .results()
        .map_err(|e| format!("D1 audits decode failed: {e}"))?;

    let tokens: Vec<TokenRow> = db
        .prepare("SELECT id, label, namespace, token_prefix, revoked, last_used_at FROM api_tokens ORDER BY created_at DESC")
        .all()
        .await
        .map_err(|e| format!("D1 tokens query failed: {e}"))?
        .results()
        .map_err(|e| format!("D1 tokens decode failed: {e}"))?;

    Ok(json!({
        "stats": {
            "total_memories": total_memories,
            "global_active": global_active,
            "pending_conflicts": pending_conflicts,
            "pending_cards": pending_cards,
            "saved_ideas": saved_ideas,
        },
        "heartbeats": heartbeats,
        "handoffs": handoffs,
        "audits": audits,
        "tokens": tokens,
    }))
}

async fn log_audit(
    db: &D1Database,
    actor: &str,
    namespace: &str,
    action: &str,
    detail: &str,
) -> Result<(), String> {
    let suffix = generate_random_hex(8)?;
    let now_ms = js_sys::Date::now() as i64;
    let id = format!("aud_{now_ms}_{suffix}");
    db.prepare(
        "INSERT INTO audit_logs (id, actor, namespace, action, detail) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
    .bind(&[
        id.into(),
        actor.into(),
        namespace.into(),
        action.into(),
        detail.into(),
    ])
    .map_err(|e| format!("D1 audit bind failed: {e}"))?
    .run()
    .await
    .map_err(|e| format!("D1 audit insert failed: {e}"))?;
    Ok(())
}

pub async fn issue_device_token(
    db: &D1Database,
    label: &str,
    ns: &str,
    raw_token: &str,
) -> Result<String, String> {
    let suffix = generate_random_hex(8)?;
    let now_ms = js_sys::Date::now() as i64;
    let tid = format!("tok_{now_ms}_{suffix}");
    let scopes_json = serde_json::to_string(&DEFAULT_DEVICE_SCOPES)
        .map_err(|e| format!("Scopes encode failed: {e}"))?;
    let token_hash = sha256_hex(raw_token);
    let prefix_chars: String = raw_token.chars().take(12).collect();
    let prefix = format!("{prefix_chars}...");

    db.prepare(
        "INSERT INTO api_tokens (id, label, namespace, scopes_json, token_hash, token_prefix, revoked) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
    )
    .bind(&[
        tid.clone().into(),
        label.into(),
        ns.into(),
        scopes_json.into(),
        token_hash.into(),
        prefix.into(),
    ])
    .map_err(|e| format!("D1 token bind failed: {e}"))?
    .run()
    .await
    .map_err(|e| format!("D1 token insert failed: {e}"))?;

    let _ = log_audit(
        db,
        "radar_admin",
        ns,
        "token:issue",
        &format!("label={label}"),
    )
    .await;
    Ok(tid)
}

pub async fn revoke_device_token(db: &D1Database, token_id: &str) -> Result<(), String> {
    db.prepare("UPDATE api_tokens SET revoked = 1 WHERE id = ?1")
        .bind(&[token_id.into()])
        .map_err(|e| format!("D1 revoke bind failed: {e}"))?
        .run()
        .await
        .map_err(|e| format!("D1 revoke update failed: {e}"))?;

    let _ = log_audit(
        db,
        "radar_admin",
        "global",
        "token:revoke",
        &format!("id={token_id}"),
    )
    .await;
    Ok(())
}
