//! Non-MCP HTTP REST routes ported from JS main (commit fa978f4) for
//! Surface publisher (`surface_wechat_publisher.py` / `local_agent_pull_and_push.py`),
//! dual-node `ops_agent`, and public `/go` onboarding guide.

use serde::Deserialize;
use serde_json::{json, Value};
use wasm_bindgen::JsValue;
use worker::{D1Database, Env};

use crate::error::{iso_from_epoch_ms, now_epoch_ms, now_iso_utc, redact_secrets, AppError};
use crate::storage::{d1, kv};
use crate::tools::ops::ALLOWED_OPS_ACTIONS;

const DEFAULT_JOB_LEASE_SECONDS: i64 = 300;
const DEFAULT_OPS_LEASE_SECONDS: i64 = 600;
const LEGACY_RUNNING_TIMEOUT_MS: f64 = 20.0 * 60.0 * 1000.0;

#[derive(Debug, Deserialize)]
struct CandidateJobRow {
    job_id: String,
}

#[derive(Debug, Deserialize)]
struct ExistingOpsTaskRow {
    task_id: String,
    target_node: String,
    action: String,
    status: String,
    created_at: String,
}

#[derive(Debug, Deserialize)]
struct PendingOpsTaskRow {
    task_id: String,
    target_node: String,
    action: String,
    params_json: Option<String>,
    note: Option<String>,
    created_at: String,
    attempt_count: Option<i64>,
    #[allow(dead_code)]
    max_attempts: Option<i64>,
}

fn generate_lease_token(prefix: &str) -> String {
    let ms = now_epoch_ms();
    let chars = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut r1 = (js_sys::Math::random() * 2_176_782_336.0) as u64;
    let mut r2 = (js_sys::Math::random() * 2_176_782_336.0) as u64;
    let mut suffix = String::with_capacity(12);
    for _ in 0..6 {
        suffix.push(chars[(r1 % 36) as usize] as char);
        r1 /= 36;
    }
    for _ in 0..6 {
        suffix.push(chars[(r2 % 36) as usize] as char);
        r2 /= 36;
    }
    format!("{prefix}_{ms}_{suffix}")
}

fn generate_ops_task_id() -> String {
    let ms = now_epoch_ms();
    let chars = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut r = (js_sys::Math::random() * 60_466_176.0) as u64; // 36^5
    let mut suffix = String::with_capacity(5);
    for _ in 0..5 {
        suffix.push(chars[(r % 36) as usize] as char);
        r /= 36;
    }
    format!("ops_{ms}_{suffix}")
}

fn d1_changes(res: &worker::D1Result) -> usize {
    res.meta()
        .ok()
        .flatten()
        .and_then(|m| m.changes)
        .unwrap_or(0)
}

fn opt_str<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(|v| v.as_str())
}

fn str_or_default<'a>(obj: &'a serde_json::Map<String, Value>, key: &str, default: &'a str) -> &'a str {
    opt_str(obj, key)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default)
}

fn i64_or_default(obj: &serde_json::Map<String, Value>, key: &str, default: i64) -> i64 {
    obj.get(key)
        .and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_f64().map(|f| f as i64))
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
        })
        .unwrap_or(default)
}

fn clamp_job_lease_seconds(raw: i64) -> i64 {
    let v = if raw == 0 { DEFAULT_JOB_LEASE_SECONDS } else { raw };
    v.clamp(60, 1200)
}

fn clamp_ops_lease_seconds(raw: i64) -> i64 {
    let v = if raw == 0 { DEFAULT_OPS_LEASE_SECONDS } else { raw };
    v.clamp(60, 3600)
}

pub fn map_report_publish_status(status: &str, resolve_action: &str) -> (&'static str, &'static str) {
    match resolve_action {
        "confirm_published" => ("published", "done"),
        "allow_retry" => ("ready_to_publish", "ready_to_publish"),
        "void" => ("void", "void"),
        _ => match status {
            "uncertain_needs_verify" | "uncertain" => ("uncertain_needs_verify", "uncertain"),
            "failed_manual" | "failed" => ("failed_manual", "failed"),
            _ => ("published", "done"),
        },
    }
}

pub fn map_ops_report_status(status: &str, exit_code: i64) -> &'static str {
    if status == "uncertain_needs_verify" || status == "uncertain" {
        "uncertain_needs_verify"
    } else if status == "failed" || exit_code != 0 {
        "failed"
    } else {
        "done"
    }
}

/// 未配置 `SITE_NAME` 时的回退品牌与标题域名，与原版写死文本逐字节一致，
/// 保证未配置站点在任意 origin 下的 /go 输出不变（正文里的 `{base}` 仍取请求 origin，
/// 与原版行为相同）。配置任一站点变量后均不触发。
const DEFAULT_FALLBACK_SITE_BRAND: &str = "My Publication";
const DEFAULT_FALLBACK_SITE_HOST: &str = "mp.memory-mesh.example.com";

