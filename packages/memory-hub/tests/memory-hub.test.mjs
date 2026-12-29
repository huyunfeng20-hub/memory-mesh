import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { handleHubRequest, redactSecrets, fetchWithTimeout } from "../memory-hub.js";
import { evaluatePool, selectCompute, nextResetMs, COMPUTE_POOLS } from "../brain-ops.js";
import { extractOtp, maskOtpInBody, normalizeReceivedAt } from "../sms.js";

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(str)));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function createMockDb(seed = {}) {
  const state = {
    api_tokens: [...(seed.api_tokens || [])],
    memories: [...(seed.memories || [])],
    handoffs: [...(seed.handoffs || [])],
    anti_patterns: [...(seed.anti_patterns || [])],
    agent_heartbeats: [...(seed.agent_heartbeats || [])],
    audit_logs: [...(seed.audit_logs || [])],
    learning_seeds: [...(seed.learning_seeds || [])],
    ops_temp_tokens: [...(seed.ops_temp_tokens || [])],
    memory_inbox: [...(seed.memory_inbox || [])],
    compute_state: [...(seed.compute_state || [])],
    working_context: [...(seed.working_context || [])],
    human_decisions: [...(seed.human_decisions || [])],
    oauth_clients: [...(seed.oauth_clients || [])],
    oauth_codes: [...(seed.oauth_codes || [])],
    oauth_tokens: [...(seed.oauth_tokens || [])],
    sms_messages: [...(seed.sms_messages || [])],
    queries: [],
  };

  function prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...args) {
        bound = args;
        return stmt;
      },
      async first() {
        state.queries.push({ sql, bound, mode: "first" });
        if (sql.includes("FROM api_tokens WHERE token_hash = ?")) {
          return state.api_tokens.find((t) => t.token_hash === bound[0]) || null;
        }
        if (sql.includes("FROM ops_temp_tokens WHERE id = 'active'")) {
          return state.ops_temp_tokens[0] || null;
        }
        if (sql.includes("FROM agent_heartbeats WHERE node = ?")) {
          return state.agent_heartbeats.find((h) => h.node === bound[0]) || null;
        }
        if (sql.includes("FROM memories WHERE namespace=? AND content_hash=?")) {
          return state.memories.find((m) => m.namespace === bound[0] && m.content_hash === bound[1]) || null;
        }
        if (sql.includes("FROM memory_inbox WHERE content_hash=? AND status='pending'")) {
          return state.memory_inbox.find((i) => i.content_hash === bound[0] && i.status === "pending") || null;
        }
        if (sql.includes("FROM compute_state WHERE pool=?")) {
          return state.compute_state.find((c) => c.pool === bound[0]) || null;
        }
        if (sql.includes("SELECT id, namespace, category, kind, review_state, statement")) {
          return state.memories.find((m) => m.id === bound[0]) || null;
        }
        if (sql.includes("SELECT COUNT(*) as c FROM memory_inbox WHERE status='pending'")) {
          return { c: state.memory_inbox.filter((i) => i.status === "pending").length };
        }
        if (sql.includes("SELECT COUNT(*) as c FROM memories WHERE status='active' AND review_state='pending_review'")) {
          return { c: state.memories.filter((m) => m.status === "active" && m.review_state === "pending_review").length };
        }
        if (sql.includes("SELECT COUNT(*) as c FROM memories WHERE review_state='dormant'")) {
          return { c: state.memories.filter((m) => m.review_state === "dormant").length };
        }
        if (sql.includes("SELECT COUNT(*) as c FROM working_context")) {
          return { c: state.working_context.length };
        }
        if (sql.includes("SELECT COUNT(*) as c FROM memories WHERE status='active' AND namespace='global'")) {
          return { c: state.memories.filter((m) => m.status === "active" && m.namespace === "global").length };
        }
        if (sql.includes("SELECT COUNT(*) as c FROM memories WHERE status='active'")) {
          return { c: state.memories.filter((m) => m.status === "active").length };
        }
        if (sql.includes("FROM oauth_clients WHERE id = ?")) {
          return state.oauth_clients.find((c) => c.id === bound[0]) || null;
        }
        if (sql.includes("FROM oauth_codes WHERE code_hash = ?")) {
          return state.oauth_codes.find((c) => c.code_hash === bound[0]) || null;
        }
        if (sql.includes("FROM oauth_tokens WHERE token_hash = ?")) {
          return state.oauth_tokens.find((t) => t.token_hash === bound[0]) || null;
        }
        if (sql.includes("FROM sms_messages WHERE idempotency_key = ?")) {
          return state.sms_messages.find((m) => m.idempotency_key === bound[0]) || null;
        }
        return null;
      },
      async all() {
        state.queries.push({ sql, bound, mode: "all" });
        if (sql.includes("FROM memories WHERE namespace='global' AND status='active'")) {
          const lim = bound[0];
          const res = state.memories.filter((m) => m.namespace === "global" && m.status === "active" && (m.review_state || "approved") === "approved");
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM working_context WHERE namespace=?")) {
          return { results: state.working_context.filter((w) => w.namespace === bound[0]) };
        }
        if (sql.includes("FROM working_context WHERE ttl_expires_at")) {
          return { results: state.working_context };
        }
        if (sql.includes("FROM memories WHERE namespace=? AND status='active' AND tier='L0_public'")) {
          const [ns, lim] = bound;
          const res = state.memories.filter((m) => m.namespace === ns && m.status === "active" && m.tier === "L0_public");
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM memories WHERE namespace=? AND status='active' AND tier IN ('L0_public','L1_scoped')")) {
          const [ns, lim] = bound;
          const res = state.memories.filter(
            (m) => m.namespace === ns && m.status === "active" && (m.tier === "L0_public" || m.tier === "L1_scoped")
          );
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM memories WHERE namespace IN (?, 'global') AND status='active' AND statement LIKE ?")) {
          const [ns, likePat, lim] = bound;
          const re = likeToRegex(likePat, sql.includes("ESCAPE '\\'"));
          const res = state.memories.filter(
            (m) => (m.namespace === ns || m.namespace === "global") && m.status === "active" && re.test(m.statement)
          );
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM memories WHERE namespace=? AND status='active' AND statement LIKE ?")) {
          const [ns, likePat, lim] = bound;
          const re = likeToRegex(likePat, sql.includes("ESCAPE '\\'"));
          const res = state.memories.filter(
            (m) => m.namespace === ns && m.status === "active" && re.test(m.statement)
          );
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM memories WHERE namespace=? AND status='active' ORDER BY updated_at DESC LIMIT ?")) {
          const [ns, lim] = bound;
          const res = state.memories.filter((m) => m.namespace === ns && m.status === "active");
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM anti_patterns")) {
          return { results: state.anti_patterns };
        }
        if (sql.includes("FROM handoffs WHERE to_ns=? AND status='unread'")) {
          const [toNs] = bound;
          return { results: state.handoffs.filter((h) => h.to_ns === toNs && h.status === "unread") };
        }
        if (sql.includes("FROM handoffs WHERE from_ns=? AND to_ns=? AND title=? AND payload=?")) {
          const [fromNs, toNs, title, payload] = bound;
          const res = state.handoffs
            .filter((h) => h.from_ns === fromNs && h.to_ns === toNs && h.title === title && h.payload === payload)
            .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
          return { results: res.slice(0, 5) };
        }
        if (sql.includes("FROM handoffs WHERE status='unread' AND (to_ns=? OR from_ns=?)")) {
          const [toNs, fromNs] = bound;
          const res = state.handoffs
            .filter((h) => h.status === "unread" && (h.to_ns === toNs || h.from_ns === fromNs))
            .sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")));
          return { results: res.slice(0, 100) };
        }
        if (sql.includes("FROM handoffs WHERE from_ns=? OR to_ns=?")) {
          const [fromNs, toNs] = bound;
          const res = state.handoffs
            .filter((h) => h.from_ns === fromNs || h.to_ns === toNs)
            .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
          return { results: res.slice(0, 200) };
        }
        if (sql.includes("FROM compute_state")) {
          return { results: [...state.compute_state] };
        }
        if (sql.includes("FROM memory_inbox WHERE status='pending' ORDER BY created_at ASC LIMIT ?")) {
          const [lim] = bound;
          const res = state.memory_inbox
            .filter((i) => i.status === "pending")
            .sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")));
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM memories WHERE") && sql.includes("ORDER BY updated_at DESC LIMIT ?") && sql.includes("review_state")) {
          const kw = bound[0];
          const re = likeToRegex(kw, sql.includes("ESCAPE '\\'"));
          let idx = 1;
          const ns = sql.includes("namespace=?") ? bound[idx++] : null;
          const rev = sql.includes("review_state=?") ? bound[idx++] : null;
          const lim = bound[idx];
          const res = state.memories.filter((m) => m.status === "active" && (!ns || m.namespace === ns) && (!rev || (m.review_state || "approved") === rev) && re.test(m.statement));
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM memories WHERE status='active' AND namespace=? AND statement LIKE ?")) {
          const [ns, likePat, lim] = bound;
          const re = likeToRegex(likePat, sql.includes("ESCAPE '\\'"));
          const res = state.memories.filter((m) => m.status === "active" && m.namespace === ns && re.test(m.statement));
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM memories WHERE status='active' AND statement LIKE ?")) {
          const [likePat, lim] = bound;
          const re = likeToRegex(likePat, sql.includes("ESCAPE '\\'"));
          const res = state.memories.filter((m) => m.status === "active" && re.test(m.statement));
          return { results: lim < 0 ? res : res.slice(0, lim) };
        }
        if (sql.includes("FROM sms_messages WHERE is_otp=1")) {
          const res = state.sms_messages
            .filter((m) => m.is_otp === 1 && m.otp_code)
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
          return { results: res.slice(0, bound[0]) };
        }
        if (sql.includes("FROM sms_messages WHERE (from_addr LIKE")) {
          const re = likeToRegex(bound[0], sql.includes("ESCAPE '\\'"));
          const res = state.sms_messages
            .filter((m) => re.test(m.from_addr) || re.test(m.body))
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
          return { results: res.slice(0, bound[2]) };
        }
        if (sql.includes("FROM sms_messages ORDER BY")) {
          const res = [...state.sms_messages].sort((a, b) =>
            String(b.created_at).localeCompare(String(a.created_at))
          );
          return { results: res.slice(0, bound[0]) };
        }
        return { results: [] };
      },
      async run() {
        state.queries.push({ sql, bound, mode: "run" });
        if (sql.startsWith("INSERT INTO sms_messages")) {
          const [id, idempotency_key, from_addr, body, received_at, device_id, is_otp, otp_code] = bound;
          state.sms_messages.push({
            id, idempotency_key, from_addr, body, received_at, device_id, is_otp, otp_code,
            created_at: new Date(Date.now() + state.sms_messages.length).toISOString(),
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT INTO oauth_clients")) {
          const [id, client_name, redirect_uris_json] = bound;
          state.oauth_clients.push({ id, client_name, redirect_uris_json, created_at: new Date().toISOString() });
          return { success: true };
        }
        if (sql.startsWith("INSERT INTO oauth_codes")) {
          const [code_hash, client_id, redirect_uri, code_challenge, scope, resource, expires_at] = bound;
          state.oauth_codes.push({
            code_hash, client_id, redirect_uri, code_challenge, code_challenge_method: "S256",
            scope, resource, expires_at, used: 0, used_at: null, created_at: new Date().toISOString(),
          });
          return { success: true };
        }
        if (sql.startsWith("UPDATE oauth_codes SET used = 1")) {
          const row = state.oauth_codes.find((c) => c.code_hash === bound[0] && !c.used);
          if (!row) return { success: true, meta: { changes: 0 } };
          row.used = 1;
          row.used_at = new Date().toISOString();
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT INTO oauth_tokens")) {
          const [id, token_type, token_hash, family_id, client_id, scopes_json, expires_at] = bound;
          state.oauth_tokens.push({
            id, token_type, token_hash, family_id, client_id, namespace: "gemini", scopes_json,
            expires_at, revoked: 0, revoked_at: null, last_used_at: null, created_at: new Date().toISOString(),
          });
          return { success: true };
        }
        if (sql.startsWith("UPDATE oauth_tokens SET last_used_at")) {
          const row = state.oauth_tokens.find((t) => t.id === bound[0]);
          if (row) row.last_used_at = new Date().toISOString();
          return { success: true };
        }
        if (sql.startsWith("UPDATE oauth_tokens SET expires_at = ?")) {
          const [expires_at, token_hash] = bound;
          const row = state.oauth_tokens.find((t) => t.token_hash === token_hash && t.token_type === "refresh" && !t.revoked);
          if (!row) return { success: true, meta: { changes: 0 } };
          row.expires_at = expires_at;
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE oauth_tokens SET revoked = 1")) {
          const [family_id] = bound;
          let changes = 0;
          for (const t of state.oauth_tokens) {
            if (t.family_id === family_id && !t.revoked) {
              t.revoked = 1;
              t.revoked_at = new Date().toISOString();
              changes++;
            }
          }
          return { success: true, meta: { changes } };
        }
        if (sql.startsWith("INSERT INTO memories (id, namespace, category, kind, review_state")) {
          const [id, namespace, category, kind, review_state, statement, confidence, tier, sources_json, content_hash, verify_status, verify_note] = bound;
          state.memories.push({ id, namespace, category, kind, review_state, statement, confidence, tier, status: "active", ref_count: 0, sources_json, content_hash, verify_status, verify_note });
        } else if (sql.startsWith("INSERT INTO memories")) {
          const [id, namespace, category, statement, confidence, tier, sources_json, content_hash] = bound;
          state.memories.push({ id, namespace, category, kind: "fact", review_state: "approved", statement, confidence, tier, status: "active", ref_count: 0, sources_json, content_hash });
        } else if (sql.startsWith("UPDATE memories SET statement=?")) {
          const [stmt, cat, kind, rev, tier, conf, refCount, vStatus, vNote, hash, id] = bound;
          const row = state.memories.find((m) => m.id === id);
          if (row) Object.assign(row, { statement: stmt, category: cat, kind, review_state: rev, tier, confidence: conf, ref_count: refCount, verify_status: vStatus, verify_note: vNote, content_hash: hash });
        } else if (sql.startsWith("UPDATE memories SET review_state='dormant'")) {
          const row = state.memories.find((m) => m.id === bound[0]);
          if (row) row.review_state = "dormant";
        } else if (sql.startsWith("INSERT INTO working_context")) {
          const [id, namespace, task_key, summary, ttlHours] = bound;
          const idx = state.working_context.findIndex((w) => w.namespace === namespace && w.task_key === task_key);
          const row = { id, namespace, task_key, summary, ttl_expires_at: new Date(Date.now() + ttlHours * 3600_000).toISOString(), updated_at: new Date().toISOString() };
          if (idx >= 0) state.working_context[idx] = row;
          else state.working_context.push(row);
        } else if (sql.startsWith("INSERT INTO handoffs")) {
          const [id, from_ns, to_ns, title, payload] = bound;
          const created_at = new Date().toISOString().slice(0, 19).replace("T", " ");
          state.handoffs.push({ id, from_ns, to_ns, title, payload, status: "unread", created_at });
        } else if (sql.startsWith("UPDATE handoffs SET status='done'")) {
          const [id, toNs] = bound;
          const row = state.handoffs.find((h) => h.id === id && (!toNs || h.to_ns === toNs));
          if (row) row.status = "done";
        } else if (sql.startsWith("INSERT INTO audit_logs")) {
          state.audit_logs.push({ id: bound[0], actor: bound[1], namespace: bound[2], action: bound[3], detail: bound[4] });
        } else if (sql.startsWith("INSERT INTO api_tokens")) {
          state.api_tokens.push({
            id: bound[0],
            label: bound[1],
            namespace: bound[2],
            scopes_json: bound[3],
            token_hash: bound[4],
            token_prefix: bound[5],
            revoked: 0,
          });
        } else if (sql.startsWith("INSERT INTO learning_seeds")) {
          state.learning_seeds.push({ id: bound[0], topic: bound[1], title: bound[2], summary: bound[3], url: bound[4] });
        } else if (sql.startsWith("INSERT INTO memory_inbox")) {
          const [id, from_ns, from_label, source_agent, kind, content, importance, content_hash] = bound;
          state.memory_inbox.push({
            id, from_ns, from_label, source_agent, kind, content, importance,
            status: "pending", content_hash,
            result_note: null, processed_by: null, processed_at: null,
            created_at: new Date().toISOString(),
          });
        } else if (sql.startsWith("INSERT OR REPLACE INTO compute_state")) {
          const [pool, status, remaining, unit, exhausted_until, reset_at, extra_json, verified_at, source, updated_at] = bound;
          const idx = state.compute_state.findIndex((c) => c.pool === pool);
          const row = { pool, status, remaining, unit, exhausted_until, reset_at, extra_json, verified_at, source, updated_at };
          if (idx >= 0) state.compute_state[idx] = row;
          else state.compute_state.push(row);
        } else if (sql.startsWith("UPDATE memory_inbox SET status=?")) {
          const [st, note, processedBy, iid] = bound;
          const row = state.memory_inbox.find((i) => i.id === iid && i.status === "pending");
          if (row) {
            row.status = st;
            row.result_note = note;
            row.processed_by = processedBy;
            row.processed_at = new Date().toISOString();
          }
        } else if (sql.startsWith("UPDATE memories SET statement=?")) {
          const [stmt, cat, tier, conf, hash, id] = bound;
          const row = state.memories.find((m) => m.id === id);
          if (row) {
            row.statement = stmt;
            row.category = cat;
            row.tier = tier;
            row.confidence = conf;
            row.content_hash = hash;
          }
        } else if (sql.startsWith("UPDATE memories SET status='archived'")) {
          const [id] = bound;
          const row = state.memories.find((m) => m.id === id);
          if (row) row.status = "archived";
        } else if (sql.startsWith("UPDATE memories SET status='consolidated'")) {
          const [id] = bound;
          const row = state.memories.find((m) => m.id === id);
          if (row) row.status = "consolidated";
        } else if (sql.startsWith("UPDATE memories SET confidence=?, ref_count=?, last_referenced_at=datetime('now')")) {
          const [conf, refCount, id] = bound;
          const row = state.memories.find((m) => m.id === id);
          if (row) {
            row.confidence = conf;
            row.ref_count = refCount;
            row.last_referenced_at = new Date().toISOString().slice(0, 19).replace("T", " ");
          }
        } else if (sql.startsWith("UPDATE memories SET category=?, kind=?, review_state='approved'")) {
          const [cat, kind, stmt, conf, tier, sourcesJson, id] = bound;
          const row = state.memories.find((m) => m.id === id);
          if (row) {
            Object.assign(row, {
              category: cat,
              kind,
              review_state: "approved",
              statement: stmt,
              confidence: conf,
              tier,
              status: "active",
              sources_json: sourcesJson,
            });
          }
        } else if (sql.startsWith("INSERT INTO human_decisions")) {
          const [
            id,
            mem_id,
            action,
            note,
            dwell_ms,
            edited,
            category,
            namespace,
            confidence_before,
            decision_order,
            decided_at,
            device,
            actor_ns,
            actor_label,
            result_mem_id,
          ] = bound;
          state.human_decisions.push({
            id,
            mem_id,
            action,
            note,
            dwell_ms,
            edited,
            category,
            namespace,
            confidence_before,
            decision_order,
            decided_at,
            device,
            actor_ns,
            actor_label,
            result_mem_id,
            created_at: new Date().toISOString().slice(0, 19).replace("T", " "),
          });
        }
        return { success: true };
      },
    };
    return stmt;
  }

  return { prepare, state };
}

