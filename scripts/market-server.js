#!/usr/bin/env node
/** [v8] 插件市场服务端示例：目录/发布/最新版本比较/静态托管。零依赖。
 *  用法：PORT=9311 ROOT=./market-store MARKET_TOKEN=xxx node scripts/market-server.js
 *  发布：POST /publish {token, manifest, distBase64}——服务端校验 sha256 并改写 dist.url 为托管地址 */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');
const PORT = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 9311;   /* [B11/SOL-104] 支持 PORT=0 */
let boundPort = PORT;
const ROOT = path.resolve(process.env.ROOT || './market-store');
const TOKEN = process.env.MARKET_TOKEN;
if (!TOKEN) { console.error('[market] MARKET_TOKEN env var is required'); process.exit(1); }
fs.mkdirSync(path.join(ROOT, 'store'), { recursive: true });
const IDX = path.join(ROOT, 'index.json');
let index = (() => { try { return JSON.parse(fs.readFileSync(IDX, 'utf8')); } catch { return { plugins: {} }; } })();
const { appendEntry, verifyChain, verifyRotationAuth, entryHash } = require('./trust-lib.js');
const { namespaceOf, canPublish, quotaOk } = require('./market-owners-lib.js');
const { normalizePluginMeta } = require('./plugin-manifest-lib.js');
const { readRequestBody } = require('./http-body-lib.js');   /* [UC-045] 统一 Buffer 收包 + 超限 413 JSON */
const LOG_JSON = path.join(ROOT, 'log.json');
const LOG_TAIL = path.join(ROOT, 'log-tail.ndjson');
/* [UC-108] 启动加载快照并回放增量段（按 hash 去重 + O(1) 逐条衔接校验），随后只做一次全量验链 */
let chain = (() => {
  try { return JSON.parse(fs.readFileSync(LOG_JSON, 'utf8')); } catch { return []; }
})();
let chainValid = verifyChain(chain);
let chainTailDirtyAtStart = false;
(() => {
  let rawTail = '';
  try { rawTail = fs.readFileSync(LOG_TAIL, 'utf8'); } catch { return; }
  if (!rawTail.trim()) return;
  const known = new Set(chain.map(e => e && e.hash).filter(Boolean));
  let added = 0;
  for (const line of rawTail.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (!e || !e.hash || known.has(e.hash)) continue;
      const prev = chain.length ? chain[chain.length - 1].hash : '';
      if (e.prev === prev && entryHash(prev, e) === e.hash) {
        chain.push(e); known.add(e.hash); added++;
      }
    } catch {}
  }
  if (added > 0) chainTailDirtyAtStart = true;
})();
const WITNESS = process.env.MARKET_WITNESS || '';    /* 见证节点 URL（可选） */
let keys = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'keys.json'), 'utf8')); } catch { return { revoked: [] }; } })();
let stats = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'stats.json'), 'utf8')); } catch { return {}; } })();
const loadObj = (f) => { try { const v = JSON.parse(fs.readFileSync(f, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? Object.assign(Object.create(null), v) : Object.create(null); } catch { return Object.create(null); } };
let owners = loadObj(path.join(ROOT, 'owners.json'));
let quota = loadObj(path.join(ROOT, 'quota.json'));
const trackHits = new Map();   /* [B02] /track 每 IP 每分钟限流 */
const RATE_COOLDOWN_MS = 86400000;   /* 同插件同 device 24h 冷却 */
const RATE_WINDOW_MAX_DEVICES = 50000;   /* 单插件冷却表有界保护（超限拒绝新 device） */
let rateWindow = (() => {   /* [Q-02] 顶层窗口表；[UC-107] 启动即剔除超 24h 过期时间戳并限单插件键数 */
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'rate-window.json'), 'utf8'));
    const out = Object.create(null), nowTs = Date.now();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [name, rec] of Object.entries(raw)) {
        if (!rec || typeof rec !== 'object') continue;
        const keep = Object.entries(rec).filter(([, ts]) => Number.isFinite(Number(ts)) && nowTs - Number(ts) < RATE_COOLDOWN_MS)
          .sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, RATE_WINDOW_MAX_DEVICES);
        if (keep.length) out[name] = Object.fromEntries(keep);
      }
    }
    return out;
  } catch { return Object.create(null); }
})();
/* [N26] 评分 IP 限流（1h/60 次）：原仅按客户端自报 device 24h 冷却，可换 device 绕过与刷量。
   计数持久化到 rate-hits.json（原子写），重启不重置窗口；仅存 IP+时间+次数，超过 1h 自动失效清理 */