/// Public Markdown guide for `GET /go` (mirrors JS `src/index.js:91-111`,
/// aligned with DEC-02 xiaolvshu rendered_cards single-channel rule).
///
/// - 未配 `SITE_NAME`：品牌与标题域名走回退常量，输出与原版逐字节一致。
/// - 配了 `SITE_NAME`：品牌取其首段（如「一生平凡世代安康 · 内容中枢」→「一生平凡世代安康」），
///   标题域名用 `url::Url::parse` 从 origin 安全提取 host[:port]。
/// - `elderly`（`ELDERLY_PROFILE == "1"`，由 /go 路由独立控制）：返回本站完整开工
///   工作流（爸爸号口径）；否则返回极简开工协议，选题池固定为社群/社会学口径，
///   不再由品牌名字面量硬编码判断。
pub fn render_go_guide(origin: &str, site_name: Option<&str>, elderly: bool) -> String {
    let base = origin.trim_end_matches('/');
    let configured_brand = site_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.split(" · ").next().unwrap_or(s).trim())
        .filter(|s| !s.is_empty());
    let brand = configured_brand.unwrap_or(DEFAULT_FALLBACK_SITE_BRAND);
    let host: String = if configured_brand.is_some() {
        url::Url::parse(base)
            .ok()
            .and_then(|u| {
                u.host_str().map(|h| match u.port() {
                    Some(p) => format!("{h}:{p}"),
                    None => h.to_string(),
                })
            })
            .unwrap_or_else(|| {
                base.trim_start_matches("https://")
                    .trim_start_matches("http://")
                    .split('/')
                    .next()
                    .unwrap_or(base)
                    .to_string()
            })
    } else {
        DEFAULT_FALLBACK_SITE_HOST.to_string()
    };
    if elderly {
        // 父亲号等启用老年档的站点：/go 直接给出本站完整工作流，客户端读完即可开工，
        // 不依赖客户端本地工作区文件，也不依赖用户另行下指令。
        return format!(
            r#"# {brand} · 开工工作流（{host}）

你连接的是微信公众号「{brand}」的内容中枢。照下面步骤执行，不需要用户再给其他指令。

## 第 0 步：拉取最新规范与选题（每次开工必做）

带请求头 `Authorization: Bearer <你的令牌>`，GET 以下两个地址，把内容读进上下文。客户端本地工作区里有没有旧文件都不作数，一律以这里为准：

- `{base}/files/spec`：《写作规范》——人设、文风、产量、红线，全文为准。
- `{base}/files/topics`：《选题库》——选题从未用条目里挑，近 7 天已发过的主题不要重复。

## 第 1 步：产量与时限

- 每天：小绿书 3 条 + 长文 1 篇，选题类别搭配开（做饭、种菜、过日子、亲情轮换）。
- 全部要在早上 6 点前入队完毕；做不完先交已完成的，缺的写进汇报，不要拖过 6 点。

## 第 2 步：生产

- 配图只许调用 `generate_image_ai`，不许用任何其他生图方式顶替，连不上就停下报告。provider：日常 `auto`，长文封面 `paid`（失败降级 Kolors），禁用 `free`。提示词按无人场景写（工具自动加无人物与日间光线）。带 `watermark_warning` 的图弃用重生，最多重试 2 次。
- 长文：800–1300 字，按《写作规范》的结构写；调用 `format_wechat_html` 排版（本站已启用老年大字版式，不要自己拼小字 HTML），封面图 URL 放 `payload.cover_image_url`，正文配图放 `payload.inline_images`。
- 小绿书：每条 3–6 张图。优先把图做成 1242×1660 竖版成品图卡（图上叠标题短句，字大而清楚），用 `payload.rendered_cards` 提交图卡 URL；若只能交原图，用 `payload.cards[].image_url` 提交 `generate_image_ai` 返回的图 URL。`payload.caption` 必填，100–200 字配文。缺图或转存失败会被拒收，不要用占位图顶替。

## 第 3 步：入队（唯一的推稿通道）

- 每条内容调用 `save_draft_job` 入队：长文 `channel="longform"`，小绿书 `channel="xiaolvshu"`，`title` 填标题，`idempotency_key` 用「日期+标题」防重复入队。
- 入队成功即算交付：推稿队列会自动把内容推入公众号草稿箱，号主本人会在草稿箱里挑选发表。
- 红线：严禁直接发表，严禁调用任何群发接口；只入队、只进草稿箱。

## 第 4 步：汇报

向用户汇报：今日 4 条的标题、各自的 `job_id`、用图数量、弃用重生张数、入队成功与失败明细。失败要写清卡在哪一步、报错原文，不许改用其他方式顶替，不许静默跳过。
"#
        );
    }
    let topic_pool = "社群/社会学选题池";
    format!(
        r#"# {brand} · 极简 Agent 开工协议（{host}）

你已读取「{brand}」内容中枢自学入口。只需凭用户提供的【授权码】（放入请求头 `Authorization: Bearer <授权码>`），按以下 3 步直接执行：

## 第 1 步：确认接入与最新规范
向 `POST {base}/mcp` 发送标准 MCP JSON-RPC 2.0 请求（`initialize` / `tools/list` / `resources/list`）：
- 默认规则：仅推用户点名的渠道；除非用户明确说“全量”“同步IMA”或“发早报”，否则 `push_ima` 与 `push_morning_brief` 必须为 `false`。
- 微信推稿红线：一律只入草稿箱，严禁群发。

## 第 2 步：严格按最新规范生产
- 长文：先结合 `search_hot_topics` 碰撞近 7 天热点与{topic_pool}；在 2–3 个核心章节后规划 `inline_images` 并逐一调用 `generate_image_ai` 生成无人物横图；调用 `format_wechat_html`（传 `inline_images`）排版预检 + `generate_image_ai` 生成无人物封面图。
- 小绿书：调用方直接渲染 5 张以上 1242×1660 竖版成品图卡，通过 `rendered_cards` 提交成品图卡 URL 并必填 `caption`（入队强制转存 R2，严禁降级）。
- 小红书：生成 5-6 张图卡与标题正文，直接保存到你自己工作区的置顶文件夹（如 `00_小红书待发/<日期_标题>/`）。

## 第 3 步：入队（由定时推稿队列自动推入微信草稿箱）
- 调用 `save_draft_job` 将完整内容包存入队列（携带 `idempotency_key`、`inline_images` / `rendered_cards` 及真实模型引擎元数据）。
- 完成创作与 `save_draft_job` 入队后，向用户汇报 `job_id` 与标题即可。
"#
    )
}