function likeToRegex(pattern, hasEscape) {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (hasEscape && ch === "\\" && i + 1 < pattern.length) {
      out += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (ch === "%") {
      out += ".*";
    } else if (ch === "_") {
      out += ".";
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

async function makeEnv() {
  const qilinHash = await sha256Hex("slm_qili_secret_token_001");
  const surfaceHash = await sha256Hex("slm_surf_secret_token_002");
  const ciReadonlyHash = await sha256Hex("slm_ciro_secret_token_003");
  const peerReaderHash = await sha256Hex("slm_peer_secret_token_004");
  const curatorHash = await sha256Hex("slm_curator_secret_token_005");
  const smsBridgeHash = await sha256Hex("slm_smsbridge_secret_token_006");
  const smsReaderHash = await sha256Hex("slm_smsreader_secret_token_007");

  const memDb = createMockDb({
    api_tokens: [
      {
        id: "tok_qilin",
        label: "node-a-node",
        namespace: "node-a",
        scopes_json: JSON.stringify(["global:read", "ns:rw", "handoff:rw", "bootstrap:read"]),
        token_hash: qilinHash,
        revoked: 0,
      },
      {
        id: "tok_surface",
        label: "surface-node",
        namespace: "surface",
        scopes_json: JSON.stringify(["global:read", "ns:rw", "handoff:rw", "bootstrap:read"]),
        token_hash: surfaceHash,
        revoked: 0,
      },
      {
        id: "tok_ci_ro",
        label: "ci-readonly",
        namespace: "ci",
        scopes_json: JSON.stringify([]),
        token_hash: ciReadonlyHash,
        revoked: 0,
      },
      {
        id: "tok_peer_reader",
        label: "peer-reader",
        namespace: "surface",
        scopes_json: JSON.stringify(["global:read", "peer:read"]),
        token_hash: peerReaderHash,
        revoked: 0,
      },
      {
        id: "tok_sms_bridge",
        label: "sms-bridge-surface",
        namespace: "surface",
        scopes_json: JSON.stringify(["sms:bridge"]),
        token_hash: smsBridgeHash,
        revoked: 0,
      },
      {
        id: "tok_sms_reader",
        label: "sms-reader",
        namespace: "cloud",
        scopes_json: JSON.stringify(["global:read", "sms:read"]),
        token_hash: smsReaderHash,
        revoked: 0,
      },
      {
        id: "tok_curator",
        label: "curator-brain",
        namespace: "node-a",
        scopes_json: JSON.stringify(["global:read", "ns:rw", "handoff:rw", "bootstrap:read", "memory:curate"]),
        token_hash: curatorHash,
        revoked: 0,
      },
    ],
    memories: [
      { id: "m_g1", namespace: "global", category: "identity", statement: "Global public rule", confidence: 0.99, tier: "L0_public", status: "active" },
      { id: "m_q_pub", namespace: "node-a", category: "project", statement: "NodeA L0 public note", confidence: 0.9, tier: "L0_public", status: "active" },
      { id: "m_q_scoped", namespace: "node-a", category: "project", statement: "NodeA L1 scoped secret plan", confidence: 0.9, tier: "L1_scoped", status: "active" },
      { id: "m_q_priv", namespace: "node-a", category: "finance_views", statement: "NodeA L2 private note", confidence: 0.9, tier: "L2_private", status: "active" },
      { id: "m_s_scoped", namespace: "surface", category: "project", statement: "Surface 100% private draft", confidence: 0.9, tier: "L1_scoped", status: "active" },
    ],
    handoffs: [
      { id: "ho_to_qilin", from_ns: "surface", to_ns: "node-a", title: "For NodeA", payload: "node-a task", status: "unread" },
      { id: "ho_to_surface", from_ns: "node-a", to_ns: "surface", title: "For Surface", payload: "surface task", status: "unread" },
    ],
    anti_patterns: [{ statement: "Never leak secrets", reason: "Security" }],
  });

  const opsDb = createMockDb({
    ops_temp_tokens: [
      { token: "temp_24h_shared_token_xyz", expires_at: new Date(Date.now() + 3600_000).toISOString() },
    ],
  });

  return {
    MEM_DB: memDb,
    OPS_DB: opsDb,
    HUB_ADMIN_PASSWORD: "super-strong-admin-password",
    HUB_COOKIE_SECRET: "super-strong-cookie-secret",
    HUB_INGEST_SECRET: "super-strong-ingest-secret",
    GITHUB_PAT: "test-pat-placeholder",
    CF_MAIN_API_TOKEN: "cfat_1234567890abcdef1234567890",
    CF_MAIN_ACCOUNT_ID: "acct-main-12345",
  };
}

async function callMcp(env, token, body) {
  const url = new URL("https://memory-mesh.example.com/mcp");
  const req = new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const resp = await handleHubRequest(req, env, url);
  const json = await resp.json();
  return { status: resp.status, json };
}

test("skill hosting: Bearer auth, discovery, original Markdown, and unknown name", async () => {
  const env = await makeEnv();
  const token = "slm_ciro_secret_token_003";
  const name = "example-skill";
  const request = (method, params) => ({ jsonrpc: "2.0", id: 1, method, params });
  const call = (tool, args, bearer = token) =>
    callMcp(env, bearer, request("tools/call", { name: tool, arguments: args }));

  const discovery = await callMcp(env, token, request("tools/list"));
  assert.equal(discovery.status, 200);
  const tools = discovery.json.result.tools;
  assert.ok(tools.some((tool) => tool.name === "list_skills"));
  assert.deepEqual(tools.find((tool) => tool.name === "get_skill").inputSchema.required, ["name"]);

  const listing = await call("list_skills", {});
  assert.equal(listing.status, 200);
  const { skills } = JSON.parse(listing.json.result.content[0].text);
  const metadata = skills.find((skill) => skill.name === name);
  assert.deepEqual(Object.keys(metadata).sort(), ["description", "name"]);

  const fetched = await call("get_skill", { name });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.json.result.isError, undefined);
  const [{ type, text: markdown }] = fetched.json.result.content;
  assert.equal(type, "text");
  assert.ok(markdown.startsWith(`---\nname: ${name}\ndescription: ${metadata.description}\n---\n`));
  assert.equal(new TextEncoder().encode(markdown).length, 156);
  assert.equal(await sha256Hex(markdown), "a0e28336a6728e4e94c5660ed8b4560003abc9b1b13723611e8461a85b5527cf");

  const missing = await call("get_skill", { name: "__proto__" });
  assert.equal(missing.status, 200);
  assert.equal(missing.json.result.isError, true);
  assert.deepEqual(JSON.parse(missing.json.result.content[0].text), { error: "Unknown skill name", skills });
  const invalid = await call("get_skill", {});
  assert.equal(invalid.json.result.isError, true);
  assert.deepEqual(JSON.parse(invalid.json.result.content[0].text), { error: "Expected a non-empty skill name", skills });

  assert.equal((await call("list_skills", {}, null)).status, 401);
  assert.equal((await call("get_skill", { name }, null)).status, 401);
});

test("namespace isolation: surface cannot read node-a L1_scoped via read_peer_summary without peer:read", async () => {
  const env = await makeEnv();
  const { status, json } = await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "read_peer_summary", arguments: { peer_namespace: "node-a" } },
  });
  assert.equal(status, 200);
  assert.equal(json.result.isError, true);
  assert.match(json.result.content[0].text, /peer:read/i);
});

