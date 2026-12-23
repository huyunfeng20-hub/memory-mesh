pub mod content;
pub mod draft_jobs;
pub mod ops;

use serde_json::{json, Value};
use worker::Env;

use crate::auth::AuthState;
use crate::error::AppError;

pub fn list_tool_definitions() -> Vec<Value> {
    vec![
        // === Batch 1: 草稿任务工具族 (4) ===
        json!({
            "name": "save_draft_job",
            "description": "将长文或小绿书内容包存入隔离队列（KV + D1 强一致索引）。小绿书只收成品图卡（rendered_cards 或 cards[].image_url），强制校验 caption 必填并全部转存 R2 镜像，缺图或转存失败直接拒收。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel": { "type": "string", "enum": ["longform", "xiaolvshu", "xiaohongshu", "all"] },
                    "title": { "type": "string" },
                    "idempotency_key": { "type": "string", "description": "可选幂等唯一键，防重复入队" },
                    "payload": {
                        "type": "object",
                        "description": "longform 必填 html(或 content_html，>=50字)、封面(cover_image_url / cover_svg / thumb_media_id 至少一个)、engine_planned、engine_actual；xiaolvshu 必填 caption 与成品图卡(rendered_cards 或 cards[].image_url)。图片字段支持 https:// URL 或 data:image/*;base64,... 位图。",
                        "properties": {
                            "html": { "type": "string" },
                            "content_html": { "type": "string" },
                            "cover_image_url": { "type": "string" },
                            "cover_svg": { "type": "string" },
                            "thumb_media_id": { "type": "string" },
                            "engine_planned": { "type": "string" },
                            "engine_actual": { "type": "string" },
                            "source_agent": { "type": "string" },
                            "source_channel": { "type": "string" },
                            "source_trace": { "type": "string" },
                            "inline_images": { "type": "array", "items": { "type": "object" } },
                            "rendered_cards": { "type": "array", "items": { "type": "string" } },
                            "cards": { "type": "array" },
                            "caption": { "type": "string" }
                        }
                    }
                },
                "required": ["channel", "title", "payload"]
            }
        }),
        json!({
            "name": "list_draft_jobs",
            "description": "列出队列中的待发布/已发布/待核实/已作废内容任务（KV 索引 + D1 生命周期覆盖）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel": { "type": "string", "enum": ["", "longform", "xiaolvshu", "xiaohongshu"] },
                    "status": { "type": "string", "enum": ["", "pending", "published", "needs_verify", "failed", "void"] },
                    "limit": { "type": "number" }
                }
            }
        }),
        json!({
            "name": "get_draft_job",
            "description": "按 job_id 读取单条内容包。view=\"full\" 返回完整 JSON（默认）；view=\"text\" 返回紧凑文本视图与关键元数据。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "job_id": { "type": "string" },
                    "view": { "type": "string", "enum": ["full", "text"] }
                },
                "required": ["job_id"]
            }
        }),
        json!({
            "name": "resolve_draft_job",
            "description": "人工处置稿件生命周期状态（已合并原 mark_job_published）：confirm_published=确认已发布（可附 media_id）；allow_retry=放行重试；void=作废。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "job_id": { "type": "string" },
                    "action": { "type": "string", "enum": ["confirm_published", "allow_retry", "void"] },
                    "media_id": { "type": "string" },
                    "note": { "type": "string" }
                },
                "required": ["job_id", "action"]
            }
        }),
        // === Batch 2: 远程运维派活工具族 (4) ===
        json!({
            "name": "ops_list_nodes",
            "description": "查看已接入远程运维总线的本地电脑节点（如 surface、kirin）在线状态、当前能力与最近心跳时间。",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "ops_dispatch",
            "description": "统一远程运维派活工具（已合并原 ops_enqueue_task 与 ops_dispatch_parallel，仅限永久主口令调用）：传 action 为单任务白名单下发；传 tasks 数组（1-12 条）为多 Agent 并行批量派活。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_node": { "type": "string", "default": "surface" },
                    "action": {
                        "type": "string",
                        "enum": ["health_check", "git_pull_repo", "run_wechat_publisher", "read_logs", "systemd_action", "run_hermes_task", "run_agent_task", "sync_script"]
                    },
                    "params": { "type": "object" },
                    "note": { "type": "string" },
                    "idempotency_key": { "type": "string" },
                    "max_attempts": { "type": "number" },
                    "engine_planned": { "type": "string" },
                    "batch_note": { "type": "string" },
                    "tasks": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "prompt": { "type": "string" },
                                "action": { "type": "string" },
                                "params": { "type": "object" },
                                "target_node": { "type": "string" },
                                "engine": { "type": "string", "enum": ["auto", "opencode", "codex", "hermes", "codebuddy"] },
                                "complexity": { "type": "string", "enum": ["simple", "medium", "complex"] },
                                "workdir": { "type": "string" },
                                "note": { "type": "string" },
                                "idempotency_key": { "type": "string" }
                            }
                        }
                    }
                }
            }
        }),
        json!({
            "name": "ops_list_tasks",
            "description": "列出远程运维总线中最近下发的任务摘要（不含大体积 stdout/stderr）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_node": { "type": "string" },
                    "status": { "type": "string" },
                    "limit": { "type": "number" }
                }
            }
        }),
        json!({
            "name": "ops_get_task",
            "description": "按 task_id 读取某条远程运维任务的完整执行输出（含 params、stdout、stderr、exit_code）。",
            "inputSchema": {
                "type": "object",
                "properties": { "task_id": { "type": "string" } },
                "required": ["task_id"]
            }
        }),
        // === Batch 3: 内容生产与外发工具族 (8) ===
        json!({
            "name": "start_mission",
            "description": "【一句话开工总入口】检查 surface（余舟）推稿节点心跳、锁定本次分发开关并拉取最新热更新写作规范。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel": { "type": "string", "enum": ["longform", "xiaolvshu", "xiaohongshu", "all"], "description": "本次创作类型" },
                    "agent_name": { "type": "string", "description": "当前调用的 Agent 名称" },
                    "push_wechat_draft": { "type": "boolean", "description": "是否推公众号草稿箱，默认 true（xiaohongshu 默认 false）" },
                    "push_ima": { "type": "boolean", "description": "是否同步推 IMA 内参，默认 false" },
                    "push_morning_brief": { "type": "boolean", "description": "是否同步发公开早报站 n.memory-mesh.example.com，默认 false" }
                },
                "required": ["channel"]
            }
        }),
        json!({
            "name": "get_skill_playbook",
            "description": "读取指定渠道的最新写作与排版规范（优先读取 KV 热更新版本，未覆盖时回退 Rust 阶段 3 内置规范）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel": { "type": "string", "enum": ["longform", "xiaolvshu", "xiaohongshu", "pipeline"] }
                },
                "required": ["channel"]
            }
        }),
        json!({
            "name": "update_skill_playbook",
            "description": "热更新指定渠道的写作与排版技能规范至 Cloudflare KV（仅限永久主口令调用）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel": { "type": "string", "enum": ["longform", "xiaolvshu", "xiaohongshu", "pipeline"] },
                    "content": { "type": "string" },
                    "note": { "type": "string" }
                },
                "required": ["channel", "content"]
            }
        }),
        json!({
            "name": "search_hot_topics",
            "description": "【先搜后写】代理统一网关 POST /v1/search 检索近7天真实热点新闻、行业数据或公共争议。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "max_results": { "type": "number" },
                    "time_range": { "type": "string", "enum": ["auto", "day", "week", "month", "year", "none"] },
                    "provider": { "type": "string" }
                },
                "required": ["query"]
            }
        }),
        json!({
            "name": "format_wechat_html",
            "description": "将结构化长文渲染为微信公众号手机端高可读性 HTML，并执行 1200 字下限无上限与去 AI 痕迹预检。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "digest": { "type": "string" },
                    "brand": { "type": "string" },
                    "accent": { "type": "string" },
                    "finance": { "type": "boolean" },
                    "sections": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "heading": { "type": "string" },
                                "paragraphs": { "type": "array", "items": { "type": "string" } }
                            },
                            "required": ["paragraphs"]
                        }
                    },
                    "inline_images": { "type": "array", "items": { "type": "object" } }
                },
                "required": ["title", "sections"]
            }
        }),
        json!({
            "name": "generate_image_ai",
            "description": "统一无人物生图工具：默认走免费无水印 Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell) 并持久化至 MEDIA_R2；配置有效硅基流动额度时支持 paid/auto 档位；严禁静默降级至带水印源。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "prompt": { "type": "string" },
                    "image_size": { "type": "string" },
                    "provider": { "type": "string", "enum": ["auto", "free", "paid"] }
                },
                "required": ["prompt"]
            }
        }),
        json!({
            "name": "publish_ima_note",
            "description": "【默认关闭，按需调用】将内参 Markdown 写入 IMA 笔记本。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "markdown": { "type": "string" },
                    "folder_id": { "type": "string" }
                },
                "required": ["title", "markdown"]
            }
        }),
        json!({
            "name": "publish_morning_brief",
            "description": "【默认关闭，按需调用】将公开版早报 JSON 发布到 n.memory-mesh.example.com。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "brief_json": { "type": "object" }
                },
                "required": ["brief_json"]
            }
        }),
    ]
}

