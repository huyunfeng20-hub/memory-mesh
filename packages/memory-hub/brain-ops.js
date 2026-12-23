// ============================================================================
// SanyuLabs Brain Ops — Memory Inbox (append-only) + Compute Router (select_compute)
//
// Design philosophy (approved by Owner on 2026-12-07):
//   1. Contributors (Muse / Hermes / Antigravity / OpenCode / other PCs) may only
//      SUBMIT memory material into an append-only inbox. Formal memories are
//      curated exclusively by the single curator token (scope `memory:curate`).
//   2. The inbox is always online; if the curator is rate-limited, items simply
//      queue up and are processed once the curator recovers.
//   3. select_compute = "what capability does this task need" + "which pool has
//      headroom and is the best deal right now (expiring-soon first)", with an
//      automatic circuit breaker: a pool that hits its wall is frozen until its
//      next reset, then auto-thawed. Pools without an API are never guessed.
//
// Policy below is the single source of truth for pool semantics. Only the
// curator (top model) may change it, via git commit + deploy.
// ============================================================================

export const COMPUTE_POLICY_VERSION = "2026-12-07.v1";

const BJT_OFFSET_MS = 8 * 3600 * 1000; // Beijing time, no DST
const HOUR_MS = 3600 * 1000;

// reset: { type: "daily"|"weekly"|"monthly", hh, mm, dow?(0=Sun), day? }
export const COMPUTE_POOLS = {
  flow: {
    label: "Flow 视频积分",
    access: "web_no_api",
    reset: { type: "monthly", day: 5, hh: 16, mm: 57 },
    unit: "点",
    nominal: 1010,
    low_water: 100,
    costs: { quality: 100, fast: 20 },
    how_to_verify: "打开 Flow 网页读右上角积分数字",
  },
  nano_banana_pro: {
    label: "Nano Banana Pro 图片",
    access: "web_no_api",
    reset: { type: "daily", hh: 19, mm: 30 },
    unit: "张",
    nominal: 100,
    costs: { default: 1 },
    how_to_verify: "页面不显示余量：靠出图后上报张数，撞墙即上报 exhausted",
  },
  gemini_web_video: {
    label: "Gemini 网页版视频",
    access: "web_no_api",
    reset: { type: "weekly", dow: 2, hh: 14, mm: 55 },
    unit: "条",
    nominal: null,
    costs: { default: 1 },
    how_to_verify: "无官方显示：直接试跑，撞墙即上报 exhausted（注意其页面时钟比北京时间快 1 小时）",
  },
  agy_gemini: {
    label: "agy · Gemini 模型",
    access: "auto",
    reset: { type: "weekly", dow: 3, hh: 16, mm: 45 }, // nominal only; live reset_at from agy usage wins
    unit: "%",
    nominal: 100,
    how_to_verify: "Surface 每小时自动同步 agy usage（真实重置时间以同步值为准，常提前恢复）",
  },
  agy_claude_gpt: {
    label: "agy · Claude/GPT 模型",
    access: "auto",
    reset: { type: "weekly", dow: 3, hh: 16, mm: 45 },
    unit: "%",
    nominal: 100,
    how_to_verify: "Surface 每小时自动同步 agy usage",
  },
  muse: {
    label: "Muse 免费周额度",
    access: "self_report",
    reset: { type: "weekly", dow: 1, hh: 11, mm: 14 },
    unit: "%",
    nominal: 100,
    how_to_verify: "Muse 撞墙时自行上报 exhausted",
  },
  spark: {
    label: "Spark 中转站（实际额度=标称一半）",
    access: "api_relay",
    reset: { type: "monthly", day: 8, hh: 16, mm: 52 },
    unit: "%",
    nominal: 100,
    effective_ratio: 0.5,
    how_to_verify: "中转站面板读数后按标称 50% 折算上报；或撞墙即上报 exhausted",
  },
};

// task_type -> ordered candidates. weight encodes capability/quality fit;
// expiry bonus (max 30) can reorder close candidates but never turns a hero
// task into a low-quality pool.
export const COMPUTE_CAPABILITIES = {
  video_hero: {
    label: "关键镜头 / 高质量视频",
    chain: [
      { pool: "flow", variant: "quality", weight: 100 },
      { pool: "flow", variant: "fast", weight: 60 },
      { pool: "gemini_web_video", weight: 40 },
    ],
  },
  video_normal: {
    label: "普通镜头 / B-roll 视频",
    chain: [
      { pool: "gemini_web_video", weight: 100 },
      { pool: "flow", variant: "fast", weight: 70 },
    ],
  },
  image: {
    label: "出图（分镜 / 角色 / 封面）",
    chain: [{ pool: "nano_banana_pro", weight: 100 }],
  },
  code_heavy: {
    label: "重代码 / 工程任务",
    chain: [
      { pool: "agy_gemini", weight: 100 },
      { pool: "agy_claude_gpt", weight: 95 },
      { pool: "spark", weight: 50 },
    ],
  },
  reasoning_top: {
    label: "深度规划 / 关键决策 / 记忆归整",
    chain: [
      { pool: "agy_claude_gpt", weight: 100 },
      { pool: "agy_gemini", weight: 85 },
      { pool: "spark", weight: 50 },
    ],
  },
  text_light: {
    label: "轻量文案 / 整理 / 编排",
    chain: [
      { pool: "muse", weight: 100 },
      { pool: "agy_gemini", weight: 90 },
      { pool: "spark", weight: 60 },
    ],
  },
};

