use serde::Deserialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use worker::{Env, Request};

use crate::error::{now_epoch_ms, AppError};

const RATE_LIMIT_MAX_FAILS: i64 = 8;
const RATE_LIMIT_WINDOW_MS: i64 = 10 * 60 * 1000;
const RATE_LIMIT_LOCK_MS: i64 = 10 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
    Master,
    Temp,
}

#[derive(Debug, Clone)]
pub struct AuthState {
    pub mode: AuthMode,
}

#[derive(Debug, Deserialize)]
struct TempTokenRow {
    token: String,
    expires_at: String,
}

#[derive(Debug, Deserialize)]
struct FailureRow {
    fail_count: Option<i64>,
    locked_until_ms: Option<i64>,
}

pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

/// Constant-time comparison via SHA-256 digests so token lengths are not leaked.
pub fn constant_time_token_eq(provided: &str, expected: &str) -> bool {
    let h1 = sha256_hex(provided);
    let h2 = sha256_hex(expected);
    h1.as_bytes().ct_eq(h2.as_bytes()).into()
}

fn extract_bearer_token(req: &Request) -> Option<String> {
    if let Ok(Some(auth)) = req.headers().get("Authorization") {
        let trimmed = auth.trim();
        if trimmed.get(..7).map_or(false, |p| p.eq_ignore_ascii_case("bearer ")) {
            let tok = trimmed[7..].trim();
            if !tok.is_empty() {
                return Some(tok.to_string());
            }
        }
    }
    if let Ok(Some(api_key)) = req.headers().get("X-API-Key") {
        let tok = api_key.trim();
        if !tok.is_empty() {
            return Some(tok.to_string());
        }
    }
    None
}

fn rate_limit_keys(client_ip: &str) -> Vec<String> {
    let mut keys = vec!["global".to_string()];
    let ip = client_ip.trim();
    if !ip.is_empty() {
        keys.push(format!("ip:{ip}"));
    }
    keys
}

fn read_master_token(env: &Env) -> Option<String> {
    if let Ok(sec) = env.secret("MCP_ACCESS_TOKEN") {
        let v = sec.to_string();
        if !v.trim().is_empty() {
            return Some(v.trim().to_string());
        }
    }
    if let Ok(var) = env.var("MCP_ACCESS_TOKEN") {
        let v = var.to_string();
        if !v.trim().is_empty() {
            return Some(v.trim().to_string());
        }
    }
    None
}

async fn is_auth_rate_limited(env: &Env, client_ip: &str) -> bool {
    let Ok(db) = env.d1("OPS_DB") else {
        return false;
    };
    let now_ms = now_epoch_ms();
    for key in rate_limit_keys(client_ip) {
        let stmt = db.prepare("SELECT locked_until_ms FROM ops_auth_failures_v2 WHERE id = ?");
        let Ok(bound) = stmt.bind(&[key.into()]) else {
            continue;
        };
        if let Ok(Some(row)) = bound.first::<FailureRow>(None).await {
            if row.locked_until_ms.unwrap_or(0) > now_ms {
                return true;
            }
        }
    }
    false
}

const RECORD_AUTH_FAILURE_UPSERT_SQL: &str =
    "INSERT INTO ops_auth_failures_v2 (id, fail_count, window_start_ms, locked_until_ms)
             VALUES (?1, 1, ?2, 0)
             ON CONFLICT(id) DO UPDATE SET
               fail_count = CASE
                 WHEN ops_auth_failures_v2.locked_until_ms > ?2 THEN ops_auth_failures_v2.fail_count
                 WHEN (ops_auth_failures_v2.locked_until_ms > 0 AND ops_auth_failures_v2.locked_until_ms <= ?2)
                   OR (?2 - ops_auth_failures_v2.window_start_ms >= ?3) THEN 1
                 ELSE ops_auth_failures_v2.fail_count + 1
               END,
               window_start_ms = CASE
                 WHEN ops_auth_failures_v2.locked_until_ms > ?2 THEN ops_auth_failures_v2.window_start_ms
                 WHEN (ops_auth_failures_v2.locked_until_ms > 0 AND ops_auth_failures_v2.locked_until_ms <= ?2)
                   OR (?2 - ops_auth_failures_v2.window_start_ms >= ?3) THEN ?2
                 ELSE ops_auth_failures_v2.window_start_ms
               END,
               locked_until_ms = CASE
                 WHEN ops_auth_failures_v2.locked_until_ms > ?2 THEN ops_auth_failures_v2.locked_until_ms
                 WHEN (ops_auth_failures_v2.locked_until_ms > 0 AND ops_auth_failures_v2.locked_until_ms <= ?2)
                   OR (?2 - ops_auth_failures_v2.window_start_ms >= ?3) THEN 0
                 WHEN ops_auth_failures_v2.fail_count + 1 >= ?4 THEN ?5
                 ELSE ops_auth_failures_v2.locked_until_ms
               END
             RETURNING fail_count, locked_until_ms";

