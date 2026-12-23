use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use wasm_bindgen::JsValue;
use worker::{D1Database, Env};

use crate::auth::{AuthMode, AuthState};
use crate::error::{now_epoch_ms, now_iso_utc, redact_secrets, AppError};
use crate::storage::d1;

pub const ALLOWED_OPS_ACTIONS: [&str; 8] = [
    "health_check",
    "git_pull_repo",
    "run_wechat_publisher",
    "read_logs",
    "systemd_action",
    "run_hermes_task",
    "run_agent_task",
    "sync_script",
];

#[derive(Debug, Deserialize)]
struct OpsNodeRow {
    node_id: String,
    hostname: Option<String>,
    #[allow(dead_code)]
    outbound_ip: Option<String>,
    os_info: Option<String>,
    uptime: Option<String>,
    meta_json: Option<String>,
    last_seen: String,
}

#[derive(Debug, Deserialize)]
struct ExistingOpsTaskRow {
    task_id: String,
    target_node: String,
    action: String,
    status: String,
    created_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct OpsTaskSummaryRow {
    task_id: String,
    target_node: String,
    action: String,
    note: Option<String>,
    status: String,
    exit_code: Option<i64>,
    attempt_count: Option<i64>,
    max_attempts: Option<i64>,
    failure_reason: Option<String>,
    engine_planned: Option<String>,
    engine_actual: Option<String>,
    fallback_used: Option<i64>,
    lease_expires_at: Option<String>,
    created_at: String,
    started_at: Option<String>,
    finished_at: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OpsTaskFullRow {
    task_id: String,
    target_node: String,
    action: String,
    params_json: Option<String>,
    note: Option<String>,
    status: String,
    exit_code: Option<i64>,
    stdout: Option<String>,
    stderr: Option<String>,
    idempotency_key: Option<String>,
    lease_token: Option<String>,
    lease_expires_at: Option<String>,
    attempt_count: Option<i64>,
    max_attempts: Option<i64>,
    failure_reason: Option<String>,
    engine_planned: Option<String>,
    engine_actual: Option<String>,
    fallback_used: Option<i64>,
    stage: Option<String>,
    created_at: String,
    started_at: Option<String>,
    finished_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ListTasksArgs {
    #[serde(default)]
    target_node: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct GetTaskArgs {
    task_id: String,
}

#[derive(Debug, Deserialize)]
struct DispatchSubtask {
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    target_node: Option<String>,
    #[serde(default)]
    engine: Option<String>,
    #[serde(default)]
    complexity: Option<String>,
    #[serde(default)]
    workdir: Option<String>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
    #[serde(default)]
    max_attempts: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct OpsDispatchArgs {
    #[serde(default)]
    target_node: Option<String>,
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
    #[serde(default)]
    max_attempts: Option<i64>,
    #[serde(default)]
    engine_planned: Option<String>,
    #[serde(default)]
    batch_note: Option<String>,
    #[serde(default)]
    tasks: Option<Vec<DispatchSubtask>>,
}

fn random_suffix(len: usize) -> String {
    let chars = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rand_num = (js_sys::Math::random() * 2_176_782_336.0) as u64;
    let mut s = String::with_capacity(len);
    for _ in 0..len {
        s.push(chars[(rand_num % 36) as usize] as char);
        rand_num /= 36;
    }
    s
}

fn normalize_capabilities(raw_caps: Option<&Value>) -> Value {
    let keys = ["wechat_draft", "image_gen", "llm_engine"];
    let mut out = Map::new();
    for k in keys {
        let item = raw_caps.and_then(|v| v.as_object()).and_then(|o| o.get(k));
        let valid = item
            .and_then(|v| v.as_object())
            .and_then(|o| o.get("status").and_then(|s| s.as_str()))
            .filter(|s| matches!(*s, "ok" | "error" | "unknown"));
        if let (Some(status), Some(obj)) = (valid, item.and_then(|v| v.as_object())) {
            let checked_at = obj.get("checked_at").cloned().unwrap_or(Value::Null);
            let detail = obj
                .get("detail")
                .and_then(|d| d.as_str())
                .map(|s| Value::String(redact_secrets(s).chars().take(200).collect()))
                .unwrap_or(Value::Null);
            out.insert(
                k.to_string(),
                json!({
                    "status": status,
                    "checked_at": checked_at,
                    "detail": detail,
                }),
            );
        } else {
            out.insert(
                k.to_string(),
                json!({
                    "status": "unknown",
                    "checked_at": Value::Null,
                    "detail": Value::Null,
                }),
            );
        }
    }
    Value::Object(out)
}

pub async fn ops_list_nodes(env: &Env) -> Result<Value, AppError> {
    let db = d1::get_ops_db(env)?;
    d1::ensure_ops_schema(&db).await?;

    let stmt = db.prepare("SELECT * FROM ops_nodes ORDER BY last_seen DESC");
    let res = stmt
        .all()
        .await
        .map_err(|e| AppError::storage("D1_QUERY_ERROR", format!("查询 ops_nodes 失败: {e}")))?;
    let rows = res
        .results::<OpsNodeRow>()
        .map_err(|e| AppError::storage("D1_DECODE_ERROR", format!("解析 ops_nodes 失败: {e}")))?;

    let now_ms = now_epoch_ms() as f64;
    let mut nodes = Vec::with_capacity(rows.len());
    for r in rows {
        let parsed_ms = js_sys::Date::parse(&r.last_seen);
        let age_sec = if parsed_ms.is_nan() {
            999_999_i64
        } else {
            ((now_ms - parsed_ms) / 1000.0).round() as i64
        };
        let meta: Value = r
            .meta_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_else(|| json!({}));
        let display_name = match r.node_id.as_str() {
            "surface" => "余舟（Surface）",
            "kirin" => "华为麒麟（Kirin）",
            other => other,
        };
        let heartbeat_status = if age_sec <= 180 {
            "online"
        } else if age_sec <= 900 {
            "stale"
        } else {
            "offline"
        };
        let caps = normalize_capabilities(meta.get("capabilities"));
        nodes.push(json!({
            "node_id": r.node_id,
            "display_name": display_name,
            "hostname": r.hostname,
            "os_info": r.os_info,
            "uptime": r.uptime,
            "online": age_sec <= 180,
            "heartbeat_status": heartbeat_status,
            "last_seen_sec_ago": age_sec,
            "last_seen": r.last_seen,
            "capabilities": caps,
            "meta": meta,
        }));
    }

    Ok(json!({
        "ok": true,
        "count": nodes.len(),
        "nodes": nodes,
    }))
}

pub(crate) async fn get_publisher_node_health(env: &Env, node_id: &str) -> Value {
    let db = match d1::get_ops_db(env) {
        Ok(db) => db,
        Err(_) => {
            return json!({
                "node_id": node_id,
                "online": false,
                "status": "unknown",
            });
        }
    };
    if d1::ensure_ops_schema(&db).await.is_err() {
        return json!({
            "node_id": node_id,
            "online": false,
            "status": "unknown",
        });
    }
    let stmt = db.prepare(
        "SELECT node_id, hostname, outbound_ip, os_info, uptime, meta_json, last_seen FROM ops_nodes WHERE node_id = ?1 LIMIT 1",
    );
    let bound = match stmt.bind(&[node_id.into()]) {
        Ok(b) => b,
        Err(_) => {
            return json!({
                "node_id": node_id,
                "online": false,
                "status": "unknown",
            });
        }
    };
    let row = match bound.first::<OpsNodeRow>(None).await {
        Ok(Some(r)) => r,
        _ => {
            return json!({
                "node_id": node_id,
                "online": false,
                "status": "unknown",
            });
        }
    };
    let now_ms = now_epoch_ms() as f64;
    let parsed_ms = js_sys::Date::parse(&row.last_seen);
    let age_sec = if parsed_ms.is_nan() {
        999_999_i64
    } else {
        ((now_ms - parsed_ms) / 1000.0).round() as i64
    };
    let online = age_sec <= 180;
    let status = if online {
        "online"
    } else if age_sec <= 900 {
        "stale"
    } else {
        "offline"
    };
    json!({
        "node_id": row.node_id,
        "hostname": row.hostname,
        "os_info": row.os_info,
        "uptime": row.uptime,
        "online": online,
        "status": status,
        "age_seconds": age_sec,
        "last_seen": row.last_seen,
    })
}

#[allow(clippy::too_many_arguments)]
async fn enqueue_single_task(
    db: &D1Database,
    target_node: &str,
    action: &str,
    params: &Value,
    note: &str,
    idempotency_key: Option<&str>,
    max_attempts: i64,
    engine_planned: Option<&str>,
) -> Result<Value, AppError> {
    if !ALLOWED_OPS_ACTIONS.contains(&action) {
        return Err(AppError::bad_request(
            "DISALLOWED_OPS_ACTION",
            format!(
                "不允许的动作: {action}。仅允许白名单动作: {}",
                ALLOWED_OPS_ACTIONS.join(", ")
            ),
        ));
    }

    if let Some(idem) = idempotency_key {
        let trimmed = idem.trim();
        if !trimmed.is_empty() {
            let stmt = db.prepare(
                "SELECT task_id, target_node, action, status, created_at FROM ops_tasks WHERE idempotency_key = ?1 LIMIT 1",
            );
            if let Ok(bound) = stmt.bind(&[trimmed.into()]) {
                if let Ok(Some(existing)) = bound.first::<ExistingOpsTaskRow>(None).await {
                    return Ok(json!({
                        "ok": true,
                        "deduplicated": true,
                        "task_id": existing.task_id,
                        "target_node": existing.target_node,
                        "action": existing.action,
                        "status": existing.status,
                        "created_at": existing.created_at,
                    }));
                }
            }
        }
    }

    let now = now_iso_utc();
    let task_id = format!("ops_{}_{}", now_epoch_ms(), random_suffix(5));
    let params_json = serde_json::to_string(params).unwrap_or_else(|_| "{}".to_string());
    let clean_note = redact_secrets(note);
    let clamped_attempts = max_attempts.clamp(1, 5);
    let planned = engine_planned
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            params
                .as_object()
                .and_then(|o| o.get("engine"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });

    let idem_js = match idempotency_key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(k) => JsValue::from_str(k),
        None => JsValue::NULL,
    };
    let planned_js = match planned.as_deref() {
        Some(p) => JsValue::from_str(p),
        None => JsValue::NULL,
    };

    let stmt = db.prepare(
        "INSERT INTO ops_tasks (task_id, target_node, action, params_json, note, status, idempotency_key, attempt_count, max_attempts, engine_planned, stage, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, 0, ?7, ?8, 'queued', ?9)",
    );
    let bound = stmt
        .bind(&[
            task_id.clone().into(),
            target_node.into(),
            action.into(),
            params_json.into(),
            clean_note.into(),
            idem_js,
            (clamped_attempts as f64).into(),
            planned_js,
            now.clone().into(),
        ])
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?;
    bound
        .run()
        .await
        .map_err(|e| AppError::storage("D1_INSERT_ERROR", format!("ops_tasks 写入失败: {e}")))?;

    d1::record_task_event(db, &task_id, "ops_task", Some(target_node), "enqueued", action).await;

    Ok(json!({
        "ok": true,
        "task_id": task_id,
        "target_node": target_node,
        "action": action,
        "status": "pending",
        "created_at": now,
    }))
}

pub async fn ops_dispatch(env: &Env, args: Value, auth: &AuthState) -> Result<Value, AppError> {
    if auth.mode != AuthMode::Master {
        return Err(AppError::forbidden(
            "OPS_DISPATCH_MASTER_ONLY",
            "Forbidden: ops_dispatch requires permanent master token",
        ));
    }

    let parsed: OpsDispatchArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let db = d1::get_ops_db(env)?;
    d1::ensure_ops_schema(&db).await?;

    let default_node = parsed
        .target_node
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("surface");

    if let Some(ref tasks) = parsed.tasks {
        if tasks.is_empty() {
            return Err(AppError::bad_request(
                "EMPTY_TASKS",
                "tasks 不能为空数组",
            ));
        }
        if tasks.len() > 12 {
            return Err(AppError::bad_request(
                "TOO_MANY_TASKS",
                "单批次最多并行下发 12 条子任务",
            ));
        }

        let batch_id = format!("batch_{}_{}", now_epoch_ms(), random_suffix(5));
        let batch_note = parsed.batch_note.as_deref().unwrap_or("");
        let mut enqueued = Vec::with_capacity(tasks.len());

        for (i, t) in tasks.iter().enumerate() {
            let node = t
                .target_node
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(default_node);
            let action = t
                .action
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("run_agent_task");

            if action == "run_agent_task"
                && t.prompt.as_deref().map(str::trim).unwrap_or("").is_empty()
                && t.params
                    .as_ref()
                    .and_then(|p| p.get("prompt"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
            {
                return Err(AppError::bad_request(
                    "MISSING_SUBTASK_PROMPT",
                    format!("tasks[{i}] 缺少 prompt"),
                ));
            }

            let mut params_obj = t
                .params
                .as_ref()
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            if let Some(ref p) = t.prompt {
                if !p.trim().is_empty() {
                    params_obj.insert("prompt".to_string(), Value::String(p.clone()));
                }
            }
            if let Some(ref eng) = t.engine {
                if !eng.trim().is_empty() {
                    params_obj.insert("engine".to_string(), Value::String(eng.clone()));
                }
            }
            if let Some(ref cpx) = t.complexity {
                if !cpx.trim().is_empty() {
                    params_obj.insert("complexity".to_string(), Value::String(cpx.clone()));
                }
            }
            if let Some(ref wd) = t.workdir {
                if !wd.trim().is_empty() {
                    params_obj.insert("workdir".to_string(), Value::String(wd.clone()));
                }
            }
            params_obj.insert("batch_id".to_string(), Value::String(batch_id.clone()));
            params_obj.insert(
                "subtask_index".to_string(),
                Value::Number(((i + 1) as u64).into()),
            );

            let raw_note = t
                .note
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| Some(batch_note).filter(|s| !s.trim().is_empty()))
                .unwrap_or("并行子任务");
            let full_note: String = format!("[{batch_id}#{}] {raw_note}", i + 1)
                .chars()
                .take(200)
                .collect();

            let res = enqueue_single_task(
                &db,
                node,
                action,
                &Value::Object(params_obj),
                &full_note,
                t.idempotency_key.as_deref(),
                t.max_attempts.unwrap_or(3),
                t.engine.as_deref(),
            )
            .await?;
            enqueued.push(res);
        }

        return Ok(json!({
            "ok": true,
            "mode": "batch",
            "batch_id": batch_id,
            "count": enqueued.len(),
            "tasks": enqueued,
        }));
    }

    let action = parsed
        .action
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::bad_request(
                "MISSING_ACTION_OR_TASKS",
                "缺少 action 或 tasks（单任务需传 action，批量并发需传非空 tasks 数组）",
            )
        })?;

    let params = parsed.params.unwrap_or_else(|| json!({}));
    let note = parsed.note.as_deref().unwrap_or("");
    let mut res = enqueue_single_task(
        &db,
        default_node,
        action,
        &params,
        note,
        parsed.idempotency_key.as_deref(),
        parsed.max_attempts.unwrap_or(3),
        parsed.engine_planned.as_deref(),
    )
    .await?;
    if let Some(obj) = res.as_object_mut() {
        obj.insert("mode".to_string(), Value::String("single".to_string()));
    }
    Ok(res)
}

pub async fn ops_list_tasks(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: ListTasksArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let db = d1::get_ops_db(env)?;
    d1::ensure_ops_schema(&db).await?;

    let limit = parsed.limit.unwrap_or(20).clamp(1, 100);
    let mut sql = String::from(
        "SELECT task_id, target_node, action, note, status, exit_code, attempt_count, max_attempts, failure_reason, engine_planned, engine_actual, fallback_used, lease_expires_at, created_at, started_at, finished_at FROM ops_tasks WHERE 1=1",
    );
    let mut binds: Vec<JsValue> = Vec::new();
    let mut idx = 1;

    if let Some(ref node) = parsed.target_node {
        let trimmed = node.trim();
        if !trimmed.is_empty() {
            sql.push_str(&format!(" AND target_node = ?{idx}"));
            binds.push(JsValue::from_str(trimmed));
            idx += 1;
        }
    }
    if let Some(ref st) = parsed.status {
        let trimmed = st.trim();
        if !trimmed.is_empty() {
            sql.push_str(&format!(" AND status = ?{idx}"));
            binds.push(JsValue::from_str(trimmed));
            idx += 1;
        }
    }
    sql.push_str(&format!(" ORDER BY created_at DESC LIMIT ?{idx}"));
    binds.push(JsValue::from_f64(limit as f64));

    let stmt = db.prepare(&sql);
    let bound = stmt
        .bind(&binds)
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?;
    let res = bound
        .all()
        .await
        .map_err(|e| AppError::storage("D1_QUERY_ERROR", format!("查询 ops_tasks 失败: {e}")))?;
    let rows = res
        .results::<OpsTaskSummaryRow>()
        .map_err(|e| AppError::storage("D1_DECODE_ERROR", format!("解析 ops_tasks 失败: {e}")))?;

    Ok(json!({
        "ok": true,
        "count": rows.len(),
        "tasks": rows,
    }))
}

pub async fn ops_get_task(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: GetTaskArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;
    let task_id = parsed.task_id.trim();
    if task_id.is_empty() {
        return Err(AppError::bad_request("MISSING_TASK_ID", "缺少 task_id"));
    }

    let db = d1::get_ops_db(env)?;
    d1::ensure_ops_schema(&db).await?;

    let stmt = db.prepare("SELECT * FROM ops_tasks WHERE task_id = ?1 LIMIT 1");
    let bound = stmt
        .bind(&[task_id.into()])
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?;
    let Some(row) = bound
        .first::<OpsTaskFullRow>(None)
        .await
        .map_err(|e| AppError::storage("D1_QUERY_ERROR", format!("查询 ops_tasks 失败: {e}")))?
    else {
        return Err(AppError::not_found(
            "TASK_NOT_FOUND",
            format!("未找到任务: {task_id}"),
        ));
    };

    let params_val: Value = row
        .params_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));

    let mut task_val = serde_json::to_value(&row).unwrap_or_else(|_| json!({}));
    if let Some(obj) = task_val.as_object_mut() {
        obj.insert("params".to_string(), params_val);
    }

    Ok(json!({
        "ok": true,
        "task": task_val,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capabilities_defaults_to_unknown() {
        let caps = normalize_capabilities(None);
        assert_eq!(caps["wechat_draft"]["status"], "unknown");
        assert_eq!(caps["image_gen"]["status"], "unknown");
        assert_eq!(caps["llm_engine"]["status"], "unknown");

        let raw = json!({
            "wechat_draft": { "status": "ok", "checked_at": "2026-12-01T00:00:00Z", "detail": "Bearer secret_abc" },
            "image_gen": { "status": "bogus" }
        });
        let caps2 = normalize_capabilities(Some(&raw));
        assert_eq!(caps2["wechat_draft"]["status"], "ok");
        assert_eq!(caps2["wechat_draft"]["detail"], "Bearer [REDACTED]");
        assert_eq!(caps2["image_gen"]["status"], "unknown");
    }

    #[test]
    fn allowed_actions_match_spec() {
        assert!(ALLOWED_OPS_ACTIONS.contains(&"health_check"));
        assert!(ALLOWED_OPS_ACTIONS.contains(&"run_agent_task"));
        assert!(!ALLOWED_OPS_ACTIONS.contains(&"rm_rf"));
    }
}