const WINDOW_HOURS = { daily: 24, weekly: 168, monthly: 720 };

// ---------------------------------------------------------------------------
// Time helpers (all reset rules are expressed in Beijing time)
// ---------------------------------------------------------------------------

function bjtParts(ms) {
  const d = new Date(ms + BJT_OFFSET_MS);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), day: d.getUTCDate(), dow: d.getUTCDay() };
}

function bjtToUtcMs(y, mo, day, hh, mm) {
  return Date.UTC(y, mo, day, hh, mm) - BJT_OFFSET_MS;
}

export function nextResetMs(reset, nowMs) {
  const p = bjtParts(nowMs);
  if (reset.type === "daily") {
    let t = bjtToUtcMs(p.y, p.mo, p.day, reset.hh, reset.mm);
    if (t <= nowMs) t += 24 * HOUR_MS;
    return t;
  }
  if (reset.type === "weekly") {
    let delta = (reset.dow - p.dow + 7) % 7;
    let t = bjtToUtcMs(p.y, p.mo, p.day + delta, reset.hh, reset.mm);
    if (t <= nowMs) t += 7 * 24 * HOUR_MS;
    return t;
  }
  if (reset.type === "monthly") {
    let t = bjtToUtcMs(p.y, p.mo, reset.day, reset.hh, reset.mm);
    if (t <= nowMs) t = bjtToUtcMs(p.y, p.mo + 1, reset.day, reset.hh, reset.mm);
    return t;
  }
  return nowMs + 24 * HOUR_MS;
}

export function prevResetMs(reset, nowMs) {
  const next = nextResetMs(reset, nowMs);
  if (reset.type === "daily") return next - 24 * HOUR_MS;
  if (reset.type === "weekly") return next - 7 * 24 * HOUR_MS;
  if (reset.type === "monthly") {
    const p = bjtParts(next);
    return bjtToUtcMs(p.y, p.mo - 1, reset.day, reset.hh, reset.mm);
  }
  return next - 24 * HOUR_MS;
}

