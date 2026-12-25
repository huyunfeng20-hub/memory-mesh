// ============================================================================
// SanyuLabs Federated Memory Hub (Cloudflare Workers + D1 + R2 + Remote MCP)
// Routes: /mcp, /radar, /play, /api/memory/*, /api/learning/*, /api/radar/*,
//         /api/play/*, /.well-known/agent-card.json, /llms.txt, PWA assets
// ============================================================================

import { ICON_192_B64, LOGO_SVG } from "./hub-icons.js";
import * as bundledSkills from "./skills/index.js";
import { renderRadarHtml, renderPlayHtml, renderMcpGuideMarkdown, WEBMCP_SNIPPET } from "./hub-ui.js";
import {
  BRAIN_OPS_TOOLS,
  canCurate,
  canReadInbox,
  submitToInbox,
  handleListInbox,
  handleSelectCompute,
  handleCurateMemory,
} from "./brain-ops.js";
import {
  SMS_TOOLS,
  canReadSms,
  canBridgeSms,
  handleSmsInbound,
  handleSmsGetRecent,
  handleSmsGetOtp,
  handleSmsSearch,
} from "./sms.js";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Ingest-Secret",
};

const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

function jresp(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { ...JSON_HEADERS, ...extra } });
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(str)));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function redactSecrets(text) {
  return String(text || "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED_SECRET]")
    .replace(/(slm_|sk-|cfat_|cfut_|github_pat_|ghp_|jw_perm_|laoren_)[A-Za-z0-9_\-]{8,}/g, "[REDACTED_SECRET]")
    .replace(/\b(oat|ort|oac)_[A-Za-z0-9_\-]{16,}/g, "[REDACTED_SECRET]")
    .replace(/\b(api_key|apikey|token|secret|password)\s*([=:])\s*([^\s&'",;}{]+)/gi, "$1$2[REDACTED_SECRET]");
}

function scrubPii(text) {
  return redactSecrets(text)
    .replace(/\b1[3-9]\d{9}\b/g, "[REDACTED_PHONE]")
    .trim();
}

async function timingSafeEqualStr(a, b) {
  const sa = typeof a === "string" ? a : "";
  const sb = typeof b === "string" ? b : "";
  if (!sa || !sb) return false;
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(sa)),
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(sb)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

function clampInt(value, defaultVal, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return defaultVal;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function escapeLikePattern(raw) {
  return String(raw || "").trim().replace(/[\\%_]/g, "\\$&");
}

const MAX_MCP_BODY_BYTES = 256 * 1024;
const MAX_INGEST_BODY_BYTES = 512 * 1024;
const MAX_SEED_BODY_BYTES = 256 * 1024;
const MAX_SMALL_API_BODY_BYTES = 64 * 1024;
const MAX_VAULT_RESPONSE_BYTES = 1024 * 1024;
const AI_ROUTER_TIMEOUT_MS = 25_000;
const VAULT_FETCH_TIMEOUT_MS = 20_000;

async function readTextWithLimit(streamOrReq, maxBytes) {
  const cl = streamOrReq?.headers?.get?.("content-length");
  if (cl !== null && cl !== undefined) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > maxBytes) {
      return { ok: false, tooLarge: true, text: "" };
    }
  }
  const body = streamOrReq?.body;
  if (!body || typeof body.getReader !== "function") {
    const text = await streamOrReq.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      return { ok: false, tooLarge: true, text: "" };
    }
    return { ok: true, tooLarge: false, text };
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          return { ok: false, tooLarge: true, text: "" };
        }
        chunks.push(value);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, tooLarge: false, text: new TextDecoder().decode(merged) };
}

async function readJsonBody(request, maxBytes) {
  const res = await readTextWithLimit(request, maxBytes);
  if (!res.ok) return { ok: false, status: 413, error: `Payload too large (max ${maxBytes} bytes)` };
  try {
    return { ok: true, status: 200, data: JSON.parse(res.text) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }
}

export async function fetchWithTimeout(url, init = {}, timeoutMs = VAULT_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Upstream timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function logAudit(env, actor, namespace, action, detail = "") {
  if (!env.MEM_DB) return;
  try {
    await env.MEM_DB.prepare(
      "INSERT INTO audit_logs (id, actor, namespace, action, detail) VALUES (?, ?, ?, ?, ?)"
    ).bind(genId("aud"), actor, namespace, action, redactSecrets(detail).slice(0, 280)).run();
  } catch {}
}

async function touchHeartbeat(env, node, status = "ok", addWrites = 0, addDedups = 0, meta = null) {
  if (!env.MEM_DB) return;
  try {
    const existing = await env.MEM_DB.prepare("SELECT today_writes, today_dedups, meta_json FROM agent_heartbeats WHERE node = ?").bind(node).first();
    const w = (existing?.today_writes || 0) + addWrites;
    const d = (existing?.today_dedups || 0) + addDedups;
    const m = meta ? JSON.stringify(meta) : (existing?.meta_json || "{}");
    await env.MEM_DB.prepare(
      "INSERT OR REPLACE INTO agent_heartbeats (node, status, last_seen, today_writes, today_dedups, meta_json) VALUES (?, ?, datetime('now'), ?, ?, ?)"
    ).bind(node, status, w, d, m).run();
  } catch {}
}

// ============================================================================
// Auth Helpers: Signed 30-day Cookie (/radar) & Hashed Device Token (/mcp)
// ============================================================================

async function signCookie(env, payload) {
  const secret = env?.HUB_COOKIE_SECRET || env?.HUB_ADMIN_PASSWORD || "";
  if (!secret) return null;
  const sig = await sha256Hex(`${payload}.${secret}`);
  return `${payload}.${sig.slice(0, 32)}`;
}

async function isRadarAuthed(request, env) {
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(/sanyu_radar=([^;]+)/);
  if (!m) return false;
  let val;
  try { val = decodeURIComponent(m[1]); } catch { return false; }
  const parts = val.split(".");
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!exp || Date.now() > exp) return false;
  const expected = await signCookie(env, parts[0]);
  if (!expected) return false;
  return timingSafeEqualStr(expected, val);
}

async function verifySharedTempToken(env, rawToken) {
  if (!env?.OPS_DB || !rawToken) return false;
  try {
    const row = await env.OPS_DB.prepare(
      "SELECT token, expires_at FROM ops_temp_tokens WHERE id = 'active'"
    ).first();
    if (!row || !row.token) return false;
    const expMs = Date.parse(row.expires_at);
    if (Number.isNaN(expMs) || Date.now() >= expMs) return false;
    return timingSafeEqualStr(row.token, rawToken);
  } catch {
    return false;
  }
}

async function authenticateDeviceToken(request, env, { allowOAuth = false } = {}) {
  const auth = request.headers.get("Authorization") || "";
  const raw = auth.replace(/^Bearer\s+/i, "").trim();
  if (!raw) return null;
  if (env.MEM_DB) {
    const hash = await sha256Hex(raw);
    const row = await env.MEM_DB.prepare(
      "SELECT id, label, namespace, scopes_json, revoked FROM api_tokens WHERE token_hash = ?"
    ).bind(hash).first();
    if (row && !row.revoked) {
      await env.MEM_DB.prepare("UPDATE api_tokens SET last_used_at = datetime('now') WHERE id = ?").bind(row.id).run();
      return {
        id: row.id,
        label: row.label,
        namespace: row.namespace,
        scopes: JSON.parse(row.scopes_json || "[]"),
      };
    }
  }
  if (await verifySharedTempToken(env, raw)) {
    return {
      id: "shared_temp_token",
      label: "shared-24h-temp",
      namespace: "cloud",
      scopes: ["global:read", "ns:rw", "handoff:rw", "writing:read"],
    };
  }
  if (allowOAuth && env.MEM_DB) {
    const hash = await sha256Hex(raw);
    const row = await env.MEM_DB.prepare(
      "SELECT id, token_type, family_id, client_id, namespace, scopes_json, expires_at, revoked FROM oauth_tokens WHERE token_hash = ?"
    ).bind(hash).first();
    if (row && row.token_type === "access" && !row.revoked && Number(row.expires_at) > Date.now()) {
      await env.MEM_DB.prepare("UPDATE oauth_tokens SET last_used_at = datetime('now') WHERE id = ?").bind(row.id).run();
      let scopes = [];
      try {
        const parsed = JSON.parse(row.scopes_json || "[]");
        if (Array.isArray(parsed)) scopes = parsed;
      } catch {}
      return {
        id: row.id,
        label: `gemini-oauth:${row.client_id}`.slice(0, 60),
        namespace: row.namespace || OAUTH_GEMINI_NAMESPACE,
        scopes,
        oauth: true,
        token_family: row.family_id,
        client_id: row.client_id,
      };
    }
  }
  return null;
}


// ============================================================================
// OAuth 2.1 Layer for Gemini Connector (DCR + Auth Code PKCE + Owner Gate)
// ============================================================================

const HUB_ORIGIN = "https://memory-mesh.example.com";
const HUB_RESOURCE = "https://memory-mesh.example.com/mcp";
const HUB_RESOURCE_METADATA_URL = "https://memory-mesh.example.com/.well-known/oauth-protected-resource";
const OAUTH_GEMINI_SCOPES = ["global:read", "ns:rw", "handoff:rw"];
const OAUTH_GEMINI_SCOPE_SET = new Set(OAUTH_GEMINI_SCOPES);
const OAUTH_GEMINI_NAMESPACE = "gemini";
const OAUTH_CODE_TTL_MS = 5 * 60_000;
const OAUTH_ACCESS_TTL_MS = 60 * 60_000;
const OAUTH_REFRESH_TTL_MS = 90 * 24 * 60 * 60_000;
const OAUTH_ALLOWED_REDIRECT_HOSTS = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

function oauthBase64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomOAuthToken(prefix, byteCount = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
  return `${prefix}${Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function pkceS256Challenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(verifier)));
  return oauthBase64Url(new Uint8Array(digest));
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function isAllowedGoogleRedirectUri(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 2048 || /\s/.test(raw)) return false;
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:") return false;
  if (!OAUTH_ALLOWED_REDIRECT_HOSTS.has(u.hostname.toLowerCase())) return false;
  if (u.username || u.password || u.port || u.hash) return false;
  return /^\/(r|a)\/.+/.test(u.pathname);
}

function normalizeGeminiScope(raw) {
  const base = String(raw || "").trim();
  if (!base) return { ok: true, scope: OAUTH_GEMINI_SCOPES.join(" ") };
  const parts = base.split(/\s+/).filter(Boolean);
  const unique = [];
  for (const part of parts) {
    if (!OAUTH_GEMINI_SCOPE_SET.has(part)) {
      return { ok: false, error: "invalid_scope", error_description: `Unsupported scope: ${part}` };
    }
    if (!unique.includes(part)) unique.push(part);
  }
  if (!unique.length) return { ok: true, scope: OAUTH_GEMINI_SCOPES.join(" ") };
  return { ok: true, scope: unique.join(" ") };
}

const OAUTH_HTML_HEADERS = {
  ...HTML_HEADERS,
  "X-Frame-Options": "DENY",
  // form-action must allow the Google callback hosts: browsers apply it to the
  // 302 redirect after the consent POST, so 'self' alone silently blocks it.
  "Content-Security-Policy":
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://oauth-redirect.googleusercontent.com https://oauth-redirect-sandbox.googleusercontent.com https://oauth-redirect-test.googleusercontent.com",
};

function oauthErrorResponse(error, description, status = 400) {
  return jresp({ error, error_description: description }, status, { Pragma: "no-cache" });
}

async function readOAuthParams(request) {
  const read = await readTextWithLimit(request, MAX_SMALL_API_BODY_BYTES);
  if (!read.ok) return { ok: false, status: 413, error: "Payload too large" };
  const ct = (request.headers.get("Content-Type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    try {
      const parsed = JSON.parse(read.text || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, status: 400, error: "JSON body must be an object" };
      }
      const out = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v !== undefined && v !== null) out[k] = typeof v === "string" ? v : String(v);
      }
      return { ok: true, params: out };
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON body" };
    }
  }
  const params = new URLSearchParams(read.text || "");
  const out = {};
  for (const [k, v] of params) {
    if (!(k in out)) out[k] = v;
  }
  return { ok: true, params: out };
}

async function getOAuthClient(env, clientId) {
  if (!env?.MEM_DB || typeof clientId !== "string" || !clientId || clientId.length > 160) return null;
  const row = await env.MEM_DB.prepare(
    "SELECT id, client_name, redirect_uris_json FROM oauth_clients WHERE id = ?"
  ).bind(clientId).first();
  if (!row) return null;
  let redirectUris = [];
  try {
    const parsed = JSON.parse(row.redirect_uris_json || "[]");
    if (Array.isArray(parsed)) redirectUris = parsed.filter((u) => typeof u === "string");
  } catch {}
  return { id: row.id, client_name: row.client_name || "", redirect_uris: redirectUris };
}

async function validateAuthorizeParams(env, params) {
  const clientId = typeof params.client_id === "string" ? params.client_id.trim() : "";
  if (!clientId) return { ok: false, error: "invalid_request", error_description: "client_id is required" };
  const client = await getOAuthClient(env, clientId);
  if (!client) return { ok: false, error: "invalid_client", error_description: "Unknown client_id" };
  const redirectUri = typeof params.redirect_uri === "string" ? params.redirect_uri : "";
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
    return { ok: false, error: "invalid_request", error_description: "redirect_uri is not registered for this client" };
  }
  if (String(params.response_type || "") !== "code") {
    return { ok: false, error: "unsupported_response_type", error_description: "response_type must be code" };
  }
  const challengeMethod = typeof params.code_challenge_method === "string" ? params.code_challenge_method : "";
  const challenge = typeof params.code_challenge === "string" ? params.code_challenge : "";
  if (challengeMethod !== "S256") {
    return { ok: false, error: "invalid_request", error_description: "code_challenge_method must be S256" };
  }
  if (!PKCE_CHALLENGE_RE.test(challenge)) {
    return { ok: false, error: "invalid_request", error_description: "code_challenge is required (PKCE S256)" };
  }
  const resource = typeof params.resource === "string" ? params.resource.trim() : "";
  if (resource && resource !== HUB_RESOURCE) {
    return { ok: false, error: "invalid_target", error_description: `resource must equal ${HUB_RESOURCE}` };
  }
  const scopeResult = normalizeGeminiScope(params.scope);
  if (!scopeResult.ok) return { ok: false, error: scopeResult.error, error_description: scopeResult.error_description };
  const stateRaw = typeof params.state === "string" ? params.state : "";
  if (stateRaw.length > 16384) {
    return { ok: false, error: "invalid_request", error_description: "state is too long" };
  }
  return {
    ok: true,
    client,
    clientId,
    redirectUri,
    responseType: "code",
    codeChallenge: challenge,
    scope: scopeResult.scope,
    resource: resource || HUB_RESOURCE,
    state: stateRaw,
  };
}

function hiddenOAuthInputs(valid) {
  const fields = {
    client_id: valid.clientId,
    redirect_uri: valid.redirectUri,
    response_type: "code",
    code_challenge: valid.codeChallenge,
    code_challenge_method: "S256",
    scope: valid.scope,
    resource: valid.resource,
    state: valid.state,
  };
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join("\n");
}

function oauthPageShell(title, body, headExtra = "") {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>${headExtra}
<style>
  :root{--bg:#F7F5F0;--card:#fff;--ink:#18352E;--muted:#63706B;--line:#E5E0D5;--err:#B42318}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC",sans-serif;padding:20px}
  .box{width:100%;max-width:430px;background:var(--card);border:1px solid var(--line);border-radius:18px;padding:28px;box-shadow:0 12px 32px rgba(24,53,46,.06)}
  h1{font-size:20px;margin:0 0 8px}
  p{font-size:13px;color:var(--muted);line-height:1.7;margin:0 0 14px}
  code{font-size:12px;word-break:break-all;background:#F4F1EA;padding:2px 5px;border-radius:5px}
  input[type=password]{width:100%;padding:12px 14px;border:1px solid var(--line);border-radius:10px;font-size:15px;outline:none;background:#FCFBF8;color:var(--ink);margin:6px 0 12px}
  button{width:100%;padding:12px;border:0;border-radius:10px;font-size:15px;font-weight:500;cursor:pointer;margin-top:10px}
  .primary{background:var(--ink);color:#F7F5F0}
  a.btn{display:block;width:100%;padding:12px;border-radius:10px;font-size:15px;font-weight:500;text-align:center;text-decoration:none;margin-top:10px;background:var(--ink);color:#F7F5F0}
  .secondary{background:#ECE8DE;color:var(--ink)}
  .err{margin:10px 0;font-size:13px;color:var(--err)}
  ul{padding-left:18px;font-size:13px;line-height:1.8;color:var(--ink)}
</style>
</head>
<body><div class="box">${body}</div></body>
</html>`;
}

function renderOAuthLoginHtml(valid, errorText = "") {
  const name = valid.client.client_name || valid.clientId;
  return oauthPageShell("机主验证 · 若愚中枢", `
<h1>机主验证</h1>
<p>客户端 <strong>${escapeHtml(name)}</strong>（<code>${escapeHtml(valid.clientId)}</code>）正在请求连接若愚中枢。</p>
<p>这是开放动态注册的 OAuth 客户端，下一步必须由机主本人登录并同意，才会签发授权码。</p>
${errorText ? `<div class="err">${escapeHtml(errorText)}</div>` : ""}
<form method="POST" action="/oauth/authorize">
${hiddenOAuthInputs(valid)}
<input type="password" name="password" placeholder="机主管理密码" autocomplete="current-password" required>
<button class="primary" type="submit">验证机主身份</button>
</form>`);
}

function renderOAuthConsentHtml(valid) {
  const name = valid.client.client_name || valid.clientId;
  const scopeLabels = {
    "global:read": "读取全局共享记忆与避坑清单",
    "ns:rw": "读写 gemini 专用命名空间记忆",
    "handoff:rw": "收发跨节点交接单",
  };
  const scopes = valid.scope.split(/\s+/).filter(Boolean);
  return oauthPageShell("授权确认 · 若愚中枢", `
<h1>授权确认</h1>
<p>已通过机主验证。客户端 <strong>${escapeHtml(name)}</strong> 请求访问 <code>${escapeHtml(valid.resource)}</code>。</p>
<p>回调地址：<code>${escapeHtml(valid.redirectUri)}</code></p>
<p>将授予以下最小权限（专用命名空间 <code>gemini</code>，不包含 vault / curate / bootstrap / oauth:admin）：</p>
<ul>${scopes.map((s) => `<li><code>${escapeHtml(s)}</code> — ${escapeHtml(scopeLabels[s] || s)}</li>`).join("")}</ul>
<form method="POST" action="/oauth/authorize">
${hiddenOAuthInputs(valid)}
<button class="primary" type="submit" name="decision" value="approve">同意授权</button>
<button class="secondary" type="submit" name="decision" value="deny">拒绝</button>
</form>`);
}

function buildRedirectLocation(redirectUri, extra) {
  const target = new URL(redirectUri);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== "") target.searchParams.set(k, v);
  }
  return target.toString();
}

