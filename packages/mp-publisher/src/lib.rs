mod auth;
mod error;
mod http_routes;
mod mcp;
mod storage;
mod tools;

use serde_json::{json, Value};
use worker::{event, Context, Env, Headers, Method, Request, Response, Result, Router};

use crate::auth::{check_auth, require_master, AuthState};
use crate::error::{now_iso_utc, AppError};
use crate::mcp::{handle_mcp_rpc, JsonRpcRequest, JsonRpcResponse, SERVER_NAME, SERVER_VERSION};
use crate::storage::{kv, r2};

fn with_cors(mut resp: Response) -> Result<Response> {
    let headers = resp.headers_mut();
    headers.set("Access-Control-Allow-Origin", "*")?;
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")?;
    headers.set(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-API-Key, Mcp-Session-Id",
    )?;
    headers.set("X-Powered-By", "jiangwei-content-mcp-hub-rust")?;
    Ok(resp)
}

fn json_response(value: &Value, status: u16) -> Result<Response> {
    let body = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string());
    let headers = Headers::new();
    headers.set("Content-Type", "application/json; charset=utf-8")?;
    headers.set("Cache-Control", "no-store")?;
    let resp = Response::ok(body)?.with_status(status).with_headers(headers);
    with_cors(resp)
}

fn error_response(err: AppError) -> Result<Response> {
    json_response(&err.to_http_json(), err.http_status())
}

fn client_ip_from_req(req: &Request) -> String {
    req.headers()
        .get("CF-Connecting-IP")
        .ok()
        .flatten()
        .or_else(|| req.headers().get("X-Forwarded-For").ok().flatten())
        .unwrap_or_default()
}

fn extract_raw_bearer(req: &Request) -> String {
    if let Ok(Some(auth)) = req.headers().get("Authorization") {
        let trimmed = auth.trim();
        if trimmed.get(..7).map_or(false, |p| p.eq_ignore_ascii_case("bearer ")) {
            return trimmed[7..].trim().to_string();
        }
    }
    if let Ok(Some(api_key)) = req.headers().get("X-API-Key") {
        return api_key.trim().to_string();
    }
    String::new()
}

fn public_base_from_req(req: &Request, env: &Env) -> String {
    if let Ok(var) = env.var("PUBLIC_BASE_URL") {
        let s = var.to_string();
        if !s.trim().is_empty() {
            return s.trim().trim_end_matches('/').to_string();
        }
    }
    if let Ok(url) = req.url() {
        if let Some(host) = url.host_str() {
            let scheme = url.scheme();
            return match url.port() {
                Some(p) => format!("{scheme}://{host}:{p}"),
                None => format!("{scheme}://{host}"),
            };
        }
    }
    "https://jiangwei-content-mcp-hub-rust-test.your-account.workers.dev".to_string()
}

async fn parse_json_body(req: &mut Request, allow_empty: bool) -> std::result::Result<Value, AppError> {
    let raw = req
        .text()
        .await
        .map_err(|e| AppError::bad_request("BODY_READ_ERROR", format!("读取请求体失败: {e}")))?;
    if raw.trim().is_empty() {
        if allow_empty {
            return Ok(json!({}));
        }
        return Err(AppError::bad_request("INVALID_JSON", "请求体不能为空，需传入合法 JSON"));
    }
    match serde_json::from_str::<Value>(&raw) {
        Ok(v) => Ok(v),
        Err(_) if allow_empty => Ok(json!({})),
        Err(e) => Err(AppError::bad_request("INVALID_JSON", format!("JSON 解析失败: {e}"))),
    }
}

fn query_param(req: &Request, key: &str) -> Option<String> {
    req.url()
        .ok()
        .and_then(|u| {
            u.query_pairs()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.into_owned())
        })
}

