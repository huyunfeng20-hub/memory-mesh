/**
 * Cloudflare Worker 主入口 v3.0.0：联邦驾驶舱 + Web Console + Streamable HTTP MCP (/mcp) + 强一致队列与租约 REST API
 */

import { handleMcpRequest } from "./mcp.js";
import {
  getSecretsStatus,
  getWhitelistConfig,
  saveWhitelistConfig,
  listDraftJobs,
  getDraftJob,
  markJobPublished,
  claimNextDraftJob,
  reportDraftPublishResult,
  sendResendAlert,
} from "./integrations.js";
import {
  opsHeartbeat,
  opsListNodes,
  opsEnqueueTask,
  opsPollNextTask,
  opsReportTask,
  opsGetTask,
  opsListTasks,
  opsEnqueueBatch,
  opsGetBatch,
  reclaimExpiredOpsLeases,
  getCockpitOverview,
  verifyTempToken,
  rotateTempToken,
  clearTempToken,
  getTempTokenStatus,
  isAuthRateLimited,
  recordAuthFailure,
  clearAuthFailures,
} from "./ops.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS_HEADERS },
  });
}

async function checkAuth(request, env, clientIp = "") {
  if (!env.MCP_ACCESS_TOKEN) return { authorized: true, mode: "open", rateLimited: false };
  const auth = request.headers.get("Authorization") || "";
  if (auth === `Bearer ${env.MCP_ACCESS_TOKEN}`) {
    return { authorized: true, mode: "master", rateLimited: false };
  }
  if (await isAuthRateLimited(env, clientIp)) {
    return { authorized: false, mode: "none", rateLimited: true };
  }
  if (auth.startsWith("Bearer ")) {
    const provided = auth.slice(7).trim();
    if (provided && (await verifyTempToken(env, provided))) {
      await clearAuthFailures(env, clientIp);
      return { authorized: true, mode: "temp", rateLimited: false };
    }
  }
  const lockedNow = await recordAuthFailure(env, clientIp);
  return { authorized: false, mode: "none", rateLimited: Boolean(lockedNow) };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";

    if (path === "/health" && request.method === "GET") {
      return jsonResp({
        ok: true,
        version: "3.0.0",
        service: "jiangwei-content-mcp-hub",
        mcp_endpoint: `${url.origin}/mcp`,
        secrets: getSecretsStatus(env),
      });
    }

    if (path === "/go" && request.method === "GET") {
      const guide = `# My Publication · 极简 Agent 开工协议（mp.memory-mesh.example.com）

你已读取「My Publication」内容中枢自学入口。只需凭用户提供的【授权码】（放入请求头 \`Authorization: Bearer <授权码>\`），按以下 3 步直接执行：

## 第 1 步：一键领任务与最新规范
向 \`POST ${url.origin}/mcp\` 发送标准 MCP JSON-RPC 2.0 请求，调用工具 \`start_mission\`：
- 参数 \`channel\`：根据用户需求填 \`"longform"\`（长文）/ \`"xiaolvshu"\`（小绿书）/ \`"xiaohongshu"\`（小红书）/ \`"all"\`（全量）
- 默认规则：仅推用户点名的渠道；除非用户明确说“全量”“同步IMA”或“发早报”，否则 \`push_ima\` 与 \`push_morning_brief\` 必须为 \`false\`。

## 第 2 步：严格按返回的 \`playbook\` 与 \`execution_steps\` 生产
- 长文：先结合搜索 MCP 碰撞近 7 天热点与 7 日社群/社会学选题池；在 2–3 个核心章节后规划 \`inline_images\` 并逐一调用 \`generate_image_ai\` 生成无人物横图；调用 \`format_wechat_html\`（传 \`inline_images\`）排版预检 + \`generate_image_ai\` 生成无人物封面图。
- 小绿书：调用 \`render_cards_svg\` 生成 5 张 1242×1660 图卡（严禁把长文拆成摘要卡）。
- 小红书：生成 5-6 张图卡与标题正文，直接保存到你自己工作区的置顶文件夹（如 \`00_小红书待发/<日期_标题>/\`）。

## 第 3 步：入队（由定时推稿队列自动推入微信草稿箱）
- 调用 \`save_draft_job\` 将完整内容包存入队列（携带 \`idempotency_key\`、\`inline_images\` 及真实模型引擎元数据）。
- 即使 \`start_mission\` 返回 \`action: PROCEED_AND_QUEUE_FOR_YUZHOU\`，也必须照常完成创作与 \`save_draft_job\` 入队，绝不停工；最后向用户汇报 \`job_id\` 与标题即可。
`;
      return new Response(guide, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", ...CORS_HEADERS } });
    }

    if (path === "/" && request.method === "GET") {
      const md = `# WeChat Content MCP Endpoint

- **Endpoint**: \`POST ${url.origin}/mcp\`
- **Protocol**: Streamable HTTP JSON-RPC 2.0
- **Auth**: \`Authorization: Bearer <YOUR_ACCESS_TOKEN>\` + \`Content-Type: application/json\`

## Quick Connect

\`\`\`json
{
  "mcpServers": {
    "wechat-content-hub": {
      "type": "http",
      "url": "${url.origin}/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_ACCESS_TOKEN>"
      }
    }
  }
}
\`\`\`

\`\`\`bash
curl -sS -X POST "${url.origin}/mcp" \\
  -H "Authorization: Bearer <YOUR_ACCESS_TOKEN>" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
\`\`\`

## Next Step After Auth
1. Call \`start_mission\` with \`channel\` (\`longform\` | \`xiaolvshu\` | \`xiaohongshu\` | \`all\`) to receive the active writing playbook and workflow.
2. Call \`tools/list\` to inspect all available writing, formatting, image generation, and draft queue tools.
`;
      return new Response(md, {
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "X-Robots-Tag": "noindex, nofollow",
          "X-Content-Type-Options": "nosniff",
          ...CORS_HEADERS,
        },
      });
    }

    // 持久图片（R2）：入队时从生图临时签名链接转存，公开只读，推稿端凭此地址下载（无过期问题）
    if (path.startsWith("/img/") && request.method === "GET") {
      let key;
      try { key = decodeURIComponent(path.slice("/img/".length)); }
      catch { return jsonResp({ ok: false, error: "bad key" }, 400); }
      if (!key.startsWith("images/") || key.includes("..") || key.includes("\\")) return jsonResp({ ok: false, error: "bad key" }, 400);
      if (!env.MEDIA_R2) return jsonResp({ ok: false, error: "MEDIA_R2 未绑定" }, 404);
      const obj = await env.MEDIA_R2.get(key);
      if (!obj) return jsonResp({ ok: false, error: "not found" }, 404);
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      headers.set("Cache-Control", "public, max-age=86400");
      headers.set("ETag", obj.httpEtag);
      return new Response(obj.body, { headers });
    }

    const authState = await checkAuth(request, env, clientIp);
    if (authState.rateLimited) {
      return jsonResp({ ok: false, error: "Too Many Requests: temporary auth locked for 10 minutes due to repeated failures" }, 429);
    }
    if (!authState.authorized) {
      return jsonResp({ ok: false, error: "Unauthorized: invalid, expired, or missing Bearer token" }, 401);
    }

    if (path === "/mcp") {
      if (request.method === "GET") {
        return jsonResp({
          ok: true,
          version: "3.0.0",
          protocol: "Model Context Protocol (Streamable HTTP / JSON-RPC 2.0)",
          usage: "Send JSON-RPC 2.0 POST requests. Start with start_mission before writing (cloud IP whitelist check is no longer required; Yuzhou local publisher handles WeChat drafts).",
        });
      }
      if (request.method === "POST") {
        const out = await handleMcpRequest(request, env);
        if (out === null) return new Response(null, { status: 202, headers: CORS_HEADERS });
        return jsonResp(out);
      }
    }

    // 联邦驾驶舱聚合接口（受鉴权保护，纯真实数据，不含任何凭据或正文全文）
    if (path === "/api/cockpit/overview" && request.method === "GET") {
      return jsonResp(await getCockpitOverview(env));
    }

    if (path === "/api/whitelist" && request.method === "GET") {
      const cfg = await getWhitelistConfig(env);
      return jsonResp({ ok: true, count: (cfg.allowed_ips || []).length, updated_at: cfg.updated_at || null });
    }
    if (path === "/api/whitelist" && request.method === "POST") {
      const body = await request.json();
      return jsonResp(await saveWhitelistConfig(env, body));
    }

    if (path === "/api/jobs" && request.method === "GET") {
      const channel = url.searchParams.get("channel") || "";
      const status = url.searchParams.get("status") || "pending";
      const limit = Number(url.searchParams.get("limit") || 20);
      return jsonResp(await listDraftJobs(env, { channel, status, limit }));
    }

    if (path === "/api/jobs/claim" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch {}
      return jsonResp(await claimNextDraftJob(env, body));
    }

    if (path === "/api/jobs/report-publish" && request.method === "POST") {
      const body = await request.json();
      return jsonResp(await reportDraftPublishResult(env, body));
    }

    if (path === "/api/jobs/mark-published" && request.method === "POST") {
      const body = await request.json();
      return jsonResp(await markJobPublished(env, body));
    }

    if (path.startsWith("/api/jobs/") && request.method === "GET") {
      const jobId = decodeURIComponent(path.slice("/api/jobs/".length));
      return jsonResp(await getDraftJob(env, jobId));
    }

    // 远程运维总线 REST 接口（基于 D1 强一致 + 可过期租约）
    if (path === "/api/ops/heartbeat" && request.method === "POST") {
      const body = await request.json();
      return jsonResp(await opsHeartbeat(env, body, clientIp));
    }
    if (path === "/api/ops/nodes" && request.method === "GET") {
      return jsonResp(await opsListNodes(env));
    }
    if (path === "/api/ops/enqueue-batch" && request.method === "POST") {
      const body = await request.json();
      return jsonResp(await opsEnqueueBatch(env, body));
    }
    if (path.startsWith("/api/ops/batches/") && request.method === "GET") {
      const batchId = decodeURIComponent(path.slice("/api/ops/batches/".length));
      return jsonResp(await opsGetBatch(env, batchId));
    }
    if (path === "/api/ops/enqueue" && request.method === "POST") {
      const body = await request.json();
      return jsonResp(await opsEnqueueTask(env, body));
    }
    if (path === "/api/ops/poll" && request.method === "GET") {
      const node = url.searchParams.get("node") || "";
      const leaseSec = Number(url.searchParams.get("lease_seconds") || 600);
      return jsonResp(await opsPollNextTask(env, node, { lease_seconds: leaseSec }));
    }
    if (path === "/api/ops/report" && request.method === "POST") {
      const body = await request.json();
      return jsonResp(await opsReportTask(env, body));
    }
    if (path === "/api/ops/tasks/recover-expired" && request.method === "POST") {
      return jsonResp({ ok: true, ...(await reclaimExpiredOpsLeases(env.OPS_DB)) });
    }
    if (path === "/api/ops/tasks" && request.method === "GET") {
      return jsonResp(await opsListTasks(env, {
        target_node: url.searchParams.get("node") || "",
        status: url.searchParams.get("status") || "",
        limit: Number(url.searchParams.get("limit") || 20),
      }));
    }
    if (path.startsWith("/api/ops/tasks/") && request.method === "GET") {
      const taskId = decodeURIComponent(path.slice("/api/ops/tasks/".length));
      return jsonResp(await opsGetTask(env, taskId));
    }

    // 24 小时自动失效拼音临时口令管理接口（轮换/作废仅限永久主口令调用）
    if (path === "/api/temp-token/status" && request.method === "GET") {
      return jsonResp(await getTempTokenStatus(env));
    }
    if (path === "/api/temp-token/rotate" && request.method === "POST") {
      if (authState.mode !== "master" && authState.mode !== "open") {
        return jsonResp({ ok: false, error: "Forbidden: only permanent master token can rotate temp token" }, 403);
      }
      let body = {};
      try { body = await request.json(); } catch {}
      const res = await rotateTempToken(env, body);
      if (res.ok && body.send_email) {
        const to = String(body.to_email || env.ALERT_EMAIL || "owner@example.com").trim();
        const bjTime = new Date(Date.parse(res.expires_at) + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 16) + " (北京时间)";
        const goPrompt = `请读取 ${url.origin}/go，授权码：${res.token}，我要写一篇关于【替换你的主题】的长文。`;
        const mail = await sendResendAlert(env, {
          subject: `[My Publication中枢] 24小时全拼临时口令：${res.token}`,
          text: `新临时口令（24小时自动失效）：${res.token}\n有效期至：${bjTime}\n\n一键复制给云端 Agent 的指令：\n${goPrompt}\n\n提示：到期后自动失效，也可在余舟工具箱或中枢控制台一键作废。`,
          html: `<div style="font-family:sans-serif;line-height:1.7;color:#243446"><h3 style="margin:0 0 12px">My Publication · 24 小时全拼临时口令</h3><p>当前临时口令：<strong style="font-size:20px;color:#E07A2F;letter-spacing:1px">${res.token}</strong></p><p>自动失效时间：<strong>${bjTime}</strong></p><p style="background:#F7F4EF;padding:12px;border-radius:8px;font-family:monospace">${goPrompt}</p><p style="color:#7A746C;font-size:12px">本口令 24 小时后自动失效，不影响余舟与麒麟的永久主口令。</p></div>`,
        });
        res.email_sent = Boolean(mail?.ok);
        res.email_to = to;
        res.email_result = mail;
      }
      return jsonResp(res);
    }
    if (path === "/api/temp-token/clear" && request.method === "POST") {
      if (authState.mode !== "master" && authState.mode !== "open") {
        return jsonResp({ ok: false, error: "Forbidden: only permanent master token can clear temp token" }, 403);
      }
      return jsonResp(await clearTempToken(env));
    }

    return jsonResp({ ok: false, error: "Not Found" }, 404);
  },
};
