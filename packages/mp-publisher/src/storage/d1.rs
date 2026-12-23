use std::collections::HashMap;
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{D1Database, Env};

use crate::error::{now_iso_utc, redact_secrets, AppError};

#[derive(Debug, Clone, Deserialize)]
pub struct IdempotentJobRow {
    pub job_id: String,
    pub lifecycle_status: String,
    pub media_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DraftStatusRow {
    pub job_id: String,
    pub lifecycle_status: String,
    pub media_id: Option<String>,
}

pub fn get_ops_db(env: &Env) -> Result<D1Database, AppError> {
    env.d1("OPS_DB")
        .map_err(|e| AppError::storage("D1_UNBOUND", format!("D1 数据库 OPS_DB 未绑定: {e}")))
}

pub async fn ensure_ops_schema(db: &D1Database) -> Result<(), AppError> {
    let stmts = [
        "CREATE TABLE IF NOT EXISTS ops_nodes (
          node_id TEXT PRIMARY KEY,
          hostname TEXT,
          outbound_ip TEXT,
          os_info TEXT,
          uptime TEXT,
          meta_json TEXT,
          last_seen TEXT NOT NULL
        )",
        "CREATE TABLE IF NOT EXISTS ops_tasks (
          task_id TEXT PRIMARY KEY,
          target_node TEXT NOT NULL,
          action TEXT NOT NULL,
          params_json TEXT,
          note TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          exit_code INTEGER,
          stdout TEXT,
          stderr TEXT,
          idempotency_key TEXT UNIQUE,
          lease_token TEXT,
          lease_expires_at TEXT,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          failure_reason TEXT,
          engine_planned TEXT,
          engine_actual TEXT,
          fallback_used INTEGER,
          stage TEXT,
          created_at TEXT NOT NULL,
          started_at TEXT,
          finished_at TEXT
        )",
    ];
    for sql in stmts {
        let stmt = db.prepare(sql);
        stmt.run().await.map_err(|e| {
            AppError::storage("D1_SCHEMA_ERROR", format!("初始化 ops 表结构失败: {e}"))
        })?;
    }
    Ok(())
}

pub async fn find_idempotent_job(
    db: &D1Database,
    idempotency_key: &str,
) -> Result<Option<IdempotentJobRow>, AppError> {
    let stmt = db.prepare(
        "SELECT job_id, lifecycle_status, media_id, created_at FROM draft_jobs_index WHERE idempotency_key = ?1 LIMIT 1",
    );
    let bound = stmt
        .bind(&[idempotency_key.into()])
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?;
    bound
        .first::<IdempotentJobRow>(None)
        .await
        .map_err(|e| AppError::storage("D1_QUERY_ERROR", format!("队列数据库暂不可用，无法确认幂等: {e}")))
}

#[allow(clippy::too_many_arguments)]
pub async fn insert_draft_job_index(
    db: &D1Database,
    job_id: &str,
    idempotency_key: Option<&str>,
    channel: &str,
    title: &str,
    inline_images_count: usize,
    engine_planned: Option<&str>,
    engine_actual: Option<&str>,
    fallback_used: Option<bool>,
    now: &str,
) -> Result<(), AppError> {
    let stmt = db.prepare(
        "INSERT INTO draft_jobs_index (
           job_id, idempotency_key, channel, title, lifecycle_status, content_stage,
           inline_images_count, engine_planned, engine_actual, fallback_used,
           created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, 'ready_to_publish', 'ready_to_publish', ?5, ?6, ?7, ?8, ?9, ?10)",
    );

    let idem_js = match idempotency_key {
        Some(k) => JsValue::from_str(k),
        None => JsValue::NULL,
    };
    let ep_js = match engine_planned {
        Some(s) => JsValue::from_str(s),
        None => JsValue::NULL,
    };
    let ea_js = match engine_actual {
        Some(s) => JsValue::from_str(s),
        None => JsValue::NULL,
    };
    let fb_js = match fallback_used {
        Some(true) => JsValue::from_f64(1.0),
        Some(false) => JsValue::from_f64(0.0),
        None => JsValue::NULL,
    };

    let bound = stmt
        .bind(&[
            job_id.into(),
            idem_js,
            channel.into(),
            title.into(),
            (inline_images_count as f64).into(),
            ep_js,
            ea_js,
            fb_js,
            now.into(),
            now.into(),
        ])
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?;

    bound
        .run()
        .await
        .map_err(|e| AppError::storage("D1_INSERT_ERROR", format!("索引写入失败: {e}")))?;
    Ok(())
}

