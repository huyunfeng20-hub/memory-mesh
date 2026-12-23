/**
 * 外部服务、白名单门禁 + Resend 邮件告警、免费生图/金句 API 与 KV+D1 双层内容队列集成层 v1.7
 * 架构边界：
 * - KV (CONTENT_HUB): 存大体积正文 HTML、SVG 图卡、Playbook Markdown，并保留 jobs:index 兼容旧节点
 * - D1 (OPS_DB): 强一致存储 draft_jobs_index 生命周期、原子推稿租约、幂等键与结果待核实态
 * 安全原则：所有密钥仅在 Worker 服务端 env 中读取，严禁向任何 Agent、日志或前端返回明文 Secret。
 */

import { buildInlineImageCardHtml, normalizeInlineImages } from "./renderers.js";
import { ensureReliabilitySchema, redactSecrets, recordTaskEvent } from "./ops.js";

const NO_HUMANS_SUFFIX =
  "vibrant natural colors, cozy Chinese aesthetic, minimalist, large negative space, still life photography, pure scenery, NO HUMANS, NO PEOPLE, NO FACES, NO HANDS, NO BODY PARTS, no text, no watermark";
// 日光氛围只用于白天场景；黄昏/夜晚/雨夜等场景追加它会与画面描述矛盾。
const DAYLIGHT_SUFFIX = "warm morning sunlight";
const NIGHT_SCENE_RE = /dusk|night|evening|rainy|rain|sunset|twilight|dark|midnight|storm/i;

const INLINE_PLACEHOLDER_RE = /<!--\s*INLINE_IMAGE_(\d+)(?:\s+caption="([^"]*)")?\s*-->/g;

const LOVE_QUOTES = [
  { id: "LQ-001", quote: "我行过许多地方的桥，看过许多次数的云，喝过许多种类的酒，却只爱过一个正当最好年龄的人。", source: "沈从文", type: "现代文学" },
  { id: "LQ-002", quote: "从前的日色变得慢，车，马，邮件都慢，一生只够爱一个人。", source: "木心《从前慢》", type: "现代诗文" },
  { id: "LQ-003", quote: "于千万人之中遇见你所要遇见的人，于千万年之中，时间的无涯的荒野里，没有早一步，也没有晚一步。", source: "张爱玲", type: "现代文学" },
  { id: "LQ-004", quote: "我把我整个灵魂都给你，连同它的怪癖，耍小脾气，忽明忽暗，一千八百种坏毛病。它真讨厌，只有一点好，爱你。", source: "王小波", type: "现代书信" },
  { id: "LQ-005", quote: "爱是恒久忍耐，又有恩慈；爱是不嫉妒，爱是不自夸，不张狂。", source: "《圣经·哥林多前书》", type: "宗教经典" },
  { id: "LQ-006", quote: "爱主要是给予，而不是接受。", source: "弗洛姆《爱的艺术》", type: "哲学/心理学" },
  { id: "LQ-008", quote: "我喜欢你是寂静的，仿佛你消失了一样。", source: "聂鲁达", type: "诗歌" },
  { id: "LQ-009", quote: "如果你说你在下午四点来，从三点钟开始，我就开始感觉很快乐。", source: "圣埃克苏佩里《小王子》", type: "文学" },
  { id: "LQ-011", quote: "Whatever our souls are made of, his and mine are the same.", source: "艾米莉·勃朗特《呼啸山庄》", type: "小说" },
  { id: "LQ-015", quote: "Love does not consist in gazing at each other, but in looking outward together in the same direction.", source: "圣埃克苏佩里", type: "文学" },
  { id: "LQ-018", quote: "你来人间一趟，你要看看太阳，和你的心上人，一起走在街上。", source: "海子", type: "现代诗" },
  { id: "LQ-019", quote: "草在结它的种子，风在摇它的叶子。我们站着，不说话，就十分美好。", source: "顾城", type: "现代诗" },
  { id: "LQ-020", quote: "醒来觉得甚是爱你。", source: "朱生豪", type: "书信" },
];

export function getSecretsStatus(env) {
  return {
    mcp_auth_configured: Boolean(env.MCP_ACCESS_TOKEN),
    d1_temp_token_ready: Boolean(env.OPS_DB),
    wechat_configured: Boolean(env.WECHAT_APP_ID && env.WECHAT_APP_SECRET),
    wechat_fixed_ip_proxy_configured: Boolean(env.WECHAT_PROXY_URL),
    resend_alert_configured: Boolean(env.RESEND_API_KEY),
    siliconflow_image_gen_configured: Boolean(env.SILICONFLOW_API_KEY),
    free_pollinations_flux_ready: true,
    ima_configured: Boolean(env.IMA_CLIENT_ID && env.IMA_API_KEY),
    morning_brief_site_configured: Boolean(env.MORNING_BRIEF_TOKEN),
    kv_queue_bound: Boolean(env.CONTENT_HUB),
    note: "仅返回功能就绪状态，不输出任何邮箱、IP 或明文凭证。",
  };
}

export async function getWhitelistConfig(env) {
  const defaultCfg = { allowed_ips: [], updated_at: null };
  if (!env?.CONTENT_HUB) return defaultCfg;
  const raw = await env.CONTENT_HUB.get("config:whitelist_ips");
  return raw ? JSON.parse(raw) : defaultCfg;
}

export async function saveWhitelistConfig(env, { allowed_ips = [] }) {
  if (!env?.CONTENT_HUB) return { ok: false, error: "KV namespace CONTENT_HUB 未绑定。" };
  const cleaned = [...new Set(allowed_ips.map((x) => String(x).trim()).filter(Boolean))];
  const rec = { allowed_ips: cleaned, updated_at: new Date().toISOString() };
  await env.CONTENT_HUB.put("config:whitelist_ips", JSON.stringify(rec));
  return { ok: true, ...rec };
}