/// `POST /api/jobs/claim` — mirrors JS `claimNextDraftJob` (`src/integrations.js:560-646`).
pub async fn api_jobs_claim(env: &Env, body: Value) -> Result<Value, AppError> {
    let db = d1::get_ops_db(env)?;
    let kv_store = kv::get_content_hub_kv(env)?;
    d1::ensure_ops_schema(&db).await?;

    let empty = serde_json::Map::new();
    let obj = body.as_object().unwrap_or(&empty);
    let node_id = str_or_default(obj, "node_id", "surface");
    let channel = opt_str(obj, "channel").map(str::trim).unwrap_or("");
    let lease_sec = clamp_job_lease_seconds(i64_or_default(obj, "lease_seconds", DEFAULT_JOB_LEASE_SECONDS));

    let now_ms = js_sys::Date::now();
    let now_iso = iso_from_epoch_ms(now_ms);

    // 1. Any expired publishing lease -> mark uncertain_needs_verify (never blindly re-publish)
    let expire_stmt = db.prepare(
        "UPDATE draft_jobs_index
         SET lifecycle_status = 'uncertain_needs_verify',
             content_stage = 'uncertain',
             lease_expires_at = NULL,
             last_error_code = 'PUBLISH_LEASE_EXPIRED',
             last_error_msg = '推稿节点超时未回执，微信侧结果不明确，请人工核实草稿箱后再操作',
             updated_at = ?1
         WHERE lifecycle_status = 'publishing'
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at < ?2",
    );
    if let Ok(bound) = expire_stmt.bind(&[now_iso.clone().into(), now_iso.clone().into()]) {
        let _ = bound.run().await;
    }

    // 2. Query next ready_to_publish job
    let cand: Option<CandidateJobRow> = if !channel.is_empty() {
        let stmt = db.prepare(
            "SELECT job_id FROM draft_jobs_index WHERE lifecycle_status = 'ready_to_publish' AND channel = ?1 ORDER BY created_at ASC LIMIT 1",
        );
        stmt.bind(&[channel.into()])
            .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?
            .first::<CandidateJobRow>(None)
            .await
            .map_err(|e| AppError::storage("D1_QUERY_ERROR", format!("查询 draft_jobs_index 失败: {e}")))?
    } else {
        db.prepare(
            "SELECT job_id FROM draft_jobs_index WHERE lifecycle_status = 'ready_to_publish' ORDER BY created_at ASC LIMIT 1",
        )
        .first::<CandidateJobRow>(None)
        .await
        .map_err(|e| AppError::storage("D1_QUERY_ERROR", format!("查询 draft_jobs_index 失败: {e}")))?
    };

    let Some(cand) = cand else {
        return Ok(json!({ "ok": true, "has_job": false, "job": null }));
    };

    let lease_until = iso_from_epoch_ms(now_ms + (lease_sec as f64) * 1000.0);
    let lease_token = generate_lease_token("pub");

    let upd = db
        .prepare(
            "UPDATE draft_jobs_index
             SET lifecycle_status = 'publishing',
                 content_stage = 'publishing',
                 leased_by = ?1,
                 lease_token = ?2,
                 lease_expires_at = ?3,
                 attempt_count = COALESCE(attempt_count, 0) + 1,
                 started_at = COALESCE(started_at, ?4),
                 updated_at = ?5
             WHERE job_id = ?6 AND lifecycle_status = 'ready_to_publish'",
        )
        .bind(&[
            node_id.into(),
            lease_token.clone().into(),
            lease_until.clone().into(),
            now_iso.clone().into(),
            now_iso.into(),
            cand.job_id.clone().into(),
        ])
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?
        .run()
        .await
        .map_err(|e| AppError::storage("D1_UPDATE_ERROR", format!("原子领取草稿任务失败: {e}")))?;

    if d1_changes(&upd) == 0 {
        return Ok(json!({ "ok": true, "has_job": false, "job": null }));
    }

    let full_job = match kv::get_job(&kv_store, &cand.job_id).await {
        Ok(j) => j,
        Err(e) => return Ok(json!({ "ok": false, "error": e.message() })),
    };

    d1::record_task_event(
        &db,
        &cand.job_id,
        "draft_job",
        Some(node_id),
        "publish_claimed",
        &format!("lease_until={lease_until}"),
    )
    .await;

    Ok(json!({
        "ok": true,
        "has_job": true,
        "lease_token": lease_token,
        "lease_expires_at": lease_until,
        "job": full_job,
    }))
}