pub async fn list_draft_job_statuses(
    db: &D1Database,
    job_ids: &[String],
) -> Result<HashMap<String, DraftStatusRow>, AppError> {
    let mut map = HashMap::new();
    if job_ids.is_empty() {
        return Ok(map);
    }
    let placeholders: Vec<String> = (1..=job_ids.len()).map(|i| format!("?{i}")).collect();
    let sql = format!(
        "SELECT job_id, lifecycle_status, media_id FROM draft_jobs_index WHERE job_id IN ({})",
        placeholders.join(",")
    );
    let stmt = db.prepare(&sql);
    let binds: Vec<JsValue> = job_ids.iter().map(|id| JsValue::from_str(id)).collect();
    let bound = stmt
        .bind(&binds)
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?;
    let res = bound
        .all()
        .await
        .map_err(|e| AppError::storage("D1_QUERY_ERROR", format!("D1 query failed: {e}")))?;
    let rows = res
        .results::<DraftStatusRow>()
        .map_err(|e| AppError::storage("D1_DECODE_ERROR", format!("D1 decode failed: {e}")))?;
    for row in rows {
        map.insert(row.job_id.clone(), row);
    }
    Ok(map)
}

#[allow(clippy::too_many_arguments)]
pub async fn update_draft_job_status(
    db: &D1Database,
    job_id: &str,
    target_status: &str,
    content_stage: &str,
    media_id: &str,
    error_code: Option<&str>,
    error_msg: Option<&str>,
    now: &str,
) -> Result<(), AppError> {
    let sql = "UPDATE draft_jobs_index
         SET lifecycle_status = ?1,
             content_stage = ?2,
             media_id = COALESCE(NULLIF(?3, ''), media_id),
             last_error_code = ?4,
             last_error_msg = ?5,
             lease_expires_at = NULL,
             finished_at = CASE WHEN ?6 IN ('published', 'failed_manual', 'void') THEN ?7 ELSE finished_at END,
             updated_at = ?8
         WHERE job_id = ?9";
    let stmt = db.prepare(sql);
    let ec_js = match error_code {
        Some(s) if !s.is_empty() => JsValue::from_str(s),
        _ => JsValue::NULL,
    };
    let em_js = match error_msg {
        Some(s) if !s.is_empty() => JsValue::from_str(s),
        _ => JsValue::NULL,
    };
    let bound = stmt
        .bind(&[
            target_status.into(),
            content_stage.into(),
            media_id.into(),
            ec_js,
            em_js,
            target_status.into(),
            now.into(),
            now.into(),
            job_id.into(),
        ])
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?;
    bound
        .run()
        .await
        .map_err(|e| AppError::storage("D1_UPDATE_ERROR", format!("D1 update failed: {e}")))?;
    Ok(())
}

pub async fn record_task_event(
    db: &D1Database,
    ref_id: &str,
    ref_type: &str,
    node_id: Option<&str>,
    event_type: &str,
    detail: &str,
) {
    let stmt = db.prepare(
        "INSERT INTO ops_task_events (ref_id, ref_type, node_id, event_type, detail, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    );
    let clean_detail: String = redact_secrets(detail).chars().take(1000).collect();
    let node_js = match node_id {
        Some(n) => JsValue::from_str(n),
        None => JsValue::NULL,
    };
    let now = now_iso_utc();
    if let Ok(bound) = stmt.bind(&[
        ref_id.into(),
        ref_type.into(),
        node_js,
        event_type.into(),
        clean_detail.into(),
        now.into(),
    ]) {
        let _ = bound.run().await;
    }
}