export async function sendResendAlert(env, { subject, html, text }) {
  if (!env.RESEND_API_KEY) {
    return { ok: false, error: "RESEND_API_KEY 未配置，无法发送邮件告警。" };
  }
  const primaryTo = env.ALERT_EMAIL || "owner@example.com";
  const fallbackTo = "owner@example.com";
  const from = env.FROM_EMAIL || "alert@memory-mesh.example.com";

  const attempt = async (toAddr) => {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: [toAddr], subject, html, text }),
    });
    const data = await resp.json();
    return { ok: resp.ok, status: resp.status, to: toAddr, id: data?.id || null, raw: data };
  };

  const first = await attempt(primaryTo);
  if (first.ok) return first;

  if (first.status === 403 && primaryTo !== fallbackTo) {
    const second = await attempt(fallbackTo);
    return {
      ...second,
      fallback_used: true,
      primary_error: first.raw?.message || "Resend sandbox 403",
      hint: "Resend 未验证自有域名 memory-mesh.example.com 前仅允许发往注册邮箱 owner@example.com；本次告警已自动降级发送至 Gmail。",
    };
  }
  return first;
}

export async function preflightCheckWhitelist(
  env,
  { caller_ip = "", agent_name = "unknown-agent", send_alert_if_blocked = true, probe_wechat = false } = {}
) {
  const detectedIp = caller_ip || "unknown";
  const wl = await getWhitelistConfig(env);
  const allowedIps = wl.allowed_ips || [];

  let ipMatched = allowedIps.includes(detectedIp);
  let wechatProbe = null;

  if (probe_wechat && env.WECHAT_APP_ID && env.WECHAT_APP_SECRET) {
    const wxBase = (env.WECHAT_PROXY_URL || "https://api.weixin.qq.com").replace(/\/$/, "");
    const headers = {};
    if (env.WECHAT_PROXY_KEY) headers["X-Proxy-Key"] = env.WECHAT_PROXY_KEY;
    try {
      const r = await fetch(
        `${wxBase}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(env.WECHAT_APP_ID)}&secret=${encodeURIComponent(env.WECHAT_APP_SECRET)}`,
        { headers }
      );
      const d = await r.json();
      wechatProbe = {
        ok: Boolean(d.access_token),
        errcode: d.errcode || 0,
        errmsg: d.errmsg || "ok",
      };
      if (wechatProbe.ok) ipMatched = true;
    } catch (e) {
      wechatProbe = { ok: false, error: redactSecrets(String(e?.message || e)) };
    }
  }

  const passed = ipMatched || Boolean(env.WECHAT_PROXY_URL && wechatProbe?.ok);
  let alertResult = null;

  if (!passed && send_alert_if_blocked) {
    const now = new Date().toISOString();
    const subject = `[My Publication MCP 告警] 白名单未通过 - 请加白 IP: ${detectedIp}`;
    const text =
      `检测到 Agent「${agent_name}」请求开工，但当前网络出口 IP (${detectedIp}) 未在微信/中枢白名单内。\n` +
      `时间：${now}\n` +
      `已登记白名单：${allowedIps.length ? allowedIps.join(", ") : "空"}\n` +
      `微信实测状态：${wechatProbe ? JSON.stringify(wechatProbe) : "未探测"}\n`;
    const html = `<div style="font-family:sans-serif;line-height:1.7;color:#243446">
      <h2 style="color:#B42318">My Publication MCP 白名单门禁拦截告警</h2>
      <p><strong>调用 Agent：</strong>${agent_name}</p>
      <p><strong>检测到出口 IP：</strong><code>${detectedIp}</code></p>
      <p><strong>检测时间：</strong>${now}</p>
    </div>`;
    alertResult = await sendResendAlert(env, { subject, html, text });
  }

  return {
    passed,
    action: passed ? "PROCEED" : "HALT_AND_NOTIFY",
    whitelist_configured: allowedIps.length > 0,
    wechat_probe: wechatProbe,
    email_alert_sent: Boolean(alertResult?.ok),
    next_step: passed
      ? "白名单校验通过，请继续调用 get_skill_playbook 读取最新规范并开始选题与创作。"
      : "白名单未通过，已尝试通过 Resend 发送邮件通知管理员邮箱。请暂停直推，待加白后重试或仅保存至 KV 队列。",
  };
}

