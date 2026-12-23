pub fn render_login_html() -> &'static str {
    r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>观测舱 · Sanyu Radar (Rust)</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/logo.svg" type="image/svg+xml">
<style>
  :root{--bg:#F7F5F0;--card:#FFFFFF;--ink:#18352E;--muted:#63706B;--line:#E5E0D5;}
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
    <img class="mark" src="/logo.svg" alt="Λ" onerror="this.style.display='none'">
    <h1>Sanyu 数字中枢 · 观测舱</h1>
    <p>30 天免重复登录。输入观测舱密码进入全局状态与设备令牌管理面板（Rust Runtime）。</p>
    <input type="password" id="pw" placeholder="输入 HUB_ADMIN_PASSWORD" required autofocus>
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
</html>"#
}

pub fn render_dashboard_html() -> &'static str {
    r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>观测舱 · Sanyu Radar (Rust)</title>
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
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px}
  .card h2{font-size:13px;font-weight:600;color:var(--muted);margin:0 0 12px;text-transform:uppercase;letter-spacing:.04em}
  .hb-item{display:flex;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid #F0ECE3;font-size:13px;gap:8px;flex-wrap:wrap}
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
  .log{font-size:12.5px;padding:7px 0;border-bottom:1px solid #F0ECE3;word-break:break-word}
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
      <img src="/logo.svg" alt="Λ" onerror="this.style.display='none'">
      <div><h1>Sanyu 联邦记忆观测舱</h1><span>只看不维护 · 多端 Agent 实时心跳与去重漏斗（Rust Runtime）</span></div>
    </div>
    <div class="nav">
      <a class="btn" href="/">主页</a>
      <a class="btn" href="/mcp">MCP 说明书</a>
      <a class="btn primary" href="/play">去刷卡 /play</a>
      <button class="btn" id="refreshBtn">刷新</button>
      <button class="btn" id="logoutBtn">退出</button>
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
        <button class="btn primary" id="issueBtn">+ 签发新设备 Token</button>
      </div>
      <div id="issuedBox" style="margin-top:10px"></div>
      <p style="font-size:12.5px;color:var(--muted);margin:16px 0 6px">本地 Agent 一键接入命令模板（将 &lt;DEVICE_TOKEN&gt; 替换为专属密钥）：</p>
      <pre id="bootCmd">npx -y node bootstrap/setup-agent-node.mjs --device surface --endpoint https://memory-mesh.example.com/mcp --token &lt;DEVICE_TOKEN&gt;</pre>
    </div>
  </details>
</div>
<script>
function esc(s){
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function loadState(){
  const r = await fetch("/api/radar/state");
  if (r.status === 401) return location.reload();
  if (!r.ok) return;
  const d = await r.json();
  const s = d.stats || {};
  document.getElementById("funnel").innerHTML = [
    ["总记忆条数", s.total_memories || 0],
    ["Global 共识", s.global_active || 0],
    ["待裁决冲突", s.pending_conflicts || 0],
    ["待刷卡片 / 选题", String(s.pending_cards || 0) + " / " + String(s.saved_ideas || 0)]
  ].map(([k,v]) => '<div class="stat"><div class="v">'+esc(v)+'</div><div class="k">'+esc(k)+'</div></div>').join("");

  document.getElementById("heartbeats").innerHTML = (d.heartbeats || []).map(h => {
    const cls = h.status === "ok" ? "ok" : (h.status === "warn" ? "warn" : "idle");
    return '<div class="hb-item"><div><span class="dot '+cls+'"></span><strong>'+esc(h.node)+'</strong></div><div style="color:var(--muted);font-size:12px">'+esc(h.last_seen)+' · 写'+esc(h.today_writes || 0)+'/去重'+esc(h.today_dedups || 0)+'</div></div>';
  }).join("") || '<div style="color:var(--muted);font-size:13px">暂无心跳记录</div>';

  document.getElementById("handoffs").innerHTML = (d.handoffs || []).map(h =>
    '<div class="log"><span class="tag">'+esc(h.from_ns)+' → '+esc(h.to_ns)+'</span><strong>'+esc(h.title)+'</strong> <span style="color:var(--muted)">['+esc(h.status)+']</span></div>'
  ).join("") || '<div style="color:var(--muted);font-size:13px">暂无跨端交接</div>';

  document.getElementById("audits").innerHTML = (d.audits || []).map(a =>
    '<div class="log"><span class="tag">'+esc(a.namespace)+'</span><strong>'+esc(a.action)+'</strong> · '+esc(a.detail)+' <span style="color:var(--muted);float:right">'+esc(a.created_at)+'</span></div>'
  ).join("") || '<div style="color:var(--muted);font-size:13px">暂无审计流</div>';

  const tokEl = document.getElementById("tokens");
  tokEl.innerHTML = (d.tokens || []).map(t =>
    '<div class="tok-row"><div><span class="tag">'+esc(t.namespace)+'</span><strong>'+esc(t.label)+'</strong> <code>'+esc(t.token_prefix)+'</code> <span style="color:var(--muted)">'+(t.revoked?'已吊销':'有效')+'</span></div>' +
    (t.revoked ? '' : '<button class="btn revoke-btn" data-id="'+esc(t.id)+'">吊销</button>') + '</div>'
  ).join("");
  tokEl.querySelectorAll(".revoke-btn").forEach(btn => {
    btn.addEventListener("click", () => revokeToken(btn.getAttribute("data-id")));
  });
}

async function issueToken(){
  const label = document.getElementById("newLabel").value.trim();
  const ns = document.getElementById("newNs").value.trim();
  if (!label || !ns) return alert("请填写设备备注和 namespace");
  const r = await fetch("/api/radar/tokens", {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({label, namespace:ns})
  });
  const d = await r.json();
  if (d.token) {
    document.getElementById("issuedBox").innerHTML = '<pre>新 Token（仅显示一次，请立即保存）：\n' + esc(d.token) + '</pre>';
    loadState();
  } else {
    alert(d.error || "签发失败");
  }
}

async function revokeToken(id){
  if (!id || !confirm("确认吊销该设备 Token？")) return;
  await fetch("/api/radar/tokens/" + encodeURIComponent(id), {method:"DELETE"});
  loadState();
}

async function logout(){
  await fetch("/api/radar/logout", {method:"POST"});
  location.reload();
}

document.getElementById("refreshBtn").addEventListener("click", loadState);
document.getElementById("logoutBtn").addEventListener("click", logout);
document.getElementById("issueBtn").addEventListener("click", issueToken);
loadState();
</script>
</body>
</html>"#
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_and_dashboard_html_preserve_contract_and_escape_xss() {
        let login = render_login_html();
        assert!(login.contains("观测舱 · Sanyu Radar (Rust)"));
        assert!(login.contains("/api/radar/login"));
        assert!(login.contains("HUB_ADMIN_PASSWORD"));

        let dash = render_dashboard_html();
        assert!(dash.contains("观测舱 · Sanyu Radar (Rust)"));
        assert!(dash.contains("function esc(s)"));
        assert!(dash.contains("/api/radar/state"));
        assert!(dash.contains("/api/radar/tokens"));
        assert!(dash.contains("/api/radar/logout"));
        // Avoid inline onclick string interpolation XSS on token revocation
        assert!(!dash.contains("onclick=\"revokeToken("));
    }
}