/// Pure state-transition mirror of [`RECORD_AUTH_FAILURE_UPSERT_SQL`] for unit testing
/// lock non-extension, exact-boundary window expiry (`>=`), and post-lock reset semantics.
#[cfg(test)]
fn next_failure_row_state(
    existing: Option<(i64, i64, i64)>,
    now_ms: i64,
) -> (i64, i64, i64, bool) {
    let lock_until_ms = now_ms + RATE_LIMIT_LOCK_MS;
    let (fail_count, window_start_ms, locked_until_ms) = match existing {
        None => (1, now_ms, 0),
        Some((fc, ws, lu)) => {
            if lu > now_ms {
                (fc, ws, lu)
            } else if (lu > 0 && lu <= now_ms) || (now_ms - ws >= RATE_LIMIT_WINDOW_MS) {
                (1, now_ms, 0)
            } else {
                let next_fc = fc + 1;
                let next_lu = if next_fc >= RATE_LIMIT_MAX_FAILS {
                    lock_until_ms
                } else {
                    lu
                };
                (next_fc, ws, next_lu)
            }
        }
    };
    let is_locked = locked_until_ms > now_ms || fail_count >= RATE_LIMIT_MAX_FAILS;
    (fail_count, window_start_ms, locked_until_ms, is_locked)
}

async fn record_auth_failure(env: &Env, client_ip: &str) -> bool {
    let Ok(db) = env.d1("OPS_DB") else {
        return false;
    };
    let now_ms = now_epoch_ms();
    let lock_until_ms = now_ms + RATE_LIMIT_LOCK_MS;
    let mut newly_locked = false;

    for key in rate_limit_keys(client_ip) {
        let stmt = db.prepare(RECORD_AUTH_FAILURE_UPSERT_SQL);
        let Ok(bound) = stmt.bind(&[
            key.into(),
            (now_ms as f64).into(),
            (RATE_LIMIT_WINDOW_MS as f64).into(),
            (RATE_LIMIT_MAX_FAILS as f64).into(),
            (lock_until_ms as f64).into(),
        ]) else {
            continue;
        };
        if let Ok(Some(row)) = bound.first::<FailureRow>(None).await {
            if row.locked_until_ms.unwrap_or(0) > now_ms
                || row.fail_count.unwrap_or(0) >= RATE_LIMIT_MAX_FAILS
            {
                newly_locked = true;
            }
        }
    }
    newly_locked
}

async fn clear_auth_failures(env: &Env, client_ip: &str) {
    let Ok(db) = env.d1("OPS_DB") else {
        return;
    };
    for key in rate_limit_keys(client_ip) {
        let stmt = db.prepare("DELETE FROM ops_auth_failures_v2 WHERE id = ?");
        if let Ok(bound) = stmt.bind(&[key.into()]) {
            let _ = bound.run().await;
        }
    }
}

async fn verify_temp_token(env: &Env, provided: &str) -> bool {
    let Ok(db) = env.d1("OPS_DB") else {
        return false;
    };
    let stmt = db.prepare("SELECT token, expires_at FROM ops_temp_tokens WHERE id = 'active'");
    let Ok(Some(row)) = stmt.first::<TempTokenRow>(None).await else {
        return false;
    };
    if row.token.trim().is_empty() {
        return false;
    }
    let exp_ms = js_sys::Date::parse(&row.expires_at);
    if exp_ms.is_nan() || js_sys::Date::now() >= exp_ms {
        let del = db.prepare("DELETE FROM ops_temp_tokens WHERE id = 'active' AND token = ?");
        if let Ok(b) = del.bind(&[row.token.clone().into()]) {
            let _ = b.run().await;
        }
        return false;
    }
    constant_time_token_eq(provided, &row.token)
}

pub async fn check_auth(req: &Request, env: &Env, client_ip: &str) -> Result<AuthState, AppError> {
    let master = read_master_token(env).ok_or_else(|| {
        AppError::unauthorized(
            "UNAUTHORIZED_NOT_CONFIGURED",
            "Unauthorized: MCP_ACCESS_TOKEN is not configured",
        )
    })?;

    let provided = extract_bearer_token(req);
    if let Some(ref tok) = provided {
        if constant_time_token_eq(tok, &master) {
            return Ok(AuthState { mode: AuthMode::Master });
        }
    }

    if is_auth_rate_limited(env, client_ip).await {
        return Err(AppError::rate_limited(
            "AUTH_RATE_LIMITED",
            "Too Many Requests: temporary auth locked for 10 minutes due to repeated failures",
        ));
    }

    if let Some(ref tok) = provided {
        if verify_temp_token(env, tok).await {
            clear_auth_failures(env, client_ip).await;
            return Ok(AuthState { mode: AuthMode::Temp });
        }
    }

    let locked_now = record_auth_failure(env, client_ip).await;
    if locked_now {
        return Err(AppError::rate_limited(
            "AUTH_RATE_LIMITED",
            "Too Many Requests: temporary auth locked for 10 minutes due to repeated failures",
        ));
    }

    Err(AppError::unauthorized(
        "UNAUTHORIZED_INVALID_TOKEN",
        "Unauthorized: invalid, expired, or missing Bearer token",
    ))
}

