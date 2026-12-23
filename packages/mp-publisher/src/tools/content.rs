use std::collections::{HashMap, HashSet};
use serde::Deserialize;
use serde_json::{json, Value};
use url::form_urlencoded;
use worker::{Env, Headers, Method, RequestInit};

use crate::auth::{AuthMode, AuthState};
use crate::error::{now_iso_utc, redact_secrets, AppError};
use crate::storage::{kv, r2::fetch_with_timeout};

const SEARCH_TIMEOUT_MS: u64 = 20_000;
const IMAGE_GEN_TIMEOUT_MS: u64 = 45_000;
const IMA_TIMEOUT_MS: u64 = 20_000;
const MORNING_BRIEF_TIMEOUT_MS: u64 = 20_000;

const VALID_SKILL_CHANNELS: [&str; 4] = ["longform", "xiaolvshu", "xiaohongshu", "pipeline"];

#[derive(Debug, Deserialize)]
struct GetSkillArgs {
    channel: String,
}

#[derive(Debug, Deserialize)]
struct StartMissionArgs {
    channel: String,
    #[serde(default)]
    agent_name: Option<String>,
    #[serde(default)]
    push_wechat_draft: Option<bool>,
    #[serde(default)]
    push_ima: Option<bool>,
    #[serde(default)]
    push_morning_brief: Option<bool>,
}

fn builtin_skill_playbook(channel: &str) -> Option<(&'static str, &'static str, &'static str)> {
    match channel {
        "longform" => Some((
            "skill://jiangwei/longform-v3",
            "My Publication · 微信公众号长文 v3 生产规范",
            concat!(
                "# My Publication · 微信公众号长文 v3 生产规范\n\n",
                "## 1. 定位与署名\n",
                "- 拒绝空洞早报拼盘与宏大叙事，坚持“算账逻辑”，把宏观、楼市、科技、社群事件换算为普通人或一线操盘者的切肤账本。\n",
                "- 封面与文末署名：**My Publication · 独立观察**；微信接口 author 字段：**My Publication**。\n\n",
                "## 2. 篇幅与标题\n",
                "- 常规单点稿：1600–2400 汉字（讲透即收，硬下限 1200 字）；深度机制拆解稿：2400–3200 汉字。\n",
                "- 标题支持“事实反差型新闻句式”，内部上限 26 字（微信上限 64 字），禁止空洞标题党。\n\n",
                "## 3. 结构与论证铁律\n",
                "- **黄金前三句锚定**：开篇 50 字内用具体冲突/动作现场 + 反常数字或物件切入。\n",
                "- **算账逻辑**：折算成具体金额、月供差、时间成本或概率。\n",
                "- **边界条件与反方视角**：专设反方视角/边界条件段落，禁止单边极端情绪。\n",
                "- **具名溯源**：所有外部数据与引文须具名机构/作者及年份，先调用 `search_hot_topics` 核验。\n",
                "- **自然争议切口**：结尾留 1–2 个现实选择题拉动评论讨论。\n\n",
                "## 4. 去 AI 语感红线\n",
                "- 禁用“不是……而是……”、“总而言之”、“值得注意的是”等机械套话。\n",
                "- 严禁残留 Markdown `# `、frontmatter、生图 Prompt 或模型名。\n\n",
                "## 5. 视觉与入队规范\n",
                "- 封面图：无人物/人脸/手部，调用 `generate_image_ai`（默认走免费无水印 Cloudflare Workers AI `flux-1-schnell` 并自动存入 `MEDIA_R2`）。\n",
                "- 正文排版：调用 `format_wechat_html` 生成高可读性 inline-CSS HTML。\n",
                "- 统一调用 `save_draft_job` 入队，由 `surface`（余舟）定时推入微信草稿箱；只入草稿，严禁群发或直接发布。"
            ),
        )),
        "xiaolvshu" => Some((
            "skill://jiangwei/xiaolvshu-v3",
            "My Publication · 三余 小绿书（微信图片消息）v3 规范",
            concat!(
                "# My Publication · 三余 小绿书 v3 生产规范\n\n",
                "## 1. 题材与署名红线\n",
                "- 署名：卡片页脚与配文落款统一为 **My Publication · 三余**。\n",
                "- 题材红线：**严格只做「社群 / 城市 / 人生」三域异托邦思考**，严禁把长文拆成早报摘要卡。\n\n",
                "## 2. 卡片与入队规格\n",
                "- 数量：每组固定 **5 张**（P1 封面钩子，P2–P4 逐层递进观点，P5 收束互动）。\n",
                "- 画布尺寸：**1242×1660**（3:4 竖版），版心边距 112px，暖米宣纸底 `#F7F2EB` + 深暖灰正文 `#2C2C2C` + 暖橙强调 `#E07A2F`。\n",
                "- 单卡正文 ≤ 55 汉字，精炼留白，每组允许嵌入 1 个具象数字/尺度作现实钩子。\n",
                "- 小绿书入队只收**成品图卡**（`rendered_cards` 或 `cards[].image_url`）及必填 `caption`，强制 R2 镜像持久化；统一调 `save_draft_job` 入队，严禁群发。"
            ),
        )),
        "xiaohongshu" => Some((
            "skill://jiangwei/xiaohongshu-v3",
            "小红书图文内容生产规范 v3",
            concat!(
                "# 小红书图文生产规范 v3\n\n",
                "## 1. 选题与封面钩子\n",
                "- 封面标题控制在 14–18 字，突出反常识结论 + 具象数字/人群痛点。\n",
                "- 视口尺寸：1242×1660（3:4 竖版），首图信息密度低、大字一眼可读。\n\n",
                "## 2. 内页结构（5–6 卡）\n",
                "- P1 强钩子封面 → P2 痛点共鸣 → P3–P4 可落地方法/算账拆解 → P5 避坑与反常识边界 → P6（可选）一页收藏清单。\n\n",
                "## 3. 配文与合规红线\n",
                "- 配文 200–400 字，结尾抛低门槛二选一问题；底部 5–8 个精准话题标签。\n",
                "- 严禁绝对化用语（“最”“第一”“稳赚”）、站外引流词及无授权人物肖像。\n",
                "- 小红书产物在本地置顶文件夹归档图文，默认不推微信草稿箱。"
            ),
        )),
        "pipeline" => Some((
            "skill://jiangwei/pipeline-sop-v3",
            "端到端全链路自动化 SOP（Rust 阶段 3）",
            concat!(
                "# 全链路自动化 SOP（Rust 阶段 3 · Cloudflare MCP 中枢）\n\n",
                "1. **开工引导**：调用 `start_mission` 检查 `surface`（余舟）推稿节点心跳、锁定分发开关并拉取最新规范；云端 Agent 无需再做旧版出口 IP 白名单校验。\n",
                "2. **拉取细分规范**：按需调用 `get_skill_playbook`（`longform` / `xiaolvshu` / `xiaohongshu` / `pipeline`），自动优先读取 KV 热更新版本。\n",
                "3. **先搜后写**：调用 `search_hot_topics` 获取近 7 天真实热点与具名来源。\n",
                "4. **排版与生图**：长文调用 `format_wechat_html`；无人物封面/配图调用 `generate_image_ai`（默认走免费无水印 Cloudflare Workers AI `flux-1-schnell` 并自动持久化至 `MEDIA_R2`）。\n",
                "5. **入队推稿**：统一调用 `save_draft_job` 入 Cloudflare 队列，由 `surface` 固定白名单节点定时推入微信草稿箱；小绿书只收成品图卡并强制 R2 镜像。\n",
                "6. **安全红线**：`publish_ima_note` 与 `publish_morning_brief` 默认关闭，仅在用户明确要求时调用；严禁群发或直接发表，严禁输出任何口令或密钥。"
            ),
        )),
        _ => None,
    }
}