/// `POST /api/jobs/report-publish` — mirrors JS `reportDraftPublishResult` (`src/integrations.js:673-766`).
pub async fn api_jobs_report_publish(env: &Env, body: Value) -> Result<Value, AppError> {
    let empty = serde_json::Map::new();
    let obj = body.as_object().unwrap_or(&empty);
    let job_id = opt_str(obj, "job_id").map(str::trim).unwrap_or("");
    if job_id.is_empty() {
        return Ok(json!({ "ok": false, "error": "缺少 job_id" }));
    }

    let status = str_or_default(obj, "status", "published");
    let media_id = opt_str(obj, "media_id").map(str::trim).unwrap_or("");
    let error_code = opt_str(obj, "error_code").map(str::trim).unwrap_or("");
    let error_msg = opt_str(obj, "error_msg").unwrap_or("");
    let inline_images_uploaded = i64_or_default(obj, "inline_images_uploaded", 0);
    let lease_token = opt_str(obj, "lease_token").map(str::trim).unwrap_or("");
    let resolve_action = opt_str(obj, "resolve_action").map(str::trim).unwrap_or("");
    let note = opt_str(obj, "note").unwrap_or("");

    let now = now_iso_utc();
    let (target_status, content_stage) = map_report_publish_status(status, resolve_action);
    let clean_err_msg: String = redact_secrets(error_msg).chars().take(500).collect();

    if let Ok(db) = d1::get_ops_db(env) {
        let _ = d1::ensure_ops_schema(&db).await;
        let ec_js = if error_code.is_empty() {
            JsValue::NULL
        } else {
            JsValue::from_str(error_code)
        };
        let em_js = if clean_err_msg.is_empty() {
            JsValue::NULL
        } else {
            JsValue::from_str(&clean_err_msg)
        };

        let use_lease_guard = !lease_token.is_empty() && resolve_action.is_empty();
        let sql = if use_lease_guard {
            "UPDATE draft_jobs_index
             SET lifecycle_status = ?1, content_stage = ?2,
                 media_id = COALESCE(NULLIF(?3, ''), media_id),
                 inline_images_uploaded = COALESCE(?4, inline_images_uploaded),
                 last_error_code = ?5, last_error_msg = ?6,
                 lease_expires_at = NULL,
                 finished_at = CASE WHEN ?7 IN ('published', 'failed_manual') THEN ?8 ELSE finished_at END,
                 updated_at = ?9
             WHERE job_id = ?10 AND (lease_token IS NULL OR lease_token = ?11)"
        } else {
            "UPDATE draft_jobs_index
             SET lifecycle_status = ?1, content_stage = ?2,
                 media_id = COALESCE(NULLIF(?3, ''), media_id),
                 inline_images_uploaded = COALESCE(?4, inline_images_uploaded),
                 last_error_code = ?5, last_error_msg = ?6,
                 lease_expires_at = NULL,
                 finished_at = CASE WHEN ?7 IN ('published', 'failed_manual') THEN ?8 ELSE finished_at END,
                 updated_at = ?9
             WHERE job_id = ?10"
        };

        let mut binds: Vec<JsValue> = vec![
            target_status.into(),
            content_stage.into(),
            media_id.into(),
            (inline_images_uploaded as f64).into(),
            ec_js,
            em_js,
            target_status.into(),
            now.clone().into(),
            now.clone().into(),
            job_id.into(),
        ];
        if use_lease_guard {
            binds.push(lease_token.into());
        }

        if let Ok(bound) = db.prepare(sql).bind(&binds) {
            let _ = bound.run().await;
        }

        let event_type = if !resolve_action.is_empty() {
            format!("manual_{resolve_action}")
        } else {
            format!("publish_{target_status}")
        };
        let detail = if !media_id.is_empty() {
            format!("media_id={media_id}")
        } else if !clean_err_msg.is_empty() {
            clean_err_msg
        } else if !note.is_empty() {
            note.to_string()
        } else {
            target_status.to_string()
        };
        d1::record_task_event(&db, job_id, "draft_job", None, &event_type, &detail).await;
    }

    if let Ok(kv_store) = kv::get_content_hub_kv(env) {
        if target_status == "published" {
            let n = if note.is_empty() { "published" } else { note };
            let _ = kv::sync_kv_job_status(&kv_store, job_id, "published", "published", media_id, n).await;
        } else if target_status == "ready_to_publish" {
            let _ = kv::sync_kv_job_status(&kv_store, job_id, "pending", "ready_to_publish", "", "manual_retry_allowed").await;
        } else if target_status == "void" {
            let _ = kv::sync_kv_job_status(&kv_store, job_id, "void", "void", "", "manual_void").await;
        }
    }

    Ok(json!({
        "ok": true,
        "job_id": job_id,
        "lifecycle_status": target_status,
        "media_id": if media_id.is_empty() { Value::Null } else { Value::String(media_id.to_string()) },
        "updated_at": now,
    }))
}

/// `POST /api/jobs/mark-published` — mirrors JS `markJobPublished` (`src/integrations.js:768-774`).
pub async fn api_jobs_mark_published(env: &Env, body: Value) -> Result<Value, AppError> {
    let kv_store = kv::get_content_hub_kv(env)?;
    let empty = serde_json::Map::new();
    let obj = body.as_object().unwrap_or(&empty);
    let job_id = opt_str(obj, "job_id").map(str::trim).unwrap_or("");
    let media_id = opt_str(obj, "media_id").map(str::trim).unwrap_or("");
    let note = opt_str(obj, "note").unwrap_or("");

    if job_id.is_empty() {
        return Ok(json!({ "ok": false, "error": "未找到任务: " }));
    }

    if kv::get_job(&kv_store, job_id).await.is_err() {
        return Ok(json!({ "ok": false, "error": format!("未找到任务: {job_id}") }));
    }

    let _ = api_jobs_report_publish(
        env,
        json!({
            "job_id": job_id,
            "status": "published",
            "media_id": media_id,
            "note": note,
        }),
    )
    .await?;

    Ok(json!({
        "ok": true,
        "job_id": job_id,
        "status": "published",
        "media_id": media_id,
    }))
}

