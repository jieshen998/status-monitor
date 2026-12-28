'use strict';
/*
 * 站点/渠道状态监控页 — 单文件 Node.js，无第三方依赖。
 * 只做公开 HTTP GET 健康检查，不携带任何密钥。
 * 监听 0.0.0.0:$PORT（默认 3000），适配 DeployVera 免费档。
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const CHECK_INTERVAL_MS = 5 * 60 * 1000; // 每 5 分钟
const TIMEOUT_MS = 20000; // 单个目标总时限（含读响应体）
const DATA_FILE = process.env.DATA_FILE || '/tmp/status-history.json';
const DAY_MS = 24 * 60 * 60 * 1000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const AUTH_ENABLED = ADMIN_PASSWORD.length > 0;
const SESSION_TTL_MS = 7 * DAY_MS;
// 签名密钥由 ADMIN_PASSWORD 派生，不硬编码
const SIGN_KEY = AUTH_ENABLED ? crypto.createHash('sha256').update('status-monitor:'+ADMIN_PASSWORD).digest() : null;
function makeToken(){const exp=Date.now()+SESSION_TTL_MS;const payload=Buffer.from(JSON.stringify({exp})).toString('base64url');const sig=crypto.createHmac('sha256',SIGN_KEY).update(payload).digest('base64url');return payload+'.'+sig;}
function verifyToken(tok){if(!AUTH_ENABLED||!tok)return false;const i=tok.lastIndexOf('.');if(i<0)return false;const payload=tok.slice(0,i),sig=tok.slice(i+1);const expSig=crypto.createHmac('sha256',SIGN_KEY).update(payload).digest('base64url');const a=Buffer.from(sig),b=Buffer.from(expSig);if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return false;try{return JSON.parse(Buffer.from(payload,'base64url').toString()).exp>Date.now();}catch(_){return false;}}
function parseCookies(req){const o={};(req.headers.cookie||'').split(';').forEach(c=>{const i=c.indexOf('=');if(i>0)o[c.slice(0,i).trim()]=decodeURIComponent(c.slice(i+1).trim());});return o;}
function isAuthed(req){return !AUTH_ENABLED||verifyToken(parseCookies(req).session);}
function passwordOk(pw){const a=crypto.createHash('sha256').update(String(pw||'')).digest();const b=crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();return crypto.timingSafeEqual(a,b);}
function readBody(req){return new Promise((resolve)=>{let d='';req.on('data',c=>{d+=c;if(d.length>8192)req.destroy();});req.on('end',()=>resolve(d));req.on('error',()=>resolve(''));});}


// aliveStatuses: 返回这些状态码即视为活着（默认 200-399）
const TARGETS = [
  { id: 'shiguangji', name: '拾光集', url: 'https://jieshen.alwaysdata.net/' },
  { id: 'chat-pwa', name: '聊天 PWA', url: 'https://jieshen.alwaysdata.net/chat/' },
  { id: 'prisma-drive', name: 'Prisma 云盘', url: 'https://v4zgqmpf75e139480ryw2lfy.ewr.prisma.build/' },
  // 无 Key 请求 /v1/models 返回 401，说明 API 服务活着
  { id: 'chatanywhere', name: 'ChatAnywhere API', url: 'https://api.chatanywhere.tech/v1/models', aliveStatuses: [200, 401, 403] },
  { id: 'docode', name: 'DoCode', url: 'https://docode.cc/' },
  { id: 'panda', name: '熊猫 API', url: 'https://api520.pro/' },
];

// state[id] = { ok, statusCode, ms, checkedAt, error, history: [{t, ok}] }
const state = {};
for (const t of TARGETS) {
  state[t.id] = { ok: null, statusCode: null, ms: null, checkedAt: null, error: null, history: [] };
}
let lastRunAt = null;
let checking = false;

function loadHistory() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const data = JSON.parse(raw);
    const cutoff = Date.now() - DAY_MS;
    for (const t of TARGETS) {
      const h = data && data[t.id];
      if (Array.isArray(h)) {
        state[t.id].history = h.filter((e) => e && typeof e.t === 'number' && e.t >= cutoff);
      }
    }
  } catch (_) { /* 文件不存在或损坏：从空开始，重启可丢 */ }
}

function saveHistory() {
  try {
    const out = {};
    for (const t of TARGETS) out[t.id] = state[t.id].history;
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, DATA_FILE);
  } catch (_) { /* /tmp 不可写时仅内存保留 */ }
}

function isAlive(target, statusCode) {
  if (target.aliveStatuses) return target.aliveStatuses.includes(statusCode);
  return statusCode >= 200 && statusCode < 400;
}