const NO_HUMANS_SUFFIX: &str = "vibrant natural colors, cozy Chinese aesthetic, minimalist, large negative space, still life photography, pure scenery, NO HUMANS, NO PEOPLE, NO FACES, NO HANDS, NO BODY PARTS, no text, no watermark";
const DAYLIGHT_SUFFIX: &str = "warm morning sunlight";
const NIGHT_SCENE_KEYWORDS: [&str; 10] = [
    "dusk", "night", "evening", "rainy", "rain", "sunset", "twilight", "dark", "midnight", "storm",
];

#[derive(Debug, Deserialize)]
struct UpdateSkillArgs {
    channel: String,
    content: String,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SearchHotTopicsArgs {
    query: String,
    #[serde(default)]
    max_results: Option<i64>,
    #[serde(default)]
    time_range: Option<String>,
    #[serde(default)]
    provider: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FormatSection {
    #[serde(default)]
    heading: String,
    #[serde(default)]
    paragraphs: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct RawInlineImage {
    #[serde(default)]
    after_section: Option<usize>,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    caption: String,
    #[serde(default)]
    image_url: String,
}

#[derive(Debug, Clone)]
struct NormalizedInlineImage {
    idx: usize,
    after_section: usize,
    prompt: String,
    caption: String,
    image_url: String,
}

#[derive(Debug, Deserialize)]
struct FormatWechatHtmlArgs {
    title: String,
    sections: Vec<FormatSection>,
    #[serde(default)]
    digest: Option<String>,
    #[serde(default)]
    brand: Option<String>,
    #[serde(default)]
    accent: Option<String>,
    #[serde(default)]
    finance: Option<bool>,
    #[serde(default)]
    inline_images: Option<Vec<RawInlineImage>>,
}

#[derive(Debug, Deserialize)]
struct GenerateImageArgs {
    prompt: String,
    #[serde(default)]
    image_size: Option<String>,
    #[serde(default)]
    provider: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PublishImaArgs {
    title: String,
    markdown: String,
    #[serde(default)]
    folder_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PublishMorningBriefArgs {
    brief_json: Value,
}

pub(crate) fn read_env_secret_or_var(env: &Env, name: &str) -> Option<String> {
    if let Ok(sec) = env.secret(name) {
        let s = sec.to_string();
        if !s.trim().is_empty() {
            return Some(s.trim().to_string());
        }
    }
    if let Ok(var) = env.var(name) {
        let s = var.to_string();
        if !s.trim().is_empty() {
            return Some(s.trim().to_string());
        }
    }
    None
}

pub async fn update_skill_playbook(
    env: &Env,
    args: Value,
    auth: &AuthState,
) -> Result<Value, AppError> {
    if auth.mode != AuthMode::Master {
        return Err(AppError::forbidden(
            "SKILL_UPDATE_MASTER_ONLY",
            "Forbidden: update_skill_playbook requires permanent master token",
        ));
    }
    let parsed: UpdateSkillArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let channel = parsed.channel.trim();
    if !VALID_SKILL_CHANNELS.contains(&channel) {
        return Err(AppError::bad_request(
            "INVALID_CHANNEL",
            format!(
                "无效渠道: {channel}，可选: longform / xiaolvshu / xiaohongshu / pipeline"
            ),
        ));
    }
    if parsed.content.trim().is_empty() {
        return Err(AppError::bad_request("EMPTY_CONTENT", "content 不能为空"));
    }

    let kv_store = kv::get_content_hub_kv(env)?;
    let now = now_iso_utc();
    // kv-YYYYMMDDHHMM
    let compact: String = now
        .chars()
        .filter(|c| c.is_ascii_digit())
        .take(12)
        .collect();
    let version = format!("kv-{compact}");
    let note = parsed.note.unwrap_or_default();

    let record = json!({
        "channel": channel,
        "version": version,
        "note": note,
        "updated_at": now,
        "content": parsed.content,
    });
    let key = format!("skill_override:{channel}");
    let body = serde_json::to_string(&record)
        .map_err(|e| AppError::internal("JSON_ENCODE_ERROR", format!("序列化失败: {e}")))?;
    kv_store
        .put(&key, body)
        .map_err(|e| AppError::storage("KV_PUT_ERROR", format!("写入 KV 失败: {e}")))?
        .execute()
        .await
        .map_err(|e| AppError::storage("KV_PUT_ERROR", format!("写入 KV 执行失败: {e}")))?;

    Ok(json!({
        "ok": true,
        "channel": channel,
        "version": version,
        "updated_at": now,
        "message": "技能已热更新，所有接入本 MCP 的 Agent 将立即使用新版规范。",
    }))
}

pub async fn search_hot_topics(args: Value, caller_token: &str) -> Result<Value, AppError> {
    let parsed: SearchHotTopicsArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let q = parsed.query.trim();
    if q.is_empty() {
        return Err(AppError::bad_request(
            "EMPTY_QUERY",
            "query 不能为空：请给出要检索的热点关键词或问题",
        ));
    }

    let max_results = parsed.max_results.unwrap_or(5).clamp(1, 10);
    let time_range = parsed
        .time_range
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");
    let provider = parsed
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");

    let headers = Headers::new();
    headers
        .set("Content-Type", "application/json")
        .map_err(|e| AppError::internal("HEADER_ERROR", format!("{e}")))?;
    if !caller_token.trim().is_empty() {
        headers
            .set("Authorization", &format!("Bearer {}", caller_token.trim()))
            .map_err(|e| AppError::internal("HEADER_ERROR", format!("{e}")))?;
    }

    let req_body = serde_json::to_string(&json!({
        "query": q,
        "max_results": max_results,
        "time_range": time_range,
        "provider": provider,
    }))
    .unwrap_or_default();

    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_headers(headers)
        .with_body(Some(wasm_bindgen::JsValue::from_str(&req_body)));

    let req = worker::Request::new_with_init("https://api.memory-mesh.example.com/v1/search", &init)
        .map_err(|e| AppError::internal("FETCH_INIT_ERROR", format!("请求构造失败: {e}")))?;
    let mut resp = fetch_with_timeout(
        req,
        SEARCH_TIMEOUT_MS,
        "SEARCH_GATEWAY_ERROR",
        "网关请求失败",
    )
    .await?;

    let status = resp.status_code();
    let text = resp.text().await.unwrap_or_default();
    let data: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
    if !(200..300).contains(&status) {
        let msg = data
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|v| v.as_str())
            .or_else(|| data.get("message").and_then(|v| v.as_str()))
            .unwrap_or("未知错误");
        return Err(AppError::internal(
            "SEARCH_GATEWAY_HTTP_ERROR",
            format!("网关搜索失败 HTTP {status}：{msg}"),
        ));
    }

    Ok(json!({
        "ok": true,
        "query": data.get("query").and_then(|v| v.as_str()).unwrap_or(q),
        "lang": data.get("lang").cloned().unwrap_or(Value::Null),
        "provider": data.get("provider").cloned().unwrap_or(Value::Null),
        "time_range": data.get("time_range").cloned().unwrap_or(Value::Null),
        "cached": data.get("cached").and_then(|v| v.as_bool()).unwrap_or(false),
        "fetched_at": data.get("fetched_at").cloned().unwrap_or(Value::Null),
        "results": data.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default(),
    }))
}

pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub fn count_hanzi(text: &str) -> usize {
    text.chars()
        .filter(|&c| ('\u{4e00}'..='\u{9fff}').contains(&c))
        .count()
}

fn contains_ascii_word(haystack_lower: &str, word_lower: &str) -> bool {
    let bytes = haystack_lower.as_bytes();
    let wlen = word_lower.len();
    let mut start = 0;
    while let Some(pos) = haystack_lower[start..].find(word_lower) {
        let abs = start + pos;
        let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric() && bytes[abs - 1] != b'_';
        let after_idx = abs + wlen;
        let after_ok = after_idx >= bytes.len()
            || (!bytes[after_idx].is_ascii_alphanumeric() && bytes[after_idx] != b'_');
        if before_ok && after_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

fn has_prompt_colon(plain_text: &str) -> bool {
    let lower = plain_text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut start = 0;
    while let Some(pos) = lower[start..].find("prompt") {
        let abs = start + pos;
        let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric() && bytes[abs - 1] != b'_';
        if before_ok {
            let rest = &lower[abs + 6..];
            if rest.trim_start().starts_with(':') {
                return true;
            }
        }
        start = abs + 1;
    }
    false
}

fn has_bushi_ershi(plain_text: &str) -> bool {
    let mut search_from = 0;
    while let Some(pos) = plain_text[search_from..].find("不是") {
        let after = &plain_text[search_from + pos + "不是".len()..];
        let window: String = after.chars().take(20).collect();
        if let Some(er_pos) = window.find("而是") {
            let char_dist = window[..er_pos].chars().count();
            if (1..=18).contains(&char_dist) {
                return true;
            }
        }
        search_from += pos + "不是".len();
    }
    false
}

fn run_content_guard(title: &str, plain_text: &str, channel: &str) -> Value {
    let mut issues: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    if title.trim().is_empty() {
        issues.push("缺少标题".to_string());
    }
    let title_len = title.chars().count();
    if channel == "longform" && title_len > 26 {
        warnings.push(format!(
            "标题长度 {title_len} 字，超出内部 26 字建议上限（微信接口上限 64 字）"
        ));
    }
    if plain_text.lines().any(|l| l.starts_with("# ")) {
        issues.push("正文中残留一级标题 '# '，请移除".to_string());
    }

    let lower = plain_text.to_ascii_lowercase();
    if lower.contains("negative prompt") {
        issues.push("正文命中生产痕迹词: Negative prompt".to_string());
    }
    if lower.contains("negative_prompt") {
        issues.push("正文命中生产痕迹词: negative_prompt".to_string());
    }
    if has_prompt_colon(plain_text) {
        issues.push("正文命中生产痕迹词: \\bprompt\\s*:".to_string());
    }
    if plain_text.contains("生图提示") {
        issues.push("正文命中生产痕迹词: 生图提示".to_string());
    }
    if plain_text.contains("生成提示词") {
        issues.push("正文命中生产痕迹词: 生成提示词".to_string());
    }
    for (kw, label) in [
        ("sdxl", "\\bSDXL\\b"),
        ("flux", "\\bFLUX\\b"),
        ("kolors", "\\bKolors\\b"),
        ("gemini", "\\bGemini\\b"),
        ("openai", "\\bOpenAI\\b"),
    ] {
        if contains_ascii_word(&lower, kw) {
            issues.push(format!("正文命中生产痕迹词: {label}"));
        }
    }
    if lower.contains("z-image") {
        issues.push("正文命中生产痕迹词: Z-Image(-Turbo)?".to_string());
    }

    for cliché in ["总而言之", "值得注意的是", "系统会晃"] {
        if plain_text.contains(cliché) {
            warnings.push(format!("正文命中去AI语感警戒词: {cliché}"));
        }
    }
    if has_bushi_ershi(plain_text) {
        warnings.push("正文命中去AI语感警戒词: 不是.{1,18}而是".to_string());
    }

    let char_count = plain_text.chars().count();
    if channel == "longform" && char_count < 1200 {
        warnings.push(format!(
            "正文仅 {char_count} 字，低于常规 1800-2400 字建议区间"
        ));
    }

    json!({
        "ok": issues.is_empty(),
        "charCount": char_count,
        "titleLength": title_len,
        "issues": issues,
        "warnings": warnings,
        "hanziCount": count_hanzi(plain_text),
    })
}

/// 未配置 `DEFAULT_LONGFORM_BRAND` 且调用方未传 `brand` 时的回退署名，
/// 与原版写死值逐字节一致，保证未配置站点输出不变。
pub(crate) const DEFAULT_FALLBACK_LONGFORM_BRAND: &str = "My Publication · 独立观察";

pub fn format_wechat_html(env: &Env, args: Value) -> Result<Value, AppError> {
    let default_brand = read_env_secret_or_var(env, "DEFAULT_LONGFORM_BRAND");
    // ELDERLY_PROFILE=1 时启用老年排版档（大字号/高对比/宽行距，accent 缺省改暖橙）；
    // 未配或不为 1 时纯函数内的样式常量与原写死值逐一相等，输出与原版逐字节一致。
    let elderly = read_env_secret_or_var(env, "ELDERLY_PROFILE")
        .map(|v| v == "1")
        .unwrap_or(false);
    format_wechat_html_with_options(args, default_brand.as_deref(), elderly)
}

/// 纯函数版排版（不读 Env，宿主机单测可直接逐字节比对）。
/// `default_longform_brand` 为 None/空白时回退 [`DEFAULT_FALLBACK_LONGFORM_BRAND`]；
/// `brand`/`accent` 入参先 trim 归一；`elderly_profile` 控制老年排版档开关。
pub fn format_wechat_html_with_options(
    args: Value,
    default_longform_brand: Option<&str>,
    elderly_profile: bool,
) -> Result<Value, AppError> {
    let parsed: FormatWechatHtmlArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let default_brand = default_longform_brand
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_FALLBACK_LONGFORM_BRAND);
    let brand = parsed
        .brand
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_brand)
        .to_string();
    let elderly = elderly_profile;
    let default_accent = if elderly { "#C75B21" } else { "#7F5B3A" };
    let accent = parsed
        .accent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_accent)
        .to_string();
    let (base_fs, base_lh, base_color, base_ls) = if elderly {
        ("19px", "2.0", "#1a1a1a", "0.05em")
    } else {
        ("16px", "1.82", "#2c2c2c", "0.03em")
    };
    let (digest_fs, digest_color) = if elderly {
        ("16px", "#45403A")
    } else {
        ("14px", "#5c554c")
    };
    let (h2_fs, h2_lh) = if elderly {
        ("20px", "1.5")
    } else {
        ("17px", "1.45")
    };
    let p_margin_bottom = if elderly { "22px" } else { "18px" };
    let (sig_fs, sig_color) = if elderly {
        ("15px", "#5c554c")
    } else {
        ("13px", "#8c847a")
    };
    let digest = parsed.digest.unwrap_or_default();
    let finance = parsed.finance.unwrap_or(false);

    // 1. Plain text for guard (before signature dedup, matching JS behavior)
    let plain_text = parsed
        .sections
        .iter()
        .map(|s| s.paragraphs.join("\n"))
        .collect::<Vec<_>>()
        .join("\n");
    let guard = run_content_guard(&parsed.title, &plain_text, "longform");

    // 2. Signature dedup loop
    let mut sections: Vec<(String, Vec<String>)> = parsed
        .sections
        .into_iter()
        .map(|s| (s.heading, s.paragraphs))
        .collect();

    // brand 为空时跳过去重，避免误删末尾空段落（防御性保护；正常路径 brand 有回退常量兜底）
    let dedup_enabled = !brand.is_empty();
    for sec in sections.iter_mut().rev() {
        let paras = &mut sec.1;
        let mut changed = true;
        while changed && dedup_enabled && !paras.is_empty() {
            changed = false;
            if let Some(last) = paras.last().cloned() {
                let last_trimmed = last.trim();
                let suffix = format!("\n{brand}");
                if last_trimmed == brand {
                    paras.pop();
                    changed = true;
                } else if last_trimmed.ends_with(&suffix) {
                    let cut = &last_trimmed[..last_trimmed.len() - brand.len()];
                    if let Some(slot) = paras.last_mut() {
                        *slot = cut.trim_end().to_string();
                    }
                    changed = true;
                }
            }
        }
        if !paras.is_empty() || !sec.0.is_empty() {
            break;
        }
    }
    sections.retain(|(h, p)| !p.is_empty() || !h.is_empty());

    // 3. Normalize inline images
    let normalized_images: Vec<NormalizedInlineImage> = parsed
        .inline_images
        .unwrap_or_default()
        .into_iter()
        .enumerate()
        .map(|(idx, img)| NormalizedInlineImage {
            idx,
            after_section: img.after_section.unwrap_or(idx),
            prompt: img.prompt,
            caption: img.caption,
            image_url: img.image_url,
        })
        .collect();

    let mut inline_map: HashMap<usize, Vec<&NormalizedInlineImage>> = HashMap::new();
    for img in &normalized_images {
        inline_map.entry(img.after_section).or_default().push(img);
    }

    // 4. Assemble HTML byte-for-byte identical to src/renderers.js
    let mut parts: Vec<String> = Vec::new();
    parts.push(format!(
        "<section style=\"font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;font-size:{base_fs};line-height:{base_lh};color:{base_color};letter-spacing:{base_ls};padding:4px 2px;\">"
    ));

    if !digest.is_empty() {
        let esc_accent = escape_html(&accent);
        let esc_digest = escape_html(&digest);
        parts.push(format!(
            "<section style=\"margin:0 0 24px 0;padding:14px 16px;background-color:#f8f5ef;border-left:3px solid {esc_accent};border-radius:4px;font-size:{digest_fs};line-height:1.7;color:{digest_color};\"><span style=\"font-weight:700;color:{esc_accent};\">导读｜</span>{esc_digest}</section>"
        ));
    }

    let mut rendered_idx: HashSet<usize> = HashSet::new();
    for (s_idx, (heading, paragraphs)) in sections.iter().enumerate() {
        if !heading.is_empty() {
            parts.push(format!(
                "<h2 style=\"margin:30px 0 16px 0;padding-left:11px;border-left:4px solid {};font-size:{h2_fs};font-weight:700;line-height:{h2_lh};color:#1f2933;\">{}</h2>",
                escape_html(&accent),
                escape_html(heading)
            ));
        }
        for p in paragraphs {
            parts.push(format!(
                "<p style=\"margin:0 0 {p_margin_bottom} 0;text-align:justify;\">{}</p>",
                escape_html(p)
            ));
        }
        if let Some(attached) = inline_map.get(&s_idx) {
            for img in attached {
                rendered_idx.insert(img.idx);
                parts.push(format!(
                    "<!-- INLINE_IMAGE_{} caption=\"{}\" -->",
                    img.idx,
                    escape_html(&img.caption)
                ));
            }
        }
    }

    for img in &normalized_images {
        if !rendered_idx.contains(&img.idx) {
            parts.push(format!(
                "<!-- INLINE_IMAGE_{} caption=\"{}\" -->",
                img.idx,
                escape_html(&img.caption)
            ));
        }
    }

    let disclaimer = if finance {
        "<p style=\"margin:0;\">声明：本文基于公开披露数据与独立分析撰写，仅供信息交流与思考参考，不构成任何投资或交易建议。</p>"
    } else {
        ""
    };
    parts.push(format!(
        "<section style=\"margin-top:32px;padding-top:16px;border-top:1px solid #e8e1d5;font-size:{sig_fs};line-height:1.7;color:{sig_color};\"><p style=\"margin:0 0 6px 0;\"><strong style=\"color:{};\">{}</strong></p>{}</section></section>",
        escape_html(&accent),
        escape_html(&brand),
        disclaimer
    ));

    let html = parts.join("");
    let inline_json: Vec<Value> = normalized_images
        .into_iter()
        .map(|img| {
            json!({
                "idx": img.idx,
                "after_section": img.after_section,
                "prompt": img.prompt,
                "caption": img.caption,
                "image_url": img.image_url,
            })
        })
        .collect();

    Ok(json!({
        "guard": guard,
        "html": html,
        "inline_images": inline_json,
    }))
}

const CF_FLUX_SCHNELL_MODEL: &str = "@cf/black-forest-labs/flux-1-schnell";

#[derive(serde::Serialize)]
struct FluxSchnellInput<'a> {
    prompt: &'a str,
    steps: u8,
}

#[derive(Deserialize)]
struct FluxSchnellOutput {
    image: Option<String>,
}

async fn generate_image_workers_ai(
    env: &Env,
    safe_prompt: &str,
    width: i64,
    height: i64,
) -> Result<Value, AppError> {
    let ai = env
        .ai("AI")
        .map_err(|e| AppError::internal("CF_AI_NOT_BOUND", format!("Workers AI 未绑定: {e}")))?;

    let out: FluxSchnellOutput = ai
        .run(
            CF_FLUX_SCHNELL_MODEL,
            FluxSchnellInput {
                prompt: safe_prompt,
                steps: 4,
            },
        )
        .await
        .map_err(|e| {
            AppError::internal(
                "CF_AI_FAILED",
                format!("Cloudflare Workers AI 生图失败: {}", redact_secrets(&e.to_string())),
            )
        })?;

    let b64 = out
        .image
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::internal(
                "CF_AI_EMPTY_IMAGE",
                "Cloudflare Workers AI 未返回 image 数据",
            )
        })?;

