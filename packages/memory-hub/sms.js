// ============================================================================
// SMS read-only module (M03X bridge -> D1 sms_messages -> MCP read tools)
//
// Boundary rules (owner-set, do not relax):
// - Read-only: no send / delete tool exists, inbound is one-way bridge push.
// - OTP codes are returned ONLY by sms_get_otp, for the immediate login at
//   hand. sms_get_recent / sms_search mask OTP digits in the body.
// - Audit logs record counts/ages only, never message bodies or codes.
// ============================================================================

const OTP_KEYWORD_RE =
  /(验证码|校验码|动态码|确认码|安全码|verification code|verify code|one[- ]time (?:code|password|pin)|\botp\b)/gi;

export function extractOtp(body) {
  const text = String(body || "");
  const keywords = [...text.matchAll(OTP_KEYWORD_RE)];
  if (!keywords.length) return null;
  const candidates = [...text.matchAll(/(?<!\d)(\d{4,8})(?!\d)/g)].filter(
    (c) => !/尾号\s*$/.test(text.slice(Math.max(0, c.index - 6), c.index))
  );
  if (!candidates.length) return null;
  let best = null;
  let bestDist = Infinity;
  for (const cand of candidates) {
    for (const kw of keywords) {
      const dist = Math.abs(cand.index - kw.index);
      if (dist < bestDist) {
        bestDist = dist;
        best = cand[1];
      }
    }
  }
  // Code must sit near a keyword; far-away digit runs are amounts/dates.
  return bestDist <= 40 ? best : null;
}

export function maskOtpInBody(body, otpCode) {
  const text = String(body || "");
  if (otpCode) return text.split(otpCode).join("••••••");
  return text.replace(/(?<!\d)\d{4,8}(?!\d)/g, "••••••");
}

function scopesOf(auth) {
  return Array.isArray(auth?.scopes) ? auth.scopes : [];
}

// Who may read SMS via MCP: explicit sms:read device tokens, the curator,
// and the Gemini OAuth namespace (owner requirement: Gemini can read).
export function canReadSms(auth) {
  if (!auth || auth.id === "shared_temp_token") return false;
  const scopes = scopesOf(auth);
  if (scopes.includes("sms:read") || scopes.includes("memory:curate")) return true;
  return auth.oauth === true && auth.namespace === "gemini";
}

// Who may push inbound SMS: dedicated bridge device tokens only.
export function canBridgeSms(auth) {
  if (!auth || auth.id === "shared_temp_token" || auth.oauth) return false;
  return scopesOf(auth).includes("sms:bridge");
}

export const SMS_TOOLS = [
  {
    name: "sms_get_recent",
    description:
      "只读查看机主副卡（M03X随身WiFi）最近收到的短信，按收到时间倒序。验证码类短信正文中的验证码数字会被打码；取验证码请用 sms_get_otp。无发送/删除功能。需要 sms:read / memory:curate scope，或 Gemini OAuth 命名空间。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "返回条数（1-50，默认 10）" },
        since_minutes: { type: "number", description: "只看最近多少分钟内的短信（可选）" },
      },
    },
  },
  {
    name: "sms_get_otp",
    description:
      "只读获取最近一条未过期的短信验证码，仅供当次登录使用：用完即弃，不要记录、转述或写入记忆/日志。可用 sender（发送方号码片段）或 keyword（正文关键词，如平台名）过滤。无发送/删除功能。需要 sms:read / memory:curate scope，或 Gemini OAuth 命名空间。",
    inputSchema: {
      type: "object",
      properties: {
        max_age_minutes: { type: "number", description: "验证码最大年龄分钟数（1-120，默认 15）" },
        sender: { type: "string", description: "发送方号码片段过滤（可选）" },
        keyword: { type: "string", description: "正文关键词过滤，如平台名（可选）" },
      },
    },
  },
  {
    name: "sms_search",
    description:
      "只读按关键词搜索机主副卡历史短信（匹配发送方或正文），按收到时间倒序。验证码类短信正文中的验证码数字会被打码。无发送/删除功能。需要 sms:read / memory:curate scope，或 Gemini OAuth 命名空间。",
    inputSchema: {
      type: "object",
      properties: {
        keyword: { type: "string", description: "搜索关键词（必填）" },
        limit: { type: "number", description: "返回条数（1-50，默认 10）" },
      },
      required: ["keyword"],
    },
  },
];

