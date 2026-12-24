mod auth;
mod db;
mod ui;

use serde::Deserialize;
use serde_json::{json, Value};
use worker::{event, Context, Env, Headers, Method, Request, Response, Result};

use crate::auth::{
    build_clear_set_cookie, build_session_set_cookie, generate_random_hex, percent_decode,
    sign_cookie, timing_safe_eq, validate_namespace, verify_cookie_header,
    RADAR_COOKIE_MAX_AGE_SECS,
};

const SERVICE_NAME: &str = "memory-mesh-radar";
const SERVICE_VERSION: &str = "1.0.0";
const WORKER_CRATE_VERSION: &str = "0.7.4";
const MAX_JSON_BODY_BYTES: usize = 16_384;

#[derive(Debug, Deserialize)]
struct LoginRequest {
    #[serde(default)]
    password: String,
}

#[derive(Debug, Deserialize)]
struct IssueTokenRequest {
    #[serde(default)]
    label: String,
    #[serde(default)]
    namespace: String,
}

fn read_secret(env: &Env, name: &str) -> Option<String> {
    env.secret(name)
        .ok()
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
}

fn cookie_secret(env: &Env) -> Option<String> {
    read_secret(env, "HUB_COOKIE_SECRET").or_else(|| read_secret(env, "HUB_ADMIN_PASSWORD"))
}

fn apply_security_and_cors_headers(headers: &Headers, is_json: bool) -> Result<()> {
    headers.set("Cache-Control", "no-store")?;
    headers.set("X-Content-Type-Options", "nosniff")?;
    headers.set("X-Frame-Options", "DENY")?;
    headers.set("Cross-Origin-Opener-Policy", "same-origin")?;
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin")?;
    if is_json {
        headers.set("Access-Control-Allow-Origin", "*")?;
        headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")?;
        headers.set(
            "Access-Control-Allow-Headers",
            "Authorization, Content-Type, X-Ingest-Secret",
        )?;
    }
    Ok(())
}