    let (mime, ext, bytes) =
        crate::storage::r2::decode_data_image_uri(&format!("data:image/jpeg;base64,{b64}"))?;
    let bucket = crate::storage::r2::get_media_r2(env)?;

    let ts = js_sys::Date::now().floor() as u64;
    let rand = (js_sys::Math::random() * 1_000_000.0).floor() as u64;
    let key = format!("images/ai/{ts}_{rand}.{ext}");

    let mut meta = worker::HttpMetadata::default();
    meta.content_type = Some(mime);
    meta.cache_control = Some("public, max-age=31536000, immutable".to_string());

    bucket
        .put(&key, bytes)
        .http_metadata(meta)
        .execute()
        .await
        .map_err(|e| AppError::storage("R2_PUT_FAILED", format!("写入 R2 失败: {e}")))?;

    let public_base = read_env_secret_or_var(env, "PUBLIC_BASE_URL")
        .unwrap_or_else(|| "https://old.memory-mesh.example.com".to_string());
    let public_base = public_base.trim_end_matches('/');
    let image_url = format!("{public_base}/img/{key}");

    Ok(json!({
        "ok": true,
        "provider": "cloudflare_workers_ai_flux_schnell",
        "model": CF_FLUX_SCHNELL_MODEL,
        "image_url": image_url,
        "width": width,
        "height": height,
        "prompt_used": safe_prompt,
    }))
}

