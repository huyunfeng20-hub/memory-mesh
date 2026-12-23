/**
 * 安全远程运维总线 v1.7（Cloudflare D1 强一致存储）
 * 新增：
 * - 可过期租约（Lease TTL）与僵尸任务自动回收（兼容 2.1.0 旧节点）
 * - 凭据脱敏拦截器（redactSecrets），禁止任何 Token/AppSecret 落库
 * - 节点心跳与分能力状态严格分离（未检测能力显式为 unknown）
 * - 联邦驾驶舱只读聚合接口（getCockpitOverview，零模拟数据）
 */

export const ALLOWED_OPS_ACTIONS = [
  "health_check",
  "git_pull_repo",
  "run_wechat_publisher",
  "read_logs",
  "systemd_action",
  "run_hermes_task",
  "run_agent_task",
  "sync_script",
];

const DEFAULT_LEASE_SECONDS = 600;
const LEGACY_RUNNING_TIMEOUT_MS = 20 * 60 * 1000;

export function redactSecrets(text = "") {
  return String(text || "")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [REDACTED]")
    .replace(/jw_perm_[A-Za-z0-9]+/gi, "jw_perm_[REDACTED]")
    .replace(/github_pat_[A-Za-z0-9_]+/gi, "github_pat_[REDACTED]")
    .replace(/cfat_[A-Za-z0-9_]+/gi, "cfat_[REDACTED]")
    .replace(/(access_token|secret|appsecret|api_key|token)=([^&\s"']+)/gi, "$1=[REDACTED]");
}

function requireDb(env) {
  if (!env?.OPS_DB) {
    throw new Error("D1 数据库 OPS_DB 未绑定");
  }
  return env.OPS_DB;
}

let reliabilitySchemaReady = false;

export async function ensureReliabilitySchema(db) {
  if (!db || reliabilitySchemaReady) return;
  const alterCols = [
    "ALTER TABLE ops_tasks ADD COLUMN idempotency_key TEXT",
    "ALTER TABLE ops_tasks ADD COLUMN lease_token TEXT",
    "ALTER TABLE ops_tasks ADD COLUMN lease_expires_at TEXT",
    "ALTER TABLE ops_tasks ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE ops_tasks ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3",
    "ALTER TABLE ops_tasks ADD COLUMN failure_reason TEXT",
    "ALTER TABLE ops_tasks ADD COLUMN engine_planned TEXT",
    "ALTER TABLE ops_tasks ADD COLUMN engine_actual TEXT",
    "ALTER TABLE ops_tasks ADD COLUMN fallback_used INTEGER",
    "ALTER TABLE ops_tasks ADD COLUMN stage TEXT",
  ];
  for (const sql of alterCols) {
    try {
      await db.prepare(sql).run();
    } catch {
      // 列已存在或 MockD1 忽略
    }
  }
  try {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS draft_jobs_index (
          job_id TEXT PRIMARY KEY,
          idempotency_key TEXT UNIQUE,
          channel TEXT NOT NULL,
          title TEXT NOT NULL,
          lifecycle_status TEXT NOT NULL DEFAULT 'ready_to_publish',
          content_stage TEXT NOT NULL DEFAULT 'ready_to_publish',
          leased_by TEXT,
          lease_token TEXT,
          lease_expires_at TEXT,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          media_id TEXT,
          inline_images_count INTEGER NOT NULL DEFAULT 0,
          inline_images_uploaded INTEGER NOT NULL DEFAULT 0,
          last_error_code TEXT,
          last_error_msg TEXT,
          engine_planned TEXT,
          engine_actual TEXT,
          fallback_used INTEGER,
          created_at TEXT NOT NULL,
          started_at TEXT,
          finished_at TEXT,
          updated_at TEXT NOT NULL
        )`
      )
      .run();
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS ops_task_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ref_id TEXT NOT NULL,
          ref_type TEXT NOT NULL,
          node_id TEXT,
          event_type TEXT NOT NULL,
          detail TEXT,
          created_at TEXT NOT NULL
        )`
      )
      .run();
  } catch {
    // MockD1 兼容
  }
  reliabilitySchemaReady = true;
}

export async function recordTaskEvent(db, { ref_id, ref_type = "ops_task", node_id = null, event_type, detail = "" }) {
  if (!db) return;
  try {
    await db
      .prepare(
        `INSERT INTO ops_task_events (ref_id, ref_type, node_id, event_type, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(ref_id, ref_type, node_id, event_type, redactSecrets(detail).slice(0, 1000), new Date().toISOString())
      .run();
  } catch {}
}

function normalizeCapabilities(rawCaps = null) {
  const keys = ["wechat_draft", "image_gen", "llm_engine"];
  const out = {};
  for (const k of keys) {
    const item = rawCaps && typeof rawCaps === "object" ? rawCaps[k] : null;
    if (item && typeof item === "object" && ["ok", "error", "unknown"].includes(item.status)) {
      out[k] = {
        status: item.status,
        checked_at: item.checked_at || null,
        detail: item.detail ? redactSecrets(item.detail).slice(0, 200) : null,
      };
    } else {
      // 未显式探针检测的能力必须返回 unknown，严禁从心跳推断为正常
      out[k] = { status: "unknown", checked_at: null, detail: null };
    }
  }
  return out;
}

export async function opsHeartbeat(env, { node_id, hostname = "", outbound_ip = "", os_info = "", uptime = "", meta = {} }, fallbackIp = "") {
  const db = requireDb(env);
  if (!node_id) return { ok: false, error: "缺少 node_id" };
  const now = new Date().toISOString();
  const ip = outbound_ip || fallbackIp || "";
  await db
    .prepare(
      `INSERT INTO ops_nodes (node_id, hostname, outbound_ip, os_info, uptime, meta_json, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         hostname=excluded.hostname,
         outbound_ip=excluded.outbound_ip,
         os_info=excluded.os_info,
         uptime=excluded.uptime,
         meta_json=excluded.meta_json,
         last_seen=excluded.last_seen`
    )
    .bind(node_id, hostname, ip, os_info, uptime, JSON.stringify(meta || {}), now)
    .run();
  return { ok: true, node_id, last_seen: now };
}

export async function opsListNodes(env) {
  const db = requireDb(env);
  const { results } = await db.prepare("SELECT * FROM ops_nodes ORDER BY last_seen DESC").all();
  const nowMs = Date.now();
  const nodes = (results || []).map((r) => {
    const ageSec = Math.round((nowMs - Date.parse(r.last_seen)) / 1000);
    const meta = r.meta_json ? JSON.parse(r.meta_json) : {};
    return {
      node_id: r.node_id,
      display_name: r.node_id === "surface" ? "余舟（Surface）" : r.node_id === "kirin" ? "华为麒麟（Kirin）" : r.node_id,
      hostname: r.hostname,
      os_info: r.os_info,
      uptime: r.uptime,
      online: ageSec <= 180,
      heartbeat_status: ageSec <= 180 ? "online" : ageSec <= 900 ? "stale" : "offline",
      last_seen_sec_ago: ageSec,
      last_seen: r.last_seen,
      capabilities: normalizeCapabilities(meta.capabilities),
      meta,
    };
  });
  return { ok: true, count: nodes.length, nodes };
}

export async function reclaimExpiredOpsLeases(db) {
  if (!db) return { requeued: 0, failed: 0 };
  await ensureReliabilitySchema(db);
  const nowIso = new Date().toISOString();
  const legacyCutoffIso = new Date(Date.now() - LEGACY_RUNNING_TIMEOUT_MS).toISOString();
  let requeued = 0;
  let failed = 0;
  try {
    // 1. 有 lease_expires_at 且过期，或旧任务无 lease_expires_at 但卡死超过 20 分钟
    const r1 = await db
      .prepare(
        `UPDATE ops_tasks
         SET status = 'pending',
             lease_token = NULL,
             lease_expires_at = NULL,
             failure_reason = 'LEASE_EXPIRED_REQUEUED'
         WHERE status = 'running'
           AND COALESCE(attempt_count, 0) < COALESCE(max_attempts, 3)
           AND (
             (lease_expires_at IS NOT NULL AND lease_expires_at < ?)
             OR (lease_expires_at IS NULL AND started_at IS NOT NULL AND started_at < ?)
           )`
      )
      .bind(nowIso, legacyCutoffIso)
      .run();
    requeued = Number(r1?.meta?.changes || 0);

    const r2 = await db
      .prepare(
        `UPDATE ops_tasks
         SET status = 'failed',
             lease_token = NULL,
             lease_expires_at = NULL,
             failure_reason = 'MAX_RETRIES_EXCEEDED',
             finished_at = ?
         WHERE status = 'running'
           AND COALESCE(attempt_count, 0) >= COALESCE(max_attempts, 3)
           AND (
             (lease_expires_at IS NOT NULL AND lease_expires_at < ?)
             OR (lease_expires_at IS NULL AND started_at IS NOT NULL AND started_at < ?)
           )`
      )
      .bind(nowIso, nowIso, legacyCutoffIso)
      .run();
    failed = Number(r2?.meta?.changes || 0);
  } catch {
    // 兼容旧表/MockD1
  }
  return { requeued, failed };
}

export async function opsEnqueueTask(
  env,
  { target_node = "surface", action, params = {}, note = "", idempotency_key = null, max_attempts = 3, engine_planned = null }
) {
  const db = requireDb(env);
  await ensureReliabilitySchema(db);
  if (!ALLOWED_OPS_ACTIONS.includes(action)) {
    return {
      ok: false,
      error: `不允许的动作: ${action}。仅允许白名单动作: ${ALLOWED_OPS_ACTIONS.join(", ")}`,
    };
  }
  if (idempotency_key) {
    try {
      const existing = await db
        .prepare("SELECT task_id, target_node, action, status, created_at FROM ops_tasks WHERE idempotency_key = ? LIMIT 1")
        .bind(String(idempotency_key))
        .first();
      if (existing) {
        return { ok: true, deduplicated: true, ...existing };
      }
    } catch {}
  }
  const now = new Date().toISOString();
  const taskId = `ops_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const planned = engine_planned || params?.engine || null;
  await db
    .prepare(
      `INSERT INTO ops_tasks (task_id, target_node, action, params_json, note, status, idempotency_key, attempt_count, max_attempts, engine_planned, stage, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?, 'queued', ?)`
    )
    .bind(
      taskId,
      target_node,
      action,
      JSON.stringify(params || {}),
      redactSecrets(note || ""),
      idempotency_key ? String(idempotency_key) : null,
      Math.max(1, Math.min(5, Number(max_attempts) || 3)),
      planned,
      now
    )
    .run();
  await recordTaskEvent(db, { ref_id: taskId, node_id: target_node, event_type: "enqueued", detail: action });
  return { ok: true, task_id: taskId, target_node, action, status: "pending", created_at: now };
}

export async function opsPollNextTask(env, nodeId, { lease_seconds = DEFAULT_LEASE_SECONDS } = {}) {
  const db = requireDb(env);
  if (!nodeId) return { ok: false, error: "缺少 node 参数" };
  await reclaimExpiredOpsLeases(db);

  const row = await db
    .prepare(
      `SELECT task_id, target_node, action, params_json, note, created_at, attempt_count, max_attempts
       FROM ops_tasks
       WHERE target_node = ? AND status = 'pending'
       ORDER BY created_at ASC
       LIMIT 1`
    )
    .bind(nodeId)
    .first();

  if (!row) {
    return { ok: true, has_task: false, task: null };
  }

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const ttlSec = Math.max(60, Math.min(3600, Number(lease_seconds) || DEFAULT_LEASE_SECONDS));
  const leaseExpiresAt = new Date(nowMs + ttlSec * 1000).toISOString();
  const leaseToken = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `lease_${nowMs}_${Math.random().toString(36).slice(2, 8)}`;

  const upd = await db
    .prepare(
      `UPDATE ops_tasks
       SET status = 'running',
           started_at = ?,
           lease_token = ?,
           lease_expires_at = ?,
           attempt_count = COALESCE(attempt_count, 0) + 1,
           stage = 'running'
       WHERE task_id = ? AND status = 'pending'`
    )
    .bind(now, leaseToken, leaseExpiresAt, row.task_id)
    .run();

  if (!upd.meta?.changes) {
    return { ok: true, has_task: false, task: null };
  }

  await recordTaskEvent(db, {
    ref_id: row.task_id,
    node_id: nodeId,
    event_type: "claimed",
    detail: `attempt=${Number(row.attempt_count || 0) + 1}, lease_until=${leaseExpiresAt}`,
  });

  return {
    ok: true,
    has_task: true,
    task: {
      task_id: row.task_id,
      target_node: row.target_node,
      action: row.action,
      params: row.params_json ? JSON.parse(row.params_json) : {},
      note: row.note,
      created_at: row.created_at,
      started_at: now,
      lease_token: leaseToken,
      lease_expires_at: leaseExpiresAt,
      attempt_count: Number(row.attempt_count || 0) + 1,
    },
  };
}

export async function opsReportTask(
  env,
  {
    task_id,
    status = "done",
    exit_code = 0,
    stdout = "",
    stderr = "",
    lease_token = null,
    failure_reason = null,
    engine_planned = null,
    engine_actual = null,
    fallback_used = null,
    stage = null,
  }
) {
  const db = requireDb(env);
  await ensureReliabilitySchema(db);
  if (!task_id) return { ok: false, error: "缺少 task_id" };

  let finalStatus = "done";
  if (status === "uncertain_needs_verify" || status === "uncertain") {
    finalStatus = "uncertain_needs_verify";
  } else if (status === "failed" || Number(exit_code) !== 0) {
    finalStatus = "failed";
  }
  const now = new Date().toISOString();
  const maxOut = 32000;
  const cleanStdout = redactSecrets(stdout).slice(0, maxOut);
  const cleanStderr = redactSecrets(stderr).slice(0, maxOut);
  const cleanReason = failure_reason
    ? redactSecrets(failure_reason).slice(0, 500)
    : finalStatus === "failed"
      ? (cleanStderr || `exit_code=${Number(exit_code)}`).slice(0, 300)
      : null;

  // 若携带 lease_token 则校验有效租约（兼容未携带 lease_token 的旧节点）
  const sql = lease_token
    ? `UPDATE ops_tasks
       SET status = ?, exit_code = ?, stdout = ?, stderr = ?, finished_at = ?,
           lease_expires_at = NULL,
           failure_reason = ?,
           engine_planned = COALESCE(?, engine_planned),
           engine_actual = COALESCE(?, engine_actual),
           fallback_used = COALESCE(?, fallback_used),
           stage = COALESCE(?, ?)
       WHERE task_id = ? AND (lease_token IS NULL OR lease_token = ?)`
    : `UPDATE ops_tasks
       SET status = ?, exit_code = ?, stdout = ?, stderr = ?, finished_at = ?,
           lease_expires_at = NULL,
           failure_reason = ?,
           engine_planned = COALESCE(?, engine_planned),
           engine_actual = COALESCE(?, engine_actual),
           fallback_used = COALESCE(?, fallback_used),
           stage = COALESCE(?, ?)
       WHERE task_id = ?`;

  const binds = [
    finalStatus,
    Number(exit_code),
    cleanStdout,
    cleanStderr,
    now,
    cleanReason,
    engine_planned,
    engine_actual,
    fallback_used === null || fallback_used === undefined ? null : fallback_used ? 1 : 0,
    stage,
    finalStatus,
    task_id,
  ];
  if (lease_token) binds.push(lease_token);

  const upd = await db.prepare(sql).bind(...binds).run();
  if (lease_token && !upd.meta?.changes) {
    return { ok: false, error: "lease_token 不匹配或租约已失效，拒绝覆盖" };
  }
  await recordTaskEvent(db, { ref_id: task_id, event_type: `reported_${finalStatus}`, detail: cleanReason || "ok" });
  return { ok: true, task_id, status: finalStatus, exit_code: Number(exit_code), finished_at: now };
}

export async function opsGetTask(env, taskId) {
  const db = requireDb(env);
  const row = await db.prepare("SELECT * FROM ops_tasks WHERE task_id = ?").bind(taskId).first();
  if (!row) return { ok: false, error: `未找到任务: ${taskId}` };
  return {
    ok: true,
    task: {
      ...row,
      params: row.params_json ? JSON.parse(row.params_json) : {},
    },
  };
}

export async function opsListTasks(env, { target_node = "", status = "", limit = 20 } = {}) {
  const db = requireDb(env);
  await ensureReliabilitySchema(db);
  const lim = Math.min(Number(limit) || 20, 100);
  let sql =
    "SELECT task_id, target_node, action, note, status, exit_code, attempt_count, max_attempts, failure_reason, engine_planned, engine_actual, fallback_used, lease_expires_at, created_at, started_at, finished_at FROM ops_tasks WHERE 1=1";
  const binds = [];
  if (target_node) {
    sql += " AND target_node = ?";
    binds.push(target_node);
  }
  if (status) {
    sql += " AND status = ?";
    binds.push(status);
  }
  sql += " ORDER BY created_at DESC LIMIT ?";
  binds.push(lim);
  const { results } = await db.prepare(sql).bind(...binds).all();
  return { ok: true, count: (results || []).length, tasks: results || [] };
}

// ==================== 联邦驾驶舱聚合视图（纯真实数据，零模拟） ====================

export async function getCockpitOverview(env) {
  const db = requireDb(env);
  await ensureReliabilitySchema(db);
  await reclaimExpiredOpsLeases(db);

  const nodesRes = await opsListNodes(env);
  const nodes = nodesRes.nodes || [];

  const opsRes = await opsListTasks(env, { limit: 30 });
  const opsTasks = opsRes.tasks || [];

  let draftJobs = [];
  try {
    const { results } = await db
      .prepare(
        `SELECT job_id, idempotency_key, channel, title, lifecycle_status, content_stage,
                leased_by, attempt_count, max_attempts, media_id, inline_images_count,
                inline_images_uploaded, last_error_code, last_error_msg,
                engine_planned, engine_actual, fallback_used,
                created_at, started_at, finished_at, updated_at
         FROM draft_jobs_index
         ORDER BY created_at DESC
         LIMIT 30`
      )
      .all();
    draftJobs = results || [];
  } catch {}

  // 若 D1 draft_jobs_index 尚无历史旧数据，兼容只读展示 KV jobs:index（不修改旧数据）
  if (draftJobs.length === 0 && env?.CONTENT_HUB) {
    try {
      const idxRaw = await env.CONTENT_HUB.get("jobs:index");
      const kvItems = idxRaw ? JSON.parse(idxRaw) : [];
      draftJobs = kvItems.slice(0, 20).map((j) => ({
        job_id: j.job_id,
        channel: j.channel,
        title: j.title,
        lifecycle_status: j.status === "published" ? "published" : "ready_to_publish",
        content_stage: j.status === "published" ? "done" : "ready_to_publish",
        leased_by: null,
        attempt_count: j.status === "published" ? 1 : 0,
        max_attempts: 3,
        media_id: j.media_id || null,
        inline_images_count: 0,
        inline_images_uploaded: 0,
        last_error_code: null,
        last_error_msg: null,
        engine_planned: null,
        engine_actual: null,
        fallback_used: null,
        created_at: j.created_at,
        started_at: null,
        finished_at: j.status === "published" ? j.updated_at || j.created_at : null,
        source: "kv_legacy",
      }));
    } catch {}
  }

  // 统计 6 态计数（合并 ops_tasks 与 draft_jobs）
  const taskCounts = {
    queued: 0,
    running: 0,
    ready_to_publish: 0,
    published: 0,
    failed_manual: 0,
    uncertain_needs_verify: 0,
  };
  for (const t of opsTasks) {
    if (t.status === "pending") taskCounts.queued += 1;
    else if (t.status === "running") taskCounts.running += 1;
    else if (t.status === "failed") taskCounts.failed_manual += 1;
    else if (t.status === "uncertain_needs_verify") taskCounts.uncertain_needs_verify += 1;
  }
  for (const j of draftJobs) {
    if (j.lifecycle_status === "ready_to_publish") taskCounts.ready_to_publish += 1;
    else if (j.lifecycle_status === "publishing") taskCounts.running += 1;
    else if (j.lifecycle_status === "published") taskCounts.published += 1;
    else if (j.lifecycle_status === "failed_manual") taskCounts.failed_manual += 1;
    else if (j.lifecycle_status === "uncertain_needs_verify") taskCounts.uncertain_needs_verify += 1;
  }

  // 生成“需要我处理”真实告警
  const alerts = [];
  for (const n of nodes) {
    if (!n.online) {
      alerts.push({
        level: n.last_seen_sec_ago > 900 ? "high" : "warn",
        type: "node_offline",
        ref_id: n.node_id,
        message: `节点 ${n.display_name} 已离线 ${Math.floor(n.last_seen_sec_ago / 60)} 分钟`,
      });
    }
    for (const [capKey, capVal] of Object.entries(n.capabilities || {})) {
      if (capVal.status === "error") {
        alerts.push({
          level: "high",
          type: "capability_error",
          ref_id: `${n.node_id}:${capKey}`,
          message: `节点 ${n.display_name} 能力 ${capKey} 异常：${capVal.detail || "请检查凭据或网络"}`,
        });
      }
    }
  }
  for (const j of draftJobs) {
    if (j.lifecycle_status === "uncertain_needs_verify") {
      alerts.push({
        level: "high",
        type: "uncertain_needs_verify",
        ref_id: j.job_id,
        title: j.title,
        message: `草稿推稿结果待核实（防重复已拦截）：${j.title} — ${j.last_error_msg || "请检查微信草稿箱后人工确认"}`,
      });
    } else if (j.lifecycle_status === "failed_manual") {
      alerts.push({
        level: "warn",
        type: "draft_failed",
        ref_id: j.job_id,
        title: j.title,
        message: `草稿推稿失败需处理：${j.title}（${j.last_error_code || "ERR"}）`,
      });
    }
  }
  for (const t of opsTasks) {
    if (t.status === "failed") {
      alerts.push({
        level: "warn",
        type: "ops_task_failed",
        ref_id: t.task_id,
        message: `节点 ${t.target_node} 任务 ${t.action} 失败：${t.failure_reason || "exit_code=" + t.exit_code}`,
      });
    }
  }

  return {
    ok: true,
    generated_at: new Date().toISOString(),
    alerts: alerts.slice(0, 20),
    nodes,
    task_counts: taskCounts,
    draft_jobs: draftJobs,
    ops_tasks: opsTasks,
  };
}

// ==================== 24 小时自动失效全拼临时口令 + 全局防爆破锁定（D1 强一致） ====================

const PINYIN_SYLLABLES = [
  "an", "ao", "ba", "bai", "ban", "bao", "bei", "ben", "bi", "bian", "biao", "bin", "bo", "bu",
  "cai", "can", "cao", "ce", "cha", "chai", "chan", "chao", "che", "chen", "chi", "chou", "chu", "chuan", "chun", "ci", "cong", "cu", "cui", "cun",
  "da", "dai", "dan", "dao", "de", "deng", "di", "dian", "diao", "die", "ding", "dong", "dou", "du", "duan", "dui", "dun", "duo",
  "er", "fa", "fan", "fang", "fei", "fen", "feng", "fu",
  "ga", "gai", "gan", "gang", "gao", "ge", "gei", "gen", "geng", "gong", "gou", "gu", "gua", "guan", "gui", "gun", "guo",
  "ha", "hai", "han", "hang", "hao", "he", "hei", "hen", "heng", "hong", "hou", "hu", "hua", "huai", "huan", "hui", "hun", "huo",
  "ji", "jia", "jian", "jiao", "jie", "jin", "jing", "jiu", "ju", "juan", "jue", "jun",
  "ka", "kai", "kan", "kang", "kao", "ke", "ken", "keng", "kong", "kou", "ku", "kua", "kuai", "kuan", "kui", "kun", "kuo",
  "la", "lai", "lan", "lang", "lao", "le", "lei", "leng", "li", "lian", "liao", "lie", "lin", "ling", "liu", "long", "lou", "lu", "luan", "lun", "luo",
  "ma", "mai", "man", "mang", "mao", "me", "mei", "men", "meng", "mi", "mian", "miao", "mie", "min", "ming", "mo", "mou", "mu",
  "na", "nai", "nan", "nang", "nao", "nei", "nen", "neng", "ni", "nian", "niao", "nie", "nin", "ning", "niu", "nong", "nu", "nuan", "nuo",
  "ou", "pa", "pai", "pan", "pang", "pao", "pei", "pen", "peng", "pi", "pian", "piao", "pie", "pin", "ping", "po", "pou", "pu",
  "qi", "qia", "qian", "qiao", "qie", "qin", "qing", "qiu", "qu", "quan", "que", "qun",
  "ran", "rang", "rao", "re", "ren", "reng", "ri", "rong", "rou", "ru", "ruan", "rui", "run", "ruo",
  "sa", "sai", "san", "sang", "sao", "se", "sen", "sha", "shai", "shan", "shao", "she", "shen", "shi", "shou", "shu", "shua", "shui", "shun", "shuo", "si", "song", "sou", "su", "suan", "sui", "sun", "suo",
  "ta", "tai", "tan", "tang", "tao", "te", "teng", "ti", "tian", "tiao", "tie", "ting", "tong", "tou", "tu", "tuan", "tui", "tun", "tuo",
  "wa", "wai", "wan", "wang", "wei", "wen", "weng", "wo", "wu",
  "xi", "xia", "xian", "xiao", "xie", "xin", "xing", "xiu", "xu", "xuan", "xue", "xun",
  "ya", "yan", "yang", "yao", "ye", "yi", "yin", "ying", "yong", "you", "yu", "yuan", "yue", "yun",
  "za", "zai", "zan", "zang", "zao", "ze", "zei", "zen", "zha", "zhai", "zhan", "zhao", "zhe", "zhen", "zhi", "zhou", "zhu", "zhua", "zhui", "zhun", "zhuo", "zi", "zong", "zou", "zu", "zuan", "zui", "zun", "zuo",
];

function secureRandInt(max) {
  if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== "function") {
    throw new Error("CSPRNG (crypto.getRandomValues) is unavailable");
  }
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  while (true) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % max;
  }
}

export function generatePinyinToken() {
  const n = PINYIN_SYLLABLES.length;
  for (let i = 0; i < 256; i++) {
    const a = PINYIN_SYLLABLES[secureRandInt(n)];
    const b = PINYIN_SYLLABLES[secureRandInt(n)];
    const c = PINYIN_SYLLABLES[secureRandInt(n)];
    const candidate = a + b + c;
    if (candidate.length >= 8 && candidate.length <= 10 && /^[a-z]+$/.test(candidate)) {
      return candidate;
    }
  }
  throw new Error("Failed to generate pinyin token within 8-10 chars");
}

async function ensureTempTokenTables(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ops_temp_tokens (
         id TEXT PRIMARY KEY,
         token TEXT NOT NULL,
         created_at TEXT NOT NULL,
         expires_at TEXT NOT NULL
       )`
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ops_auth_failures_v2 (
         id TEXT PRIMARY KEY,
         fail_count INTEGER NOT NULL DEFAULT 0,
         window_start_ms INTEGER NOT NULL DEFAULT 0,
         locked_until_ms INTEGER NOT NULL DEFAULT 0
       )`
    )
    .run();
}

const RATE_LIMIT_MAX_FAILS = 8;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_LOCK_MS = 10 * 60 * 1000;

function rateLimitKeys(clientIp) {
  const keys = ["global"];
  if (clientIp) keys.push(`ip:${clientIp}`);
  return keys;
}

export async function isAuthRateLimited(env, clientIp = "") {
  if (!env?.OPS_DB) return true;
  try {
    await ensureTempTokenTables(env.OPS_DB);
    const nowMs = Date.now();
    for (const key of rateLimitKeys(clientIp)) {
      const row = await env.OPS_DB
        .prepare("SELECT locked_until_ms FROM ops_auth_failures_v2 WHERE id = ?")
        .bind(key)
        .first();
      if (row && Number(row.locked_until_ms) > nowMs) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

export async function recordAuthFailure(env, clientIp = "") {
  if (!env?.OPS_DB) return true;
  try {
    await ensureTempTokenTables(env.OPS_DB);
    const nowMs = Date.now();
    const lockUntilMs = nowMs + RATE_LIMIT_LOCK_MS;
    let newlyLocked = false;
    for (const key of rateLimitKeys(clientIp)) {
      const row = await env.OPS_DB
        .prepare(
          `INSERT INTO ops_auth_failures_v2 (id, fail_count, window_start_ms, locked_until_ms)
           VALUES (?, 1, ?, 0)
           ON CONFLICT(id) DO UPDATE SET
             fail_count = CASE
               WHEN ? - ops_auth_failures_v2.window_start_ms > ? THEN 1
               ELSE ops_auth_failures_v2.fail_count + 1
             END,
             window_start_ms = CASE
               WHEN ? - ops_auth_failures_v2.window_start_ms > ? THEN ?
               ELSE ops_auth_failures_v2.window_start_ms
             END,
             locked_until_ms = CASE
               WHEN ? - ops_auth_failures_v2.window_start_ms > ? THEN 0
               WHEN ops_auth_failures_v2.fail_count + 1 >= ? THEN ?
               ELSE ops_auth_failures_v2.locked_until_ms
             END
           RETURNING fail_count, locked_until_ms`
        )
        .bind(
          key, nowMs,
          nowMs, RATE_LIMIT_WINDOW_MS,
          nowMs, RATE_LIMIT_WINDOW_MS, nowMs,
          nowMs, RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_FAILS, lockUntilMs
        )
        .first();
      if (!row || Number(row.locked_until_ms) > nowMs || Number(row.fail_count) >= RATE_LIMIT_MAX_FAILS) {
        newlyLocked = true;
      }
    }
    return newlyLocked;
  } catch {
    return true;
  }
}

export async function clearAuthFailures(env, clientIp = "") {
  if (!env?.OPS_DB) return;
  try {
    await ensureTempTokenTables(env.OPS_DB);
    for (const key of rateLimitKeys(clientIp)) {
      await env.OPS_DB.prepare("DELETE FROM ops_auth_failures_v2 WHERE id = ?").bind(key).run();
    }
  } catch {}
}

export async function verifyTempToken(env, providedToken) {
  if (!env?.OPS_DB || !providedToken) return false;
  try {
    await ensureTempTokenTables(env.OPS_DB);
    const row = await env.OPS_DB
      .prepare("SELECT token, expires_at FROM ops_temp_tokens WHERE id = 'active'")
      .first();
    if (!row) return false;
    const expMs = Date.parse(row.expires_at);
    if (Number.isNaN(expMs) || Date.now() >= expMs) {
      await env.OPS_DB.prepare("DELETE FROM ops_temp_tokens WHERE id = 'active' AND token = ?").bind(row.token).run();
      return false;
    }
    return row.token === providedToken;
  } catch {
    return false;
  }
}

export async function rotateTempToken(env, { ttl_seconds = 86400 } = {}) {
  const db = requireDb(env);
  await ensureTempTokenTables(db);
  const ttl = Math.max(1, Math.min(86400, Math.floor(Number(ttl_seconds) || 86400)));
  const token = generatePinyinToken();
  const nowMs = Date.now();
  const created_at = new Date(nowMs).toISOString();
  const expires_at = new Date(nowMs + ttl * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO ops_temp_tokens (id, token, created_at, expires_at)
       VALUES ('active', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         token = excluded.token,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at`
    )
    .bind(token, created_at, expires_at)
    .run();
  await db.prepare("DELETE FROM ops_auth_failures_v2").run();
  return {
    ok: true,
    token,
    length: token.length,
    created_at,
    expires_at,
    ttl_seconds: ttl,
  };
}

export async function clearTempToken(env) {
  const db = requireDb(env);
  await ensureTempTokenTables(db);
  await db.prepare("DELETE FROM ops_temp_tokens WHERE id = 'active'").run();
  return { ok: true, cleared: true };
}

export async function getTempTokenStatus(env) {
  const db = requireDb(env);
  await ensureTempTokenTables(db);
  const row = await db
    .prepare("SELECT token, created_at, expires_at FROM ops_temp_tokens WHERE id = 'active'")
    .first();
  if (!row) {
    return { ok: true, active: false, expired: false };
  }
  const expMs = Date.parse(row.expires_at);
  const remSec = Math.floor((expMs - Date.now()) / 1000);
  if (Number.isNaN(expMs) || remSec <= 0) {
    await db.prepare("DELETE FROM ops_temp_tokens WHERE id = 'active' AND token = ?").bind(row.token).run();
    return { ok: true, active: false, expired: true };
  }
  return {
    ok: true,
    active: true,
    expired: false,
    length: row.token.length,
    created_at: row.created_at,
    expires_at: row.expires_at,
    remaining_seconds: remSec,
  };
}

export async function opsGetPublisherNodeHealth(env, nodeId = "surface") {
  if (!env?.OPS_DB) {
    return { node_id: nodeId, name: nodeId === "surface" ? "余舟" : nodeId, online: null, note: "OPS_DB 未绑定" };
  }
  try {
    const row = await env.OPS_DB
      .prepare("SELECT node_id, hostname, outbound_ip, last_seen FROM ops_nodes WHERE node_id = ?")
      .bind(nodeId)
      .first();
    if (!row) {
      return { node_id: nodeId, name: nodeId === "surface" ? "余舟" : nodeId, online: false, last_seen: null };
    }
    const secAgo = Math.floor((Date.now() - Date.parse(row.last_seen)) / 1000);
    return {
      node_id: row.node_id,
      name: nodeId === "surface" ? "余舟" : row.node_id,
      hostname: row.hostname,
      last_seen: row.last_seen,
      seconds_ago: secAgo,
      online: secAgo <= 180,
    };
  } catch {
    return { node_id: nodeId, name: nodeId === "surface" ? "余舟" : nodeId, online: null };
  }
}

export async function opsEnqueueBatch(env, { target_node = "surface", tasks = [], batch_note = "" } = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { ok: false, error: "tasks 不能为空数组" };
  }
  if (tasks.length > 12) {
    return { ok: false, error: "单批次最多并行下发 12 条子任务" };
  }
  const batch_id = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const enqueued = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i] || {};
    const node = t.target_node || target_node || "surface";
    const action = t.action || "run_agent_task";
    const params = {
      ...(t.params || {}),
      ...(t.prompt ? { prompt: t.prompt } : {}),
      ...(t.engine ? { engine: t.engine } : {}),
      ...(t.complexity ? { complexity: t.complexity } : {}),
      ...(t.workdir ? { workdir: t.workdir } : {}),
      batch_id,
      subtask_index: i + 1,
    };
    const note = `[${batch_id}#${i + 1}] ${t.note || batch_note || "并行子任务"}`.slice(0, 200);
    const res = await opsEnqueueTask(env, {
      target_node: node,
      action,
      params,
      note,
      idempotency_key: t.idempotency_key || null,
      engine_planned: t.engine || null,
    });
    enqueued.push(res);
  }
  return {
    ok: enqueued.every((x) => x.ok),
    batch_id,
    count: enqueued.length,
    tasks: enqueued,
  };
}

export async function opsGetBatch(env, batchId) {
  const db = requireDb(env);
  if (!batchId) return { ok: false, error: "缺少 batch_id" };
  const { results } = await db
    .prepare(
      `SELECT task_id, target_node, action, note, status, exit_code, attempt_count, failure_reason, engine_planned, engine_actual, fallback_used, stdout, stderr, created_at, started_at, finished_at
       FROM ops_tasks
       WHERE note LIKE ?
       ORDER BY created_at ASC
       LIMIT 50`
    )
    .bind(`[${batchId}#%`)
    .all();
  const list = results || [];
  const summary = { pending: 0, running: 0, done: 0, failed: 0, uncertain_needs_verify: 0 };
  for (const r of list) {
    if (summary[r.status] !== undefined) summary[r.status] += 1;
  }
  const all_done = list.length > 0 && summary.pending === 0 && summary.running === 0;
  return { ok: true, batch_id: batchId, total: list.length, all_done, summary, tasks: list };
}