// Consent POST must NOT answer with a bare 302 to Google: in the Gemini /
// cloud-browser environment that redirect is silently dropped (audit logs
// showed codes issued on every click, never exchanged, page never moved),
// even though a desktop Chrome follows it. A 200 interstitial that navigates
// via JS + meta refresh + a visible link is not a form submission, so
// CSP form-action redirect checks cannot block it, and the user can click
// through manually if auto-navigation is suppressed.
const OAUTH_REDIRECT_HEADERS = {
  ...HTML_HEADERS,
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "frame-ancestors 'none'; base-uri 'none'; script-src 'unsafe-inline'",
};

function renderOAuthRedirectHtml(location, approved) {
  const href = escapeHtml(location);
  const jsLocation = JSON.stringify(location).replace(/</g, "\\u003c");
  return oauthPageShell(
    approved ? "授权完成 · 若愚中枢" : "已拒绝授权 · 若愚中枢",
    `
<h1>${approved ? "授权完成" : "已拒绝授权"}</h1>
<p>正在返回 Gemini 完成连接。如果页面没有自动跳转，请点下面的按钮。</p>
<a class="btn" id="oauth-continue" href="${href}">返回 Gemini</a>
<script>location.replace(${jsLocation});</script>`,
    `<meta http-equiv="refresh" content="1;url=${href}">`
  );
}

function oauthRedirectResponse(location, approved) {
  return new Response(renderOAuthRedirectHtml(location, approved), {
    status: 200,
    headers: OAUTH_REDIRECT_HEADERS,
  });
}

function oauthProtectedResourceMetadata() {
  return {
    resource: HUB_RESOURCE,
    authorization_servers: [HUB_ORIGIN],
    scopes_supported: [...OAUTH_GEMINI_SCOPES],
    bearer_methods_supported: ["header"],
  };
}