pub async fn generate_image_ai(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: GenerateImageArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let prompt = parsed.prompt.trim();
    if prompt.is_empty() {
        return Err(AppError::bad_request("EMPTY_PROMPT", "prompt 不能为空"));
    }

    let lower_prompt = prompt.to_ascii_lowercase();
    let is_night = NIGHT_SCENE_KEYWORDS.iter().any(|k| lower_prompt.contains(k));
    let light_part = if is_night { "" } else { DAYLIGHT_SUFFIX };
    let safe_prompt = if light_part.is_empty() {
        format!("{prompt}, {NO_HUMANS_SUFFIX}")
    } else {
        format!("{prompt}, {light_part}, {NO_HUMANS_SUFFIX}")
    };

    let size_str = parsed.image_size.as_deref().unwrap_or("1024x1024");
    let mut size_parts = size_str.split('x');
    let width = size_parts
        .next()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(1024)
        .clamp(512, 1536);
    let height = size_parts
        .next()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(576)
        .clamp(512, 1660);

    let provider = parsed
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");

    if provider == "free" {
        let seed = (js_sys::Math::random() * 999_999.0).floor() as u64;
        let encoded: String = form_urlencoded::byte_serialize(safe_prompt.as_bytes()).collect();
        let free_url = format!(
            "https://image.pollinations.ai/prompt/{encoded}?model=flux&width={width}&height={height}&seed={seed}&nologo=true"
        );
        return Ok(json!({
            "ok": true,
            "provider": "pollinations_free_flux",
            "model": "flux (free)",
            "image_url": free_url,
            "width": width,
            "height": height,
            "prompt_used": safe_prompt,
            "watermark_warning": "免费通道图片右下角可能带有 pollinations.ai 水印，发布前请确认。",
        }));
    }

    if provider != "auto" && provider != "paid" && provider != "cf" && provider != "workers_ai" {
        return Err(AppError::bad_request(
            "INVALID_PROVIDER",
            format!("不支持的 provider: {provider}（可选：auto / cf / paid / free）"),
        ));
    }

    // Default `auto` (and explicit `cf`/`workers_ai`) uses free watermark-free Cloudflare Workers AI first.
    if provider == "cf" || provider == "workers_ai" {
        return generate_image_workers_ai(env, &safe_prompt, width, height).await;
    }

    if provider == "auto" && env.ai("AI").is_ok() {
        match generate_image_workers_ai(env, &safe_prompt, width, height).await {
            Ok(out) => return Ok(out),
            Err(cf_err) => {
                // Fall through to SiliconFlow if configured; otherwise return CF error.
                if read_env_secret_or_var(env, "SILICONFLOW_API_KEY").is_none() {
                    return Err(cf_err);
                }
            }
        }
    }

    // DEC-04: Never silently degrade to watermarked Pollinations when SiliconFlow is missing or fails
    let sf_key = match read_env_secret_or_var(env, "SILICONFLOW_API_KEY") {
        Some(k) => k,
        None => {
            if env.ai("AI").is_ok() {
                return generate_image_workers_ai(env, &safe_prompt, width, height).await;
            }
            return Err(AppError::bad_request(
                "SILICONFLOW_KEY_MISSING",
                "未配置 SILICONFLOW_API_KEY 且未绑定 Workers AI（如需强制免费通道请显式传 provider=\"free\"）",
            ));
        }
    };

    let chain: Vec<(&str, i32, &str)> = if provider == "paid" {
        vec![
            ("Tongyi-MAI/Z-Image-Turbo", 9, "siliconflow_zimage"),
            ("Kwai-Kolors/Kolors", 25, "siliconflow_kolors"),
        ]
    } else {
        vec![("Kwai-Kolors/Kolors", 25, "siliconflow_kolors")]
    };

    let mut paid_model_error: Option<Value> = None;
    let mut last_error_msg = String::new();

    for (idx, (model, steps, prov_name)) in chain.iter().enumerate() {
        let headers = Headers::new();
        headers
            .set("Authorization", &format!("Bearer {sf_key}"))
            .map_err(|e| AppError::internal("HEADER_ERROR", format!("{e}")))?;
        headers
            .set("Content-Type", "application/json")
            .map_err(|e| AppError::internal("HEADER_ERROR", format!("{e}")))?;

        let body = serde_json::to_string(&json!({
            "model": model,
            "prompt": safe_prompt,
            "image_size": format!("{width}x{height}"),
            "num_inference_steps": steps,
        }))
        .unwrap_or_default();

        let mut init = RequestInit::new();
        init.with_method(Method::Post)
            .with_headers(headers)
            .with_body(Some(wasm_bindgen::JsValue::from_str(&body)));

        let req = worker::Request::new_with_init(
            "https://api.siliconflow.cn/v1/images/generations",
            &init,
        )
        .map_err(|e| AppError::internal("FETCH_INIT_ERROR", format!("{e}")))?;

        match fetch_with_timeout(
            req,
            IMAGE_GEN_TIMEOUT_MS,
            "SILICONFLOW_FETCH_ERROR",
            "硅基流动请求失败",
        )
        .await
        {
            Ok(mut resp) => {
                let status = resp.status_code();
                if status == 401 {
                    return Err(AppError::internal(
                        "SILICONFLOW_AUTH_FAILED",
                        format!(
                            "硅基流动鉴权失败（HTTP {status}）。请检查 Worker 的 SILICONFLOW_API_KEY。"
                        ),
                    ));
                }
                let text = resp.text().await.unwrap_or_default();
                let data: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
                let url = data
                    .get("images")
                    .and_then(|v| v.get(0))
                    .and_then(|v| v.get("url"))
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        data.get("data")
                            .and_then(|v| v.get(0))
                            .and_then(|v| v.get("url"))
                            .and_then(|v| v.as_str())
                    });

                if (200..300).contains(&status) {
                    if let Some(u) = url {
                        let mut out = json!({
                            "ok": true,
                            "provider": prov_name,
                            "model": model,
                            "image_url": u,
                            "prompt_used": safe_prompt,
                        });
                        if let Some(ref pe) = paid_model_error {
                            if let Some(obj) = out.as_object_mut() {
                                obj.insert("paid_model_error".to_string(), pe.clone());
                                obj.insert(
                                    "note".to_string(),
                                    Value::String(
                                        "付费模型 Z-Image-Turbo 调用失败，已降级到免费 Kolors。"
                                            .to_string(),
                                    ),
                                );
                            }
                        }
                        return Ok(out);
                    }
                }
                let detail = data
                    .get("message")
                    .or_else(|| data.get("error").and_then(|e| e.get("message")))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("HTTP {status}"));
                let detail = redact_secrets(&detail);
                let err_val = json!({
                    "http_status": status,
                    "message": detail.chars().take(200).collect::<String>(),
                });
                if idx == 0 && provider == "paid" {
                    paid_model_error = Some(err_val);
                }
                last_error_msg = detail;
            }
            Err(e) => {
                let detail = e.message().to_string();
                if idx == 0 && provider == "paid" {
                    paid_model_error = Some(json!({ "http_status": Value::Null, "message": detail }));
                }
                last_error_msg = detail;
            }
        }
    }

    // If SiliconFlow failed (e.g. 402 insufficient balance), gracefully fall back to watermark-free Cloudflare Workers AI.
    if env.ai("AI").is_ok() {
        if let Ok(mut cf_out) = generate_image_workers_ai(env, &safe_prompt, width, height).await {
            if let Some(obj) = cf_out.as_object_mut() {
                obj.insert(
                    "fallback_from".to_string(),
                    Value::String(format!("siliconflow ({last_error_msg})")),
                );
                obj.insert(
                    "note".to_string(),
                    Value::String(
                        "硅基流动调用失败，已自动降级至 Cloudflare Workers AI 免费无水印通道（flux-1-schnell）。"
                            .to_string(),
                    ),
                );
            }
            return Ok(cf_out);
        }
    }

    Err(AppError::internal(
        "SILICONFLOW_FAILED",
        format!("硅基流动生图失败（已禁止静默降级至 Pollinations）：{last_error_msg}"),
    ))
}