function checkOne(target) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const deadline = setTimeout(() => {
      if (req) req.destroy(new Error('请求超时'));
      finish({ ok: false, statusCode: null, error: '请求超时' });
    }, TIMEOUT_MS);
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      resolve({ ...result, ms: Date.now() - started, checkedAt: Date.now() });
    };
    let req;
    try {
      const u = new URL(target.url);
      const lib = u.protocol === 'http:' ? http : https;
      req = lib.request(
        {
          method: 'GET',
          hostname: u.hostname,
          port: u.port || (u.protocol === 'http:' ? 80 : 443),
          path: u.pathname + u.search,
          headers: { 'User-Agent': 'status-monitor/1.0', Accept: '*/*' },
          timeout: TIMEOUT_MS,
        },
        (res) => {
          res.resume(); // 丢弃响应体
          res.on('end', () =>
            finish({ ok: isAlive(target, res.statusCode), statusCode: res.statusCode, error: null })
          );
          res.on('error', (e) => finish({ ok: false, statusCode: res.statusCode || null, error: String(e.message || e) }));
        }
      );
    } catch (e) {
      finish({ ok: false, statusCode: null, error: String(e.message || e) });
      return;
    }
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', (e) => finish({ ok: false, statusCode: null, error: String(e.message || e) }));
    req.end();
  });
}

async function runChecks() {
  if (checking) {
    // 已有检测在跑：等它完成，手动按钮也能拿到最新结果
    while (checking) await new Promise((r) => setTimeout(r, 250));
    return;
  }
  checking = true;
  try {
    const results = await Promise.all(TARGETS.map((t) => checkOne(t)));
    const cutoff = Date.now() - DAY_MS;
    TARGETS.forEach((t, i) => {
      const r = results[i];
      const s = state[t.id];
      s.ok = r.ok;
      s.statusCode = r.statusCode;
      s.ms = r.ms;
      s.checkedAt = r.checkedAt;
      s.error = r.error;
      s.history.push({ t: r.checkedAt, ok: r.ok });
      s.history = s.history.filter((e) => e.t >= cutoff);
    });
    lastRunAt = Date.now();
    saveHistory();
  } finally {
    checking = false;
  }
}

function availability(history) {
  if (!history.length) return null;
  const okCount = history.filter((e) => e.ok).length;
  return Math.round((okCount / history.length) * 1000) / 10; // 一位小数
}

function statusPayload() {
  return {
    generatedAt: new Date().toISOString(),
    lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null,
    intervalMinutes: CHECK_INTERVAL_MS / 60000,
    checking,
    targets: TARGETS.map((t) => {
      const s = state[t.id];
      return {
        id: t.id,
        name: t.name,
        url: t.url,
        ok: s.ok,
        statusCode: s.statusCode,
        ms: s.ms,
        checkedAt: s.checkedAt ? new Date(s.checkedAt).toISOString() : null,
        error: s.error,
        availability24h: availability(s.history),
        checks24h: s.history.length,
      };
    }),
  };
}

const CSS = `
  :root{color-scheme:light dark;--bg:#f4f6fb;--card:#fff;--text:#171a21;--muted:#6b7280;--line:#e5e8f0;--ok:#22a55b;--bad:#e5484d;--accent:#4f6df5;--accent2:#8b5cf6}
  @media(prefers-color-scheme:dark){:root{--bg:#101218;--card:#1a1d27;--text:#eef0f6;--muted:#9aa3b2;--line:#2a2e3d}}
  *{box-sizing:border-box}body{margin:0;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--text)}
  .grad{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff}
  button{font-size:15px;padding:10px 18px;border:0;border-radius:12px;cursor:pointer}
  button:disabled{opacity:.55}
  .muted{color:var(--muted);font-size:13px}
`;
const LOGIN_PAGE = (error) => `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>登录 · 站点状态监控</title><style>${CSS}
  body{min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:20px;
    background:radial-gradient(600px 300px at 20% 0%,rgba(79,109,245,.25),transparent),radial-gradient(600px 300px at 90% 100%,rgba(139,92,246,.25),transparent),var(--bg)}
  .box{width:100%;max-width:360px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:32px 26px;box-shadow:0 12px 40px rgba(0,0,0,.12)}
  .logo{width:52px;height:52px;border-radius:16px;display:flex;align-items:center;justify-content:center;font-size:26px;margin-bottom:16px}
  h1{font-size:21px;margin:0 0 6px}p{margin:0 0 20px}
  label{font-size:13px;color:var(--muted);display:block;margin-bottom:8px}
  input{width:100%;font-size:16px;padding:13px 14px;border:1px solid var(--line);border-radius:12px;background:var(--bg);color:var(--text);outline:none}
  input:focus{border-color:var(--accent)}
  button{width:100%;margin-top:16px;padding:13px;font-weight:600}
  .err{background:rgba(229,72,77,.12);color:var(--bad);border-radius:10px;padding:10px 12px;font-size:14px;margin-bottom:14px}
</style></head><body>
<form class="box" method="POST" action="/login">
  <div class="logo grad">📡</div>
  <h1>站点状态监控</h1>
  <p class="muted">输入密码查看监控面板</p>
  ${error ? '<div class="err">密码不对，再试一次</div>' : ''}
  <label for="pw">密码</label>
  <input id="pw" name="password" type="password" autocomplete="current-password" autofocus required>
  <button class="grad" type="submit">登录</button>
</form></body></html>`;

