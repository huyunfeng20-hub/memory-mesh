/**
 * 网页端管理控制台 v1.1（零构建、单 Worker 直出）
 * 新增：白名单管理与 Resend 告警测试面板、技能热更新在线编辑器（一处修改、全端 Agent 生效）、免费生图测试。
 */

export function renderWebConsoleHtml(origin, siteName, clientIp = "") {
  const mcpUrl = `${origin}/mcp`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${siteName}</title>
<style>
  :root{--bg:#F7F2EB;--paper:#FCF9F3;--ink:#243446;--muted:#7A746C;--accent:#7F5B3A;--orange:#E07A2F;--line:#E5DCD0;}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif;line-height:1.6}
  .wrap{max-width:1160px;margin:0 auto;padding:28px 20px 64px}
  header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:14px;padding-bottom:18px;border-bottom:1px solid var(--line)}
  .brand{font-size:22px;font-weight:800;letter-spacing:.04em}
  .sub{font-size:13px;color:var(--muted)}
  .token-bar{display:flex;gap:8px;align-items:center}
  input,select,textarea{font:inherit;border:1px solid var(--line);border-radius:10px;padding:9px 12px;background:#fff;color:var(--ink)}
  button{font:inherit;border:0;border-radius:10px;padding:9px 16px;background:var(--ink);color:#fff;cursor:pointer;font-weight:600}
  button.secondary{background:#EFE7DC;color:var(--ink)}
  button.orange{background:var(--orange)}
  .tabs{display:flex;gap:8px;margin:20px 0;flex-wrap:wrap}
  .tab{padding:8px 16px;border-radius:999px;background:#EFE7DC;color:var(--ink);cursor:pointer;font-size:14px;font-weight:600}
  .tab.active{background:var(--accent);color:#fff}
  .panel{display:none;background:var(--paper);border:1px solid var(--line);border-radius:16px;padding:22px}
  .panel.active{display:block}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px}
  .card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:16px}
  pre{background:#1F2933;color:#F7F2EB;padding:14px;border-radius:10px;overflow:auto;font-size:13px;line-height:1.5}
  .badge{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:700}
  .ok{background:#E3F5EA;color:#1D6F42}.warn{background:#FCECE8;color:#B42318}.unk{background:#ECEAE4;color:#6E6A63}.info{background:#E7F0FA;color:#1E4E8C}
  .stat-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:12px 0 18px}
  .stat{background:#fff;border:1px solid var(--line);border-radius:12px;padding:12px;text-align:center}
  .stat .num{font-size:24px;font-weight:800;color:var(--ink)}.stat .lbl{font-size:12px;color:var(--muted)}
  table{width:100%;border-collapse:collapse;font-size:13px;background:#fff;border-radius:10px;overflow:hidden}
  th,td{padding:10px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
  th{background:#F3ECE2;font-weight:700;color:var(--ink)}
  .alert-box{background:#FFF6F4;border:1px solid #F1C2BA;border-radius:12px;padding:12px 14px;margin-bottom:14px}
  .preview-box{margin-top:16px;background:#fff;border:1px solid var(--line);border-radius:12px;padding:16px;overflow:auto}
  .preview-box svg,.preview-box img{max-width:100%;height:auto;display:block;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.06)}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <div class="brand">${siteName}</div>
      <div class="sub">MCP Endpoint: <code>${mcpUrl}</code> · 当前访问 IP: <code>${clientIp || "local"}</code></div>
    </div>
    <div class="token-bar">
      <input id="tok" type="password" placeholder="输入 MCP_ACCESS_TOKEN" style="width:220px"/>
      <button onclick="saveToken()">连接</button>
    </div>
  </header>

  <div class="tabs">
    <div class="tab active" onclick="showTab('cockpit',this);loadCockpit()">0. 联邦驾驶舱</div>
    <div class="tab" onclick="showTab('mcp',this)">1. MCP 接入与密钥</div>
    <div class="tab" onclick="showTab('wl',this)">2. 余舟 IP 登记与邮件告警（诊断）</div>
    <div class="tab" onclick="showTab('skills',this)">3. 技能热更新（全端同步）</div>
    <div class="tab" onclick="showTab('studio',this)">4. 免费生图与图卡导出</div>
    <div class="tab" onclick="showTab('queue',this)">5. KV 草稿队列</div>
    <div class="tab" onclick="showTab('ops',this)">6. 夺舍中枢（余舟 / 麒麟 · 多 Agent 并行）</div>
  </div>

  <section id="tab-cockpit" class="panel active">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:8px">
      <div>
        <h3 style="margin:0">联邦驾驶舱（实时 D1 状态 · 零模拟数据）</h3>
        <div id="ck-updated" class="sub">输入上方口令并点击「刷新驾驶舱」加载真实节点、任务与待核实事项</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button onclick="loadCockpit()">刷新驾驶舱</button>
        <button class="secondary" onclick="recoverExpired()">回收超时租约</button>
      </div>
    </div>
    <div id="ck-alerts"></div>
    <h4 style="margin:14px 0 8px">1. 节点心跳与分能力状态（未检测能力显式标为「未知」）</h4>
    <div id="ck-nodes" class="grid"></div>
    <h4 style="margin:18px 0 8px">2. 全局任务六态汇总</h4>
    <div id="ck-stats" class="stat-row"></div>
    <h4 style="margin:18px 0 8px">3. 内容进度、配图与微信草稿箱推送结果</h4>
    <div style="overflow:auto"><table id="ck-drafts"><thead><tr><th>任务编号 / 频道</th><th>标题</th><th>阶段与配图</th><th>状态 / 草稿箱结果</th><th>模型与回退</th><th>操作</th></tr></thead><tbody><tr><td colspan="6" class="sub">尚未加载</td></tr></tbody></table></div>
    <h4 style="margin:18px 0 8px">4. 节点执行任务详情（重试次数与脱敏失败原因）</h4>
    <div style="overflow:auto"><table id="ck-ops"><thead><tr><th>任务编号</th><th>节点 / 动作</th><th>状态 / 重试</th><th>起止时间</th><th>模型与回退</th><th>失败原因</th></tr></thead><tbody><tr><td colspan="6" class="sub">尚未加载</td></tr></tbody></table></div>
  </section>

  <section id="tab-mcp" class="panel">
    <h3>任何 Agent 的标准 MCP 接入配置（v1.6，云端直写入队 + 余舟自动推稿）</h3>
    <pre>{
  "mcpServers": {
    "jiangwei-content-hub": {
      "url": "${mcpUrl}",
      "headers": {
        "Authorization": "Bearer &lt;你的 MCP_ACCESS_TOKEN&gt;"
      }
    }
  }
}</pre>
    <div style="display:flex;gap:10px;margin:14px 0;flex-wrap:wrap">
      <button onclick="checkStatus()">检查 Cloudflare Secrets 状态</button>
      <button class="secondary" onclick="listTools()">在线探测 MCP tools/list</button>
    </div>
    <div id="status-out" class="grid"></div>
    <pre id="tools-out" style="display:none;margin-top:14px"></pre>
  </section>

  <section id="tab-wl" class="panel">
    <h3>微信白名单 IP 登记与 Resend 告警测试</h3>
    <p class="sub">任何 Agent 开工前调用 <code>preflight_check_whitelist</code> 时，系统会校验其出口 IP 是否在下方列表内；未通过则自动通过 Resend 发邮件通知你的 QQ 邮箱 (owner@example.com)。</p>
    <div class="card">
      <label>已加白 IP 列表（每行一个，当前浏览器 IP：<code>${clientIp || "unknown"}</code>）</label>
      <textarea id="wl-ips" rows="4" style="width:100%;margin:8px 0 12px" placeholder="136.121.27.130"></textarea>
      <div style="display:flex;gap:10px;flex-wrap:wrap">
        <button class="secondary" onclick="loadWhitelist()">读取当前列表</button>
        <button onclick="saveWhitelist()">保存白名单到 KV</button>
        <button class="orange" onclick="testWhitelistCheck(true)">模拟白名单未通过并发送 Resend 测试邮件</button>
      </div>
      <pre id="wl-out" style="display:none;margin-top:12px"></pre>
    </div>
  </section>

  <section id="tab-skills" class="panel">
    <h3>技能热更新编辑器（基于读者反馈在此修改，所有端口 Agent 立即升级）</h3>
    <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;align-items:center">
      <select id="sk-ch" onchange="loadSkill()">
        <option value="longform">公众号长文 v2 (longform)</option>
        <option value="xiaolvshu">小绿书 · 三余 (xiaolvshu)</option>
        <option value="xiaohongshu">小红书图文 (xiaohongshu)</option>
        <option value="pipeline">全链路 SOP (pipeline)</option>
      </select>
      <button class="secondary" onclick="loadSkill()">加载当前版本</button>
      <span id="sk-ver" class="sub"></span>
    </div>
    <textarea id="sk-body" rows="16" style="width:100%;font-family:monospace;font-size:13px"></textarea>
    <div style="display:flex;gap:10px;margin-top:10px;align-items:center;flex-wrap:wrap">
      <input id="sk-note" placeholder="迭代备注（如：根据本周阅读反馈收紧开篇前50字）" style="flex:1;min-width:240px"/>
      <button class="orange" onclick="saveSkill()">保存热更新并同步全端</button>
    </div>
  </section>

  <section id="tab-studio" class="panel">
    <h3>内置免费无人物生图（Pollinations Flux）与封面/图卡 JPG 导出</h3>
    <div class="grid">
      <div class="card">
        <label>封面标题（1175×500）</label>
        <input id="cv-title" value="两套旧剧本，同时失效" style="width:100%;margin:6px 0 8px"/>
        <input id="cv-sub" value="LPR连停18个月与美股AI砸盘：普通家庭怎么重算现金流" style="width:100%;margin:0 0 8px"/>
        <input id="cv-label" value="宏观算账 · 2026-11" style="width:100%;margin:0 0 10px"/>
        <div style="display:flex;gap:8px">
          <button onclick="renderCover()">生成封面</button>
          <button class="orange" onclick="exportSvgAsJpg('cover-preview','cover_end.jpg',1175,500)">导出 JPG</button>
        </div>
      </div>
      <div class="card">
        <label>免费 AI 无人物配图测试（自动附带防人物红线）</label>
        <textarea id="ai-prompt" rows="3" style="width:100%;margin:6px 0 10px">quiet morning sunlight over Hangzhou West Lake willow trees and stone bridge, editorial photography</textarea>
        <button class="orange" onclick="genFreeImg()">调用内置免费生图</button>
      </div>
    </div>
    <div id="cover-preview" class="preview-box" style="display:none"></div>
    <div id="ai-preview" class="preview-box" style="display:none"></div>
  </section>

  <section id="tab-queue" class="panel">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
      <h3 style="margin:0">Cloudflare KV 待发布 / 已发布内容队列</h3>
      <button onclick="loadQueue()">刷新队列</button>
    </div>
    <div id="queue-out" class="grid"></div>
  </section>

  <section id="tab-ops" class="panel">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:8px">
      <h3 style="margin:0">夺舍中枢 · DUOSHE（云端大脑直控本地终端 · D1 强一致）</h3>
      <button onclick="refreshOps()">刷新节点与任务</button>
    </div>
    <div id="ops-nodes" class="grid" style="margin-bottom:16px"></div>
    <div class="card" style="margin-bottom:16px">
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
        <select id="ops-node"><option value="surface">surface (余舟 · Surface Laptop 2)</option><option value="kirin">kirin (华为麒麟)</option></select>
        <button class="secondary" onclick="quickOps('health_check',{})">一键体检 + 查出口IP</button>
        <button class="secondary" onclick="quickOps('systemd_action',{unit:'jiangwei-publisher.timer',op:'enable'})">启用10分钟定时推稿</button>
        <button class="secondary" onclick="quickOps('systemd_action',{unit:'jiangwei-publisher.timer',op:'status'})">查定时器状态</button>
        <button class="secondary" onclick="quickOps('run_wechat_publisher',{})">立即推草稿箱</button>
        <button class="secondary" onclick="quickOps('read_logs',{unit:'jiangwei-publisher.service',lines:30})">查看推稿日志</button>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <input id="ops-prompt" placeholder="或直接下发自然语言任务给本机 Hermes Agent 执行..." style="flex:1;min-width:240px"/>
        <select id="ops-engine"><option value="auto">自动分流 (Auto)</option><option value="opencode">OpenCode (轻量快反)</option><option value="codex">Codex (复杂/工程优先 · 6.2sol)</option><option value="hermes">Hermes (免费模型池/回退)</option></select>
        <button class="orange" onclick="quickOps('run_agent_task',{prompt:document.getElementById('ops-prompt').value, engine:document.getElementById('ops-engine').value})">下发给本地 Agent</button>
      </div>
    </div>
    <div id="ops-tasks" class="grid"></div>
    <pre id="ops-detail" style="display:none;margin-top:12px"></pre>
  </section>
</div>
<script>
const tokEl = document.getElementById('tok');
tokEl.value = localStorage.getItem('mcp_tok') || '';
function saveToken(){ localStorage.setItem('mcp_tok', tokEl.value.trim()); alert('Token 已保存到当前浏览器'); }
function authHeaders(){
  const t = localStorage.getItem('mcp_tok') || tokEl.value.trim();
  const h = {'Content-Type':'application/json'};
  if(t) h['Authorization'] = 'Bearer ' + t;
  return h;
}
function showTab(id, el){
  document.querySelectorAll('.panel').forEach(p=>p.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
  document.getElementById('tab-'+id).classList.add('active');
  el.classList.add('active');
}
async function mcpCall(method, params={}){
  const r = await fetch('/mcp', {method:'POST', headers:authHeaders(), body:JSON.stringify({jsonrpc:'2.0', id:Date.now(), method, params})});
  if(!r.ok) throw new Error('HTTP '+r.status+': '+(await r.text()));
  return await r.json();
}
async function checkStatus(){
  try{
    const res = await mcpCall('tools/call', {name:'check_secrets_status', arguments:{}});
    const st = JSON.parse(res.result.content[0].text);
    document.getElementById('status-out').innerHTML = Object.entries(st).filter(([k])=>k!=='note').map(([k,v])=>
      '<div class="card"><div style="font-weight:700;margin-bottom:6px">'+k+'</div>'+(typeof v==='boolean'?'<span class="badge '+(v?'ok':'warn')+'">'+(v?'已就绪':'未配置')+'</span>':'<code>'+v+'</code>')+'</div>'
    ).join('');
  }catch(e){ alert(e.message); }
}
async function listTools(){
  try{
    const res = await mcpCall('tools/list');
    const pre = document.getElementById('tools-out'); pre.style.display='block';
    pre.textContent = JSON.stringify(res.result.tools.map(t=>({name:t.name,desc:t.description})), null, 2);
  }catch(e){ alert(e.message); }
}
async function loadWhitelist(){
  try{
    const r = await fetch('/api/whitelist', {headers:authHeaders()});
    const d = await r.json();
    document.getElementById('wl-ips').value = (d.allowed_ips||[]).join('\\n');
  }catch(e){ alert(e.message); }
}
async function saveWhitelist(){
  try{
    const ips = document.getElementById('wl-ips').value.split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean);
    const r = await fetch('/api/whitelist', {method:'POST', headers:authHeaders(), body:JSON.stringify({allowed_ips:ips})});
    const d = await r.json();
    alert('白名单已保存：'+(d.allowed_ips||[]).join(', '));
  }catch(e){ alert(e.message); }
}
async function testWhitelistCheck(forceMiss){
  try{
    const res = await mcpCall('tools/call', {name:'preflight_check_whitelist', arguments:{
      agent_name:'web-console-test',
      caller_ip: forceMiss ? '203.0.113.99' : '',
      send_alert_if_blocked: true
    }});
    const pre = document.getElementById('wl-out'); pre.style.display='block';
    pre.textContent = res.result.content[0].text;
  }catch(e){ alert(e.message); }
}
async function loadSkill(){
  try{
    const ch = document.getElementById('sk-ch').value;
    const res = await mcpCall('tools/call', {name:'get_skill_playbook', arguments:{channel:ch}});
    const d = JSON.parse(res.result.content[0].text);
    document.getElementById('sk-body').value = d.content || '';
    document.getElementById('sk-ver').textContent = '当前版本: '+(d.version||'')+' ('+(d.source||'')+')';
  }catch(e){ alert(e.message); }
}
async function saveSkill(){
  try{
    const ch = document.getElementById('sk-ch').value;
    const res = await mcpCall('tools/call', {name:'update_skill_playbook', arguments:{
      channel:ch, content:document.getElementById('sk-body').value, note:document.getElementById('sk-note').value
    }});
    const d = JSON.parse(res.result.content[0].text);
    alert(d.message || JSON.stringify(d));
    loadSkill();
  }catch(e){ alert(e.message); }
}
async function renderCover(){
  try{
    const res = await mcpCall('tools/call', {name:'render_cover_svg', arguments:{
      title:document.getElementById('cv-title').value,
      subtitle:document.getElementById('cv-sub').value,
      label:document.getElementById('cv-label').value
    }});
    const d = JSON.parse(res.result.content[0].text);
    const box = document.getElementById('cover-preview'); box.style.display='block'; box.innerHTML = d.svg;
  }catch(e){ alert(e.message); }
}
async function genFreeImg(){
  try{
    const res = await mcpCall('tools/call', {name:'generate_image_ai', arguments:{
      prompt:document.getElementById('ai-prompt').value, image_size:'1024x576', provider:'free'
    }});
    const d = JSON.parse(res.result.content[0].text);
    const box = document.getElementById('ai-preview'); box.style.display='block';
    box.innerHTML = '<div class="sub" style="margin-bottom:8px">通道: '+d.provider+'</div><img src="'+d.image_url+'" alt="generated"/>';
  }catch(e){ alert(e.message); }
}
function exportSvgAsJpg(containerId, filename, w, h){
  const svg = document.querySelector('#'+containerId+' svg');
  if(!svg) return alert('请先生成预览');
  const blob = new Blob([new XMLSerializer().serializeToString(svg)], {type:'image/svg+xml;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = ()=>{
    const c = document.createElement('canvas'); c.width=w; c.height=h;
    const ctx = c.getContext('2d'); ctx.fillStyle='#F7F2EB'; ctx.fillRect(0,0,w,h);
    ctx.drawImage(img,0,0,w,h); URL.revokeObjectURL(url);
    const a = document.createElement('a'); a.download=filename; a.href=c.toDataURL('image/jpeg',0.93); a.click();
  };
  img.src = url;
}
async function loadQueue(){
  try{
    const res = await mcpCall('tools/call', {name:'list_draft_jobs', arguments:{limit:30}});
    const d = JSON.parse(res.result.content[0].text);
    const out = document.getElementById('queue-out');
    if(!d.jobs || !d.jobs.length){ out.innerHTML='<div class="card">暂无任务</div>'; return; }
    out.innerHTML = d.jobs.map(j=>
      '<div class="card"><span class="badge '+(j.status==='published'?'ok':'warn')+'">'+j.status+'</span> <small>'+j.channel+'</small><div style="font-weight:700;margin:6px 0">'+j.title+'</div><div class="sub">'+j.job_id+'</div></div>'
    ).join('');
  }catch(e){ alert(e.message); }
}

async function refreshOps(){
  try{
    const nr = await (await fetch('/api/ops/nodes', {headers:authHeaders()})).json();
    document.getElementById('ops-nodes').innerHTML = (nr.nodes||[]).length
      ? nr.nodes.map(n=>'<div class="card"><span class="badge '+(n.online?'ok':'warn')+'">'+(n.online?'在线':'离线')+'</span> <strong>'+n.node_id+'</strong><div class="sub">主机: '+(n.hostname||'-')+' · 出口IP: <code>'+(n.outbound_ip||'-')+'</code></div><div class="sub">上次心跳: '+n.last_seen_sec_ago+'秒前</div></div>').join('')
      : '<div class="card">暂无节点上线（余舟安装并启动 jiangwei-ops-agent 后会自动显示在此）</div>';
    const tr = await (await fetch('/api/ops/tasks?limit=15', {headers:authHeaders()})).json();
    document.getElementById('ops-tasks').innerHTML = (tr.tasks||[]).map(t=>
      '<div class="card" style="cursor:pointer" onclick="viewOpsTask(\''+t.task_id+'\')"><span class="badge '+(t.status==='done'?'ok':'warn')+'">'+t.status+'</span> <small>'+t.target_node+' · '+t.action+'</small><div style="font-weight:700;margin:6px 0">'+(t.note||t.task_id)+'</div><div class="sub">'+t.created_at+'</div></div>'
    ).join('') || '<div class="card">暂无运维任务</div>';
  }catch(e){ alert(e.message); }
}
async function quickOps(action, params){
  try{
    const node = document.getElementById('ops-node').value;
    const r = await (await fetch('/api/ops/enqueue', {method:'POST', headers:authHeaders(), body:JSON.stringify({target_node:node, action, params, note:'Web控制台下发: '+action})})).json();
    alert(r.ok ? '任务已入队: '+r.task_id : JSON.stringify(r));
    refreshOps();
  }catch(e){ alert(e.message); }
}
async function viewOpsTask(tid){
  try{
    const r = await (await fetch('/api/ops/tasks/'+tid, {headers:authHeaders()})).json();
    const pre = document.getElementById('ops-detail'); pre.style.display='block';
    pre.textContent = JSON.stringify(r.task, null, 2);
  }catch(e){ alert(e.message); }
}

function escHtml(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function capBadge(label, c){
  const st = (c && c.status) || 'unknown';
  const cls = st==='ok'?'ok':(st==='error'?'warn':'unk');
  const txt = st==='ok'?'正常':(st==='error'?'异常':'未知');
  return '<span class="badge '+cls+'" style="margin:2px 4px 2px 0">'+label+': '+txt+'</span>';
}
function statusBadge(st){
  const m = {
    published:['ok','已入草稿箱'], done:['ok','已完成'],
    ready_to_publish:['info','待推稿'], pending:['info','待领取'], queued:['info','待领取'],
    running:['info','执行中'], publishing:['info','推稿中'],
    failed:['warn','失败'], failed_manual:['warn','失败需处理'],
    uncertain_needs_verify:['warn','结果待核实']
  };
  const [cls, txt] = m[st] || ['unk', st||'未知'];
  return '<span class="badge '+cls+'">'+escHtml(txt)+'</span>';
}
function modelCell(planned, actual, fb){
  if(!planned && !actual && fb==null) return '<span class="sub">未上报</span>';
  const fbTxt = fb===1||fb===true ? ' <span class="badge warn">已回退</span>' : (fb===0||fb===false ? ' <span class="badge ok">未回退</span>' : '');
  return '<div>计划: '+escHtml(planned||'-')+'</div><div>实际: '+escHtml(actual||'-')+fbTxt+'</div>';
}
async function loadCockpit(){
  try{
    const r = await fetch('/api/cockpit/overview', {headers:authHeaders()});
    if(!r.ok) throw new Error('HTTP '+r.status+'（请先在右上角输入有效口令并点击连接）');
    const d = await r.json();
    document.getElementById('ck-updated').textContent = '数据刷新于: '+d.generated_at+'（全部来自线上 D1/KV 实时记录）';
    const al = document.getElementById('ck-alerts');
    if(d.alerts && d.alerts.length){
      al.innerHTML = '<div class="alert-box"><strong>需要我处理（'+d.alerts.length+'）</strong>'+d.alerts.map(a=>
        '<div style="margin-top:6px;font-size:13px">• <span class="badge warn">'+escHtml(a.type)+'</span> '+escHtml(a.message)+'</div>'
      ).join('')+'</div>';
    }else{
      al.innerHTML = '<div class="card" style="margin-bottom:12px"><span class="badge ok">无待办告警</span> 当前在线节点与任务队列暂无需要人工介入的异常。</div>';
    }
    document.getElementById('ck-nodes').innerHTML = (d.nodes||[]).map(n=>
      '<div class="card">' +
      '<div style="display:flex;justify-content:space-between;align-items:center"><strong>'+escHtml(n.display_name||n.node_id)+'</strong><span class="badge '+(n.online?'ok':'warn')+'">'+(n.online?'心跳在线':'心跳离线')+'</span></div>' +
      '<div class="sub" style="margin:6px 0">主机: '+escHtml(n.hostname||'-')+' · IP: <code>'+escHtml(n.outbound_ip||'-')+'</code></div>' +
      '<div class="sub" style="margin-bottom:8px">最近心跳: '+escHtml(n.last_seen_sec_ago)+' 秒前</div>' +
      '<div>'+capBadge('微信推稿', n.capabilities&&n.capabilities.wechat_draft)+capBadge('生图', n.capabilities&&n.capabilities.image_gen)+capBadge('模型引擎', n.capabilities&&n.capabilities.llm_engine)+'</div>' +
      '</div>'
    ).join('') || '<div class="card">暂无节点心跳记录</div>';
    const c = d.task_counts || {};
    document.getElementById('ck-stats').innerHTML = [
      ['待领取', c.queued||0], ['执行/推稿中', c.running||0], ['等待推稿', c.ready_to_publish||0],
      ['已入草稿箱', c.published||0], ['失败需处理', c.failed_manual||0], ['结果待核实', c.uncertain_needs_verify||0]
    ].map(([l,v])=>'<div class="stat"><div class="num">'+v+'</div><div class="lbl">'+l+'</div></div>').join('');

    const dtb = document.querySelector('#ck-drafts tbody');
    dtb.innerHTML = (d.draft_jobs||[]).map(j=>{
      let ops = '';
      if(j.lifecycle_status==='uncertain_needs_verify'){
        ops = '<button class="secondary" style="padding:4px 8px;font-size:12px;margin-bottom:4px" onclick="resolveDraft(\''+escHtml(j.job_id)+'\',\'confirm_published\')">确认已入箱</button><br/>'
            + '<button class="orange" style="padding:4px 8px;font-size:12px" onclick="resolveDraft(\''+escHtml(j.job_id)+'\',\'allow_retry\')">确认未入箱·重推</button>';
      } else if(j.lifecycle_status==='failed_manual'){
        ops = '<button class="secondary" style="padding:4px 8px;font-size:12px" onclick="resolveDraft(\''+escHtml(j.job_id)+'\',\'allow_retry\')">放回待推稿</button>';
      }
      return '<tr>' +
        '<td><code>'+escHtml(j.job_id)+'</code><div class="sub">'+escHtml(j.channel)+'</div></td>' +
        '<td><strong>'+escHtml(j.title)+'</strong></td>' +
        '<td>阶段: '+escHtml(j.content_stage||'-')+'<div class="sub">正文图: '+escHtml(j.inline_images_uploaded||0)+'/'+escHtml(j.inline_images_count||0)+'</div></td>' +
        '<td>'+statusBadge(j.lifecycle_status)+(j.media_id?'<div class="sub">media_id: '+escHtml(String(j.media_id).slice(0,16))+'…</div>':'')+(j.last_error_msg?'<div class="sub" style="color:#B42318">'+escHtml(j.last_error_msg)+'</div>':'')+'</td>' +
        '<td>'+modelCell(j.engine_planned, j.engine_actual, j.fallback_used)+'</td>' +
        '<td>'+ops+'</td></tr>';
    }).join('') || '<tr><td colspan="6" class="sub">暂无内容任务</td></tr>';

    const otb = document.querySelector('#ck-ops tbody');
    otb.innerHTML = (d.ops_tasks||[]).map(t=>
      '<tr>' +
      '<td><code>'+escHtml(t.task_id)+'</code></td>' +
      '<td><strong>'+escHtml(t.target_node)+'</strong><div class="sub">'+escHtml(t.action)+'</div></td>' +
      '<td>'+statusBadge(t.status)+'<div class="sub">重试: '+escHtml(t.attempt_count||0)+'/'+escHtml(t.max_attempts||3)+'</div></td>' +
      '<td class="sub">起: '+escHtml(t.started_at||'-')+'<br/>止: '+escHtml(t.finished_at||'-')+'</td>' +
      '<td>'+modelCell(t.engine_planned, t.engine_actual, t.fallback_used)+'</td>' +
      '<td class="sub" style="color:#B42318">'+escHtml(t.failure_reason||'-')+'</td>' +
      '</tr>'
    ).join('') || '<tr><td colspan="6" class="sub">暂无节点任务</td></tr>';
  }catch(e){ alert(e.message); }
}
async function resolveDraft(jobId, action){
  if(!confirm(action==='confirm_published' ? '确认已在微信草稿箱看到该文章，将其标为已入箱？' : '确认微信草稿箱里没有该文章，允许重新进入待推稿队列？')) return;
  try{
    const r = await fetch('/api/jobs/report-publish', {method:'POST', headers:authHeaders(), body:JSON.stringify({job_id:jobId, resolve_action:action})});
    const d = await r.json();
    alert(d.ok ? '状态已更新为: '+d.lifecycle_status : JSON.stringify(d));
    loadCockpit();
  }catch(e){ alert(e.message); }
}
async function recoverExpired(){
  try{
    const r = await fetch('/api/ops/tasks/recover-expired', {method:'POST', headers:authHeaders()});
    const d = await r.json();
    alert('超时租约回收完成：重入队列 '+(d.requeued||0)+' 条，转失败 '+(d.failed||0)+' 条');
    loadCockpit();
  }catch(e){ alert(e.message); }
}

</script>
</body>
</html>`;
}