pub async fn publish_ima_note(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: PublishImaArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let client_id = read_env_secret_or_var(env, "IMA_CLIENT_ID").ok_or_else(|| {
        AppError::bad_request("IMA_NOT_CONFIGURED", "IMA_CLIENT_ID / IMA_API_KEY 未配置。")
    })?;
    let api_key = read_env_secret_or_var(env, "IMA_API_KEY").ok_or_else(|| {
        AppError::bad_request("IMA_NOT_CONFIGURED", "IMA_CLIENT_ID / IMA_API_KEY 未配置。")
    })?;

    let target_folder = parsed
        .folder_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| read_env_secret_or_var(env, "IMA_FOLDER_ID"))
        .unwrap_or_else(|| "folder78619cc0edcae5da".to_string());

    let content = if parsed.markdown.trim_start().starts_with("# ") {
        parsed.markdown
    } else {
        format!("# {}\n\n{}", parsed.title, parsed.markdown)
    };

    let headers = Headers::new();
    headers
        .set("ima-openapi-clientid", &client_id)
        .map_err(|e| AppError::internal("HEADER_ERROR", format!("{e}")))?;
    headers
        .set("ima-openapi-apikey", &api_key)
        .map_err(|e| AppError::internal("HEADER_ERROR", format!("{e}")))?;
    headers
        .set("Content-Type", "application/json")
        .map_err(|e| AppError::internal("HEADER_ERROR", format!("{e}")))?;

    let body = serde_json::to_string(&json!({
        "content_format": 1,
        "content": content,
        "folder_id": target_folder,
    }))
    .unwrap_or_default();

    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_headers(headers)
        .with_body(Some(wasm_bindgen::JsValue::from_str(&body)));

    let req = worker::Request::new_with_init("https://ima.qq.com/openapi/note/v1/import_doc", &init)
        .map_err(|e| AppError::internal("FETCH_INIT_ERROR", format!("{e}")))?;
    let mut resp = fetch_with_timeout(req, IMA_TIMEOUT_MS, "IMA_FETCH_ERROR", "IMA 请求失败").await?;

    let text = resp.text().await.unwrap_or_default();
    let data: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
    let code = data.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
    let doc_id = data
        .get("data")
        .and_then(|d| d.get("doc_id").or_else(|| d.get("note_id")))
        .cloned()
        .unwrap_or(Value::Null);

    Ok(json!({
        "ok": code == 0,
        "doc_id": doc_id,
        "raw": data,
    }))
}