const PAGE = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>站点状态监控</title><style>${CSS}
  .hero{padding:28px 20px 44px;border-radius:0 0 24px 24px}
  .hero .wrap{max-width:760px;margin:0 auto}
  h1{font-size:24px;margin:0 0 6px}.hero .sub{opacity:.85;font-size:14px}
  .summary{display:flex;gap:12px;margin-top:18px;flex-wrap:wrap}
  .stat{background:rgba(255,255,255,.16);border-radius:14px;padding:12px 16px;min-width:104px}
  .stat b{font-size:22px;display:block}.stat span{font-size:12px;opacity:.85}
  .wrap{max-width:760px;margin:0 auto;padding:0 16px}
  .bar{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:-22px 0 14px;flex-wrap:wrap}
  .bar .actions{display:flex;gap:8px}
  .btn-check{box-shadow:0 6px 18px rgba(79,109,245,.35);font-weight:600}
  .btn-ghost{background:var(--card);color:var(--muted);border:1px solid var(--line)}
  .grid{display:grid;grid-template-columns:1fr;gap:12px}
  @media(min-width:640px){.grid{grid-template-columns:1fr 1fr}}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;box-shadow:0 2px 10px rgba(0,0,0,.05)}
  .top{display:flex;align-items:center;gap:10px}
  .dot{width:12px;height:12px;border-radius:50%;background:#b6bcc9;flex:none;position:relative}
  .dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}
  .dot.ok::after{content:'';position:absolute;inset:-5px;border-radius:50%;border:2px solid var(--ok);opacity:.5;animation:pulse 2s infinite}
  @keyframes pulse{0%{transform:scale(.6);opacity:.6}100%{transform:scale(1.25);opacity:0}}
  .name{font-size:16px;font-weight:600;flex:1;word-break:break-all}
  .name a{color:inherit;text-decoration:none}
  .badge{font-size:12px;padding:3px 10px;border-radius:999px;background:rgba(34,165,91,.13);color:var(--ok);font-weight:600}
  .badge.bad{background:rgba(229,72,77,.13);color:var(--bad)}
  .badge.wait{background:var(--line);color:var(--muted)}
  .meta{font-size:13px;color:var(--muted);margin-top:10px;line-height:1.7;word-break:break-all}
  .avail{display:flex;align-items:center;gap:10px;margin-top:10px;font-size:13px;color:var(--muted)}
  .track{flex:1;height:8px;border-radius:99px;background:var(--line);overflow:hidden}
  .fill{height:100%;border-radius:99px;background:linear-gradient(90deg,var(--accent),var(--accent2))}
  .foot{padding:22px 4px 36px;text-align:center}
</style></head><body>
<header class="hero grad"><div class="wrap">
  <h1>📡 站点状态监控</h1>
  <div class="sub">每 5 分钟自动检测 · 24 小时运行</div>
  <div class="summary">
    <div class="stat"><b id="okNum">–</b><span>正常</span></div>
    <div class="stat"><b id="totalNum">–</b><span>监控目标</span></div>
    <div class="stat"><b id="avgAvail">–</b><span>近24h平均可用率</span></div>
  </div>
</div></header>
<div class="wrap">
  <div class="bar"><span class="muted" id="lastRun">加载中…</span>
    <span class="actions"><button class="btn-check grad" id="checkBtn" type="button">立即检测</button>
    ${AUTH_ENABLED ? '<form method="POST" action="/logout" style="margin:0"><button class="btn-ghost" type="submit">退出</button></form>' : ''}</span>
  </div>
  <div class="grid" id="list"></div>
  <div class="foot muted" id="foot">可用率为近 24 小时检测成功比例，服务重启后重新累计。</div>