export async function generateImageUnified(env, { prompt, image_size = "1024x576", provider = "auto" }) {
  const lightPart = NIGHT_SCENE_RE.test(String(prompt || "")) ? "" : `${DAYLIGHT_SUFFIX}, `;
  const safePrompt = `${prompt}, ${lightPart}${NO_HUMANS_SUFFIX}`;
  const [wStr, hStr] = String(image_size || "1024x576").split("x");
  const width = Math.min(Math.max(Number(wStr) || 1024, 512), 1536);
  const height = Math.min(Math.max(Number(hStr) || 576, 512), 1660);

  // 生图档位（2026-11-23 用户要求：指令可指定付费/免费，默认免费）：
  // - paid：硅基流动 Z-Image-Turbo，0.10 元/张；失败时降级到免费 Kolors（仍走硅基流动，无水印），
  //   并在结果里如实记录 paid_model_error。
  // - auto（默认）：硅基流动免费 Kolors（生图分类唯一免费模型，不扣预付费；全量扩散模型，步数 25）。
  // - free：跳过硅基流动，强制 Pollinations 免费通道（可能带水印）。
  // 历史：原 FLUX.1-schnell 已于 2025-03-06 被硅基流动下线（403 Model disabled），勿再用。
  const SILICONFLOW_MODELS = {
    paid: { model: "Tongyi-MAI/Z-Image-Turbo", steps: 9, provider: "siliconflow_zimage" },
    free: { model: "Kwai-Kolors/Kolors", steps: 25, provider: "siliconflow_kolors" },
  };
  const chain = provider === "paid" ? [SILICONFLOW_MODELS.paid, SILICONFLOW_MODELS.free] : [SILICONFLOW_MODELS.free];
  // 硅基流动失败时记录原因再降级，禁止静默降级（2026-11-23 实测：密钥存在但调用失败，
  // 旧代码直接吞掉错误并提示"未配置密钥"，导致误判）。
  let siliconflowError = null;
  let paidModelError = null;
  const siliconflowConfigured = Boolean(env.SILICONFLOW_API_KEY);
  if (provider !== "free" && siliconflowConfigured) {
    for (const target of chain) {
      try {
        const resp = await fetch("https://api.siliconflow.cn/v1/images/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.SILICONFLOW_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: target.model,
            prompt: safePrompt,
            image_size: `${width}x${height}`,
            num_inference_steps: target.steps,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        const url = data?.images?.[0]?.url || data?.data?.[0]?.url || null;
        if (resp.ok && url) {
          const result = { ok: true, provider: target.provider, model: target.model, image_url: url, prompt_used: safePrompt };
          if (paidModelError) {
            result.paid_model_error = paidModelError;
            result.note = `付费模型 Z-Image-Turbo 调用失败（${paidModelError.message}），已降级到免费 Kolors。`;
          }
          return result;
        }
        const detail =
          data?.message || data?.error?.message || (resp.ok ? `响应中无图片 URL（返回字段：${Object.keys(data || {}).join(",") || "空"}）` : `HTTP ${resp.status}`);
        const err = { http_status: resp.status, message: String(detail).slice(0, 200) };
        if (target === SILICONFLOW_MODELS.paid) paidModelError = err;
        siliconflowError = err;
      } catch (err) {
        const e = { http_status: null, message: `请求异常：${String(err?.message || err).slice(0, 200)}` };
        if (target === SILICONFLOW_MODELS.paid) paidModelError = e;
        siliconflowError = e;
      }
    }
  }

  const seed = Math.floor(Math.random() * 999999);
  const freeUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(safePrompt)}?model=flux&width=${width}&height=${height}&seed=${seed}&nologo=true`;
  const note = siliconflowConfigured
    ? `硅基流动调用失败（${siliconflowError?.message || "未知原因"}），已降级到免费通道；免费图右下角可能带水印，请检查密钥与余额后重试。`
    : "未配置 SILICONFLOW_API_KEY，已使用内置免费 Pollinations Flux 生图通道（强制附带无人物红线）；在 Cloudflare 配置密钥后将自动优先走硅基流动。";
  return {
    ok: true,
    provider: "pollinations_free_flux",
    model: "flux (free)",
    image_url: freeUrl,
    width,
    height,
    prompt_used: safePrompt,
    siliconflow_configured: siliconflowConfigured,
    siliconflow_error: siliconflowError,
    paid_model_error: paidModelError,
    watermark_warning: "免费通道图片右下角可能带有 pollinations.ai 水印，发布前请确认。",
    note,
  };
}

// 热点搜索：代理统一模型与搜索网关 POST /v1/search（多引擎 Baidu/Exa/Tavily/Brave/You + KV 缓存）。
// 鉴权直接转发调用方的 Bearer 口令（与中枢同一套共享临时口令），无需新增密钥。
export async function searchHotTopics(env, { query, max_results = 5, time_range = "auto", provider = "auto" } = {}, callerToken = "") {
  const q = typeof query === "string" ? query.trim() : "";
  if (!q) throw new Error("query 不能为空：请给出要检索的热点关键词或问题");
  const headers = { "Content-Type": "application/json" };
  if (callerToken) headers.Authorization = `Bearer ${callerToken}`;
  const resp = await fetch("https://api.memory-mesh.example.com/v1/search", {
    method: "POST",
    headers,
    body: JSON.stringify({
      query: q,
      max_results: Math.min(Math.max(Number(max_results) || 5, 1), 10),
      time_range: String(time_range || "auto"),
      provider: String(provider || "auto"),
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(`网关搜索失败 HTTP ${resp.status}：${data?.error?.message || data?.message || "未知错误"}`);
  }
  return {
    ok: true,
    query: data.query || q,
    lang: data.lang,
    provider: data.provider,
    time_range: data.time_range,
    cached: Boolean(data.cached),
    fetched_at: data.fetched_at,
    results: Array.isArray(data.results) ? data.results : [],
  };
}

export async function getFreeLoveQuote(env, { mark_used = true } = {}) {
  let usedMap = {};
  if (env?.CONTENT_HUB) {
    const raw = await env.CONTENT_HUB.get("quotes:used_map");
    if (raw) usedMap = JSON.parse(raw);
  }
  const nowMs = Date.now();
  const thirtyDays = 30 * 86400 * 1000;
  let candidates = LOVE_QUOTES.filter((q) => !usedMap[q.id] || nowMs - usedMap[q.id] > thirtyDays);
  if (!candidates.length) candidates = LOVE_QUOTES;
  const chosen = candidates[0];

  if (mark_used && env?.CONTENT_HUB) {
    usedMap[chosen.id] = nowMs;
    await env.CONTENT_HUB.put("quotes:used_map", JSON.stringify(usedMap));
  }
  return { ok: true, selected: chosen, pool_size: LOVE_QUOTES.length };
}

function isBadImageUrl(u) {
  if (!u || typeof u !== "string") return "缺少图片链接";
  if (/redacted/i.test(u)) return "图片链接含 redacted 占位符，不是真实链接（多半是复制时被脱敏破坏了）";
  try {
    const url = new URL(u);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "图片链接不是 http(s)";
  } catch {
    return "图片链接格式不对";
  }
  return "";
}

// 入队契约校验：内容包不齐或形状不对直接拒收，不把问题拖到推稿/验收时才暴露。
export function validateDraftPayload(channel, title, payload) {
  const problems = [];
  if (!title || !String(title).trim()) problems.push("缺少标题");
  if (!payload || typeof payload !== "object") {
    problems.push("缺少 payload");
    return problems;
  }
  if (channel === "longform") {
    const html = payload.html || payload.content_html || "";
    if (!html || String(html).length < 50) problems.push("长文缺少正文 html（或太短）");
    if (!payload.cover_image_url && !payload.cover_svg && !payload.thumb_media_id)
      problems.push("长文缺少封面（cover_image_url / cover_svg 至少给一个）");
    if (payload.cover_image_url) {
      const e = isBadImageUrl(payload.cover_image_url);
      if (e) problems.push(`封面：${e}`);
    }
    (payload.inline_images || []).forEach((img, i) => {
      const e = isBadImageUrl(img && img.image_url);
      if (e) problems.push(`正文图${i}：${e}`);
    });
    if (!payload.engine_planned) problems.push("缺少 engine_planned（计划写作引擎）");
    if (!payload.engine_actual) problems.push("缺少 engine_actual（实际写作引擎，不要填生图模型名）");
  } else if (channel === "xiaolvshu") {
    if (!Array.isArray(payload.cards) || !payload.cards.length) problems.push("小绿书缺少 cards");
    if (!payload.caption) problems.push("小绿书缺少 caption");
    if (payload.cover_image_url) {
      const e = isBadImageUrl(payload.cover_image_url);
      if (e) problems.push(`封面：${e}`);
    }
  }
  return problems;
}

// 入队时将外部图片转存到 R2；失败不阻断入队。
async function transferEphemeralImages(env, jobId, payload) {
  const warnings = [];
  const targets = [];
  if (payload.cover_image_url) targets.push({ kind: "cover", url: payload.cover_image_url });
  (payload.inline_images || []).forEach((img, i) => {
    if (img && img.image_url) targets.push({ kind: `inline-${i}`, url: img.image_url, img });
  });
  for (const t of targets) {
    let url;
    try { url = new URL(t.url); } catch { continue; }
    if (!["http:", "https:"].includes(url.protocol)) continue;
    if (url.hostname === "mmbiz.qpic.cn" || (url.hostname === "mp.memory-mesh.example.com" && url.pathname.startsWith("/img/"))) continue;
    if (!env?.MEDIA_R2) {
      warnings.push(`${t.kind} 转存失败：MEDIA_R2 未绑定，保留原链接`);
      continue;
    }
    try {
      let resp = await fetch(t.url, { headers: { "User-Agent": "JiangweiPublisher/1.0 (mp.memory-mesh.example.com)" } });
      if (resp.status === 429 || resp.status >= 500 && resp.status <= 599) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        resp = await fetch(t.url, { headers: { "User-Agent": "JiangweiPublisher/1.0 (mp.memory-mesh.example.com)" } });
      }
      if (!resp.ok) {
        warnings.push(`${t.kind} 转存失败：源站 HTTP ${resp.status}，保留原链接`);
        continue;
      }
      const ctype = (resp.headers.get("content-type") || "image/png").split(";")[0];
      const ext = ctype.includes("png") ? "png" : ctype.includes("webp") ? "webp" : "jpg";
      const key = `images/${jobId}/${t.kind}.${ext}`;
      const buf = await resp.arrayBuffer();
      await env.MEDIA_R2.put(key, buf, { httpMetadata: { contentType: ctype } });
      const durable = `https://mp.memory-mesh.example.com/img/${key}`;
      if (t.kind === "cover") payload.cover_image_url = durable;
      else t.img.image_url = durable;
    } catch (e) {
      warnings.push(`${t.kind} 转存异常：${String((e && e.message) || e).slice(0, 120)}，保留原链接`);
    }
  }
  return { payload, warnings };
}

