use serde::Deserialize;
use serde_json::{json, Map, Value};
use url::Url;
use worker::Env;

use crate::error::{now_epoch_ms, now_iso_utc, AppError};
use crate::storage::{d1, kv, r2};

#[derive(Debug, Deserialize)]
struct SaveDraftArgs {
    channel: String,
    title: String,
    payload: Value,
    #[serde(default)]
    idempotency_key: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ListDraftArgs {
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct GetDraftArgs {
    job_id: String,
    #[serde(default)]
    view: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ResolveDraftArgs {
    job_id: String,
    action: String,
    #[serde(default)]
    media_id: Option<String>,
    #[serde(default)]
    note: Option<String>,
}

fn validate_http_url(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("缺少图片链接".to_string());
    }
    if trimmed
        .get(..5)
        .map_or(false, |p| p.eq_ignore_ascii_case("data:"))
    {
        r2::decode_data_image_uri(trimmed).map_err(|e| e.message().to_string())?;
        return Ok(());
    }
    if trimmed.to_ascii_lowercase().contains("redacted") {
        return Err("图片链接含 redacted 占位符，不是真实链接".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "图片链接格式不对".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("图片链接不是 http(s)".to_string());
    }
    Ok(())
}

fn extract_xiaolvshu_card_urls(payload: &Map<String, Value>) -> Result<Vec<String>, String> {
    if let Some(rc_val) = payload.get("rendered_cards") {
        let arr = rc_val
            .as_array()
            .ok_or_else(|| "rendered_cards 必须是数组".to_string())?;
        if arr.is_empty() {
            return Err("小绿书 rendered_cards 不能为空，严禁静默降级".to_string());
        }
        let mut urls = Vec::with_capacity(arr.len());
        for (i, item) in arr.iter().enumerate() {
            let u = if let Some(s) = item.as_str() {
                s
            } else if let Some(obj) = item.as_object() {
                obj.get("image_url")
                    .or_else(|| obj.get("url"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
            } else {
                ""
            };
            if let Err(e) = validate_http_url(u) {
                return Err(format!("rendered_cards[{i}]：{e}"));
            }
            urls.push(u.trim().to_string());
        }
        return Ok(urls);
    }

    if let Some(cards_val) = payload.get("cards") {
        let arr = cards_val
            .as_array()
            .ok_or_else(|| "cards 必须是数组".to_string())?;
        if arr.is_empty() {
            return Err("小绿书缺少 rendered_cards 与 cards".to_string());
        }
        let mut urls = Vec::with_capacity(arr.len());
        for (i, item) in arr.iter().enumerate() {
            let u = item
                .as_object()
                .and_then(|o| o.get("image_url").or_else(|| o.get("url")))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if let Err(e) = validate_http_url(u) {
                return Err(format!("cards[{i}] 缺少有效成品图卡 URL（{e}），严禁静默降级"));
            }
            urls.push(u.trim().to_string());
        }
        return Ok(urls);
    }

    Err("小绿书只收成品图卡：缺少 rendered_cards（或 cards[].image_url），严禁静默降级".to_string())
}

fn validate_draft_payload(channel: &str, title: &str, payload: &Value) -> Vec<String> {
    let mut problems = Vec::new();
    if title.trim().is_empty() {
        problems.push("缺少标题".to_string());
    }
    let Some(obj) = payload.as_object() else {
        problems.push("缺少 payload 对象".to_string());
        return problems;
    };

    match channel {
        "longform" => {
            let html = obj
                .get("html")
                .or_else(|| obj.get("content_html"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if html.chars().count() < 50 {
                problems.push("长文缺少正文 html（或太短）".to_string());
            }
            let has_cover = obj
                .get("cover_image_url")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
                || obj
                    .get("cover_svg")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false)
                || obj
                    .get("thumb_media_id")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
            if !has_cover {
                problems.push("长文缺少封面（cover_image_url / cover_svg / thumb_media_id 至少给一个）".to_string());
            }
            if let Some(cover_url) = obj.get("cover_image_url").and_then(|v| v.as_str()) {
                if !cover_url.trim().is_empty() {
                    if let Err(e) = validate_http_url(cover_url) {
                        problems.push(format!("封面：{e}"));
                    }
                }
            }
            if let Some(inlines) = obj.get("inline_images").and_then(|v| v.as_array()) {
                for (i, img) in inlines.iter().enumerate() {
                    let u = img
                        .as_object()
                        .and_then(|o| o.get("image_url").or_else(|| o.get("url")))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if let Err(e) = validate_http_url(u) {
                        problems.push(format!("正文图{i}：{e}"));
                    }
                }
            }
            let has_ep = obj
                .get("engine_planned")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            let has_ea = obj
                .get("engine_actual")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            if !has_ep {
                problems.push("缺少 engine_planned（计划写作引擎）".to_string());
            }
            if !has_ea {
                problems.push("缺少 engine_actual（实际写作引擎）".to_string());
            }
        }
        "xiaolvshu" => {
            let has_caption = obj
                .get("caption")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            if !has_caption {
                problems.push("小绿书缺少必填字段 caption".to_string());
            }
            if let Err(e) = extract_xiaolvshu_card_urls(obj) {
                problems.push(e);
            }
            if let Some(cover_url) = obj.get("cover_image_url").and_then(|v| v.as_str()) {
                if !cover_url.trim().is_empty() {
                    if let Err(e) = validate_http_url(cover_url) {
                        problems.push(format!("封面：{e}"));
                    }
                }
            }
        }
        "xiaohongshu" | "all" => {}
        other => {
            problems.push(format!("不支持的 channel: {other}"));
        }
    }

    problems
}

fn generate_job_id() -> String {
    let ms = now_epoch_ms();
    let rand_num = (js_sys::Math::random() * 2_176_782_336.0) as u64; // 36^6
    let chars = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut suffix = String::with_capacity(6);
    let mut v = rand_num;
    for _ in 0..6 {
        suffix.push(chars[(v % 36) as usize] as char);
        v /= 36;
    }
    format!("job_{ms}_{suffix}")
}

pub async fn save_draft_job(
    env: &Env,
    args: Value,
    public_base_url: &str,
) -> Result<Value, AppError> {
    let parsed: SaveDraftArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let problems = validate_draft_payload(&parsed.channel, &parsed.title, &parsed.payload);
    if !problems.is_empty() {
        return Err(AppError::bad_request(
            "VALIDATION_FAILED",
            format!("入队校验未通过：{}", problems.join("；")),
        ));
    }

    let kv_store = kv::get_content_hub_kv(env)?;
    let db = d1::get_ops_db(env)?;

    let idem_key = parsed
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            parsed
                .payload
                .get("idempotency_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });

    if let Some(ref key) = idem_key {
        if let Some(existing) = d1::find_idempotent_job(&db, key).await? {
            let status = if existing.lifecycle_status == "published" {
                "published"
            } else {
                "pending"
            };
            return Ok(json!({
                "ok": true,
                "deduplicated": true,
                "job_id": existing.job_id,
                "status": status,
                "lifecycle_status": existing.lifecycle_status,
                "media_id": existing.media_id,
                "created_at": existing.created_at,
            }));
        }
    }

    let now = now_iso_utc();
    let job_id = generate_job_id();
    let mut clean_payload = parsed
        .payload
        .as_object()
        .cloned()
        .unwrap_or_default();

    // Fail-closed R2 mirroring for all image cards & cover/inline images
    let mut mirrored_cards: Vec<String> = Vec::new();
    let mut inline_count: usize = 0;

    let needs_r2 = parsed.channel == "xiaolvshu"
        || clean_payload
            .get("cover_image_url")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
        || clean_payload
            .get("inline_images")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);

    if needs_r2 {
        let bucket = r2::get_media_r2(env)?;

        if parsed.channel == "xiaolvshu" {
            let card_urls = extract_xiaolvshu_card_urls(&clean_payload)
                .map_err(|e| AppError::bad_request("INVALID_CARDS", e))?;
            for (i, src_url) in card_urls.iter().enumerate() {
                let kind = format!("card-{i}");
                let durable =
                    r2::mirror_image_to_r2(&bucket, &job_id, &kind, src_url, public_base_url)
                        .await?;
                mirrored_cards.push(durable);
            }
            clean_payload.insert(
                "rendered_cards".to_string(),
                Value::Array(mirrored_cards.iter().cloned().map(Value::String).collect()),
            );
            if let Some(Value::Array(cards_arr)) = clean_payload.get_mut("cards") {
                for (i, card) in cards_arr.iter_mut().enumerate() {
                    if let Some(card_obj) = card.as_object_mut() {
                        if let Some(durable) = mirrored_cards.get(i) {
                            card_obj.insert("image_url".to_string(), Value::String(durable.clone()));
                        }
                    }
                }
            }
        }

        if let Some(cover_url) = clean_payload
            .get("cover_image_url")
            .and_then(|v| v.as_str())
            .map(str::to_string)
        {
            if !cover_url.trim().is_empty() {
                let durable = r2::mirror_image_to_r2(
                    &bucket,
                    &job_id,
                    "cover",
                    cover_url.trim(),
                    public_base_url,
                )
                .await?;
                clean_payload.insert("cover_image_url".to_string(), Value::String(durable));
            }
        }

        if let Some(Value::Array(inlines)) = clean_payload.get_mut("inline_images") {
            inline_count = inlines.len();
            for (i, img) in inlines.iter_mut().enumerate() {
                if let Some(img_obj) = img.as_object_mut() {
                    let src_opt = img_obj
                        .get("image_url")
                        .or_else(|| img_obj.get("url"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    if let Some(src_url) = src_opt {
                        let kind = format!("inline-{i}");
                        let durable = r2::mirror_image_to_r2(
                            &bucket,
                            &job_id,
                            &kind,
                            src_url.trim(),
                            public_base_url,
                        )
                        .await?;
                        img_obj.insert("image_url".to_string(), Value::String(durable));
                    }
                }
            }
        }
    }

    let record = kv::DraftJobRecord {
        job_id: job_id.clone(),
        idempotency_key: idem_key.clone(),
        channel: parsed.channel.clone(),
        title: parsed.title.clone(),
        status: "pending".to_string(),
        lifecycle_status: "ready_to_publish".to_string(),
        created_at: now.clone(),
        updated_at: now.clone(),
        media_id: None,
        publish_note: None,
        payload: Value::Object(clean_payload.clone()),
    };

    kv::put_job(&kv_store, &record).await?;
    kv::prepend_jobs_index(
        &kv_store,
        kv::JobIndexEntry {
            job_id: job_id.clone(),
            channel: parsed.channel.clone(),
            title: parsed.title.clone(),
            status: "pending".to_string(),
            lifecycle_status: Some("ready_to_publish".to_string()),
            media_id: None,
            created_at: now.clone(),
        },
    )
    .await?;

    let eng_planned = clean_payload.get("engine_planned").and_then(|v| v.as_str());
    let eng_actual = clean_payload.get("engine_actual").and_then(|v| v.as_str());
    let fallback_used = clean_payload.get("fallback_used").and_then(|v| v.as_bool());

    if let Err(d1_err) = d1::insert_draft_job_index(
        &db,
        &job_id,
        idem_key.as_deref(),
        &parsed.channel,
        &parsed.title,
        inline_count,
        eng_planned,
        eng_actual,
        fallback_used,
        &now,
    )
    .await
    {
        let _ = kv::delete_job(&kv_store, &job_id).await;
        let _ = kv::remove_from_jobs_index(&kv_store, &job_id).await;
        return Err(AppError::storage(
            "D1_INDEX_FAILED_ROLLED_BACK",
            format!(
                "索引写入失败，稿件未入队（已回滚），请重试：{}",
                d1_err.message()
            ),
        ));
    }

    d1::record_task_event(
        &db,
        &job_id,
        "draft_job",
        None,
        "saved_ready_to_publish",
        &format!(
            "channel={}, inline_images={}, mirrored_cards={}",
            parsed.channel,
            inline_count,
            mirrored_cards.len()
        ),
    )
    .await;

    Ok(json!({
        "ok": true,
        "job_id": job_id,
        "status": "pending",
        "lifecycle_status": "ready_to_publish",
        "inline_images_count": inline_count,
        "rendered_cards": mirrored_cards,
        "created_at": now,
    }))
}

pub async fn list_draft_jobs(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: ListDraftArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let kv_store = kv::get_content_hub_kv(env)?;
    let mut items = kv::get_jobs_index(&kv_store).await?;

    if !items.is_empty() {
        if let Ok(db) = d1::get_ops_db(env) {
            let ids: Vec<String> = items
                .iter()
                .take(100)
                .map(|x| x.job_id.clone())
                .collect();
            if let Ok(by_id) = d1::list_draft_job_statuses(&db, &ids).await {
                for item in &mut items {
                    if let Some(row) = by_id.get(&item.job_id) {
                        item.lifecycle_status = Some(row.lifecycle_status.clone());
                        item.status = match row.lifecycle_status.as_str() {
                            "published" => "published".to_string(),
                            "uncertain_needs_verify" => "needs_verify".to_string(),
                            "failed_manual" => "failed".to_string(),
                            "void" => "void".to_string(),
                            "ready_to_publish" | "publishing" => "pending".to_string(),
                            _ => item.status.clone(),
                        };
                        if let Some(ref mid) = row.media_id {
                            if !mid.is_empty() {
                                item.media_id = Some(mid.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    let channel_filter = parsed.channel.as_deref().unwrap_or("").trim();
    if !channel_filter.is_empty() {
        items.retain(|x| x.channel == channel_filter);
    }
    let status_filter = parsed.status.as_deref().unwrap_or("").trim();
    if !status_filter.is_empty() {
        items.retain(|x| x.status == status_filter);
    }

    let total = items.len();
    let limit = parsed.limit.unwrap_or(20).clamp(1, 100);
    items.truncate(limit);

    Ok(json!({
        "ok": true,
        "total": total,
        "jobs": items,
    }))
}

fn strip_html_to_text(html: &str) -> String {
    let mut no_comments = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(start) = rest.find("<!--") {
        no_comments.push_str(&rest[..start]);
        if let Some(end) = rest[start + 4..].find("-->") {
            rest = &rest[start + 4 + end + 3..];
        } else {
            rest = "";
            break;
        }
    }
    no_comments.push_str(rest);

    let mut plain = String::with_capacity(no_comments.len());
    let mut in_tag = false;
    let mut tag_buf = String::new();
    for ch in no_comments.chars() {
        if ch == '<' {
            in_tag = true;
            tag_buf.clear();
        } else if ch == '>' && in_tag {
            in_tag = false;
            let lower = tag_buf.trim().to_ascii_lowercase();
            let tag_name = lower.split_whitespace().next().unwrap_or("");
            if matches!(
                tag_name,
                "p" | "section" | "figure" | "figcaption" | "br" | "li" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
            ) {
                plain.push('\n');
            }
        } else if in_tag {
            tag_buf.push(ch);
        } else {
            plain.push(ch);
        }
    }

    let decoded = plain
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");

    decoded
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

pub async fn get_draft_job(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: GetDraftArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let kv_store = kv::get_content_hub_kv(env)?;
    let job = kv::get_job(&kv_store, parsed.job_id.trim()).await?;

    if parsed.view.as_deref() == Some("text") {
        let p = job.payload.as_object();
        let text = if job.channel == "xiaolvshu" {
            let mut parts: Vec<String> = Vec::new();
            if let Some(cap) = p.and_then(|o| o.get("caption")).and_then(|v| v.as_str()) {
                parts.push(cap.to_string());
            }
            if let Some(cards) = p.and_then(|o| o.get("cards")).and_then(|v| v.as_array()) {
                for c in cards {
                    if let Some(co) = c.as_object() {
                        let line: Vec<&str> = ["tag", "title", "hook", "body", "note"]
                            .iter()
                            .filter_map(|k| co.get(*k).and_then(|v| v.as_str()))
                            .filter(|s| !s.is_empty())
                            .collect();
                        if !line.is_empty() {
                            parts.push(line.join("\n"));
                        }
                    }
                }
            }
            parts.join("\n\n")
        } else {
            let html = p
                .and_then(|o| o.get("html").or_else(|| o.get("content_html")))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            strip_html_to_text(html)
        };

        return Ok(json!({
            "ok": true,
            "job_id": job.job_id,
            "channel": job.channel,
            "title": job.title,
            "status": job.status,
            "lifecycle_status": job.lifecycle_status,
            "media_id": job.media_id,
            "created_at": job.created_at,
            "engine_planned": p.and_then(|o| o.get("engine_planned")).cloned().unwrap_or(Value::Null),
            "engine_actual": p.and_then(|o| o.get("engine_actual")).cloned().unwrap_or(Value::Null),
            "source_agent": p.and_then(|o| o.get("source_agent")).cloned().unwrap_or(Value::Null),
            "source_channel": p.and_then(|o| o.get("source_channel")).cloned().unwrap_or(Value::Null),
            "rendered_cards": p.and_then(|o| o.get("rendered_cards")).cloned().unwrap_or(Value::Null),
            "text": text,
        }));
    }

    Ok(json!({
        "ok": true,
        "job": job,
    }))
}

pub async fn resolve_draft_job(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: ResolveDraftArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let job_id = parsed.job_id.trim();
    if job_id.is_empty() {
        return Err(AppError::bad_request("MISSING_JOB_ID", "缺少 job_id"));
    }

    let (target_status, content_stage, kv_status) = match parsed.action.trim() {
        "confirm_published" => ("published", "done", "published"),
        "allow_retry" => ("ready_to_publish", "ready_to_publish", "pending"),
        "void" => ("void", "void", "void"),
        other => {
            return Err(AppError::bad_request(
                "INVALID_ACTION",
                format!("未知 action: {other}（可用：confirm_published / allow_retry / void）"),
            ));
        }
    };

    let kv_store = kv::get_content_hub_kv(env)?;
    let found = kv::get_job(&kv_store, job_id).await?;
    let now = now_iso_utc();
    let media_id = parsed.media_id.as_deref().unwrap_or("").trim();
    let default_note = format!("manual_{}", parsed.action.trim());
    let note = parsed.note.as_deref().unwrap_or(&default_note);

    let db = d1::get_ops_db(env)?;
    d1::update_draft_job_status(
        &db,
        job_id,
        target_status,
        content_stage,
        media_id,
        None,
        None,
        &now,
    )
    .await?;

    let detail = if !media_id.is_empty() {
        format!("media_id={media_id}")
    } else {
        note.to_string()
    };
    d1::record_task_event(
        &db,
        job_id,
        "draft_job",
        None,
        &format!("manual_{}", parsed.action.trim()),
        &detail,
    )
    .await;

    kv::sync_kv_job_status(&kv_store, job_id, kv_status, target_status, media_id, note).await?;

    Ok(json!({
        "ok": true,
        "job_id": job_id,
        "action": parsed.action.trim(),
        "title": found.title,
        "lifecycle_status": target_status,
        "media_id": if media_id.is_empty() { Value::Null } else { Value::String(media_id.to_string()) },
        "updated_at": now,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn xiaolvshu_requires_caption_and_rendered_cards() {
        let p1 = json!({ "rendered_cards": ["https://example.com/a.png"] });
        let probs1 = validate_draft_payload("xiaolvshu", "标题", &p1);
        assert!(probs1.iter().any(|p| p.contains("caption")));

        let p2 = json!({ "caption": "配文" });
        let probs2 = validate_draft_payload("xiaolvshu", "标题", &p2);
        assert!(probs2.iter().any(|p| p.contains("rendered_cards")));

        let p3 = json!({ "caption": "配文", "rendered_cards": ["https://example.com/[redacted]/a.png"] });
        let probs3 = validate_draft_payload("xiaolvshu", "标题", &p3);
        assert!(probs3.iter().any(|p| p.contains("redacted")));

        let p4 = json!({ "caption": "配文", "rendered_cards": ["https://example.com/card1.png"] });
        let probs4 = validate_draft_payload("xiaolvshu", "标题", &p4);
        assert!(probs4.is_empty(), "unexpected problems: {probs4:?}");
    }

    #[test]
    fn longform_requires_html_cover_and_engines() {
        let p_bad = json!({ "html": "<p>too short</p>" });
        let probs = validate_draft_payload("longform", "长文测试", &p_bad);
        assert!(probs.len() >= 3);

        let long_html = format!("<p>{}</p>", "测试正文内容。".repeat(20));
        let p_ok = json!({
            "html": long_html,
            "cover_image_url": "https://example.com/cover.png",
            "engine_planned": "claude",
            "engine_actual": "claude"
        });
        let probs_ok = validate_draft_payload("longform", "长文测试", &p_ok);
        assert!(probs_ok.is_empty(), "unexpected problems: {probs_ok:?}");

        let png_uri = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let p_b64 = json!({
            "html": long_html,
            "cover_image_url": png_uri,
            "inline_images": [{ "url": png_uri, "caption": "图1" }],
            "engine_planned": "claude",
            "engine_actual": "claude"
        });
        let probs_b64 = validate_draft_payload("longform", "长文Base64封面测试", &p_b64);
        assert!(probs_b64.is_empty(), "unexpected problems: {probs_b64:?}");

        let x_b64 = json!({
            "caption": "小绿书Base64图卡配文",
            "rendered_cards": [png_uri]
        });
        let probs_x_b64 = validate_draft_payload("xiaolvshu", "小绿书Base64图卡测试", &x_b64);
        assert!(probs_x_b64.is_empty(), "unexpected problems: {probs_x_b64:?}");
    }

    #[test]
    fn strip_html_works() {
        let html = "<!-- comment --><p>第一段 &amp; 测试</p><p>第二段</p>";
        assert_eq!(strip_html_to_text(html), "第一段 & 测试\n第二段");
    }
}