pub fn require_master(
    auth: &AuthState,
    code: &'static str,
    msg: &'static str,
) -> Result<(), AppError> {
    if auth.mode != AuthMode::Master {
        return Err(AppError::forbidden(code, msg));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_token_check() {
        assert!(constant_time_token_eq("jw_test_123", "jw_test_123"));
        assert!(!constant_time_token_eq("jw_test_123", "jw_test_124"));
        assert!(!constant_time_token_eq("", "jw_test_123"));
        assert_eq!(sha256_hex("abc").len(), 64);
    }

    #[test]
    fn require_master_blocks_temp_tokens() {
        let master = AuthState {
            mode: AuthMode::Master,
        };
        let temp = AuthState {
            mode: AuthMode::Temp,
        };
        assert!(require_master(&master, "MASTER_ONLY", "forbidden").is_ok());
        let err = require_master(&temp, "MASTER_ONLY", "forbidden").unwrap_err();
        assert_eq!(err.http_status(), 403);
        assert_eq!(err.code(), "MASTER_ONLY");
    }

    #[test]
    fn rate_limit_window_lock_and_non_extension_semantics() {
        let t0 = 1_796_726_776_000_i64;
        let mut state: Option<(i64, i64, i64)> = None;

        // First 7 failures stay unlocked within the same window.
        for i in 1..=7 {
            let (fc, ws, lu, locked) = next_failure_row_state(state, t0 + i * 9_000);
            assert_eq!(fc, i);
            assert_eq!(ws, t0 + 9_000);
            assert_eq!(lu, 0);
            assert!(!locked);
            state = Some((fc, ws, lu));
        }

        // 8th failure at t0 + 66s triggers 10-minute lock.
        let t_lock = t0 + 66_000;
        let (fc, ws, lu, locked) = next_failure_row_state(state, t_lock);
        assert_eq!(fc, 8);
        assert_eq!(ws, t0 + 9_000);
        assert_eq!(lu, t_lock + RATE_LIMIT_LOCK_MS);
        assert!(locked);
        state = Some((fc, ws, lu));

        // Concurrent request reaching upsert while locked must NOT increment fail_count or extend locked_until_ms.
        let (fc2, ws2, lu2, locked2) = next_failure_row_state(state, t_lock + 300_000);
        assert_eq!((fc2, ws2, lu2), (fc, ws, lu));
        assert!(locked2);

        // First failure at exact lock expiry (now_ms == locked_until_ms) resets to a fresh window (fail_count = 1).
        let (fc3, ws3, lu3, locked3) = next_failure_row_state(state, lu);
        assert_eq!(fc3, 1);
        assert_eq!(ws3, lu);
        assert_eq!(lu3, 0);
        assert!(!locked3);
    }

    #[test]
    fn rate_limit_same_millisecond_burst_resets_cleanly_at_exact_expiry() {
        // 8 concurrent failures in the exact same millisecond t0 -> locked_until_ms == t0 + 600_000 == window_start_ms + 600_000.
        let t0 = 1_796_728_800_000_i64;
        let mut state: Option<(i64, i64, i64)> = None;
        for _ in 0..8 {
            let (fc, ws, lu, _) = next_failure_row_state(state, t0);
            state = Some((fc, ws, lu));
        }
        assert_eq!(state, Some((8, t0, t0 + RATE_LIMIT_LOCK_MS)));

        // At exact t0 + 600_000, is_auth_rate_limited (locked_until_ms > now_ms) is false;
        // upsert must reset to fail_count = 1 rather than 8 -> 9 immediate re-lock.
        let (fc_after, ws_after, lu_after, locked_after) =
            next_failure_row_state(state, t0 + RATE_LIMIT_WINDOW_MS);
        assert_eq!(fc_after, 1);
        assert_eq!(ws_after, t0 + RATE_LIMIT_WINDOW_MS);
        assert_eq!(lu_after, 0);
        assert!(!locked_after);

        // Ensure SQL constant preserves all three defensive guards.
        assert!(RECORD_AUTH_FAILURE_UPSERT_SQL.contains("locked_until_ms > ?2"));
        assert!(RECORD_AUTH_FAILURE_UPSERT_SQL.contains("locked_until_ms <= ?2"));
        assert!(RECORD_AUTH_FAILURE_UPSERT_SQL.contains(">= ?3"));
    }
}
