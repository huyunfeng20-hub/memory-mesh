use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use worker::Env;

use crate::auth::AuthState;
use crate::tools;

pub const PROTOCOL_VERSION: &str = "2025-03-26";
pub const SERVER_NAME: &str = "jiangwei-content-mcp-hub";
pub const SERVER_VERSION: &str = "3.0.0-rust-phase3";

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: Option<String>,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcError {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl JsonRpcResponse {
    pub fn ok(id: Option<Value>, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(
        id: Option<Value>,
        code: i32,
        message: impl Into<String>,
        data: Option<Value>,
    ) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
                data,
            }),
        }
    }
}

#[derive(Debug, Deserialize)]
struct ToolCallParams {
    name: String,
    #[serde(default)]
    arguments: Value,
}

pub async fn handle_mcp_rpc(
    req: JsonRpcRequest,
    env: &Env,
    auth: &AuthState,
    public_base_url: &str,
    caller_token: &str,
) -> Option<JsonRpcResponse> {
    let id = req.id.clone();

    if let Some(ref version) = req.jsonrpc {
        if version != "2.0" {
            return Some(JsonRpcResponse::err(
                id,
                -32600,
                "Invalid Request: jsonrpc must be \"2.0\"",
                None,
            ));
        }
    }

    match req.method.as_str() {
        "initialize" => {
            // 站点感知：非默认站（如父亲号「一生平凡世代安康」）在 initialize
            // 阶段就把本站工作流交给客户端，客户端连上即知开工路径，
            // 无需用户在客户端侧另行配置指令。默认站保持原文逐字不变。
            let brand = crate::tools::content::read_env_secret_or_var(env, "SITE_NAME")
                .unwrap_or_default();
            let brand = brand
                .split(" · ")
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            let instructions = if brand.is_empty() || brand == "My Publication" {
                "已启用 16 个核心 MCP Tools（草稿 4 + 运维 4 + 内容 8，含 start_mission / get_skill_playbook 热更新规范与 Workers AI 免费无水印生图）。小绿书只收成品图卡并强制 R2 镜像，只入草稿箱，严禁群发。"
                    .to_string()
            } else {
                format!(
                    "本站是微信公众号「{brand}」的内容中枢。开工先 GET {public_base_url}/go 读取完整工作流（产量、时限、生产与入队步骤都在里面），再按其中指引拉取写作规范与选题库（{public_base_url}/files/spec 与 {public_base_url}/files/topics，请求头带 Authorization: Bearer <你的令牌>）。生产完成后一律用 save_draft_job 入队，由推稿队列自动推入公众号草稿箱；严禁直接发表。"
                )
            };
            Some(JsonRpcResponse::ok(
                id,
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": SERVER_VERSION
                    },
                    "instructions": instructions,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false },
                        "prompts": { "listChanged": false }
                    }
                }),
            ))
        }
        "notifications/initialized" => {
            id.map(|req_id| JsonRpcResponse::ok(Some(req_id), json!({ "acknowledged": true })))
        }
        "ping" => Some(JsonRpcResponse::ok(id, json!({}))),
        "tools/list" => Some(JsonRpcResponse::ok(
            id,
            json!({ "tools": tools::list_tool_definitions() }),
        )),
        "tools/call" => {
            let params_val = req.params.unwrap_or(Value::Null);
            let parsed: ToolCallParams = match serde_json::from_value(params_val) {
                Ok(p) => p,
                Err(e) => {
                    return Some(JsonRpcResponse::err(
                        id,
                        -32602,
                        format!("Invalid tools/call params: {e}"),
                        None,
                    ));
                }
            };
            let args = if parsed.arguments.is_null() {
                json!({})
            } else {
                parsed.arguments
            };

            match tools::dispatch_tool(&parsed.name, args, env, auth, public_base_url, caller_token).await {
                Ok(payload) => {
                    let text_body = serde_json::to_string_pretty(&payload)
                        .unwrap_or_else(|_| payload.to_string());
                    Some(JsonRpcResponse::ok(
                        id,
                        json!({
                            "content": [{ "type": "text", "text": text_body }],
                            "structuredContent": payload,
                            "isError": false
                        }),
                    ))
                }
                Err(app_err) => {
                    let err_payload = app_err.to_http_json();
                    let text_body = serde_json::to_string_pretty(&err_payload)
                        .unwrap_or_else(|_| app_err.message().to_string());
                    Some(JsonRpcResponse::ok(
                        id,
                        json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": text_body }],
                            "structuredContent": err_payload
                        }),
                    ))
                }
            }
        }
        "resources/list" => Some(JsonRpcResponse::ok(id, json!({ "resources": [] }))),
        "prompts/list" => Some(JsonRpcResponse::ok(id, json!({ "prompts": [] }))),
        other => Some(JsonRpcResponse::err(
            id,
            -32601,
            format!("Method not found: {other}"),
            None,
        )),
    }
}
