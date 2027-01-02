/** 聚合式崩溃接收端：POST /crash 去重计数；GET / HTML 面板；GET /api/summary JSON
 *  用法：PORT=9090 ROOT=./crash-store node scripts/crash-server.js
 *  [S-13] 默认只绑 127.0.0.1（HOST=0.0.0.0 显式开放）；可选 CRASH_TOKEN 保护全部接口
 *  （POST 与 GET /、/api/summary、/detail/<key> 均须携带：Bearer 头或 ?token= 查询串，timingSafeEqual 比较）；
 *  CRASH_MAX_GROUPS 可调整最大分组数（默认 2000，最小 10），超限按最旧 last||first 淘汰并清理对应明细文件；
 *  CORS * 已移除（面板同源使用，Electron 上报不受 CORS 约束） */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readRequestBody } = require('./http-body-lib.js');
const PORT = Number(process.env.PORT || 9090);
const HOST = process.env.HOST || '127.0.0.1';
const CRASH_TOKEN = process.env.CRASH_TOKEN || '';
const ROOT = path.resolve(process.env.ROOT || './crash-store');
const envMaxGroups = Number(process.env.CRASH_MAX_GROUPS);
const MAX_GROUPS = Number.isFinite(envMaxGroups) && envMaxGroups > 0 ? Math.max(10, Math.floor(envMaxGroups)) : 2000;
fs.mkdirSync(ROOT, { recursive: true });
const IDX = path.join(ROOT, 'index.json');
let groups = {};
try { const g = JSON.parse(fs.readFileSync(IDX, 'utf8')); if (g && typeof g === 'object' && !Array.isArray(g)) groups = g; } catch {}
const save = () => {
  const tmp = IDX + '.tmp-' + process.pid;
  try { fs.writeFileSync(tmp, JSON.stringify(groups)); fs.renameSync(tmp, IDX); }
  catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeEq = s => {
  if (typeof s !== 'string') return false;
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(s).digest(), crypto.createHash('sha256').update(CRASH_TOKEN).digest());
};
function isAuthed(req) {
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const q = new URL(req.url, 'http://x').searchParams.get('token') || '';
  return safeEq(bearer) || safeEq(q);
}
const GROUP_FILE_RE = /^crash-[0-9a-f]+\.json$/;
function evictOldestIfNeeded() {
  const keys = Object.keys(groups);
  if (keys.length < MAX_GROUPS) return;
  const excess = keys.length - MAX_GROUPS + 1;
  const sorted = keys.slice().sort((a, b) => {
    const ga = groups[a] || {}, gb = groups[b] || {};
    const ta = String(ga.last || ga.first || ''), tb = String(gb.last || gb.first || '');
    if (ta !== tb) return ta < tb ? -1 : 1;
    const fa = String(ga.first || ''), fb = String(gb.first || '');
    if (fa !== fb) return fa < fb ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  for (const k of sorted.slice(0, excess)) {
    const g = groups[k];
    delete groups[k];
    if (g && typeof g.file === 'string' && GROUP_FILE_RE.test(g.file)) {
      try { fs.unlinkSync(path.join(ROOT, g.file)); } catch {}
    }
  }
}
async function handleRequest(req, res) {
  const end = (code, type, body) => { if (!res.writableEnded) { res.writeHead(code, { 'Content-Type': type }); res.end(body); } };
  const endJson = (code, obj) => end(code, 'application/json; charset=utf-8', JSON.stringify(obj));
  /* [UC-110] CRASH_TOKEN 非空时保护全部路由（含 GET /、/api/summary、/detail/<key>） */
  if (CRASH_TOKEN && !isAuthed(req)) return end(403, 'application/json', '{"ok":false,"error":"bad token"}');
  if (req.method === 'POST' && req.url.split('?')[0] === '/crash') {
    let raw;
    try { raw = await readRequestBody(req, 2e6, 15000); }
    catch (e) {
      const code = e && (e.statusCode === 413 || e.statusCode === 408) ? e.statusCode : 400;
      return endJson(code, code === 400 ? { ok: false } : { ok: false, error: (e && e.message) || 'request body error' });
    }
    let j;
    try { j = JSON.parse(raw.toString('utf8') || '{}'); } catch { return end(400, 'application/json', '{"ok":false}'); }
    if (!j || typeof j !== 'object') return end(400, 'application/json', '{"ok":false}');
    try {
      const key = crypto.createHash('sha256').update((j.kind || '?') + '|' + ((j.detail && j.detail.message) || '') + '|' + (j.version || '')).digest('hex').slice(0, 16);
      if (!groups[key]) {
        evictOldestIfNeeded();
        const file = `crash-${key}.json`;
        fs.writeFileSync(path.join(ROOT, file), JSON.stringify(j, null, 2));
        groups[key] = { key, file, count: 0, first: j.time, last: j.time, kind: j.kind, version: j.version, platform: j.platform, message: (j.detail && j.detail.message) || '' };
      }
      groups[key].count++;
      groups[key].last = j.time || groups[key].last;
      save();
      console.log('[crash-server]', key, groups[key].kind, 'x' + groups[key].count);
      return end(200, 'application/json', '{"ok":true}');
    } catch { return end(400, 'application/json', '{"ok":false}'); }
  }
  if (req.method === 'GET' && req.url.split('?')[0] === '/api/summary')
    return end(200, 'application/json', JSON.stringify(Object.values(groups).sort((a, b) => b.count - a.count)));
  if (req.method === 'GET' && req.url.split('?')[0] === '/') {
    const rows = Object.values(groups).sort((a, b) => b.count - a.count).map(g => `
      <tr><td>${esc(g.kind)}</td><td>${esc(g.version || '')}</td><td><b>${g.count}</b></td>
      <td>${esc(g.message).slice(0, 80)}</td><td>${esc(g.platform || '')}</td>
      <td class="mono">${esc(g.last)}</td><td><a href="/detail/${g.key}">detail</a></td></tr>`).join('');
    return end(200, 'text/html; charset=utf-8', `<!DOCTYPE html><html><head><meta charset="utf-8"><title>LSM Crash Aggregation</title><style>
body{font-family:Consolas,monospace;background:#0b0d13;color:#e8ebf4;padding:20px}table{border-collapse:collapse;width:100%;font-size:12.5px}
th,td{padding:6px 10px;border-bottom:1px solid #232a3a;text-align:left}th{color:#6b7488}a{color:#5b8cff}
.mono{color:#6b7488;font-size:11px}</style></head><body><h2>⚡ LSM 崩溃聚合（${Object.keys(groups).length} 组）</h2>
<table><tr><th>kind</th><th>version</th><th>count</th><th>message</th><th>platform</th><th>last</th><th></th></tr>${rows || '<tr><td colspan="7" style="color:#6b7488">暂无数据</td></tr>'}</table>
<script>setTimeout(()=>location.reload(),10000)</script></body></html>`);
  }
  const dm = /^\/detail\/([0-9a-f]+)$/.exec(req.url.split('?')[0]);
  if (dm && req.method === 'GET' && groups[dm[1]] && GROUP_FILE_RE.test(String(groups[dm[1]].file || ''))) {
    let detail = {};
    try { detail = JSON.parse(fs.readFileSync(path.join(ROOT, groups[dm[1]].file), 'utf8')); } catch {}
    return end(200, 'application/json', JSON.stringify(detail, null, 2));
  }
  end(404, 'application/json', '{"ok":false}');
}
http.createServer((req, res) => {
  req.on('error', () => {});
  handleRequest(req, res).catch(() => { try { if (!res.writableEnded) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"ok":false}'); } } catch {} });
}).listen(PORT, HOST, function () {
  const p = (this.address() && this.address().port) || PORT;
  console.log(`[crash-server] http://${HOST}:${p}  root=${ROOT}${CRASH_TOKEN ? '  token=***' : ''}`);
});