export async function saveDraftJob(env, { channel, title, payload, idempotency_key = null }) {
  if (!env.CONTENT_HUB) {
    return { ok: false, error: "KV namespace CONTENT_HUB 未绑定。" };
  }
  const problems = validateDraftPayload(channel, title, payload);
  if (problems.length) {
    return { ok: false, error: `入队校验未通过：${problems.join("；")}`, problems };
  }
  const idemKey = idempotency_key || payload?.idempotency_key || null;

  // D1 强一致幂等查重（同一 idempotency_key 不重复建单）；查重本身失败时明确报错，不再静默放行
  if (idemKey && env?.OPS_DB) {
    try {
      await ensureReliabilitySchema(env.OPS_DB);
      const existing = await env.OPS_DB
        .prepare("SELECT job_id, lifecycle_status, media_id, created_at FROM draft_jobs_index WHERE idempotency_key = ? LIMIT 1")
        .bind(String(idemKey))
        .first();
      if (existing) {
        return {
          ok: true,
          deduplicated: true,
          job_id: existing.job_id,
          status: existing.lifecycle_status === "published" ? "published" : "pending",
          lifecycle_status: existing.lifecycle_status,
          media_id: existing.media_id || null,
          created_at: existing.created_at,
        };
      }
    } catch {
      return { ok: false, error: "队列数据库暂不可用，无法确认幂等，请稍后重试入队。" };
    }
  }

  const now = new Date().toISOString();
  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inlineImages = normalizeInlineImages(payload?.inline_images || []);
  let cleanPayload = {
    ...(payload || {}),
    ...(inlineImages.length ? { inline_images: inlineImages } : {}),
  };

  // 临时图链接转存到 R2 持久地址（未绑定 R2 时自动跳过）
  const transfer = await transferEphemeralImages(env, jobId, cleanPayload);
  cleanPayload = transfer.payload;
  if (transfer.warnings.length) cleanPayload.media_transfer_warnings = transfer.warnings;

  const record = {
    job_id: jobId,
    idempotency_key: idemKey,
    channel,
    title,
    status: "pending",
    lifecycle_status: "ready_to_publish",
    created_at: now,
    updated_at: now,
    media_id: null,
    payload: cleanPayload,
  };
  await env.CONTENT_HUB.put(`job:${jobId}`, JSON.stringify(record));

  // 兼容旧节点：继续双写 KV jobs:index
  const indexRaw = await env.CONTENT_HUB.get("jobs:index");
  const index = indexRaw ? JSON.parse(indexRaw) : [];
  index.unshift({ job_id: jobId, channel, title, status: "pending", created_at: now });
  await env.CONTENT_HUB.put("jobs:index", JSON.stringify(index.slice(0, 200)));

  // D1 强一致索引写入：失败不再静默吞掉——回滚 KV 并明确报错，避免稿子存了却永远推不出去
  if (env?.OPS_DB) {
    try {
      await ensureReliabilitySchema(env.OPS_DB);
      const engPlanned = cleanPayload.engine_planned || null;
      const engActual = cleanPayload.engine_actual || null;
      const fb = cleanPayload.fallback_used === undefined || cleanPayload.fallback_used === null ? null : cleanPayload.fallback_used ? 1 : 0;
      await env.OPS_DB
        .prepare(
          `INSERT INTO draft_jobs_index (
             job_id, idempotency_key, channel, title, lifecycle_status, content_stage,
             inline_images_count, engine_planned, engine_actual, fallback_used,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'ready_to_publish', 'ready_to_publish', ?, ?, ?, ?, ?, ?)`
        )
        .bind(jobId, idemKey ? String(idemKey) : null, channel, title, inlineImages.length, engPlanned, engActual, fb, now, now)
        .run();
      await recordTaskEvent(env.OPS_DB, {
        ref_id: jobId,
        ref_type: "draft_job",
        event_type: "saved_ready_to_publish",
        detail: `channel=${channel}, inline_images=${inlineImages.length}`,
      });
    } catch (e) {
      try {
        await env.CONTENT_HUB.delete(`job:${jobId}`);
        const idxRaw2 = await env.CONTENT_HUB.get("jobs:index");
        if (idxRaw2) {
          const idx2 = JSON.parse(idxRaw2).filter((x) => x.job_id !== jobId);
          await env.CONTENT_HUB.put("jobs:index", JSON.stringify(idx2));
        }
      } catch {}
      return {
        ok: false,
        job_id: jobId,
        error: `索引写入失败，稿件未入队（已回滚），请重试：${String((e && e.message) || e).slice(0, 200)}`,
      };
    }
  }

  return {
    ok: true,
    job_id: jobId,
    status: "pending",
    lifecycle_status: "ready_to_publish",
    inline_images_count: inlineImages.length,
    created_at: now,
    ...(transfer.warnings.length ? { warnings: transfer.warnings, media_transfer_warnings: transfer.warnings } : {}),
  };
}