function oauthAuthorizationServerMetadata() {
  return {
    issuer: HUB_ORIGIN,
    authorization_endpoint: `${HUB_ORIGIN}/oauth/authorize`,
    token_endpoint: `${HUB_ORIGIN}/oauth/token`,
    registration_endpoint: `${HUB_ORIGIN}/oauth/register`,
    revocation_endpoint: `${HUB_ORIGIN}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [...OAUTH_GEMINI_SCOPES],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
  };
}

async function handleOAuthRegister(request, env) {
  if (!env.MEM_DB) return oauthErrorResponse("server_error", "MEM_DB not bound", 503);
  const parsed = await readJsonBody(request, MAX_SMALL_API_BODY_BYTES);
  if (!parsed.ok) return oauthErrorResponse("invalid_request", parsed.error, parsed.status);
  const body = parsed.data;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return oauthErrorResponse("invalid_request", "Body must be a JSON object", 400);
  }
  const redirectUrisRaw = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (!redirectUrisRaw.length) {
    return oauthErrorResponse("invalid_redirect_uri", "redirect_uris must be a non-empty array", 400);
  }
  if (redirectUrisRaw.length > 10) {
    return oauthErrorResponse("invalid_redirect_uri", "Too many redirect_uris (max 10)", 400);
  }
  for (const uri of redirectUrisRaw) {
    if (!isAllowedGoogleRedirectUri(uri)) {
      return oauthErrorResponse(
        "invalid_redirect_uri",
        "redirect_uris must be Google OAuth callback URLs: oauth-redirect[-sandbox|-test].googleusercontent.com/r/* or /a/*",
        400
      );
    }
  }
  const redirectUris = [...new Set(redirectUrisRaw)];
  const clientName = typeof body.client_name === "string" ? body.client_name.trim().slice(0, 120) : "";
  const clientId = randomOAuthToken("gmc_", 24);
  await env.MEM_DB.prepare(
    "INSERT INTO oauth_clients (id, client_name, redirect_uris_json) VALUES (?, ?, ?)"
  ).bind(clientId, clientName || "Gemini Connector", JSON.stringify(redirectUris)).run();
  await logAudit(
    env,
    "oauth_dcr",
    OAUTH_GEMINI_NAMESPACE,
    "oauth:register",
    `client=${clientId} name=${clientName || "(unnamed)"} redirects=${redirectUris.length}`
  );
  return jresp({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: clientName || "Gemini Connector",
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: OAUTH_GEMINI_SCOPES.join(" "),
  }, 201);
}

async function handleOAuthAuthorize(request, env, url) {
  if (!env.MEM_DB) return oauthErrorResponse("server_error", "MEM_DB not bound", 503);
  if (request.method !== "GET" && request.method !== "POST") {
    return jresp({ error: "method_not_allowed" }, 405, { Allow: "GET, POST" });
  }
  let params = {};
  if (request.method === "GET") {
    for (const key of ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "scope", "resource", "state"]) {
      const v = url.searchParams.get(key);
      if (v !== null) params[key] = v;
    }
  } else {
    const parsed = await readOAuthParams(request);
    if (!parsed.ok) return oauthErrorResponse("invalid_request", parsed.error, parsed.status);
    params = parsed.params;
  }

  const valid = await validateAuthorizeParams(env, params);
  if (!valid.ok) {
    await logAudit(
      env,
      "oauth_authorize",
      OAUTH_GEMINI_NAMESPACE,
      "oauth:authorize:reject",
      `client=${String(params.client_id || "").slice(0, 60)} reason=${valid.error}`
    );
    return oauthErrorResponse(valid.error, valid.error_description, 400);
  }

  const authed = await isRadarAuthed(request, env);
  const submittedPassword = request.method === "POST" && typeof params.password === "string";

  if (!authed && submittedPassword) {
    const passwordOk = !!env.HUB_ADMIN_PASSWORD && (await timingSafeEqualStr(params.password, env.HUB_ADMIN_PASSWORD));
    if (!passwordOk) {
      await logAudit(env, "oauth_authorize", OAUTH_GEMINI_NAMESPACE, "oauth:authorize:login_fail", `client=${valid.clientId}`);
      return new Response(renderOAuthLoginHtml(valid, "密码不正确，请重试。"), { status: 401, headers: OAUTH_HTML_HEADERS });
    }
    const exp = Date.now() + 30 * 24 * 3600 * 1000;
    const cookieVal = await signCookie(env, String(exp));
    if (!cookieVal) return oauthErrorResponse("server_error", "Cookie signing secret not configured", 500);
    await logAudit(env, "oauth_owner", OAUTH_GEMINI_NAMESPACE, "oauth:authorize:login_ok", `client=${valid.clientId}`);
    return new Response(renderOAuthConsentHtml(valid), {
      status: 200,
      headers: {
        ...OAUTH_HTML_HEADERS,
        "Set-Cookie": `sanyu_radar=${encodeURIComponent(cookieVal)}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`,
      },
    });
  }

  if (!authed) {
    if (request.method === "POST" && (params.decision || params.consent)) {
      return new Response(renderOAuthLoginHtml(valid, "请先验证机主身份。"), { status: 401, headers: OAUTH_HTML_HEADERS });
    }
    return new Response(renderOAuthLoginHtml(valid, ""), { status: 200, headers: OAUTH_HTML_HEADERS });
  }

  if (request.method === "GET") {
    return new Response(renderOAuthConsentHtml(valid), { status: 200, headers: OAUTH_HTML_HEADERS });
  }

  const decision = String(params.decision || params.consent || "").toLowerCase();
  if (decision !== "approve" && decision !== "deny") {
    return new Response(renderOAuthConsentHtml(valid), { status: 200, headers: OAUTH_HTML_HEADERS });
  }
  if (decision === "deny") {
    await logAudit(env, "oauth_owner", OAUTH_GEMINI_NAMESPACE, "oauth:authorize:deny", `client=${valid.clientId} scope=${valid.scope}`);
    const location = buildRedirectLocation(valid.redirectUri, { error: "access_denied", state: valid.state });
    return oauthRedirectResponse(location, false);
  }

  const rawCode = randomOAuthToken("oac_", 32);
  const codeHash = await sha256Hex(rawCode);
  const expiresAt = Date.now() + OAUTH_CODE_TTL_MS;
  await env.MEM_DB.prepare(
    "INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, code_challenge_method, scope, resource, expires_at) VALUES (?, ?, ?, ?, 'S256', ?, ?, ?)"
  ).bind(codeHash, valid.clientId, valid.redirectUri, valid.codeChallenge, valid.scope, valid.resource, expiresAt).run();
  await logAudit(
    env,
    "oauth_owner",
    OAUTH_GEMINI_NAMESPACE,
    "oauth:authorize",
    `client=${valid.clientId} scope=${valid.scope} redirect_host=${new URL(valid.redirectUri).hostname} state_len=${valid.state.length}`
  );
  const location = buildRedirectLocation(valid.redirectUri, { code: rawCode, state: valid.state });
  return oauthRedirectResponse(location, true);
}

async function insertOAuthTokenRow(env, { tokenType, rawToken, familyId, clientId, scope, expiresAt }) {
  const scopes = String(scope || "").split(/\s+/).filter(Boolean);
  const tokenHash = await sha256Hex(rawToken);
  await env.MEM_DB.prepare(
    "INSERT INTO oauth_tokens (id, token_type, token_hash, family_id, client_id, namespace, scopes_json, expires_at) VALUES (?, ?, ?, ?, ?, 'gemini', ?, ?)"
  ).bind(
    genId(tokenType === "refresh" ? "ort" : "oat"),
    tokenType,
    tokenHash,
    familyId,
    clientId,
    JSON.stringify(scopes),
    expiresAt
  ).run();
}

async function handleOAuthToken(request, env) {
  if (!env.MEM_DB) return oauthErrorResponse("server_error", "MEM_DB not bound", 503);
  const parsed = await readOAuthParams(request);
  if (!parsed.ok) return oauthErrorResponse("invalid_request", parsed.error, parsed.status);
  const p = parsed.params;
  const grantType = String(p.grant_type || "");
  const clientId = String(p.client_id || "").trim();
  if (!clientId) return oauthErrorResponse("invalid_client", "client_id is required", 401);
  const client = await getOAuthClient(env, clientId);
  if (!client) return oauthErrorResponse("invalid_client", "Unknown client_id", 401);

  if (grantType === "authorization_code") {
    const code = String(p.code || "");
    const redirectUri = String(p.redirect_uri || "");
    const verifier = String(p.code_verifier || "");
    if (!code || !redirectUri || !verifier) {
      return oauthErrorResponse("invalid_request", "code, redirect_uri and code_verifier are required", 400);
    }
    if (!PKCE_VERIFIER_RE.test(verifier)) {
      return oauthErrorResponse("invalid_grant", "Invalid code_verifier", 400);
    }
    const codeHash = await sha256Hex(code);
    const codeRow = await env.MEM_DB.prepare(
      "SELECT code_hash, client_id, redirect_uri, code_challenge, scope, resource, expires_at, used FROM oauth_codes WHERE code_hash = ?"
    ).bind(codeHash).first();
    if (
      !codeRow ||
      codeRow.used ||
      Number(codeRow.expires_at) <= Date.now() ||
      codeRow.client_id !== clientId ||
      codeRow.redirect_uri !== redirectUri
    ) {
      await logAudit(env, "oauth_token", OAUTH_GEMINI_NAMESPACE, "oauth:token:reject", `grant=authorization_code client=${clientId} reason=invalid_code`);
      return oauthErrorResponse("invalid_grant", "Authorization code is invalid, expired, or already used", 400);
    }
    const challenge = await pkceS256Challenge(verifier);
    if (!(await timingSafeEqualStr(challenge, codeRow.code_challenge))) {
      await logAudit(env, "oauth_token", OAUTH_GEMINI_NAMESPACE, "oauth:token:reject", `grant=authorization_code client=${clientId} reason=pkce_mismatch`);
      return oauthErrorResponse("invalid_grant", "PKCE code_verifier does not match code_challenge", 400);
    }
    const consumed = await env.MEM_DB.prepare(
      "UPDATE oauth_codes SET used = 1, used_at = datetime('now') WHERE code_hash = ? AND used = 0"
    ).bind(codeHash).run();
    if (consumed?.meta?.changes === 0) {
      return oauthErrorResponse("invalid_grant", "Authorization code is invalid, expired, or already used", 400);
    }
    const familyId = genId("ofam");
    const accessToken = randomOAuthToken("oat_", 32);
    const refreshToken = randomOAuthToken("ort_", 32);
    const nowMs = Date.now();
    await insertOAuthTokenRow(env, {
      tokenType: "access",
      rawToken: accessToken,
      familyId,
      clientId,
      scope: codeRow.scope,
      expiresAt: nowMs + OAUTH_ACCESS_TTL_MS,
    });
    await insertOAuthTokenRow(env, {
      tokenType: "refresh",
      rawToken: refreshToken,
      familyId,
      clientId,
      scope: codeRow.scope,
      expiresAt: nowMs + OAUTH_REFRESH_TTL_MS,
    });
    await logAudit(
      env,
      "oauth_token",
      OAUTH_GEMINI_NAMESPACE,
      "oauth:token",
      `grant=authorization_code client=${clientId} scope=${codeRow.scope} family=${familyId}`
    );
    return jresp({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(OAUTH_ACCESS_TTL_MS / 1000),
      refresh_token: refreshToken,
      refresh_expires_in: Math.floor(OAUTH_REFRESH_TTL_MS / 1000),
      scope: codeRow.scope,
    }, 200, { Pragma: "no-cache" });
  }

  if (grantType === "refresh_token") {
    const refreshToken = String(p.refresh_token || "");
    if (!refreshToken) return oauthErrorResponse("invalid_request", "refresh_token is required", 400);
    const tokenHash = await sha256Hex(refreshToken);
    const row = await env.MEM_DB.prepare(
      "SELECT id, token_type, token_hash, family_id, client_id, namespace, scopes_json, expires_at, revoked FROM oauth_tokens WHERE token_hash = ?"
    ).bind(tokenHash).first();
    if (
      !row ||
      row.token_type !== "refresh" ||
      row.revoked ||
      Number(row.expires_at) <= Date.now() ||
      row.client_id !== clientId
    ) {
      await logAudit(env, "oauth_token", OAUTH_GEMINI_NAMESPACE, "oauth:token:reject", `grant=refresh_token client=${clientId} reason=invalid_refresh`);
      return oauthErrorResponse("invalid_grant", "Refresh token is invalid, expired, or revoked", 400);
    }
    const newRefreshExpiresAt = Date.now() + OAUTH_REFRESH_TTL_MS;
    const updated = await env.MEM_DB.prepare(
      "UPDATE oauth_tokens SET expires_at = ? WHERE token_hash = ? AND token_type = 'refresh' AND revoked = 0"
    ).bind(newRefreshExpiresAt, tokenHash).run();
    if (updated?.meta?.changes === 0) {
      return oauthErrorResponse("invalid_grant", "Refresh token is invalid, expired, or revoked", 400);
    }
    let storedScopes = [];
    try {
      const parsedScopes = JSON.parse(row.scopes_json || "[]");
      if (Array.isArray(parsedScopes)) storedScopes = parsedScopes;
    } catch {}
    const scopeStr = storedScopes.length ? storedScopes.join(" ") : OAUTH_GEMINI_SCOPES.join(" ");
    const accessToken = randomOAuthToken("oat_", 32);
    await insertOAuthTokenRow(env, {
      tokenType: "access",
      rawToken: accessToken,
      familyId: row.family_id,
      clientId,
      scope: scopeStr,
      expiresAt: Date.now() + OAUTH_ACCESS_TTL_MS,
    });
    await logAudit(
      env,
      "oauth_token",
      OAUTH_GEMINI_NAMESPACE,
      "oauth:token",
      `grant=refresh_token client=${clientId} family=${row.family_id} extended=1`
    );
    return jresp({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(OAUTH_ACCESS_TTL_MS / 1000),
      refresh_token: refreshToken,
      refresh_expires_in: Math.floor(OAUTH_REFRESH_TTL_MS / 1000),
      scope: scopeStr,
    }, 200, { Pragma: "no-cache" });
  }

  return oauthErrorResponse("unsupported_grant_type", "grant_type must be authorization_code or refresh_token", 400);
}

async function handleOAuthRevoke(request, env) {
  if (!env.MEM_DB) return oauthErrorResponse("server_error", "MEM_DB not bound", 503);
  const parsed = await readOAuthParams(request);
  if (!parsed.ok) return oauthErrorResponse("invalid_request", parsed.error, parsed.status);
  const p = parsed.params;
  const rawToken = String(p.token || "");
  if (!rawToken) return oauthErrorResponse("invalid_request", "token is required", 400);
  const tokenHash = await sha256Hex(rawToken);
  const row = await env.MEM_DB.prepare(
    "SELECT id, token_type, family_id, client_id, revoked FROM oauth_tokens WHERE token_hash = ?"
  ).bind(tokenHash).first();
  if (row) {
    const requestedClientId = typeof p.client_id === "string" ? p.client_id.trim() : "";
    if (!requestedClientId || requestedClientId === row.client_id) {
      await env.MEM_DB.prepare(
        "UPDATE oauth_tokens SET revoked = 1, revoked_at = datetime('now') WHERE family_id = ? AND revoked = 0"
      ).bind(row.family_id).run();
      await logAudit(
        env,
        "oauth_revoke",
        OAUTH_GEMINI_NAMESPACE,
        "oauth:revoke",
        `client=${row.client_id} family=${row.family_id} type=${row.token_type}`
      );
    } else {
      await logAudit(env, "oauth_revoke", OAUTH_GEMINI_NAMESPACE, "oauth:revoke:ignored", "client_mismatch=1");
    }
  } else {
    await logAudit(env, "oauth_revoke", OAUTH_GEMINI_NAMESPACE, "oauth:revoke:unknown", "found=0");
  }
  return new Response(JSON.stringify({}), { status: 200, headers: { ...JSON_HEADERS, Pragma: "no-cache" } });
}

async function isIngestAuthorized(request, env) {
  const sec = request.headers.get("X-Ingest-Secret") || "";
  if (!env?.HUB_INGEST_SECRET || !sec) return false;
  return timingSafeEqualStr(sec, env.HUB_INGEST_SECRET);
}

// ============================================================================
// AIRouter: Free Gateway (api.memory-mesh.example.com) -> Workers AI Fallback
// ============================================================================

async function callAIRouter(env, systemPrompt, userPrompt) {
  // Primary: SanyuLabs API Gateway (if GATEWAY_API_KEY secret configured)
  if (env.SANYULABS_GATEWAY_KEY) {
    try {
      const resp = await fetchWithTimeout("https://api.memory-mesh.example.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.SANYULABS_GATEWAY_KEY}`,
        },
        body: JSON.stringify({
          model: "auto-free",
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          temperature: 0.4,
        }),
      }, AI_ROUTER_TIMEOUT_MS);
      if (resp.ok) {
        const d = await resp.json();
        const txt = d?.choices?.[0]?.message?.content;
        if (txt) return { text: txt, route: "memory-mesh-gateway" };
      }
    } catch {}
  }
  // Fallback: Cloudflare Workers AI active models (2026-11 verified)
  if (env.AI) {
    for (const model of ["@cf/qwen/qwen3.8-27b", "@cf/google/gemma-4-26b-a4b-it"]) {
      try {
        const res = await env.AI.run(model, {
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          max_tokens: 1800,
        });
        const txt = res?.response || res?.choices?.[0]?.message?.content || "";
        if (txt) return { text: String(txt), route: model };
      } catch {}
    }
  }
  return { text: "", route: "none" };
}

// ============================================================================
// Remote MCP Handler (POST /mcp — Streamable HTTP JSON-RPC 2.0)
// ============================================================================

const skillsByName = new Map(Object.values(bundledSkills).map((skill) => [skill.name, skill]));
const availableSkills = [...skillsByName.values()].map(({ name, description }) => ({ name, description }));