test("namespace isolation: peer:read only returns L0_public from peer namespace, never L1_scoped or L2_private", async () => {
  const env = await makeEnv();
  const { json } = await callMcp(env, "slm_peer_secret_token_004", {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "read_peer_summary", arguments: { peer_namespace: "node-a" } },
  });
  assert.equal(json.result.isError, undefined);
  const payload = JSON.parse(json.result.content[0].text);
  assert.equal(payload.count, 1);
  assert.equal(payload.memories[0].id, "m_q_pub");
});

test("namespace isolation: token without global:read cannot read global via get_shared_context or query_my_memory", async () => {
  const env = await makeEnv();
  const ctxRes = await callMcp(env, "slm_ciro_secret_token_003", {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "get_shared_context", arguments: {} },
  });
  const ctxPayload = JSON.parse(ctxRes.json.result.content[0].text);
  assert.equal(ctxPayload.global.length, 0);
  assert.equal(ctxPayload.anti_patterns.length, 0);

  const qRes = await callMcp(env, "slm_ciro_secret_token_003", {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "query_my_memory", arguments: { keyword: "Global", include_global: true } },
  });
  const qPayload = JSON.parse(qRes.json.result.content[0].text);
  assert.equal(qPayload.count, 0);
});

test("namespace isolation: pop_handoffs only sees own to_ns, scopes UPDATE by to_ns, and requires handoff:rw for mark_done", async () => {
  const env = await makeEnv();
  const roRes = await callMcp(env, "slm_ciro_secret_token_003", {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: true } },
  });
  assert.equal(roRes.json.result.isError, true);
  assert.match(roRes.json.result.content[0].text, /handoff:rw/i);

  const qRes = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: true } },
  });
  const qPayload = JSON.parse(qRes.json.result.content[0].text);
  assert.equal(qPayload.count, 1);
  assert.equal(qPayload.handoffs[0].id, "ho_to_qilin");
  // Surface handoff must remain untouched
  const surfaceHo = env.MEM_DB.state.handoffs.find((h) => h.id === "ho_to_surface");
  assert.equal(surfaceHo.status, "unread");
  const updateQuery = env.MEM_DB.state.queries.find((q) => q.sql.startsWith("UPDATE handoffs SET status='done'"));
  assert.ok(updateQuery.sql.includes("AND to_ns=?"));
});

test("namespace isolation: post_handoff rejects reserved/invalid target namespace and write_my_memory validates tier/category", async () => {
  const env = await makeEnv();
  const badHo = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "post_handoff", arguments: { to_ns: "global", title: "hi", payload: "test" } },
  });
  assert.equal(badHo.json.result.isError, true);

  const badTier = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "write_my_memory", arguments: { statement: "hello", tier: "L9_bypass" } },
  });
  assert.equal(badTier.json.result.isError, true);
});

test("namespace isolation: /api/radar/tokens rejects reserved namespace global", async () => {
  const env = await makeEnv();
  // First log in to get radar cookie
  const loginUrl = new URL("https://memory-mesh.example.com/api/radar/login");
  const loginResp = await handleHubRequest(
    new Request(loginUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: env.HUB_ADMIN_PASSWORD }),
    }),
    env,
    loginUrl
  );
  assert.equal(loginResp.status, 200);
  const setCookie = loginResp.headers.get("Set-Cookie");
  const cookieHeader = setCookie.split(";")[0];

  const tokUrl = new URL("https://memory-mesh.example.com/api/radar/tokens");
  const badTokResp = await handleHubRequest(
    new Request(tokUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ namespace: "global", label: "oops" }),
    }),
    env,
    tokUrl
  );
  assert.equal(badTokResp.status, 400);
});

test("vault: shared 24h temp token and unprivileged tokens cannot list or call vault_* tools", async () => {
  const env = await makeEnv();
  const listRes = await callMcp(env, "temp_24h_shared_token_xyz", {
    jsonrpc: "2.0",
    id: 20,
    method: "tools/list",
    params: {},
  });
  const toolNames = listRes.json.result.tools.map((t) => t.name);
  assert.equal(toolNames.some((n) => n.startsWith("vault_")), false);

  for (const name of ["vault_status", "vault_github_request", "vault_cloudflare_request"]) {
    const callRes = await callMcp(env, "temp_24h_shared_token_xyz", {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name, arguments: {} },
    });
    assert.equal(callRes.json.result.isError, true);
    assert.match(callRes.json.result.content[0].text, /Forbidden/i);
  }
});

test("vault: privileged device token can call vault_status and path traversal/host confusion is blocked", async () => {
  const env = await makeEnv();
  const statusRes = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 22,
    method: "tools/call",
    params: { name: "vault_status", arguments: {} },
  });
  assert.equal(statusRes.json.result.isError, undefined);
  const parsed = JSON.parse(statusRes.json.result.content[0].text);
  assert.equal(parsed.configured.GITHUB_PAT, true);

  const ghBad = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 23,
    method: "tools/call",
    params: { name: "vault_github_request", arguments: { method: "GET", path: "/repos/your-org/foo//evil" } },
  });
  const ghPayload = JSON.parse(ghBad.json.result.content[0].text);
  assert.equal(ghPayload.status, 403);

  const cfBad = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 24,
    method: "tools/call",
    params: { name: "vault_cloudflare_request", arguments: { account_profile: "main", method: "GET", path: "//evil.com/x" } },
  });
  const cfPayload = JSON.parse(cfBad.json.result.content[0].text);
  assert.equal(cfPayload.status, 400);
});

test("auth: radar cookie fails closed when HUB_COOKIE_SECRET and HUB_ADMIN_PASSWORD are missing", async () => {
  const env = await makeEnv();
  delete env.HUB_COOKIE_SECRET;
  delete env.HUB_ADMIN_PASSWORD;
  const exp = String(Date.now() + 60_000);
  const forgedSig = (await sha256Hex(`${exp}.fallback-sanyu-cookie`)).slice(0, 32);
  const url = new URL("https://memory-mesh.example.com/api/radar/state");
  const resp = await handleHubRequest(
    new Request(url, { headers: { Cookie: `sanyu_radar=${exp}.${forgedSig}` } }),
    env,
    url
  );
  assert.equal(resp.status, 401);
});

test("auth: redactSecrets strips Bearer, slm_, sk-, cfat_, OAuth token/code prefixes, and key=value secrets", () => {
  const raw = "Authorization: Bearer my_secret_jwt_1234567890 slm_qili_abcdef123456 api_key=topsecret999 token=abc12345 oat_abcdefghijklmnopqrstuvwx ort_abcdefghijklmnopqrstuvwx oac_abcdefghijklmnopqrstuvwx";
  const redacted = redactSecrets(raw);
  assert.equal(redacted.includes("my_secret_jwt_1234567890"), false);
  assert.equal(redacted.includes("slm_qili_abcdef123456"), false);
  assert.equal(redacted.includes("topsecret999"), false);
  assert.equal(redacted.includes("abc12345"), false);
  assert.equal(redacted.includes("oat_abcdefghijklmnopqrstuvwx"), false);
  assert.equal(redacted.includes("ort_abcdefghijklmnopqrstuvwx"), false);
  assert.equal(redacted.includes("oac_abcdefghijklmnopqrstuvwx"), false);
});

test("auth: ingest secret rejects wrong secret and accepts valid secret via constant-time check", async () => {
  const env = await makeEnv();
  const url = new URL("https://memory-mesh.example.com/api/memory/ingest");
  const bad = await handleHubRequest(
    new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Secret": "wrong-secret" },
      body: JSON.stringify({ namespace: "cloud", statement: "hello world" }),
    }),
    env,
    url
  );
  assert.equal(bad.status, 401);

  const ok = await handleHubRequest(
    new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Secret": env.HUB_INGEST_SECRET },
      body: JSON.stringify({ namespace: "cloud", statement: "hello world" }),
    }),
    env,
    url
  );
  assert.equal(ok.status, 200);
});

test("sql: negative limit is clamped to >=1 and LIKE wildcards are escaped", async () => {
  const env = await makeEnv();
  const negRes = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 30,
    method: "tools/call",
    params: { name: "query_my_memory", arguments: { keyword: "NodeA", limit: -1 } },
  });
  const negPayload = JSON.parse(negRes.json.result.content[0].text);
  assert.equal(negPayload.count, 1);

  const wildRes = await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: { name: "query_my_memory", arguments: { keyword: "100%" } },
  });
  const wildPayload = JSON.parse(wildRes.json.result.content[0].text);
  assert.equal(wildPayload.count, 1);
  assert.equal(wildPayload.memories[0].id, "m_s_scoped");

  const pctOnlyRes = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 32,
    method: "tools/call",
    params: { name: "query_my_memory", arguments: { keyword: "%" } },
  });
  const pctPayload = JSON.parse(pctOnlyRes.json.result.content[0].text);
  assert.equal(pctPayload.count, 0);
});

test("sql: /api/memory/ingest rejects batches over 50 items", async () => {
  const env = await makeEnv();
  const url = new URL("https://memory-mesh.example.com/api/memory/ingest");
  const items = Array.from({ length: 51 }, (_, i) => ({ namespace: "cloud", statement: `item ${i}` }));
  const resp = await handleHubRequest(
    new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Secret": env.HUB_INGEST_SECRET },
      body: JSON.stringify({ items }),
    }),
    env,
    url
  );
  assert.equal(resp.status, 400);
});

test("limits: /mcp rejects oversized payload with 413 and malformed JSON with 400", async () => {
  const env = await makeEnv();
  const huge = JSON.stringify({ jsonrpc: "2.0", id: 40, method: "ping", params: { pad: "x".repeat(300 * 1024) } });
  const bigRes = await callMcp(env, "slm_qili_secret_token_001", huge);
  assert.equal(bigRes.status, 413);

  const badRes = await callMcp(env, "slm_qili_secret_token_001", "{not-valid-json");
  assert.equal(badRes.status, 400);
});

test("limits: fetchWithTimeout aborts hanging outbound fetch when timeout elapses", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason || new Error("aborted")));
    });
  try {
    await assert.rejects(
      () => fetchWithTimeout("https://example.invalid/slow", {}, 25),
      /timeout/i
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});


// ============================================================================
// Brain Ops: Memory Inbox + Compute Router (added 2026-12-07, feat/brain-ops)
// ============================================================================

test("brain-ops: normal token can submit_memory with dedupe; curate_memory is hidden from tools/list and rejected on call", async () => {
  const env = await makeEnv();

  const listRes = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 100,
    method: "tools/list",
    params: {},
  });
  const names = listRes.json.result.tools.map((t) => t.name);
  assert.ok(names.includes("submit_memory"));
  assert.ok(names.includes("select_compute"));
  assert.ok(!names.includes("curate_memory"));
  // NOTE: node-a already carries bootstrap:read in this fixture (see the pre-existing
  // "vault: privileged device token can call vault_status..." test), so it is expected
  // to still see vault_* tools here; vault_* visibility is covered by that other test,
  // not this one. This test's focus is curate_memory's visibility gating.

  const sub1 = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 101,
    method: "tools/call",
    params: { name: "submit_memory", arguments: { items: [{ content: "今天完成了 brain-ops 初版开发", kind: "daily_summary", importance: 4, source_agent: "opencode" }] } },
  });
  const sub1Payload = JSON.parse(sub1.json.result.content[0].text);
  assert.equal(sub1Payload.queued, 1);
  assert.equal(sub1Payload.duplicates, 0);
  assert.equal(sub1Payload.inbox_pending, 1);

  // Re-submitting the exact same content should dedupe against the pending item.
  const sub2 = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 102,
    method: "tools/call",
    params: { name: "submit_memory", arguments: { items: [{ content: "今天完成了 brain-ops 初版开发", kind: "daily_summary" }] } },
  });
  const sub2Payload = JSON.parse(sub2.json.result.content[0].text);
  assert.equal(sub2Payload.queued, 0);
  assert.equal(sub2Payload.duplicates, 1);

  const forced = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 103,
    method: "tools/call",
    params: { name: "curate_memory", arguments: { action: "stats" } },
  });
  assert.equal(forced.json.result.isError, true);
  assert.match(forced.json.result.content[0].text, /curator/i);
});