export async function listDraftJobs(env, { channel = "", status = "", limit = 20 } = {}) {
  if (!env.CONTENT_HUB) return { ok: false, jobs: [], error: "KV namespace CONTENT_HUB 未绑定。" };
  const indexRaw = await env.CONTENT_HUB.get("jobs:index");
  let items = indexRaw ? JSON.parse(indexRaw) : [];
  // 用 D1 生命周期覆盖 KV 索引状态：KV 索引只在入队时写 pending，失败/待核实在列表里看不出来
  if (env?.OPS_DB && items.length) {
    try {
      await ensureReliabilitySchema(env.OPS_DB);
      const ids = items.slice(0, 100).map((x) => x.job_id).filter(Boolean);
      if (ids.length) {
        const placeholders = ids.map(() => "?").join(",");
        const { results } = await env.OPS_DB
          .prepare(`SELECT job_id, lifecycle_status, media_id FROM draft_jobs_index WHERE job_id IN (${placeholders})`)
          .bind(...ids)
          .all();
        const byId = new Map((results || []).map((r) => [r.job_id, r]));
        const MAP = {
          published: "published",
          uncertain_needs_verify: "needs_verify",
          failed_manual: "failed",
          void: "void",
          ready_to_publish: "pending",
          publishing: "pending",
        };
        for (const it of items) {
          const row = byId.get(it.job_id);
          if (row) {
            it.lifecycle_status = row.lifecycle_status;
            it.status = MAP[row.lifecycle_status] || it.status;
            if (row.media_id) it.media_id = row.media_id;
          }
        }
      }
    } catch {}
  }
  if (channel) items = items.filter((x) => x.channel === channel);
  if (status) items = items.filter((x) => x.status === status);
  return { ok: true, total: items.length, jobs: items.slice(0, Math.min(Number(limit) || 20, 100)) };
}

export async function getDraftJob(env, jobId) {
  if (!env.CONTENT_HUB) return { ok: false, error: "KV namespace CONTENT_HUB 未绑定。" };
  const raw = await env.CONTENT_HUB.get(`job:${jobId}`);
  if (!raw) return { ok: false, error: `未找到任务: ${jobId}` };
  return { ok: true, job: JSON.parse(raw) };
}

/**
 * 强一致原子领取待推稿任务（供余舟 surface 推稿器调用，防并发双推）
 * 关键保护：若上一轮 publishing 租约超时未回写，因微信侧可能已接收草稿，
 * 自动转入 uncertain_needs_verify 交驾驶舱人工核实，绝不盲目自动重推！
 */