async fn handle_img_get(req: Request, env: &Env) -> Result<Response> {
    let url = req.url()?;
    let path = url.path();
    let raw_key = path.strip_prefix("/img/").unwrap_or("");
    if raw_key.is_empty()
        || !raw_key.starts_with("images/")
        || raw_key.contains("..")
        || raw_key.contains('\\')
        || raw_key.contains('\0')
        || raw_key.to_ascii_lowercase().contains("%2e")
        || raw_key.to_ascii_lowercase().contains("%5c")
        || raw_key.to_ascii_lowercase().contains("%2f")
    {
        return error_response(AppError::bad_request("BAD_IMAGE_KEY", "bad key"));
    }

    let bucket = match r2::get_media_r2(env) {
        Ok(b) => b,
        Err(e) => return error_response(e),
    };

    let obj = match bucket.get(raw_key).execute().await {
        Ok(Some(o)) => o,
        Ok(None) => return error_response(AppError::not_found("IMAGE_NOT_FOUND", "not found")),
        Err(e) => {
            return error_response(AppError::storage(
                "R2_GET_FAILED",
                format!("读取 R2 失败: {e}"),
            ))
        }
    };

    let Some(body) = obj.body() else {
        return error_response(AppError::not_found("IMAGE_EMPTY", "not found"));
    };
    let bytes = body.bytes().await?;
    let raw_ctype = obj
        .http_metadata()
        .content_type
        .unwrap_or_else(|| "image/png".to_string());
    let clean_ctype = raw_ctype.split(';').next().unwrap_or("image/png").trim().to_ascii_lowercase();
    let safe_ctype = if clean_ctype.starts_with("image/") && clean_ctype != "image/svg+xml" {
        clean_ctype
    } else {
        "application/octet-stream".to_string()
    };

    let headers = Headers::new();
    headers.set("Content-Type", &safe_ctype)?;
    headers.set("X-Content-Type-Options", "nosniff")?;
    headers.set("Cache-Control", "public, max-age=86400")?;
    let resp = Response::from_bytes(bytes)?.with_status(200).with_headers(headers);
    with_cors(resp)
}

async fn handle_mcp_post(mut req: Request, env: &Env) -> Result<Response> {
    let client_ip = client_ip_from_req(&req);
    let auth_state = match check_auth(&req, env, &client_ip).await {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };

    let caller_token = extract_raw_bearer(&req);
    let public_base = public_base_from_req(&req, env);
    let raw_body = match req.text().await {
        Ok(b) => b,
        Err(e) => {
            let err_resp = JsonRpcResponse::err(
                None,
                -32700,
                format!("Failed to read request body: {e}"),
                None,
            );
            let val = serde_json::to_value(&err_resp).unwrap_or_else(|_| json!({}));
            return json_response(&val, 400);
        }
    };

    let rpc_req: JsonRpcRequest = match serde_json::from_str(&raw_body) {
        Ok(r) => r,
        Err(e) => {
            let err_resp = JsonRpcResponse::err(None, -32700, format!("Parse error: {e}"), None);
            let val = serde_json::to_value(&err_resp).unwrap_or_else(|_| json!({}));
            return json_response(&val, 400);
        }
    };

    match handle_mcp_rpc(rpc_req, env, &auth_state, &public_base, &caller_token).await {
        Some(rpc_resp) => {
            let val = serde_json::to_value(&rpc_resp).unwrap_or_else(|_| json!({}));
            json_response(&val, 200)
        }
        None => {
            let resp = Response::empty()?.with_status(202);
            with_cors(resp)
        }
    }
}