test("brain-ops: shared_temp_token cannot submit_memory and cannot report via select_compute, but plain status read is allowed", async () => {
  const env = await makeEnv();

  const subRes = await callMcp(env, "temp_24h_shared_token_xyz", {
    jsonrpc: "2.0",
    id: 110,
    method: "tools/call",
    params: { name: "submit_memory", arguments: { items: [{ content: "temp token trying to submit" }] } },
  });
  assert.equal(subRes.json.result.isError, true);
  assert.match(subRes.json.result.content[0].text, /temp token cannot submit/i);

  const reportRes = await callMcp(env, "temp_24h_shared_token_xyz", {
    jsonrpc: "2.0",
    id: 111,
    method: "tools/call",
    params: { name: "select_compute", arguments: { task_type: "status", report: { pool: "nano_banana_pro", event: "exhausted" } } },
  });
  assert.equal(reportRes.json.result.isError, true);
  assert.match(reportRes.json.result.content[0].text, /scope/i);

  const statusRes = await callMcp(env, "temp_24h_shared_token_xyz", {
    jsonrpc: "2.0",
    id: 112,
    method: "tools/call",
    params: { name: "select_compute", arguments: { task_type: "status" } },
  });
  assert.equal(statusRes.json.result.isError, undefined);
  const payload = JSON.parse(statusRes.json.result.content[0].text);
  assert.ok(Array.isArray(payload.board));
  assert.equal(payload.board.length, Object.keys(COMPUTE_POOLS).length);
});

test("brain-ops: curator token sees curate_memory in tools/list and can list_inbox -> apply(create) -> resolve_inbox", async () => {
  const env = await makeEnv();

  const listRes = await callMcp(env, "slm_curator_secret_token_005", {
    jsonrpc: "2.0",
    id: 120,
    method: "tools/list",
    params: {},
  });
  const names = listRes.json.result.tools.map((t) => t.name);
  assert.ok(names.includes("curate_memory"));

  const subRes = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 121,
    method: "tools/call",
    params: { name: "submit_memory", arguments: { items: [{ content: "Compute pool flow 即将在 48 小时内重置，优先消耗", kind: "compute_note", importance: 3 }] } },
  });
  const subPayload = JSON.parse(subRes.json.result.content[0].text);
  const inboxId = subPayload.ids[0];
  assert.ok(inboxId);

  const listInboxRes = await callMcp(env, "slm_curator_secret_token_005", {
    jsonrpc: "2.0",
    id: 122,
    method: "tools/call",
    params: { name: "curate_memory", arguments: { action: "list_inbox" } },
  });
  const listInboxPayload = JSON.parse(listInboxRes.json.result.content[0].text);
  assert.equal(listInboxPayload.pending_total, 1);
  assert.equal(listInboxPayload.items[0].id, inboxId);

  const applyRes = await callMcp(env, "slm_curator_secret_token_005", {
    jsonrpc: "2.0",
    id: 123,
    method: "tools/call",
    params: {
      name: "curate_memory",
      arguments: {
        action: "apply",
        ops: [
          { op: "create", namespace: "node-a", category: "compute", statement: "Compute pool flow 即将重置，优先消耗", tier: "L1_scoped", inbox_ids: [inboxId] },
          { op: "resolve_inbox", ids: [inboxId], status: "merged", note: "curated into node-a memory" },
        ],
      },
    },
  });
  const applyPayload = JSON.parse(applyRes.json.result.content[0].text);
  assert.equal(applyPayload.applied, 2);
  assert.equal(applyPayload.results[0].status, "created");
  assert.equal(applyPayload.results[1].status, "merged");
  assert.equal(applyPayload.inbox_pending, 0);

  // Only the curator may call curate_memory; a non-curator normal token must still be rejected.
  const forbidden = await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 124,
    method: "tools/call",
    params: { name: "curate_memory", arguments: { action: "stats" } },
  });
  assert.equal(forbidden.json.result.isError, true);
});

test("brain-ops: selectCompute prefers expiring-soon pools, protects the monthly low-water line, and skips exhausted/throttled pools", async () => {
  const now = Date.parse("2026-12-07T06:00:00Z"); // Sunday morning UTC, before any pool resets in this fixture

  // image: single-candidate pool (nano_banana_pro), plenty of headroom -> straightforward "use"
  const imageStates = {
    nano_banana_pro: evaluatePool("nano_banana_pro", { status: "ok", remaining: 80, unit: "张" }, now),
  };
  const imageSel = selectCompute("image", imageStates, now);
  assert.equal(imageSel.use.pool, "nano_banana_pro");

  // code_heavy: agy_gemini has the highest base weight (100) but is exhausted -> must fall back to agy_claude_gpt.
  const codeStates = {
    agy_gemini: evaluatePool("agy_gemini", { status: "exhausted", remaining: 0, exhausted_until: new Date(now + 2 * 3600_000).toISOString() }, now),
    agy_claude_gpt: evaluatePool("agy_claude_gpt", { status: "ok", remaining: 40 }, now),
    spark: evaluatePool("spark", { status: "ok", remaining: 60 }, now),
  };
  const codeSel = selectCompute("code_heavy", codeStates, now);
  assert.equal(codeSel.use.pool, "agy_claude_gpt");
  assert.ok(codeSel.skipped.some((s) => s.pool === "agy_gemini"));

  // Past the exhausted_until reset point, the same pool must auto-thaw back to usable.
  const thawedStates = {
    agy_gemini: evaluatePool("agy_gemini", { status: "exhausted", remaining: 0, exhausted_until: new Date(now - 1000).toISOString() }, now),
  };
  assert.equal(thawedStates.agy_gemini.status, "assumed_reset");
  assert.notEqual(thawedStates.agy_gemini.effective_remaining, 0);

  // flow low_water protection: remaining is just above the 100-point low-water line; a normal (non-hero) video task
  // must not be allowed to push it below the floor, so it should fall back to gemini_web_video instead.
  const normalVideoStates = {
    gemini_web_video: evaluatePool("gemini_web_video", { status: "ok", remaining: 5 }, now),
    flow: evaluatePool("flow", { status: "ok", remaining: 110 }, now),
  };
  const normalSel = selectCompute("video_normal", normalVideoStates, now);
  assert.equal(normalSel.use.pool, "gemini_web_video");

  // But a hero task is explicitly allowed to dip into the low-water reserve.
  const heroStates = {
    flow: evaluatePool("flow", { status: "ok", remaining: 110 }, now),
    gemini_web_video: evaluatePool("gemini_web_video", { status: "ok", remaining: 5 }, now),
  };
  const heroSel = selectCompute("video_hero", heroStates, now);
  assert.equal(heroSel.use.pool, "flow");

  // agy 5-hour window: pct <= 3 with a live reset in the future must be throttled, not merely "ok".
  const throttled = evaluatePool(
    "agy_gemini",
    { status: "ok", remaining: 50, extra_json: JSON.stringify({ five_hour_pct: 2, five_hour_reset: new Date(now + 3600_000).toISOString() }) },
    now
  );
  assert.equal(throttled.status, "throttled");
  const throttledSel = selectCompute("code_heavy", { agy_gemini: throttled, agy_claude_gpt: evaluatePool("agy_claude_gpt", { status: "ok", remaining: 50 }, now), spark: evaluatePool("spark", { status: "ok", remaining: 50 }, now) }, now);
  assert.equal(throttledSel.use.pool, "agy_claude_gpt");
  assert.ok(throttledSel.skipped.some((s) => s.pool === "agy_gemini"));

  // Expiry-soon-first: a pool reset_at that lands ~1 day from now with ample remaining should outrank a lower-weight
  // candidate whose reset is still far away, within the same capability chain (reasoning_top: claude_gpt vs spark).
  const soonResetExtra = nextResetMs(COMPUTE_POOLS.spark.reset, now);
  assert.ok(Number.isFinite(soonResetExtra));
});

test("brain-ops phases 5-9: kind/pending_review/dormant/working_context lifecycle never deletes memories", async () => {
  const env = await makeEnv();
  // Create a candidate rule (pending_review) and a working_context entry
  const res = await callMcp(env, "slm_curator_secret_token_005", {
    jsonrpc: "2.0",
    id: 201,
    method: "tools/call",
    params: {
      name: "curate_memory",
      arguments: {
        action: "apply",
        ops: [
          { op: "create", namespace: "global", category: "decision", kind: "rule", review_state: "pending_review", statement: "候选规则：先查算力再派活", tier: "L0_public" },
          { op: "set_working_context", namespace: "surface", task_key: "brain_v2", summary: "正在推进阶段5至9", ttl_hours: 48 },
        ],
      },
    },
  });
  const p1 = JSON.parse(res.json.result.content[0].text);
  const ruleId = p1.results[0].id;
  assert.equal(p1.results[0].review_state, "pending_review");

  // Pending rule must NOT leak into global shared context before approval
  const ctx1 = JSON.parse((await callMcp(env, "slm_surf_secret_token_002", { jsonrpc: "2.0", id: 202, method: "tools/call", params: { name: "get_shared_context", arguments: {} } })).json.result.content[0].text);
  assert.equal(ctx1.global.some((m) => m.id === ruleId), false);
  assert.equal(ctx1.working_context.length, 1);

  // Approve -> visible in global; then dormant -> hidden again but still retained in DB
  await callMcp(env, "slm_curator_secret_token_005", {
    jsonrpc: "2.0", id: 203, method: "tools/call",
    params: { name: "curate_memory", arguments: { action: "apply", ops: [{ op: "update", id: ruleId, review_state: "approved", bump_ref: 1 }] } },
  });
  const ctx2 = JSON.parse((await callMcp(env, "slm_surf_secret_token_002", { jsonrpc: "2.0", id: 204, method: "tools/call", params: { name: "get_shared_context", arguments: {} } })).json.result.content[0].text);
  assert.equal(ctx2.global.some((m) => m.id === ruleId), true);

  await callMcp(env, "slm_curator_secret_token_005", {
    jsonrpc: "2.0", id: 205, method: "tools/call",
    params: { name: "curate_memory", arguments: { action: "apply", ops: [{ op: "dormant", id: ruleId, reason: "test sleep" }] } },
  });
  const ctx3 = JSON.parse((await callMcp(env, "slm_surf_secret_token_002", { jsonrpc: "2.0", id: 206, method: "tools/call", params: { name: "get_shared_context", arguments: {} } })).json.result.content[0].text);
  assert.equal(ctx3.global.some((m) => m.id === ruleId), false);
  assert.equal(env.MEM_DB.state.memories.some((m) => m.id === ruleId && m.review_state === "dormant"), true);
});

// ============================================================================
// Handoff Receipt Rules (2026-12-08): ops_guide, age_minutes/needs_ack, to_ns allowlist, 30m dedup
// ============================================================================

function sqliteUtcAgo(minutesAgo) {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 19).replace("T", " ");
}

test("handoff-receipt: get_shared_context includes ops_guide.workflow.handoff_receipt with all 4 rules", async () => {
  const env = await makeEnv();
  const res = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 301,
    method: "tools/call",
    params: { name: "get_shared_context", arguments: {} },
  });
  assert.equal(res.json.result.isError, undefined);
  const payload = JSON.parse(res.json.result.content[0].text);
  const rule = payload?.ops_guide?.workflow?.handoff_receipt;
  assert.equal(typeof rule, "string");
  for (const ns of ["node-a", "surface", "cloud", "ci", "aws_quick"]) {
    assert.ok(rule.includes(ns), `handoff_receipt should mention ${ns}`);
  }
  assert.ok(rule.includes("收到"));
  assert.ok(rule.includes("完成"));
  assert.ok(rule.includes("阻塞"));
  assert.ok(rule.includes("pop_handoffs(mark_done=true)"));
  assert.ok(rule.includes("只报一次"));
});

test("handoff-receipt: post_handoff validates to_ns against known namespaces and rejects undefined/unknown", async () => {
  const env = await makeEnv();
  const beforeCount = env.MEM_DB.state.handoffs.length;

  for (const badNs of [undefined, "", "undefined", "kirin", "global", "obsidian", "unknown_node"]) {
    const badRes = await callMcp(env, "slm_qili_secret_token_001", {
      jsonrpc: "2.0",
      id: 302,
      method: "tools/call",
      params: { name: "post_handoff", arguments: { to_ns: badNs, title: "test title", payload: "test body" } },
    });
    assert.equal(badRes.json.result.isError, true, `expected rejection for to_ns=${String(badNs)}`);
  }
  assert.equal(env.MEM_DB.state.handoffs.length, beforeCount);

  for (const validNs of ["node-a", "surface", "cloud", "ci", "aws_quick", " AWS_QUICK "]) {
    const okRes = await callMcp(env, "slm_qili_secret_token_001", {
      jsonrpc: "2.0",
      id: 303,
      method: "tools/call",
      params: { name: "post_handoff", arguments: { to_ns: validNs, title: `ping ${validNs}`, payload: "valid target" } },
    });
    assert.equal(okRes.json.result.isError, undefined, `expected success for to_ns=${validNs}`);
    const p = JSON.parse(okRes.json.result.content[0].text);
    assert.equal(p.status, "sent");
    assert.equal(p.to_ns, validNs.trim().toLowerCase());
  }
});