export async function claimNextDraftJob(env, { node_id = "surface", channel = "", lease_seconds = 300 } = {}) {
  if (!env?.OPS_DB || !env?.CONTENT_HUB) {
    return { ok: false, error: "OPS_DB 或 CONTENT_HUB 未绑定" };
  }
  await ensureReliabilitySchema(env.OPS_DB);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // 1. 任何超时的 publishing 租约 -> 强制标为 uncertain_needs_verify，杜绝盲目重推
  try {
    await env.OPS_DB
      .prepare(
        `UPDATE draft_jobs_index
         SET lifecycle_status = 'uncertain_needs_verify',
             content_stage = 'uncertain',
             lease_expires_at = NULL,
             last_error_code = 'PUBLISH_LEASE_EXPIRED',
             last_error_msg = '推稿节点超时未回执，微信侧结果不明确，请人工核实草稿箱后再操作',
             updated_at = ?
         WHERE lifecycle_status = 'publishing'
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at < ?`
      )
      .bind(nowIso, nowIso)
      .run();
  } catch {}

  // 2. 查下一条 ready_to_publish 任务
  let sql = "SELECT job_id FROM draft_jobs_index WHERE lifecycle_status = 'ready_to_publish'";
  const binds = [];
  if (channel) {
    sql += " AND channel = ?";
    binds.push(channel);
  }
  sql += " ORDER BY created_at ASC LIMIT 1";
  const cand = await env.OPS_DB.prepare(sql).bind(...binds).first();
  if (!cand) {
    return { ok: true, has_job: false, job: null };
  }

  const ttlSec = Math.max(60, Math.min(1200, Number(lease_seconds) || 300));
  const leaseUntil = new Date(nowMs + ttlSec * 1000).toISOString();
  const leaseToken = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `pub_${nowMs}_${Math.random().toString(36).slice(2, 8)}`;

  const upd = await env.OPS_DB
    .prepare(
      `UPDATE draft_jobs_index
       SET lifecycle_status = 'publishing',
           content_stage = 'publishing',
           leased_by = ?,
           lease_token = ?,
           lease_expires_at = ?,
           attempt_count = COALESCE(attempt_count, 0) + 1,
           started_at = COALESCE(started_at, ?),
           updated_at = ?
       WHERE job_id = ? AND lifecycle_status = 'ready_to_publish'`
    )
    .bind(node_id, leaseToken, leaseUntil, nowIso, nowIso, cand.job_id)
    .run();

  if (!upd.meta?.changes) {
    return { ok: true, has_job: false, job: null };
  }

  const fullJobRes = await getDraftJob(env, cand.job_id);
  if (!fullJobRes.ok) {
    return { ok: false, error: fullJobRes.error };
  }

  await recordTaskEvent(env.OPS_DB, {
    ref_id: cand.job_id,
    ref_type: "draft_job",
    node_id,
    event_type: "publish_claimed",
    detail: `lease_until=${leaseUntil}`,
  });

  return {
    ok: true,
    has_job: true,
    lease_token: leaseToken,
    lease_expires_at: leaseUntil,
    job: fullJobRes.job,
  };
}

async function syncKvJobStatus(env, jobId, status, mediaId = "", note = "") {
  if (!env?.CONTENT_HUB) return;
  const raw = await env.CONTENT_HUB.get(`job:${jobId}`);
  if (raw) {
    const rec = JSON.parse(raw);
    rec.status = status;
    rec.lifecycle_status = status === "published" ? "published" : status;
    if (mediaId) rec.media_id = mediaId;
    if (note) rec.publish_note = redactSecrets(note);
    rec.updated_at = new Date().toISOString();
    await env.CONTENT_HUB.put(`job:${jobId}`, JSON.stringify(rec));
  }
  const indexRaw = await env.CONTENT_HUB.get("jobs:index");
  if (indexRaw) {
    const index = JSON.parse(indexRaw);
    for (const it of index) {
      if (it.job_id === jobId) {
        it.status = status;
        if (mediaId) it.media_id = mediaId;
      }
    }
    await env.CONTENT_HUB.put("jobs:index", JSON.stringify(index));
  }
}

export async function reportDraftPublishResult(
  env,
  {
    job_id,
    status = "published",
    media_id = "",
    error_code = "",
    error_msg = "",
    inline_images_uploaded = 0,
    lease_token = "",
    resolve_action = "",
    note = "",
  }
) {
  if (!job_id) return { ok: false, error: "缺少 job_id" };
  const now = new Date().toISOString();
  let targetStatus = status;
  let contentStage = "done";

  if (resolve_action === "confirm_published") {
    targetStatus = "published";
    contentStage = "done";
  } else if (resolve_action === "allow_retry") {
    targetStatus = "ready_to_publish";
    contentStage = "ready_to_publish";
  } else if (resolve_action === "void") {
    targetStatus = "void";
    contentStage = "void";
  } else if (status === "uncertain_needs_verify" || status === "uncertain") {
    targetStatus = "uncertain_needs_verify";
    contentStage = "uncertain";
  } else if (status === "failed_manual" || status === "failed") {
    targetStatus = "failed_manual";
    contentStage = "failed";
  } else {
    targetStatus = "published";
    contentStage = "done";
  }

  const cleanErrMsg = redactSecrets(error_msg || "").slice(0, 500);
  if (env?.OPS_DB) {
    try {
      await ensureReliabilitySchema(env.OPS_DB);
      const sql =
        lease_token && !resolve_action
          ? `UPDATE draft_jobs_index
             SET lifecycle_status = ?, content_stage = ?, media_id = COALESCE(NULLIF(?, ''), media_id),
                 inline_images_uploaded = COALESCE(?, inline_images_uploaded),
                 last_error_code = ?, last_error_msg = ?,
                 lease_expires_at = NULL,
                 finished_at = CASE WHEN ? IN ('published', 'failed_manual') THEN ? ELSE finished_at END,
                 updated_at = ?
             WHERE job_id = ? AND (lease_token IS NULL OR lease_token = ?)`
          : `UPDATE draft_jobs_index
             SET lifecycle_status = ?, content_stage = ?, media_id = COALESCE(NULLIF(?, ''), media_id),
                 inline_images_uploaded = COALESCE(?, inline_images_uploaded),
                 last_error_code = ?, last_error_msg = ?,
                 lease_expires_at = NULL,
                 finished_at = CASE WHEN ? IN ('published', 'failed_manual') THEN ? ELSE finished_at END,
                 updated_at = ?
             WHERE job_id = ?`;
      const binds = [
        targetStatus,
        contentStage,
        media_id || "",
        Number(inline_images_uploaded) || 0,
        error_code || null,
        cleanErrMsg || null,
        targetStatus,
        now,
        now,
        job_id,
      ];
      if (lease_token && !resolve_action) binds.push(lease_token);
      await env.OPS_DB.prepare(sql).bind(...binds).run();
      await recordTaskEvent(env.OPS_DB, {
        ref_id: job_id,
        ref_type: "draft_job",
        event_type: resolve_action ? `manual_${resolve_action}` : `publish_${targetStatus}`,
        detail: media_id ? `media_id=${media_id}` : cleanErrMsg || note || targetStatus,
      });
    } catch {}
  }

  if (targetStatus === "published") {
    await syncKvJobStatus(env, job_id, "published", media_id, note || "published");
  } else if (targetStatus === "ready_to_publish") {
    await syncKvJobStatus(env, job_id, "pending", "", "manual_retry_allowed");
  } else if (targetStatus === "void") {
    await syncKvJobStatus(env, job_id, "void", "", "manual_void");
  }

  return { ok: true, job_id, lifecycle_status: targetStatus, media_id: media_id || null, updated_at: now };
}

