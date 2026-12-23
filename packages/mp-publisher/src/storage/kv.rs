use serde::{Deserialize, Serialize};
use serde_json::Value;
use worker::kv::KvStore;
use worker::Env;

use crate::error::{now_iso_utc, redact_secrets, AppError};

const JOBS_INDEX_KEY: &str = "jobs:index";
const MAX_JOBS_INDEX_LEN: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobIndexEntry {
    pub job_id: String,
    pub channel: String,
    pub title: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lifecycle_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DraftJobRecord {
    pub job_id: String,
    pub idempotency_key: Option<String>,
    pub channel: String,
    pub title: String,
    pub status: String,
    pub lifecycle_status: String,
    pub created_at: String,
    pub updated_at: String,
    pub media_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publish_note: Option<String>,
    pub payload: Value,
}

pub fn get_content_hub_kv(env: &Env) -> Result<KvStore, AppError> {
    env.kv("CONTENT_HUB")
        .map_err(|e| AppError::storage("KV_UNBOUND", format!("KV namespace CONTENT_HUB 未绑定: {e}")))
}

pub async fn get_job(kv: &KvStore, job_id: &str) -> Result<DraftJobRecord, AppError> {
    let key = format!("job:{job_id}");
    let raw = kv
        .get(&key)
        .text()
        .await
        .map_err(|e| AppError::storage("KV_READ_ERROR", format!("读取 KV 失败: {e}")))?;
    let Some(text) = raw else {
        return Err(AppError::not_found("JOB_NOT_FOUND", format!("未找到任务: {job_id}")));
    };
    serde_json::from_str::<DraftJobRecord>(&text)
        .map_err(|e| AppError::storage("KV_DECODE_ERROR", format!("任务 JSON 解析失败: {e}")))
}

pub async fn put_job(kv: &KvStore, record: &DraftJobRecord) -> Result<(), AppError> {
    let key = format!("job:{}", record.job_id);
    let body = serde_json::to_string(record)
        .map_err(|e| AppError::internal("JSON_ENCODE_ERROR", format!("序列化失败: {e}")))?;
    kv.put(&key, body)
        .map_err(|e| AppError::storage("KV_PUT_ERROR", format!("写入 KV 失败: {e}")))?
        .execute()
        .await
        .map_err(|e| AppError::storage("KV_PUT_ERROR", format!("写入 KV 执行失败: {e}")))?;
    Ok(())
}

pub async fn delete_job(kv: &KvStore, job_id: &str) -> Result<(), AppError> {
    let key = format!("job:{job_id}");
    kv.delete(&key)
        .await
        .map_err(|e| AppError::storage("KV_DELETE_ERROR", format!("删除 KV 失败: {e}")))?;
    Ok(())
}

pub async fn get_jobs_index(kv: &KvStore) -> Result<Vec<JobIndexEntry>, AppError> {
    let raw = kv
        .get(JOBS_INDEX_KEY)
        .text()
        .await
        .map_err(|e| AppError::storage("KV_READ_ERROR", format!("读取 jobs:index 失败: {e}")))?;
    match raw {
        Some(text) if !text.trim().is_empty() => serde_json::from_str::<Vec<JobIndexEntry>>(&text)
            .map_err(|e| AppError::storage("KV_DECODE_ERROR", format!("jobs:index 解析失败: {e}"))),
        _ => Ok(Vec::new()),
    }
}

pub async fn put_jobs_index(kv: &KvStore, items: &[JobIndexEntry]) -> Result<(), AppError> {
    let body = serde_json::to_string(items)
        .map_err(|e| AppError::internal("JSON_ENCODE_ERROR", format!("序列化失败: {e}")))?;
    kv.put(JOBS_INDEX_KEY, body)
        .map_err(|e| AppError::storage("KV_PUT_ERROR", format!("写入 jobs:index 失败: {e}")))?
        .execute()
        .await
        .map_err(|e| AppError::storage("KV_PUT_ERROR", format!("写入 jobs:index 执行失败: {e}")))?;
    Ok(())
}

pub async fn prepend_jobs_index(kv: &KvStore, entry: JobIndexEntry) -> Result<(), AppError> {
    let mut index = get_jobs_index(kv).await?;
    index.insert(0, entry);
    if index.len() > MAX_JOBS_INDEX_LEN {
        index.truncate(MAX_JOBS_INDEX_LEN);
    }
    put_jobs_index(kv, &index).await
}

pub async fn remove_from_jobs_index(kv: &KvStore, job_id: &str) -> Result<(), AppError> {
    let mut index = get_jobs_index(kv).await?;
    index.retain(|x| x.job_id != job_id);
    put_jobs_index(kv, &index).await
}

pub async fn sync_kv_job_status(
    kv: &KvStore,
    job_id: &str,
    kv_status: &str,
    lifecycle_status: &str,
    media_id: &str,
    note: &str,
) -> Result<(), AppError> {
    if let Ok(mut rec) = get_job(kv, job_id).await {
        rec.status = kv_status.to_string();
        rec.lifecycle_status = lifecycle_status.to_string();
        if !media_id.is_empty() {
            rec.media_id = Some(media_id.to_string());
        }
        if !note.is_empty() {
            rec.publish_note = Some(redact_secrets(note));
        }
        rec.updated_at = now_iso_utc();
        put_job(kv, &rec).await?;
    }

    let mut index = get_jobs_index(kv).await?;
    let mut changed = false;
    for item in &mut index {
        if item.job_id == job_id {
            item.status = kv_status.to_string();
            item.lifecycle_status = Some(lifecycle_status.to_string());
            if !media_id.is_empty() {
                item.media_id = Some(media_id.to_string());
            }
            changed = true;
        }
    }
    if changed {
        put_jobs_index(kv, &index).await?;
    }
    Ok(())
}