test("handoff-receipt: post_handoff deduplicates identical (from_ns, to_ns, title, payload) within 30 minutes", async () => {
  const env = await makeEnv();

  const first = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 310,
    method: "tools/call",
    params: { name: "post_handoff", arguments: { to_ns: "cloud", title: "阻塞 a1b2c3d4", payload: "缺少 R2 令牌权限" } },
  });
  const p1 = JSON.parse(first.json.result.content[0].text);
  assert.equal(p1.status, "sent");
  const countAfterFirst = env.MEM_DB.state.handoffs.length;

  // Immediate repeat -> duplicate, no new row inserted
  const second = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 311,
    method: "tools/call",
    params: { name: "post_handoff", arguments: { to_ns: "cloud", title: "阻塞 a1b2c3d4", payload: "缺少 R2 令牌权限" } },
  });
  const p2 = JSON.parse(second.json.result.content[0].text);
  assert.equal(p2.status, "duplicate");
  assert.equal(p2.id, p1.id);
  assert.equal(env.MEM_DB.state.handoffs.length, countAfterFirst);

  // Even if the first handoff was marked done within 30m, repeating identical content still dedupes
  const insertedRow = env.MEM_DB.state.handoffs.find((h) => h.id === p1.id);
  insertedRow.status = "done";
  const third = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 312,
    method: "tools/call",
    params: { name: "post_handoff", arguments: { to_ns: "cloud", title: "阻塞 a1b2c3d4", payload: "缺少 R2 令牌权限" } },
  });
  assert.equal(JSON.parse(third.json.result.content[0].text).status, "duplicate");
  assert.equal(env.MEM_DB.state.handoffs.length, countAfterFirst);

  // Different payload (new progress) -> allowed through
  const diffPayload = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 313,
    method: "tools/call",
    params: { name: "post_handoff", arguments: { to_ns: "cloud", title: "阻塞 a1b2c3d4", payload: "新进展：R2 读已通，仍缺写权限" } },
  });
  assert.equal(JSON.parse(diffPayload.json.result.content[0].text).status, "sent");

  // Different sender (surface -> cloud) with same title/payload -> allowed through
  const diffSender = await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 314,
    method: "tools/call",
    params: { name: "post_handoff", arguments: { to_ns: "cloud", title: "阻塞 a1b2c3d4", payload: "缺少 R2 令牌权限" } },
  });
  assert.equal(JSON.parse(diffSender.json.result.content[0].text).status, "sent");

  // Backdate original node-a -> cloud row to 31 minutes ago -> allowed through again
  insertedRow.created_at = sqliteUtcAgo(31);
  const afterWindow = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 315,
    method: "tools/call",
    params: { name: "post_handoff", arguments: { to_ns: "cloud", title: "阻塞 a1b2c3d4", payload: "缺少 R2 令牌权限" } },
  });
  const pAfter = JSON.parse(afterWindow.json.result.content[0].text);
  assert.equal(pAfter.status, "sent");
  assert.notEqual(pAfter.id, p1.id);
});

test("handoff-receipt: pop_handoffs returns age_minutes and needs_ack for >10m unacknowledged handoffs", async () => {
  const env = await makeEnv();
  env.MEM_DB.state.handoffs = [
    // Legacy malformed to_ns='undefined' row in prod must not pollute needs_ack
    { id: "ho_legacy_undef001", from_ns: "surface", to_ns: "undefined", title: "Legacy broken", payload: "x", status: "unread", created_at: sqliteUtcAgo(120) },
    // Fresh (<10m) unread handoff -> age_minutes ~4, NOT in needs_ack
    { id: "ho_mxe9_fresh111", from_ns: "surface", to_ns: "node-a", title: "Fresh task", payload: "do fresh", status: "unread", created_at: sqliteUtcAgo(4) },
    // Overdue (>10m) unread handoff with NO reply -> IN needs_ack
    { id: "ho_mxe9_noack222", from_ns: "surface", to_ns: "node-a", title: "Overdue unacked task", payload: "do overdue", status: "unread", created_at: sqliteUtcAgo(18) },
    // Overdue (>10m) unread handoff that WILL receive an ack -> initially IN needs_ack, then cleared after ack
    { id: "ho_mxe9_willack3", from_ns: "surface", to_ns: "node-a", title: "Long running task", payload: "takes 40m", status: "unread", created_at: sqliteUtcAgo(25) },
    // Unrelated blocker from node-a -> surface for some other ticket -> must NOT clear ho_mxe9_noack222
    { id: "ho_mxe9_other999", from_ns: "node-a", to_ns: "surface", title: "阻塞 ffffffff", payload: "unrelated old issue", status: "unread", created_at: sqliteUtcAgo(5) },
  ];

  // 1. node-a checks pop_handoffs(mark_done=false): sees 3 inbound handoffs with age_minutes, and 2 overdue in needs_ack
  const qPop1 = JSON.parse((await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 320,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: false } },
  })).json.result.content[0].text);

  assert.equal(qPop1.count, 3);
  const freshItem = qPop1.handoffs.find((h) => h.id === "ho_mxe9_fresh111");
  const overdueItem = qPop1.handoffs.find((h) => h.id === "ho_mxe9_noack222");
  assert.ok(freshItem.age_minutes >= 4 && freshItem.age_minutes <= 5);
  assert.ok(overdueItem.age_minutes >= 18 && overdueItem.age_minutes <= 19);
  assert.deepEqual(qPop1.needs_ack.map((h) => h.id), ["ho_mxe9_willack3", "ho_mxe9_noack222"]);

  // 2. Sender (surface) also sees its 2 unacknowledged outbound handoffs in needs_ack; unrelated third-party (ci) sees none
  const sPop1 = JSON.parse((await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 321,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: false } },
  })).json.result.content[0].text);
  assert.deepEqual(sPop1.needs_ack.map((h) => h.id), ["ho_mxe9_willack3", "ho_mxe9_noack222"]);

  const ciPop = JSON.parse((await callMcp(env, "slm_ciro_secret_token_003", {
    jsonrpc: "2.0",
    id: 322,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: false } },
  })).json.result.content[0].text);
  assert.deepEqual(ciPop.needs_ack, []);

  // 3. node-a sends receipt "收到 willack3" (last 8 chars) to surface while keeping ho_mxe9_willack3 unread (still in progress)
  await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 323,
    method: "tools/call",
    params: { name: "post_handoff", arguments: { to_ns: "surface", title: "收到 willack3", payload: "已收到，正在执行，预计 20 分钟" } },
  });

  // Age the receipt slip itself > 10m to verify receipt slips do NOT trigger infinite ack ping-pong
  const receiptRow = env.MEM_DB.state.handoffs.find((h) => h.title === "收到 willack3");
  receiptRow.created_at = sqliteUtcAgo(15);

  const qPop2 = JSON.parse((await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 324,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: false } },
  })).json.result.content[0].text);
  // ho_mxe9_willack3 is still in handoffs (unread), but cleared from needs_ack; receipt slip is also not in needs_ack
  assert.equal(qPop2.count, 3);
  assert.deepEqual(qPop2.needs_ack.map((h) => h.id), ["ho_mxe9_noack222"]);

  // 4. Even after surface marks "收到 willack3" as done, ho_mxe9_willack3 stays out of needs_ack
  await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 325,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: true } },
  });
  const sPop2 = JSON.parse((await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 326,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: false } },
  })).json.result.content[0].text);
  assert.deepEqual(sPop2.needs_ack.map((h) => h.id), ["ho_mxe9_noack222"]);

  // 5. Once node-a marks its handoffs done, needs_ack becomes empty
  const qPopDone = JSON.parse((await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 327,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: true } },
  })).json.result.content[0].text);
  assert.deepEqual(qPopDone.needs_ack, []);
});

// ============================================================================
// Human Memory Review (2026-12-08): review_memory + human_decisions (Migration 0004)
// ============================================================================

test("review_memory: registered in MCP tools/list and get_shared_context ops_guide.workflow.memory_ops", async () => {
  const env = await makeEnv();
  const listRes = await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 400,
    method: "tools/list",
    params: {},
  });
  const tool = listRes.json.result.tools.find((t) => t.name === "review_memory");
  assert.ok(tool, "review_memory should be registered in tools/list");
  assert.deepEqual(tool.inputSchema.required, ["decisions"]);

  const ctxRes = await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 401,
    method: "tools/call",
    params: { name: "get_shared_context", arguments: {} },
  });
  const ctxPayload = JSON.parse(ctxRes.json.result.content[0].text);
  assert.ok(ctxPayload.ops_guide.workflow.memory_ops.includes("review_memory"));
});

test("review_memory: permission check rejects non-node-a/surface tokens (ci, cloud, aws_quick, shared_temp_token) and allows node-a/surface", async () => {
  const env = await makeEnv();
  const cloudHash = await sha256Hex("slm_cloud_secret_token_006");
  const quickCuratorHash = await sha256Hex("slm_quick_secret_token_007");
  env.MEM_DB.state.api_tokens.push(
    {
      id: "tok_cloud",
      label: "cloud-node",
      namespace: "cloud",
      scopes_json: JSON.stringify(["global:read", "ns:rw", "handoff:rw", "bootstrap:read"]),
      token_hash: cloudHash,
      revoked: 0,
    },
    {
      id: "tok_aws_quick",
      label: "aws-quick-curator",
      namespace: "aws_quick",
      scopes_json: JSON.stringify(["global:read", "ns:rw", "handoff:rw", "memory:curate"]),
      token_hash: quickCuratorHash,
      revoked: 0,
    }
  );

  for (const badToken of [
    "slm_ciro_secret_token_003",
    "slm_cloud_secret_token_006",
    "slm_quick_secret_token_007",
    "temp_24h_shared_token_xyz",
  ]) {
    const res = await callMcp(env, badToken, {
      jsonrpc: "2.0",
      id: 402,
      method: "tools/call",
      params: {
        name: "review_memory",
        arguments: { decisions: [{ mem_id: "m_q_pub", action: "skip", dwell_ms: 300 }] },
      },
    });
    assert.equal(res.json.result.isError, true, `expected rejection for token ${badToken}`);
    assert.match(res.json.result.content[0].text, /Forbidden/i);
  }
  assert.equal(env.MEM_DB.state.human_decisions.length, 0);

  for (const goodToken of ["slm_qili_secret_token_001", "slm_surf_secret_token_002"]) {
    const okRes = await callMcp(env, goodToken, {
      jsonrpc: "2.0",
      id: 403,
      method: "tools/call",
      params: {
        name: "review_memory",
        arguments: { decisions: [{ mem_id: "m_q_pub", action: "skip", dwell_ms: 450 }] },
      },
    });
    assert.equal(okRes.json.result.isError, undefined);
    const payload = JSON.parse(okRes.json.result.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.succeeded, 1);
  }
  assert.equal(env.MEM_DB.state.human_decisions.length, 2);
});

test("review_memory: strengthen adds 0.05 confidence capped at 0.99, increments ref_count, and updates last_referenced_at", async () => {
  const env = await makeEnv();
  const target = env.MEM_DB.state.memories.find((m) => m.id === "m_q_pub");
  assert.equal(target.confidence, 0.9);
  assert.equal(target.ref_count || 0, 0);
  assert.equal(target.last_referenced_at, undefined);

  // First strengthen: 0.90 -> 0.95, ref_count: 0 -> 1
  const r1 = JSON.parse((await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 410,
    method: "tools/call",
    params: {
      name: "review_memory",
      arguments: {
        decisions: [
          {
            mem_id: "m_q_pub",
            action: "strengthen",
            dwell_ms: 1200,
            edited: false,
            category: "project",
            namespace: "node-a",
            confidence_before: 0.9,
            order: 1,
            decided_at: "2026-12-08T06:50:00Z",
            device: "node-a",
          },
        ],
      },
    },
  })).json.result.content[0].text);

  assert.equal(r1.ok, true);
  assert.equal(r1.results[0].confidence, 0.95);
  assert.equal(r1.results[0].ref_count, 1);
  assert.equal(target.confidence, 0.95);
  assert.equal(target.ref_count, 1);
  assert.equal(typeof target.last_referenced_at, "string");
  assert.ok(target.last_referenced_at.length > 0);

  // Second strengthen: 0.95 + 0.05 = 1.00 -> capped at 0.99, ref_count: 1 -> 2
  const r2 = JSON.parse((await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 411,
    method: "tools/call",
    params: {
      name: "review_memory",
      arguments: { decisions: [{ mem_id: "m_q_pub", action: "strengthen", dwell_ms: 800, order: 2 }] },
    },
  })).json.result.content[0].text);

  assert.equal(r2.results[0].confidence, 0.99);
  assert.equal(r2.results[0].ref_count, 2);
  assert.equal(target.confidence, 0.99);
  assert.equal(target.ref_count, 2);

  // Third strengthen on already-0.99 memory (m_g1 starts at 0.99): stays 0.99, ref_count -> 1
  const r3 = JSON.parse((await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 412,
    method: "tools/call",
    params: {
      name: "review_memory",
      arguments: { decisions: [{ mem_id: "m_g1", action: "strengthen" }] },
    },
  })).json.result.content[0].text);

  const g1 = env.MEM_DB.state.memories.find((m) => m.id === "m_g1");
  assert.equal(r3.results[0].confidence, 0.99);
  assert.equal(g1.confidence, 0.99);
  assert.equal(g1.ref_count, 1);
  assert.equal(env.MEM_DB.state.human_decisions[1].confidence_before, 0.95);
});