</div>
<script>
function fmtTime(iso){if(!iso)return '尚未检测';return new Date(iso).toLocaleString('zh-CN',{hour12:false});}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function render(data){
  var ok=data.targets.filter(function(t){return t.ok===true;}).length;
  document.getElementById('okNum').textContent=ok;
  document.getElementById('totalNum').textContent=data.targets.length;
  var av=data.targets.map(function(t){return t.availability24h;}).filter(function(v){return v!==null;});
  document.getElementById('avgAvail').textContent=av.length?(Math.round(av.reduce(function(a,b){return a+b;},0)/av.length*10)/10+'%'):'–';
  document.getElementById('lastRun').textContent='最近检测：'+fmtTime(data.lastRunAt);
  document.getElementById('foot').textContent='更新于 '+fmtTime(data.generatedAt)+' · 可用率为近 24 小时检测成功比例，服务重启后重新累计。';
  document.getElementById('list').innerHTML=data.targets.map(function(t){
    var dot=t.ok===null?'':(t.ok?' ok':' bad');
    var badge=t.ok===null?'<span class="badge wait">等待检测</span>':(t.ok?'<span class="badge">正常</span>':'<span class="badge bad">异常</span>');
    var avail=t.availability24h===null?'—':t.availability24h+'%（'+t.checks24h+' 次）';
    var pct=t.availability24h===null?0:t.availability24h;
    return '<div class="card"><div class="top"><div class="dot'+dot+'"></div>'+
      '<div class="name"><a href="'+esc(t.url)+'" target="_blank" rel="noopener noreferrer">'+esc(t.name)+'</a></div>'+badge+'</div>'+
      '<div class="meta">'+esc(t.url)+'<br>响应 '+(t.ms===null?'—':t.ms+' ms')+' · 状态码 '+(t.statusCode===null?'—':t.statusCode)+
      '<br>检测时间 '+fmtTime(t.checkedAt)+(t.error?'<br>错误：'+esc(t.error):'')+'</div>'+
      '<div class="avail"><span>近24h</span><div class="track"><div class="fill" style="width:'+pct+'%"></div></div><span>'+avail+'</span></div></div>';
  }).join('');
}
function load(){return fetch('/api/status').then(function(r){if(r.status===401){location.href='/login';throw 0;}return r.json();}).then(render).catch(function(){});}
document.getElementById('checkBtn').addEventListener('click',function(){
  var btn=this;btn.disabled=true;btn.textContent='检测中…';
  fetch('/api/check',{method:'POST'}).then(function(r){return r.json();}).then(render).catch(function(){})
  .then(function(){btn.disabled=false;btn.textContent='立即检测';});
});
load();setInterval(load,60000);
</script></body></html>`;


function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, code, html, extra) {
  res.writeHead(code, Object.assign({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }, extra || {}));
  res.end(html);
}
function redirect(res, to, extra) {
  res.writeHead(302, Object.assign({ Location: to, 'Cache-Control': 'no-store' }, extra || {}));
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true, uptimeSeconds: Math.round(process.uptime()), lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null });
    } else if (req.method === 'GET' && url.pathname === '/login') {
      if (isAuthed(req)) redirect(res, '/');
      else sendHtml(res, 200, LOGIN_PAGE(false));
    } else if (req.method === 'POST' && url.pathname === '/login') {
      const body = await readBody(req);
      const pw = new URLSearchParams(body).get('password') || '';
      if (AUTH_ENABLED && passwordOk(pw)) {
        const secure = (req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : '';
        redirect(res, '/', { 'Set-Cookie': 'session=' + makeToken() + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL_MS/1000) + secure });
      } else {
        sendHtml(res, 401, LOGIN_PAGE(true));
      }
    } else if (req.method === 'POST' && url.pathname === '/logout') {
      redirect(res, '/login', { 'Set-Cookie': 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
    } else if (req.method === 'GET' && url.pathname === '/') {
      if (!isAuthed(req)) redirect(res, '/login');
      else sendHtml(res, 200, PAGE);
    } else if (req.method === 'GET' && url.pathname === '/api/status') {
      if (!isAuthed(req)) sendJson(res, 401, { ok: false, error: 'unauthorized' });
      else sendJson(res, 200, statusPayload());
    } else if (req.method === 'POST' && url.pathname === '/api/check') {
      if (!isAuthed(req)) sendJson(res, 401, { ok: false, error: 'unauthorized' });
      else { await runChecks(); sendJson(res, 200, statusPayload()); }
    } else {
      sendJson(res, 404, { ok: false, error: 'not found' });
    }
  } catch (e) {
    sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
  }
});

loadHistory();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`status-monitor listening on 0.0.0.0:${PORT} auth=${AUTH_ENABLED ? 'on' : 'off'}`);
  runChecks(); // 启动后立即检测一次
  setInterval(runChecks, CHECK_INTERVAL_MS);
});
