/** B08 联邦 gossip/远程方案契约/租约与 UDP 节流/前端列表哨兵与动作反馈/i18n 提示 回归测试（N149） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const dgram = require('dgram');
const { createFedService } = require('../../scripts/fed-service.js');
const { createLanService } = require('../../scripts/lan-service.js');
const { createRestService } = require('../../scripts/rest-service.js');
const { normalizeFedProfile, isValidServiceId } = require('../../scripts/normalize-lib.js');
const gossip = require('../../scripts/fed-gossip-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const closeHttp = srv => new Promise(resolve => {
  if (!srv) return resolve();
  try { srv.closeAllConnections?.(); } catch {}
  let done = false;
  const fin = () => { if (!done) { done = true; resolve(); } };
  try { srv.close(fin); } catch { fin(); }
  setTimeout(fin, 1500).unref?.();
});
const listenHttp = (srv, port, host) => new Promise((resolve, reject) => {
  const onErr = e => { srv.off('listening', onOk); reject(e); };
  const onOk = () => { srv.off('error', onErr); resolve(); };
  srv.once('error', onErr); srv.once('listening', onOk);
  srv.listen(port, host);
});
async function freePort() {
  const srv = net.createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const p = srv.address().port;
  await new Promise(r => srv.close(r));
  return p;
}

/** 将 src/js 下模块复制到临时目录并改写 import specifier 为桩模块，避免 DOM 依赖与模块缓存串扰 */
async function importWithStubs(rel, stubs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b08-fe-'));
  let src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  let idx = 0;
  const loadedStubs = [];
  const extraCompStubs = {
    './components/lanSecurityPanel.js': `export function lanSecurityMarkup(){ return ''; }\nexport function hydrateLanSecurity(){ return Promise.resolve(); }\nexport async function runGenerateRecoveryCodes(){ return {ok:false}; }\nexport function clearShownRecoveryCodes(){}\nexport async function copyShownRecoveryCodes(){ return {ok:false}; }\nexport async function runRenameBioCred(){ return {ok:false}; }\nexport async function runDeleteBioCred(){ return {ok:false}; }`,
    '../components/lanSecurityPanel.js': `export function lanSecurityMarkup(){ return ''; }\nexport function hydrateLanSecurity(){ return Promise.resolve(); }`,
    './components/sloPanel.js': `export async function loadSloPanel(){ return null; }\nexport async function refreshSloDom(){ return null; }`,
  };
  const extrasOnly = Object.fromEntries(Object.entries(extraCompStubs).filter(([spec]) => !(spec in stubs) && src.includes(`from '${spec}'`)));
  /* 原 stubs 键序保持在前，避免改变调用方按 stubsLoaded 下标取桩的顺序 */
  const mergedStubs = Object.assign({}, stubs, extrasOnly);
  for (const [spec, content] of Object.entries(mergedStubs)) {

    const fileName = `stub-${idx++}.mjs`;
    src = src.split(`from '${spec}'`).join(`from './${fileName}'`);
    const fp = path.join(tmp, fileName);
    fs.writeFileSync(fp, content, 'utf8');
    loadedStubs.push(pathToFileURL(fp).href);
  }
  const base = path.basename(rel).replace(/\.js$/, '');
  const copyPath = path.join(tmp, `${base}-copy.mjs`);
  fs.writeFileSync(copyPath, src, 'utf8');
  const mod = await import(pathToFileURL(copyPath).href);
  const stubsLoaded = [];
  for (const u of loadedStubs) stubsLoaded.push(await import(u));
  return { mod, stubsLoaded, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('B08 SOL-006（P1）：联邦远程方案对接真实 rest-service 与真实 handleOps（PIN+Bearer 强令牌）远程启停与 ready 轮询成功、负例不假成功且快速失败', async () => {
  const port = await freePort();
  const rDb = {
    settings: {
      api: { enabled: true, port, bind: '127.0.0.1', token: 'api-write-tok-888' },
      lan: { enabled: true, ops: true, pinHash: 'h', pinSalt: 's' },
      federation: { secret: '' },
    },
    services: [{ id: 'svc-remote-1', name: 'RemoteSvc', type: 'node', tags: [], archived: false }],
    profiles: [],
  };
  const rRunning = new Map(), rHealth = new Map(), rMetrics = new Map();
  const rLaunch = [];
  const tmpLan = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b08-lan06-'));
  const lanSvc = createLanService({
    getDb: () => rDb, saveDb() {}, getUserData: () => tmpLan, t: k => k, resolvedLang: () => 'zh-CN',
    send() {}, auditLog() {}, sendWebhook() {}, opsLimiter: () => true,
    launchServiceById: id => { rLaunch.push(id); rRunning.set(id, { mode: 'embedded' }); rHealth.set(id, 'ready'); return { ok: true }; },
    stopServiceById: id => { rRunning.delete(id); return { ok: true }; },
    running: rRunning, healthState: rHealth, lastMetrics: rMetrics, urlState: new Map(),
    closeHttpServer: closeHttp, listenHttp,
    eqToken: (a, b) => a === b,
    scryptVerifyFn: async (pin, salt, ph) => pin === '4321' && ph === 'h',
    verifyAssertionFn: () => ({ ok: false }), writeJsonAtomicFn: async () => {},
  });
  const restSvc = createRestService({
    getDb: () => rDb, saveDb() {}, resolveEnvValue: v => v, outboundOk: () => true, t: k => k, auditLog() {},
    ftsSearch: async () => ({ ok: true, results: [] }), running: rRunning, healthState: rHealth, lastMetrics: rMetrics,
    alertsApiPayload: () => ({}), svcUrlsMain: () => [],
    handleOps: b => lanSvc.handleOps(b),
    fedList: () => [], fedLeases: new Map(), applyProfileById: () => ({ ok: true }),
    appVersion: () => '15.0.2', closeHttpServer: closeHttp, listenHttp,
    sendWebhook() {}, sendNtfy() {},
    setIntervalFn: (fn, ms) => { const h = setInterval(fn, ms); h.unref?.(); return h; },
  });
  await restSvc.startApiServer();
  const base = `http://127.0.0.1:${port}`;
  const seenReqs = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b08-fed06-'));
  try {
    const manualNode = { url: base, token: 'api-write-tok-888', opsPin: '4321', name: 'NodeR' };
    const lDb = { settings: { federation: { id: 'self-id', name: 'me', domain: '', manual: [manualNode] } }, services: [], fedProfiles: [{ id: 'prof-remote-01', name: 'PR', placement: [{ serviceId: 'svc-remote-1', node: 'NodeR' }] }] };
    const fedSvc = createFedService({
      getDb: () => lDb, saveDb() {}, uuid: () => crypto.randomUUID(), resolveEnvValue: v => v,
      outboundOk: () => true, t: k => k, send() {}, auditLog() {}, sendWebhook() {},
      lanIp: () => '127.0.0.1', appVersion: () => '15.0.2', getUserData: () => tmp,
      running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => {},
      ftsSearch: async () => ({ ok: true, results: [] }),
      fetchFn: (u, opts = {}) => { seenReqs.push({ url: String(u), method: opts.method || 'GET', auth: (opts.headers || {}).Authorization }); return fetch(u, opts); },
      sleepFn: ms => new Promise(r => setTimeout(r, Math.min(ms, 50))),
    });

    // 正例 1：正确 opsPin + 正确 api.token（Bearer 前缀健康轮询）→ start 成功且 ready:true
    const t0 = Date.now();
    const r1 = await fedSvc.fedApplyProfile({ id: 'prof-remote-01', op: 'start' });
    assert.equal(r1.ok, true);
    assert.equal(r1.results[0].ok, true, `远程 start 应 ok:true（实际 ${JSON.stringify(r1.results[0])}）`);
    assert.equal(r1.results[0].ready, true, '远程健康轮询应拿到 health=ready 使 ready:true');
    assert.ok(rLaunch.includes('svc-remote-1'), '真实 handleOps 调用了 launchServiceById');
    const healthPolls = seenReqs.filter(x => x.method === 'GET' && x.url.includes('/api/v1/services/svc-remote-1'));
    assert.ok(healthPolls.length > 0, '发起了健康轮询');
    assert.ok(healthPolls.every(h => h.auth === 'Bearer api-write-tok-888'), `健康轮询 Authorization 须带 'Bearer ' 前缀（实际 ${healthPolls.map(h => h.auth).join(',')}）`);
    assert.ok(Date.now() - t0 < 5000, 'ready 后立即返回不空等');

    // 正例 2：远程 stop 走真实 handleOps → ok:true
    const rStop = await fedSvc.fedApplyProfile({ id: 'prof-remote-01', op: 'stop' });
    assert.equal(rStop.results[0].ok, true, '远程 stop 经真实 handleOps 成功: ' + JSON.stringify(rStop.results[0]));

    // 负例 1：节点未配置执行 PIN（opsPin）→ 真实 handleOps 拒绝，绝不假报 ok:true
    delete manualNode.opsPin;
    rRunning.set('svc-remote-1', { mode: 'embedded' }); rHealth.set('svc-remote-1', 'ready');
    const n1 = await fedSvc.fedApplyProfile({ id: 'prof-remote-01', op: 'start' });
    assert.equal(n1.results[0].ok, false, `未配置 PIN 时必须如实失败（实际 ${JSON.stringify(n1.results[0])}）`);

    // 负例 2：错误 opsPin → 失败
    manualNode.opsPin = 'wrong-pin-999';
    const n2 = await fedSvc.fedApplyProfile({ id: 'prof-remote-01', op: 'start' });
    assert.equal(n2.results[0].ok, false, '错误 PIN 时远程 start 必须失败');

    // 负例 3：ops POST 成功但健康轮询连接失败 → 首次失败立即快速 break，不空转等待 30s
    manualNode.opsPin = '4321';
    let polls = 0;
    const fedFastFail = createFedService({
      getDb: () => lDb, saveDb() {}, uuid: () => crypto.randomUUID(), resolveEnvValue: v => v,
      outboundOk: () => true, t: k => k, send() {}, auditLog() {}, sendWebhook() {},
      lanIp: () => '127.0.0.1', appVersion: () => '15.0.2', getUserData: () => tmp,
      running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => {},
      ftsSearch: async () => ({ ok: true, results: [] }),
      fetchFn: async (u) => {
        const us = String(u);
        if (us.endsWith('/api/v1/ops')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        polls++;
        if (polls <= 2) throw new Error('ECONNREFUSED simulated');
        return { ok: true, json: async () => ({ running: false, health: null }) };
      },
      sleepFn: () => new Promise(r => setTimeout(r, 15)),
    });
    const tf = Date.now();
    const rf = await fedFastFail.fedApplyProfile({ id: 'prof-remote-01', op: 'start' });
    const elapsed = Date.now() - tf;
    assert.equal(rf.results[0].ok, true);
    assert.equal(rf.results[0].ready, false);
    assert.equal(polls, 1, `健康轮询首次连接失败应立即 break 快速失败（实际轮询 ${polls} 次，耗时 ${elapsed}ms）`);
    assert.ok(elapsed < 1500, `健康轮询快速失败耗时应 <1500ms（实际 ${elapsed}ms）`);
  } finally {
    try { restSvc.stopOpenTelemetry(); } catch {}
    await restSvc.stopApiServer();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpLan, { recursive: true, force: true }); } catch {}
  }
});

test('B08 SOL-020（P1）：renderServicesContent 哨兵挂载并 observe，IO 触发后 500 个服务全部渲染，二次渲染断开旧 IO', async () => {
  const services500 = Array.from({ length: 500 }, (_, i) => ({
    id: 'svc-' + i, name: 'Service ' + i, type: 'node', path: 'C:/svc/' + i, tags: [], commands: [], host: 'local', dependsOn: [],
  }));
  const stubs = {
    '../store.js': `export const state = { settings: { card: {} }, terminals: [], health: {}, running: {}, metrics: {}, services: [] };
export const isRunning = () => false;
export const visibleServices = () => globalThis.__b08Visible;
export const svcUrls = () => [];`,
    '../ui.js': `export const esc = s => String(s ?? '');
export const iconHtml = () => '<i></i>';
export const TYPE_META = new Proxy({}, { get: () => ({ color: '#fff' }) });
export const typeLabel = t => t;`,
    '../i18n.js': `export const t = k => k;`,
  };
  const { mod, cleanup } = await importWithStubs('src/js/views/services.js', stubs);
  const observed = [], instances = [];
  globalThis.__b08Visible = services500;
  globalThis.IntersectionObserver = class {
    constructor(cb, opts) { this.cb = cb; this.opts = opts; this.disconnects = 0; instances.push(this); }
    observe(el) { observed.push(el); }
    unobserve() {}
    disconnect() { this.disconnects++; }
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement(tag) { return { tag, className: '', removed: false, parentNode: null, remove() { this.removed = true; if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); } } }; },
    querySelectorAll() { return []; }, getElementById() { return null; },
  };
  try {
    let inserted = '';
    const hostChildren = [];
    const hostEl = {
      children: hostChildren,
      insertAdjacentHTML(pos, html) { inserted += html; },
      appendChild(c) { if (!hostChildren.includes(c)) hostChildren.push(c); c.parentNode = hostEl; return c; },
      removeChild(c) { const i = hostChildren.indexOf(c); if (i >= 0) hostChildren.splice(i, 1); },
    };
    const content = { _html: '', set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; }, querySelector() { return hostEl; }, querySelectorAll() { return []; } };
    mod.renderServicesContent(content, { services: services500, terminals: [], layout: 'grid', settings: { card: {} } });
    assert.ok(observed.length >= 1, `哨兵必须被 IntersectionObserver.observe（实际 observe 次数 ${observed.length}）`);
    assert.ok(observed[0] && observed[0].className === 'svc-sentinel', 'observe 的目标为 svc-sentinel 哨兵节点');
    assert.ok(hostChildren.includes(observed[0]) || inserted.includes('svc-sentinel'), '哨兵已挂载到宿主容器末尾');

    for (let i = 0; i < 30; i++) {
      const cardsSoFar = (inserted.match(/class="card /g) || []).length;
      if (cardsSoFar >= 500) break;
      const ioInst = instances[0];
      ioInst.cb([{ isIntersecting: true }]);
    }
    const totalCards = (inserted.match(/class="card /g) || []).length;
    assert.equal(totalCards, 500, `IO 持续触发后全部 500 张卡片完成挂载（实际 ${totalCards}）`);
    assert.ok(instances[0].disconnects >= 1, '全部渲染完成后 IO 自行断开');

    // 在一个尚未挂载完（IO 仍活跃）的列表基础上重新渲染，旧活跃 IO 必须被断开
    mod.renderServicesContent(content, { services: services500, terminals: [], layout: 'grid', settings: { card: {} } });
    const activeIo = instances.at(-1);
    assert.equal(activeIo.disconnects, 0, '新 IO 处于活跃观察期');
    mod.renderServicesContent(content, { services: services500.slice(0, 30), terminals: [], layout: 'grid', settings: { card: {} } });
    assert.ok(activeIo.disconnects >= 1, '重渲染/过滤变化时主动断开仍活跃的旧 IO 防泄漏');
  } finally {
    delete globalThis.IntersectionObserver;
    if (prevDoc) globalThis.document = prevDoc; else delete globalThis.document;
    delete globalThis.__b08Visible;
    cleanup();
  }
});

test('B08 SOL-054：normalizeFedProfile 严格校验安全字符串 id，fedApplyProfile/fedDeleteProfile 字符串一致', () => {
  for (const bad of [123, { x: 1 }, ['a'], '"><script>', '..\\evil', 'ab', null, undefined]) {
    const fp = normalizeFedProfile({ id: bad, name: 'p' });
    assert.equal(typeof fp.id, 'string', `输入 ${JSON.stringify(bad)} 生成字符串 id`);
    assert.ok(isValidServiceId(fp.id), `生成安全格式 id（实际 ${fp.id}）`);
  }
  const goodId = crypto.randomUUID();
  assert.equal(normalizeFedProfile({ id: goodId, name: 'p' }).id, goodId, '已合法的安全 id 原样保留');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b08-nfp-'));
  try {
    const db = { settings: { federation: {} }, services: [], fedProfiles: [{ id: 12345, name: 'old-num', placement: [] }] };
    const svc = createFedService({
      getDb: () => db, saveDb() {}, uuid: () => crypto.randomUUID(), resolveEnvValue: v => v, outboundOk: () => true,
      t: k => k, send() {}, auditLog() {}, sendWebhook() {}, lanIp: () => '127.0.0.1', appVersion: () => '1',
      getUserData: () => tmp, running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }),
      stopServiceById: () => {}, ftsSearch: async () => ({ ok: true, results: [] }),
    });
    svc.fedDeleteProfile('12345');
    assert.equal(db.fedProfiles.length, 0, '历史数字 id 方案也能通过字符串比较删除');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('B08 SOL-056：gossip 字典无原型、拒绝 __proto__/constructor 等保留键且不污染原型不推进 known', () => {
  const st = gossip.createGossipState('__proto__node', 1);
  assert.equal(Object.getPrototypeOf(st.known), null, 'state.known 为无原型对象');
  assert.equal(Object.getPrototypeOf(st.items.services), null, 'state.items[kind] 为无原型对象');
  assert.equal(Object.getPrototypeOf(st.local.services), null);
  assert.equal(Object.getPrototypeOf(st.dirty.services), null);

  for (const badId of ['__proto__', 'constructor', 'prototype', 'toString']) {
    assert.throws(() => gossip.localPut(st, 'services', badId, { a: 1 }, 10), /kind\/id|非法/);
  }
  for (const entry of [
    { kind: 'services', id: '__proto__', origin: 'peerX', seq: 10, ts: 10, deleted: false, value: { hacked: 1 } },
    { kind: 'services', id: 'constructor', origin: 'peerX', seq: 10, ts: 10, deleted: false, value: 1 },
    { kind: 'services', id: 'good-id', origin: '__proto__', seq: 10, ts: 10, deleted: false, value: 1 },
    { kind: 'services', id: 'good-id', origin: 'constructor', seq: 10, ts: 10, deleted: false, value: 1 },
  ]) {
    const before = JSON.stringify(st.items);
    const knownBefore = JSON.stringify(st.known);
    assert.throws(() => gossip.applyDelta(st, { v: 2, entries: [entry] }), /非法/);
    assert.equal(JSON.stringify(st.items), before, '非法保留键条目整包拒绝不改 items');
    assert.equal(JSON.stringify(st.known), knownBefore, '拒绝条目时不推进 known 向量');
  }
  // 混合包中含一条保留键也整包原子拒绝（正常条目不得写入、known 不得推进）
  assert.throws(() => gossip.applyDelta(st, { v: 2, entries: [
    { kind: 'services', id: 'normal-svc-1', origin: 'peerGood', seq: 99, ts: 99, deleted: false, value: { ok: 1 } },
    { kind: 'services', id: '__proto__', origin: 'peerGood', seq: 100, ts: 100, deleted: false, value: 1 },
  ] }), /非法/);
  assert.equal(st.items.services['normal-svc-1'], undefined, '原子拒绝时同包正常条目不写入');
  assert.equal(st.known['peerGood'], undefined, '原子拒绝时不为 peerGood 推进 known 向量');
  // 验证正常 origin/id 正常工作且原型不受污染
  const ok = gossip.applyDelta(st, { v: 2, entries: [{ kind: 'services', id: 'svc-ok-1234', origin: 'peerA', seq: 5, ts: 50, deleted: false, value: { name: 'N' } }] });
  assert.equal(ok.changed, 1);
  assert.equal(st.items.services['svc-ok-1234'].value.name, 'N');
  assert.equal(({}).polluted, undefined, 'Object.prototype 未被污染');
});

test('B08 SOL-072：trimTombstones 对全部来源（含远端 origin）统一按最老优先裁剪到上限且墓碑抑制复活仍有效', () => {
  const st = gossip.createGossipState('LOCAL', 1000);
  // 注入 5 个远端来源的墓碑共 10 条（ts 递增）
  const entries = [];
  for (let r = 0; r < 5; r++) {
    for (let j = 0; j < 2; j++) {
      entries.push({ kind: 'services', id: `remote-item-${r}-${j}`, origin: `origin-${r}`, seq: j + 1, ts: 100 + r * 10 + j, deleted: true, value: null });
    }
  }
  gossip.applyDelta(st, { v: 2, entries });
  const before = Object.values(st.items.services).filter(x => x.deleted).length;
  assert.equal(before, 10);
  gossip.syncSnapshot(st, { services: {}, profiles: {}, alerts: {} }, { now: 2000, tombstoneLimit: 2 });
  const tombs = Object.values(st.items.services).filter(x => x.deleted);
  assert.ok(tombs.length <= 2, `全来源墓碑裁剪后数量 <= 2（实际 ${tombs.length}，远端墓碑不得无限残留）`);
  assert.deepEqual(tombs.map(t => t.id).sort(), ['remote-item-4-0', 'remote-item-4-1'], '保留 ts 最新（最大）的 2 条墓碑');

  // 抑制复活验证：远端墓碑未被误删时，较旧 seq 的 put 不得让已删条目复活
  const st2 = gossip.createGossipState('LOCAL2', 1000);
  gossip.applyDelta(st2, { v: 2, entries: [{ kind: 'services', id: 'resurrect-check', origin: 'peerR', seq: 10, ts: 500, deleted: true, value: null }] });
  gossip.applyDelta(st2, { v: 2, entries: [{ kind: 'services', id: 'resurrect-check', origin: 'peerR', seq: 5, ts: 400, deleted: false, value: { name: 'OLD' } }] });
  assert.equal(st2.items.services['resurrect-check'].deleted, true, '新墓碑抑制旧版本复活');
});

test('B08 SOL-133（S-5 建议）：syncSnapshot 复用 localPut/localDelete 收敛写入路径且计数不变', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/fed-gossip-lib.js'), 'utf8');
  const i = src.indexOf('function syncSnapshot(');
  assert.ok(i >= 0);
  const body = src.slice(i, src.indexOf('\nfunction ', i + 10) > 0 ? src.indexOf('\nfunction ', i + 10) : src.indexOf('\nfunction normalizeEntry', i));
  assert.ok(body.includes('localPut('), 'syncSnapshot 必须复用 localPut');
  assert.ok(!body.includes('writeLocal('), 'syncSnapshot 内不再直接调用底层 writeLocal 复制对比/写逻辑');

  const st = gossip.createGossipState('SYNC', 100);
  const r1 = gossip.syncSnapshot(st, { services: { a: { x: 1 }, b: { x: 2 } }, profiles: {}, alerts: {} }, { now: 101 });
  assert.deepEqual(r1, { changed: 2, put: 2, deleted: 0 });
  const rSame = gossip.syncSnapshot(st, { services: { a: { x: 1 }, b: { x: 2 } }, profiles: {}, alerts: {} }, { now: 102 });
  assert.deepEqual(rSame, { changed: 0, put: 0, deleted: 0 });
  const r2 = gossip.syncSnapshot(st, { services: { a: { x: 9 } }, profiles: {}, alerts: {} }, { now: 103 });
  assert.deepEqual(r2, { changed: 2, put: 1, deleted: 1 });
  assert.equal(st.items.services.b.deleted, true);
});

test('B08 SOL-057：fedGuardCheck 租约冲突只匹配目标服务（按 serviceId/服务名/域），无关租约不误报不累加统计', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b08-g57-'));
  const now = Date.now();
  const db = {
    settings: { federation: { id: 'self', name: 'me', guard: true, domain: 'd1' } },
    services: [{ id: 'svc-uuid-1111', name: '显示名甲' }],
    fedProfiles: [],
  };
  try {
    const svc = createFedService({
      getDb: () => db, saveDb() {}, uuid: () => crypto.randomUUID(), resolveEnvValue: v => v, outboundOk: () => true,
      t: k => k, send() {}, auditLog() {}, sendWebhook() {}, lanIp: () => '127.0.0.1', appVersion: () => '1',
      getUserData: () => tmp, running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }),
      stopServiceById: () => {}, ftsSearch: async () => ({ ok: true, results: [] }), writeJsonAtomicFn: async () => {},
    });
    svc.fedLeases.set(svc.leaseKey('other-service-id', 'd1'), { holder: 'other-holder', expiresAt: now + 60000, domain: 'd1' });
    const g1 = svc.fedGuardCheck({ name: '显示名甲' });
    assert.deepEqual(g1.conflicts, [], `无关服务租约不得计入冲突（实际 ${JSON.stringify(g1.conflicts)}）`);
    assert.ok(!db.fedLeaseStats || !db.fedLeaseStats.conflicts, '无关租约不得累加 pushLeaseStat 冲突计数');

    // 传 serviceId 精确匹配
    const g2 = svc.fedGuardCheck({ name: 'other-service-id' });
    assert.deepEqual(g2.conflicts, [{ node: 'other-holder', lease: true }], '对目标 serviceId 应报告租约冲突');
    assert.equal(db.fedLeaseStats.conflicts, 1);

    // 传显示名映射到 db.services 中的 id 后匹配
    svc.fedLeases.set(svc.leaseKey('svc-uuid-1111', 'd1'), { holder: 'other-holder-2', expiresAt: now + 60000, domain: 'd1' });
    const g3 = svc.fedGuardCheck({ name: '显示名甲' });
    assert.ok(g3.conflicts.some(c => c.node === 'other-holder-2'), `按显示名解析目标服务后匹配对应租约（实际 ${JSON.stringify(g3.conflicts)}）`);

    // 过期租约不算冲突
    svc.fedLeases.set(svc.leaseKey('expired-svc', 'd1'), { holder: 'exp-holder', expiresAt: now - 1000, domain: 'd1' });
    assert.equal(svc.fedGuardCheck({ name: 'expired-svc' }).conflicts.length, 0, '已过期租约不计冲突');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('B08 SOL-059 + SOL-108：操作 handler 检查 r.ok===false 不弹假成功；cfgsvc approve/reject 共享实现且显式传布尔', async () => {
  const stubs = {
    './ui.js': `export const box = { api: {}, toasts: [], confirm: true, prompts: [] };
export const api = new Proxy({}, { get: (_, k) => (...a) => box.api[k](...a) });
export const toast = (...a) => { box.toasts.push(a); };
export const confirmDialog = async () => box.confirm;
export const promptDialog = async () => box.prompts.shift() ?? null;`,
    './i18n.js': `export const t = k => k;`,
    './store.js': `export const state = { settings: {}, agentProposals: [] }; export const reload = async () => { state.reloads = (state.reloads || 0) + 1; };`,
    './app-tools.js': `export const showMarketList = async () => {}; export const exportAlertsCsv = async () => {}; export const exportAlertsPng = async () => {};`,
  };
  const { mod, stubsLoaded, cleanup } = await importWithStubs('src/js/app-actions-ops.js', stubs);
  try {
    const box = stubsLoaded[0].box;
    const stateStub = stubsLoaded[2].state;
    const ctx = { renderContent() {}, modals: { alertEditor() {}, refreshMirrorQBox: async () => {}, showProposalDetail: async () => {}, showConfigPreview: async () => {} } };
    const h = mod.createOpsActions(ctx);

    // agent-reject 失败不弹 ag.rejected 成功 toast
    box.toasts.length = 0;
    box.api.agentDecide = async () => ({ ok: false, error: 'E_LOCKED' });
    await h['agent-reject']({ btn: { dataset: { agent: 'p1' } }, a: 'agent-reject' });
    assert.ok(!box.toasts.some(x => x[0] === 'ag.rejected' && x[1] === 'ok'), 'agentDecide 失败时不得提示已驳回');
    assert.ok(box.toasts.some(x => x[1] === 'err'), 'agentDecide 失败须展示错误提示');

    // agent-reject 成功正常提示
    box.toasts.length = 0;
    box.api.agentDecide = async () => ({ ok: true });
    await h['agent-reject']({ btn: { dataset: { agent: 'p1' } }, a: 'agent-reject' });
    assert.ok(box.toasts.some(x => x[0] === 'ag.rejected' && x[1] === 'ok'));

    // fed-profile-del 失败不弹 deleted、不 reload
    box.toasts.length = 0; stateStub.reloads = 0;
    box.api.fedDeleteProfile = async () => ({ ok: false, error: 'E_LOCKED' });
    await h['fed-profile-del']({ btn: { dataset: { profile: 'fp1' } } });
    assert.ok(!box.toasts.some(x => x[0] === 'toast.deleted'), 'fedDeleteProfile 失败不得提示已删除');

    // fed-remove 失败不弹 deleted
    box.toasts.length = 0;
    box.api.fedRemove = async () => ({ ok: false, error: 'E_LOCKED' });
    box.api.fedRefresh = async () => ({ ok: true, results: [] });
    await h['fed-remove']({ btn: { dataset: { url: 'http://n1' } } });
    assert.ok(!box.toasts.some(x => x[0] === 'toast.deleted'), 'fedRemove 失败不得提示已删除');

    // SOL-108：不传 a 字段时 approve 仍传 true、reject 仍传 false（共享实现非靠 a 比较）
    box.api.cfgsvcDecide = async (p) => { box.lastDecide = p; return { ok: true }; };
    await h['cfgsvc-approve']({ btn: { dataset: { prop: 'prop-1' } } });
    assert.deepEqual(box.lastDecide, { id: 'prop-1', approve: true }, 'cfgsvc-approve 不传 a 时也须传 approve:true');
    await h['cfgsvc-reject']({ btn: { dataset: { prop: 'prop-2' } } });
    assert.deepEqual(box.lastDecide, { id: 'prop-2', approve: false }, 'cfgsvc-reject 须传 approve:false');

    // 合并实现去重：源码中两个 handler 体不再逐字节重复且收敛到共享函数
    const src = fs.readFileSync(path.join(ROOT, 'src/js/app-actions-ops.js'), 'utf8');
    assert.ok(src.includes('handleCfgSvcDecide') || src.includes('CfgSvcDecide'), '合并为共享 decide 函数');
  } finally { cleanup(); }
});

test('B08 SOL-097：UDP 发现收包按源 IP 节流、字段限长、非法 id 丢弃、peers 广播合并且仅内容变化时发送', async () => {
  const { EventEmitter } = require('events');
  class FakeSock extends EventEmitter {
    constructor() { super(); this.sentUdp = []; }
    bind(port) { this.boundPort = port; }
    setBroadcast() {}
    send(buf, off, len, port, addr, cb) { this.sentUdp.push({ len, addr }); if (cb) cb(); }
    close() {}
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b08-udp-'));
  const sock = new FakeSock();
  const sentIpc = [];
  const db = { settings: { federation: { id: 'self-udp', name: 'me', domain: '', discoverable: true }, api: {} } };
  try {
    const svc = createFedService({
      getDb: () => db, saveDb() {}, uuid: () => crypto.randomUUID(), resolveEnvValue: v => v, outboundOk: () => true,
      t: k => k, send: (ch, p) => { if (ch === 'fed:peers') sentIpc.push(p); }, auditLog() {}, sendWebhook() {},
      lanIp: () => '127.0.0.1', appVersion: () => '15.0.2', getUserData: () => tmp,
      running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => {},
      ftsSearch: async () => ({ ok: true, results: [] }),
      dgramMod: { createSocket: () => sock }, fedBroadcastMs: 60,
    });
    const origDgramCreate = dgram.createSocket;
    dgram.createSocket = () => sock;
    try { svc.startFed(); } finally { dgram.createSocket = origDgramCreate; }
    assert.equal(svc.getFedSock(), sock, 'startFed 使用测试注入的 fake socket（无真实 UDP 端口占用）');

    // 50 个不同源 IP 的有效包在极短时间到达 → peers 广播合并为少量批次（≤5 次而非 50 次）
    for (let i = 0; i < 50; i++) {
      const m = { app: 'lsm', id: `peer-node-${String(i).padStart(3, '0')}`, name: 'N' + i, host: '10.0.0.' + (i + 1), version: '1', apiPort: 9929, ts: Date.now() };
      sock.emit('message', Buffer.from(JSON.stringify(m)), { address: `192.168.10.${i + 1}` });
    }
    await sleep(250);
    assert.ok(sentIpc.length <= 5, `50 个不同节点发现包合并后 peers 广播次数应 ≤5（实际 ${sentIpc.length}）`);
    assert.ok(svc.fedPeers.size >= 40, `多数合法节点已被收录（实际 ${svc.fedPeers.size}）`);
    const broadBeforeSame = sentIpc.length;

    // 同一批 id 再次到达但字段未变（仅 lastSeen 刷新）→ 不再触发 peers 广播
    for (let i = 0; i < 20; i++) {
      const m = { app: 'lsm', id: `peer-node-${String(i).padStart(3, '0')}`, name: 'N' + i, host: '10.0.0.' + (i + 1), version: '1', apiPort: 9929, ts: Date.now() };
      sock.emit('message', Buffer.from(JSON.stringify(m)), { address: `192.168.11.${i + 1}` });
    }
    await sleep(200);
    assert.equal(sentIpc.length, broadBeforeSame, 'peers 列表内容未变化时不重复广播');

    // 单源 IP 风暴限速：1 秒内同一源 IP 50 个新 id 包，收录数受限
    const sizeBeforeFlood = svc.fedPeers.size;
    for (let i = 0; i < 50; i++) {
      const m = { app: 'lsm', id: `flood-node-${i}`, name: 'F' + i, host: '10.0.9.' + (i % 250), version: '1' };
      sock.emit('message', Buffer.from(JSON.stringify(m)), { address: '203.0.113.99' });
    }
    await sleep(120);
    const addedByFlood = svc.fedPeers.size - sizeBeforeFlood;
    assert.ok(addedByFlood <= 10, `单一来源 IP 洪泛应被令牌桶限速（新增收录 ${addedByFlood} 个）`);

    // 字段限长与类型校验：非法对象 id、超长 id、超长报文不进入 peers 或字段被限长
    const bad1 = { app: 'lsm', id: { evil: 1 }, name: 'bad-id-obj' };
    sock.emit('message', Buffer.from(JSON.stringify(bad1)), { address: '203.0.114.1' });
    const longId = 'x'.repeat(300);
    sock.emit('message', Buffer.from(JSON.stringify({ app: 'lsm', id: longId, name: 'long' })), { address: '203.0.114.2' });
    const giant = Buffer.alloc(10000, 0x61);
    sock.emit('message', giant, { address: '203.0.114.3' });
    sock.emit('message', Buffer.from(JSON.stringify({ app: 'lsm', id: 'valid-id-777', name: 'n'.repeat(5000), host: 'h'.repeat(5000) })), { address: '203.0.114.4' });
    await sleep(150);
    assert.equal(svc.fedPeers.has('[object Object]'), false, '对象 id 不得进入 peers');
    assert.equal(svc.fedPeers.has(longId), false, '超长 id 不得进入 peers');
    if (svc.fedPeers.has('valid-id-777')) {
      const info = svc.fedPeers.get('valid-id-777').info;
      assert.ok(String(info.name || '').length <= 64, `name 字段限长 ≤64（实际 ${String(info.name).length}）`);
      assert.ok(String(info.host || '').length <= 128, 'host 字段限长');
    }
    assert.ok(svc.fedPeers.size <= 256, 'fedPeers 容量有上限保护');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('B08 SOL-083 + SOL-084：死模块与 3 个零调用 ESM 导出已清除，运行库模块导出干净', async () => {
  const rateFile = path.join(ROOT, 'scripts', 'rate' + '-lib.js');
  assert.equal(fs.existsSync(rateFile), false, '零引用死模块 scripts/rate-lib 文件应已删除');

  const i18nMod = await import('../../src/js/i18n.js');
  assert.equal(('set' + 'Lang') in i18nMod, false, 'i18n.js 不再导出死函数 setLang');
  assert.equal(('current' + 'Lang') in i18nMod, false, 'i18n.js 不再导出死函数 currentLang');
  assert.equal(typeof i18nMod.initI18n, 'function');
  assert.equal(typeof i18nMod.t, 'function');

  const fedView = await importWithStubs('src/js/views/fed.js', {
    '../store.js': 'export const state = {};',
    '../ui.js': 'export const api = {}; export const esc = s => String(s ?? "");',
    '../i18n.js': 'export const t = k => k;',
  });
  try {
    assert.equal(('setFed' + 'Peers') in fedView.mod, false, 'fed.js 不再导出死函数 setFedPeers');
    assert.equal(typeof fedView.mod.renderFed, 'function');
  } finally { fedView.cleanup(); }

  // 确认源码标识符本身亦无残留（用拼接避免测试文件字面量干扰外部 grep）
  const srcFiles = ['src/js/i18n.js', 'src/js/views/fed.js', 'src/js/app-subscriptions.js'];
  const forbidden = ['set' + 'Lang', 'current' + 'Lang', 'setFed' + 'Peers'];
  for (const rel of srcFiles) {
    const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const f of forbidden) assert.ok(!txt.includes(f), `${rel} 无 ${f} 残留`);
  }
});

test('B08 SOL-105：market-verify 按钮归位到市场/插件设置 section 而非 Agent section，且动作处理器仍可用', async () => {
  const { mod } = await importWithStubs('src/js/views/settings.js', {
    '../ui.js': 'export const roleAllows = () => true; export const esc = s => String(s ?? "");',
    '../store.js': 'export const state = { agentProposals: [], services: [] };',
    '../i18n.js': 'export const t = k => k;',
  });
  try {
    const content = { innerHTML: '' };
    mod.renderSettings(content, { settings: { card: {}, market: {}, lan: {}, api: {}, metrics: {}, sync: {}, notify: {}, observability: {}, agent: { whitelist: [] }, hotkeys: {} }, plugins: [], workspaces: [], services: [], version: '15.0.2' });
    const html = content.innerHTML;
    const sections = html.split('<section');
    const agentSec = sections.find(s => s.includes('ag.title')) || '';
    const pmSec = sections.find(s => s.includes('pm.title')) || '';
    assert.ok(pmSec.length > 0, '找到市场/插件设置 section');
    assert.ok(!agentSec.includes('data-action="market-verify"'), 'market-verify 按钮不得位于 Agent 设置 section 内');
    assert.ok(pmSec.includes('data-action="market-verify"'), 'market-verify 按钮位于市场/插件设置 section 内');
    assert.equal((html.match(/data-action="market-verify"/g) || []).length, 1, 'market-verify 按钮不重复不遗漏');

    const act = await importWithStubs('src/js/app-actions-ops.js', {
      './ui.js': 'export const api = { marketVerifyChain: async () => ({ ok: true, valid: true, length: 3 }) }; export const toast = () => {}; export const confirmDialog = async () => true; export const promptDialog = async () => null;',
      './i18n.js': 'export const t = k => k;',
      './store.js': 'export const state = {}; export const reload = async () => {};',
      './app-tools.js': 'export const showMarketList = async () => {}; export const exportAlertsCsv = async () => {}; export const exportAlertsPng = async () => {};',
    });
    try {
      const h = act.mod.createOpsActions({ renderContent() {}, modals: {} });
      await h['market-verify']({});
    } finally { act.cleanup(); }
  } finally { /* mod 在临时目录 */ }
});

test('B08 SOL-110：移动操控二次确认提示与实际 3s 两段点击语义一致（中英 opsSub 与 PWA opsOn 均不再写长按）', () => {
  const strings = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/js/i18n-strings.json'), 'utf8'));
  const zh = strings['zh-CN'] || strings.zh || {};
  const en = strings['en'] || {};
  const zhVal = zh['fed.opsSub'] || '';
  const enVal = en['fed.opsSub'] || '';
  assert.ok(!zhVal.includes('长按'), `中文 opsSub 不再写长按: ${zhVal}`);
  assert.ok(zhVal.includes('3 秒') || zhVal.includes('3秒'), '中文 opsSub 说明 3 秒内再次点击');
  assert.ok(!/long-press/i.test(enVal), `英文 opsSub 不再写 long-press: ${enVal}`);
  assert.ok(/3s|3 seconds|two-tap|tap again/i.test(enVal), '英文 opsSub 与两段点击一致');

  const lanSrc = fs.readFileSync(path.join(ROOT, 'scripts/lan-service.js'), 'utf8');
  assert.ok(!lanSrc.includes('长按卡片二次确认') && !lanSrc.includes('long-press to confirm'), 'LAN 页面 opsOn 提示同样修正为两段点击');
});