pub async fn publish_morning_brief(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: PublishMorningBriefArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;

    let token = read_env_secret_or_var(env, "MORNING_BRIEF_TOKEN").ok_or_else(|| {
        AppError::bad_request(
            "MORNING_BRIEF_NOT_CONFIGURED",
            "MORNING_BRIEF_TOKEN 未在 Cloudflare Secrets 配置。",
        )
    })?;
    let site_url = read_env_secret_or_var(env, "MORNING_BRIEF_URL")
        .unwrap_or_else(|| "https://n.memory-mesh.example.com".to_string());
    let clean_url = site_url.trim_end_matches('/');

    let headers = Headers::new();
    headers
        .set("Authorization", &format!("Bearer {token}"))
        .map_err(|e| AppError::internal("HEADER_ERROR", format!("{e}")))?;
    headers
        .set("Content-Type", "application/json; charset=utf-8")
        .map_err(|e| AppError::internal("HEADER_ERROR", format!("{e}")))?;

    let body = serde_json::to_string(&parsed.brief_json).unwrap_or_else(|_| "{}".to_string());
    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_headers(headers)
        .with_body(Some(wasm_bindgen::JsValue::from_str(&body)));

    let req = worker::Request::new_with_init(&format!("{clean_url}/api/publish"), &init)
        .map_err(|e| AppError::internal("FETCH_INIT_ERROR", format!("{e}")))?;
    let mut resp = fetch_with_timeout(
        req,
        MORNING_BRIEF_TIMEOUT_MS,
        "MORNING_BRIEF_FETCH_ERROR",
        "早报请求失败",
    )
    .await?;

    let status = resp.status_code();
    let text = resp.text().await.unwrap_or_default();
    let data: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));

    Ok(json!({
        "ok": (200..300).contains(&status),
        "site_url": format!("{clean_url}/"),
        "raw": data,
    }))
}