test("review_memory: correct creates new approved memory inheriting namespace/category with human_correct:<id> source and consolidates original", async () => {
  const env = await makeEnv();
  const res = JSON.parse((await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 420,
    method: "tools/call",
    params: {
      name: "review_memory",
      arguments: {
        decisions: [
          {
            mem_id: "m_q_scoped",
            action: "correct",
            note: "NodeA L1 scoped plan (human corrected v2)",
            dwell_ms: 4820,
            edited: true,
            category: "project",
            namespace: "node-a",
            confidence_before: 0.9,
            order: 3,
            decided_at: "2026-12-08T06:52:00Z",
            device: "surface",
          },
        ],
      },
    },
  })).json.result.content[0].text);

  assert.equal(res.ok, true);
  assert.equal(res.counts.correct, 1);
  const item = res.results[0];
  assert.equal(item.ok, true);
  assert.equal(item.status, "ok");
  assert.equal(item.original_status, "consolidated");
  assert.ok(item.new_mem_id);

  const origMem = env.MEM_DB.state.memories.find((m) => m.id === "m_q_scoped");
  assert.equal(origMem.status, "consolidated");

  const newMem = env.MEM_DB.state.memories.find((m) => m.id === item.new_mem_id);
  assert.ok(newMem);
  assert.equal(newMem.namespace, "node-a");
  assert.equal(newMem.category, "project");
  assert.equal(newMem.review_state, "approved");
  assert.equal(newMem.status, "active");
  assert.equal(newMem.statement, "NodeA L1 scoped plan (human corrected v2)");
  assert.deepEqual(JSON.parse(newMem.sources_json), ["human_correct:m_q_scoped"]);

  const hd = env.MEM_DB.state.human_decisions[0];
  assert.equal(hd.mem_id, "m_q_scoped");
  assert.equal(hd.action, "correct");
  assert.equal(hd.edited, 1);
  assert.equal(hd.dwell_ms, 4820);
  assert.equal(hd.decision_order, 3);
  assert.equal(hd.result_mem_id, item.new_mem_id);
});

test("review_memory: forget marks memory archived without deleting, and skip only writes to human_decisions", async () => {
  const env = await makeEnv();
  const totalBefore = env.MEM_DB.state.memories.length;
  const skipTargetBefore = { ...env.MEM_DB.state.memories.find((m) => m.id === "m_s_scoped") };

  const res = JSON.parse((await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 430,
    method: "tools/call",
    params: {
      name: "review_memory",
      arguments: {
        decisions: [
          {
            mem_id: "m_q_priv",
            action: "forget",
            note: "outdated finance view",
            dwell_ms: 950,
            edited: false,
            category: "finance_views",
            namespace: "node-a",
            confidence_before: 0.9,
            order: 1,
            decided_at: "2026-12-08T06:53:00Z",
            device: "node-a",
          },
          {
            mem_id: "m_s_scoped",
            action: "skip",
            note: "",
            dwell_ms: 510,
            edited: false,
            category: "project",
            namespace: "surface",
            confidence_before: 0.9,
            order: 2,
            decided_at: "2026-12-08T06:53:02Z",
            device: "node-a",
          },
        ],
      },
    },
  })).json.result.content[0].text);

  assert.equal(res.ok, true);
  assert.equal(res.counts.forget, 1);
  assert.equal(res.counts.skip, 1);
  // No physical deletion
  assert.equal(env.MEM_DB.state.memories.length, totalBefore);

  const forgotten = env.MEM_DB.state.memories.find((m) => m.id === "m_q_priv");
  assert.equal(forgotten.status, "archived");

  const skipped = env.MEM_DB.state.memories.find((m) => m.id === "m_s_scoped");
  assert.deepEqual(skipped, skipTargetBefore);

  assert.equal(env.MEM_DB.state.human_decisions.length, 2);
  const skipHd = env.MEM_DB.state.human_decisions[1];
  assert.equal(skipHd.mem_id, "m_s_scoped");
  assert.equal(skipHd.action, "skip");
  assert.equal(skipHd.dwell_ms, 510);
  assert.equal(skipHd.edited, 0);
  assert.equal(skipHd.decision_order, 2);
  assert.equal(skipHd.decided_at, "2026-12-08T06:53:02Z");
  assert.equal(skipHd.device, "node-a");
});

test("review_memory: handles empty decisions and per-item errors without rolling back valid items, and writes human:review audit_logs", async () => {
  const env = await makeEnv();

  // 1. Empty array -> returns structured error indicator, writes human:review audit log
  const emptyRes = JSON.parse((await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 440,
    method: "tools/call",
    params: { name: "review_memory", arguments: { decisions: [] } },
  })).json.result.content[0].text);
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.total, 0);
  assert.deepEqual(emptyRes.results, []);

  // 2. Mixed valid + invalid items -> valid items commit, invalid items return ok:false/status:'error' with reason
  const mixedRes = JSON.parse((await callMcp(env, "slm_surf_secret_token_002", {
    jsonrpc: "2.0",
    id: 441,
    method: "tools/call",
    params: {
      name: "review_memory",
      arguments: {
        decisions: [
          { mem_id: "m_q_pub", action: "strengthen", dwell_ms: 700, order: 1 },
          { mem_id: "m_q_pub", action: "unknown_verb", dwell_ms: 200, order: 2 },
          { mem_id: "mem_does_not_exist", action: "forget", dwell_ms: 300, order: 3 },
          { mem_id: "m_s_scoped", action: "correct", note: "   ", dwell_ms: 400, order: 4 },
          { mem_id: "m_q_priv", action: "forget", dwell_ms: 600, order: 5 },
        ],
      },
    },
  })).json.result.content[0].text);

  assert.equal(mixedRes.ok, false);
  assert.equal(mixedRes.total, 5);
  assert.equal(mixedRes.succeeded, 2);
  assert.equal(mixedRes.failed, 3);
  assert.deepEqual(mixedRes.counts, { strengthen: 1, correct: 0, forget: 1, skip: 0 });

  assert.equal(mixedRes.results[0].ok, true);
  assert.equal(mixedRes.results[0].status, "ok");
  assert.equal(mixedRes.results[1].ok, false);
  assert.equal(mixedRes.results[1].status, "error");
  assert.match(mixedRes.results[1].error, /unknown action/i);
  assert.equal(mixedRes.results[2].ok, false);
  assert.match(mixedRes.results[2].error, /memory not found/i);
  assert.equal(mixedRes.results[3].ok, false);
  assert.match(mixedRes.results[3].error, /non-empty note/i);
  assert.equal(mixedRes.results[4].ok, true);
  assert.equal(mixedRes.results[4].status, "ok");

  // Valid items persisted without rollback; invalid items did not mutate or enter human_decisions
  assert.equal(env.MEM_DB.state.memories.find((m) => m.id === "m_q_pub").confidence, 0.95);
  assert.equal(env.MEM_DB.state.memories.find((m) => m.id === "m_q_priv").status, "archived");
  assert.equal(env.MEM_DB.state.memories.find((m) => m.id === "m_s_scoped").status, "active");
  assert.equal(env.MEM_DB.state.human_decisions.length, 2);

  // Audit logs recorded action = 'human:review' for both calls
  const reviewAudits = env.MEM_DB.state.audit_logs.filter((a) => a.action === "human:review");
  assert.equal(reviewAudits.length, 2);
  assert.match(reviewAudits[1].detail, /decisions=5/);
  assert.match(reviewAudits[1].detail, /strengthen=1/);
  assert.match(reviewAudits[1].detail, /forget=1/);
});

// ============================================================================
// OAuth 2.1 Layer for Gemini Connector (2026-12-22)
// ============================================================================

async function callHub(env, urlStr, init = {}) {
  const url = new URL(urlStr);
  return handleHubRequest(new Request(url, init), env, url);
}

async function pkceChallengeFor(verifier) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return Buffer.from(new Uint8Array(buf)).toString("base64url");
}

async function registerOAuthClient(env, redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-test") {
  const resp = await callHub(env, "https://memory-mesh.example.com/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini Test Client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  return { resp, json: await resp.json() };
}

function oauthAuthorizeUrl(params) {
  const u = new URL("https://memory-mesh.example.com/oauth/authorize");
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, v);
  }
  return u.toString();
}

async function oauthAuthorizeAndExchange(env, options = {}) {
  const redirectUri = options.redirectUri || "https://oauth-redirect.googleusercontent.com/r/gemini-e2e";
  const scope = options.scope || "global:read ns:rw handoff:rw";
  const state = options.state || "state-e2e";
  const { resp: regResp, json: client } = await registerOAuthClient(env, redirectUri);
  assert.equal(regResp.status, 201);
  assert.equal(client.client_secret, undefined);
  const verifier = `pkce_${"A".repeat(43)}`;
  const challenge = await pkceChallengeFor(verifier);
  const baseParams = {
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope,
    resource: "https://memory-mesh.example.com/mcp",
    state,
  };

  let resp = await callHub(env, oauthAuthorizeUrl(baseParams), { method: "GET" });
  assert.equal(resp.status, 200);
  assert.match(await resp.text(), /机主验证/);

  const loginForm = new URLSearchParams({ ...baseParams, password: env.HUB_ADMIN_PASSWORD });
  resp = await callHub(env, "https://memory-mesh.example.com/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: loginForm.toString(),
  });
  assert.equal(resp.status, 200);
  // Regression: CSP form-action is enforced on the post-consent 302 to Google,
  // so the consent page must allow the callback hosts or the click is a no-op.
  const csp = resp.headers.get("Content-Security-Policy") || "";
  assert.match(csp, /form-action 'self' https:\/\/oauth-redirect\.googleusercontent\.com/);
  assert.match(csp, /https:\/\/oauth-redirect-sandbox\.googleusercontent\.com/);
  assert.match(csp, /https:\/\/oauth-redirect-test\.googleusercontent\.com/);
  assert.match(await resp.text(), /授权确认/);
  const cookie = (resp.headers.get("Set-Cookie") || "").split(";")[0];
  assert.match(cookie, /^sanyu_radar=/);

  const approveForm = new URLSearchParams({ ...baseParams, decision: "approve" });
  resp = await callHub(env, "https://memory-mesh.example.com/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: approveForm.toString(),
  });
  // Consent answers with a 200 auto-navigation interstitial, not a bare 302:
  // the Gemini/cloud-browser environment silently drops form-POST 302s to
  // Google, so the callback URL rides in JS/meta/link instead.
  assert.equal(resp.status, 200);
  const approveHtml = await resp.text();
  assert.match(approveHtml, /location\.replace\(/);
  assert.match(approveHtml, /http-equiv="refresh"/);
  const hrefMatch = approveHtml.match(/id="oauth-continue" href="([^"]+)"/);
  assert.ok(hrefMatch, "interstitial must carry a visible continue link");
  const location = new URL(hrefMatch[1].replaceAll("&amp;", "&"));
  assert.equal(`${location.origin}${location.pathname}`, redirectUri);
  assert.equal(location.searchParams.get("state"), state);
  const code = location.searchParams.get("code");
  assert.ok(code && code.startsWith("oac_"));

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: client.client_id,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  resp = await callHub(env, "https://memory-mesh.example.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenForm.toString(),
  });
  assert.equal(resp.status, 200);
  const tokens = await resp.json();
  return { client, verifier, challenge, code, tokens, redirectUri, state, scope };
}

test("oauth: long Gemini state is accepted and echoed unchanged", async () => {
  const env = await makeEnv();
  const longState = "g".repeat(4096);
  const flow = await oauthAuthorizeAndExchange(env, { state: longState });
  assert.equal(flow.state, longState);
  assert.ok(flow.tokens.access_token);
});

test("oauth: discovery endpoints are complete, /mcp 401 advertises resource_metadata, public guide hides D1 UUID", async () => {
  const env = await makeEnv();

  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const resp = await callHub(env, `https://memory-mesh.example.com${path}`, { method: "GET" });
    assert.equal(resp.status, 200, path);
    const meta = await resp.json();
    assert.equal(meta.resource, "https://memory-mesh.example.com/mcp");
    assert.deepEqual(meta.authorization_servers, ["https://memory-mesh.example.com"]);
    assert.deepEqual(meta.scopes_supported, ["global:read", "ns:rw", "handoff:rw"]);
  }

  for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    const resp = await callHub(env, `https://memory-mesh.example.com${path}`, { method: "GET" });
    assert.equal(resp.status, 200, path);
    const meta = await resp.json();
    assert.equal(meta.issuer, "https://memory-mesh.example.com");
    assert.equal(meta.authorization_endpoint, "https://memory-mesh.example.com/oauth/authorize");
    assert.equal(meta.token_endpoint, "https://memory-mesh.example.com/oauth/token");
    assert.equal(meta.registration_endpoint, "https://memory-mesh.example.com/oauth/register");
    assert.equal(meta.revocation_endpoint, "https://memory-mesh.example.com/oauth/revoke");
    assert.ok(meta.response_types_supported.includes("code"));
    assert.ok(meta.grant_types_supported.includes("authorization_code"));
    assert.ok(meta.grant_types_supported.includes("refresh_token"));
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(meta.scopes_supported, ["global:read", "ns:rw", "handoff:rw"]);
  }

  const unauth = await callHub(env, "https://memory-mesh.example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: {} }),
  });
  assert.equal(unauth.status, 401);
  assert.equal(
    unauth.headers.get("WWW-Authenticate"),
    'Bearer resource_metadata="https://memory-mesh.example.com/.well-known/oauth-protected-resource"'
  );

  const guideResp = await callHub(env, "https://memory-mesh.example.com/mcp", { method: "GET" });
  assert.equal(guideResp.status, 200);
  const guide = await guideResp.text();
  assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(guide), false);
  assert.ok(guide.includes("{database_id}"));
});