fn json_response(value: &Value, status: u16, set_cookie: Option<&str>) -> Result<Response> {
    let body = serde_json::to_string(value).unwrap_or_else(|_| r#"{"ok":false}"#.to_string());
    let mut resp = Response::ok(body)?.with_status(status);
    let headers = resp.headers_mut();
    headers.set("Content-Type", "application/json; charset=utf-8")?;
    apply_security_and_cors_headers(headers, true)?;
    if let Some(cookie) = set_cookie {
        headers.set("Set-Cookie", cookie)?;
    }
    Ok(resp)
}

fn html_response(html: &str) -> Result<Response> {
    let mut resp = Response::ok(html.to_string())?.with_status(200);
    let headers = resp.headers_mut();
    headers.set("Content-Type", "text/html; charset=utf-8")?;
    apply_security_and_cors_headers(headers, false)?;
    Ok(resp)
}

fn plain_response(text: &str, status: u16) -> Result<Response> {
    let mut resp = Response::ok(text.to_string())?.with_status(status);
    let headers = resp.headers_mut();
    headers.set("Content-Type", "text/plain; charset=utf-8")?;
    apply_security_and_cors_headers(headers, true)?;
    Ok(resp)
}

fn is_authed(req: &Request, env: &Env) -> bool {
    let Some(secret) = cookie_secret(env) else {
        return false;
    };
    let cookie_header = req
        .headers()
        .get("Cookie")
        .ok()
        .flatten()
        .unwrap_or_default();
    let now_ms = js_sys::Date::now() as i64;
    verify_cookie_header(&cookie_header, &secret, now_ms)
}

enum BodyReadError {
    TooLarge,
    InvalidJson,
}

async fn read_json_body<T: for<'de> Deserialize<'de>>(
    req: &mut Request,
    max_bytes: usize,
) -> std::result::Result<T, BodyReadError> {
    if let Some(cl) = req.headers().get("Content-Length").ok().flatten() {
        if let Ok(len) = cl.trim().parse::<usize>() {
            if len > max_bytes {
                return Err(BodyReadError::TooLarge);
            }
        }
    }
    let bytes = req.bytes().await.map_err(|_| BodyReadError::InvalidJson)?;
    if bytes.len() > max_bytes {
        return Err(BodyReadError::TooLarge);
    }
    serde_json::from_slice::<T>(&bytes).map_err(|_| BodyReadError::InvalidJson)
}

#[event(fetch)]
async fn fetch(mut req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let method = req.method();
    if method == Method::Options {
        let mut resp = Response::empty()?.with_status(204);
        apply_security_and_cors_headers(resp.headers_mut(), true)?;
        return Ok(resp);
    }

    let path = req.path();

    // GET /health
    if path == "/health" {
        if method != Method::Get {
            return plain_response("Method Not Allowed", 405);
        }
        return json_response(
            &json!({
                "ok": true,
                "service": SERVICE_NAME,
                "runtime": "rust-wasm",
                "worker_crate": WORKER_CRATE_VERSION,
                "version": SERVICE_VERSION,
            }),
            200,
            None,
        );
    }

    // GET /radar & /radar/
    if path == "/radar" || path == "/radar/" {
        if method != Method::Get {
            return plain_response("Method Not Allowed", 405);
        }
        let html = if is_authed(&req, &env) {
            ui::render_dashboard_html()
        } else {
            ui::render_login_html()
        };
        return html_response(html);
    }

    // POST /api/radar/login
    if path == "/api/radar/login" {
        if method != Method::Post {
            return plain_response("Method Not Allowed", 405);
        }
        let body: LoginRequest = match read_json_body(&mut req, MAX_JSON_BODY_BYTES).await {
            Ok(v) => v,
            Err(BodyReadError::TooLarge) => {
                return json_response(
                    &json!({"ok": false, "error": "Payload Too Large"}),
                    413,
                    None,
                )
            }
            Err(BodyReadError::InvalidJson) => {
                return json_response(&json!({"ok": false, "error": "Invalid JSON"}), 400, None)
            }
        };
        let Some(admin_pw) = read_secret(&env, "HUB_ADMIN_PASSWORD") else {
            return json_response(&json!({"ok": false, "error": "Unauthorized"}), 401, None);
        };
        if !timing_safe_eq(&body.password, &admin_pw) {
            return json_response(
                &json!({"ok": false, "error": "Invalid password"}),
                401,
                None,
            );
        }
        let Some(secret) = cookie_secret(&env) else {
            return json_response(
                &json!({"ok": false, "error": "Cookie signing secret not configured"}),
                500,
                None,
            );
        };
        let exp_ms = (js_sys::Date::now() as i64) + RADAR_COOKIE_MAX_AGE_SECS * 1000;
        let Some(cookie_val) = sign_cookie(&secret, &exp_ms.to_string()) else {
            return json_response(
                &json!({"ok": false, "error": "Cookie signing failed"}),
                500,
                None,
            );
        };
        return json_response(
            &json!({"ok": true}),
            200,
            Some(&build_session_set_cookie(&cookie_val)),
        );
    }

    // POST /api/radar/logout
    if path == "/api/radar/logout" {
        if method != Method::Post {
            return plain_response("Method Not Allowed", 405);
        }
        return json_response(&json!({"ok": true}), 200, Some(&build_clear_set_cookie()));
    }

    // GET /api/radar/state
    if path == "/api/radar/state" {
        if method != Method::Get {
            return plain_response("Method Not Allowed", 405);
        }
        if !is_authed(&req, &env) {
            return json_response(&json!({"ok": false, "error": "Unauthorized"}), 401, None);
        }
        let db = match env.d1("MEM_DB") {
            Ok(db) => db,
            Err(_) => {
                return json_response(
                    &json!({"ok": false, "error": "MEM_DB binding unavailable"}),
                    500,
                    None,
                )
            }
        };
        return match db::fetch_radar_state(&db).await {
            Ok(state) => json_response(&state, 200, None),
            Err(err) => {
                worker::console_error!("radar state query failed: {}", err);
                json_response(
                    &json!({"ok": false, "error": "Database query failed"}),
                    500,
                    None,
                )
            }
        };
    }

    // POST /api/radar/tokens
    if path == "/api/radar/tokens" {
        if method != Method::Post {
            return plain_response("Method Not Allowed", 405);
        }
        if !is_authed(&req, &env) {
            return json_response(&json!({"ok": false, "error": "Unauthorized"}), 401, None);
        }
        let body: IssueTokenRequest = match read_json_body(&mut req, MAX_JSON_BODY_BYTES).await {
            Ok(v) => v,
            Err(BodyReadError::TooLarge) => {
                return json_response(
                    &json!({"ok": false, "error": "Payload Too Large"}),
                    413,
                    None,
                )
            }
            Err(BodyReadError::InvalidJson) => {
                return json_response(&json!({"ok": false, "error": "Invalid JSON"}), 400, None)
            }
        };
        let ns = match validate_namespace(&body.namespace) {
            Ok(ns) => ns,
            Err(msg) => return json_response(&json!({"ok": false, "error": msg}), 400, None),
        };
        let label_src = if body.label.trim().is_empty() {
            ns.as_str()
        } else {
            body.label.trim()
        };
        let label: String = label_src.chars().take(60).collect();

        let db = match env.d1("MEM_DB") {
            Ok(db) => db,
            Err(_) => {
                return json_response(
                    &json!({"ok": false, "error": "MEM_DB binding unavailable"}),
                    500,
                    None,
                )
            }
        };
        let rand_hex = match generate_random_hex(32) {
            Ok(h) => h,
            Err(err) => {
                worker::console_error!("random hex generation failed: {}", err);
                return json_response(
                    &json!({"ok": false, "error": "Token generation failed"}),
                    500,
                    None,
                );
            }
        };
        let ns_prefix: String = ns.chars().take(4).collect();
        let raw_token = format!("slm_{ns_prefix}_{rand_hex}");

        return match db::issue_device_token(&db, &label, &ns, &raw_token).await {
            Ok(tid) => json_response(
                &json!({
                    "ok": true,
                    "id": tid,
                    "namespace": ns,
                    "token": raw_token,
                }),
                200,
                None,
            ),
            Err(err) => {
                worker::console_error!("issue token failed: {}", err);
                json_response(
                    &json!({"ok": false, "error": "Failed to issue token"}),
                    500,
                    None,
                )
            }
        };
    }

    // DELETE /api/radar/tokens/:id
    if let Some(raw_id) = path.strip_prefix("/api/radar/tokens/") {
        if method != Method::Delete {
            return plain_response("Method Not Allowed", 405);
        }
        if !is_authed(&req, &env) {
            return json_response(&json!({"ok": false, "error": "Unauthorized"}), 401, None);
        }
        let Some(tid) = percent_decode(raw_id).filter(|s| !s.trim().is_empty() && s.len() <= 128)
        else {
            return json_response(
                &json!({"ok": false, "error": "Invalid token id"}),
                400,
                None,
            );
        };
        let db = match env.d1("MEM_DB") {
            Ok(db) => db,
            Err(_) => {
                return json_response(
                    &json!({"ok": false, "error": "MEM_DB binding unavailable"}),
                    500,
                    None,
                )
            }
        };
        return match db::revoke_device_token(&db, &tid).await {
            Ok(()) => json_response(&json!({"ok": true, "revoked": tid}), 200, None),
            Err(err) => {
                worker::console_error!("revoke token failed: {}", err);
                json_response(
                    &json!({"ok": false, "error": "Failed to revoke token"}),
                    500,
                    None,
                )
            }
        };
    }

    json_response(&json!({"ok": false, "error": "Not Found"}), 404, None)
}