pub async fn get_skill_playbook(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: GetSkillArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;
    let channel = parsed.channel.trim();
    let Some((uri, name, default_content)) = builtin_skill_playbook(channel) else {
        return Err(AppError::bad_request(
            "INVALID_CHANNEL",
            format!("无效渠道: {channel}，可选: longform / xiaolvshu / xiaohongshu / pipeline"),
        ));
    };

    if let Ok(kv_store) = kv::get_content_hub_kv(env) {
        let key = format!("skill_override:{channel}");
        if let Ok(Some(raw)) = kv_store.get(&key).text().await {
            if let Ok(ov) = serde_json::from_str::<Value>(&raw) {
                if let Some(content) = ov.get("content").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    return Ok(json!({
                        "ok": true,
                        "channel": channel,
                        "uri": uri,
                        "name": name,
                        "version": ov.get("version").and_then(|v| v.as_str()).unwrap_or("kv-custom"),
                        "updated_at": ov.get("updated_at").cloned().unwrap_or(Value::Null),
                        "note": ov.get("note").and_then(|v| v.as_str()).unwrap_or(""),
                        "content": content,
                        "source": "kv_hot_update",
                    }));
                }
            }
        }
    }

    Ok(json!({
        "ok": true,
        "channel": channel,
        "uri": uri,
        "name": name,
        "version": "v3.0-rust-builtin",
        "updated_at": Value::Null,
        "note": "",
        "content": default_content,
        "source": "builtin",
    }))
}

