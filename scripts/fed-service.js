/** [N42] 配置同步/联邦领域服务（自 main.js 迁出）：
 *  UDP 发现与 PSK 签名验签、手动节点、联邦告警/租约认领与持久化、联邦总览/快照/方案应用、
 *  联邦配置预览刷新与全节点检索。
 *  主进程状态/依赖经 deps 注入：getDb()、saveDb()、uuid()、resolveEnvValue()、outboundOk()、
 *  t()、send()、auditLog()、sendWebhook()、lanIp()、appVersion()、getUserData()、
 *  running、lastMetrics、launchServiceById()、stopServiceById()、ftsSearch()；
 *  IPC 注册已迁入本文件 registerIpc（main.js 调用 fedSvc.registerIpc(ipcHandle)）。 */   /* [B11/SOL-127] */
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const dgram = require('dgram');
const { sanitizeDeep, coercePort, writeJsonAtomic, redactText } = require('./util-lib.js');
const { normalizeFedProfile } = require('./normalize-lib.js');
const { topoSortServices } = require('./dep-lib.js');
const gossip = require('./fed-gossip-lib.js');   /* [N130 R230/R231] gossip v2 版本向量/delta/分区状态机 */

function createFedService(deps) {
  const {
    getDb, saveDb, uuid, resolveEnvValue, outboundOk, t, send, auditLog, sendWebhook,
    lanIp, appVersion, getUserData, running, lastMetrics, launchServiceById, stopServiceById, ftsSearch,
    fetchFn = (...a) => fetch(...a),
    sleepFn = ms => new Promise(r => setTimeout(r, ms)),
    writeJsonAtomicFn = writeJsonAtomic,
    nowFn = () => Date.now(),
    dgramMod = dgram,   /* [B08/SOL-097] 可注入 UDP socket 实现供测试 */
  } = deps;
  const fedBroadcastMs = Number.isFinite(deps.fedBroadcastMs) && deps.fedBroadcastMs > 0 ? deps.fedBroadcastMs : 300;
  const fedHealthWaitMs = Number.isFinite(deps.fedHealthWaitMs) && deps.fedHealthWaitMs > 0 ? deps.fedHealthWaitMs : 30000;

  let fedSock = null;
  let fedAnnounceTimer = null;   /* [N203] announce 定时器句柄托管以便 stopFed 幂等清理 */
  const fedPeers = new Map();
  let fedSeenAlerts = new Set();
  const fedLeases = new Map();      /* leaseKey -> {holder, expiresAt, domain} */
  let fedLastResults = [];
  let leaseStatTimer = null;
  let peersSchedTimer = null, fedPeersDirty = false, peersLastSig = '';   /* [B08/SOL-097] UDP 合并广播节流状态 */
  const fedIpBuckets = new Map();   /* [B08/SOL-097] 按来源 IP 令牌桶（每秒 ≤5 包） */
  /* [N130 R230/R231] gossip v2 状态：本地脏集/版本向量 + 每对端健康/分区状态 */
  let gossipState = null;
  let gossipInFlight = false;
  let gossipRound = 0;
  const gossipHealth = new Map();
  const gossipStats = { rounds: 0, pulled: 0, changed: 0, sent: 0, partitions: 0, heals: 0, lastRoundAt: 0, lastPartitionAt: 0, lastHealAt: 0, lastError: '' };

  function fedSettings() {
    const db = getDb();
    if (!db.settings || typeof db.settings !== 'object') db.settings = {};   /* [B04/SOL-018] 兜底防 settings 缺失抛错 */
    if (!db.settings.federation || typeof db.settings.federation !== 'object') db.settings.federation = { id: '', name: '', manual: [], guard: true, discoverable: false };
    if (!db.settings.federation.id) {
      db.settings.federation.id = uuid();
      db.settings.federation.name = db.settings.federation.name || os.hostname();
      saveDb();
    }
    return db.settings.federation;
  }
  function fedDomain() { return String((getDb().settings.federation || {}).domain || '').trim(); }   /* [v14.1 P9] 未配置=空（不过滤） */
  function fedMac(payload) {
    const secret = resolveEnvValue((getDb().settings.federation || {}).secret || '');   /* [S-11 深化] */
    return crypto.createHmac('sha256', secret).update(payload).digest('hex');
  }
  function fedSign(msgObj) {
    const secret = resolveEnvValue((getDb().settings.federation || {}).secret || '');   /* [S-11 深化] */
    const core = JSON.stringify(msgObj);
    return secret ? core.slice(0, -1) + ',"mac":"' + fedMac(core) + '"}' : core;
  }
  function fedVerify(m) {                       /* 可单测：PSK 验签（[S-09] 缺 secret 时仅放行 discover 类 gossip，claim/alert 拒绝） */
    const secret = resolveEnvValue((getDb().settings.federation || {}).secret || '');   /* [S-11 深化] */
    if (!secret) return !!(m && m.app === 'lsm');
    const { mac, ...core } = m;
    if (!mac) return false;
    const expect = fedMac(JSON.stringify(core));
    return mac.length === expect.length &&
      crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect));
  }
  function fedList() {
    const db = getDb();
    const out = [];
    const manualHosts = new Set((db.settings.federation.manual || []).map(m => { try { return new URL(m.url).hostname; } catch { return ''; } }));
    for (const p of fedPeers.values()) if (!p.manual && !manualHosts.has(p.info.host))
      out.push({ discovered: true, trust: p.trust || 'open', id: p.id, name: p.info.name, host: p.info.host, version: p.info.version, apiPort: p.info.apiPort, lastSeen: p.lastSeen });
    for (const m of (db.settings.federation.manual || []))
      out.push({ discovered: false, id: 'm:' + m.url, name: m.name || m.url, host: m.url, manual: true });
    return out;
  }
  const peersSigOf = list => JSON.stringify((list || []).map(p => [p.id, p.name, p.host, p.version, p.apiPort || null, p.trust]));
  function broadcastFed() {   /* 显式调用路径保持同步立即广播（兼容 fedMergePeers 等既有契约） */
    if (peersSchedTimer) { clearTimeout(peersSchedTimer); peersSchedTimer = null; }
    const list = fedList();
    peersLastSig = peersSigOf(list);
    fedPeersDirty = false;
    send('fed:peers', list);
  }
  function scheduleFedBroadcast() {   /* [B08/SOL-097] UDP 收包路径合并节流 + 仅内容变化时发送 */
    fedPeersDirty = true;
    if (peersSchedTimer) return;
    peersSchedTimer = setTimeout(() => {
      peersSchedTimer = null;
      if (!fedPeersDirty) return;
      fedPeersDirty = false;
      const list = fedList();
      const sig = peersSigOf(list);
      if (sig === peersLastSig) return;
      peersLastSig = sig;
      send('fed:peers', list);
    }, fedBroadcastMs);
    peersSchedTimer.unref?.();
  }
  function fedRateAllow(ip) {   /* 每源 IP 每秒最多 5 包 */
    const now = Date.now(), key = String(ip || 'unknown');
    let b = fedIpBuckets.get(key);
    if (!b || now >= b.resetAt) { b = { count: 0, resetAt: now + 1000 }; fedIpBuckets.set(key, b); }
    if (fedIpBuckets.size > 1024) { for (const [k, v] of fedIpBuckets) if (now >= v.resetAt) fedIpBuckets.delete(k); }
    if (b.count >= 5) return false;
    b.count++;
    return true;
  }
  function stopFed() {
    if (fedAnnounceTimer) { clearInterval(fedAnnounceTimer); fedAnnounceTimer = null; }
    if (peersSchedTimer) { try { clearTimeout(peersSchedTimer); } catch {} peersSchedTimer = null; }
    const sock = fedSock;
    fedSock = null;
    if (sock) { try { sock.close(); } catch {} }
    return { ok: true };
  }
  function restartFed() { return startFed(); }
  function startFed() {
    stopFed();   /* [N203] 先停旧 socket/定时器再按当前设置启，保证重入幂等不叠加 9930 绑定 */
    fedSettings();
    const f0 = (getDb() && getDb().settings && getDb().settings.federation) || {};
    if (f0.discoverable === false && !(Array.isArray(f0.manual) && f0.manual.length)) return;   /* [RA3] 默认关可发现且无手动节点时不绑 UDP 9930 */
    peersLastSig = peersSigOf(fedList());
    try { fedSock = dgramMod.createSocket({ type: 'udp4', reuseAddr: true }); } catch { return; }
    try { fedSock.unref?.(); } catch {}   /* [N203] UDP socket 不单独持有事件循环（宿主 Electron 主循环常驻；测试/退出不被未关 socket 挂起） */
    const mySock = fedSock;   /* [N203] 捕获本次 socket 实例：迟到 listening/定时回调只操作并只认同实例，防幽灵定时器与跨实例发包 */
    mySock.on('message', (buf, rinfo) => {
      const db = getDb();
      /* [B08/SOL-097] 报文尺寸上限与源 IP 令牌桶限速，防 UDP 洪泛打爆 CPU 与 IPC */
      if (!buf || typeof buf.length !== 'number' || buf.length > 2048) return;
      if (!fedRateAllow(rinfo && rinfo.address)) return;
      let m;
      try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
      if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.app !== 'string') return;
      if (!fedVerify(m)) return;                              /* 【D2】统一 PSK 门（三类消息同权） */
      {   /* [v14.1 P9] 联邦域隔离：本域已配置时，跨域包在入口统一丢弃 */
        const myDomain = fedDomain();
        if (myDomain && String(m.domain || '') !== myDomain) return;
      }
      if (m.app === 'lsm-claim' && typeof m.serviceId === 'string' && m.serviceId) {
        const sid = m.serviceId.slice(0, 64);
        const rd = String(m.domain || fedDomain() || '').slice(0, 64);
        /* [UC-051] 保存 holderId（经 fedVerify HMAC 验证后）；旧对端无 holderId 时回退显示名 */
        fedLeases.set(leaseKey(sid, rd), { serviceId: sid, holder: String(m.holder || '?').slice(0, 64), expiresAt: +m.expiresAt || 0, domain: rd,
          ...(m.holderId ? { holderId: String(m.holderId).slice(0, 64) } : {}) });
        return;
      }
      if (m.app === 'lsm-alert' && m.origin && m.text) {
        const origin = String(m.origin).slice(0, 64), txt = String(m.text).slice(0, 500);
        const key = `ev|${origin}|${m.ts}|${txt.slice(0, 60)}`;
        if (fedSeenAlerts.has(key)) return;
        fedSeenAlerts.add(key);
        if (fedSeenAlerts.size > 500) fedSeenAlerts = new Set([...fedSeenAlerts].slice(-300));
        if ((db.settings.federation || {}).hub && !(+db.settings.alertsMutedUntil > Date.now()) && Date.now() - (+m.ts || 0) < 120000)
          sendWebhook('fed-alert', null, redactText(txt));
        return;
      }
      if (m.app !== 'lsm') return;
      /* [B08/SOL-097] 字段形状与长度白名单：非法/超长 id 丢弃，文本字段限长，apiPort 归一合法端口 */
      if (typeof m.id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(m.id)) return;
      if (m.id === (db.settings.federation || {}).id) return;
      const name = typeof m.name === 'string' ? m.name.slice(0, 64) : '';
      const host = typeof m.host === 'string' ? m.host.slice(0, 128) : '';
      const version = typeof m.version === 'string' ? m.version.slice(0, 32) : '';
      const apiPort = (m.apiPort == null || m.apiPort === '') ? null : (coercePort(m.apiPort, 0) || null);
      const isNew = !fedPeers.has(m.id);
      if (isNew && fedPeers.size >= 256) return;   /* 发现节点容量上限 256 */
      const trust = resolveEnvValue((db.settings.federation || {}).secret || '') ? 'psk' : 'open';
      const prev = fedPeers.get(m.id);
      const changed = isNew || !prev || prev.info.name !== name || prev.info.host !== host || prev.info.version !== version || (prev.info.apiPort || null) !== apiPort || prev.trust !== trust;
      fedPeers.set(m.id, { id: m.id, trust, info: { name, host, version, apiPort }, lastSeen: Date.now() });
      if (changed) scheduleFedBroadcast();
    });

    mySock.on('error', e => console.warn('[LSM] fed:', e.message));
    mySock.on('listening', () => {
      if (mySock !== fedSock) return;   /* [N203] 已关闭/被替换的旧 socket 迟到 listening 一律丢弃，绝不注册幽灵定时器 */
      const announce = () => {
        try {
          if (mySock !== fedSock) return;   /* 已停止或已替换实例不再发包 */
          const db = getDb();
          const f = db.settings.federation || {};   /* [防御] 同上 */
          if (f.discoverable === false) return;     /* [O-4] discoverable=false：停止周期性广播主机名/IP（发现与告警同门） */
          const msg = fedSign({ app: 'lsm', v: 1, id: f.id, name: f.name || os.hostname(), host: lanIp(),
            version: appVersion(), domain: fedDomain(),
            apiPort: (db.settings.api && db.settings.api.enabled) ? coercePort(db.settings.api.port, 9929) : null, ts: Date.now() });
          mySock.setBroadcast(true);
          const mbuf = Buffer.isBuffer(msg) ? msg : Buffer.from(String(msg), 'utf8'); mySock.send(mbuf, 0, mbuf.length, 9930, '255.255.255.255', () => {});   /* [B06/SOL-011] 字节长度 */
        } catch {}
      };
      fedAnnounceTimer = setInterval(() => {
        if (mySock !== fedSock) return;   /* 定时器即使残留触发一次也不执行清理或发包 */
        let removedAny = false;
        for (const [id, p] of [...fedPeers]) if (!p.manual && Date.now() - p.lastSeen > 45000) { fedPeers.delete(id); removedAny = true; }
        if (removedAny) scheduleFedBroadcast();   /* [B08/SOL-097] 10s 清理仅在节点过期移除时合并广播，不做无条件全量推送 */
        announce();
      }, 10000);
      fedAnnounceTimer.unref?.();
      announce();
    });
    try { mySock.bind(9930); } catch (e) { console.warn('[LSM] fed bind:', e.message); }
  }
  /* 联邦出站统一鉴权头（发现节点用 PSK；手动节点用其令牌）——fed:refresh / fedHubLoop / fts:fedSearch 共用： */
  function fedAuthHeaders(peer) {
    const db = getDb();
    const manualTok = peer.manual ? ((db.settings.federation.manual || []).find(m => m.url === peer.host) || {}).token || '' : '';
    const tok = manualTok || resolveEnvValue((db.settings.federation || {}).secret || '');   /* [S-11 深化] */
    return tok ? { Authorization: 'Bearer ' + tok } : {};
  }
  function fedAdd(pRaw) {
    const db = getDb();
    const p = sanitizeDeep(pRaw) || {};
    const url = String(p.url || '').replace(/\/+$/, '');
    if (!/^https?:\/\//.test(url)) return { ok: false, error: t('fed.errUrl') };
    db.settings.federation.manual = db.settings.federation.manual || [];
    if (!db.settings.federation.manual.some(m => m.url === url)) {
      const item = { url, token: String(p.token || ''), name: String(p.name || '') };
      if (p.opsPin != null && String(p.opsPin) !== '') item.opsPin = String(p.opsPin);   /* [B08/SOL-006] 对端执行 PIN（可 ${SECRET:...} 引用），仅新增时写入 */
      db.settings.federation.manual.push(item);
    }
    saveDb();
    try { restartFed(); } catch {}   /* [N203] 手动节点新增即时生效 */
    return { ok: true };
  }
  function fedRemove(url) {
    const db = getDb();
    db.settings.federation.manual = (db.settings.federation.manual || []).filter(m => m.url !== url);
    saveDb();
    try { restartFed(); } catch {}   /* [N203] 手动节点删除即时生效 */
    return { ok: true };
  }
  async function fedRefresh() {
    const results = [];
    const jobs = [];
    for (const peer of fedList()) {
      let base = null;
      if (peer.manual) base = peer.host;
      else if (peer.apiPort) base = `http://${peer.host}:${coercePort(peer.apiPort, 9929)}`;
      if (!base || !outboundOk(base)) { results.push({ peer, ok: false, error: t('fed.noApi') }); continue; }   /* [R309] */
      jobs.push((async () => {
        const t0 = Date.now();
        const h = fedAuthHeaders(peer);   /* [v14.2] 出站鉴权统一：手动节点用其令牌，发现节点用 PSK */
        try {
          const r = await fetchFn(base + '/api/v1/status', { headers: h, signal: AbortSignal.timeout(3000) });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const status = await r.json();
          let services = [];
          try {
            const r2 = await fetchFn(base + '/api/v1/services', { headers: h, signal: AbortSignal.timeout(3000) });
            if (r2.ok) services = (await r2.json()).services || [];
          } catch {}
          results.push({ peer, ok: true, latency: Date.now() - t0, status, services });
        } catch (e) { results.push({ peer, ok: false, latency: Date.now() - t0, error: String(e.message || e) }); }
      })());
    }
    await Promise.all(jobs);
    fedLastResults = results;
    send('fed:result', results);
    return { ok: true, results };
  }
  async function fedHubLoop() {
    const db = getDb();
    if (!(db.settings.federation || {}).hub) return;
    for (const peer of fedList()) {
      const base = peer.manual ? peer.host : (peer.apiPort ? `http://${peer.host}:${coercePort(peer.apiPort, 9929)}` : null);
      if (!base || !outboundOk(base)) continue;   /* [R309] */
      try {
        const r = await fetchFn(base + '/api/v1/alerts', { headers: fedAuthHeaders(peer), signal: AbortSignal.timeout(3000) });
        if (!r.ok) continue;
        const j = await r.json();
        for (const a of (j.alerts || []).slice(0, 30)) {
          const key = `${peer.id}|${a.ts}|${a.name}|${a.kind}`;
          if ((+db.settings.alertsMutedUntil || 0) > Date.now()) continue;   /* 本机全局静默同样抑制联邦转发 */
          if (fedSeenAlerts.has(key)) continue;
          fedSeenAlerts.add(key);
          if (fedSeenAlerts.size > 500) fedSeenAlerts = new Set([...fedSeenAlerts].slice(-300));
          if (Date.now() - (+a.ts || 0) > 300000) continue;           /* 只转发 5 分钟内的新告警 */
          sendWebhook('fed-alert', null, `[LSM@${j.origin || peer.name}] ${a.kind === 'fire' ? '🚨' : '✅'} ${a.name} ${a.services} ${a.cond}`);
        }
      } catch {}
    }
  }
  function fedOverview() {
    const db = getDb();
    const nodes = [{ self: true, name: (db.settings.federation || {}).name || os.hostname(),
      counts: { services: db.services.filter(s => !s.archived).length, running: running.size },
      services: db.services.filter(s => !s.archived && running.has(s.id)).slice(0, 12).map(s => ({
        name: s.name, cpu: (lastMetrics.get(s.id) || {}).cpu ?? null, mem: (lastMetrics.get(s.id) || {}).mem ?? null })) }];
    for (const r of fedLastResults || []) if (r.ok) nodes.push({
      name: r.peer.name || r.peer.host, latency: r.latency,
      counts: (r.status && r.status.counts) || {},
      services: (r.services || []).filter(s => s.running).slice(0, 12).map(s => ({ name: s.name, cpu: s.metrics?.cpu ?? null, mem: s.metrics?.mem ?? null })) });
    return { ok: true, nodes };
  }
  function fedMergePeers(incoming, myDomain) {       /* 可单测：seq 高者胜；自条目不覆盖；跨域跳过 [v14.1 P9] */
    const db = getDb();
    let changed = false;
    for (const [id, en] of Object.entries(incoming || {})) {
      if (!en || id === (db.settings.federation || {}).id) continue;
      if (myDomain && String(en.domain || '') !== myDomain) continue;
      const cur = fedPeers.get(id);
      if (!cur || (en.seq || 0) > (cur.seq || 0)) {
        fedPeers.set(id, { id, trust: 'gossip', seq: en.seq || 0,
          info: { name: en.name, host: en.host, version: en.version, apiPort: en.apiPort || null }, lastSeen: Date.now() });
        changed = true;
      }
    }
    if (changed) broadcastFed();
    return changed;
  }
  function fedSelfName() { return (getDb().settings.federation || {}).name || os.hostname(); }
  function selfId() { const f = fedSettings(); return String(f.id || os.hostname()); }   /* [UC-051] 稳定唯一节点 ID（持久 federation.id） */
  function isSelfLease(l) {
    if (!l) return false;
    if (l.holderId) return String(l.holderId) === selfId();   /* 有 holderId 优先按唯一 ID 判自有 */
    return l.holder === fedSelfName();                        /* 仅无 holderId 的旧租约回退按名称比较 */
  }
  function discPeerBase(p) {
    if (!p) return null;
    if (p.apiPort) return `http://${p.host}:${coercePort(p.apiPort, 9929)}`;
    if (/^https?:\/\//.test(String(p.host || ''))) return String(p.host).replace(/\/+$/, '');
    return null;
  }
  function fedProfileSnapshot() {
    const db = getDb();
    const placement = [];
    for (const s of db.services.filter(x => !x.archived && running.has(x.id)))
      placement.push({ serviceId: s.id, node: '' });
    for (const r of (fedLastResults || [])) if (r.ok)
      for (const s of (r.services || []).slice(0, 50))
        if (s.running && s.id) placement.push({ serviceId: String(s.id), node: String(r.peer.name || r.peer.host),
          nodeId: r.peer.id ? String(r.peer.id) : '', nodeUrl: discPeerBase(r.peer) || '' });
    if (!placement.length) return { ok: false, error: t('pr.errEmpty') };
    const np = normalizeFedProfile({ name: `${fedSelfName()} · ${new Date().toLocaleString()}`, placement });
    /* normalizeFedProfile 仅保留 serviceId/node：为远程项补回稳定 nodeId/nodeUrl，本机项形状保持不变 */
    np.placement = np.placement.map((it, i) => (placement[i] && placement[i].node)
      ? Object.assign({}, it, placement[i].nodeId ? { nodeId: placement[i].nodeId } : {}, placement[i].nodeUrl ? { nodeUrl: placement[i].nodeUrl } : {})
      : it);
    db.fedProfiles = db.fedProfiles || [];
    db.fedProfiles.unshift(np);
    if (db.fedProfiles.length > 10) db.fedProfiles.length = 10;
    saveDb();
    auditLog('fed.profileSnapshot', `${placement.length}`);
    return { ok: true, profile: np };
  }
  async function fedApplyProfile(pRaw) {
    const db = getDb();
    const p = (db.fedProfiles || []).find(x => x != null && String(x.id) === String((sanitizeDeep(pRaw) || {}).id || ''));
    if (!p) return { ok: false, error: t('err.profileNotFound') };
    const op = (sanitizeDeep(pRaw) || {}).op === 'stop' ? 'stop' : 'start';
    const results = [];
    /* D9：本地集合拓扑序 */
    const localIds = p.placement.filter(x => !x.node || x.node === fedSelfName()).map(x => x.serviceId);
    const localSvcs = localIds.map(id => db.services.find(s => s.id === id)).filter(Boolean);
    const { order } = topoSortServices(localSvcs);
    for (const sid of order) {
      if (op === 'start') {
        if (running.has(sid)) { results.push({ node: 'local', serviceId: sid, ok: true, skipped: 'running' }); continue; }
        if (!fedClaimLocal(sid)) { results.push({ node: 'local', serviceId: sid, ok: false, error: t('fed.leaseHeld') }); continue; }
        fedBroadcastClaim(sid);
        const r = launchServiceById(sid);
        results.push({ node: 'local', serviceId: sid, ok: !!r.ok, error: r.error || null });
      } else {
        if (!running.has(sid)) { results.push({ node: 'local', serviceId: sid, ok: true, skipped: 'not running' }); continue; }
        stopServiceById(sid);
        results.push({ node: 'local', serviceId: sid, ok: true });
      }
    }
    for (const rp of p.placement.filter(x => x.node && x.node !== fedSelfName())) {
      const manualList = (db.settings.federation || {}).manual || [];
      const node = manualList.find(m => (rp.nodeUrl && m.url === rp.nodeUrl) || m.name === rp.node || m.url === rp.node);
      let base, tok = '', opsPin = '', authHdr;
      if (node) {
        base = node.url.replace(/\/+$/, '');
        if (!outboundOk(base)) { results.push({ node: rp.node, serviceId: rp.serviceId, ok: false, error: t('err.urlDenied') }); continue; }   /* [R309] */
        tok = String(resolveEnvValue(node.token || '') || '');
        opsPin = String(resolveEnvValue(node.opsPin || '') || '');
        authHdr = { Authorization: 'Bearer ' + tok };   /* [B08/SOL-006] 统一 Bearer 头并支持 ${SECRET:...} 解析 */
      } else {
        /* [UC-050] 不在 manual 时回退匹配自动发现节点（优先 nodeId/nodeUrl，再按名称/id/host），用 PSK 联邦鉴权发起请求 */
        const disc = [];
        for (const dp of fedPeers.values()) if (!dp || !dp.manual) {
          const info = (dp && dp.info) || {};
          disc.push({ id: dp && dp.id, name: info.name, host: info.host, apiPort: info.apiPort, manual: false });
        }
        const peer = disc.find(dp => (rp.nodeId && String(dp.id) === String(rp.nodeId)) || (rp.nodeUrl && discPeerBase(dp) === rp.nodeUrl))
          || disc.find(dp => dp.name === rp.node || String(dp.id) === String(rp.node) || dp.host === rp.node);
        if (!peer) { results.push({ node: rp.node, serviceId: rp.serviceId, ok: false, error: t('fed.noManual') }); continue; }
        base = discPeerBase(peer);
        if (!base) { results.push({ node: rp.node, serviceId: rp.serviceId, ok: false, error: t('fed.noApi') }); continue; }
        if (!outboundOk(base)) { results.push({ node: rp.node, serviceId: rp.serviceId, ok: false, error: t('err.urlDenied') }); continue; }
        authHdr = fedAuthHeaders(peer);   /* 发现节点使用 PSK Bearer（无 PSK 时为空，远端鉴权失败返回真实 HTTP 错误而非 noManual） */
        tok = String(resolveEnvValue((db.settings.federation || {}).secret || '') || '');
      }
      const headers = Object.assign({ 'Content-Type': 'application/json' }, authHdr);
      /* D4：停止预检 */
      if (op === 'stop') {
        try {
          const r0 = await fetchFn(`${base}/api/v1/services/${encodeURIComponent(rp.serviceId)}`,
            { headers: authHdr, signal: AbortSignal.timeout(4000) });
          if (r0.status === 404) { results.push({ node: rp.node, serviceId: rp.serviceId, ok: true, skipped: 'not found' }); continue; }
          if (r0.ok) { const j0 = await r0.json(); if (!j0.running) { results.push({ node: rp.node, serviceId: rp.serviceId, ok: true, skipped: 'not running' }); continue; } }
        } catch {}
      }
      try {
        /* [B08/SOL-006] /api/v1/ops 经 handleOps 校验 PIN（lan.ops 开关仍需对端开启）：透传节点配置的 opsPin */
        const opsBody = { serviceId: rp.serviceId, op, confirm: true };
        if (opsPin) opsBody.pin = opsPin;
        const res = await fetchFn(`${base}/api/v1/ops`, { method: 'POST', headers, body: JSON.stringify(opsBody), signal: AbortSignal.timeout(8000) });
        if (!res.ok) {
          const errJson = (typeof res.json === 'function') ? await Promise.resolve().then(() => res.json()).catch(() => null) : null;
          results.push({ node: rp.node, serviceId: rp.serviceId, ok: false, error: (errJson && errJson.error) || ('HTTP ' + res.status) });
          continue;
        }
        /* 方向2：远程健康等待（仅启动）：Bearer 前缀修正 + 连接失败/鉴权失败立即快速失败不空等 30s */
        if (op === 'start') {
          const t0 = Date.now();
          let ready = false;
          while (Date.now() - t0 < fedHealthWaitMs) {
            if (typeof deps.isCancelling === 'function' && deps.isCancelling()) break;
            try {
              const r1 = await fetchFn(`${base}/api/v1/services/${encodeURIComponent(rp.serviceId)}`, { headers: { Authorization: 'Bearer ' + tok }, signal: AbortSignal.timeout(3000) });
              if (r1.ok) { const j1 = await r1.json(); if (j1.health === 'ready') { ready = true; break; } if (!j1.running) break; }
              else break;
            } catch { break; }
            await sleepFn(2000);
          }
          results.push({ node: rp.node, serviceId: rp.serviceId, ok: true, ready });
        } else results.push({ node: rp.node, serviceId: rp.serviceId, ok: true });
      } catch (e2) { results.push({ node: rp.node, serviceId: rp.serviceId, ok: false, error: String(e2.message || e2) }); }
    }
    auditLog('fed.applyProfile', `${p.name} ${op}`);
    return { ok: true, results };
  }
  function fedDeleteProfile(id) {
    const db = getDb();
    db.fedProfiles = (db.fedProfiles || []).filter(x => String(x && x.id) !== String(id || ''));
    saveDb();
    return { ok: true };
  }
  function leaseKey(serviceId, domain) {       /* [v15 P1][D2] 租约键单一构造（写读同键） */
    return `${domain || fedDomain() || '(default)'}|${String(serviceId)}`;
  }
  function pushLeaseStat(domain) {             /* [v15 P5][R333] 冲突统计（firstAt=复核采集起点） */
    const db = getDb();
    db.fedLeaseStats = db.fedLeaseStats || { conflicts: 0, lastAt: 0, byDomain: {} };
    if (!db.fedLeaseStats.firstAt) db.fedLeaseStats.firstAt = Date.now();
    db.fedLeaseStats.conflicts++;
    db.fedLeaseStats.lastAt = Date.now();
    const d = String(domain || fedDomain() || '(none)');
    db.fedLeaseStats.byDomain[d] = (db.fedLeaseStats.byDomain[d] || 0) + 1;
    if (!leaseStatTimer) { leaseStatTimer = setTimeout(() => { leaseStatTimer = null; saveDb(); }, 10000); leaseStatTimer.unref?.(); }
  }
  const fedLeaseFile = () => path.join(getUserData(), 'fed-leases.json');
  function fedLeaseLoad() {
    try { const j = JSON.parse(fs.readFileSync(fedLeaseFile(), 'utf8')); const now = Date.now();
      for (const [k, v] of Object.entries(j || {})) if (v && v.expiresAt > now) fedLeases.set(k, v);
    } catch {}
  }
  let lastLeaseSavedJson = null;   /* [N202] 内容未变不重复原子写盘（默认无租约时不再每 20s 重写空 {}） */
  function fedLeaseSave() {
    const now = Date.now();
    const o = {};
    for (const [k, v] of fedLeases) if (v.expiresAt > now) o[k] = v;
    const json = JSON.stringify(o);
    if (json === lastLeaseSavedJson) return Promise.resolve();
    try { return writeJsonAtomicFn(fedLeaseFile(), json).then(() => { lastLeaseSavedJson = json; }).catch(e => console.warn('[LSM] 联邦租约保存失败:', e.message)); } catch (e) { console.warn('[LSM] 联邦租约保存失败:', e.message); }   /* [F-16] 原子写 */
  }
  function fedClaimLocal(serviceId) {          /* 本机认领（含持久化，防重启双跑窗口） */
    const now = Date.now();
    const old = fedLeases.get(leaseKey(serviceId));
    if (old && !isSelfLease(old) && old.expiresAt > now) return false;   /* [UC-051] 优先按 holderId 判他人 */
    fedLeases.set(leaseKey(serviceId), { serviceId: String(serviceId), holder: fedSelfName(), holderId: selfId(), expiresAt: now + 60000, domain: fedDomain() });
    fedLeaseSave();
    return true;
  }
  function fedBroadcastClaim(serviceId) {
    try {
      const msg = fedSign({ app: 'lsm-claim', v: 1, serviceId, holder: fedSelfName(), holderId: selfId(), expiresAt: Date.now() + 60000, domain: fedDomain() });   /* [UC-051] holderId 在 fedSign 对象内纳入 HMAC */
      if (fedSock) { fedSock.setBroadcast(true); const mbuf = Buffer.isBuffer(msg) ? msg : Buffer.from(String(msg), 'utf8'); fedSock.send(mbuf, 0, mbuf.length, 9930, '255.255.255.255', () => {});   /* [B06/SOL-011] 字节长度 */ }
    } catch {}
  }
  function fedGuardCheck(pRaw) {
    const db = getDb();
    const name = String((sanitizeDeep(pRaw) || {}).name || '');
    if (!name || !((db.settings.federation || {}).guard)) return { ok: true, conflicts: [] };
    const conflicts = [];
    const now = Date.now();
    for (const r of (fedLastResults || [])) if (r.ok)
      for (const s of (r.services || [])) if (s.running && s.name === name)
        conflicts.push({ node: r.peer.name || r.peer.host });
    let leaseConflict = false;
    const dom = fedDomain();
    /* [B08/SOL-057] 只统计与传入目标服务（或其所属方案服务集合）匹配的租约键，无关服务租约不误报不累加 */
    const targetIds = new Set([name]);
    for (const s of (db.services || [])) if (s && (s.name === name || String(s.id) === name)) targetIds.add(String(s.id));
    for (const pr of [...(db.fedProfiles || []), ...(db.profiles || [])])
      if (pr && pr.name === name && Array.isArray(pr.placement || pr.serviceIds)) {
        for (const item of (pr.placement || pr.serviceIds)) targetIds.add(String(item && typeof item === 'object' ? item.serviceId : item));
      }
    for (const [lk, l] of fedLeases) {
      if (!l || isSelfLease(l) || l.expiresAt <= now) continue;
      if (l.domain && dom && l.domain !== dom) continue;
      const parts = String(lk).split('|');
      const leaseSid = String(l.serviceId || parts[parts.length - 1] || '');
      if (!targetIds.has(leaseSid)) continue;
      conflicts.push({ node: l.holder, lease: true });
      leaseConflict = true;
    }
    if (leaseConflict) pushLeaseStat(dom);                 /* [v15 P5][R333] firstAt 采集起点 */
    return { ok: true, conflicts: [...new Map(conflicts.map(c => [c.node, c])).values()] };
  }
  async function ftsFedSearch(pRaw) {
    const p = sanitizeDeep(pRaw) || {};
    const local = await ftsSearch({ q: p.q, stream: p.stream || 'all', limit: 50 }).catch(() => ({ ok: false, results: [] }));
    const out = { ok: true, results: (local.results || []).map(r => ({ ...r, origin: fedSelfName() })),
      nodes: [{ name: fedSelfName(), ok: !!local.ok }] };
    const jobs = [];
    for (const peer of fedList()) {
      const base = peer.manual ? peer.host : (peer.apiPort ? `http://${peer.host}:${coercePort(peer.apiPort, 9929)}` : null);
      if (!base || !outboundOk(base)) continue;   /* [R309] */
      jobs.push((async () => {
        try {
          const r = await fetchFn(`${base}/api/v1/search?q=${encodeURIComponent(String(p.q || ''))}&limit=50`,
            { headers: fedAuthHeaders(peer), signal: AbortSignal.timeout(3000) });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const jj = await r.json();
          out.nodes.push({ name: peer.name || peer.host, ok: true });
          for (const res of (jj.results || [])) out.results.push({ ...res, origin: peer.name || peer.host });
        } catch { out.nodes.push({ name: peer.name || peer.host, ok: false }); }
      })());
    }
    await Promise.all(jobs);
    out.results.sort((a, b) => b.ts - a.ts);
    out.results = out.results.slice(0, Math.max(50, Number(p.limit) || 200));
    return out;
  }

  /* ==================== [N130 R230/R231] gossip v2：单播增量 + 分区愈合 ==================== */
  function ensureGossipState() {
    if (gossipState) return gossipState;
    const f = (getDb().settings && getDb().settings.federation) || {};
    const id = String(f.id || 'self').slice(0, 64) || 'self';
    gossipState = gossip.createGossipState(id, nowFn());
    return gossipState;
  }
  function fedGossipSnapshot() {
    const db = getDb();
    const services = {};
    for (const s of (db.services || [])) {
      if (!s || !s.id) continue;
      const id = String(s.id).slice(0, 128);
      services[id] = { id, name: String(s.name || ''), type: String(s.type || ''), note: String(s.note || '').slice(0, 200),
        tags: Array.isArray(s.tags) ? s.tags.slice(0, 20).map(String) : [], archived: !!s.archived };
    }
    const profiles = {};
    for (const p of (db.profiles || [])) {
      if (!p || !p.id) continue;
      const id = String(p.id).slice(0, 128);
      profiles[id] = { id, name: String(p.name || ''), serviceIds: Array.isArray(p.serviceIds) ? p.serviceIds.slice(0, 200).map(String) : [] };
    }
    const alerts = {};
    for (const a of (db.alertHistory || []).slice(0, 20)) {
      if (!a) continue;
      const id = `${a.ts || 0}:${a.id || 'x'}:${a.kind || ''}`.slice(0, 128);
      alerts[id] = { ts: Number(a.ts) || 0, id: String(a.id || ''), name: String(a.name || ''), kind: String(a.kind || ''),
        services: String(a.services || ''), cond: String(a.cond || '') };
    }
    return { services, profiles, alerts };
  }
  function syncGossipLocal() {
    const st = ensureGossipState();
    return gossip.syncSnapshot(st, fedGossipSnapshot(), { now: nowFn(), tombstoneLimit: 200 });
  }
  function fedGossipDelta(payload = {}) {
    const st = ensureGossipState();
    syncGossipLocal();
    const p = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
    const since = gossip.normalizeKnown(p.since);
    const full = p.full === true;
    const delta = gossip.buildDelta(st, since, { full, limit: full ? 1000 : 200, now: nowFn() });
    gossipStats.sent += delta.entries.length;
    return Object.assign({ ok: true }, delta);
  }
  function gossipBase(peer) {
    if (!peer) return null;
    if (peer.manual) return String(peer.host || '').replace(/\/+$/, '');
    return peer.apiPort ? `http://${peer.host}:${coercePort(peer.apiPort, 9929)}` : null;
  }
  function gossipCandidates() {
    const out = [];
    for (const peer of fedList()) {
      const base = gossipBase(peer);
      if (!base || !outboundOk(base)) continue;
      out.push({ id: String(peer.id || base), name: peer.name || peer.host, base, peer });
    }
    return out;
  }
  async function syncGossipPeer(cand, { full = false } = {}) {
    const st = ensureGossipState();
    let pulled = 0, changed = 0;
    for (let page = 0; page < 5; page++) {
      const body = JSON.stringify({ node: st.node, since: gossip.versionVector(st), full: page === 0 && !!full });
      const r = await fetchFn(cand.base + '/api/v1/federation/gossip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...fedAuthHeaders(cand.peer || cand) },
        body,
        signal: AbortSignal.timeout(3000),
      });
      if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
      const j = await r.json();
      const res = gossip.applyDelta(st, j);
      pulled += res.applied;
      changed += res.changed;
      gossipStats.pulled += res.applied;
      gossipStats.changed += res.changed;
      if (!j.more) break;
    }
    return { ok: true, pulled, changed };
  }
  async function gossipHealthEvent(peerId, cand, event, now) {
    if (event === 'partition') {
      gossipStats.partitions++;
      gossipStats.lastPartitionAt = now;
      auditLog('fed.partition', `${peerId} down`);
      send('fed:partition', { peer: peerId, state: 'partition' });
      return 0;
    }
    if (event === 'heal') {
      let applied = 0, err = '';
      try { applied = (await syncGossipPeer(cand, { full: true })).pulled; }
      catch (e) { err = String((e && e.message) || e).slice(0, 120); }
      gossipStats.heals++;
      gossipStats.lastHealAt = now;
      auditLog('fed.partitionHeal', `${peerId} full=${applied}${err ? ' err=' + err : ''}`);
      send('fed:partition', { peer: peerId, state: 'heal', applied, error: err || null });
      return applied;
    }
    return 0;
  }
  async function fedGossipLoop() {
    if (gossipInFlight) return { ok: false, skipped: 'inflight' };
    gossipInFlight = true;
    try {
      const f = (getDb().settings && getDb().settings.federation) || {};
      if (f.gossip === false) return { ok: true, skipped: 'disabled' };
      /* [N208-B6B] 联邦未显式开启 gossip/可发现、无手动与已发现对端且无已知远端向量时廉价早退，不做全量本地合并 */
      const knownPeers = gossipState ? Object.keys(gossipState.known || {}).length : 0;
      if (!f.gossip && !f.discoverable && !(Array.isArray(f.manual) && f.manual.length) && fedPeers.size === 0 && knownPeers <= 1) {
        return { ok: true, skipped: 'disabled' };
      }
      const now = nowFn();
      const st = ensureGossipState();
      syncGossipLocal();
      const candidates = gossipCandidates();
      const byId = new Map(candidates.map(c => [c.id, c]));
      const k = Math.min(10, Math.max(1, Math.floor(Number(f.gossipK) || 2)));
      const healthOpts = {
        downAfterMs: Number.isFinite(Number(f.gossipDownMs)) ? Math.max(0, Number(f.gossipDownMs)) : 30000,
        minHealIntervalMs: Number.isFinite(Number(f.gossipHealCooldownMs)) ? Math.max(0, Number(f.gossipHealCooldownMs)) : 30000,
      };
      const round = gossipRound++;
      const selected = gossip.pickGossipPeers([...byId.keys()], k, round);
      const events = [];
      let attempted = 0, succeeded = 0, changed = 0;
      for (const id of selected) {
        const cand = byId.get(id);
        if (!cand) continue;
        attempted++;
        let ok = false, err = '';
        try { const res = await syncGossipPeer(cand, { full: false }); ok = true; changed += res.changed; }
        catch (e) { err = String((e && e.message) || e).slice(0, 120); }
        if (err) gossipStats.lastError = err;
        if (ok) succeeded++;
        const h = gossip.advancePeerHealth(gossipHealth.get(id), ok, now, healthOpts);
        gossipHealth.set(id, h.state);
        if (h.event) {
          events.push({ peer: id, event: h.event });
          changed += await gossipHealthEvent(id, cand, h.event, now);
        }
      }
      /* 未被选中的发现节点：仅依据 UDP lastSeen 判定失联（不误报恢复；恢复需成功同步） */
      for (const cand of candidates) {
        if (byId.has(cand.id) && selected.includes(cand.id)) continue;
        const raw = cand.peer;
        if (raw && raw.discovered && raw.lastSeen && now - raw.lastSeen > 30000) {
          const h = gossip.advancePeerHealth(gossipHealth.get(cand.id), false, now, healthOpts);
          gossipHealth.set(cand.id, h.state);
          if (h.event) {
            events.push({ peer: cand.id, event: h.event });
            changed += await gossipHealthEvent(cand.id, cand, h.event, now);
          }
        }
      }
      if (succeeded > 0) gossip.clearDirty(st);
      gossipStats.rounds++;
      gossipStats.lastRoundAt = now;
      return { ok: true, round, selected, attempted, succeeded, changed, events };
    } finally {
      gossipInFlight = false;
    }
  }
  function fedGossipStats() {
    const st = gossipState;
    const peers = {};
    for (const [id, h] of gossipHealth) {
      peers[id] = { reachable: h.reachable !== false, partitioned: !!h.partitioned, downSince: h.downSince || 0,
        lastEventAt: h.lastEventAt || 0, lastHealAt: h.lastHealAt || 0, lastCheckAt: h.lastCheckAt || 0 };
    }
    const counts = st ? {
      services: Object.keys(st.items.services || {}).length,
      profiles: Object.keys(st.items.profiles || {}).length,
      alerts: Object.keys(st.items.alerts || {}).length,
    } : { services: 0, profiles: 0, alerts: 0 };
    return {
      node: st ? st.node : null, clock: st ? st.clock : 0,
      vector: st ? gossip.versionVector(st) : {},
      dirty: st ? gossip.dirtyCount(st) : 0, counts,
      rounds: gossipStats.rounds, pulled: gossipStats.pulled, changed: gossipStats.changed, sent: gossipStats.sent,
      partitions: gossipStats.partitions, heals: gossipStats.heals,
      lastRoundAt: gossipStats.lastRoundAt, lastPartitionAt: gossipStats.lastPartitionAt,
      lastHealAt: gossipStats.lastHealAt, lastError: gossipStats.lastError,
      peers,
    };
  }

  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js */
    ipcHandle('fed:peers', () => fedList());
    ipcHandle('fed:add', (e, pRaw) => fedAdd(pRaw));
    ipcHandle('fed:remove', (e, { url }) => fedRemove(url));
    ipcHandle('fed:refresh', () => fedRefresh());
    ipcHandle('fed:overview', () => fedOverview());
    ipcHandle('fed:profileSnapshot', () => fedProfileSnapshot());
    ipcHandle('fed:applyProfile', (e, pRaw) => fedApplyProfile(pRaw));
    ipcHandle('fed:deleteProfile', (e, { id }) => fedDeleteProfile(id));
    ipcHandle('fed:guardCheck', (e, pRaw) => fedGuardCheck(pRaw));
    ipcHandle('fts:fedSearch', (e, pRaw) => ftsFedSearch(pRaw));
  }

  return {
    startFed, stopFed, restartFed, fedList, fedSettings, fedSign, fedVerify, fedMac, fedDomain, fedMergePeers, fedSelfName, selfId, isSelfLease,
    fedPeers, fedLeases, leaseKey, fedLeaseLoad, fedLeaseSave, fedClaimLocal, fedHubLoop,
    getFedSock: () => fedSock, fedAuthHeaders,
    fedAdd, fedRemove, fedRefresh, fedOverview, fedProfileSnapshot, fedApplyProfile,
    fedDeleteProfile, fedGuardCheck, ftsFedSearch, registerIpc,
    fedGossipDelta, fedGossipLoop, fedGossipStats, fedGossipState: () => gossipState,
  };
}

module.exports = { createFedService };