const RATE_HITS_FILE = path.join(ROOT, 'rate-hits.json');
const rateHits = (() => {
  const m = new Map();
  try {
    const o = JSON.parse(fs.readFileSync(RATE_HITS_FILE, 'utf8')) || {};
    const nowTs = Date.now();
    for (const [ip, v] of Object.entries(o)) if (v && nowTs - +v.ts <= 3600000 && +v.n > 0) m.set(ip, { ts: +v.ts, n: +v.n });
  } catch {}
  return m;
})();
/* [S-19] 常时比较（长度先行，长度差即时拒绝不构成时序侧信道） */
/* [RI-9] 令牌比较摘要化：长度前置比较泄漏令牌长度——sha256 后定长 32B，timingSafeEqual 不再依赖长度相等 */
const tokenOk = s => typeof s === 'string' && crypto.timingSafeEqual(
  crypto.createHash('sha256').update(s).digest(),
  crypto.createHash('sha256').update(TOKEN ?? '').digest());
let ratings = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'ratings.json'), 'utf8')); } catch { return {}; } })();
/* [F-16] 原子写（tmp+rename）：透明日志 log.json 是市场信任根，中断/并发写损坏即信任链断裂；
   [SYS-P2-2] keys/stats/ratings/index/owners/quota 同为状态/信任面，一并收编。
   [UC-107] 非安全关键的评分/冷却/下载统计/普通 IP 计数改 150ms 脏标记合并原子落盘；
   信任与安全关键写（log.json、keys.json、owners/quota、index.json）仍保持请求内立即原子写。 */