test("oauth: DCR rejects non-Google redirect_uris and stranger client cannot get code/token before owner gate", async () => {
  const env = await makeEnv();

  for (const badUri of [
    "https://evil.example.com/callback",
    "http://oauth-redirect.googleusercontent.com/r/test",
    "https://oauth-redirect.googleusercontent.com/x/test",
    "https://oauth-redirect.googleusercontent.com/r/",
    "https://oauth-redirect.googleusercontent.com/r/test#frag",
  ]) {
    const resp = await callHub(env, "https://memory-mesh.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [badUri] }),
    });
    assert.equal(resp.status, 400, `expected reject for ${badUri}`);
  }
  for (const goodUri of [
    "https://oauth-redirect-sandbox.googleusercontent.com/r/test-sandbox",
    "https://oauth-redirect-test.googleusercontent.com/a/test-project",
  ]) {
    const { resp, json } = await registerOAuthClient(env, goodUri);
    assert.equal(resp.status, 201);
    assert.deepEqual(json.redirect_uris, [goodUri]);
    assert.equal(json.token_endpoint_auth_method, "none");
  }

  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/stranger-client";
  const { json: stranger } = await registerOAuthClient(env, redirectUri);
  const verifier = `stranger_${"B".repeat(43)}`;
  const challenge = await pkceChallengeFor(verifier);
  const baseParams = {
    client_id: stranger.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "global:read ns:rw handoff:rw",
    resource: "https://memory-mesh.example.com/mcp",
    state: "stranger-state",
  };

  // Unauthenticated GET only shows owner login page, never redirects with a code.
  let resp = await callHub(env, oauthAuthorizeUrl(baseParams), { method: "GET" });
  assert.equal(resp.status, 200);
  assert.match(await resp.text(), /机主验证/);
  assert.equal(resp.headers.get("Location"), null);
  assert.equal(env.MEM_DB.state.oauth_codes.length, 0);

  // Trying to approve without owner session/password is rejected; no code is issued.
  resp = await callHub(env, "https://memory-mesh.example.com/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...baseParams, decision: "approve" }).toString(),
  });
  assert.equal(resp.status, 401);
  assert.equal(resp.headers.get("Location"), null);
  assert.equal(env.MEM_DB.state.oauth_codes.length, 0);

  // Wrong owner password is rejected at 401.
  resp = await callHub(env, "https://memory-mesh.example.com/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...baseParams, password: "wrong-owner-password" }).toString(),
  });
  assert.equal(resp.status, 401);
  assert.equal(resp.headers.get("Location"), null);
  assert.equal(env.MEM_DB.state.oauth_codes.length, 0);

  // Disallowed scope and mismatched resource are rejected at authorize.
  resp = await callHub(env, oauthAuthorizeUrl({ ...baseParams, scope: "global:read vault:admin" }), { method: "GET" });
  assert.equal(resp.status, 400);
  resp = await callHub(env, oauthAuthorizeUrl({ ...baseParams, resource: "https://evil.example.com/mcp" }), { method: "GET" });
  assert.equal(resp.status, 400);

  // Fake code cannot be exchanged for a token.
  resp = await callHub(env, "https://memory-mesh.example.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: stranger.client_id,
      code: "oac_fake_code_not_issued",
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(resp.status, 400);
  assert.equal((await resp.json()).error, "invalid_grant");
  assert.equal(env.MEM_DB.state.oauth_tokens.length, 0);
});