/// Reclaim expired ops task leases — mirrors JS `reclaimExpiredOpsLeases` (`src/ops.js:190-239`).
pub async fn reclaim_expired_ops_leases(db: &D1Database) -> (usize, usize) {
    let now_ms = js_sys::Date::now();
    let now_iso = iso_from_epoch_ms(now_ms);
    let legacy_cutoff_iso = iso_from_epoch_ms(now_ms - LEGACY_RUNNING_TIMEOUT_MS);

    let mut requeued = 0usize;
    let mut failed = 0usize;

    let stmt1 = db.prepare(
        "UPDATE ops_tasks
         SET status = 'pending',
             lease_token = NULL,
             lease_expires_at = NULL,
             failure_reason = 'LEASE_EXPIRED_REQUEUED'
         WHERE status = 'running'
           AND COALESCE(attempt_count, 0) < COALESCE(max_attempts, 3)
           AND (
             (lease_expires_at IS NOT NULL AND lease_expires_at < ?1)
             OR (lease_expires_at IS NULL AND started_at IS NOT NULL AND started_at < ?2)
           )",
    );
    if let Ok(bound) = stmt1.bind(&[now_iso.clone().into(), legacy_cutoff_iso.clone().into()]) {
        if let Ok(res) = bound.run().await {
            requeued = d1_changes(&res);
        }
    }

    let stmt2 = db.prepare(
        "UPDATE ops_tasks
         SET status = 'failed',
             lease_token = NULL,
             lease_expires_at = NULL,
             failure_reason = 'MAX_RETRIES_EXCEEDED',
             finished_at = ?1
         WHERE status = 'running'
           AND COALESCE(attempt_count, 0) >= COALESCE(max_attempts, 3)
           AND (
             (lease_expires_at IS NOT NULL AND lease_expires_at < ?2)
             OR (lease_expires_at IS NULL AND started_at IS NOT NULL AND started_at < ?3)
           )",
    );
    if let Ok(bound) = stmt2.bind(&[
        now_iso.clone().into(),
        now_iso.into(),
        legacy_cutoff_iso.into(),
    ]) {
        if let Ok(res) = bound.run().await {
            failed = d1_changes(&res);
        }
    }

    (requeued, failed)
}

/// `POST /api/ops/enqueue` — mirrors JS `opsEnqueueTask` (`src/ops.js:241-286`).
pub async fn api_ops_enqueue(env: &Env, body: Value) -> Result<Value, AppError> {
    let db = d1::get_ops_db(env)?;
    d1::ensure_ops_schema(&db).await?;

    let empty = serde_json::Map::new();
    let obj = body.as_object().unwrap_or(&empty);
    let target_node = str_or_default(obj, "target_node", "surface");
    let action = opt_str(obj, "action").map(str::trim).unwrap_or("");

    if !ALLOWED_OPS_ACTIONS.contains(&action) {
        return Ok(json!({
            "ok": false,
            "error": format!(
                "不允许的动作: {}。仅允许白名单动作: {}",
                action,
                ALLOWED_OPS_ACTIONS.join(", ")
            ),
        }));
    }

    let idempotency_key = opt_str(obj, "idempotency_key")
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(idem) = idempotency_key {
        let stmt = db.prepare(
            "SELECT task_id, target_node, action, status, created_at FROM ops_tasks WHERE idempotency_key = ?1 LIMIT 1",
        );
        if let Ok(bound) = stmt.bind(&[idem.into()]) {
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

    let now = now_iso_utc();
    let task_id = generate_ops_task_id();
    let params_val = obj.get("params").cloned().unwrap_or_else(|| json!({}));
    let params_json = serde_json::to_string(&params_val).unwrap_or_else(|_| "{}".to_string());
    let note = opt_str(obj, "note").unwrap_or("");
    let clean_note = redact_secrets(note);
    let max_attempts = i64_or_default(obj, "max_attempts", 3).clamp(1, 5);
    let planned = opt_str(obj, "engine_planned")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            params_val
                .as_object()
                .and_then(|o| o.get("engine"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });

    let idem_js = match idempotency_key {
        Some(k) => JsValue::from_str(k),
        None => JsValue::NULL,
    };
    let planned_js = match planned.as_deref() {
        Some(p) => JsValue::from_str(p),
        None => JsValue::NULL,
    };

    db.prepare(
        "INSERT INTO ops_tasks (task_id, target_node, action, params_json, note, status, idempotency_key, attempt_count, max_attempts, engine_planned, stage, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, 0, ?7, ?8, 'queued', ?9)",
    )
    .bind(&[
        task_id.clone().into(),
        target_node.into(),
        action.into(),
        params_json.into(),
        clean_note.into(),
        idem_js,
        (max_attempts as f64).into(),
        planned_js,
        now.clone().into(),
    ])
    .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?
    .run()
    .await
    .map_err(|e| AppError::storage("D1_INSERT_ERROR", format!("ops_tasks 写入失败: {e}")))?;

    d1::record_task_event(&db, &task_id, "ops_task", Some(target_node), "enqueued", action).await;

    Ok(json!({
        "ok": true,
        "task_id": task_id,
        "target_node": target_node,
        "action": action,
        "status": "pending",
        "created_at": now,
    }))
}

/// `GET /api/ops/poll` (and `POST /api/ops/poll`) — mirrors JS `opsPollNextTask` (`src/ops.js:288-355`).
pub async fn api_ops_poll(env: &Env, node_id: &str, lease_seconds: i64) -> Result<Value, AppError> {
    let db = d1::get_ops_db(env)?;
    let node = node_id.trim();
    if node.is_empty() {
        return Ok(json!({ "ok": false, "error": "缺少 node 参数" }));
    }

    d1::ensure_ops_schema(&db).await?;
    let _ = reclaim_expired_ops_leases(&db).await;

    let row = db
        .prepare(
            "SELECT task_id, target_node, action, params_json, note, created_at, attempt_count, max_attempts
             FROM ops_tasks
             WHERE target_node = ?1 AND status = 'pending'
             ORDER BY created_at ASC
             LIMIT 1",
        )
        .bind(&[node.into()])
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?
        .first::<PendingOpsTaskRow>(None)
        .await
        .map_err(|e| AppError::storage("D1_QUERY_ERROR", format!("查询 ops_tasks 失败: {e}")))?;

    let Some(row) = row else {
        return Ok(json!({ "ok": true, "has_task": false, "task": null }));
    };

    let now_ms = js_sys::Date::now();
    let now_iso = iso_from_epoch_ms(now_ms);
    let ttl_sec = clamp_ops_lease_seconds(lease_seconds);
    let lease_expires_at = iso_from_epoch_ms(now_ms + (ttl_sec as f64) * 1000.0);
    let lease_token = generate_lease_token("lease");

    let upd = db
        .prepare(
            "UPDATE ops_tasks
             SET status = 'running',
                 started_at = ?1,
                 lease_token = ?2,
                 lease_expires_at = ?3,
                 attempt_count = COALESCE(attempt_count, 0) + 1,
                 stage = 'running'
             WHERE task_id = ?4 AND status = 'pending'",
        )
        .bind(&[
            now_iso.clone().into(),
            lease_token.clone().into(),
            lease_expires_at.clone().into(),
            row.task_id.clone().into(),
        ])
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?
        .run()
        .await
        .map_err(|e| AppError::storage("D1_UPDATE_ERROR", format!("原子领取 ops 任务失败: {e}")))?;

    if d1_changes(&upd) == 0 {
        return Ok(json!({ "ok": true, "has_task": false, "task": null }));
    }

    let next_attempt = row.attempt_count.unwrap_or(0) + 1;
    d1::record_task_event(
        &db,
        &row.task_id,
        "ops_task",
        Some(node),
        "claimed",
        &format!("attempt={next_attempt}, lease_until={lease_expires_at}"),
    )
    .await;

    let params: Value = row
        .params_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));

    Ok(json!({
        "ok": true,
        "has_task": true,
        "task": {
            "task_id": row.task_id,
            "target_node": row.target_node,
            "action": row.action,
            "params": params,
            "note": row.note,
            "created_at": row.created_at,
            "started_at": now_iso,
            "lease_token": lease_token,
            "lease_expires_at": lease_expires_at,
            "attempt_count": next_attempt,
        },
    }))
}