/// Workspace files for the laoren (father's account) WorkBuddy task.
/// Served from KV keys `wfile:<slug>` so the files can be refreshed
/// (topics especially) without redeploying the Worker. Auth: same
/// Bearer token as /mcp. Slugs are ASCII; Content-Disposition carries
/// the real filename to save as in the workspace.
async fn handle_file_get(req: Request, env: &Env, auth: &AuthState) -> Result<Response> {
    let url = req.url()?;
    let slug = url.path().strip_prefix("/files/").unwrap_or("").to_string();
    if slug == "account.json" {
        if let Err(err) = require_master(
            auth,
            "FILE_MASTER_ONLY",
            "Forbidden: account.json requires permanent master token",
        ) {
            return error_response(err);
        }
    }
    let (kv_key, filename, content_type): (&str, &str, &str) = match slug.as_str() {
        "spec" => ("wfile:spec", "00-写作规范.md", "text/markdown; charset=utf-8"),
        "topics" => ("wfile:topics", "选题库.md", "text/markdown; charset=utf-8"),
        "build_html.py" => ("wfile:build_html.py", "build_html.py", "text/x-python; charset=utf-8"),
        "push_to_draft.py" => (
            "wfile:push_to_draft.py",
            "push_to_draft.py",
            "text/x-python; charset=utf-8",
        ),
        "pool_scan.py" => ("wfile:pool_scan.py", "pool_scan.py", "text/x-python; charset=utf-8"),
        "account.json" => (
            "wfile:account.json",
            "account.json",
            "application/json; charset=utf-8",
        ),
        _ => {
            return error_response(AppError::not_found(
                "FILE_NOT_FOUND",
                format!("unknown workspace file slug: {slug}"),
            ))
        }
    };
    let store = match kv::get_content_hub_kv(env) {
        Ok(s) => s,
        Err(e) => return error_response(e),
    };
    let raw = store.get(kv_key).text().await;
    let text = match raw {
        Ok(Some(t)) => t,
        Ok(None) => {
            return error_response(AppError::not_found(
                "FILE_NOT_UPLOADED",
                format!("workspace file not uploaded yet: {slug}"),
            ))
        }
        Err(e) => {
            return error_response(AppError::storage(
                "KV_READ_ERROR",
                format!("读取 KV 失败: {e}"),
            ))
        }
    };
    let headers = Headers::new();
    headers.set("Content-Type", content_type)?;
    headers.set("Cache-Control", "no-store")?;
    headers.set(
        "Content-Disposition",
        &format!("attachment; filename=\"{filename}\""),
    )?;
    let resp = Response::ok(text)?.with_status(200).with_headers(headers);
    with_cors(resp)
}

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    if req.method() == Method::Options {
        let resp = Response::empty()?.with_status(204);
        return with_cors(resp);
    }

    let router = Router::new();

    router
        .get_async("/health", |_req, ctx| async move {
            let has_kv = ctx.env.kv("CONTENT_HUB").is_ok();
            let has_d1 = ctx.env.d1("OPS_DB").is_ok();
            let has_r2 = ctx.env.bucket("MEDIA_R2").is_ok();
            json_response(
                &json!({
                    "ok": true,
                    "service": SERVER_NAME,
                    "version": SERVER_VERSION,
                    "runtime": "workers-rs@0.7.4",
                    "ported_tools": [
                        "save_draft_job",
                        "list_draft_jobs",
                        "get_draft_job",
                        "resolve_draft_job",
                        "ops_list_nodes",
                        "ops_dispatch",
                        "ops_list_tasks",
                        "ops_get_task",
                        "start_mission",
                        "get_skill_playbook",
                        "update_skill_playbook",
                        "search_hot_topics",
                        "format_wechat_html",
                        "generate_image_ai",
                        "publish_ima_note",
                        "publish_morning_brief"
                    ],
                    "bindings": {
                        "CONTENT_HUB": has_kv,
                        "OPS_DB": has_d1,
                        "MEDIA_R2": has_r2
                    },
                    "timestamp": now_iso_utc()
                }),
                200,
            )
        })
        .get_async("/go", |req, ctx| async move {
            let origin = public_base_from_req(&req, &ctx.env);
            // 站点品牌与老年档统一走 secret/var 双通道读取（与 content 工具同口径）。
            let site_name = crate::tools::content::read_env_secret_or_var(&ctx.env, "SITE_NAME");
            let elderly = crate::tools::content::read_env_secret_or_var(&ctx.env, "ELDERLY_PROFILE")
                .map(|v| v == "1")
                .unwrap_or(false);
            let md = http_routes::render_go_guide(&origin, site_name.as_deref(), elderly);
            let headers = Headers::new();
            headers.set("Content-Type", "text/markdown; charset=utf-8")?;
            headers.set("Cache-Control", "no-store")?;
            headers.set("X-Robots-Tag", "noindex, nofollow")?;
            let resp = Response::ok(md)?.with_status(200).with_headers(headers);
            with_cors(resp)
        })
        .get_async("/img/*key", |req, ctx| async move {
            handle_img_get(req, &ctx.env).await
        })
        .get_async("/files/*slug", |req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            let auth_state = match check_auth(&req, &ctx.env, &client_ip).await {
                Ok(s) => s,
                Err(err) => return error_response(err),
            };
            handle_file_get(req, &ctx.env, &auth_state).await
        })
        .get_async("/mcp", |req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            json_response(
                &json!({
                    "ok": true,
                    "service": SERVER_NAME,
                    "version": SERVER_VERSION,
                    "protocol": "Model Context Protocol (Streamable HTTP / JSON-RPC 2.0)",
                    "usage": "Send JSON-RPC 2.0 POST requests to /mcp with Authorization: Bearer <token>"
                }),
                200,
            )
        })
        .post_async("/mcp", |req, ctx| async move {
            handle_mcp_post(req, &ctx.env).await
        })
        .post_async("/mcp/", |req, ctx| async move {
            handle_mcp_post(req, &ctx.env).await
        })
        // ==================== Non-MCP HTTP Routes (Jobs) ====================
        .get_async("/api/jobs", |req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            let channel = query_param(&req, "channel").unwrap_or_default();
            let status = query_param(&req, "status").unwrap_or_else(|| "pending".to_string());
            let limit = query_param(&req, "limit")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(20);
            match tools::draft_jobs::list_draft_jobs(
                &ctx.env,
                json!({ "channel": channel, "status": status, "limit": limit }),
            )
            .await
            {
                Ok(val) => json_response(&val, 200),
                Err(err) => error_response(err),
            }
        })
        .post_async("/api/jobs/claim", |mut req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            let body = match parse_json_body(&mut req, true).await {
                Ok(v) => v,
                Err(err) => return error_response(err),
            };
            match http_routes::api_jobs_claim(&ctx.env, body).await {
                Ok(val) => json_response(&val, 200),
                Err(err) => error_response(err),
            }
        })
        .post_async("/api/jobs/report-publish", |mut req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            let body = match parse_json_body(&mut req, false).await {
                Ok(v) => v,
                Err(err) => return error_response(err),
            };
            match http_routes::api_jobs_report_publish(&ctx.env, body).await {
                Ok(val) => json_response(&val, 200),
                Err(err) => error_response(err),
            }
        })
        .post_async("/api/jobs/mark-published", |mut req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            let body = match parse_json_body(&mut req, false).await {
                Ok(v) => v,
                Err(err) => return error_response(err),
            };
            match http_routes::api_jobs_mark_published(&ctx.env, body).await {
                Ok(val) => json_response(&val, 200),
                Err(err) => error_response(err),
            }
        })
        .get_async("/api/jobs/:job_id", |req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            let job_id = ctx.param("job_id").cloned().unwrap_or_default();
            match tools::draft_jobs::get_draft_job(&ctx.env, json!({ "job_id": job_id })).await {
                Ok(val) => json_response(&val, 200),
                Err(AppError::NotFound { message, .. }) => {
                    json_response(&json!({ "ok": false, "error": message }), 200)
                }
                Err(err) => error_response(err),
            }
        })
        // ==================== Non-MCP HTTP Routes (Ops) ====================
        .post_async("/api/ops/heartbeat", |mut req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            let body = match parse_json_body(&mut req, false).await {
                Ok(v) => v,
                Err(err) => return error_response(err),
            };
            match http_routes::api_ops_heartbeat(&ctx.env, body, &client_ip).await {
                Ok(val) => json_response(&val, 200),
                Err(err) => error_response(err),
            }
        })
        .post_async("/api/ops/enqueue", |mut req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            let auth_state = match check_auth(&req, &ctx.env, &client_ip).await {
                Ok(s) => s,
                Err(err) => return error_response(err),
            };
            if let Err(err) = require_master(
                &auth_state,
                "OPS_ENQUEUE_MASTER_ONLY",
                "Forbidden: /api/ops/enqueue requires permanent master token",
            ) {
                return error_response(err);
            }
            let body = match parse_json_body(&mut req, false).await {
                Ok(v) => v,
                Err(err) => return error_response(err),
            };
            match http_routes::api_ops_enqueue(&ctx.env, body).await {
                Ok(val) => json_response(&val, 200),
                Err(err) => error_response(err),
            }
        })
        .get_async("/api/ops/poll", |req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            let node = query_param(&req, "node")
                .or_else(|| query_param(&req, "node_id"))
                .unwrap_or_default();
            let lease_sec = query_param(&req, "lease_seconds")
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(600);
            match http_routes::api_ops_poll(&ctx.env, &node, lease_sec).await {
                Ok(val) => json_response(&val, 200),
                Err(err) => error_response(err),
            }
        })
        .post_async("/api/ops/poll", |mut req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            let body = match parse_json_body(&mut req, true).await {
                Ok(v) => v,
                Err(err) => return error_response(err),
            };
            let empty = serde_json::Map::new();
            let obj = body.as_object().unwrap_or(&empty);
            let node = obj
                .get("node")
                .or_else(|| obj.get("node_id"))
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .or_else(|| query_param(&req, "node"))
                .or_else(|| query_param(&req, "node_id"))
                .unwrap_or_default();
            let lease_sec = obj
                .get("lease_seconds")
                .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
                .or_else(|| {
                    query_param(&req, "lease_seconds").and_then(|s| s.parse::<i64>().ok())
                })
                .unwrap_or(600);
            match http_routes::api_ops_poll(&ctx.env, &node, lease_sec).await {
                Ok(val) => json_response(&val, 200),
                Err(err) => error_response(err),
            }
        })
        .post_async("/api/ops/report", |mut req, ctx| async move {
            let client_ip = client_ip_from_req(&req);
            if let Err(err) = check_auth(&req, &ctx.env, &client_ip).await {
                return error_response(err);
            }
            let body = match parse_json_body(&mut req, false).await {
                Ok(v) => v,
                Err(err) => return error_response(err),
            };
            match http_routes::api_ops_report(&ctx.env, body).await {
                Ok(val) => json_response(&val, 200),
                Err(err) => error_response(err),
            }
        })
        .run(req, env)
        .await
}