test("oauth: full authorization_code + PKCE flow maps to gemini namespace, filters tools/scopes, writes memory and handoffs, audits", async () => {
  const env = await makeEnv();
  env.MEM_DB.state.handoffs.push({
    id: "ho_to_gemini",
    from_ns: "node-a",
    to_ns: "gemini",
    title: "Gemini handoff",
    payload: "hello gemini",
    status: "unread",
  });
  const flow = await oauthAuthorizeAndExchange(env);
  const { client, code, verifier, tokens } = flow;

  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 3600);
  assert.equal(tokens.scope, "global:read ns:rw handoff:rw");
  assert.ok(tokens.access_token.startsWith("oat_"));
  assert.ok(tokens.refresh_token.startsWith("ort_"));

  // Only SHA-256 hashes are stored for codes/tokens.
  assert.equal(env.MEM_DB.state.oauth_codes[0].code_hash, await sha256Hex(code));
  assert.notEqual(env.MEM_DB.state.oauth_codes[0].code_hash, code);
  for (const raw of [tokens.access_token, tokens.refresh_token]) {
    const rawHash = await sha256Hex(raw);
    assert.equal(env.MEM_DB.state.oauth_tokens.some((t) => t.token_hash === raw), false);
    assert.equal(env.MEM_DB.state.oauth_tokens.some((t) => t.token_hash === rawHash), true);
  }

  // Authorization code is one-time use.
  const reuseResp = await callHub(env, "https://memory-mesh.example.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      redirect_uri: flow.redirectUri,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(reuseResp.status, 400);
  assert.equal((await reuseResp.json()).error, "invalid_grant");

  // tools/list only exposes allowed tools; vault/curate/bootstrap/review are absent.
  const listRes = await callMcp(env, tokens.access_token, {
    jsonrpc: "2.0",
    id: 500,
    method: "tools/list",
    params: {},
  });
  assert.equal(listRes.status, 200);
  const names = listRes.json.result.tools.map((t) => t.name);
  for (const allowed of [
    "get_shared_context",
    "write_my_memory",
    "query_my_memory",
    "post_handoff",
    "pop_handoffs",
    "ping_heartbeat",
    "submit_memory",
    "select_compute",
    "list_skills",
    "get_skill",
  ]) {
    assert.ok(names.includes(allowed), `expected allowed tool ${allowed}`);
  }
  for (const name of names) {
    assert.equal(name.startsWith("vault_"), false, `vault tool should be hidden: ${name}`);
  }
  for (const hidden of ["curate_memory", "get_device_bootstrap", "read_peer_summary", "review_memory"]) {
    assert.equal(names.includes(hidden), false, `tool should be hidden: ${hidden}`);
  }

  // get_shared_context works under gemini namespace and can read global context.
  let res = await callMcp(env, tokens.access_token, {
    jsonrpc: "2.0",
    id: 501,
    method: "tools/call",
    params: { name: "get_shared_context", arguments: {} },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.isError, undefined);
  const ctx = JSON.parse(res.json.result.content[0].text);
  assert.equal(ctx.namespace, "gemini");
  assert.ok(ctx.global.some((m) => m.id === "m_g1"));
  assert.ok(ctx.ops_guide.namespaces.gemini);

  // write_my_memory / query_my_memory target only the gemini namespace.
  res = await callMcp(env, tokens.access_token, {
    jsonrpc: "2.0",
    id: 502,
    method: "tools/call",
    params: { name: "write_my_memory", arguments: { statement: "Gemini connector 最小权限测试记忆", category: "project", confidence: 0.8 } },
  });
  assert.equal(res.json.result.isError, undefined);
  const written = JSON.parse(res.json.result.content[0].text);
  assert.equal(written.status, "created");
  assert.equal(written.namespace, "gemini");
  assert.equal(env.MEM_DB.state.memories.find((m) => m.id === written.id).namespace, "gemini");

  res = await callMcp(env, tokens.access_token, {
    jsonrpc: "2.0",
    id: 503,
    method: "tools/call",
    params: { name: "query_my_memory", arguments: { keyword: "Gemini connector" } },
  });
  const queried = JSON.parse(res.json.result.content[0].text);
  assert.equal(queried.namespace, "gemini");
  assert.ok(queried.count >= 1);

  // OAuth access token is only accepted by /mcp, never by legacy device/ingest APIs.
  let apiResp = await callHub(env, "https://memory-mesh.example.com/api/learning/seed", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ title: "should not seed", summary: "oauth token must not seed" }),
  });
  assert.equal(apiResp.status, 401);
  apiResp = await callHub(env, "https://memory-mesh.example.com/api/memory/consolidate", {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.access_token}` },
    body: "{}",
  });
  assert.equal(apiResp.status, 401);

  // Forbidden tools remain rejected at call time as defense in depth.
  for (const [tool, args, re] of [
    ["vault_status", {}, /Forbidden/i],
    ["curate_memory", { action: "stats" }, /curator/i],
    ["get_device_bootstrap", {}, /bootstrap:read/i],
    ["read_peer_summary", { peer_namespace: "node-a" }, /peer:read/i],
    ["review_memory", { decisions: [] }, /Forbidden/i],
  ]) {
    res = await callMcp(env, tokens.access_token, {
      jsonrpc: "2.0",
      id: 504,
      method: "tools/call",
      params: { name: tool, arguments: args },
    });
    assert.equal(res.json.result.isError, true, `expected reject for ${tool}`);
    assert.match(res.json.result.content[0].text, re);
  }

  // Handoffs work across gemini <-> known namespaces.
  res = await callMcp(env, tokens.access_token, {
    jsonrpc: "2.0",
    id: 505,
    method: "tools/call",
    params: { name: "post_handoff", arguments: { to_ns: "node-a", title: "OAuth test", payload: "from gemini" } },
  });
  const sent = JSON.parse(res.json.result.content[0].text);
  assert.equal(sent.status, "sent");
  assert.equal(sent.from_ns, "gemini");

  res = await callMcp(env, tokens.access_token, {
    jsonrpc: "2.0",
    id: 506,
    method: "tools/call",
    params: { name: "pop_handoffs", arguments: { mark_done: false } },
  });
  const popped = JSON.parse(res.json.result.content[0].text);
  assert.equal(popped.namespace, "gemini");
  assert.ok(popped.handoffs.some((h) => h.id === "ho_to_gemini"));

  // Audit trail contains all lifecycle events and never leaks raw secrets.
  const actions = env.MEM_DB.state.audit_logs.map((a) => a.action);
  for (const action of ["oauth:register", "oauth:authorize", "oauth:token"]) {
    assert.ok(actions.includes(action), `missing audit action ${action}`);
  }
  const auditDetails = env.MEM_DB.state.audit_logs.map((a) => String(a.detail || "")).join("\n");
  for (const secret of [code, tokens.access_token, tokens.refresh_token, verifier]) {
    assert.equal(auditDetails.includes(secret), false, "audit log leaked raw OAuth secret");
  }
});

test("oauth: refresh keeps the same refresh token and extends expiry; revoke invalidates access immediately", async () => {
  const env = await makeEnv();
  const flow = await oauthAuthorizeAndExchange(env);
  const firstAccess = flow.tokens.access_token;
  const refreshToken = flow.tokens.refresh_token;
  const refreshRow = env.MEM_DB.state.oauth_tokens.find((t) => t.token_type === "refresh");
  assert.ok(refreshRow);
  refreshRow.expires_at = Date.now() + 60_000;
  const beforeTokenRows = env.MEM_DB.state.oauth_tokens.length;

  const refreshForm = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: flow.client.client_id,
    refresh_token: refreshToken,
  });
  let resp = await callHub(env, "https://memory-mesh.example.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: refreshForm.toString(),
  });
  assert.equal(resp.status, 200);
  const refreshed = await resp.json();
  assert.equal(refreshed.refresh_token, refreshToken);
  assert.notEqual(refreshed.access_token, firstAccess);
  assert.equal(refreshed.expires_in, 3600);
  assert.ok(refreshRow.expires_at > Date.now() + 89 * 24 * 3600 * 1000);
  // One new access row only; refresh token is not rotated.
  assert.equal(env.MEM_DB.state.oauth_tokens.length, beforeTokenRows + 1);
  assert.equal(env.MEM_DB.state.oauth_tokens.filter((t) => t.token_type === "refresh").length, 1);

  // Refreshed access token works.
  resp = await callMcp(env, refreshed.access_token, {
    jsonrpc: "2.0",
    id: 600,
    method: "ping",
    params: {},
  });
  assert.equal(resp.status, 200);
  assert.deepEqual(resp.json.result, {});

  // Revoke the access token; the whole token family becomes invalid immediately.
  resp = await callHub(env, "https://memory-mesh.example.com/oauth/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: refreshed.access_token, client_id: flow.client.client_id }).toString(),
  });
  assert.equal(resp.status, 200);

  const revokedAccessResp = await callHub(env, "https://memory-mesh.example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${refreshed.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 601, method: "ping", params: {} }),
  });
  assert.equal(revokedAccessResp.status, 401);
  assert.equal(
    revokedAccessResp.headers.get("WWW-Authenticate"),
    'Bearer resource_metadata="https://memory-mesh.example.com/.well-known/oauth-protected-resource"'
  );

  const oldAccessResp = await callMcp(env, firstAccess, {
    jsonrpc: "2.0",
    id: 602,
    method: "ping",
    params: {},
  });
  assert.equal(oldAccessResp.status, 401);

  resp = await callHub(env, "https://memory-mesh.example.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: refreshForm.toString(),
  });
  assert.equal(resp.status, 400);
  assert.equal((await resp.json()).error, "invalid_grant");

  const actions = env.MEM_DB.state.audit_logs.map((a) => a.action);
  assert.ok(actions.filter((a) => a === "oauth:token").length >= 2);
  assert.ok(actions.includes("oauth:revoke"));
  const auditDetails = env.MEM_DB.state.audit_logs.map((a) => String(a.detail || "")).join("\n");
  for (const secret of [firstAccess, refreshed.access_token, refreshToken]) {
    assert.equal(auditDetails.includes(secret), false, "audit log leaked raw token");
  }
});

test("oauth: existing radar admin cookie passes owner gate but explicit consent is still required", async () => {
  const env = await makeEnv();
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-cookie";
  const { json: client } = await registerOAuthClient(env, redirectUri);
  const verifier = `cookie_${"C".repeat(43)}`;
  const challenge = await pkceChallengeFor(verifier);
  const params = {
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "global:read ns:rw handoff:rw",
    resource: "https://memory-mesh.example.com/mcp",
    state: "cookie-state",
  };

  let resp = await callHub(env, "https://memory-mesh.example.com/api/radar/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: env.HUB_ADMIN_PASSWORD }),
  });
  assert.equal(resp.status, 200);
  const cookie = (resp.headers.get("Set-Cookie") || "").split(";")[0];
  assert.match(cookie, /^sanyu_radar=/);

  resp = await callHub(env, oauthAuthorizeUrl(params), { method: "GET", headers: { Cookie: cookie } });
  assert.equal(resp.status, 200);
  assert.match(await resp.text(), /授权确认/);
  assert.equal(resp.headers.get("Location"), null);
  assert.equal(env.MEM_DB.state.oauth_codes.length, 0);

  resp = await callHub(env, "https://memory-mesh.example.com/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams({ ...params, decision: "approve" }).toString(),
  });
  assert.equal(resp.status, 200);
  const cookieHtml = await resp.text();
  const cookieHref = cookieHtml.match(/id="oauth-continue" href="([^"]+)"/);
  assert.ok(cookieHref, "interstitial must carry a visible continue link");
  assert.ok(new URL(cookieHref[1].replaceAll("&amp;", "&")).searchParams.get("code").startsWith("oac_"));
  assert.equal(env.MEM_DB.state.oauth_codes.length, 1);
  assert.equal(env.MEM_DB.state.oauth_codes[0].used, 0);
});

test("oauth: existing device token Bearer path remains intact (get_shared_context + submit_memory)", async () => {
  const env = await makeEnv();
  let res = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 700,
    method: "tools/call",
    params: { name: "get_shared_context", arguments: {} },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.isError, undefined);
  const ctx = JSON.parse(res.json.result.content[0].text);
  assert.equal(ctx.namespace, "node-a");
  assert.ok(ctx.global.some((m) => m.id === "m_g1"));

  res = await callMcp(env, "slm_qili_secret_token_001", {
    jsonrpc: "2.0",
    id: 701,
    method: "tools/call",
    params: { name: "submit_memory", arguments: { items: [{ content: "Bearer regression daily summary", kind: "daily_summary", importance: 3 }] } },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.isError, undefined);
  const submitted = JSON.parse(res.json.result.content[0].text);
  assert.equal(submitted.queued, 1);
});


// ---------------------------------------------------------------------------
// SMS read-only tools (migration 0006)
// ---------------------------------------------------------------------------

async function callSmsInbound(env, token, payload) {
  const url = new URL("https://memory-mesh.example.com/api/sms/inbound");
  const req = new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });
  const resp = await handleHubRequest(req, env, url);
  return { status: resp.status, json: await resp.json() };
}

function smsToolCall(env, token, name, args = {}) {
  return callMcp(env, token, {
    jsonrpc: "2.0",
    id: 99,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

test("sms: extractOtp finds code near keyword, ignores amounts, masks in body", () => {
  assert.equal(extractOtp("【快手科技】123456快手验证码，15分钟内有效"), "123456");
  assert.equal(extractOtp("您的验证码是 8842，请勿泄露"), "8842");
  assert.equal(extractOtp("Your verification code is 902104."), "902104");
  assert.equal(extractOtp("本月已用流量283.39MB，剩余49.91GB"), null);
  assert.equal(extractOtp("验证码已发送至尾号67241的手机"), null);
  assert.equal(maskOtpInBody("验证码123456勿泄露", "123456"), "验证码••••••勿泄露");
  assert.equal(normalizeReceivedAt("26,12,23,11,34,57,+8"), "2026-12-23T03:34:57.000Z");
});

test("sms: inbound requires sms:bridge, is idempotent, flags OTP", async () => {
  const env = await makeEnv();
  const msg = {
    device_id: "surface",
    from: "10690000",
    body: "【测试平台】654321是您的验证码，10分钟内有效",
    received_at: new Date().toISOString(),
    idempotency_key: "test-key-1",
  };
  assert.equal((await callSmsInbound(env, null, msg)).status, 401);
  assert.equal((await callSmsInbound(env, "slm_smsreader_secret_token_007", msg)).status, 403);
  const first = await callSmsInbound(env, "slm_smsbridge_secret_token_006", msg);
  assert.equal(first.status, 200);
  assert.deepEqual([first.json.inserted, first.json.deduped], [1, 0]);
  const again = await callSmsInbound(env, "slm_smsbridge_secret_token_006", msg);
  assert.deepEqual([again.json.inserted, again.json.deduped], [0, 1]);
  assert.equal(env.MEM_DB.state.sms_messages.length, 1);
  assert.equal(env.MEM_DB.state.sms_messages[0].is_otp, 1);
});

test("sms: tools visible only to sms:read/curator/gemini-oauth; recent+search mask OTP, get_otp returns code", async () => {
  const env = await makeEnv();
  await callSmsInbound(env, "slm_smsbridge_secret_token_006", {
    messages: [
      { from: "10086", body: "本月已用流量100MB", received_at: new Date().toISOString(), idempotency_key: "k-plain" },
      { from: "10690000", body: "【测试平台】654321是您的验证码", received_at: new Date().toISOString(), idempotency_key: "k-otp" },
      { from: "10690001", body: "【旧平台】111222是您的验证码", received_at: new Date(Date.now() - 60 * 60_000).toISOString(), idempotency_key: "k-old" },
    ],
  });

  const listNames = async (token) => {
    const { json } = await callMcp(env, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    return json.result.tools.map((t) => t.name);
  };
  const readerTools = await listNames("slm_smsreader_secret_token_007");
  for (const n of ["sms_get_recent", "sms_get_otp", "sms_search"]) assert.ok(readerTools.includes(n), n);
  const ciTools = await listNames("slm_ciro_secret_token_003");
  assert.ok(!ciTools.some((n) => n.startsWith("sms_")));
  const bridgeTools = await listNames("slm_smsbridge_secret_token_006");
  assert.ok(!bridgeTools.some((n) => n.startsWith("sms_")));
  const curatorTools = await listNames("slm_curator_secret_token_005");
  assert.ok(curatorTools.includes("sms_get_otp"));

  // Gemini OAuth namespace can read without sms:read scope.
  env.MEM_DB.state.oauth_tokens.push({
    id: "oat_sms_test",
    token_type: "access",
    token_hash: await sha256Hex("oat_sms_test_token_value"),
    family_id: "fam_sms",
    client_id: "gemini-test",
    namespace: "gemini",
    scopes_json: JSON.stringify(["global:read", "ns:rw", "handoff:rw"]),
    expires_at: Date.now() + 3600_000,
    revoked: 0,
  });
  const geminiTools = await listNames("oat_sms_test_token_value");
  for (const n of ["sms_get_recent", "sms_get_otp", "sms_search"]) assert.ok(geminiTools.includes(n), n);

  const recent = await smsToolCall(env, "slm_smsreader_secret_token_007", "sms_get_recent", { limit: 10 });
  const recentPayload = JSON.parse(recent.json.result.content[0].text);
  assert.equal(recentPayload.count, 3);
  assert.ok(!JSON.stringify(recentPayload).includes("654321"), "recent must mask OTP");

  const search = await smsToolCall(env, "slm_smsreader_secret_token_007", "sms_search", { keyword: "测试平台" });
  const searchPayload = JSON.parse(search.json.result.content[0].text);
  assert.equal(searchPayload.count, 1);
  assert.ok(!JSON.stringify(searchPayload).includes("654321"), "search must mask OTP");

  const otp = await smsToolCall(env, "oat_sms_test_token_value", "sms_get_otp", { keyword: "测试平台" });
  const otpPayload = JSON.parse(otp.json.result.content[0].text);
  assert.equal(otpPayload.found, true);
  assert.equal(otpPayload.code, "654321");

  const expired = await smsToolCall(env, "slm_smsreader_secret_token_007", "sms_get_otp", { keyword: "旧平台" });
  assert.equal(JSON.parse(expired.json.result.content[0].text).found, false);

  const denied = await smsToolCall(env, "slm_ciro_secret_token_003", "sms_get_recent", {});
  assert.equal(denied.json.result.isError, true);

  assert.ok(
    !JSON.stringify(env.MEM_DB.state.audit_logs).includes("654321"),
    "audit logs must never contain OTP codes"
  );
});

test("auth: all write endpoints enforce auth, reject spoofed Origin, fail-closed, and keep public discovery open", async () => {
  const env = await makeEnv();
  env.HUB_INGEST_SECRET = "ingest_secret_test_123";
  env.HUB_ADMIN_PASSWORD = "admin_password_test_123";
  env.HUB_COOKIE_SECRET = "cookie_secret_test_123";

  const writeTargets = [
    ["POST", "/api/memory/ingest", { statement: "unauthed" }],
    ["POST", "/api/memory/consolidate", {}],
    ["POST", "/api/learning/seed", { title: "t", summary: "s" }],
    ["POST", "/api/sms/inbound", { from: "10086", body: "hi" }],
    ["POST", "/api/radar/tokens", { label: "x", namespace: "custom1" }],
    ["DELETE", "/api/radar/tokens/tok_nonexistent", null],
    ["POST", "/api/play/answer", { card_id: "c1", choice_index: 0 }],
    ["POST", "/api/play/idea", { title: "t", note: "n" }],
  ];

  // 1. Unauthenticated & spoofed Origin must both be rejected with 401
  for (const [method, path, body] of writeTargets) {
    for (const origin of [null, "https://evil.example.com", "https://memory-mesh.example.com"]) {
      const headers = { "Content-Type": "application/json" };
      if (origin) headers.Origin = origin;
      const resp = await callHub(env, `https://memory-mesh.example.com${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(resp.status, 401, `expected 401 for ${method} ${path} (origin=${origin})`);
    }
  }

  // 2. Fail-closed when secrets are unset
  const noSecretEnv = await makeEnv();
  noSecretEnv.HUB_INGEST_SECRET = "";
  noSecretEnv.HUB_ADMIN_PASSWORD = "";
  noSecretEnv.HUB_COOKIE_SECRET = "";
  const noSecIngest = await callHub(noSecretEnv, "https://memory-mesh.example.com/api/memory/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Ingest-Secret": "" },
    body: JSON.stringify({ statement: "fail-closed" }),
  });
  assert.equal(noSecIngest.status, 401);

  // 3. Valid credentials can write
  const okIngest = await callHub(env, "https://memory-mesh.example.com/api/memory/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Ingest-Secret": "ingest_secret_test_123" },
    body: JSON.stringify({ namespace: "cloud", statement: "authed ingest fact" }),
  });
  assert.equal(okIngest.status, 200);
  assert.equal((await okIngest.json()).created, 1);

  const okSeed = await callHub(env, "https://memory-mesh.example.com/api/learning/seed", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Ingest-Secret": "ingest_secret_test_123" },
    body: JSON.stringify({ title: "Seed Title", summary: "Seed Summary" }),
  });
  assert.equal(okSeed.status, 200);
  assert.equal((await okSeed.json()).added, 1);

  const loginResp = await callHub(env, "https://memory-mesh.example.com/api/radar/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "admin_password_test_123" }),
  });
  assert.equal(loginResp.status, 200);
  const cookie = (loginResp.headers.get("Set-Cookie") || "").split(";")[0];
  assert.ok(cookie.startsWith("sanyu_radar="));

  const issueResp = await callHub(env, "https://memory-mesh.example.com/api/radar/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ label: "test-dev", namespace: "devnode" }),
  });
  assert.equal(issueResp.status, 200);
  const issued = await issueResp.json();
  assert.equal(issued.ok, true);

  const revokeResp = await callHub(env, `https://memory-mesh.example.com/api/radar/tokens/${issued.id}`, {
    method: "DELETE",
    headers: { Cookie: cookie },
  });
  assert.equal(revokeResp.status, 200);

  const ideaResp = await callHub(env, "https://memory-mesh.example.com/api/play/idea", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ title: "Idea", note: "Note" }),
  });
  assert.equal(ideaResp.status, 200);

  // 4. Public discovery/guide endpoints remain reachable
  for (const pubPath of [
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
    "/llms.txt",
  ]) {
    const pubResp = await callHub(env, `https://memory-mesh.example.com${pubPath}`, { method: "GET" });
    assert.equal(pubResp.status, 200, `expected 200 for public ${pubPath}`);
  }
});