export async function markJobPublished(env, { job_id, media_id = "", note = "" }) {
  if (!env.CONTENT_HUB) return { ok: false, error: "KV namespace CONTENT_HUB 未绑定。" };
  const raw = await env.CONTENT_HUB.get(`job:${job_id}`);
  if (!raw) return { ok: false, error: `未找到任务: ${job_id}` };
  await reportDraftPublishResult(env, { job_id, status: "published", media_id, note });
  return { ok: true, job_id, status: "published", media_id };
}

// 待核实/失败稿件的人工处置：确认已发布、放行重推、或作废。供 MCP 工具 resolve_draft_job 调用。
export async function resolveDraftJob(env, { job_id, action, media_id = "", note = "" }) {
  if (!job_id) return { ok: false, error: "缺少 job_id" };
  const ACTIONS = { confirm_published: "confirm_published", allow_retry: "allow_retry", void: "void" };
  const resolveAction = ACTIONS[action];
  if (!resolveAction) {
    return { ok: false, error: `未知 action: ${action}（可用：confirm_published / allow_retry / void）` };
  }
  const found = await getDraftJob(env, job_id);
  if (!found.ok) return found;
  const res = await reportDraftPublishResult(env, {
    job_id,
    resolve_action: resolveAction,
    media_id,
    note: note || `manual_${resolveAction}`,
  });
  return { ...res, action: resolveAction, title: found.job?.title || "" };
}

