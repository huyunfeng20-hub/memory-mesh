// ============================================================================
// SanyuLabs Minimalist Federated Memory Hub — UI Templates (/radar, /play, /mcp, WebMCP)
// Aesthetic: Deep Ink Green (#18352E) + Warm Paper Ivory (#F7F5F0)
// ============================================================================

export const WEBMCP_SNIPPET = `
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icon-192.png">
<meta name="theme-color" content="#18352E">
<script>
(function(){
  try {
    var mc = (navigator && navigator.modelContext) || (document && document.modelContext);
    if (mc && typeof mc.registerTool === "function") {
      mc.registerTool({
        name: "get_sanyu_public_profile",
        description: "Get Hu Yunfeng (Sanyu) verified public identity, principles, and recent writing focus.",
        inputSchema: { type: "object", properties: {} },
        execute: async function() {
          var r = await fetch("/llms.txt");
          return { content: [{ type: "text", text: await r.text() }] };
        }
      });
    }
    window.__SANYU_AI_CAP__ = {
      webmcp: !!(mc && typeof mc.registerTool === "function"),
      builtInAI: !!(window.LanguageModel || (window.ai && window.ai.languageModel))
    };
  } catch (e) {}
})();
</script>
`;

export function renderMcpGuideMarkdown() {
  return `# SanyuLabs MCP Endpoint

- **Endpoint**: \`POST https://memory-mesh.example.com/mcp\`
- **Protocol**: Streamable HTTP JSON-RPC 2.0
- **Auth**: \`Authorization: Bearer <YOUR_DEVICE_TOKEN_OR_OAUTH_ACCESS_TOKEN>\` + \`Content-Type: application/json\`
- **OAuth 2.1 (Gemini connector)**: PKCE S256 authorization code with dynamic client registration (RFC 7591). Discovery: \`/.well-known/oauth-protected-resource\` \`/.well-known/oauth-authorization-server\` \`/.well-known/openid-configuration\`. Access token maps to the isolated \`gemini\` namespace with scopes \`global:read\`, \`ns:rw\`, \`handoff:rw\`.

## Hub Routing (Do Not Mix)
- \`https://memory-mesh.example.com/mcp\` — Federated memory & cross-device collaboration (current endpoint)
- \`https://mp.memory-mesh.example.com\` — WeChat Official Account writing & publishing (read its own doc first)
- \`https://api.memory-mesh.example.com\` — Unified model & search gateway

## Quick Connect

\`\`\`json
{
  "mcpServers": {
    "memory-mesh-memory-hub": {
      "type": "http",
      "url": "https://memory-mesh.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_DEVICE_TOKEN>"
      }
    }
  }
}
\`\`\`

\`\`\`bash
curl -sS -X POST "https://memory-mesh.example.com/mcp" \\
  -H "Authorization: Bearer <YOUR_DEVICE_TOKEN>" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
\`\`\`

## Vault Tools (Server-side Credential Broker)

All vault tools sit behind the same Bearer device-token auth. Responses never include secret values.

### \`vault_status\`

No arguments. Returns boolean \`configured\` flags for \`GITHUB_PAT\`, \`CF_MAIN_API_TOKEN\`, \`CF_MAIN_ACCOUNT_ID\`, \`CF_TRADE_API_TOKEN\`, \`CF_TRADE_ACCOUNT_ID\`.

\`\`\`json
{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"vault_status","arguments":{}}}
\`\`\`

### \`vault_github_request\`

Proxy a GitHub REST API request with the server-side PAT.

- \`method\`: \`GET\` | \`POST\` | \`PUT\` | \`PATCH\` | \`DELETE\`
- \`path\`: required; must start with \`/repos/your-org/\`
- \`body\`: optional JSON object or string (ignored for GET)

\`\`\`json
{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"vault_github_request","arguments":{"method":"GET","path":"/repos/your-org/memory-mesh-main-site/actions/runs?per_page=3"}}}
\`\`\`

### \`vault_cloudflare_request\`

Proxy a Cloudflare API v4 request with the selected account token.

- \`account_profile\`: \`main\` (account A) | \`trade\` (account B)
- \`method\`: \`GET\` | \`POST\` | \`PUT\` | \`PATCH\` | \`DELETE\`
- \`path\`: required, e.g. \`/accounts/{account_id}/workers/scripts\`; \`{account_id}\` is replaced automatically
- Paths containing \`/tokens\` are rejected with 403

\`\`\`json
{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"vault_cloudflare_request","arguments":{"account_profile":"main","method":"GET","path":"/accounts/{account_id}/workers/scripts"}}}
\`\`\`

Security: no tool ever echoes \`GITHUB_PAT\` or \`CF_MAIN_API_TOKEN\` / \`CF_TRADE_API_TOKEN\`. Never pass secrets as tool arguments. Public docs never expose database account UUIDs; replace \`{database_id}\` with the target D1 database ID when needed.

## Memory Inbox & Compute Router Tools (Brain Ops)

These tools are available to any authenticated device token (not gated behind \`vault:admin\`). They work the same whether you connect via Claude/Kiro MCP, AWS Quick, OpenCode, or Hermes — any MCP client that speaks \`tools/list\` + \`tools/call\` JSON-RPC 2.0 over this single endpoint.

### \`submit_memory\`

Append-only submission into the shared memory inbox. Contributors (Muse / Hermes / Antigravity / OpenCode / other nodes) can only submit material here — formal memories are curated exclusively by the curator token (\`memory:curate\` scope). Rejected for the 24h \`shared_temp_token\`.

\`\`\`json
{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"submit_memory","arguments":{"items":[{"content":"今天完成了 brain-ops 开发与建表","kind":"daily_summary","importance":3,"source_agent":"opencode@laptop"}]}}}
\`\`\`

### \`select_compute\`

Compute router: given a \`task_type\` (\`video_hero\`, \`video_normal\`, \`image\`, \`code_heavy\`, \`reasoning_top\`, \`text_light\`, or \`status\`), returns which quota pool to use right now — capability-aware, expiring-soon-first, with automatic circuit breaking for exhausted pools (auto-thaws at the next reset). Omit \`task_type\` (or pass \`"status"\`) to get the full 6-pool dashboard. Optionally pass \`report\` to log real usage (\`ns:rw\` scope required; rejected for \`shared_temp_token\`).

\`\`\`json
{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"select_compute","arguments":{"task_type":"status"}}}
\`\`\`

\`\`\`json
{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"select_compute","arguments":{"task_type":"image"}}}
\`\`\`

### \`curate_memory\` 【curator only】

Visible in \`tools/list\` only to the curator token (scope \`memory:curate\`, not \`shared_temp_token\`). Actions: \`stats\`, \`list_inbox\`, \`list_memories\`, \`apply\` (ops: \`create\` | \`update\` | \`archive\` | \`resolve_inbox\`).

\`\`\`json
{"jsonrpc":"2.0","id":23,"method":"tools/call","params":{"name":"curate_memory","arguments":{"action":"stats"}}}
\`\`\`

## Machine-Readable Call Examples for Other Platforms

Any external platform (AWS Quick / OpenCode / Hermes / etc.) that reads \`GET https://memory-mesh.example.com/mcp\` should be able to connect in one shot using the \`Quick Connect\` JSON block above, then discover tools via \`tools/list\`. The \`vault_github_request\` path must always start with \`/repos/your-org/<repo>/...\`, e.g.:

\`\`\`json
{"jsonrpc":"2.0","id":24,"method":"tools/call","params":{"name":"vault_github_request","arguments":{"method":"GET","path":"/repos/your-org/memory-mesh-main-site/contents/README.md"}}}
\`\`\`

\`\`\`json
{"jsonrpc":"2.0","id":25,"method":"tools/call","params":{"name":"vault_cloudflare_request","arguments":{"account_profile":"main","method":"GET","path":"/accounts/{account_id}/d1/database/{database_id}/query"}}}
\`\`\`

## Next Step After Auth
1. Call \`tools/list\` to discover available tools and schemas.
2. Call \`get_shared_context\` to load shared context and internal collaboration rules.
3. Call \`vault_status\` to confirm server-side credentials are configured.
`;
}