export function fmtBjt(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + BJT_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function parseMs(v) {
  if (!v) return NaN;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? NaN : ms;
}

// ---------------------------------------------------------------------------
// Pool state evaluation (pure)
// ---------------------------------------------------------------------------

/**
 * Resolve the effective, time-aware view of one pool.
 * row: compute_state DB row or null.
 */
export function evaluatePool(poolId, row, nowMs) {
  const pol = COMPUTE_POOLS[poolId];
  const extra = safeJson(row?.extra_json);
  const liveResetMs = parseMs(row?.reset_at);
  const ruleNext = nextResetMs(pol.reset, nowMs);
  const resetMs = Number.isFinite(liveResetMs) && liveResetMs > nowMs ? liveResetMs : ruleNext;
  const prevMs = prevResetMs(pol.reset, nowMs);
  const verifiedMs = parseMs(row?.verified_at);

  let status = row?.status || "unknown";
  let remaining = row?.remaining === null || row?.remaining === undefined ? null : Number(row.remaining);
  let note = "";

  // Circuit breaker: frozen until reset, then auto-thaw.
  if (status === "exhausted") {
    const until = parseMs(row?.exhausted_until);
    if (Number.isFinite(until) && nowMs < until) {
      return view(poolId, { status: "exhausted", remaining: 0, resetMs: until, verifiedMs, extra, note: `熔断中，${fmtBjt(until)} 自动解冻` });
    }
    status = "assumed_reset";
    remaining = pol.nominal;
    note = "已过重置点，自动解冻（未实测，先试跑）";
  } else if (pol.access !== "auto" && Number.isFinite(verifiedMs) && verifiedMs < prevMs) {
    // Last measurement predates the latest reset -> stale; pool assumed refilled.
    status = "assumed_reset";
    remaining = pol.nominal;
    note = `上次实测 ${fmtBjt(verifiedMs)} 早于最近重置点，按已重置处理（未实测）`;
  } else if (!row) {
    status = "unverified";
    note = "从未实测：直接试跑，撞墙即上报";
  }

  // agy 5h window: hard throttle until 5h reset
  if (pol.access === "auto" && extra && Number.isFinite(Number(extra.five_hour_pct))) {
    const fiveMs = parseMs(extra.five_hour_reset);
    if (Number(extra.five_hour_pct) <= 3 && Number.isFinite(fiveMs) && fiveMs > nowMs) {
      return view(poolId, { status: "throttled", remaining, resetMs: fiveMs, verifiedMs, extra, note: `5 小时窗口见底，${fmtBjt(fiveMs)} 恢复` });
    }
  }

  if (remaining !== null && remaining <= 0 && status !== "assumed_reset") {
    return view(poolId, { status: "exhausted", remaining: 0, resetMs, verifiedMs, extra, note: `余量 0，${fmtBjt(resetMs)} 重置` });
  }
  if (status === "unknown") status = remaining === null ? "unverified" : "ok";
  return view(poolId, { status, remaining, resetMs, verifiedMs, extra, note });

  function view(id, v) {
    const p = COMPUTE_POOLS[id];
    let effective = v.remaining;
    if (effective !== null && effective !== undefined && p.effective_ratio && v.status === "ok") {
      // spark: reported remaining is of nominal; real headroom is half
      effective = Math.max(0, effective - (p.nominal || 100) * (1 - p.effective_ratio));
    }
    return {
      pool: id,
      label: p.label,
      access: p.access,
      status: v.status,
      remaining: v.remaining,
      effective_remaining: effective,
      unit: p.unit,
      reset_at_bjt: fmtBjt(v.resetMs),
      reset_ms: v.resetMs,
      verified_at_bjt: Number.isFinite(v.verifiedMs) ? fmtBjt(v.verifiedMs) : null,
      source: row?.source || null,
      note: v.note,
      how_to_verify: p.how_to_verify,
      five_hour_pct: v.extra?.five_hour_pct ?? null,
    };
  }
}

function safeJson(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

function unitCost(poolId, variant, estUnits) {
  const p = COMPUTE_POOLS[poolId];
  const n = Number.isFinite(Number(estUnits)) && Number(estUnits) > 0 ? Number(estUnits) : 1;
  if (p.costs) {
    const per = (variant && p.costs[variant]) || p.costs.default || 1;
    return per * n;
  }
  return null; // percentage pools: cost not modelled
}

/**
 * Pure selection: returns { use, fallback, skipped }.
 */
export function selectCompute(taskType, states, nowMs, { estUnits = 1, urgency = "normal" } = {}) {
  const cap = COMPUTE_CAPABILITIES[taskType];
  if (!cap) return { error: `Unknown task_type: ${taskType}. Valid: ${Object.keys(COMPUTE_CAPABILITIES).join(", ")}, status` };

  const scored = [];
  const skipped = [];
  for (const c of cap.chain) {
    const st = states[c.pool];
    const pol = COMPUTE_POOLS[c.pool];
    const cost = unitCost(c.pool, c.variant, estUnits);
    const tag = c.variant ? `${c.pool}:${c.variant}` : c.pool;

    if (st.status === "exhausted" || st.status === "throttled") {
      skipped.push({ pool: tag, reason: st.note });
      continue;
    }
    const known = st.status === "ok" && st.effective_remaining !== null && st.effective_remaining !== undefined;
    if (known && cost !== null && st.effective_remaining < cost) {
      skipped.push({ pool: tag, reason: `余量 ${st.effective_remaining}${pol.unit} 不够本次预计 ${cost}${pol.unit}` });
      continue;
    }
    if (known && cost === null && st.effective_remaining <= 3) {
      skipped.push({ pool: tag, reason: `余量仅 ${st.effective_remaining}${pol.unit}，留作兜底` });
      continue;
    }
    // Scarce monthly pool protection: below low-water, only hero tasks (or urgent) may spend it.
    if (pol.low_water && known && st.effective_remaining - (cost || 0) < pol.low_water && taskType !== "video_hero" && urgency !== "high") {
      skipped.push({ pool: tag, reason: `${pol.label} 低于保底线 ${pol.low_water}${pol.unit}，仅留给关键镜头` });
      continue;
    }

    // Expiry bonus: use-it-or-lose-it.
    const winH = WINDOW_HOURS[pol.reset.type] || 168;
    const hoursLeft = Math.max(0, (st.reset_ms - nowMs) / HOUR_MS);
    const elapsed = Math.min(1, Math.max(0, 1 - hoursLeft / winH));
    let richness = 0.5; // unknown remaining
    if (known) {
      const base = pol.nominal ? pol.nominal * (pol.effective_ratio || 1) : null;
      richness = base ? Math.min(1, st.effective_remaining / base) : 0.5;
    }
    let bonus = 30 * elapsed * richness;
    if (pol.reset.type === "monthly" && elapsed < 0.8) bonus = 0; // scarce monthly pools: no early burning
    const score = c.weight + bonus;

    let why = cap.label;
    if (bonus >= 8) why += `；${hoursLeft < 48 ? `${Math.round(hoursLeft)} 小时后` : `${Math.round(hoursLeft / 24)} 天后`}重置、余量还多，优先花掉`;
    if (st.status !== "ok") why += `；${st.note || "未实测"}`;

    scored.push({
      pool: c.pool,
      variant: c.variant || null,
      label: pol.label + (c.variant ? `（${c.variant}）` : ""),
      score: Math.round(score * 10) / 10,
      est_cost: cost === null ? null : `${cost}${pol.unit}`,
      remaining: st.status === "ok" ? `${st.effective_remaining}${pol.unit}` : st.status,
      reset_at_bjt: st.reset_at_bjt,
      probe_first: st.status !== "ok",
      why,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const use = scored[0] || null;
  return {
    task_type: taskType,
    capability: cap.label,
    use,
    fallback: scored.slice(1),
    skipped,
    advice: use
      ? use.probe_first
        ? `该池无实时读数：直接试跑；若撞墙，调用 select_compute(report={pool:"${use.pool}", event:"exhausted"}) 后按 fallback 降级。`
        : "按 use 执行；做完可用 report 上报消耗，撞墙立即上报 exhausted。"
      : `当前所有可用池都在熔断/保底中，最早恢复见 skipped，可排到最近重置点之后。`,
  };
}

// ---------------------------------------------------------------------------
// D1-backed operations
// ---------------------------------------------------------------------------

async function loadStates(env, nowMs) {
  const rows = (await env.MEM_DB.prepare("SELECT pool, status, remaining, unit, exhausted_until, reset_at, extra_json, verified_at, source FROM compute_state").all()).results || [];
  const byId = Object.fromEntries(rows.map((r) => [r.pool, r]));
  const states = {};
  for (const id of Object.keys(COMPUTE_POOLS)) states[id] = evaluatePool(id, byId[id] || null, nowMs);
  return states;
}

async function applyComputeReport(env, auth, report, nowMs) {
  const poolId = String(report?.pool || "").trim();
  if (!COMPUTE_POOLS[poolId]) throw new Error(`Unknown pool: ${poolId}. Valid: ${Object.keys(COMPUTE_POOLS).join(", ")}`);
  const pol = COMPUTE_POOLS[poolId];
  const event = String(report.event || "remaining");
  if (!["exhausted", "remaining", "available", "consumed"].includes(event)) throw new Error("report.event must be exhausted|remaining|available|consumed");

  const existing = await env.MEM_DB.prepare("SELECT pool, status, remaining, extra_json, reset_at, verified_at FROM compute_state WHERE pool=?").bind(poolId).first();
  const liveReset = parseMs(report.reset_at);
  const resetAt = Number.isFinite(liveReset) ? new Date(liveReset).toISOString() : (existing?.reset_at || null);
  const source = `${auth.label}`.slice(0, 60);
  const nowIso = new Date(nowMs).toISOString();

  let status = "ok";
  let remaining = existing?.remaining ?? null;
  let exhaustedUntil = null;
  let extra = safeJson(existing?.extra_json) || {};

  if (event === "exhausted") {
    status = "exhausted";
    remaining = 0;
    const until = Number.isFinite(liveReset) && liveReset > nowMs ? liveReset : nextResetMs(pol.reset, nowMs);
    exhaustedUntil = new Date(until).toISOString();
  } else if (event === "remaining") {
    const v = Number(report.remaining);
    if (!Number.isFinite(v) || v < 0) throw new Error("report.remaining must be a non-negative number");
    remaining = v;
    if (v <= 0) {
      status = "exhausted";
      const until = Number.isFinite(liveReset) && liveReset > nowMs ? liveReset : nextResetMs(pol.reset, nowMs);
      exhaustedUntil = new Date(until).toISOString();
    }
  } else if (event === "consumed") {
    const used = Number(report.consumed);
    if (!Number.isFinite(used) || used < 0) throw new Error("report.consumed must be a non-negative number");
    const cur = evaluatePool(poolId, existing || null, nowMs);
    const base = cur.remaining === null || cur.remaining === undefined ? pol.nominal : cur.remaining;
    remaining = base === null ? null : Math.max(0, base - used);
    if (remaining === 0) {
      status = "exhausted";
      exhaustedUntil = new Date(nextResetMs(pol.reset, nowMs)).toISOString();
    }
  } else if (event === "available") {
    status = "ok";
    remaining = report.remaining !== undefined ? Number(report.remaining) : remaining;
  }

  if (report.five_hour_pct !== undefined) extra.five_hour_pct = Number(report.five_hour_pct);
  if (report.five_hour_reset) extra.five_hour_reset = String(report.five_hour_reset);
  if (report.note) extra.note = String(report.note).slice(0, 160);

  await env.MEM_DB.prepare(
    "INSERT OR REPLACE INTO compute_state (pool, status, remaining, unit, exhausted_until, reset_at, extra_json, verified_at, source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(poolId, status, remaining, pol.unit, exhaustedUntil, resetAt, JSON.stringify(extra), nowIso, source, nowIso).run();

  return { pool: poolId, event, status, remaining, exhausted_until_bjt: exhaustedUntil ? fmtBjt(parseMs(exhaustedUntil)) : null };
}

export async function handleSelectCompute(env, auth, args, nowMs = Date.now()) {
  let reported = null;
  if (args?.report) {
    if (auth.id === "shared_temp_token" || !auth.scopes.includes("ns:rw")) throw new Error("Missing scope to report compute usage: ns:rw");
    const reports = Array.isArray(args.report) ? args.report.slice(0, 10) : [args.report];
    reported = [];
    for (const r of reports) reported.push(await applyComputeReport(env, auth, r, nowMs));
  }
  const states = await loadStates(env, nowMs);
  const taskType = String(args?.task_type || (reported ? "" : "status")).trim();

  if (!taskType || taskType === "status") {
    const board = Object.values(states).map(({ reset_ms, ...rest }) => rest);
    const soon = board
      .filter((b) => b.status !== "exhausted" && b.reset_at_bjt)
      .map((b) => ({ pool: b.label, reset_at_bjt: b.reset_at_bjt }))
      .sort((a, b) => a.reset_at_bjt.localeCompare(b.reset_at_bjt))
      .slice(0, 3);
    return { policy_version: COMPUTE_POLICY_VERSION, now_bjt: fmtBjt(nowMs), reported, board, next_resets: soon, task_types: Object.fromEntries(Object.entries(COMPUTE_CAPABILITIES).map(([k, v]) => [k, v.label])) };
  }

  const sel = selectCompute(taskType, states, nowMs, { estUnits: args?.est_units, urgency: args?.urgency });
  if (sel.error) throw new Error(sel.error);
  return { policy_version: COMPUTE_POLICY_VERSION, now_bjt: fmtBjt(nowMs), reported, ...sel };
}

// ---------------------------------------------------------------------------
// Memory Inbox (append-only for contributors)
// ---------------------------------------------------------------------------

export const INBOX_KINDS = ["daily_summary", "lesson", "decision", "preference", "project", "handoff_note", "compute_note", "other"];
const MAX_INBOX_ITEMS_PER_CALL = 20;
const MAX_INBOX_CONTENT_CHARS = 4000;

export async function submitToInbox(env, auth, items, { sha256Hex, scrubPii, genId }) {
  if (auth.id === "shared_temp_token") throw new Error("Forbidden: temp token cannot submit memories");
  if (!auth.scopes.includes("ns:rw") && !auth.scopes.includes("inbox:submit")) throw new Error("Missing scope: inbox:submit");
  const list = Array.isArray(items) ? items : [];
  if (!list.length) throw new Error("items must be a non-empty array");
  if (list.length > MAX_INBOX_ITEMS_PER_CALL) throw new Error(`Too many items (max ${MAX_INBOX_ITEMS_PER_CALL})`);
  let queued = 0, duplicates = 0;
  const ids = [];
  for (const it of list) {
    const content = scrubPii(String(it?.content || "")).slice(0, MAX_INBOX_CONTENT_CHARS);
    if (!content) continue;
    const kind = INBOX_KINDS.includes(it?.kind) ? it.kind : "other";
    const importance = Math.min(5, Math.max(1, Math.trunc(Number(it?.importance) || 3)));
    const agent = String(it?.source_agent || auth.label || "unknown").slice(0, 60);
    const hash = await sha256Hex(`${auth.namespace}:${content.toLowerCase()}`);
    const dup = await env.MEM_DB.prepare("SELECT id FROM memory_inbox WHERE content_hash=? AND status='pending'").bind(hash).first();
    if (dup) { duplicates++; continue; }
    const id = genId("inb");
    await env.MEM_DB.prepare(
      "INSERT INTO memory_inbox (id, from_ns, from_label, source_agent, kind, content, importance, status, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)"
    ).bind(id, auth.namespace, String(auth.label || "").slice(0, 60), agent, kind, content, importance, hash).run();
    ids.push(id);
    queued++;
  }
  const pending = (await env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memory_inbox WHERE status='pending'").first())?.c || 0;
  return {
    status: "queued",
    queued,
    duplicates,
    ids,
    inbox_pending: pending,
    note: "已进入中枢收件箱。正式记忆由主脑（唯一 curator）统一归整入库；主脑限额时会排队，恢复后自动处理。",
  };
}

const INBOX_LIST_DEFAULT_LIMIT = 50;
const INBOX_LIST_MAX_LIMIT = 100;
const INBOX_LIST_MAX_OFFSET = 10000;

function clampInt(value, defaultVal, min, max) {
  if (value === undefined || value === null || value === "" || typeof value === "boolean") return defaultVal;
  const n = Number(value);
  if (!Number.isFinite(n)) return defaultVal;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function canReadInbox(auth) {
  return (
    !!auth &&
    auth.id !== "shared_temp_token" &&
    Array.isArray(auth.scopes) &&
    (auth.scopes.includes("inbox:read") || auth.scopes.includes("memory:curate"))
  );
}

export async function handleListInbox(env, auth, args = {}, { logAudit } = {}) {
  if (!canReadInbox(auth)) {
    throw new Error("Forbidden: missing scope inbox:read or memory:curate");
  }
  if (!env?.MEM_DB) {
    throw new Error("MEM_DB not bound");
  }
  const limit = clampInt(args?.limit, INBOX_LIST_DEFAULT_LIMIT, 1, INBOX_LIST_MAX_LIMIT);
  const offset = clampInt(args?.offset, 0, 0, INBOX_LIST_MAX_OFFSET);
  const rows =
    (
      await env.MEM_DB.prepare(
        "SELECT id, from_ns, from_label, source_agent, kind, content, importance, created_at FROM memory_inbox WHERE status='pending' ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?"
      )
        .bind(limit, offset)
        .all()
    )?.results || [];
  const pending =
    Number(
      (await env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memory_inbox WHERE status='pending'").first())?.c
    ) || 0;
  if (typeof logAudit === "function") {
    await logAudit(
      env,
      auth.label,
      auth.namespace,
      "mcp:list_inbox",
      `limit=${limit}, offset=${offset}, returned=${rows.length}, pending=${pending}`
    );
  }
  return {
    pending_total: pending,
    returned: rows.length,
    offset,
    items: rows,
  };
}

// ---------------------------------------------------------------------------
// Curator-only operations
// ---------------------------------------------------------------------------

const VALID_NS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CURATE_CATEGORIES = new Set(["identity", "writing_style", "ai_learning", "project", "preference", "finance_views", "scratchpad", "lesson", "decision", "compute"]);
const CURATE_TIERS = new Set(["L0_public", "L1_scoped", "L2_private"]);
const CURATE_KINDS = new Set(["fact", "rule", "pattern"]);
const CURATE_REVIEW_STATES = new Set(["approved", "pending_review", "dormant"]);
const VERIFY_STATES = new Set(["unverified", "verified_ok", "verified_fail"]);

export function canCurate(auth) {
  return !!auth && auth.id !== "shared_temp_token" && Array.isArray(auth.scopes) && auth.scopes.includes("memory:curate");
}

export async function handleCurateMemory(env, auth, args, { sha256Hex, scrubPii, genId, logAudit }) {
  if (!canCurate(auth)) throw new Error("Forbidden: only the curator may manage formal memories");
  const action = String(args?.action || "");

  if (action === "stats") {
    const [pend, mem, glob, pendRev, dorm, wctx] = await Promise.all([
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memory_inbox WHERE status='pending'").first(),
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memories WHERE status='active'").first(),
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memories WHERE status='active' AND namespace='global'").first(),
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memories WHERE status='active' AND review_state='pending_review'").first().catch(() => ({ c: 0 })),
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memories WHERE review_state='dormant'").first().catch(() => ({ c: 0 })),
      env.MEM_DB.prepare("SELECT COUNT(*) as c FROM working_context WHERE ttl_expires_at > datetime('now')").first().catch(() => ({ c: 0 })),
    ]);
    return {
      inbox_pending: pend?.c || 0,
      active_memories: mem?.c || 0,
      global_active: glob?.c || 0,
      pending_review: pendRev?.c || 0,
      dormant: dorm?.c || 0,
      working_context_active: wctx?.c || 0,
    };
  }

  if (action === "list_inbox") {
    const lim = Math.min(100, Math.max(1, Math.trunc(Number(args.limit) || 50)));
    const rows = (await env.MEM_DB.prepare(
      "SELECT id, from_ns, from_label, source_agent, kind, content, importance, created_at FROM memory_inbox WHERE status='pending' ORDER BY created_at ASC LIMIT ?"
    ).bind(lim).all()).results || [];
    const pending = (await env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memory_inbox WHERE status='pending'").first())?.c || 0;
    return { pending_total: pending, returned: rows.length, items: rows };
  }

  if (action === "list_memories") {
    const lim = Math.min(200, Math.max(1, Math.trunc(Number(args.limit) || 80)));
    const ns = args.namespace ? String(args.namespace).trim().toLowerCase() : null;
    const rev = args.review_state && CURATE_REVIEW_STATES.has(String(args.review_state)) ? String(args.review_state) : null;
    const kw = args.keyword ? `%${String(args.keyword).trim().replace(/[\\%_]/g, "\\$&")}%` : "%";
    const where = ["status='active'", "statement LIKE ? ESCAPE '\\'"];
    const binds = [kw];
    if (ns) { where.push("namespace=?"); binds.push(ns); }
    if (rev) { where.push("review_state=?"); binds.push(rev); }
    binds.push(lim);
    const rows = (await env.MEM_DB.prepare(
      `SELECT id, namespace, category, kind, review_state, statement, confidence, tier, ref_count, last_referenced_at, verify_status, verify_note, updated_at FROM memories WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`
    ).bind(...binds).all()).results;
    return { count: (rows || []).length, memories: rows || [] };
  }

  if (action === "list_working_context") {
    const ns = args.namespace ? String(args.namespace).trim().toLowerCase() : null;
    const rows = ns
      ? (await env.MEM_DB.prepare("SELECT id, namespace, task_key, summary, ttl_expires_at, updated_at FROM working_context WHERE namespace=? AND ttl_expires_at > datetime('now') ORDER BY updated_at DESC LIMIT 30").bind(ns).all()).results
      : (await env.MEM_DB.prepare("SELECT id, namespace, task_key, summary, ttl_expires_at, updated_at FROM working_context WHERE ttl_expires_at > datetime('now') ORDER BY updated_at DESC LIMIT 50").all()).results;
    return { count: (rows || []).length, working_context: rows || [] };
  }

  if (action === "apply") {
    const ops = Array.isArray(args.ops) ? args.ops : [];
    if (!ops.length) throw new Error("ops must be a non-empty array");
    if (ops.length > 60) throw new Error("Too many ops (max 60)");
    const results = [];
    for (const op of ops) {
      const kindOp = String(op?.op || "");
      if (kindOp === "create") {
        const ns = String(op.namespace || "global").trim().toLowerCase();
        if (ns !== "global" && !VALID_NS_RE.test(ns)) throw new Error(`Invalid namespace: ${ns}`);
        if (ns === "obsidian") throw new Error("obsidian namespace is reserved for R2 sync");
        const stmt = scrubPii(op.statement);
        if (!stmt) throw new Error("create: empty statement");
        const cat = String(op.category || "project");
        if (!CURATE_CATEGORIES.has(cat)) throw new Error(`Invalid category: ${cat}`);
        const tier = String(op.tier || "L1_scoped");
        if (!CURATE_TIERS.has(tier)) throw new Error(`Invalid tier: ${tier}`);
        const memKind = String(op.kind || "fact");
        if (!CURATE_KINDS.has(memKind)) throw new Error(`Invalid kind: ${memKind}`);
        const revState = String(op.review_state || "approved");
        if (!CURATE_REVIEW_STATES.has(revState)) throw new Error(`Invalid review_state: ${revState}`);
        const vStatus = op.verify_status && VERIFY_STATES.has(String(op.verify_status)) ? String(op.verify_status) : null;
        const vNote = op.verify_note ? String(op.verify_note).slice(0, 240) : null;
        const conf = Math.min(1, Math.max(0.1, Number(op.confidence) || 0.85));
        const hash = await sha256Hex(`${ns}:${stmt.toLowerCase()}`);
        const ex = await env.MEM_DB.prepare("SELECT id FROM memories WHERE namespace=? AND content_hash=?").bind(ns, hash).first();
        if (ex) { results.push({ op: "create", status: "deduped", id: ex.id }); continue; }
        const id = genId(ns === "global" ? "mem_g" : "mem");
        const sources = Array.isArray(op.inbox_ids) && op.inbox_ids.length ? op.inbox_ids.slice(0, 20).map((x) => `inbox:${x}`) : [`curator:${auth.label}`];
        await env.MEM_DB.prepare(
          "INSERT INTO memories (id, namespace, category, kind, review_state, statement, confidence, tier, status, sources_json, content_hash, verify_status, verify_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)"
        ).bind(id, ns, cat, memKind, revState, stmt, conf, tier, JSON.stringify(sources), hash, vStatus, vNote).run();
        results.push({ op: "create", status: "created", id, namespace: ns, kind: memKind, review_state: revState });
      } else if (kindOp === "update") {
        const id = String(op.id || "");
        const row = await env.MEM_DB.prepare("SELECT id, namespace, category, kind, review_state, statement, confidence, tier, ref_count, verify_status, verify_note FROM memories WHERE id=?").bind(id).first();
        if (!row) throw new Error(`update: memory not found: ${id}`);
        const stmt = op.statement !== undefined ? scrubPii(op.statement) : row.statement;
        if (!stmt) throw new Error("update: empty statement");
        const cat = op.category !== undefined ? String(op.category) : row.category;
        if (!CURATE_CATEGORIES.has(cat)) throw new Error(`Invalid category: ${cat}`);
        const tier = op.tier !== undefined ? String(op.tier) : row.tier;
        if (!CURATE_TIERS.has(tier)) throw new Error(`Invalid tier: ${tier}`);
        const memKind = op.kind !== undefined ? String(op.kind) : (row.kind || "fact");
        if (!CURATE_KINDS.has(memKind)) throw new Error(`Invalid kind: ${memKind}`);
        const revState = op.review_state !== undefined ? String(op.review_state) : (row.review_state || "approved");
        if (!CURATE_REVIEW_STATES.has(revState)) throw new Error(`Invalid review_state: ${revState}`);
        const vStatus = op.verify_status !== undefined ? (VERIFY_STATES.has(String(op.verify_status)) ? String(op.verify_status) : row.verify_status) : row.verify_status;
        const vNote = op.verify_note !== undefined ? String(op.verify_note).slice(0, 240) : row.verify_note;
        const conf = op.confidence !== undefined ? Math.min(1, Math.max(0.1, Number(op.confidence) || 0.85)) : row.confidence;
        const refCount = Number(row.ref_count || 0) + (op.bump_ref ? Math.max(1, Math.trunc(Number(op.bump_ref) || 1)) : 0);
        const hash = await sha256Hex(`${row.namespace}:${stmt.toLowerCase()}`);
        await env.MEM_DB.prepare(
          "UPDATE memories SET statement=?, category=?, kind=?, review_state=?, tier=?, confidence=?, ref_count=?, verify_status=?, verify_note=?, content_hash=?, updated_at=datetime('now') WHERE id=?"
        ).bind(stmt, cat, memKind, revState, tier, conf, refCount, vStatus || null, vNote || null, hash, id).run();
        results.push({ op: "update", status: "updated", id, review_state: revState, ref_count: refCount });
      } else if (kindOp === "dormant" || kindOp === "archive") {
        // Never physically delete memories; mark dormant (or archived) so they remain recoverable.
        const id = String(op.id || "");
        await env.MEM_DB.prepare(
          "UPDATE memories SET review_state='dormant', updated_at=datetime('now') WHERE id=?"
        ).bind(id).run();
        results.push({ op: kindOp, status: "dormant", id, reason: String(op.reason || "").slice(0, 120) });
      } else if (kindOp === "sweep_dormant") {
        const days = Math.min(365, Math.max(7, Math.trunc(Number(op.days) || 30)));
        const r = await env.MEM_DB.prepare(
          `UPDATE memories SET review_state='dormant', updated_at=datetime('now') WHERE status='active' AND review_state='approved' AND tier != 'L0_public' AND COALESCE(ref_count, 0) = 0 AND updated_at < datetime('now', '-' || ? || ' days')`
        ).bind(days).run();
        results.push({ op: "sweep_dormant", days, demoted: r?.meta?.changes || 0 });
      } else if (kindOp === "set_working_context") {
        const ns = String(op.namespace || auth.namespace).trim().toLowerCase();
        const taskKey = String(op.task_key || "").trim().slice(0, 80);
        const summary = scrubPii(op.summary).slice(0, 1500);
        if (!taskKey || !summary) throw new Error("set_working_context requires task_key and summary");
        const ttlHours = Math.min(168, Math.max(1, Math.trunc(Number(op.ttl_hours) || 48)));
        const id = genId("wctx");
        await env.MEM_DB.prepare(
          `INSERT INTO working_context (id, namespace, task_key, summary, ttl_expires_at, updated_at) VALUES (?, ?, ?, ?, datetime('now', '+' || ? || ' hours'), datetime('now')) ON CONFLICT(namespace, task_key) DO UPDATE SET summary=excluded.summary, ttl_expires_at=excluded.ttl_expires_at, updated_at=datetime('now')`
        ).bind(id, ns, taskKey, summary, ttlHours).run();
        results.push({ op: "set_working_context", namespace: ns, task_key: taskKey, ttl_hours: ttlHours });
      } else if (kindOp === "resolve_inbox") {
        const ids = Array.isArray(op.ids) ? op.ids.slice(0, 100).map(String) : [];
        const st = String(op.status || "merged");
        if (!["merged", "rejected", "duplicate"].includes(st)) throw new Error("resolve_inbox.status must be merged|rejected|duplicate");
        const note = String(op.note || "").slice(0, 280);
        for (const iid of ids) {
          await env.MEM_DB.prepare(
            "UPDATE memory_inbox SET status=?, result_note=?, processed_at=datetime('now'), processed_by=? WHERE id=? AND status='pending'"
          ).bind(st, note, String(auth.label).slice(0, 60), iid).run();
        }
        results.push({ op: "resolve_inbox", status: st, count: ids.length });
      } else {
        throw new Error(`Unknown op: ${kindOp}`);
      }
    }
    await logAudit(env, auth.label, auth.namespace, "mcp:curate_memory", `apply ops=${ops.length}`);
    const pending = (await env.MEM_DB.prepare("SELECT COUNT(*) as c FROM memory_inbox WHERE status='pending'").first())?.c || 0;
    return { applied: results.length, results, inbox_pending: pending };
  }

  throw new Error("action must be one of: stats, list_inbox, list_memories, list_working_context, apply");
}

// ---------------------------------------------------------------------------
// MCP tool declarations
// ---------------------------------------------------------------------------

export const BRAIN_OPS_TOOLS = [
  {
    name: "submit_memory",
    description:
      "向记忆中枢收件箱投递记忆素材（只追加，不会直接改正式记忆）。每天收工/完成重要任务后调用：今天做了什么、踩的坑、新定的规矩、卡点与卡在谁、算力实测。正式入库由主脑统一归整。",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "一条高密度事实/结论，写清楚主语、时间与依据" },
              kind: { type: "string", enum: INBOX_KINDS },
              importance: { type: "number", description: "1-5，5=必须长期记住" },
              source_agent: { type: "string", description: "你是谁，如 muse / hermes / antigravity / opencode@laptop" },
            },
            required: ["content"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "list_inbox",
    description:
      "只读查看记忆中枢收件箱待归整条目（status='pending'），按 created_at ASC, id ASC 稳定排序并支持 limit/offset 分页。不修改业务表，需要 inbox:read 或 memory:curate scope。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "返回条数（1-100，默认 50）" },
        offset: { type: "number", description: "分页偏移量（0-10000，默认 0）" },
      },
    },
  },
  {
    name: "select_compute",
    description:
      "算力外脑：给出任务类型，返回『现在该用哪个额度池』（懂任务能力 + 快过期的先花 + 稀缺池保底 + 撞墙自动熔断降级）。task_type 可选：video_hero, video_normal, image, code_heavy, reasoning_top, text_light；传 status 或不传则返回全部额度池看板。撞墙/用完/读到新余额时，在 report 里上报，熔断会持续到该池重置点后自动解冻。",
    inputSchema: {
      type: "object",
      properties: {
        task_type: { type: "string", enum: [...Object.keys(COMPUTE_CAPABILITIES), "status"] },
        est_units: { type: "number", description: "预计条数/张数（视频按条、图片按张），默认 1" },
        urgency: { type: "string", enum: ["normal", "high"], description: "high 可动用稀缺池保底额度" },
        report: {
          description: "可选：上报实测。单个对象或数组",
          type: ["object", "array"],
          properties: {
            pool: { type: "string", enum: Object.keys(COMPUTE_POOLS) },
            event: { type: "string", enum: ["exhausted", "remaining", "consumed", "available"] },
            remaining: { type: "number" },
            consumed: { type: "number" },
            reset_at: { type: "string", description: "ISO 时间，已知真实重置时间时填写" },
            five_hour_pct: { type: "number" },
            five_hour_reset: { type: "string" },
            note: { type: "string" },
          },
        },
      },
    },
  },
  {
    name: "curate_memory",
    description:
      "【仅主脑 curator】管理正式记忆：stats / list_inbox / list_memories(review_state) / list_working_context / apply(ops: create|update|dormant|sweep_dormant|set_working_context|resolve_inbox)。记忆只降级休眠，永不物理删除。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["stats", "list_inbox", "list_memories", "list_working_context", "apply"] },
        limit: { type: "number" },
        namespace: { type: "string" },
        keyword: { type: "string" },
        review_state: { type: "string", enum: ["approved", "pending_review", "dormant"] },
        ops: { type: "array", items: { type: "object" } },
      },
      required: ["action"],
    },
  },
];