pub async fn start_mission(env: &Env, args: Value) -> Result<Value, AppError> {
    let parsed: StartMissionArgs = serde_json::from_value(args)
        .map_err(|e| AppError::bad_request("INVALID_PARAMS", format!("参数格式错误: {e}")))?;
    let channel = parsed.channel.trim();
    if !matches!(channel, "longform" | "xiaolvshu" | "xiaohongshu" | "all") {
        return Err(AppError::bad_request(
            "INVALID_CHANNEL",
            format!("无效渠道: {channel}，可选: longform / xiaolvshu / xiaohongshu / all"),
        ));
    }

    let agent_name = parsed
        .agent_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("remote-agent");
    let skill_channel = if channel == "all" { "pipeline" } else { channel };
    let publisher_node = crate::tools::ops::get_publisher_node_health(env, "surface").await;
    let skill = get_skill_playbook(env, json!({ "channel": skill_channel })).await?;

    let is_all = channel == "all";
    let is_xhs = channel == "xiaohongshu";
    let push_wechat_draft = if is_all {
        true
    } else if is_xhs {
        false
    } else {
        parsed.push_wechat_draft.unwrap_or(true)
    };
    let push_ima = parsed.push_ima.unwrap_or(false);
    let push_morning_brief = parsed.push_morning_brief.unwrap_or(false);
    let switches = json!({
        "push_wechat_draft": push_wechat_draft,
        "push_ima": push_ima,
        "push_morning_brief": push_morning_brief,
        "save_xhs_local_pinned_folder": is_all || is_xhs,
    });

    let mut steps = vec![
        "1. 根据返回的 playbook 规范，先调用 search_hot_topics 检索近 7 天真实热点与具名来源（无需检查云端出口 IP 白名单）。".to_string(),
    ];
    if channel == "longform" || is_all {
        steps.push("2. [长文] 调用 format_wechat_html 排版预检，调用 generate_image_ai 生成无人物封面图（默认免费 Workers AI flux-1-schnell + R2），调用 save_draft_job 入队。".to_string());
    }
    if channel == "xiaolvshu" || is_all {
        steps.push("2. [小绿书] 按社群/城市/人生三域制作 5 张 1242x1660 成品图卡，附必填 caption 调用 save_draft_job 入队（强制 R2 镜像）。".to_string());
    }
    if is_xhs || is_all {
        steps.push("2. [小红书] 产出 5-6 张 1242x1660 竖版图卡与配文，归档至本地置顶文件夹。".to_string());
    }
    if push_wechat_draft {
        steps.push("3. [已开启] 调用 save_draft_job 存入队列（status=pending），由 surface（余舟）固定白名单节点定时推入微信草稿箱（只入草稿，严禁群发）。".to_string());
    }
    if push_ima {
        steps.push("4. [已开启] 调用 publish_ima_note 同步写入 IMA 笔记本。".to_string());
    } else {
        steps.push("红线：本次未开启 IMA，禁止调用 publish_ima_note。".to_string());
    }
    if push_morning_brief {
        steps.push("5. [已开启] 调用 publish_morning_brief 发布公开早报至 n.memory-mesh.example.com。".to_string());
    } else {
        steps.push("红线：本次未开启早报站，禁止调用 publish_morning_brief。".to_string());
    }
    if publisher_node.get("online").and_then(|v| v.as_bool()) != Some(true) {
        steps.push("提示：当前 surface（余舟）推稿节点暂未在线心跳，但仍应照常完成创作并调用 save_draft_job 入队，待节点上线后会自动补推。".to_string());
    }

    Ok(json!({
        "ok": true,
        "action": "PROCEED_AND_QUEUE_FOR_YUZHOU",
        "publish_mode": "yuzhou_local_timer",
        "agent_name": agent_name,
        "channel": channel,
        "publisher_node": publisher_node,
        "switches": switches,
        "skill_version": skill.get("version").cloned().unwrap_or(Value::Null),
        "skill_source": skill.get("source").cloned().unwrap_or(Value::Null),
        "playbook": skill.get("content").cloned().unwrap_or(Value::Null),
        "execution_steps": steps,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_skill_playbooks_cover_all_channels_without_retired_tools() {
        for ch in VALID_SKILL_CHANNELS {
            let (uri, name, content) = builtin_skill_playbook(ch).expect("channel must exist");
            assert!(uri.starts_with("skill://jiangwei/"));
            assert!(!name.is_empty());
            assert!(content.chars().count() > 150, "channel {ch} playbook too short");
            assert!(!content.contains("preflight_check_whitelist"));
            assert!(!content.contains("render_cards_svg"));
        }
        assert!(builtin_skill_playbook("unknown").is_none());
    }

    #[test]
    fn content_guard_checks_leaks_and_1200_floor() {
        let g1 = run_content_guard("短标题", "正文包含 Kolors 生图痕迹", "longform");
        assert_eq!(g1["ok"], false);
        assert!(g1["issues"].as_array().unwrap().iter().any(|x| x.as_str().unwrap().contains("Kolors")));

        let long_body = "这是一段干净的正文测试。".repeat(120); // > 1200 chars
        let g2 = run_content_guard("正常长度的标题测试", &long_body, "longform");
        assert_eq!(g2["ok"], true);
        assert!(g2["warnings"].as_array().unwrap().is_empty());
        assert!(g2["hanziCount"].as_u64().unwrap() >= 1200);
    }

    #[test]
    fn format_wechat_html_dedups_signature_and_keeps_inline_placeholders() {
        // 真实渲染逐字节比对：未配 DEFAULT_LONGFORM_BRAND、未开老年档时，
        // 输出必须与原版写死样式/回退署名完全一致
        // （含导读、H2、内嵌图占位符、财经声明与签名去重）。
        let args = json!({
            "title": "测试标题",
            "digest": "这是导读 <摘要>",
            "finance": true,
            "sections": [
                { "heading": "第一章", "paragraphs": ["第一段 & <测试>"] },
                { "heading": "", "paragraphs": ["第二段正文\nMy Publication · 独立观察", "My Publication · 独立观察"] }
            ],
            "inline_images": [
                { "after_section": 0, "prompt": "山间清晨", "caption": "图一", "image_url": "https://example.com/a.jpg" }
            ]
        });
        let out = format_wechat_html_with_options(args, None, false).unwrap();
        let html = out["html"].as_str().unwrap();
        let expected = concat!(
            "<section style=\"font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;font-size:16px;line-height:1.82;color:#2c2c2c;letter-spacing:0.03em;padding:4px 2px;\">",
            "<section style=\"margin:0 0 24px 0;padding:14px 16px;background-color:#f8f5ef;border-left:3px solid #7F5B3A;border-radius:4px;font-size:14px;line-height:1.7;color:#5c554c;\"><span style=\"font-weight:700;color:#7F5B3A;\">导读｜</span>这是导读 &lt;摘要&gt;</section>",
            "<h2 style=\"margin:30px 0 16px 0;padding-left:11px;border-left:4px solid #7F5B3A;font-size:17px;font-weight:700;line-height:1.45;color:#1f2933;\">第一章</h2>",
            "<p style=\"margin:0 0 18px 0;text-align:justify;\">第一段 &amp; &lt;测试&gt;</p>",
            "<!-- INLINE_IMAGE_0 caption=\"图一\" -->",
            "<p style=\"margin:0 0 18px 0;text-align:justify;\">第二段正文</p>",
            "<section style=\"margin-top:32px;padding-top:16px;border-top:1px solid #e8e1d5;font-size:13px;line-height:1.7;color:#8c847a;\"><p style=\"margin:0 0 6px 0;\"><strong style=\"color:#7F5B3A;\">My Publication · 独立观察</strong></p><p style=\"margin:0;\">声明：本文基于公开披露数据与独立分析撰写，仅供信息交流与思考参考，不构成任何投资或交易建议。</p></section></section>"
        );
        assert_eq!(html, expected);
        // 内嵌图占位符对应的元数据原样保留
        assert_eq!(out["inline_images"][0]["idx"], 0);
        assert_eq!(out["inline_images"][0]["caption"], "图一");
        assert_eq!(escape_html("a & b < c > \"d\" 'e'"), "a &amp; b &lt; c &gt; &quot;d&quot; &#39;e&#39;");
    }

    #[test]
    fn format_wechat_html_elderly_profile_uses_large_type_and_custom_brand() {
        // ELDERLY_PROFILE=1 + 自定义品牌：老年样式组（正文/导读/H2/段距/署名/accent）生效，
        // 署名用配置品牌，输出不含默认站品牌字面量。
        let args = json!({
            "title": "阳台种菜小窍门",
            "digest": "给阳台党的大字版导读",
            "sections": [
                { "heading": "选盆", "paragraphs": ["正文一段。"] }
            ]
        });
        let out = format_wechat_html_with_options(args, Some("一生平凡世代安康"), true).unwrap();
        let html = out["html"].as_str().unwrap();
        assert!(html.contains("font-size:19px;line-height:2.0;color:#1a1a1a;letter-spacing:0.05em"));
        assert!(html.contains("font-size:16px;line-height:1.7;color:#45403A")); // 导读
        assert!(html.contains("font-size:20px;font-weight:700;line-height:1.5")); // H2
        assert!(html.contains("<p style=\"margin:0 0 22px 0;text-align:justify;\">正文一段。</p>"));
        assert!(html.contains("font-size:15px;line-height:1.7;color:#5c554c")); // 署名区
        assert!(html.contains("<strong style=\"color:#C75B21;\">一生平凡世代安康</strong>"));
        assert!(!html.contains("My Publication"));
    }

    #[test]
    fn format_wechat_html_trims_brand_and_accent() {
        let args = json!({
            "title": "标题",
            "brand": "  自定义品牌  ",
            "accent": " #123456 ",
            "sections": [{ "heading": "", "paragraphs": ["正文"] }]
        });
        let out = format_wechat_html_with_options(args, None, false).unwrap();
        let html = out["html"].as_str().unwrap();
        assert!(html.contains("<strong style=\"color:#123456;\">自定义品牌</strong>"));
    }
}