const atomicWrite = (f, data) => { const tmp = f + '.tmp-' + process.pid + '-' + Date.now(); try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, f); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; } };
const MARKET_WRITE_DELAY_MS = 150;
const marketDirty = { stats: false, ratings: false, rateWindow: false, rateHits: false };
let marketWriteTimer = null;
const saveStatsNow = () => { try { atomicWrite(path.join(ROOT, 'stats.json'), JSON.stringify(stats)); } catch (e) { console.warn('[market] stats 写入失败：', e.message); } };
const saveRatingsNow = () => { try { atomicWrite(path.join(ROOT, 'ratings.json'), JSON.stringify(ratings)); } catch (e) { console.warn('[market] ratings 写入失败：', e.message); } };
const saveRateWindowNow = () => { try { atomicWrite(path.join(ROOT, 'rate-window.json'), JSON.stringify(rateWindow)); } catch (e) { console.warn('[market] rate-window 写入失败：', e.message); } };
const saveRateHitsNow = () => { try { atomicWrite(RATE_HITS_FILE, JSON.stringify(Object.fromEntries(rateHits))); } catch (e) { console.warn('[market] rate-hits 写入失败：', e.message); } };
function flushMarketWrites() {
  if (marketWriteTimer) { clearTimeout(marketWriteTimer); marketWriteTimer = null; }
  if (marketDirty.stats) { marketDirty.stats = false; saveStatsNow(); }
  if (marketDirty.ratings) { marketDirty.ratings = false; saveRatingsNow(); }
  if (marketDirty.rateWindow) { marketDirty.rateWindow = false; saveRateWindowNow(); }
  if (marketDirty.rateHits) { marketDirty.rateHits = false; saveRateHitsNow(); }
  try { flushChainLog(); } catch (e) { console.warn('[market] log 快照合并失败：', e.message); }
}
function scheduleMarketWrite(kind) {
  if (!Object.prototype.hasOwnProperty.call(marketDirty, kind)) return;
  marketDirty[kind] = true;
  if (!marketWriteTimer) {
    marketWriteTimer = setTimeout(flushMarketWrites, MARKET_WRITE_DELAY_MS);
    if (typeof marketWriteTimer.unref === 'function') marketWriteTimer.unref();
  }
}
/* [UC-108] 验链结果缓存工厂：供独立缓存测试与外部复用（保留引用/长度/末位 hash 失效语义） */
function createChainVerifierCache(verifyFn) {
  const cache = { ref: null, len: -1, lastHash: null, valid: false };
  return ch => {
    const arr = Array.isArray(ch) ? ch : [];
    const lastHash = arr.length ? String((arr[arr.length - 1] || {}).hash || '') : '';
    if (arr !== cache.ref || arr.length !== cache.len || lastHash !== cache.lastHash) {
      cache.ref = arr; cache.len = arr.length; cache.lastHash = lastHash;
      cache.valid = !!verifyFn(arr);
    }
    return cache.valid;
  };
}
/* [UC-108] 链追加改为 O(1) 单条衔接/hash 校验 + 增量段 append + 1s 去抖快照合并，避免每次发布/轮换全量重写 log.json 与全量重算链 */
let chainCompactTimer = null;
let chainTailDirty = chainTailDirtyAtStart;
function compactChainLog() {
  if (chainCompactTimer) { clearTimeout(chainCompactTimer); chainCompactTimer = null; }
  if (!chainTailDirty) return;
  atomicWrite(LOG_JSON, JSON.stringify(chain));   /* [F-16] 仅快照合并时原子重写 */
  fs.writeFileSync(LOG_TAIL, '', 'utf8');
  chainTailDirty = false;
}
function flushChainLog() { compactChainLog(); }
function scheduleChainCompact() {
  if (!chainCompactTimer) {
    chainCompactTimer = setTimeout(() => { try { compactChainLog(); } catch (e) { console.warn('[market] log.json 合并落盘失败：', e.message); } }, 1000);
    if (typeof chainCompactTimer.unref === 'function') chainCompactTimer.unref();
  }
}
function appendChainEntry(raw) {
  const prev = chain.length ? chain[chain.length - 1].hash : '';
  const prevLen = chain.length;
  appendEntry(chain, raw);
  const e = chain[chain.length - 1];
  const stepOk = e && e.prev === prev && entryHash(prev, e) === e.hash && chain.length === prevLen + 1;
  try { fs.appendFileSync(LOG_TAIL, JSON.stringify(e) + '\n', 'utf8'); }
  catch (err) { chain.pop(); chainValid = false; throw err; }
  chainValid = chainValid && !!stepOk;
  chainTailDirty = true;
  scheduleChainCompact();
  return e;
}
if (chainTailDirty) compactChainLog();
let ratingsVer = 0, ratingCacheVer = -1;
const ratingCache = new Map();
function cachedRating(n) {
  if (ratingsVer !== ratingCacheVer) { ratingCache.clear(); ratingCacheVer = ratingsVer; }
  if (ratingCache.has(n)) return ratingCache.get(n);
  const rs = Object.values(ratings[n] || {});
  const v = rs.length ? { avg: (rs.reduce((a, b) => a + b, 0) / rs.length).toFixed(1), n: rs.length } : null;
  ratingCache.set(n, v);
  return v;
}
const safeDec = s => { try { return decodeURIComponent(s); } catch { return null; } };
const save = () => atomicWrite(IDX, JSON.stringify(index, null, 2));
/* [R3-A-04] 属性键安全：字符白名单之外还须排除保留键（'__proto__' 恰好匹配 [a-zA-Z0-9_-]，仅白名单不够） */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const safeKey = k => typeof k === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(k) && !RESERVED_KEYS.has(k);
const abs = u => `http://${os.hostname()}:${boundPort}${u}`;
async function readMarketJsonBody(req, res, maxBytes, json, cb) {
  let raw;
  try { raw = await readRequestBody(req, maxBytes, 15000); }
  catch (e) {
    const code = e && (e.statusCode === 413 || e.statusCode === 408) ? e.statusCode : 400;
    return json(code, { ok: false, error: (e && e.message) || 'body read failed' });
  }
  try { return await cb(raw.toString('utf8')); }
  catch (e) { console.error('[market] body handler error:', e && e.message); return json(500, { ok: false, error: 'internal error' }); }
}
async function handleRequest(req, res) {
  try {
  /* 移除通配 ACAO：桌面端为 Node fetch 无需 CORS；避免任意网页跨源读取本机市场数据 */
  const json = (c, o) => { if (!res.writableEnded) { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); } };
  let m;   /* [eslint no-undef 擒获] 路由正则捕获（原为隐式全局，strict 下必崩） */
  const u = req.url.split('?')[0];
  if (req.method === 'GET' && (u === '/plugins' || u === '/plugins/')) {
    /* [B02/S-3] 不在内存 index 对象上改写临时 stats/rating，复用缓存评分避免每次全量重算 */
    const outP = {};
    for (const [n, p] of Object.entries(index.plugins)) outP[n] = Object.assign({}, p, { stats: { downloads: (stats[n] || {}).downloads || 0 }, rating: cachedRating(n) });
    return json(200, Object.assign({}, index, { plugins: outP }));
  }
  if ((m = /^\/plugins\/([^\/]+)\/lsm-plugin\.json$/.exec(u)) && req.method === 'GET') {
    const k = safeDec(m[1]);
    if (k == null) return json(400, { ok: false, error: 'bad uri' });
    const p = Object.prototype.hasOwnProperty.call(index.plugins, k) ? index.plugins[k] : null;
    if (!p) return json(404, { ok: false });
    res.writeHead(302, { Location: p.latest.manifestUrl });
    return res.end();
  }
  if ((m = /^\/plugins\/([^\/]+)\/versions$/.exec(u)) && req.method === 'GET') {   /* [v13.1] 依赖求解版本源 */
    const k = safeDec(m[1]);
    if (k == null) return json(400, { ok: false, error: 'bad uri' });
    const p = Object.prototype.hasOwnProperty.call(index.plugins, k) ? index.plugins[k] : null;
    if (!p) return json(404, { ok: false });
    return json(200, { ok: true, versions: p.versions || [] });
  }
  if (u === '/whoami' && req.method === 'GET') {                                     /* [v14.2] owners UI 的 admin 判定 */
    const tk = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    return json(200, { ok: true, admin: tokenOk(tk), namespace: namespaceOf(tk) });
  }
  if (u === '/owners' && req.method === 'POST') {                                    /* [v14.2][R307] registry owners 管理 */
    return readMarketJsonBody(req, res, 1e5, json, b => {
      try {
      let j;
      try { j = JSON.parse(b); } catch { return json(400, { ok: false }); }
      const tk = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!tokenOk(tk)) return json(403, { ok: false, error: 'admin token required' });   /* [O-6] 与同文件 tokenOk 统一 */
      const ns = String((j || {}).namespace || '');
      if (!/^[a-z0-9][a-z0-9/_-]{0,40}$/i.test(ns) || ns.startsWith('personal/') || RESERVED_KEYS.has(ns)) return json(400, { ok: false, error: 'bad namespace' });
      const ownersFile = path.join(ROOT, 'owners.json');
      owners[ns] = Array.isArray(owners[ns]) ? owners[ns] : [];
      const rm = new Set(((j || {}).remove || []).map(String));
      owners[ns] = owners[ns].filter(x => !rm.has(x));
      for (const a of ((j || {}).add || []).map(String)) if (a && !owners[ns].includes(a)) owners[ns].push(a);
      const quotaFile = path.join(ROOT, 'quota.json');
      if ((j || {}).quota && +j.quota.plugins > 0 && +j.quota.mb > 0) quota[ns] = { plugins: +j.quota.plugins, mb: +j.quota.mb };
      atomicWrite(ownersFile, JSON.stringify(owners, null, 2));   /* [SYS-P2-2] 信任链 owners 原子写 */
      atomicWrite(quotaFile, JSON.stringify(quota, null, 2));
      return json(200, { ok: true, namespace: ns, owners: owners[ns], quota: quota[ns] || null });
      } catch  { return json(500, { ok: false, error: 'owners write failed' }); }
    });
  }
  if ((m = /^\/plugins\/([^\/]+)\/latest$/.exec(u)) && req.method === 'GET') {
    const k = safeDec(m[1]);
    if (k == null) return json(400, { ok: false, error: 'bad uri' });
    const p = Object.prototype.hasOwnProperty.call(index.plugins, k) ? index.plugins[k] : null;
    if (!p) return json(404, { ok: false });
    const h = new URL(req.url, 'http://x').searchParams.get('h') || '';
    return json(200, { ok: true, name: k, latest: p.latest.version, manifestUrl: p.latest.manifestUrl, update: !!h && h !== p.latest.distSha256 });
  }
  if ((m = /^\/store\/(.+)$/.exec(u)) && req.method === 'GET') {
    /* [S-06] 路径穿越修复：拒绝 .. 段 + 分隔符感知前缀校验 */
    const storeDir = path.join(ROOT, 'store');
    const dec = safeDec(m[1]);
    if (dec == null) return json(400, { ok: false, error: 'bad uri' });
    const f = path.resolve(storeDir, dec);
    if (!f.startsWith(storeDir + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return json(404, { ok: false });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    const rs = fs.createReadStream(f);
    rs.on('error', () => { try { res.destroy(); } catch {} });
    return rs.pipe(res);
  }
  if (u === '/keys' && req.method === 'GET') {
    const all = [...new Set(chain.map(e => e.pubkey).filter(Boolean))];
    return json(200, { all, revoked: keys.revoked || [] });
  }
  if (u === '/rotate' && req.method === 'POST') {          /* 密钥轮换登记（MARKET_TOKEN） */
    return readMarketJsonBody(req, res, 1e5, json, b => {
      try { const j = JSON.parse(b);
        if (!tokenOk(j.token)) return json(403, { ok: false });
        const from = String(j.from || ''), to = String(j.to || '');
        if (from.length < 8 || to.length < 8) return json(400, { ok: false, error: 'bad keys' });
        const authSig = String(j.authSig || '');
        /* [UC-009] 除 MARKET_TOKEN 外必须校验旧私钥持有证明，杜绝伪造/误登记无法验签的轮换条目 */
        if (!verifyRotationAuth(from, to, authSig)) return json(400, { ok: false, error: 'invalid rotate authSig' });
        appendChainEntry({ ts: Date.now(), name: '__rotate__', version: '', pubkey: to, sha256: `${from}>${to}`, rotate: { from, to, authSig } });   /* [UC-108] O(1) 增量追加 */
        console.log('[market] rotate', from.slice(0, 8), '→', to.slice(0, 8));
        return json(200, { ok: true });
      } catch { return json(400, { ok: false }); } });
  }
  if (u === '/log' && req.method === 'GET') return json(200, { ok: true, log: chain, valid: chainValid });   /* [UC-108] 启动一次全量验链，追加 O(1) 增量维护 chainValid */
  if (u === '/revoked' && req.method === 'POST') {          /* 管理操作：MARKET_TOKEN */
    return readMarketJsonBody(req, res, 1e5, json, b => {
      try { const j = JSON.parse(b); if (!tokenOk(j.token)) return json(403, { ok: false });
        keys.revoked = [...new Set([...(keys.revoked || []), String(j.pubkey || '')])]; atomicWrite(path.join(ROOT, 'keys.json'), JSON.stringify(keys));
        console.log('[market] revoked', String(j.pubkey).slice(0, 12)); return json(200, { ok: true });
      } catch { return json(400, { ok: false }); } });
  }
  if ((m = /^\/plugins\/([^\/]+)\/track$/.exec(u)) && req.method === 'GET') {
    const n = safeDec(m[1]);
    /* [B02] name 白名单 + 保留键排除 + 必须已存在插件 + 每 IP 每分钟限流 + 只写 stats（不重写 keys/ratings） */
    if (n == null || !safeKey(n)) return json(400, { ok: false, error: 'invalid name' });
    if (!Object.prototype.hasOwnProperty.call(index.plugins, n)) return json(404, { ok: false, error: 'plugin not found' });
    const ip = String((req.socket && req.socket.remoteAddress) || 'unknown');
    const nowTs = Date.now();
    let trl = trackHits.get(ip);
    if (!trl || nowTs - trl.ts > 60000) { trl = { ts: nowTs, n: 0 }; trackHits.set(ip, trl); }
    if (trl.n >= 60) return json(429, { ok: false, error: 'rate limited' });
    trl.n++;
    if (trackHits.size > 5000) for (const [k, v] of trackHits) if (nowTs - v.ts > 60000) trackHits.delete(k);
    stats[n] = stats[n] || { downloads: 0 }; stats[n].downloads++; scheduleMarketWrite('stats');
    return json(200, { ok: true, downloads: stats[n].downloads });
  }
  if (u === '/rate' && req.method === 'POST') {
    return readMarketJsonBody(req, res, 1e5, json, b => {
      try { const j = JSON.parse(b);
        /* [R3-A-04] name/device 白名单 + 保留键排除：二者均作 ratings/rateWindow 属性键，未校验时 __proto__ 污染
           Object.prototype（任意网页可以 text/plain 简单请求跨源触发） */
        if (!j || !safeKey(j.name) || ![1,2,3,4,5].includes(j.stars) || !safeKey(j.device)) return json(400, { ok: false });
        const ip = String((req.socket && req.socket.remoteAddress) || 'unknown');
        const nowTs = Date.now();
        const dv = String(j.device).slice(0, 40);
        /* [UC-107] 先顺带清理该插件已过期的设备冷却时间戳并做键数上限保护，再判冷却；
           冷却拒绝直接 429 返回：不消耗 IP rateHits 配额、不写 rate-hits/ratings/rate-window 磁盘文件 */
        const rawPrev = rateWindow[j.name] && typeof rateWindow[j.name] === 'object' ? rateWindow[j.name] : {};
        const prev = {};
        for (const [k, ts] of Object.entries(rawPrev)) {
          const n = Number(ts);
          if (Number.isFinite(n) && nowTs - n < RATE_COOLDOWN_MS) prev[k] = n;
        }
        rateWindow[j.name] = prev;
        if (prev[dv] && nowTs - prev[dv] < RATE_COOLDOWN_MS) return json(429, { ok: false, error: 'cooldown' });
        if (!Object.prototype.hasOwnProperty.call(prev, dv) && Object.keys(prev).length >= RATE_WINDOW_MAX_DEVICES)
          return json(429, { ok: false, error: 'cooldown capacity' });
        let rl = rateHits.get(ip);
        if (!rl || nowTs - rl.ts > 3600000) rl = { ts: nowTs, n: 0 };
        if (rl.n >= 60) { rateHits.set(ip, rl); return json(429, { ok: false, error: 'rate limited' }); }
        rl.n++;
        rateHits.set(ip, rl);
        if (rateHits.size > 5000) for (const [k, v] of rateHits) if (nowTs - v.ts > 3600000) rateHits.delete(k);
        prev[dv] = nowTs;
        ratings[j.name] = ratings[j.name] || {};
        ratings[j.name][dv] = j.stars; ratingsVer++;
        scheduleMarketWrite('rateHits'); scheduleMarketWrite('ratings'); scheduleMarketWrite('rateWindow');
        return json(200, { ok: true });
      } catch { return json(400, { ok: false }); } });
  }
  if (req.method === 'POST' && u === '/publish') {
    return readMarketJsonBody(req, res, 4e6, json, b => {
      let j;
      try { j = JSON.parse(b); } catch { return json(400, { ok: false }); }
      if (!j || typeof j.token !== 'string' || !j.token) return json(403, { ok: false, error: 'bad market token' });
      const man = j.manifest || {};
      const name = man.name;
      if (!safeKey(name) || !man.dist || !/^[0-9a-f]{64}$/.test(String(man.dist.sha256 || '')))
        return json(400, { ok: false, error: 'invalid manifest' });
      const metaChk = normalizePluginMeta(man);
      if (!metaChk.ok) return json(400, { ok: false, error: 'invalid manifest meta: ' + metaChk.errors[0] });
      const metaFields = {};
      if (metaChk.audit) metaFields.audit = metaChk.audit;
      if (metaChk.sbom) metaFields.sbom = metaChk.sbom;
      if (metaChk.provenance) metaFields.provenance = metaChk.provenance;
      const hasMeta = Object.keys(metaFields).length > 0;
      const metaSummary = { audit: metaChk.audit, sbom: metaChk.sbomSummary, provenance: metaChk.provenance };
      const buf = Buffer.from(String(j.distBase64 || ''), 'base64');
      if (crypto.createHash('sha256').update(buf).digest('hex') !== man.dist.sha256) return json(400, { ok: false, error: 'sha256 mismatch' });
      /* [B02/T1-06] owners 命名空间授权与 quota 配额真正接入发布门禁（方案 B 接线而非盲删，保留 R307 对外端点）：
         1) canPublish 统一校验命名空间格式与归属语义（personal/<token前8> 或 owners[ns] 成员）；
         2) 非全局 MARKET_TOKEN 的发布者还必须被管理员显式登记在 owners[ns] 中，杜绝任意陌生 token 自造 personal 命名空间匿名发包；
         3) 配额统计该命名空间当前插件数与总字节数，超限 403。 */
      const pubToken = String(j.token || '');
      const isAdmin = tokenOk(pubToken);
      const ns = typeof j.namespace === 'string' && j.namespace.trim() ? String(j.namespace).trim() : namespaceOf(pubToken);
      const nsSegs = ns.split('/');
      if (nsSegs.some(s => !s || s === '.' || s === '..' || RESERVED_KEYS.has(s))) return json(400, { ok: false, error: 'bad namespace' });
      if (!canPublish(ns, owners, pubToken)) return json(403, { ok: false, error: 'namespace not allowed' });
      if (!isAdmin && !(Array.isArray(owners[ns]) && owners[ns].includes(pubToken)))
        return json(403, { ok: false, error: 'bad market token' });
      if (Object.prototype.hasOwnProperty.call(quota, ns) && quota[ns] && quota[ns].plugins > 0) {
        const usedPlugins = Object.keys(index.plugins).filter(n => (index.plugins[n].namespace || '') === ns).length;
        let usedMb = 0;
        for (const pv of Object.values(index.plugins)) if ((pv.namespace || '') === ns) usedMb += Number((pv.latest || {}).sizeBytes) || 0;
        usedMb += buf.length;
        const nextCount = index.plugins[name] && (index.plugins[name].namespace || '') === ns ? usedPlugins : usedPlugins + 1;
        if (!quotaOk(nextCount, quota[ns].plugins, usedMb / (1024 * 1024), quota[ns].mb)) return json(403, { ok: false, error: 'namespace quota exceeded' });
      }
      const v = String(man.version || '1.0.0');
      if (!/^\d+(\.\d+){0,2}$/.test(v)) return json(400, { ok: false, error: 'invalid version' });   /* [B09/SOL-122] */
      const dir = path.join(ROOT, 'store', name, v);
      fs.mkdirSync(dir, { recursive: true });
      /* [S-06] man.main 任意值曾可直写任意路径（../ 穿越覆盖服务端文件 → RCE）；basename + 白名单 + resolve 复核 */
      const fname = path.basename(String(man.main || `${name}.js`));
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(fname) || fname.includes('..')) return json(400, { ok: false, error: 'invalid main' });
      const dest = path.resolve(dir, fname);
      if (!dest.startsWith(dir + path.sep)) return json(400, { ok: false, error: 'invalid main' });
      fs.writeFileSync(dest, buf);
      const hosted = Object.assign({}, man, metaFields, { dist: Object.assign({}, man.dist, { url: abs(`/store/${name}/${v}/${encodeURIComponent(fname)}`) }) });
      fs.writeFileSync(path.join(dir, 'lsm-plugin.json'), JSON.stringify(hosted, null, 2));
      index.plugins[name] = index.plugins[name] || { title: man.description || name, versions: [] };
      index.plugins[name].namespace = ns;
      index.plugins[name].versions = (index.plugins[name].versions || []).filter(x => x.version !== v);
      index.plugins[name].versions.push({ version: v, manifestUrl: abs(`/store/${name}/${v}/lsm-plugin.json`) });
      index.plugins[name].latest = { version: v, sizeBytes: buf.length, manifestUrl: abs(`/store/${name}/${v}/lsm-plugin.json`), distSha256: man.dist.sha256,
        pubkey: man.signature && man.signature.pubkey ? man.signature.pubkey : null, ...(hasMeta ? { meta: metaSummary } : {}) };
      appendChainEntry({ ts: Date.now(), name, version: v, pubkey: (man.signature || {}).pubkey || null, sha256: man.dist.sha256 });   /* [UC-108] O(1) 增量追加 */
      save();   /* [eslint warning 分诊] save 原从未被调用——发布后 index.json 不落盘，服务重启丢全部插件注册 */
    if (WITNESS) { (async () => { try { await fetch(WITNESS.replace(/\/+$/, '') + '/witness', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ market: abs('/'), head: chain[chain.length - 1].hash, ts: Date.now() }),
      signal: AbortSignal.timeout(6000) }); } catch (e) { console.warn('[market] witness 提交失败：', e.message); } })(); }
      return json(200, { ok: true, manifestUrl: index.plugins[name].latest.manifestUrl });
    });
  }
  json(404, { ok: false });
  } catch (e) {
    console.error('[market] request error:', e && e.message);
    try { if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' }); } if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: 'internal error' })); } catch {}
  }
}
const server = http.createServer((req, res) => {
  req.on('error', () => { try { res.destroy(); } catch {} });
  handleRequest(req, res).catch(e => { console.error('[market] handler error:', e && e.message); try { if (!res.writableEnded) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"ok":false}'); } } catch {} });
});
if (require.main === module) {
  server.listen(PORT, '127.0.0.1', function() { boundPort = this.address().port || PORT; console.log(`[market-server] http://localhost:${boundPort}  token=${TOKEN === 'dev-token' ? 'dev-token（默认，请改）' : '***'}`); });   /* [B11/SOL-104] */
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return; shuttingDown = true;
    try { flushMarketWrites(); } catch {}
    try { server.close(() => process.exit(0)); } catch { process.exit(0); }
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
process.on('exit', () => { try { flushMarketWrites(); } catch {} });   /* [UC-107] 正常退出兜底 flush 未落盘脏数据 */
module.exports = { server, handleRequest, flushMarketWrites, createChainVerifierCache, appendChainEntry };
