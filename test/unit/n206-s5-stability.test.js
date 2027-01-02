/** N206-D（S5 高可行项）：退出日志刷写与 FTS persist ack、Tauri configRollback force 透传、WebAuthn 注册 origin/challenge 强校验测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const vm = require('vm');
const { EventEmitter } = require('events');
const { createLogService } = require('../../scripts/log-service.js');
const { createLifecycleService } = require('../../scripts/lifecycle-service.js');
const { createLanService } = require('../../scripts/lan-service.js');
const { makeRegistrationPayload } = require('../helpers/webauthn-test-fixture.js');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const mkTmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rmTmp = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };
const closeReal = srv => new Promise(resolve => {
  if (!srv) return resolve();
  try { srv.closeAllConnections(); srv.close(() => resolve()); } catch { resolve(); }
  setTimeout(resolve, 1000).unref();
});
const listenReal = (srv, port, host) => new Promise((resolve, reject) => { srv.once('error', reject); srv.once('listening', resolve); srv.listen(port, host); });

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function mkLogSvc(tmp, extra = {}) {
  return createLogService({
    getDb: () => ({ settings: {} }), send: () => {}, logsDir: () => tmp, analysisDir: () => tmp,
    isValidServiceId: id => /^[0-9a-fA-F-]{8,64}$/.test(String(id)), t: k => k, sanitizeDeep: x => x,
    dialog: {}, getAnyWin: () => null, getDownloadsDir: () => tmp,
    proposeAction: () => Promise.resolve(), onOtlp: null, isQuitting: () => true,
    ...extra,
  });
}

test('N206-D-S5-L1 flushAllLogWrites 在 50ms 批量定时器到期前把日志缓冲真实刷入磁盘', async () => {
  const tmp = mkTmp('n206-logflush-');
  try {
    const svc = mkLogSvc(tmp, { fileBatchMs: 60000 });
    const id = 'e4ee0001';
    svc.pushLog(id, 'stdout', 'flush-on-quit-line-1');
    svc.pushLog(id, 'stdout', 'flush-on-quit-line-2');
    const file = path.join(tmp, id + '.log');
    assert.ok(!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes('flush-on-quit-line-2'), '刷写前仍处于批量缓冲窗口（证明确由 flushAllLogWrites 落盘）');
    await svc.flushAllLogWrites();
    const txt = fs.readFileSync(file, 'utf8');
    assert.ok(txt.includes('flush-on-quit-line-1') && txt.includes('flush-on-quit-line-2'), 'flushAllLogWrites 返回后磁盘文件已含全部缓冲日志');
  } finally { rmTmp(tmp); }
});

test('N206-D-S5-L2 log-service flushFtsPersist 等待真实 persisted ack 而非盲睡，persistedPartial 如实报告', async () => {
  const tmp = mkTmp('n206-ftsack-');
  let fakeWorker = null;
  class FakeWorker extends EventEmitter {
    constructor() { super(); this.sent = []; this.terminated = false; fakeWorker = this; }
    postMessage(m) { this.sent.push(m); }
    terminate() { this.terminated = true; return Promise.resolve(0); }
  }
  const Module = require('module');
  const logPath = require.resolve('../../scripts/log-service.js');
  const prevCached = require.cache[logPath];
  const origReq = Module.prototype.require;
  Module.prototype.require = function (id) {
    if (id === 'worker_threads') return { Worker: FakeWorker };
    return origReq.call(this, id);
  };
  let createLogSvcPatched;
  try {
    delete require.cache[logPath];
    createLogSvcPatched = require('../../scripts/log-service.js').createLogService;
  } finally {
    Module.prototype.require = origReq;
    if (prevCached) require.cache[logPath] = prevCached;
    else delete require.cache[logPath];
  }
  const svc = (() => createLogSvcPatched({
    getDb: () => ({ settings: {} }), send: () => {}, logsDir: () => tmp, analysisDir: () => tmp,
    isValidServiceId: id => /^[0-9a-fA-F-]{8,64}$/.test(String(id)), t: k => k, sanitizeDeep: x => x,
    dialog: {}, getAnyWin: () => null, getDownloadsDir: () => tmp,
    proposeAction: () => Promise.resolve(), onOtlp: null, isQuitting: () => true,
  }))();
  try {
    svc.ftsStart();
    assert.ok(fakeWorker, 'ftsStart 使用桩 Worker 创建 worker（测试全程不启动真实线程）');
    assert.equal(typeof svc.flushFtsPersist, 'function', 'log-service 须导出 flushFtsPersist 供退出链等待真实 FTS 持久化 ack');
    fakeWorker.emit('message', { cmd: 'ready' });
    assert.equal(svc.fts.ready, true, '收到 ready 后 fts.ready=true');

    let settled = false;
    const p = svc.flushFtsPersist().then(r => { settled = true; return r; });
    assert.ok(fakeWorker.sent.some(m => m && m.cmd === 'persist'), 'flushFtsPersist 向 worker 发送 persist 命令');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(settled, false, '收到真实 persisted ack 之前不得自行完成');
    fakeWorker.emit('message', { cmd: 'persisted' });
    const r = await p;
    assert.equal(r.ok, true);
    assert.equal(r.acknowledged, true);

    const p2 = svc.flushFtsPersist();
    fakeWorker.emit('message', { cmd: 'persistedPartial', dirty: 3 });
    const r2 = await p2;
    assert.equal(r2.ok, false);
    assert.equal(r2.partial, true, '部分分片失败如实回传 partial，不谎报全部成功');
  } finally { if (fakeWorker) { try { fakeWorker.terminate(); } catch {} } rmTmp(tmp); }
});

test('N206-D-S5-L3 lifecycle 第一阶段退出先完成注入的 flushAllLogWrites 与 flushFtsPersist 再 terminate/quit', async () => {
  const order = [];
  let resolveFts = null, resolveLog = null;
  const flushFtsP = new Promise(r => { resolveFts = () => { order.push('ftsAck'); r({ ok: true }); }; });
  const flushLogP = new Promise(r => { resolveLog = () => { order.push('logsFlushed'); r(); }; });

  const app = new EventEmitter();
  const calls = { quit: 0, terminated: 0 };
  app.quit = () => { order.push('quit'); calls.quit++; };
  app.exit = () => {};
  app.whenReady = () => Promise.resolve();
  app.requestSingleInstanceLock = () => true;
  const state = { quitting: false };
  const db = { services: [], lastRunning: [] };
  const fts = { ready: true, worker: { postMessage: () => { order.push('rawPost'); }, terminate: () => { order.push('terminate'); calls.terminated++; return Promise.resolve(); } } };

  const svc = createLifecycleService({
    app, E2E: false, SMOKE: false, BENCH: false, appDir: '/app',
    windows: new Set(), globalShortcut: { unregisterAll() {} },
    getQuitting: () => state.quitting, setQuitting: v => { state.quitting = v; },
    sleep: () => new Promise(() => {}),   // 永不完成的定时兜底：必须靠真实 ack/flush 驱动完成，证明未靠盲睡通过
    writeCrash() {}, migrateLegacyUserData() {}, initStorage: async () => {}, vaultInit: async () => {},
    normalizeBioCreds() {}, credStateLoad() {}, refreshPlugins() {}, ftsStart() {},
    fts, persistClusters: () => Promise.resolve(), getDb: () => db, saveDb: () => Promise.resolve(), running: new Map(),
    createWindow() {}, buildTray() {}, resetTray() {}, rebuildShortcuts() {}, applyLoginItem() {}, restoreLastRunning() {},
    startMetricsServer() {}, startLanServer() {}, startApiServer() {}, startFed() {},
    syncMirrorWatch: () => {}, surfaceCheck() {}, fedLeaseLoad() {}, fedLeaseSave() {}, fedLeases: new Map(), fedSelfName: () => 'self',
    autoUpdater: null, stopAllEmbedded() {},
    flushAllLogWrites: () => flushLogP,
    flushFtsPersist: () => flushFtsP,
    setTimeoutFn: () => ({ unref() {} }), setIntervalFn: () => ({ unref() {} }),
    platform: 'win32',
  });
  svc.boot();
  await new Promise(r => setTimeout(r, 10));
  const ev = { preventDefault() {} };
  app.emit('before-quit', ev);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(order.includes('terminate'), false, 'ack 与日志刷写未完成前不得 terminate FTS worker');

  resolveLog();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(order.includes('terminate'), false, '仅日志刷完但 FTS ack 未回时仍不得 terminate/quit');

  resolveFts();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(order.includes('terminate') && order.includes('quit'), '两项刷写都完成后执行 terminate 与 app.quit');
  assert.ok(order.indexOf('terminate') > order.indexOf('ftsAck') && order.indexOf('terminate') > order.indexOf('logsFlushed'), 'terminate 严格排在两项刷写之后');
});

test('N206-D-S5-T1 tauri-bridge configRollback 把 force 参数透传给 config_rollback invoke（不丢参）', async () => {
  const calls = [];
  const sandbox = {
    console,
    setTimeout, clearTimeout,
    window: {
      __TAURI__: {
        core: { invoke: (...a) => { calls.push(a); return Promise.resolve({ ok: true }); } },
        event: { listen: () => Promise.resolve(() => {}) },
      },
    },
  };
  vm.runInNewContext(read('src/js/tauri-bridge.js'), sandbox);
  const api = sandbox.window.api;
  assert.ok(api && typeof api.configRollback === 'function', 'tauri-bridge 挂载 configRollback');
  await api.configRollback({ force: true });
  await api.configRollback({ force: false });
  await api.configRollback();
  assert.equal(calls.length, 3);
  const norm = c => ({ cmd: c[0], force: c[1] && c[1].force, keys: c[1] ? Object.keys(c[1]).sort() : [] });
  assert.deepEqual(norm(calls[0]), { cmd: 'config_rollback', force: true, keys: ['force'] }, 'force:true 必须透传到 Rust 参数且只含 force 键');
  assert.deepEqual(norm(calls[1]), { cmd: 'config_rollback', force: false, keys: ['force'] }, 'force:false 显式传递');
  assert.deepEqual(norm(calls[2]), { cmd: 'config_rollback', force: false, keys: ['force'] }, '无参默认安全 force:false');
});

test('N206-D-S5-W1 verifyRegistration 纯函数验证真实 P-256 COSE/SPKI 绑定与 origin/challenge/type/rpId/flags', () => {
  const { verifyRegistration } = require('../../scripts/webauthn-lib.js');
  assert.equal(typeof verifyRegistration, 'function', 'webauthn-lib 须导出 verifyRegistration 用于服务端注册证明强校验');
  const base = makeRegistrationPayload({ rpId: '127.0.0.1', origin: 'http://127.0.0.1:9928' });
  const params = {
    clientDataJSONB64: base.clientDataJSON, attestationObjectB64: base.attestationObject,
    expectedChallenge: base.challenge, rpId: '127.0.0.1', expectedOrigin: 'http://127.0.0.1:9928',
    credentialIdB64: base.credentialId, claimedSpkiB64: base.spki,
  };
  const okR = verifyRegistration(params);
  assert.equal(okR.ok, true, '合法注册证明应通过：' + JSON.stringify(okR));
  assert.equal(okR.spki, base.spki, '服务端导出的 SPKI 与证明内 COSE 公钥一致');

  assert.equal(verifyRegistration({ ...params, expectedOrigin: 'http://evil.example' }).ok, false, '错 origin 拒绝');
  assert.equal(verifyRegistration({ ...params, expectedChallenge: 'wrong-challenge' }).ok, false, '错 challenge 拒绝');

  const wrongType = makeRegistrationPayload({ rpId: '127.0.0.1', clientType: 'webauthn.get' });
  assert.equal(verifyRegistration({ ...params, clientDataJSONB64: wrongType.clientDataJSON }).ok, false, 'type 非 webauthn.create 拒绝');

  const noUp = makeRegistrationPayload({ rpId: '127.0.0.1', flags: 0x40 });
  assert.equal(verifyRegistration({ ...params, attestationObjectB64: noUp.attestationObject }).ok, false, '缺 UP 位拒绝');
  const noAt = makeRegistrationPayload({ rpId: '127.0.0.1', flags: 0x01 });
  assert.equal(verifyRegistration({ ...params, attestationObjectB64: noAt.attestationObject }).ok, false, '缺 AT 位拒绝');

  assert.equal(verifyRegistration({ ...params, rpId: 'evil.example' }).ok, false, 'rpIdHash 不匹配拒绝');
  assert.equal(verifyRegistration({ ...params, credentialIdB64: Buffer.from('other-id').toString('base64url') }).ok, false, 'credentialId 不一致拒绝');
  const other = makeRegistrationPayload({});
  assert.equal(verifyRegistration({ ...params, claimedSpkiB64: other.spki }).ok, false, '声称 spki 与证明内公钥不符拒绝');
  assert.equal(verifyRegistration({ ...params, attestationObjectB64: Buffer.from('not-cbor').toString('base64url') }).ok, false, '坏 CBOR 不抛异常且拒绝');
});

test('N206-D-S5-W2 /api/bio/register 拒绝裸 spki/错误 origin/重放 challenge，接受合法一次性证明', async () => {
  const tmp = mkTmp('n206-bioreg-');
  const port = await freePort();
  const db = { settings: { lan: { enabled: true, token: 'a1b2c3', port, pinHash: 'ph', pinSalt: 'ps', bioCreds: [], rpIdMode: 'custom', rpIdCustom: '127.0.0.1' } }, services: [], alertHistory: [], credEvents: [], agentProposals: [] };
  const svc = createLanService({
    getDb: () => db, saveDb: () => {}, getUserData: () => tmp, t: (k, p) => (p ? k + ':' + JSON.stringify(p) : k), resolvedLang: () => 'zh-CN',
    send() {}, auditLog() {}, sendWebhook() {},
    launchServiceById: () => ({ ok: true }), stopServiceById: () => ({}),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), urlState: new Map(),
    closeHttpServer: closeReal, listenHttp: listenReal, eqToken: (a, b) => String(a) === String(b),
    scryptVerifyFn: async () => true,
    verifyAssertionFn: () => ({ ok: true, signCount: 1 }),
    writeJsonAtomicFn: async () => {},
    decideAgentProposal: async () => ({ ok: true }),
  });
  const baseUrl = `http://127.0.0.1:${port}/t/a1b2c3`;
  try {
    await svc.startLanServer();
    const getOpts = async () => {
      const r = await fetch(`${baseUrl}/api/bio/options?mode=register`);
      return r.json();
    };
    const postReg = async body => {
      const r = await fetch(`${baseUrl}/api/bio/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    const pinCommon = { pin: '1234', userHandle: 'lan' };

    // 1. 裸 spki 无证明必须拒（原代码裸 spki 会 200）
    const bare = makeRegistrationPayload({ rpId: '127.0.0.1', origin: `http://127.0.0.1:${port}` });
    const rBare = await postReg({ ...pinCommon, spki: bare.spki, credentialId: bare.credentialId });
    assert.equal(rBare.status, 400, '无 clientDataJSON/attestationObject/challenge 的裸 spki 必须 400 拒绝（实际 ' + rBare.status + '）');
    assert.equal(db.settings.lan.bioCreds.length, 0);

    // 2. 合法完整证明 200
    const o1 = await getOpts();
    const p1 = makeRegistrationPayload({ rpId: o1.rpId || '127.0.0.1', challenge: o1.challenge, origin: `http://127.0.0.1:${port}` });
    const body1 = { ...pinCommon, name: 'Passkey', spki: p1.spki, credentialId: p1.credentialId, challenge: o1.challenge, clientDataJSON: p1.clientDataJSON, attestationObject: p1.attestationObject };
    const r1 = await postReg(body1);
    assert.equal(r1.status, 200, '合法注册应 200：' + JSON.stringify(r1.body));
    assert.equal(db.settings.lan.bioCreds.length, 1);
    assert.equal(db.settings.lan.bioCreds[0].userHandle, 'bGFu', 'userHandle lan 归一保持 b64u');

    // 3. 重放同一已消费 challenge 配新公钥也必须拒（证明是 challenge 一次性消费而非仅靠 credentialId 去重）
    const p2SameCh = makeRegistrationPayload({ rpId: o1.rpId || '127.0.0.1', challenge: o1.challenge, origin: `http://127.0.0.1:${port}` });
    const rReplay = await postReg({ ...pinCommon, spki: p2SameCh.spki, credentialId: p2SameCh.credentialId, challenge: o1.challenge, clientDataJSON: p2SameCh.clientDataJSON, attestationObject: p2SameCh.attestationObject });
    assert.equal(rReplay.status, 400, '重放已消费 challenge 配新 credentialId 必须 400');
    assert.equal(db.settings.lan.bioCreds.length, 1);

    // 4. 未下发过的伪造 challenge 拒绝
    const fakeCh = 'forged-challenge-not-issued-0001';
    const pFake = makeRegistrationPayload({ rpId: o1.rpId || '127.0.0.1', challenge: fakeCh, origin: `http://127.0.0.1:${port}` });
    const rFakeCh = await postReg({ ...pinCommon, spki: pFake.spki, credentialId: pFake.credentialId, challenge: fakeCh, clientDataJSON: pFake.clientDataJSON, attestationObject: pFake.attestationObject });
    assert.equal(rFakeCh.status, 400, '服务端从未下发的伪造 challenge 必须 400');
    assert.equal(db.settings.lan.bioCreds.length, 1);

    // 5. origin 不符（与请求 Host 期望 origin 不一致）拒绝且消费该挑战
    const o5 = await getOpts();
    const pBadOrigin = makeRegistrationPayload({ rpId: o5.rpId || '127.0.0.1', challenge: o5.challenge, origin: 'http://evil.example' });
    const rOrigin = await postReg({ ...pinCommon, spki: pBadOrigin.spki, credentialId: pBadOrigin.credentialId, challenge: o5.challenge, clientDataJSON: pBadOrigin.clientDataJSON, attestationObject: pBadOrigin.attestationObject });
    assert.equal(rOrigin.status, 400, '错误 origin 必须 400');
    assert.match(String(rOrigin.body.error || ''), /origin/i);
    assert.equal(db.settings.lan.bioCreds.length, 1);

    const page = svc.lanPageHtml();
    assert.ok(page.includes('attestationObject') && page.includes('clientDataJSON'), '内联 PWA bioRegister 须发送 clientDataJSON 与 attestationObject');
  } finally {
    try { await svc.stopLanServer(); } catch {}
    rmTmp(tmp);
  }
});

test('N206-D-S5-H1 健康超时后保留 timeout 状态，不被非静默 stopHealth 立即覆盖删除成 off', async () => {
  const { createHealthService } = require('../../scripts/health-service.js');
  const timeouts = new Map(), intervals = new Map();
  let tid = 1, iid = 1, fakeNow = 100000;
  const sent = [];
  const svcDef = { id: 'h1', name: 'svcH', type: 'node', health: { type: 'http', port: 8080, interval: 5, timeout: 10 }, autoRestart: { enabled: false } };
  const hs = createHealthService({
    send: (ch, p) => sent.push({ ch, p }), getService: () => svcDef, getPlugins: () => [], pluginCall: async () => false,
    isRunning: () => true, isQuitting: () => false, t: k => k, ensureClusters() {}, pushLog() {}, notifyEvent() {},
    evalEventAlerts() {}, proposeAction: async () => ({}), stopServiceById() {}, launchServiceById() {},
    nowFn: () => fakeNow, fetchFn: async () => ({ ok: false }),
    setTimeoutFn: (fn, ms) => { const id = 'to-' + (++tid); timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: id => { timeouts.delete(id); },
    setIntervalFn: (fn, ms) => { const id = 'iv-' + (++iid); intervals.set(id, { fn, ms }); return id; },
    clearIntervalFn: id => { intervals.delete(id); },
  });
  hs.startHealth('h1');
  fakeNow += 12000;
  const firstTimeout = [...timeouts.values()][0];
  assert.ok(firstTimeout, '存在首次探测超时回调');
  await firstTimeout.fn();
  assert.equal(hs.healthState.get('h1'), 'timeout', '超时迁移后 healthState 应保持 timeout（原被非静默 stopHealth 立即置 off 并删除）');
  assert.ok(hs.healthHistory.get('h1').some(x => x.state === 'timeout'), '历史记录保留 timeout 迁移');
});

test('N206-D-S5-H2 页高缓存 pageHCache 通过有界 LRU 写入函数封顶（防长期过滤/切页键累积泄漏）', async () => {
  const { pathToFileURL } = require('url');
  const mod = await import(pathToFileURL(path.join(ROOT, 'src/js/components/log-render-lib.js')).href);
  assert.equal(typeof mod.setPageHeightCached, 'function', 'log-render-lib 须导出 setPageHeightCached 有界缓存写入函数');
  const m = new Map();
  for (let i = 0; i < 500; i++) mod.setPageHeightCached(m, 'pfx|' + i, 380, 100);
  assert.equal(m.size, 100, '写入 500 个键到容量 100 的缓存后 size 仍封顶 100');
  assert.ok(m.has('pfx|499') && !m.has('pfx|0'), '淘汰最旧键、保留最新写入键');
  // LRU 访问提升后再插入不驱逐刚使用键
  const kRecent = m.keys().next().value;
  mod.setPageHeightCached(m, kRecent, 390, 100);
  mod.setPageHeightCached(m, 'pfx|new-key', 400, 100);
  assert.equal(m.size, 100);
  assert.equal(m.get(kRecent), 390, '更新的旧键被提升到最新位置不被驱逐');
  const lpSrc = read('src/js/components/logPanel.js');
  assert.ok(lpSrc.includes('setPageHeightCached(pageHCache'), 'logPanel 实际经有界函数写入 pageHCache 而非裸 set');
});

test('N206-S5-W3 注册 origin 主机必须等于 rpId 或其子域（即使 expectedOrigin 同传伪造值也不得绕过）与 E4 剥离 LSM_DATA_DIR/LRU 边界', async () => {
  const { verifyRegistration } = require('../../scripts/webauthn-lib.js');
  const L = require('../../scripts/e4-win-lifecycle-lib.js');
  const { setPageHeightCached } = await import(require('url').pathToFileURL(path.join(ROOT, 'src/js/components/log-render-lib.js')).href);

  const p = makeRegistrationPayload({ rpId: '127.0.0.1', origin: 'http://127.0.0.1:9928' });
  const okBase = { clientDataJSONB64: p.clientDataJSON, attestationObjectB64: p.attestationObject, expectedChallenge: p.challenge, rpId: '127.0.0.1', expectedOrigin: 'http://127.0.0.1:9928' };
  assert.equal(verifyRegistration(okBase).ok, true);

  // origin 主机 evil.example 与 rpId 127.0.0.1 不匹配，即便 expectedOrigin 也被错误传成同值也必须拒绝（纵深防御）
  const evilP = makeRegistrationPayload({ rpId: '127.0.0.1', origin: 'http://evil.example' });
  const rEvil = verifyRegistration({ ...okBase, clientDataJSONB64: evilP.clientDataJSON, expectedOrigin: 'http://evil.example' });
  assert.equal(rEvil.ok, false, 'origin 主机非 rpId 或其后缀子域时必须拒绝');
  assert.match(String(rEvil.error || ''), /origin|rpId|主机/i);

  // 子域合法通过
  const subP = makeRegistrationPayload({ rpId: 'example.com', origin: 'https://app.example.com:8443' });
  assert.equal(verifyRegistration({ clientDataJSONB64: subP.clientDataJSON, attestationObjectB64: subP.attestationObject, expectedChallenge: subP.challenge, rpId: 'example.com', expectedOrigin: 'https://app.example.com:8443' }).ok, true, 'rpId 子域 origin 合法');

  // E4 env 剥离 LSM_DATA_DIR
  const env = L.buildCleanElectronEnv({ LSM_DATA_DIR: '/evil-override' });
  assert.ok(!('LSM_DATA_DIR' in env), 'E4 buildCleanElectronEnv 须剥离 LSM_DATA_DIR 防外部 override 干扰便携/默认目录断言');

  // LRU maxEntries=0 边界一致封顶为 0
  const m = new Map([['a', 1]]);
  setPageHeightCached(m, 'b', 2, 0);
  assert.equal(m.size, 0, 'maxEntries=0 时缓存大小封顶为 0 而非回退默认 1200');
});

test('N206-S5-W4 路由层对伪造 Host: evil.example + 同源 clientData.origin 请求实测拒绝（Host 白名单 + 配置期望源双层）', async () => {
  const http = require('http');
  const tmp = mkTmp('n206-hostspoof-');
  const port = await freePort();
  const db = { settings: { lan: { enabled: true, token: 'a1b2c3', port, pinHash: 'ph', pinSalt: 'ps', bioCreds: [], rpIdMode: 'custom', rpIdCustom: '127.0.0.1' } }, services: [], alertHistory: [], credEvents: [], agentProposals: [] };
  const svc = createLanService({
    getDb: () => db, saveDb: () => {}, getUserData: () => tmp, t: (k, p) => (p ? k + ':' + JSON.stringify(p) : k), resolvedLang: () => 'zh-CN',
    send() {}, auditLog() {}, sendWebhook() {},
    launchServiceById: () => ({ ok: true }), stopServiceById: () => ({}),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), urlState: new Map(),
    closeHttpServer: closeReal, listenHttp: listenReal, eqToken: (a, b) => String(a) === String(b),
    scryptVerifyFn: async () => true, verifyAssertionFn: () => ({ ok: true, signCount: 1 }),
    writeJsonAtomicFn: async () => {}, decideAgentProposal: async () => ({ ok: true }),
  });
  const postWithHost = (hostHdr, body) => new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: '/t/a1b2c3/api/bio/register', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, Host: hostHdr } }, res => {
      let s = ''; res.on('data', c => s += c); res.on('end', () => resolve({ status: res.statusCode, text: s }));
    });
    req.on('error', reject); req.write(payload); req.end();
  });
  try {
    await svc.startLanServer();
    const oRes = await fetch(`http://127.0.0.1:${port}/t/a1b2c3/api/bio/options?mode=register`);
    const o = await oRes.json();
    const originCfg = `http://127.0.0.1:${port}`;

    // 合法基线：rpId=127.0.0.1 origin 匹配先 200
    const good = makeRegistrationPayload({ rpId: '127.0.0.1', challenge: o.challenge, origin: originCfg });
    const rGood = await postWithHost(`127.0.0.1:${port}`, { pin: '1234', spki: good.spki, credentialId: good.credentialId, challenge: o.challenge, clientDataJSON: good.clientDataJSON, attestationObject: good.attestationObject });
    assert.equal(rGood.status, 200, '合法 Host 与 origin 注册应 200: ' + rGood.text);

    // 攻击 1：伪造 Host=evil.example 且 clientData.origin=http://evil.example -> 必须拒且不入库
    const o2 = await (await fetch(`http://127.0.0.1:${port}/t/a1b2c3/api/bio/options?mode=register`)).json();
    const evil = makeRegistrationPayload({ rpId: '127.0.0.1', challenge: o2.challenge, origin: 'http://evil.example' });
    const r1 = await postWithHost('evil.example', { pin: '1234', spki: evil.spki, credentialId: evil.credentialId, challenge: o2.challenge, clientDataJSON: evil.clientDataJSON, attestationObject: evil.attestationObject });
    assert.equal(r1.status, 400, '伪造 Host=evil.example 同源 origin 注册必须 400，实测 ' + r1.status);
    assert.equal(db.settings.lan.bioCreds.length, 1, '伪造 Host 攻击不得新增 bioCreds');

    // 攻击 2：伪造 Host=evil.example 但 clientData.origin 用合法源 -> 同样拒
    const o3 = await (await fetch(`http://127.0.0.1:${port}/t/a1b2c3/api/bio/options?mode=register`)).json();
    const good2 = makeRegistrationPayload({ rpId: '127.0.0.1', challenge: o3.challenge, origin: originCfg });
    const r2 = await postWithHost('evil.example', { pin: '1234', spki: good2.spki, credentialId: good2.credentialId, challenge: o3.challenge, clientDataJSON: good2.clientDataJSON, attestationObject: good2.attestationObject });
    assert.equal(r2.status, 400, 'Host 头不在白名单内也应拒绝');
    assert.equal(db.settings.lan.bioCreds.length, 1);
  } finally { try { await svc.stopLanServer(); } catch {} rmTmp(tmp); }
});