const MCP_TOOLS = [
  {
    name: "get_shared_context",
    description: "Read verified global consensus memories, anti-patterns, and this device's own active namespace memories.",
    inputSchema: { type: "object", properties: { limit: { type: "number" } } },
  },
  {
    name: "write_my_memory",
    description: "Write or upsert a memory into this device's isolated namespace (auto-deduped, PII-scrubbed).",
    inputSchema: {
      type: "object",
      properties: {
        statement: { type: "string" },
        category: { type: "string", enum: ["identity", "writing_style", "ai_learning", "project", "preference", "finance_views", "scratchpad"] },
        confidence: { type: "number" },
        tier: { type: "string", enum: ["L0_public", "L1_scoped", "L2_private"] },
        source: { type: "string" },
      },
      required: ["statement"],
    },
  },
  {
    name: "query_my_memory",
    description: "Search memories in this device's namespace (optionally including global).",
    inputSchema: {
      type: "object",
      properties: {
        keyword: { type: "string" },
        include_global: { type: "boolean" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "read_peer_summary",
    description: "Read non-private (L0/L1) active memories from another specified device namespace (e.g. surface reading node-a).",
    inputSchema: {
      type: "object",
      properties: { peer_namespace: { type: "string" }, limit: { type: "number" } },
      required: ["peer_namespace"],
    },
  },
  {
    name: "post_handoff",
    description: "Send an asynchronous handoff task/note to another device namespace (e.g. surface -> node-a).",
    inputSchema: {
      type: "object",
      properties: {
        to_ns: { type: "string", description: "Target namespace: node-a | surface | cloud | ci | aws_quick" },
        title: { type: "string" },
        payload: { type: "string" },
      },
      required: ["to_ns", "title", "payload"],
    },
  },
  {
    name: "pop_handoffs",
    description: "Fetch unread handoffs addressed to this device namespace (and optionally mark them done).",
    inputSchema: { type: "object", properties: { mark_done: { type: "boolean" } } },
  },
  {
    name: "get_device_bootstrap",
    description: "Return Obsidian R2 sync configuration metadata for this device and record an online heartbeat.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ping_heartbeat",
    description: "Report online heartbeat and optional status metadata to /radar.",
    inputSchema: { type: "object", properties: { note: { type: "string" } } },
  },
  {
    name: "vault_status",
    description: "Check whether server-side vault secrets are configured. Returns boolean flags only; never returns secret values.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "vault_github_request",
    description: "Proxy a GitHub REST API request with the server-side GITHUB_PAT. Path must start with /repos/your-org/. Secrets are never returned.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        path: { type: "string" },
        body: { type: ["object", "string"] },
      },
      required: ["method", "path"],
    },
  },
  {
    name: "vault_cloudflare_request",
    description: "Proxy a Cloudflare API v4 request with the server-side main/trade account token. Supports {account_id} substitution and blocks /tokens paths. Secrets are never returned.",
    inputSchema: {
      type: "object",
      properties: {
        account_profile: { type: "string", enum: ["main", "trade"] },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        path: { type: "string" },
        body: { type: ["object", "string"] },
      },
      required: ["account_profile", "method", "path"],
    },
  },
  ...BRAIN_OPS_TOOLS,
  ...SMS_TOOLS,
  {
    name: "list_skills",
    description: "List available skills by name and description.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_skill",
    description: "Read the complete original SKILL.md Markdown for a named skill.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "review_memory",
    description:
      "Submit human memory review decisions from the desktop Memory Desk (node-a/surface only). Appends every decision (strengthen | correct | forget | skip) and behavioral telemetry to human_decisions, and applies strengthen/correct/forget updates to formal memories.",
    inputSchema: {
      type: "object",
      properties: {
        decisions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              mem_id: { type: "string" },
              action: { type: "string", enum: ["strengthen", "correct", "forget", "skip"] },
              note: { type: "string" },
              dwell_ms: { type: "number" },
              edited: { type: "boolean" },
              category: { type: "string" },
              namespace: { type: "string" },
              confidence_before: { type: "number" },
              order: { type: "number" },
              decided_at: { type: "string" },
              device: { type: "string" },
            },
            required: ["mem_id", "action"],
          },
        },
      },
      required: ["decisions"],
    },
  },
];

const VALID_NAMESPACE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_NAMESPACES = new Set(["global", "obsidian"]);
export const KNOWN_HANDOFF_NAMESPACES = new Set(["node-a", "surface", "cloud", "ci", "aws_quick", "gemini"]);
const HANDOFF_ACK_TIMEOUT_MS = 10 * 60_000;
const HANDOFF_DEDUP_WINDOW_MS = 30 * 60_000;
const HANDOFF_RECEIPT_RULE_TEXT =
  "全节点工单回执规矩（适用于 node-a、surface、cloud、ci、aws_quick、gemini）：①收到：拉单见发给自己的新工单，同一轮内回短单，标题「收到 <工单ID后8位>」，写明已收到、正在做什么、预计几分钟；②结果：做完回「完成 <ID>」并附核对信息（文件路径、sha256 前 12 位等），卡住回「阻塞 <ID>」并写清卡在哪、需要谁做什么；③标已读：发出结果单后对处理完的单调 pop_handoffs(mark_done=true)，没做完的不标；④同一阻塞只报一次，无新进展不重复发同样内容的单，等对方回复。";
const HANDOFF_RECEIPT_TITLE_RE = /^(收到|完成)[\s:：]+[<\[（(]?(?:ho_[a-z0-9_-]+|[a-z0-9]{6,})[>\]）)]?(?:\s|$|[，。,.;；—\-])/i;

function parseUtcMs(raw) {
  if (raw === null || raw === undefined || raw === "") return NaN;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw).trim();
  if (!s) return NaN;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)
    ? `${s.replace(" ", "T")}Z`
    : s;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? NaN : ms;
}

function calcAgeMinutes(createdAt, nowMs) {
  const ms = parseUtcMs(createdAt);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((nowMs - ms) / 60_000));
}

function hasHandoffReply(handoff, relatedHandoffs) {
  const fullId = String(handoff.id || "").trim().toLowerCase();
  if (!fullId) return false;
  const shortId = fullId.length > 8 ? fullId.slice(-8) : fullId;
  const hMs = parseUtcMs(handoff.created_at);
  for (const r of relatedHandoffs) {
    if (!r || r.id === handoff.id) continue;
    if (r.from_ns !== handoff.to_ns || r.to_ns !== handoff.from_ns) continue;
    const rMs = parseUtcMs(r.created_at);
    if (Number.isFinite(hMs) && Number.isFinite(rMs) && rMs < hMs) continue;
    const haystack = `${r.title || ""}\n${r.payload || ""}`.toLowerCase();
    if (haystack.includes(fullId) || (shortId && haystack.includes(shortId))) {
      return true;
    }
  }
  return false;
}
const ALLOWED_MEMORY_CATEGORIES = new Set([
  "identity",
  "writing_style",
  "ai_learning",
  "project",
  "preference",
  "finance_views",
  "scratchpad",
]);
const ALLOWED_MEMORY_TIERS = new Set(["L0_public", "L1_scoped", "L2_private"]);

const VAULT_HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const VAULT_SECRET_KEYS = [
  "GITHUB_PAT",
  "CF_MAIN_API_TOKEN",
  "CF_MAIN_ACCOUNT_ID",
  "CF_TRADE_API_TOKEN",
  "CF_TRADE_ACCOUNT_ID",
];

function vaultConfigured(env, key) {
  return typeof env?.[key] === "string" && env[key].trim().length > 0;
}

function canUseVault(auth) {
  if (!auth || auth.id === "shared_temp_token") return false;
  const scopes = Array.isArray(auth.scopes) ? auth.scopes : [];
  return scopes.includes("vault:admin") || scopes.includes("bootstrap:read");
}

const HUMAN_REVIEW_NAMESPACES = new Set(["node-a", "surface"]);
const ALLOWED_REVIEW_ACTIONS = new Set(["strengthen", "correct", "forget", "skip"]);
const MAX_REVIEW_DECISIONS_PER_CALL = 200;

export function canReviewMemory(auth) {
  return (
    !!auth &&
    auth.id !== "shared_temp_token" &&
    HUMAN_REVIEW_NAMESPACES.has(auth.namespace)
  );
}

async function handleReviewMemory(env, auth, args) {
  if (!canReviewMemory(auth)) {
    throw new Error("Forbidden: review_memory is restricted to node-a and surface device tokens");
  }
  if (!env.MEM_DB) {
    throw new Error("MEM_DB not bound");
  }
  if (!Array.isArray(args?.decisions)) {
    throw new Error("decisions must be an array");
  }
  const list = args.decisions;
  if (list.length > MAX_REVIEW_DECISIONS_PER_CALL) {
    throw new Error(`Too many decisions (max ${MAX_REVIEW_DECISIONS_PER_CALL})`);
  }

  const counts = { strengthen: 0, correct: 0, forget: 0, skip: 0 };
  const results = [];
  let succeeded = 0;
  let failed = 0;

  for (let index = 0; index < list.length; index++) {
    const d = list[index];
    if (!d || typeof d !== "object") {
      failed++;
      results.push({
        index,
        mem_id: null,
        action: null,
        ok: false,
        status: "error",
        error: "decision item must be an object",
        reason: "decision item must be an object",
      });
      continue;
    }

    const memId = d.mem_id === undefined || d.mem_id === null ? "" : String(d.mem_id).trim();
    const rawAction = d.action === undefined || d.action === null ? "" : String(d.action).trim();
    const action = rawAction.toLowerCase();

    if (!memId) {
      failed++;
      results.push({
        index,
        mem_id: null,
        action: rawAction || null,
        ok: false,
        status: "error",
        error: "missing mem_id",
        reason: "missing mem_id",
      });
      continue;
    }

    if (!ALLOWED_REVIEW_ACTIONS.has(action)) {
      failed++;
      results.push({
        index,
        mem_id: memId,
        action: rawAction || null,
        ok: false,
        status: "error",
        error: `unknown action: ${rawAction || "(empty)"}`,
        reason: `unknown action: ${rawAction || "(empty)"}`,
      });
      continue;
    }

    try {
      const mem = await env.MEM_DB.prepare(
        "SELECT id, namespace, category, kind, review_state, statement, confidence, tier, status, ref_count FROM memories WHERE id=?"
      ).bind(memId).first();

      if (!mem) {
        failed++;
        results.push({
          index,
          mem_id: memId,
          action,
          ok: false,
          status: "error",
          error: `memory not found: ${memId}`,
          reason: `memory not found: ${memId}`,
        });
        continue;
      }

      const origConf = Number.isFinite(Number(mem.confidence)) ? Number(mem.confidence) : 0.8;
      const origRefCount = Math.max(0, Math.trunc(Number(mem.ref_count || 0)));
      const origCategory = mem.category || "preference";
      const origNamespace = mem.namespace || "global";

      const noteVal =
        d.note === undefined || d.note === null ? null : redactSecrets(String(d.note)).slice(0, 4000);
      const dwellMs =
        d.dwell_ms === undefined || d.dwell_ms === null || d.dwell_ms === "" || !Number.isFinite(Number(d.dwell_ms))
          ? null
          : Math.max(0, Math.trunc(Number(d.dwell_ms)));
      const editedVal =
        d.edited === undefined || d.edited === null
          ? null
          : d.edited === true || d.edited === 1 || d.edited === "1" || d.edited === "true"
            ? 1
            : 0;
      const categoryVal =
        d.category !== undefined && d.category !== null && String(d.category).trim() !== ""
          ? String(d.category).trim().slice(0, 60)
          : origCategory;
      const namespaceVal =
        d.namespace !== undefined && d.namespace !== null && String(d.namespace).trim() !== ""
          ? String(d.namespace).trim().slice(0, 60)
          : origNamespace;
      const confidenceBefore =
        d.confidence_before !== undefined &&
        d.confidence_before !== null &&
        d.confidence_before !== "" &&
        Number.isFinite(Number(d.confidence_before))
          ? Number(d.confidence_before)
          : origConf;
      const decisionOrder =
        d.order === undefined || d.order === null || d.order === "" || !Number.isFinite(Number(d.order))
          ? null
          : Math.trunc(Number(d.order));
      const decidedAt =
        d.decided_at !== undefined && d.decided_at !== null && String(d.decided_at).trim() !== ""
          ? String(d.decided_at).trim().slice(0, 64)
          : null;
      const deviceVal =
        d.device !== undefined && d.device !== null && String(d.device).trim() !== ""
          ? String(d.device).trim().slice(0, 60)
          : auth.namespace;

      const hdId = genId("hd");
      let resultMemId = null;
      let itemExtra = {};

      if (action === "strengthen") {
        const nextConf = Math.round(Math.min(0.99, origConf + 0.05) * 10000) / 10000;
        const nextRef = origRefCount + 1;
        await env.MEM_DB.prepare(
          "UPDATE memories SET confidence=?, ref_count=?, last_referenced_at=datetime('now'), updated_at=datetime('now') WHERE id=?"
        ).bind(nextConf, nextRef, mem.id).run();
        itemExtra = { confidence: nextConf, ref_count: nextRef };
      } else if (action === "correct") {
        const stmt = scrubPii(d.note);
        if (!stmt) {
          failed++;
          results.push({
            index,
            mem_id: mem.id,
            action,
            ok: false,
            status: "error",
            error: "correct requires a non-empty note",
            reason: "correct requires a non-empty note",
          });
          continue;
        }
        const hash = await sha256Hex(`${origNamespace}:${stmt.toLowerCase()}`);
        const existing = await env.MEM_DB.prepare(
          "SELECT id FROM memories WHERE namespace=? AND content_hash=?"
        ).bind(origNamespace, hash).first();
        if (existing && existing.id === mem.id) {
          failed++;
          results.push({
            index,
            mem_id: mem.id,
            action,
            ok: false,
            status: "error",
            error: "correct note matches original memory statement",
            reason: "correct note matches original memory statement",
          });
          continue;
        }
        const sourcesJson = JSON.stringify([`human_correct:${mem.id}`]);
        const memKind = mem.kind || "fact";
        const memTier = mem.tier || "L1_scoped";
        if (existing && existing.id !== mem.id) {
          resultMemId = existing.id;
          await env.MEM_DB.prepare(
            "UPDATE memories SET category=?, kind=?, review_state='approved', statement=?, confidence=?, tier=?, status='active', sources_json=?, updated_at=datetime('now') WHERE id=?"
          ).bind(origCategory, memKind, stmt, origConf, memTier, sourcesJson, resultMemId).run();
        } else {
          resultMemId = genId(origNamespace === "global" ? "mem_g" : "mem");
          await env.MEM_DB.prepare(
            "INSERT INTO memories (id, namespace, category, kind, review_state, statement, confidence, tier, status, sources_json, content_hash, verify_status, verify_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)"
          ).bind(resultMemId, origNamespace, origCategory, memKind, "approved", stmt, origConf, memTier, sourcesJson, hash, null, null).run();
        }
        await env.MEM_DB.prepare(
          "UPDATE memories SET status='consolidated', updated_at=datetime('now') WHERE id=?"
        ).bind(mem.id).run();
        itemExtra = { new_mem_id: resultMemId, original_status: "consolidated" };
      } else if (action === "forget") {
        await env.MEM_DB.prepare(
          "UPDATE memories SET status='archived', updated_at=datetime('now') WHERE id=?"
        ).bind(mem.id).run();
        itemExtra = { original_status: "archived" };
      }
      // action === "skip": do not modify memories; only append to human_decisions below.

      await env.MEM_DB.prepare(
        "INSERT INTO human_decisions (id, mem_id, action, note, dwell_ms, edited, category, namespace, confidence_before, decision_order, decided_at, device, actor_ns, actor_label, result_mem_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(
        hdId,
        mem.id,
        action,
        noteVal,
        dwellMs,
        editedVal,
        categoryVal,
        namespaceVal,
        confidenceBefore,
        decisionOrder,
        decidedAt,
        deviceVal,
        auth.namespace,
        String(auth.label || "").slice(0, 60),
        resultMemId
      ).run();

      counts[action]++;
      succeeded++;
      results.push({
        index,
        mem_id: mem.id,
        action,
        ok: true,
        status: "ok",
        decision_id: hdId,
        ...itemExtra,
      });
    } catch (itemErr) {
      failed++;
      const msg = redactSecrets(itemErr?.message || "decision processing failed");
      results.push({
        index,
        mem_id: memId,
        action,
        ok: false,
        status: "error",
        error: msg,
        reason: msg,
      });
    }
  }

  await touchHeartbeat(env, auth.namespace, "ok", counts.correct, 0, { event: "human_review" });
  await logAudit(
    env,
    auth.label,
    auth.namespace,
    "human:review",
    `decisions=${list.length}, ok=${succeeded}, error=${failed}, strengthen=${counts.strengthen}, correct=${counts.correct}, forget=${counts.forget}, skip=${counts.skip}`
  );

  if (list.length === 0) {
    return {
      ok: false,
      error: "decisions array is empty",
      total: 0,
      succeeded: 0,
      failed: 0,
      counts,
      results,
    };
  }

  return {
    ok: failed === 0,
    total: list.length,
    succeeded,
    failed,
    counts,
    results,
  };
}