const SMS_TABLE_DDL = [
  `CREATE TABLE IF NOT EXISTS sms_messages (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    from_addr TEXT NOT NULL,
    body TEXT NOT NULL,
    received_at TEXT,
    device_id TEXT,
    is_otp INTEGER NOT NULL DEFAULT 0,
    otp_code TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  "CREATE INDEX IF NOT EXISTS idx_sms_messages_created ON sms_messages(created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_sms_messages_otp ON sms_messages(is_otp, created_at DESC)",
];

let smsTableReady = null;
export async function ensureSmsTable(env) {
  if (!env?.MEM_DB) throw new Error("MEM_DB not bound");
  if (!smsTableReady) {
    smsTableReady = (async () => {
      for (const ddl of SMS_TABLE_DDL) await env.MEM_DB.prepare(ddl).run();
    })().catch((err) => {
      smsTableReady = null;
      throw err;
    });
  }
  return smsTableReady;
}

function clampInt(value, defaultVal, min, max) {
  if (value === undefined || value === null || value === "" || typeof value === "boolean") return defaultVal;
  const n = Number(value);
  if (!Number.isFinite(n)) return defaultVal;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function escapeLikePattern(raw) {
  return String(raw || "").trim().replace(/[\\%_]/g, "\\$&");
}

// Accept ISO strings and the M03X device format "YY,MM,DD,HH,MM,SS,+8".
export function normalizeReceivedAt(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const dev = s.match(/^(\d{2}),(\d{2}),(\d{2}),(\d{2}),(\d{2}),(\d{2}),([+-]\d{1,2})$/);
  if (dev) {
    const [, yy, mo, dd, hh, mi, ss, tz] = dev;
    const sign = tz.startsWith("-") ? "-" : "+";
    const tzh = String(Math.abs(Number(tz))).padStart(2, "0");
    const ms = Date.parse(`20${yy}-${mo}-${dd}T${hh}:${mi}:${ss}${sign}${tzh}:00`);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function rowTimeMs(row) {
  for (const v of [row?.received_at, row?.created_at]) {
    if (!v) continue;
    const s = String(v).includes("T") ? String(v) : String(v).replace(" ", "T") + "Z";
    const ms = Date.parse(s);
    if (!Number.isNaN(ms)) return ms;
  }
  return NaN;
}

function publicRow(row) {
  const isOtp = Number(row.is_otp) === 1;
  return {
    id: row.id,
    from: row.from_addr,
    body: isOtp ? maskOtpInBody(row.body, row.otp_code) : row.body,
    received_at: row.received_at || row.created_at,
    is_otp: isOtp,
    device_id: row.device_id || null,
  };
}

const SMS_SELECT =
  "SELECT id, from_addr, body, received_at, device_id, is_otp, otp_code, created_at FROM sms_messages";

// One-way inbound push from the local bridge. Idempotent on idempotency_key.
export async function handleSmsInbound(env, auth, payload, { sha256Hex, genId, logAudit } = {}) {
  if (!canBridgeSms(auth)) throw new Error("Forbidden: missing scope sms:bridge");
  await ensureSmsTable(env);
  const items = Array.isArray(payload?.messages) ? payload.messages : [payload];
  if (!items.length || items.length > 50) throw new Error("messages must contain 1-50 items");
  let inserted = 0;
  let deduped = 0;
  const ids = [];
  for (const item of items) {
    const from = String(item?.from || "").trim().slice(0, 32);
    const body = String(item?.body || "").trim().slice(0, 2000);
    if (!from || !body) throw new Error("each message requires non-empty from and body");
    const receivedAt = normalizeReceivedAt(item?.received_at);
    const deviceId = String(item?.device_id || auth.namespace || "").trim().slice(0, 64) || null;
    let idem = String(item?.idempotency_key || "").trim().slice(0, 128);
    if (!idem) idem = await sha256Hex(`${from}|${receivedAt || ""}|${body}`);
    const existing = await env.MEM_DB.prepare(
      "SELECT id FROM sms_messages WHERE idempotency_key = ?"
    ).bind(idem).first();
    if (existing) {
      deduped++;
      ids.push(existing.id);
      continue;
    }
    const otp = extractOtp(body);
    const id = genId("sms");
    try {
      await env.MEM_DB.prepare(
        "INSERT INTO sms_messages (id, idempotency_key, from_addr, body, received_at, device_id, is_otp, otp_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(id, idem, from, body, receivedAt, deviceId, otp ? 1 : 0, otp).run();
      inserted++;
      ids.push(id);
    } catch (err) {
      if (/unique|constraint/i.test(String(err?.message || ""))) {
        deduped++;
      } else {
        throw err;
      }
    }
  }
  if (typeof logAudit === "function") {
    await logAudit(env, auth.label, auth.namespace, "sms:inbound", `inserted=${inserted}, deduped=${deduped}`);
  }
  return { ok: true, inserted, deduped, ids };
}

function requireSmsRead(auth) {
  if (!canReadSms(auth)) {
    throw new Error("Forbidden: SMS read requires sms:read / memory:curate scope or the Gemini OAuth namespace");
  }
}

export async function handleSmsGetRecent(env, auth, args = {}, { logAudit } = {}) {
  requireSmsRead(auth);
  await ensureSmsTable(env);
  const limit = clampInt(args?.limit, 10, 1, 50);
  const sinceMinutes = clampInt(args?.since_minutes, 0, 0, 60 * 24 * 30);
  const fetchLimit = sinceMinutes > 0 ? 50 : limit;
  const rows =
    (await env.MEM_DB.prepare(`${SMS_SELECT} ORDER BY COALESCE(received_at, replace(created_at,' ','T') || 'Z') DESC, id DESC LIMIT ?`).bind(fetchLimit).all())
      ?.results || [];
  const cutoff = sinceMinutes > 0 ? Date.now() - sinceMinutes * 60_000 : null;
  const picked = rows
    .filter((r) => cutoff === null || rowTimeMs(r) >= cutoff)
    .slice(0, limit)
    .map(publicRow);
  if (typeof logAudit === "function") {
    await logAudit(env, auth.label, auth.namespace, "mcp:sms_get_recent", `returned=${picked.length}`);
  }
  return { count: picked.length, messages: picked };
}

export async function handleSmsGetOtp(env, auth, args = {}, { logAudit } = {}) {
  requireSmsRead(auth);
  await ensureSmsTable(env);
  const maxAgeMinutes = clampInt(args?.max_age_minutes, 15, 1, 120);
  const sender = String(args?.sender || "").trim();
  const keyword = String(args?.keyword || "").trim().toLowerCase();
  const rows =
    (await env.MEM_DB.prepare(
      `${SMS_SELECT} WHERE is_otp=1 AND otp_code IS NOT NULL ORDER BY COALESCE(received_at, replace(created_at,' ','T') || 'Z') DESC, id DESC LIMIT ?`
    ).bind(20).all())?.results || [];
  const now = Date.now();
  let found = null;
  for (const row of rows) {
    const t = rowTimeMs(row);
    if (Number.isNaN(t) || now - t > maxAgeMinutes * 60_000 || t - now > 5 * 60_000) continue;
    if (sender && !String(row.from_addr || "").includes(sender)) continue;
    if (keyword && !String(row.body || "").toLowerCase().includes(keyword)) continue;
    found = { row, ageMinutes: Math.max(0, Math.round((now - t) / 60_000)) };
    break;
  }
  if (typeof logAudit === "function") {
    await logAudit(
      env,
      auth.label,
      auth.namespace,
      "mcp:sms_get_otp",
      found ? `found=1, age_minutes=${found.ageMinutes}` : "found=0"
    );
  }
  if (!found) return { found: false, max_age_minutes: maxAgeMinutes };
  return {
    found: true,
    code: found.row.otp_code,
    from: found.row.from_addr,
    received_at: found.row.received_at || found.row.created_at,
    age_minutes: found.ageMinutes,
    note: "仅供当次登录，用完即弃，不要记录或转述。",
  };
}

export async function handleSmsSearch(env, auth, args = {}, { logAudit } = {}) {
  requireSmsRead(auth);
  await ensureSmsTable(env);
  const keyword = String(args?.keyword || "").trim();
  if (!keyword) throw new Error("keyword is required");
  const limit = clampInt(args?.limit, 10, 1, 50);
  const pat = `%${escapeLikePattern(keyword)}%`;
  const rows =
    (await env.MEM_DB.prepare(
      `${SMS_SELECT} WHERE (from_addr LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\') ORDER BY COALESCE(received_at, replace(created_at,' ','T') || 'Z') DESC, id DESC LIMIT ?`
    ).bind(pat, pat, limit).all())?.results || [];
  if (typeof logAudit === "function") {
    await logAudit(env, auth.label, auth.namespace, "mcp:sms_search", `returned=${rows.length}`);
  }
  return { count: rows.length, messages: rows.map(publicRow) };
}