function stripHtmlToText(html = "") {
  return String(html)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(h[1-6]|p|section|figure|figcaption|br|li)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

// 紧凑文本视图：大稿件完整 JSON 会被传输截断，验收时用这个视图读全文与关键元数据。
export async function getDraftJobText(env, jobId) {
  const found = await getDraftJob(env, jobId);
  if (!found.ok) return found;
  const job = found.job;
  const p = job.payload || {};
  let text = "";
  if (job.channel === "xiaolvshu") {
    const parts = [];
    if (p.caption) parts.push(p.caption);
    for (const c of p.cards || []) {
      parts.push([c.tag, c.title, c.hook, c.body, c.note].filter(Boolean).join("\n"));
    }
    text = parts.join("\n\n");
  } else {
    text = stripHtmlToText(p.html || p.content_html || "");
  }
  return {
    ok: true,
    job_id: job.job_id,
    channel: job.channel,
    title: job.title,
    status: job.status,
    lifecycle_status: job.lifecycle_status,
    media_id: job.media_id || null,
    created_at: job.created_at,
    skill_version: p.skill_version || null,
    engine_planned: p.engine_planned || null,
    engine_actual: p.engine_actual || null,
    guard: p.guard || null,
    sources: p.sources || [],
    text,
  };
}

async function hydrateInlineImagesViaWechat(wxBase, accessToken, headers, html, inlineImages = []) {
  const list = normalizeInlineImages(inlineImages);
  if (!list.length || !html) return { html, uploadedCount: 0 };
  const byIdx = new Map(list.map((it) => [it.idx, it]));
  let uploadedCount = 0;

  const matches = [...html.matchAll(INLINE_PLACEHOLDER_RE)];
  let outHtml = html;
  for (const m of matches) {
    const fullTag = m[0];
    const idx = Number(m[1]);
    const fallbackCap = m[2] || "";
    const item = byIdx.get(idx);
    if (!item || !item.image_url) {
      outHtml = outHtml.replace(fullTag, "");
      continue;
    }
    try {
      const imgResp = await fetch(item.image_url);
      if (!imgResp.ok) throw new Error(`HTTP ${imgResp.status}`);
      const imgBlob = await imgResp.blob();
      const form = new FormData();
      form.append("media", imgBlob, `inline_${idx}.jpg`);
      const upResp = await fetch(
        `${wxBase}/cgi-bin/media/uploadimg?access_token=${encodeURIComponent(accessToken)}`,
        { method: "POST", headers, body: form }
      );
      const upData = await upResp.json();
      if (!upData.url) throw new Error(`uploadimg errcode=${upData.errcode}`);
      uploadedCount += 1;
      outHtml = outHtml.replace(fullTag, buildInlineImageCardHtml(upData.url, item.caption || fallbackCap));
    } catch {
      outHtml = outHtml.replace(fullTag, "");
    }
  }
  return { html: outHtml, uploadedCount };
}

export async function publishWechatDraft(env, { job_id }) {
  if (!env.WECHAT_APP_ID || !env.WECHAT_APP_SECRET) {
    return { ok: false, error: "WECHAT_APP_ID / WECHAT_APP_SECRET 未在 Cloudflare Secrets 配置。" };
  }
  const jobRes = await getDraftJob(env, job_id);
  if (!jobRes.ok) return jobRes;
  const job = jobRes.job;

  // 幂等保护：已有 media_id 直接返回，绝不重复推送
  if (job.status === "published" && job.media_id) {
    return { ok: true, deduplicated: true, job_id, media_id: job.media_id };
  }

  const wxBase = (env.WECHAT_PROXY_URL || "https://api.weixin.qq.com").replace(/\/$/, "");
  const headers = {};
  if (env.WECHAT_PROXY_KEY) headers["X-Proxy-Key"] = env.WECHAT_PROXY_KEY;

  const tokResp = await fetch(
    `${wxBase}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(env.WECHAT_APP_ID)}&secret=${encodeURIComponent(env.WECHAT_APP_SECRET)}`,
    { headers }
  );
  const tokData = await tokResp.json();
  if (!tokData.access_token) {
    return {
      ok: false,
      errcode: tokData.errcode,
      errmsg: tokData.errmsg,
      suggestion:
        tokData.errcode === 40164
          ? "触发微信 40164 IP 白名单拦截，请使用本地固定 IP 拉取脚本或配置固定 IP 代理 WECHAT_PROXY_URL。"
          : "请检查 WECHAT_APP_ID 与 WECHAT_APP_SECRET。",
    };
  }

  let thumbMediaId = job.payload?.thumb_media_id;
  if (!thumbMediaId && job.payload?.cover_image_url) {
    const imgResp = await fetch(job.payload.cover_image_url);
    if (!imgResp.ok) {
      return { ok: false, error: `拉取封面图失败: HTTP ${imgResp.status}` };
    }
    const imgBlob = await imgResp.blob();
    const form = new FormData();
    form.append("media", imgBlob, "cover_end.jpg");
    const upResp = await fetch(
      `${wxBase}/cgi-bin/material/add_material?access_token=${encodeURIComponent(tokData.access_token)}&type=image`,
      { method: "POST", headers, body: form }
    );
    const upData = await upResp.json();
    if (!upData.media_id) {
      return { ok: false, error: "自动上传封面图失败", detail: upData };
    }
    thumbMediaId = upData.media_id;
  }
  if (!thumbMediaId) {
    return { ok: false, error: "缺少 thumb_media_id 或 cover_image_url，请先调用 generate_image_ai 生成封面图并写入 payload.cover_image_url。" };
  }

  // P0：长文正文内嵌图转存至 mmbiz.qpic.cn
  const { html: finalHtml, uploadedCount } = await hydrateInlineImagesViaWechat(
    wxBase,
    tokData.access_token,
    headers,
    job.payload?.html || "",
    job.payload?.inline_images || []
  );

  const draftResp = await fetch(`${wxBase}/cgi-bin/draft/add?access_token=${encodeURIComponent(tokData.access_token)}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      articles: [
        {
          article_type: "news",
          title: job.title,
          author: env.DEFAULT_LONGFORM_AUTHOR || "My Publication",
          digest: job.payload?.digest || "",
          content: finalHtml,
          thumb_media_id: thumbMediaId,
          need_open_comment: 1,
          only_fans_can_comment: 0,
        },
      ],
    }),
  });
  const draftData = await draftResp.json();
  if (!draftData.media_id) return { ok: false, error: draftData };
  await reportDraftPublishResult(env, {
    job_id,
    status: "published",
    media_id: draftData.media_id,
    inline_images_uploaded: uploadedCount,
    note: "published_via_worker",
  });
  return { ok: true, job_id, media_id: draftData.media_id, inline_images_uploaded: uploadedCount };
}

export async function publishImaNote(env, { title, markdown, folder_id }) {
  if (!env.IMA_CLIENT_ID || !env.IMA_API_KEY) {
    return { ok: false, error: "IMA_CLIENT_ID / IMA_API_KEY 未配置。" };
  }
  const targetFolder = folder_id || env.IMA_FOLDER_ID || "folder78619cc0edcae5da";
  const content = markdown.trim().startsWith("# ") ? markdown : `# ${title}\n\n${markdown}`;
  const resp = await fetch("https://ima.qq.com/openapi/note/v1/import_doc", {
    method: "POST",
    headers: {
      "ima-openapi-clientid": env.IMA_CLIENT_ID,
      "ima-openapi-apikey": env.IMA_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ content_format: 1, content, folder_id: targetFolder }),
  });
  const data = await resp.json();
  return { ok: data.code === 0, doc_id: data?.data?.doc_id || data?.data?.note_id || null, raw: data };
}

export async function publishMorningBrief(env, { brief_json }) {
  if (!env.MORNING_BRIEF_TOKEN) {
    return { ok: false, error: "MORNING_BRIEF_TOKEN 未在 Cloudflare Secrets 配置。" };
  }
  const siteUrl = (env.MORNING_BRIEF_URL || "https://n.memory-mesh.example.com").replace(/\/$/, "");
  const resp = await fetch(`${siteUrl}/api/publish`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.MORNING_BRIEF_TOKEN}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(brief_json),
  });
  const data = await resp.json();
  return { ok: resp.ok, site_url: `${siteUrl}/`, raw: data };
}