pub async fn dispatch_tool(
    name: &str,
    args: Value,
    env: &Env,
    auth: &AuthState,
    public_base_url: &str,
    caller_token: &str,
) -> Result<Value, AppError> {
    match name {
        // Batch 1
        "save_draft_job" => draft_jobs::save_draft_job(env, args, public_base_url).await,
        "list_draft_jobs" => draft_jobs::list_draft_jobs(env, args).await,
        "get_draft_job" => draft_jobs::get_draft_job(env, args).await,
        "resolve_draft_job" => draft_jobs::resolve_draft_job(env, args).await,
        // Batch 2
        "ops_list_nodes" => ops::ops_list_nodes(env).await,
        "ops_dispatch" => ops::ops_dispatch(env, args, auth).await,
        "ops_list_tasks" => ops::ops_list_tasks(env, args).await,
        "ops_get_task" => ops::ops_get_task(env, args).await,
        // Batch 3
        "start_mission" => content::start_mission(env, args).await,
        "get_skill_playbook" => content::get_skill_playbook(env, args).await,
        "update_skill_playbook" => content::update_skill_playbook(env, args, auth).await,
        "search_hot_topics" => content::search_hot_topics(args, caller_token).await,
        "format_wechat_html" => content::format_wechat_html(env, args),
        "generate_image_ai" => content::generate_image_ai(env, args).await,
        "publish_ima_note" => content::publish_ima_note(env, args).await,
        "publish_morning_brief" => content::publish_morning_brief(env, args).await,
        _ => Err(AppError::not_found(
            "UNKNOWN_TOOL",
            format!("Tool not found: {name}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_tool_definitions_includes_all_16_tools_with_mission_and_playbook() {
        let defs = list_tool_definitions();
        assert_eq!(defs.len(), 16);
        let names: Vec<&str> = defs
            .iter()
            .filter_map(|d| d.get("name").and_then(|n| n.as_str()))
            .collect();
        assert!(names.contains(&"start_mission"));
        assert!(names.contains(&"get_skill_playbook"));
        assert!(names.contains(&"update_skill_playbook"));
        assert!(names.contains(&"generate_image_ai"));
    }
}