/// `POST /api/ops/report` — mirrors JS `opsReportTask` (`src/ops.js:357-436`).
pub async fn api_ops_report(env: &Env, body: Value) -> Result<Value, AppError> {
    let db = d1::get_ops_db(env)?;
    d1::ensure_ops_schema(&db).await?;

    let empty = serde_json::Map::new();
    let obj = body.as_object().unwrap_or(&empty);
    let task_id = opt_str(obj, "task_id").map(str::trim).unwrap_or("");
    if task_id.is_empty() {
        return Ok(json!({ "ok": false, "error": "缺少 task_id" }));
    }

    let status = str_or_default(obj, "status", "done");
    let exit_code = i64_or_default(obj, "exit_code", 0);
    let stdout = opt_str(obj, "stdout").unwrap_or("");
    let stderr = opt_str(obj, "stderr").unwrap_or("");
    let lease_token = opt_str(obj, "lease_token")
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let failure_reason = opt_str(obj, "failure_reason")
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let engine_planned = opt_str(obj, "engine_planned")
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let engine_actual = opt_str(obj, "engine_actual")
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let fallback_used = obj.get("fallback_used").and_then(|v| {
        if v.is_null() {
            None
        } else if let Some(b) = v.as_bool() {
            Some(b)
        } else {
            v.as_i64().map(|n| n != 0)
        }
    });
    let stage = opt_str(obj, "stage")
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let final_status = map_ops_report_status(status, exit_code);
    let now = now_iso_utc();
    let clean_stdout: String = redact_secrets(stdout).chars().take(32000).collect();
    let clean_stderr: String = redact_secrets(stderr).chars().take(32000).collect();
    let clean_reason: Option<String> = if let Some(r) = failure_reason {
        Some(redact_secrets(r).chars().take(500).collect())
    } else if final_status == "failed" {
        let base = if clean_stderr.is_empty() {
            format!("exit_code={exit_code}")
        } else {
            clean_stderr.clone()
        };
        Some(base.chars().take(300).collect())
    } else {
        None
    };

    let sql = if lease_token.is_some() {
        "UPDATE ops_tasks
         SET status = ?1, exit_code = ?2, stdout = ?3, stderr = ?4, finished_at = ?5,
             lease_expires_at = NULL,
             failure_reason = ?6,
             engine_planned = COALESCE(?7, engine_planned),
             engine_actual = COALESCE(?8, engine_actual),
             fallback_used = COALESCE(?9, fallback_used),
             stage = COALESCE(?10, ?11)
         WHERE task_id = ?12 AND (lease_token IS NULL OR lease_token = ?13)"
    } else {
        "UPDATE ops_tasks
         SET status = ?1, exit_code = ?2, stdout = ?3, stderr = ?4, finished_at = ?5,
             lease_expires_at = NULL,
             failure_reason = ?6,
             engine_planned = COALESCE(?7, engine_planned),
             engine_actual = COALESCE(?8, engine_actual),
             fallback_used = COALESCE(?9, fallback_used),
             stage = COALESCE(?10, ?11)
         WHERE task_id = ?12"
    };

    let reason_js = match clean_reason.as_deref() {
        Some(s) => JsValue::from_str(s),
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
    let stage_js = match stage {
        Some(s) => JsValue::from_str(s),
        None => JsValue::NULL,
    };

    let mut binds: Vec<JsValue> = vec![
        final_status.into(),
        (exit_code as f64).into(),
        clean_stdout.into(),
        clean_stderr.into(),
        now.clone().into(),
        reason_js,
        ep_js,
        ea_js,
        fb_js,
        stage_js,
        final_status.into(),
        task_id.into(),
    ];
    if let Some(lt) = lease_token {
        binds.push(lt.into());
    }

    let upd = db
        .prepare(sql)
        .bind(&binds)
        .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?
        .run()
        .await
        .map_err(|e| AppError::storage("D1_UPDATE_ERROR", format!("回写 ops_tasks 失败: {e}")))?;

    if lease_token.is_some() && d1_changes(&upd) == 0 {
        return Ok(json!({
            "ok": false,
            "error": "lease_token 不匹配或租约已失效，拒绝覆盖",
        }));
    }

    d1::record_task_event(
        &db,
        task_id,
        "ops_task",
        None,
        &format!("reported_{final_status}"),
        clean_reason.as_deref().unwrap_or("ok"),
    )
    .await;

    Ok(json!({
        "ok": true,
        "task_id": task_id,
        "status": final_status,
        "exit_code": exit_code,
        "finished_at": now,
    }))
}

/// `POST /api/ops/heartbeat` — mirrors JS `opsHeartbeat` (`src/ops.js:144-164`).
pub async fn api_ops_heartbeat(
    env: &Env,
    body: Value,
    fallback_ip: &str,
) -> Result<Value, AppError> {
    let db = d1::get_ops_db(env)?;
    d1::ensure_ops_schema(&db).await?;

    let empty = serde_json::Map::new();
    let obj = body.as_object().unwrap_or(&empty);
    let node_id = opt_str(obj, "node_id").map(str::trim).unwrap_or("");
    if node_id.is_empty() {
        return Ok(json!({ "ok": false, "error": "缺少 node_id" }));
    }

    let hostname = opt_str(obj, "hostname").unwrap_or("");
    let outbound_ip = opt_str(obj, "outbound_ip")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_ip);
    let os_info = opt_str(obj, "os_info").unwrap_or("");
    let uptime = opt_str(obj, "uptime").unwrap_or("");
    let meta_val = obj.get("meta").cloned().unwrap_or_else(|| json!({}));
    let meta_json = serde_json::to_string(&meta_val).unwrap_or_else(|_| "{}".to_string());
    let now = now_iso_utc();

    db.prepare(
        "INSERT INTO ops_nodes (node_id, hostname, outbound_ip, os_info, uptime, meta_json, last_seen)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(node_id) DO UPDATE SET
           hostname=excluded.hostname,
           outbound_ip=excluded.outbound_ip,
           os_info=excluded.os_info,
           uptime=excluded.uptime,
           meta_json=excluded.meta_json,
           last_seen=excluded.last_seen",
    )
    .bind(&[
        node_id.into(),
        hostname.into(),
        outbound_ip.into(),
        os_info.into(),
        uptime.into(),
        meta_json.into(),
        now.clone().into(),
    ])
    .map_err(|e| AppError::storage("D1_BIND_ERROR", format!("D1 bind failed: {e}")))?
    .run()
    .await
    .map_err(|e| AppError::storage("D1_UPSERT_ERROR", format!("写入 ops_nodes 心跳失败: {e}")))?;

    Ok(json!({
        "ok": true,
        "node_id": node_id,
        "last_seen": now,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_publish_status_mapping_matches_js() {
        assert_eq!(map_report_publish_status("published", ""), ("published", "done"));
        assert_eq!(map_report_publish_status("uncertain", ""), ("uncertain_needs_verify", "uncertain"));
        assert_eq!(map_report_publish_status("uncertain_needs_verify", ""), ("uncertain_needs_verify", "uncertain"));
        assert_eq!(map_report_publish_status("failed", ""), ("failed_manual", "failed"));
        assert_eq!(map_report_publish_status("failed_manual", ""), ("failed_manual", "failed"));
        assert_eq!(map_report_publish_status("failed", "confirm_published"), ("published", "done"));
        assert_eq!(map_report_publish_status("failed", "allow_retry"), ("ready_to_publish", "ready_to_publish"));
        assert_eq!(map_report_publish_status("published", "void"), ("void", "void"));
    }

    #[test]
    fn ops_report_status_mapping_matches_js() {
        assert_eq!(map_ops_report_status("done", 0), "done");
        assert_eq!(map_ops_report_status("done", 1), "failed");
        assert_eq!(map_ops_report_status("failed", 0), "failed");
        assert_eq!(map_ops_report_status("uncertain", 0), "uncertain_needs_verify");
        assert_eq!(map_ops_report_status("uncertain_needs_verify", 1), "uncertain_needs_verify");
    }

    #[test]
    fn lease_clamping_matches_js() {
        assert_eq!(clamp_job_lease_seconds(0), 300);
        assert_eq!(clamp_job_lease_seconds(10), 60);
        assert_eq!(clamp_job_lease_seconds(9999), 1200);
        assert_eq!(clamp_ops_lease_seconds(0), 600);
        assert_eq!(clamp_ops_lease_seconds(10), 60);
        assert_eq!(clamp_ops_lease_seconds(9999), 3600);
    }

    #[test]
    fn go_guide_contains_origin_and_no_legacy_svg() {
        let md = render_go_guide("https://mp.memory-mesh.example.com/", None, false);
        assert!(md.contains("POST https://mp.memory-mesh.example.com/mcp"));
        assert!(md.contains("rendered_cards"));
        assert!(!md.contains("render_cards_svg"));
        // 未配 SITE_NAME 时标题/首句/选题池保持原写死文本（mp 站输出不变）
        assert!(md.contains("# My Publication · 极简 Agent 开工协议（mp.memory-mesh.example.com）"));
        assert!(md.contains("你已读取「My Publication」内容中枢自学入口"));
        assert!(md.contains("社群/社会学选题池"));
        // mp 站 prod 配置的 SITE_NAME（品牌首段仍为My Publication、未开老年档）也必须输出不变
        let md2 = render_go_guide(
            "https://mp.memory-mesh.example.com/",
            Some("My Publication · 内容与远程运维中枢"),
            false,
        );
        assert_eq!(md, md2);
    }

    /// 原版写死文案（base 取请求 origin，其余逐字固定），用于未配变量时的全文比对。
    fn original_go_guide(base: &str) -> String {
        format!(
            r#"# My Publication · 极简 Agent 开工协议（mp.memory-mesh.example.com）

你已读取「My Publication」内容中枢自学入口。只需凭用户提供的【授权码】（放入请求头 `Authorization: Bearer <授权码>`），按以下 3 步直接执行：

## 第 1 步：确认接入与最新规范
向 `POST {base}/mcp` 发送标准 MCP JSON-RPC 2.0 请求（`initialize` / `tools/list` / `resources/list`）：
- 默认规则：仅推用户点名的渠道；除非用户明确说“全量”“同步IMA”或“发早报”，否则 `push_ima` 与 `push_morning_brief` 必须为 `false`。
- 微信推稿红线：一律只入草稿箱，严禁群发。

## 第 2 步：严格按最新规范生产
- 长文：先结合 `search_hot_topics` 碰撞近 7 天热点与社群/社会学选题池；在 2–3 个核心章节后规划 `inline_images` 并逐一调用 `generate_image_ai` 生成无人物横图；调用 `format_wechat_html`（传 `inline_images`）排版预检 + `generate_image_ai` 生成无人物封面图。
- 小绿书：调用方直接渲染 5 张以上 1242×1660 竖版成品图卡，通过 `rendered_cards` 提交成品图卡 URL 并必填 `caption`（入队强制转存 R2，严禁降级）。
- 小红书：生成 5-6 张图卡与标题正文，直接保存到你自己工作区的置顶文件夹（如 `00_小红书待发/<日期_标题>/`）。

## 第 3 步：入队（由定时推稿队列自动推入微信草稿箱）
- 调用 `save_draft_job` 将完整内容包存入队列（携带 `idempotency_key`、`inline_images` / `rendered_cards` 及真实模型引擎元数据）。
- 完成创作与 `save_draft_job` 入队后，向用户汇报 `job_id` 与标题即可。
"#
        )
    }

    #[test]
    fn go_guide_unconfigured_matches_original_bytes_for_mp_origin() {
        let md = render_go_guide("https://mp.memory-mesh.example.com/", None, false);
        assert_eq!(md, original_go_guide("https://mp.memory-mesh.example.com"));
    }

    #[test]
    fn go_guide_unconfigured_matches_original_bytes_for_workers_dev_origin() {
        // 未配 SITE_NAME 时，即使请求来自 workers.dev 测试域名，
        // 标题域名也严格回退 mp.memory-mesh.example.com，全文与原版逐字节一致
        // （正文 {base} 仍按原版行为取请求 origin）。
        let origin = "https://jiangwei-content-mcp-hub.workers.dev";
        let md = render_go_guide(origin, None, false);
        assert_eq!(md, original_go_guide(origin));
    }

    #[test]
    fn go_guide_uses_site_name_when_configured() {
        // 父亲号场景：配 SITE_NAME 且 ELDERLY_PROFILE=1 → /go 返回本站完整开工工作流。
        let md = render_go_guide(
            "https://old.memory-mesh.example.com",
            Some("一生平凡世代安康 · 内容中枢"),
            true,
        );
        assert!(md.contains("# 一生平凡世代安康 · 开工工作流（old.memory-mesh.example.com）"));
        assert!(md.contains("你连接的是微信公众号「一生平凡世代安康」的内容中枢"));
        assert!(md.contains("https://old.memory-mesh.example.com/files/spec"));
        assert!(md.contains("https://old.memory-mesh.example.com/files/topics"));
        assert!(md.contains("save_draft_job"));
        assert!(!md.contains("My Publication"));
    }

    #[test]
    fn go_guide_third_party_site_uses_own_brand_and_default_pool() {
        // 第三方常规新站点：配 SITE_NAME 但未开老年档 → 极简协议 + 本站品牌 + 社群选题池，
        // 不会被误判为老年做饭种菜口径。
        let md = render_go_guide(
            "https://lab.memory-mesh.example.com",
            Some("三余实验室 · 内容中枢"),
            false,
        );
        assert!(md.contains("# 三余实验室 · 极简 Agent 开工协议（lab.memory-mesh.example.com）"));
        assert!(md.contains("你已读取「三余实验室」内容中枢自学入口"));
        assert!(md.contains("社群/社会学选题池"));
        assert!(!md.contains("做饭/种菜/老年生活选题池"));
        assert!(!md.contains("开工工作流"));
        assert!(!md.contains("My Publication"));
    }

    #[test]
    fn redact_secrets_handles_multiple_tokens() {
        let s = "hdr1=Bearer abc123 hdr2=Bearer def456 key=cfat_xyz999";
        let r = redact_secrets(s);
        assert!(!r.contains("abc123"));
        assert!(!r.contains("def456"));
        assert!(!r.contains("xyz999"));
        assert_eq!(r.matches("[REDACTED]").count(), 3);
    }
}