function vaultSafePath(raw) {
  const source = String(raw || "");
  if (!source || /[\x00-\x1f\x7f\s]/.test(source) || source.includes("\\") || source.includes("..") || source.includes("//") || source.includes("@") || source.includes("#")) {
    return null;
  }
  let decoded;
  try { decoded = decodeURIComponent(source); } catch { return null; }
  if (/[\x00-\x1f\x7f\s]/.test(decoded) || decoded.includes("\\") || decoded.includes("..") || decoded.includes("//") || decoded.includes("@") || decoded.includes("#")) {
    return null;
  }
  if (/%2e|%2f|%5c|%00/i.test(decoded)) return null;
  return decoded;
}

async function vaultFetchJson(url, method, token, body) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "User-Agent": "memory-mesh-mcp-vault",
  };
  const init = { method, headers };
  if (body !== undefined && body !== null) {
    headers["Content-Type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const resp = await fetchWithTimeout(url, init, VAULT_FETCH_TIMEOUT_MS);
  const read = await readTextWithLimit(resp, MAX_VAULT_RESPONSE_BYTES);
  if (!read.ok) {
    return { status: 502, ok: false, body: { error: "Upstream response exceeded 1MB limit" } };
  }
  let parsed;
  try { parsed = JSON.parse(read.text); } catch { parsed = { raw: redactSecrets(read.text).slice(0, 4000) }; }
  return { status: resp.status, ok: resp.ok, body: parsed };
}

async function handleMcp(request, env, url) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: JSON_HEADERS });
  if (request.method === "GET") {
    return new Response(renderMcpGuideMarkdown(), {
      status: 200,
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "Access-Control-Allow-Origin": "*",
        "X-Content-Type-Options": "nosniff",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }
  if (request.method !== "POST") return jresp({ error: "Use GET for docs or POST for MCP JSON-RPC 2.0" }, 405);

  const auth = await authenticateDeviceToken(request, env, { allowOAuth: true });
  if (!auth) {
    return jresp(
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized device token" } },
      401,
      { "WWW-Authenticate": `Bearer resource_metadata="${HUB_RESOURCE_METADATA_URL}"` }
    );
  }

  const parsedBody = await readJsonBody(request, MAX_MCP_BODY_BYTES);
  if (!parsedBody.ok) {
    const code = parsedBody.status === 413 ? -32000 : -32700;
    return jresp({ jsonrpc: "2.0", id: null, error: { code, message: parsedBody.error } }, parsedBody.status);
  }
  const rpc = parsedBody.data;

  const { id, method, params } = rpc || {};
  if (method === "initialize") {
    return jresp({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "memory-mesh-federated-memory-hub", version: "1.0.0" },
      },
    });
  }
  if (method === "ping") return jresp({ jsonrpc: "2.0", id, result: {} });
  if (typeof method === "string" && method.startsWith("notifications/")) return new Response(null, { status: 202, headers: JSON_HEADERS });
  if (method === "tools/list") {
    const allowVault = canUseVault(auth);
    const allowCurate = canCurate(auth);
    const authScopes = Array.isArray(auth.scopes) ? auth.scopes : [];
    const allowInboxRead = canReadInbox(auth);
    const visibleTools = MCP_TOOLS.filter((t) => {
      if (t.name.startsWith("vault_")) return allowVault;
      if (t.name === "curate_memory") return allowCurate;
      if (t.name === "list_inbox") return allowInboxRead;
      if (t.name.startsWith("sms_")) return canReadSms(auth);
      if (t.name === "get_device_bootstrap") return authScopes.includes("bootstrap:read");
      if (t.name === "read_peer_summary" && auth.oauth) return authScopes.includes("peer:read");
      if (t.name === "review_memory") return canReviewMemory(auth);
      if (t.name === "write_my_memory" || t.name === "submit_memory") {
        return authScopes.includes("ns:rw") || authScopes.includes("inbox:submit");
      }
      if (t.name === "post_handoff") return authScopes.includes("handoff:rw");
      return true;
    });
    return jresp({ jsonrpc: "2.0", id, result: { tools: visibleTools } });
  }

  if (method === "tools/call") {
    const tool = params?.name;
    const args = params?.arguments || {};
    const ns = auth.namespace;
    try {
      let resultObj;
      if (tool === "list_skills") {
        resultObj = { skills: availableSkills };
      } else if (tool === "get_skill") {
        const skill = skillsByName.get(args.name);
        const result = skill
          ? { content: [{ type: "text", text: skill.markdown }] }
          : {
              isError: true,
              content: [{
                type: "text",
                text: JSON.stringify({
                  error: typeof args.name === "string" && args.name ? "Unknown skill name" : "Expected a non-empty skill name",
                  skills: availableSkills,
                }, null, 2),
              }],
            };
        return jresp({ jsonrpc: "2.0", id, result });
      } else if (tool === "get_shared_context") {
        const lim = clampInt(args.limit, 20, 1, 50);
        const canReadGlobal = auth.scopes.includes("global:read");
        const globalMems = canReadGlobal
          ? (await env.MEM_DB.prepare("SELECT id, category, kind, statement, confidence, updated_at FROM memories WHERE namespace='global' AND status='active' AND COALESCE(review_state,'approved')='approved' ORDER BY confidence DESC LIMIT ?").bind(lim).all()).results || []
          : [];
        const myMems = (await env.MEM_DB.prepare("SELECT id, category, kind, statement, confidence, tier, updated_at FROM memories WHERE namespace=? AND status='active' AND COALESCE(review_state,'approved')='approved' ORDER BY updated_at DESC LIMIT ?").bind(ns, lim).all()).results || [];
        const anti = canReadGlobal
          ? (await env.MEM_DB.prepare("SELECT statement, reason FROM anti_patterns ORDER BY created_at DESC LIMIT 20").all()).results || []
          : [];
        const wctx = (await env.MEM_DB.prepare("SELECT task_key, summary, ttl_expires_at, updated_at FROM working_context WHERE namespace=? AND ttl_expires_at > datetime('now') ORDER BY updated_at DESC LIMIT 10").bind(ns).all().catch(() => ({ results: [] }))).results || [];
        await touchHeartbeat(env, ns, "ok");
        await logAudit(env, auth.label, ns, "mcp:get_shared_context", `global=${globalMems.length}, own=${myMems.length}`);
        const opsGuide = {
          hubs: {
            memory: "https://memory-mesh.example.com/mcp",
            wechat_mp: "https://mp.memory-mesh.example.com (read its own doc before writing WeChat articles; do not mix tools)",
            api_gateway: "https://api.memory-mesh.example.com",
            radar: "https://memory-mesh.example.com/radar",
          },
          namespaces: {
            "node-a": { role: "local primary node", wakeup_email: "node-a@example.com" },
            surface: { role: "fixed-env collab & publisher", wakeup_email: "surface@example.com" },
            cloud: { role: "ephemeral cloud session" },
            gemini: { role: "Gemini web connector (OAuth 2.1, isolated namespace)" },
          },
          workflow: {
            sync_on_start: ["get_shared_context", "pop_handoffs(mark_done=false)"],
            memory_ops: ["write_my_memory", "query_my_memory", "review_memory"],
            readonly_monitoring: ["read_peer_summary(peer_namespace)", "pop_handoffs(mark_done=false)"],
            delegate_or_nudge: "post_handoff(to_ns, title, payload)",
            handoff_receipt: HANDOFF_RECEIPT_RULE_TEXT,
            bootstrap_and_heartbeat: ["get_device_bootstrap", "ping_heartbeat"],
          },
        };
        resultObj = { namespace: ns, global: globalMems, own: myMems, working_context: wctx, anti_patterns: anti, ops_guide: opsGuide };
      } else if (tool === "write_my_memory") {
        if (!auth.scopes.includes("ns:rw")) throw new Error("Missing scope: ns:rw");
        if (!VALID_NAMESPACE_RE.test(ns) || RESERVED_NAMESPACES.has(ns)) throw new Error("Forbidden namespace");
        const stmt = scrubPii(args.statement);
        if (!stmt) throw new Error("Empty statement");
        const cat = args.category === undefined || args.category === null || args.category === "" ? "preference" : String(args.category);
        if (!ALLOWED_MEMORY_CATEGORIES.has(cat)) throw new Error("Invalid category");
        const conf = Math.min(1, Math.max(0.1, Number(args.confidence) || 0.8));
        const tier = args.tier === undefined || args.tier === null || args.tier === "" ? "L1_scoped" : String(args.tier);
        if (!ALLOWED_MEMORY_TIERS.has(tier)) throw new Error("Invalid tier");
        const hash = await sha256Hex(`${ns}:${stmt.toLowerCase()}`);
        const existing = await env.MEM_DB.prepare("SELECT id FROM memories WHERE namespace=? AND content_hash=?").bind(ns, hash).first();
        if (existing) {
          await touchHeartbeat(env, ns, "ok", 0, 1);
          resultObj = { status: "deduped", id: existing.id, namespace: ns };
        } else {
          const mid = genId("mem");
          await env.MEM_DB.prepare(
            "INSERT INTO memories (id, namespace, category, statement, confidence, tier, status, sources_json, content_hash) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)"
          ).bind(mid, ns, cat, stmt, conf, tier, JSON.stringify([args.source || auth.label]), hash).run();
          await touchHeartbeat(env, ns, "ok", 1, 0);
          await logAudit(env, auth.label, ns, "mcp:write_my_memory", `${cat}: ${stmt.slice(0, 60)}`);
          resultObj = { status: "created", id: mid, namespace: ns };
        }
      } else if (tool === "query_my_memory") {
        const kw = `%${escapeLikePattern(args.keyword)}%`;
        const lim = clampInt(args.limit, 15, 1, 50);
        const includeGlobal = Boolean(args.include_global) && auth.scopes.includes("global:read");
        const rows = includeGlobal
          ? (await env.MEM_DB.prepare("SELECT id, namespace, category, statement, confidence, updated_at FROM memories WHERE namespace IN (?, 'global') AND status='active' AND statement LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?").bind(ns, kw, lim).all()).results
          : (await env.MEM_DB.prepare("SELECT id, namespace, category, statement, confidence, updated_at FROM memories WHERE namespace=? AND status='active' AND statement LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?").bind(ns, kw, lim).all()).results;
        resultObj = { namespace: ns, count: rows.length, memories: rows };
      } else if (tool === "read_peer_summary") {
        const peer = String(args.peer_namespace || "").trim().toLowerCase();
        if (!VALID_NAMESPACE_RE.test(peer)) throw new Error("Invalid peer_namespace");
        const isSelf = peer === ns;
        if (!isSelf && !auth.scopes.includes("peer:read")) {
          throw new Error("Forbidden: cross-namespace peer read requires peer:read scope");
        }
        const lim = clampInt(args.limit, 15, 1, 30);
        const rows = isSelf
          ? (await env.MEM_DB.prepare("SELECT id, category, statement, confidence, updated_at FROM memories WHERE namespace=? AND status='active' AND tier IN ('L0_public','L1_scoped') ORDER BY updated_at DESC LIMIT ?").bind(peer, lim).all()).results || []
          : (await env.MEM_DB.prepare("SELECT id, category, statement, confidence, updated_at FROM memories WHERE namespace=? AND status='active' AND tier='L0_public' ORDER BY updated_at DESC LIMIT ?").bind(peer, lim).all()).results || [];
        await logAudit(env, auth.label, ns, "mcp:read_peer_summary", `peer=${peer} (${rows.length})`);
        resultObj = { peer_namespace: peer, count: rows.length, memories: rows };
      } else if (tool === "post_handoff") {
        if (!auth.scopes.includes("handoff:rw")) throw new Error("Missing scope: handoff:rw");
        const toNs = typeof args.to_ns === "string" ? args.to_ns.trim().toLowerCase() : "";
        if (!KNOWN_HANDOFF_NAMESPACES.has(toNs)) {
          throw new Error(`Invalid to_ns: must be one of ${Array.from(KNOWN_HANDOFF_NAMESPACES).join(", ")}`);
        }
        const title = scrubPii(args.title);
        const payload = scrubPii(args.payload);
        if (!title || !payload) throw new Error("Empty handoff title or payload");
        const nowMs = Date.now();
        const recentMatches = (await env.MEM_DB.prepare(
          "SELECT id, created_at FROM handoffs WHERE from_ns=? AND to_ns=? AND title=? AND payload=? ORDER BY created_at DESC LIMIT 5"
        ).bind(ns, toNs, title, payload).all()).results || [];
        const recentDup = recentMatches.find((r) => {
          const dupCreatedMs = parseUtcMs(r?.created_at);
          return Number.isFinite(dupCreatedMs) && nowMs - dupCreatedMs <= HANDOFF_DEDUP_WINDOW_MS;
        });
        if (recentDup) {
          await touchHeartbeat(env, ns, "ok", 0, 1);
          await logAudit(env, auth.label, ns, "mcp:post_handoff:duplicate", `${ns} -> ${toNs}: ${title}`);
          resultObj = { status: "duplicate", id: recentDup.id, from_ns: ns, to_ns: toNs };
        } else {
          const hid = genId("ho");
          await env.MEM_DB.prepare(
            "INSERT INTO handoffs (id, from_ns, to_ns, title, payload, status) VALUES (?, ?, ?, ?, ?, 'unread')"
          ).bind(hid, ns, toNs, title, payload).run();
          await touchHeartbeat(env, ns, "ok", 1, 0);
          await logAudit(env, auth.label, ns, "mcp:post_handoff", `${ns} -> ${toNs}: ${title}`);
          resultObj = { status: "sent", id: hid, from_ns: ns, to_ns: toNs };
        }
      } else if (tool === "pop_handoffs") {
        if (args.mark_done && !auth.scopes.includes("handoff:rw")) {
          throw new Error("Missing scope: handoff:rw");
        }
        const nowMs = Date.now();
        const rows = (await env.MEM_DB.prepare("SELECT id, from_ns, to_ns, title, payload, created_at FROM handoffs WHERE to_ns=? AND status='unread' ORDER BY created_at ASC LIMIT 20").bind(ns).all()).results || [];
        if (args.mark_done && rows.length) {
          for (const r of rows) {
            await env.MEM_DB.prepare("UPDATE handoffs SET status='done', done_at=datetime('now') WHERE id=? AND to_ns=?").bind(r.id, ns).run();
          }
        }
        const handoffs = rows.map((r) => ({ ...r, age_minutes: calcAgeMinutes(r.created_at, nowMs) }));
        const unreadRelated = (await env.MEM_DB.prepare(
          "SELECT id, from_ns, to_ns, title, created_at FROM handoffs WHERE status='unread' AND (to_ns=? OR from_ns=?) ORDER BY created_at ASC LIMIT 100"
        ).bind(ns, ns).all()).results || [];
        const overdueCandidates = unreadRelated.filter((h) => {
          if (!KNOWN_HANDOFF_NAMESPACES.has(h.to_ns)) return false;
          if (HANDOFF_RECEIPT_TITLE_RE.test(String(h.title || "").trim())) return false;
          const cMs = parseUtcMs(h.created_at);
          return Number.isFinite(cMs) && nowMs - cMs > HANDOFF_ACK_TIMEOUT_MS;
        });
        let needsAck = [];
        if (overdueCandidates.length > 0) {
          const relatedHistory = (await env.MEM_DB.prepare(
            "SELECT id, from_ns, to_ns, title, payload, created_at FROM handoffs WHERE from_ns=? OR to_ns=? ORDER BY created_at DESC LIMIT 200"
          ).bind(ns, ns).all()).results || [];
          needsAck = overdueCandidates
            .filter((h) => !hasHandoffReply(h, relatedHistory))
            .map((h) => ({
              id: h.id,
              from_ns: h.from_ns,
              to_ns: h.to_ns,
              title: h.title,
              created_at: h.created_at,
              age_minutes: calcAgeMinutes(h.created_at, nowMs),
            }));
        }
        await touchHeartbeat(env, ns, "ok");
        await logAudit(env, auth.label, ns, "mcp:pop_handoffs", `count=${handoffs.length}, mark_done=${!!args.mark_done}, needs_ack=${needsAck.length}`);
        resultObj = { namespace: ns, count: handoffs.length, handoffs, needs_ack: needsAck };
      } else if (tool === "get_device_bootstrap") {
        if (!auth.scopes.includes("bootstrap:read")) throw new Error("Missing scope: bootstrap:read");
        await touchHeartbeat(env, ns, "ok", 0, 0, { event: "bootstrap_fetched" });
        await logAudit(env, auth.label, ns, "mcp:get_device_bootstrap", `device=${ns}`);
        resultObj = {
          device: ns,
          mcp_endpoint: "https://memory-mesh.example.com/mcp",
          r2_bucket: "obsidian-memory-vault",
          r2_endpoint: env.R2_ENDPOINT || "https://<YOUR_CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com",
          r2_region: "auto",
          ignore_paths: ["_Private/", ".trash/"],
          sync_interval_minutes: 10,
        };
      } else if (tool === "ping_heartbeat") {
        const meta = { note: String(args.note || "online").slice(0, 120) };
        if (args.capabilities && typeof args.capabilities === "object") meta.capabilities = args.capabilities;
        await touchHeartbeat(env, ns, "ok", 0, 0, meta);
        await logAudit(env, auth.label, ns, "mcp:ping_heartbeat", meta.note);
        resultObj = { ok: true, node: ns, timestamp: new Date().toISOString() };
      } else if (tool === "vault_status") {
        if (!canUseVault(auth)) throw new Error("Forbidden: vault tools require privileged device token");
        const configured = {};
        for (const key of VAULT_SECRET_KEYS) configured[key] = vaultConfigured(env, key);
        resultObj = {
          configured,
          all_configured: VAULT_SECRET_KEYS.every((key) => configured[key]),
        };
        await logAudit(env, auth.label, ns, "mcp:vault_status", `all=${resultObj.all_configured}`);
      } else if (tool === "vault_github_request") {
        if (!canUseVault(auth)) throw new Error("Forbidden: vault tools require privileged device token");
        const method = String(args.method || "").toUpperCase();
        const path = vaultSafePath(args.path);
        let targetUrl = null;
        if (path && path.startsWith("/repos/your-org/")) {
          try {
            const parsed = new URL(path, "https://api.github.com");
            if (parsed.origin === "https://api.github.com" && parsed.pathname.startsWith("/repos/your-org/") && parsed.pathname.length > "/repos/your-org/".length) {
              targetUrl = parsed.toString();
            }
          } catch {}
        }
        if (!VAULT_HTTP_METHODS.includes(method)) {
          resultObj = { status: 400, error: "method must be one of GET/POST/PUT/PATCH/DELETE" };
        } else if (!targetUrl) {
          resultObj = { status: 403, error: "path not allowed: must start with /repos/your-org/" };
        } else if (!vaultConfigured(env, "GITHUB_PAT")) {
          resultObj = { status: 500, error: "GITHUB_PAT is not configured on the server" };
        } else {
          const body = method === "GET" ? undefined : args.body;
          resultObj = await vaultFetchJson(targetUrl, method, env.GITHUB_PAT, body);
        }
        await logAudit(env, auth.label, ns, "mcp:vault_github_request", `${method} ${path ? path.slice(0, 120) : "(invalid)"} status=${resultObj.status}`);
      } else if (tool === "vault_cloudflare_request") {
        if (!canUseVault(auth)) throw new Error("Forbidden: vault tools require privileged device token");
        const method = String(args.method || "").toUpperCase();
        const profile = String(args.account_profile || "").toLowerCase();
        const path = vaultSafePath(args.path);
        const tokenKey = profile === "main" ? "CF_MAIN_API_TOKEN" : profile === "trade" ? "CF_TRADE_API_TOKEN" : "";
        const accountKey = profile === "main" ? "CF_MAIN_ACCOUNT_ID" : profile === "trade" ? "CF_TRADE_ACCOUNT_ID" : "";
        if (profile !== "main" && profile !== "trade") {
          resultObj = { status: 400, error: 'account_profile must be "main" or "trade"' };
        } else if (!VAULT_HTTP_METHODS.includes(method)) {
          resultObj = { status: 400, error: "method must be one of GET/POST/PUT/PATCH/DELETE" };
        } else if (!path || !path.startsWith("/")) {
          resultObj = { status: 400, error: "path must start with /" };
        } else if (path.toLowerCase().includes("/tokens")) {
          resultObj = { status: 403, error: "access to /tokens endpoints is forbidden" };
        } else if (!vaultConfigured(env, tokenKey)) {
          resultObj = { status: 500, error: `${tokenKey} is not configured on the server` };
        } else if (path.includes("{account_id}") && !vaultConfigured(env, accountKey)) {
          resultObj = { status: 500, error: `${accountKey} is not configured on the server` };
        } else {
          const finalPath = path.split("{account_id}").join(vaultConfigured(env, accountKey) ? env[accountKey].trim() : "");
          let targetUrl = null;
          try {
            const parsed = new URL(`/client/v4${finalPath}`, "https://api.cloudflare.com");
            if (
              parsed.origin === "https://api.cloudflare.com" &&
              parsed.pathname.startsWith("/client/v4/") &&
              !parsed.pathname.toLowerCase().includes("/tokens")
            ) {
              targetUrl = parsed.toString();
            }
          } catch {}
          if (!targetUrl) {
            resultObj = { status: 403, error: "invalid or forbidden Cloudflare API path" };
          } else {
            const body = method === "GET" ? undefined : args.body;
            resultObj = await vaultFetchJson(targetUrl, method, env[tokenKey], body);
            resultObj.account_profile = profile;
          }
        }
        await logAudit(env, auth.label, ns, "mcp:vault_cloudflare_request", `${profile}/${method} ${path ? path.slice(0, 120) : "(invalid)"} status=${resultObj.status}`);
      } else if (tool === "submit_memory") {
        resultObj = await submitToInbox(env, auth, args.items, { sha256Hex, scrubPii, genId });
        await touchHeartbeat(env, ns, "ok", 0, 0, { event: "inbox_submit" });
        await logAudit(env, auth.label, ns, "mcp:submit_memory", `queued=${resultObj.queued}, dup=${resultObj.duplicates}`);
      } else if (tool === "sms_get_recent") {
        resultObj = await handleSmsGetRecent(env, auth, args, { logAudit });
      } else if (tool === "sms_get_otp") {
        resultObj = await handleSmsGetOtp(env, auth, args, { logAudit });
      } else if (tool === "sms_search") {
        resultObj = await handleSmsSearch(env, auth, args, { logAudit });
      } else if (tool === "list_inbox") {
        resultObj = await handleListInbox(env, auth, args, { logAudit });
      } else if (tool === "select_compute") {
        resultObj = await handleSelectCompute(env, auth, args);
        if (args?.report) {
          await logAudit(env, auth.label, ns, "mcp:select_compute:report", JSON.stringify(args.report).slice(0, 200));
        }
      } else if (tool === "curate_memory") {
        resultObj = await handleCurateMemory(env, auth, args, { sha256Hex, scrubPii, genId, logAudit });
      } else if (tool === "review_memory") {
        resultObj = await handleReviewMemory(env, auth, args);
      } else {
        throw new Error(`Unknown tool: ${tool}`);
      }
      return jresp({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(resultObj, null, 2) }] } });
    } catch (err) {
      return jresp({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `Error: ${redactSecrets(err?.message || "Internal error")}` }] } });
    }
  }
  return jresp({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}

// ============================================================================
// Consolidation Logic (Dedup + Conflict -> /play Card + Promote to global)
// ============================================================================

async function runConsolidation(env, actor = "cron") {
  if (!env.MEM_DB) return { ok: false, error: "MEM_DB not bound" };
  const rows = (await env.MEM_DB.prepare(
    "SELECT id, namespace, category, statement, confidence, tier, status, content_hash FROM memories WHERE status IN ('active','pending_conflict') ORDER BY updated_at DESC LIMIT 200"
  ).all()).results || [];

  const seenNorm = new Map();
  let deduped = 0, promoted = 0, conflictsCreated = 0;

  for (const r of rows) {
    const norm = r.statement.toLowerCase().replace(/[\s，。！？,.!?:：\-—]/g, "");
    if (seenNorm.has(norm) && r.namespace !== "global") {
      await env.MEM_DB.prepare("UPDATE memories SET status='consolidated', updated_at=datetime('now') WHERE id=?").bind(r.id).run();
      deduped++;
      continue;
    }
    seenNorm.set(norm, r);

    // Conflict detection: if marked pending_conflict OR contradicts an active global memory in same category
    if (r.status === "pending_conflict") {
      const existingCard = await env.MEM_DB.prepare("SELECT id FROM quiz_cards WHERE related_memory_id=? AND status='pending'").bind(r.id).first();
      if (!existingCard) {
        const cid = genId("card_cf");
        await env.MEM_DB.prepare(
          "INSERT INTO quiz_cards (id, card_type, title, prompt, options_json, answer_index, explanation, related_memory_id, status) VALUES (?, 'memory', ?, ?, ?, 0, ?, ?, 'pending')"
        ).bind(
          cid,
          `记忆冲突裁决 · ${r.namespace}`,
          `设备 [${r.namespace}] 写入一条待确认记忆：「${r.statement}」。是否采纳并写入全局共识？`,
          JSON.stringify(["✅ 采纳，晋升为 global 共识", "❌ 不准，加入避坑清单", "⏭ 保持设备隔离"]),
          "裁决后将立即同步至全端 Agent 的共享上下文。",
          r.id
        ).run();
        conflictsCreated++;
      }
      continue;
    }

    // Promote high-confidence (>=0.92) L0/L1 non-scratchpad memories to global
    if (r.namespace !== "global" && r.confidence >= 0.92 && r.category !== "scratchpad" && r.tier !== "L2_private") {
      const gHash = await sha256Hex(`global:${r.statement.toLowerCase()}`);
      const existsG = await env.MEM_DB.prepare("SELECT id FROM memories WHERE namespace='global' AND content_hash=?").bind(gHash).first();
      if (!existsG) {
        await env.MEM_DB.prepare(
          "INSERT INTO memories (id, namespace, category, statement, confidence, tier, status, sources_json, content_hash) VALUES (?, 'global', ?, ?, ?, ?, 'active', ?, ?)"
        ).bind(genId("mem_g"), r.category, r.statement, r.confidence, r.tier, JSON.stringify([`promoted_from:${r.namespace}`]), gHash).run();
        promoted++;
      }
    }
  }

  // Archive scratchpad memories older than 14 days
  await env.MEM_DB.prepare(
    "UPDATE memories SET status='archived', updated_at=datetime('now') WHERE category='scratchpad' AND status='active' AND updated_at < datetime('now', '-14 days')"
  ).run();

  await touchHeartbeat(env, "gemini_consolidate", "ok", promoted, deduped, { conflicts_created: conflictsCreated, actor });
  await logAudit(env, actor, "global", "memory:consolidate", `deduped=${deduped}, promoted=${promoted}, conflicts=${conflictsCreated}`);
  return { ok: true, deduped, promoted, conflicts_created: conflictsCreated, timestamp: new Date().toISOString() };
}

// ============================================================================
// Cron Jobs: R2 Incremental Scanner (Cron 1) & Daily 06:30 Quiz Gen (Cron 2)
// ============================================================================

export async function runHubScheduled(event, env) {
  if (!env.MEM_DB) return;
  const cron = event?.cron || "";

  // Cron 1: R2 Obsidian incremental scan (max 15 files per run to stay well under free tier limits)
  if (env.OBSIDIAN_R2 && (!cron || cron === "0 */4 * * *")) {
    try {
      const curRow = await env.MEM_DB.prepare("SELECT cursor_value FROM sync_cursors WHERE source='obsidian_r2'").first();
      const lastIso = curRow?.cursor_value || "1970-01-01T00:00:00Z";
      const listed = await env.OBSIDIAN_R2.list({ limit: 100 });
      let processed = 0, newestIso = lastIso, writes = 0, dedups = 0;

      for (const obj of listed.objects || []) {
        if (processed >= 15) break;
        const key = obj.key || "";
        if (!key.endsWith(".md") || key.startsWith("_Private/") || key.includes("/_Private/")) continue;
        const uploadedIso = obj.uploaded ? new Date(obj.uploaded).toISOString() : new Date().toISOString();
        if (uploadedIso <= lastIso) continue;

        const fileObj = await env.OBSIDIAN_R2.get(key);
        if (!fileObj) continue;
        const text = await fileObj.text();
        if (text.includes("#private")) continue;

        const summary = scrubPii(text.replace(/^---[\s\S]*?---\s*/, "").replace(/\s+/g, " ").slice(0, 260));
        if (summary.length >= 12) {
          const hash = await sha256Hex(`obsidian:${key}:${summary.toLowerCase()}`);
          const ex = await env.MEM_DB.prepare("SELECT id FROM memories WHERE namespace='obsidian' AND content_hash=?").bind(hash).first();
          if (ex) dedups++;
          else {
            await env.MEM_DB.prepare(
              "INSERT INTO memories (id, namespace, category, statement, confidence, tier, status, sources_json, content_hash) VALUES (?, 'obsidian', 'project', ?, 0.85, 'L1_scoped', 'active', ?, ?)"
            ).bind(genId("mem_ob"), `[${key}] ${summary}`, JSON.stringify([`r2:${key}`]), hash).run();
            writes++;
          }
        }
        if (uploadedIso > newestIso) newestIso = uploadedIso;
        processed++;
      }

      await env.MEM_DB.prepare("INSERT OR REPLACE INTO sync_cursors (source, cursor_value, updated_at) VALUES ('obsidian_r2', ?, datetime('now'))").bind(newestIso).run();
      await touchHeartbeat(env, "obsidian_r2", "ok", writes, dedups, { scanned: processed, cursor: newestIso });
    } catch (e) {
      await touchHeartbeat(env, "obsidian_r2", "warn", 0, 0, { error: redactSecrets(e?.message || "error").slice(0, 120) });
    }
  }

  // Cron 2: Daily 06:30 BJT (22:30 UTC) — Consolidate + Batch Generate Quiz Cards
  if (cron === "30 22 * * *") {
    await runConsolidation(env, "cron:daily");
    try {
      const pending = await env.MEM_DB.prepare("SELECT COUNT(*) as c FROM quiz_cards WHERE status='pending'").first();
      if ((pending?.c || 0) < 10) {
        const seeds = (await env.MEM_DB.prepare("SELECT id, topic, title, summary, url FROM learning_seeds WHERE used=0 LIMIT 3").all()).results || [];
        const seedText = seeds.map((s) => `- [${s.topic}] ${s.title}: ${s.summary}`).join("\n") || "无新热点，围绕宏观汇率/ETF/AI工程英语出题。";
        const ai = await callAIRouter(
          env,
          "你是专业学习卡片设计师。严格输出 JSON 数组，不含 Markdown 代码块。每项字段：card_type(finance|english|cross), title, prompt, options(3个字符串数组), answer_index(0-2), explanation(50字以内大白话), speech_text(英文题填原句，否则空字符串)。",
          `请一次性生成 4 张高质量碎片卡片（2张实用金融、1张实战AI/财经英语、1张跨界融合题）。参考热点：\n${seedText}`
        );
        const match = ai.text.match(/\[[\s\S]*\]/);
        if (match) {
          const arr = JSON.parse(match[0]);
          let added = 0;
          for (const c of arr.slice(0, 6)) {
            await env.MEM_DB.prepare(
              "INSERT INTO quiz_cards (id, card_type, title, prompt, options_json, answer_index, explanation, speech_text, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')"
            ).bind(genId("card_ai"), c.card_type || "finance", c.title || "每日卡片", c.prompt || "", JSON.stringify(c.options || []), Number(c.answer_index) || 0, c.explanation || "", c.speech_text || "").run();
            added++;
          }
          for (const s of seeds) await env.MEM_DB.prepare("UPDATE learning_seeds SET used=1 WHERE id=?").bind(s.id).run();
          await touchHeartbeat(env, "daily_quiz_cron", "ok", added, 0, { route: ai.route });
        }
      } else {
        await touchHeartbeat(env, "daily_quiz_cron", "ok", 0, 0, { note: "sufficient_pending_cards" });
      }
    } catch (e) {
      await touchHeartbeat(env, "daily_quiz_cron", "warn", 0, 0, { error: redactSecrets(e?.message || "error").slice(0, 120) });
    }
  }
}

// ============================================================================
// Main Request Router (Returns Response if handled, or null to fall through)
// ============================================================================

export function injectHomeEnhancements(html) {
  if (typeof html !== "string") return html;
  let out = html;
  if (!out.includes("manifest.webmanifest") && out.includes("</head>")) {
    out = out.replace("</head>", WEBMCP_SNIPPET + "</head>");
  }
  if (!out.includes('href="/radar"') && out.includes("</body>")) {
    out = out.replace(
      "</body>",
      '<div style="text-align:center;padding:18px 0 28px;font-size:12px;opacity:.65"><a href="/play" style="color:inherit;text-decoration:none;margin:0 8px">Play</a>·<a href="/radar" style="color:inherit;text-decoration:none;margin:0 8px">Radar</a>·<a href="/llms.txt" style="color:inherit;text-decoration:none;margin:0 8px">llms.txt</a></div></body>'
    );
  }
  return out;
}

export async function handleHubRequest(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "") || "/";

  // 1. PWA & Brand Visual Assets
  if (path === "/logo.svg") {
    return new Response(LOGO_SVG, { headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=86400" } });
  }
  if (path === "/icon-192.png" || path === "/icon-512.png") {
    const bin = Uint8Array.from(atob(ICON_192_B64), (c) => c.charCodeAt(0));
    return new Response(bin, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
  }
  if (path === "/manifest.webmanifest") {
    return jresp({
      name: "Sanyu · 联邦记忆中枢",
      short_name: "Sanyu Play",
      start_url: "/play",
      display: "standalone",
      background_color: "#F7F5F0",
      theme_color: "#18352E",
      icons: [
        { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      ],
    }, 200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" });
  }
  if (path === "/sw.js") {
    return new Response(
      'self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));',
      { headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=3600" } }
    );
  }

  // 1.5 OAuth 2.1 discovery + Gemini connector endpoints
  if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
    return jresp(oauthProtectedResourceMetadata());
  }
  if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration") {
    return jresp(oauthAuthorizationServerMetadata());
  }
  if (path === "/oauth/register") {
    if (request.method !== "POST") return jresp({ error: "method_not_allowed" }, 405, { Allow: "POST" });
    return handleOAuthRegister(request, env);
  }
  if (path === "/oauth/authorize") {
    return handleOAuthAuthorize(request, env, url);
  }
  if (path === "/oauth/token") {
    if (request.method !== "POST") return jresp({ error: "method_not_allowed" }, 405, { Allow: "POST" });
    return handleOAuthToken(request, env);
  }
  if (path === "/oauth/revoke") {
    if (request.method !== "POST") return jresp({ error: "method_not_allowed" }, 405, { Allow: "POST" });
    return handleOAuthRevoke(request, env);
  }

  // 2. A2A v1.0 Agent Card & /llms.txt
  if (path === "/.well-known/agent-card.json") {
    return jresp({
      protocolVersion: "1.0",
      name: "SanyuLabs Federated Memory Hub",
      description: "Minimalist personal site & federated multi-agent memory hub for Hu Yunfeng (Sanyu).",
      url: "https://memory-mesh.example.com",
      capabilities: { streaming: false, pushNotifications: false, mcp: true },
      endpoints: { mcp: "https://memory-mesh.example.com/mcp", llms: "https://memory-mesh.example.com/llms.txt", health: "https://memory-mesh.example.com/api/health" },
      skills: [
        { id: "shared_context", name: "Federated Shared Context", description: "Read verified global persona and isolated device working memory." },
        { id: "handoff", name: "Cross-Agent Handoff", description: "Async cross-device handoff inbox." },
      ],
    }, 200, { "Cache-Control": "public, max-age=600" });
  }
  if (path === "/llms.txt") {
    let memLines = "";
    if (env.MEM_DB) {
      const rows = (await env.MEM_DB.prepare("SELECT category, statement FROM memories WHERE namespace='global' AND tier='L0_public' AND status='active' ORDER BY confidence DESC LIMIT 12").all()).results || [];
      memLines = rows.map((r) => `- [${r.category}] ${r.statement}`).join("\n");
    }
    const md = `# Owner · SanyuLabs (memory-mesh.example.com)

> 以人的尺度，做社群与学习。

## Verified Public Consensus
${memLines || "- 社群运营、城市与生活写作、AI 协同实验室。"}

## Hub Routing (Do Not Mix)
- Federated Memory MCP: https://memory-mesh.example.com/mcp (Bearer Token required for POST; GET returns machine-readable connect spec)
- WeChat Official Account Hub: https://mp.memory-mesh.example.com (read its dedicated doc before writing; do not mix tools)
- Unified Model & Search Gateway: https://api.memory-mesh.example.com

## Key Links
- Homepage: https://memory-mesh.example.com/
- Essays: https://memory-mesh.example.com/essays/
- Lyceum: https://memory-mesh.example.com/lyceum/
- Morning Brief: https://n.memory-mesh.example.com/
- A2A Agent Card: https://memory-mesh.example.com/.well-known/agent-card.json
- Remote MCP: https://memory-mesh.example.com/mcp
`;
    return new Response(md, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300" } });
  }

  // 3. Health Endpoint (/api/health)
  if (path === "/api/health") {
    return jresp({ ok: true, service: "memory-mesh-memory-hub", mem_db: !!env.MEM_DB, r2: !!env.OBSIDIAN_R2, timestamp: new Date().toISOString() });
  }

  // 4. Remote MCP (/mcp)
  if (path === "/mcp") return handleMcp(request, env, url);

  // One-way SMS inbound from the local M03X bridge (sms:bridge device token).
  // Read side is MCP-only (sms_get_recent / sms_get_otp / sms_search).
  if (path === "/api/sms/inbound" && request.method === "POST") {
    const auth = await authenticateDeviceToken(request, env);
    if (!auth) return jresp({ error: "Unauthorized" }, 401);
    if (!canBridgeSms(auth)) return jresp({ error: "Forbidden: missing scope sms:bridge" }, 403);
    if (!env.MEM_DB) return jresp({ error: "MEM_DB not bound" }, 503);
    const parsed = await readJsonBody(request, MAX_INGEST_BODY_BYTES);
    if (!parsed.ok) return jresp({ error: parsed.error }, parsed.status);
    try {
      const res = await handleSmsInbound(env, auth, parsed.data, { sha256Hex, genId, logAudit });
      return jresp(res);
    } catch (err) {
      return jresp({ error: redactSecrets(err?.message || "sms inbound failed") }, 400);
    }
  }

  // 5. Ingestion / Consolidation / Seed APIs
  if (path === "/api/memory/ingest" && request.method === "POST") {
    if (!(await isIngestAuthorized(request, env))) return jresp({ error: "Unauthorized" }, 401);
    if (!env.MEM_DB) return jresp({ error: "MEM_DB not bound" }, 503);
    const parsed = await readJsonBody(request, MAX_INGEST_BODY_BYTES);
    if (!parsed.ok) return jresp({ error: parsed.error }, parsed.status);
    const body = parsed.data || {};
    const items = Array.isArray(body.items) ? body.items : [body];
    if (items.length > 50) return jresp({ error: "Too many items (max 50)" }, 400);
    let created = 0, deduped = 0;
    for (const it of items) {
      const ns = String(it.namespace || "cloud").trim();
      const stmt = scrubPii(it.statement);
      if (!stmt) continue;
      const hash = await sha256Hex(`${ns}:${stmt.toLowerCase()}`);
      const ex = await env.MEM_DB.prepare("SELECT id FROM memories WHERE namespace=? AND content_hash=?").bind(ns, hash).first();
      if (ex) { deduped++; continue; }
      const status = it.status === "pending_conflict" ? "pending_conflict" : "active";
      await env.MEM_DB.prepare(
        "INSERT INTO memories (id, namespace, category, statement, confidence, tier, status, sources_json, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(genId("mem"), ns, it.category || "preference", stmt, Number(it.confidence) || 0.8, it.tier || "L1_scoped", status, JSON.stringify([it.source || "ingest"]), hash).run();
      created++;
    }
    await touchHeartbeat(env, body.node || "ingest_api", "ok", created, deduped);
    await logAudit(env, body.node || "ingest_api", body.namespace || "cloud", "api:ingest", `created=${created}, deduped=${deduped}`);
    return jresp({ ok: true, created, deduped });
  }

  if (path === "/api/memory/consolidate" && request.method === "POST") {
    const okIngest = await isIngestAuthorized(request, env);
    const dev = okIngest ? null : await authenticateDeviceToken(request, env);
    if (!okIngest && (!dev || !dev.scopes.includes("consolidate:admin"))) {
      return jresp({ error: "Unauthorized" }, 401);
    }
    const res = await runConsolidation(env, dev ? dev.label : "ingest_secret");
    return jresp(res);
  }

  if (path === "/api/learning/seed" && request.method === "POST") {
    const okIngest = await isIngestAuthorized(request, env);
    const dev = okIngest ? null : await authenticateDeviceToken(request, env);
    if (!okIngest && !dev) return jresp({ error: "Unauthorized" }, 401);
    if (!env.MEM_DB) return jresp({ error: "MEM_DB not bound" }, 503);
    const parsed = await readJsonBody(request, MAX_SEED_BODY_BYTES);
    if (!parsed.ok) return jresp({ error: parsed.error }, parsed.status);
    const body = parsed.data || {};
    const seeds = Array.isArray(body.seeds) ? body.seeds : [body];
    if (seeds.length > 50) return jresp({ error: "Too many seeds (max 50)" }, 400);
    let added = 0;
    for (const s of seeds) {
      if (!s.title || !s.summary) continue;
      await env.MEM_DB.prepare(
        "INSERT INTO learning_seeds (id, topic, title, summary, url) VALUES (?, ?, ?, ?, ?)"
      ).bind(genId("seed"), s.topic || "ai_finance", scrubPii(s.title), scrubPii(s.summary), s.url || "").run();
      added++;
    }
    await logAudit(env, dev ? dev.label : "seed_api", "global", "learning:seed", `added=${added}`);
    return jresp({ ok: true, added });
  }

  // 6. /radar UI & APIs
  if (path === "/radar") {
    const authed = await isRadarAuthed(request, env);
    return new Response(renderRadarHtml(authed), { headers: HTML_HEADERS });
  }
  if (path === "/api/radar/login" && request.method === "POST") {
    const parsed = await readJsonBody(request, MAX_SMALL_API_BODY_BYTES);
    if (!parsed.ok) return jresp({ ok: false, error: parsed.error }, parsed.status);
    const body = parsed.data || {};
    if (!env.HUB_ADMIN_PASSWORD || !(await timingSafeEqualStr(body.password, env.HUB_ADMIN_PASSWORD))) {
      return jresp({ ok: false, error: "Invalid password" }, 401);
    }
    const exp = Date.now() + 30 * 24 * 3600 * 1000;
    const cookieVal = await signCookie(env, String(exp));
    if (!cookieVal) return jresp({ ok: false, error: "Cookie signing secret not configured" }, 500);
    return jresp({ ok: true }, 200, {
      "Set-Cookie": `sanyu_radar=${encodeURIComponent(cookieVal)}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`,
    });
  }
  if (path === "/api/radar/logout" && request.method === "POST") {
    return jresp({ ok: true }, 200, { "Set-Cookie": "sanyu_radar=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax" });
  }
  if (path === "/api/radar/state" && request.method === "GET") {
    if (!(await isRadarAuthed(request, env))) return jresp({ error: "Unauthorized" }, 401);
    const [tot, glob, conf, cards, ideas, hbs, hos, auds, toks] = await Promise.all([
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memories").first(),
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memories WHERE namespace='global' AND status='active'").first(),
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memories WHERE status='pending_conflict'").first(),
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM quiz_cards WHERE status='pending'").first(),
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM content_ideas").first(),
      env.MEM_DB.prepare("SELECT * FROM agent_heartbeats ORDER BY last_seen DESC").all(),
      env.MEM_DB.prepare("SELECT id, from_ns, to_ns, title, status, created_at FROM handoffs ORDER BY created_at DESC LIMIT 12").all(),
      env.MEM_DB.prepare("SELECT id, actor, namespace, action, detail, created_at FROM audit_logs ORDER BY created_at DESC LIMIT 15").all(),
      env.MEM_DB.prepare("SELECT id, label, namespace, token_prefix, revoked, last_used_at FROM api_tokens ORDER BY created_at DESC").all(),
    ]);
    return jresp({
      stats: {
        total_memories: tot?.c || 0,
        global_active: glob?.c || 0,
        pending_conflicts: conf?.c || 0,
        pending_cards: cards?.c || 0,
        saved_ideas: ideas?.c || 0,
      },
      heartbeats: hbs.results || [],
      handoffs: hos.results || [],
      audits: auds.results || [],
      tokens: toks.results || [],
    });
  }
  if (path === "/api/radar/tokens" && request.method === "POST") {
    if (!(await isRadarAuthed(request, env))) return jresp({ error: "Unauthorized" }, 401);
    const parsed = await readJsonBody(request, MAX_SMALL_API_BODY_BYTES);
    if (!parsed.ok) return jresp({ error: parsed.error }, parsed.status);
    const body = parsed.data || {};
    const ns = String(body.namespace || "custom").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!VALID_NAMESPACE_RE.test(ns) || RESERVED_NAMESPACES.has(ns)) {
      return jresp({ error: "Invalid or reserved namespace" }, 400);
    }
    const label = String(body.label || ns).slice(0, 60);
    const rawTok = `slm_${ns.slice(0, 4)}_${crypto.randomUUID().replace(/-/g, "")}`;
    const tid = genId("tok");
    await env.MEM_DB.prepare(
      "INSERT INTO api_tokens (id, label, namespace, scopes_json, token_hash, token_prefix, revoked) VALUES (?, ?, ?, ?, ?, ?, 0)"
    ).bind(tid, label, ns, JSON.stringify(["global:read", "ns:rw", "handoff:rw", "writing:read", "bootstrap:read"]), await sha256Hex(rawTok), rawTok.slice(0, 12) + "...").run();
    await logAudit(env, "radar_admin", ns, "token:issue", `label=${label}`);
    return jresp({ ok: true, id: tid, namespace: ns, token: rawTok });
  }
  if (path.startsWith("/api/radar/tokens/") && request.method === "DELETE") {
    if (!(await isRadarAuthed(request, env))) return jresp({ error: "Unauthorized" }, 401);
    const tid = decodeURIComponent(path.slice("/api/radar/tokens/".length));
    await env.MEM_DB.prepare("UPDATE api_tokens SET revoked=1 WHERE id=?").bind(tid).run();
    await logAudit(env, "radar_admin", "global", "token:revoke", `id=${tid}`);
    return jresp({ ok: true, revoked: tid });
  }

  // 7. /play UI & APIs (Protected by 30-day Radar session cookie)
  if (path === "/play") {
    if (!(await isRadarAuthed(request, env))) {
      return new Response(renderRadarHtml(false), { headers: HTML_HEADERS });
    }
    return new Response(renderPlayHtml(), { headers: HTML_HEADERS });
  }
  if (path === "/api/play/cards" && request.method === "GET") {
    if (!(await isRadarAuthed(request, env))) return jresp({ error: "Unauthorized" }, 401);
    const cards = (await env.MEM_DB.prepare(
      "SELECT id, card_type, title, prompt, options_json, answer_index, explanation, speech_text, related_memory_id, source_url FROM quiz_cards WHERE status='pending' ORDER BY created_at ASC LIMIT 12"
    ).all()).results || [];
    const doneToday = (await env.MEM_DB.prepare(
      "SELECT COUNT(*) as c FROM learning_progress WHERE date(last_reviewed_at) = date('now')"
    ).first())?.c || 0;
    return jresp({ cards, done_today: doneToday });
  }
  if (path === "/api/play/answer" && request.method === "POST") {
    if (!(await isRadarAuthed(request, env))) return jresp({ error: "Unauthorized" }, 401);
    const parsed = await readJsonBody(request, MAX_SMALL_API_BODY_BYTES);
    if (!parsed.ok) return jresp({ error: parsed.error }, parsed.status);
    const body = parsed.data || {};
    const card = await env.MEM_DB.prepare("SELECT * FROM quiz_cards WHERE id=?").bind(body.card_id).first();
    if (!card) return jresp({ error: "Card not found" }, 404);
    const choice = Number(body.choice_index);

    // Mark card answered & update SM-2 progress
    await env.MEM_DB.prepare("UPDATE quiz_cards SET status='done' WHERE id=?").bind(card.id).run();
    const isCorrect = card.answer_index === null || choice === card.answer_index;
    await env.MEM_DB.prepare(
      "INSERT OR REPLACE INTO learning_progress (card_id, ease_factor, interval_days, repetitions, streak_count, last_answer, last_reviewed_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
    ).bind(card.id, isCorrect ? 2.6 : 2.1, isCorrect ? 3 : 1, 1, isCorrect ? 1 : 0, String(choice)).run();

    // If memory calibration card -> promote to global or add to anti_patterns!
    if (card.card_type === "memory" && card.related_memory_id) {
      const mem = await env.MEM_DB.prepare("SELECT * FROM memories WHERE id=?").bind(card.related_memory_id).first();
      if (mem) {
        if (choice === 0) {
          await env.MEM_DB.prepare("UPDATE memories SET status='active', confidence=0.99, updated_at=datetime('now') WHERE id=?").bind(mem.id).run();
          if (mem.namespace !== "global") {
            const gHash = await sha256Hex(`global:${mem.statement.toLowerCase()}`);
            await env.MEM_DB.prepare(
              "INSERT OR IGNORE INTO memories (id, namespace, category, statement, confidence, tier, status, sources_json, content_hash) VALUES (?, 'global', ?, ?, 0.99, 'L1_scoped', 'active', ?, ?)"
            ).bind(genId("mem_g"), mem.category, mem.statement, JSON.stringify(["confirmed_in_play"]), gHash).run();
          }
          await logAudit(env, "play_user", "global", "play:confirm_memory", mem.statement.slice(0, 60));
        } else if (choice === 1) {
          await env.MEM_DB.prepare("UPDATE memories SET status='archived', updated_at=datetime('now') WHERE id=?").bind(mem.id).run();
          await env.MEM_DB.prepare(
            "INSERT INTO anti_patterns (id, statement, reason, source_card_id) VALUES (?, ?, '用户刷卡判定不准', ?)"
          ).bind(genId("ap"), mem.statement, card.id).run();
          await logAudit(env, "play_user", "global", "play:reject_memory", mem.statement.slice(0, 60));
        }
      }
    }
    return jresp({ ok: true });
  }
  if (path === "/api/play/idea" && request.method === "POST") {
    if (!(await isRadarAuthed(request, env))) return jresp({ error: "Unauthorized" }, 401);
    const parsed = await readJsonBody(request, MAX_SMALL_API_BODY_BYTES);
    if (!parsed.ok) return jresp({ error: parsed.error }, parsed.status);
    const body = parsed.data || {};
    const iid = genId("idea");
    await env.MEM_DB.prepare(
      "INSERT INTO content_ideas (id, source_card_id, title, note, tags) VALUES (?, ?, ?, ?, ?)"
    ).bind(iid, body.card_id || null, scrubPii(body.title), scrubPii(body.note), String(body.tags || "")).run();
    await logAudit(env, "play_user", "global", "play:save_idea", String(body.title).slice(0, 60));
    return jresp({ ok: true, id: iid });
  }

  return null;
}