export function renderRadarHtml(isAuthed) {
  if (!isAuthed) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>观测舱 · Sanyu Radar</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/logo.svg" type="image/svg+xml">
<style>
  :root{--bg:#F7F5F0;--card:#FFFFFF;--ink:#18352E;--muted:#63706B;--line:#E5E0D5;--accent:#18352E;}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC",sans-serif;padding:20px}
  .box{width:100%;max-width:380px;background:var(--card);border:1px solid var(--line);border-radius:18px;padding:32px 28px;box-shadow:0 12px 32px rgba(24,53,46,.06)}
  .mark{width:44px;height:44px;border-radius:12px;margin-bottom:16px}
  h1{font-size:20px;margin:0 0 6px;font-weight:600;letter-spacing:-.02em}
  p{font-size:13px;color:var(--muted);margin:0 0 22px;line-height:1.6}
  input{width:100%;padding:12px 14px;border:1px solid var(--line);border-radius:10px;font-size:15px;outline:none;background:#FCFBF8;color:var(--ink)}
  input:focus{border-color:var(--ink)}
  button{width:100%;margin-top:12px;padding:12px;border:0;border-radius:10px;background:var(--ink);color:#F7F5F0;font-size:15px;font-weight:500;cursor:pointer}
  .err{margin-top:10px;font-size:13px;color:#B42318;min-height:18px}
</style>
</head>
<body>
  <form class="box" id="f">
    <img class="mark" src="/logo.svg" alt="Λ">
    <h1>Sanyu 数字中枢 · 观测舱</h1>
    <p>30 天免重复登录。输入观测舱密码进入只读全局状态面板。</p>
    <input type="password" id="pw" placeholder="输入 ADMIN_PASSWORD" required autofocus>
    <button type="submit">进入观测舱</button>
    <div class="err" id="err"></div>
  </form>
  <script>
    document.getElementById("f").addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = document.getElementById("err");
      err.textContent = "";
      const r = await fetch("/api/radar/login", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({ password: document.getElementById("pw").value })
      });
      if (r.ok) location.reload();
      else err.textContent = "密码不正确，请重试。";
    });
  </script>
</body>
</html>`;
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>观测舱 · Sanyu Radar</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/logo.svg" type="image/svg+xml">
<style>
  :root{--bg:#F7F5F0;--card:#FFFFFF;--ink:#18352E;--muted:#63706B;--line:#E5E0D5;--ok:#15803D;--warn:#B45309;--bad:#B42318;}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC",sans-serif;line-height:1.55}
  .wrap{max-width:1040px;margin:0 auto;padding:24px 18px 64px}
  header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:22px;flex-wrap:wrap}
  .brand{display:flex;align-items:center;gap:12px}
  .brand img{width:34px;height:34px;border-radius:9px}
  .brand h1{font-size:19px;margin:0;font-weight:600}
  .brand span{font-size:12px;color:var(--muted)}
  .nav{display:flex;gap:8px;flex-wrap:wrap}
  .btn{padding:8px 13px;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--ink);text-decoration:none;font-size:13px;cursor:pointer}
  .btn.primary{background:var(--ink);color:#F7F5F0;border-color:var(--ink)}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:18px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px}
  .card h2{font-size:13px;font-weight:600;color:var(--muted);margin:0 0 12px;text-transform:uppercase;letter-spacing:.04em}
  .hb-item{display:flex;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid #F0ECE3;font-size:13px}
  .hb-item:last-child{border-bottom:0}
  .dot{width:9px;height:9px;border-radius:50%;display:inline-block;margin-right:8px}
  .dot.ok{background:var(--ok);box-shadow:0 0 0 3px rgba(21,128,61,.15)}
  .dot.warn{background:var(--warn)}
  .dot.idle{background:#9CA3AF}
  .funnel{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:18px}
  .stat{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px}
  .stat .v{font-size:26px;font-weight:700;letter-spacing:-.02em}
  .stat .k{font-size:12px;color:var(--muted);margin-top:2px}
  .two{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:18px}
  @media(max-width:760px){.funnel{grid-template-columns:repeat(2,1fr)}.two{grid-template-columns:1fr}}
  .log{font-size:12.5px;padding:7px 0;border-bottom:1px solid #F0ECE3}
  .log:last-child{border-bottom:0}
  .tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:99px;background:#EEF3F0;color:var(--ink);margin-right:6px}
  details{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 18px}
  summary{cursor:pointer;font-weight:600;font-size:14px}
  .tok-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px solid #F0ECE3;font-size:13px;flex-wrap:wrap}
  pre{background:#122420;color:#EAE6DC;padding:12px 14px;border-radius:10px;overflow:auto;font-size:12px;line-height:1.5}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <img src="/logo.svg" alt="Λ">
      <div><h1>Sanyu 联邦记忆观测舱</h1><span>只看不维护 · 多端 Agent 实时心跳与去重漏斗</span></div>
    </div>
    <div class="nav">
      <a class="btn" href="/">主页</a>
      <a class="btn" href="/mcp">MCP 说明书</a>
      <a class="btn primary" href="/play">去刷卡 /play</a>
      <button class="btn" onclick="loadState()">刷新</button>
      <button class="btn" onclick="logout()">退出</button>
    </div>
  </header>

  <section class="funnel" id="funnel"></section>

  <section class="two">
    <div class="card">
      <h2>多端与定时任务心跳</h2>
      <div id="heartbeats">加载中...</div>
    </div>
    <div class="card">
      <h2>跨端交接信箱（Handoffs）</h2>
      <div id="handoffs">加载中...</div>
    </div>
  </section>

  <section class="card" style="margin-bottom:18px">
    <h2>实时调用与审计流（最近 15 条）</h2>
    <div id="audits">加载中...</div>
  </section>

  <details>
    <summary>设备 Token 与 Agent 自配置工具包（折叠抽屉）</summary>
    <div style="margin-top:14px">
      <div id="tokens"></div>
      <div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap">
        <input id="newLabel" placeholder="设备备注（如 ipad）" style="padding:8px 10px;border:1px solid var(--line);border-radius:8px;font-size:13px">
        <input id="newNs" placeholder="namespace（如 phone）" style="padding:8px 10px;border:1px solid var(--line);border-radius:8px;font-size:13px">
        <button class="btn primary" onclick="issueToken()">+ 签发新设备 Token</button>
      </div>
      <div id="issuedBox" style="margin-top:10px"></div>
      <p style="font-size:12.5px;color:var(--muted);margin:16px 0 6px">本地 Agent 一键接入命令模板（将 &lt;DEVICE_TOKEN&gt; 替换为专属密钥）：</p>
      <pre id="bootCmd">npx -y node bootstrap/setup-agent-node.mjs --device surface --endpoint https://memory-mesh.example.com/mcp --token &lt;DEVICE_TOKEN&gt;</pre>
    </div>
  </details>
</div>
<script>
async function loadState(){
  const r = await fetch("/api/radar/state");
  if (!r.ok) return location.reload();
  const d = await r.json();
  document.getElementById("funnel").innerHTML = [
    ["总记忆条数", d.stats.total_memories],
    ["Global 共识", d.stats.global_active],
    ["待裁决冲突", d.stats.pending_conflicts],
    ["待刷卡片 / 选题", d.stats.pending_cards + " / " + d.stats.saved_ideas]
  ].map(([k,v]) => '<div class="stat"><div class="v">'+v+'</div><div class="k">'+k+'</div></div>').join("");

  document.getElementById("heartbeats").innerHTML = (d.heartbeats || []).map(h => {
    const cls = h.status === "ok" ? "ok" : (h.status === "warn" ? "warn" : "idle");
    return '<div class="hb-item"><div><span class="dot '+cls+'"></span><strong>'+h.node+'</strong></div><div style="color:var(--muted);font-size:12px">'+h.last_seen+' · 写'+h.today_writes+'/去重'+h.today_dedups+'</div></div>';
  }).join("") || '<div style="color:var(--muted);font-size:13px">暂无心跳记录</div>';

  document.getElementById("handoffs").innerHTML = (d.handoffs || []).map(h =>
    '<div class="log"><span class="tag">'+h.from_ns+' → '+h.to_ns+'</span><strong>'+h.title+'</strong> <span style="color:var(--muted)">['+h.status+']</span></div>'
  ).join("") || '<div style="color:var(--muted);font-size:13px">暂无跨端交接</div>';

  document.getElementById("audits").innerHTML = (d.audits || []).map(a =>
    '<div class="log"><span class="tag">'+a.namespace+'</span><strong>'+a.action+'</strong> · '+a.detail+' <span style="color:var(--muted);float:right">'+a.created_at+'</span></div>'
  ).join("") || '<div style="color:var(--muted);font-size:13px">暂无审计流</div>';

  document.getElementById("tokens").innerHTML = (d.tokens || []).map(t =>
    '<div class="tok-row"><div><span class="tag">'+t.namespace+'</span><strong>'+t.label+'</strong> <code>'+t.token_prefix+'</code> <span style="color:var(--muted)">'+(t.revoked?'已吊销':'有效')+'</span></div>' +
    (t.revoked ? '' : '<button class="btn" onclick="revokeToken(\\''+t.id+'\\')">吊销</button>') + '</div>'
  ).join("");
}
async function issueToken(){
  const label = document.getElementById("newLabel").value.trim();
  const ns = document.getElementById("newNs").value.trim();
  if (!label || !ns) return alert("请填写设备备注和 namespace");
  const r = await fetch("/api/radar/tokens", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({label,namespace:ns})});
  const d = await r.json();
  if (d.token) {
    document.getElementById("issuedBox").innerHTML = '<pre>新 Token（仅显示一次，请立即保存）：\\n' + d.token + '</pre>';
    loadState();
  }
}
async function revokeToken(id){
  if (!confirm("确认吊销该设备 Token？")) return;
  await fetch("/api/radar/tokens/" + encodeURIComponent(id), {method:"DELETE"});
  loadState();
}
async function logout(){
  await fetch("/api/radar/logout", {method:"POST"});
  location.reload();
}
loadState();
</script>
</body>
</html>`;
}

export function renderPlayHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>碎片刷卡 · Sanyu Play</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icon-192.png">
<meta name="theme-color" content="#18352E">
<style>
  :root{--bg:#F7F5F0;--card:#FFFFFF;--ink:#18352E;--muted:#5E6C67;--line:#E5E0D5;--ok:#15803D;--soft:#EDF2EF;}
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  body{margin:0;min-height:100vh;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC",sans-serif;display:flex;flex-direction:column}
  .top{max-width:520px;width:100%;margin:0 auto;padding:16px 18px 8px;display:flex;align-items:center;justify-content:space-between}
  .top-l{display:flex;align-items:center;gap:10px}
  .top-l img{width:28px;height:28px;border-radius:7px}
  .streak{font-size:13px;font-weight:600;background:var(--soft);padding:5px 11px;border-radius:99px}
  main{max-width:520px;width:100%;margin:0 auto;padding:10px 18px 40px;flex:1;display:flex;flex-direction:column;justify-content:center}
  .card{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:24px 20px;box-shadow:0 12px 30px rgba(24,53,46,.06)}
  .badge{display:inline-block;font-size:12px;font-weight:600;padding:4px 10px;border-radius:99px;background:var(--soft);color:var(--ink);margin-bottom:12px}
  h2{font-size:19px;margin:0 0 10px;line-height:1.4}
  .prompt{font-size:15.5px;line-height:1.68;color:#273833;margin:0 0 18px}
  .speech-btn{display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border-radius:99px;border:1px solid var(--line);background:#FCFBF8;color:var(--ink);font-size:13px;cursor:pointer;margin-bottom:14px}
  .opts{display:flex;flex-direction:column;gap:10px}
  .opt{width:100%;text-align:left;padding:15px 16px;border-radius:14px;border:1.5px solid var(--line);background:#FCFBF8;color:var(--ink);font-size:15px;line-height:1.45;cursor:pointer;transition:all .15s}
  .opt:active{transform:scale(.99)}
  .opt.correct{border-color:var(--ok);background:#ECFDF3;color:#14532D;font-weight:600}
  .opt.wrong{border-color:#B42318;background:#FEF3F2;color:#7A271A}
  .exp{margin-top:16px;padding:14px;border-radius:12px;background:var(--soft);font-size:14px;line-height:1.6;display:none}
  .actions{margin-top:14px;display:flex;gap:10px;display:none}
  .actions button{flex:1;padding:13px;border-radius:12px;border:1px solid var(--line);font-size:14px;font-weight:600;cursor:pointer}
  .btn-next{background:var(--ink);color:#F7F5F0;border-color:var(--ink)}
  .btn-idea{background:#FFFBEB;color:#92400E;border-color:#FDE68A}
  .done{text-align:center;padding:34px 16px}
  .foot{text-align:center;font-size:12px;color:var(--muted);padding-bottom:18px}
  .foot a{color:var(--muted);text-decoration:none;margin:0 8px}
</style>
</head>
<body>
  <div class="top">
    <div class="top-l"><img src="/logo.svg" alt="Λ"><strong>Sanyu Play</strong></div>
    <div class="streak" id="streak">🔥 今日已刷 0 张</div>
  </div>
  <main id="stage"><div class="card">加载今日卡片中...</div></main>
  <div class="foot"><a href="/">主页</a>·<a href="/radar">观测舱</a></div>
<script>
let cards = [], idx = 0, doneToday = 0;
const TYPE_MAP = { memory:"🧠 记忆校准", finance:"💹 实用金融", english:"🎙 实战英语", cross:"⚡ 跨界融合" };

async function init(){
  const r = await fetch("/api/play/cards");
  const d = await r.json();
  cards = d.cards || [];
  doneToday = d.done_today || 0;
  updateStreak();
  renderCard();
}
function updateStreak(){
  document.getElementById("streak").textContent = "🔥 今日已刷 " + doneToday + " 张 · 剩余 " + Math.max(0, cards.length - idx);
}
function speak(text){
  if (!window.speechSynthesis) return alert("当前浏览器不支持原生语音朗读");
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-US";
  u.rate = 0.96;
  window.speechSynthesis.speak(u);
}
function renderCard(){
  const stage = document.getElementById("stage");
  if (idx >= cards.length) {
    stage.innerHTML = '<div class="card done"><h2>今日卡片已全部刷完</h2><p class="prompt">记忆共识与学习进度已实时写回云端 D1。</p><button class="opt" style="text-align:center" onclick="location.href=\\'/radar\\'">去观测舱看状态</button></div>';
    return;
  }
  const c = cards[idx];
  const opts = JSON.parse(c.options_json || "[]");
  const speechBtn = c.speech_text ? '<button class="speech-btn" onclick="speak('+JSON.stringify(c.speech_text)+')">🔊 听英文原句朗读</button>' : '';
  stage.innerHTML =
    '<div class="card">' +
      '<div class="badge">'+(TYPE_MAP[c.card_type] || c.card_type)+'</div>' +
      '<h2>'+c.title+'</h2>' +
      '<p class="prompt">'+c.prompt+'</p>' +
      speechBtn +
      '<div class="opts" id="opts">' +
        opts.map((o, i) => '<button class="opt" onclick="choose('+i+')">'+o+'</button>').join("") +
      '</div>' +
      '<div class="exp" id="exp"></div>' +
      '<div class="actions" id="acts">' +
        '<button class="btn-idea" onclick="saveIdea()">💡 存为自媒体选题</button>' +
        '<button class="btn-next" onclick="nextCard()">下一张 →</button>' +
      '</div>' +
    '</div>';
}
async function choose(choice){
  const c = cards[idx];
  const btns = document.querySelectorAll("#opts .opt");
  btns.forEach(b => b.disabled = true);
  if (c.answer_index !== null && c.answer_index !== undefined) {
    if (choice === c.answer_index) btns[choice].classList.add("correct");
    else { btns[choice].classList.add("wrong"); if (btns[c.answer_index]) btns[c.answer_index].classList.add("correct"); }
  } else {
    btns[choice].classList.add("correct");
  }
  const exp = document.getElementById("exp");
  exp.textContent = c.explanation || "已记录你的反馈并同步至联邦记忆库。";
  exp.style.display = "block";
  document.getElementById("acts").style.display = "flex";
  await fetch("/api/play/answer", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({ card_id: c.id, choice_index: choice })
  });
  doneToday++;
  updateStreak();
}
async function saveIdea(){
  const c = cards[idx];
  const r = await fetch("/api/play/idea", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({ card_id: c.id, title: c.title, note: c.prompt + " — " + (c.explanation || ""), tags: c.card_type })
  });
  if (r.ok) {
    const btn = document.querySelector(".btn-idea");
    btn.textContent = "✅ 已存入选题库";
    btn.disabled = true;
  }
}
function nextCard(){ idx++; updateStreak(); renderCard(); }
if ("serviceWorker" in navigator) { navigator.serviceWorker.register("/sw.js").catch(()=>{}); }
init();
</script>
</body>
</html>`;
}
