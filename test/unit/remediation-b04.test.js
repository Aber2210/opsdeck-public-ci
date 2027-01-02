/** B04 进程状态机/首启默认设置/健康探针与自愈/生命周期/脚本拼接/快捷键/Agent 延迟任务回归测试（N145） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { createHealthService } = require('../../scripts/health-service.js');
const { createProcessService } = require('../../scripts/process-service.js');
const { createPluginService } = require('../../scripts/plugin-service.js');
const { createMainBootstrap } = require('../../scripts/main-bootstrap.js');
const { createFedService } = require('../../scripts/fed-service.js');
const { createLifecycleService } = require('../../scripts/lifecycle-service.js');
const { buildScript } = require('../../scripts/build-script-lib.js');
const { createShellService } = require('../../scripts/shell-service.js');
const { createAgentService } = require('../../scripts/agent-service.js');

const ROOT = path.join(__dirname, '..', '..');
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (pred()) return true; } catch {} await tick(40); }
  try { return !!pred(); } catch { return false; }
}
function mkChild(pid) {
  const c = new EventEmitter();
  c.pid = pid || 4321;
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
  c.killed = false;
  c.kill = () => { c.killed = true; };
  c.unref = () => {};
  c.write = () => {}; c.resize = () => {};
  return c;
}

function baseSvc(extra = {}) {
  return Object.assign({
    id: 's1', name: 'svc1', type: 'node', host: 'local', path: os.tmpdir(), env: [],
    commands: [{ id: 'c1', name: 'run', cmd: 'echo run', enabled: true, exec: 'and' }],
    health: { type: 'none' },
  }, extra);
}

function mkPs(opts = {}) {
  const db = opts.db || {
    services: [baseSvc(opts.svcExtra || {})], terminals: opts.terminals || [],
    settings: Object.assign({ launchMode: 'embedded', stopEmbeddedOnQuit: true }, opts.settings || {}),
  };
  const calls = { spawn: [], notify: [], alerts: [], maybe: [], cancel: [], log: [], recordExit: [], healthStop: [], taskkill: 0 };
  const metricsPrev = new Map(), metricsHistory = new Map();
  let nextPid = 7000;
  const spawnFn = (cmd, args, o) => {
    if (opts.spawnFn) { const r = opts.spawnFn(cmd, args, o); if (r) { calls.spawn.push({ cmd, args, child: r }); return r; } }
    const c = mkChild(++nextPid);
    if (cmd === 'taskkill') calls.taskkill++;
    calls.spawn.push({ cmd, args, child: c });
    return c;
  };
  const svc = createProcessService(Object.assign({
    getDb: () => db, send() {}, t: (k, p) => (p ? k + ':' + JSON.stringify(p) : k), pushLog: (id, st, txt) => calls.log.push([id, st, txt]),
    rotateIfNeeded() {}, sanitizeDeep: v => v, resolveEnvValue: v => v, whichSync: () => null, asQuote: s => '"' + s + '"',
    ptyMod: null, vault: { key: null, data: { secrets: {} } },
    recordLaunch() {}, recordExit: (id, code) => calls.recordExit.push([id, code]),
    notifyEvent: ev => { calls.notify.push(ev); }, evalEventAlerts: ev => { calls.alerts.push(ev); },
    startHealth() {}, stopHealth: id => calls.healthStop.push(id), waitReady: async () => true,
    cancelAutoRestart: id => calls.cancel.push(id), maybeAutoRestart: (...a) => calls.maybe.push(a),
    startMetrics() {}, stopMetrics() {}, getMetricsPrev: () => metricsPrev, getMetricsHistory: () => metricsHistory,
    spawnFn, platform: 'win32', existsSync: () => false, homedir: () => os.tmpdir(),
  }, opts.deps || {}));
  return { svc, db, calls, spawnFn };
}

function mkLifecycle(overrides = {}) {
  const state = { quitting: false };
  const calls = { quit: 0, exit: [], steps: [], save: [], stopAll: 0, sleep: [], otel: 0, surface: 0, fed: 0, restore: 0, timeouts: [], intervals: [] };
  const app = new EventEmitter();
  app.quit = () => { calls.quit++; };
  app.exit = c => { calls.exit.push(c); };
  app.whenReady = () => Promise.resolve();
  app.requestSingleInstanceLock = () => true;
  const windows = new Set(), leases = new Map(), running = new Map([['r1', {}]]);
  const db = { services: [], lastRunning: [] };
  const fts = { ready: true, worker: { postMessage() {}, terminate() {} } };
  const svc = createLifecycleService({
    app, E2E: false, SMOKE: false, BENCH: false, appDir: '/app-dir', windows,
    globalShortcut: { unregisterAll() {} },
    getQuitting: () => state.quitting, setQuitting: v => { state.quitting = v; },
    sleep: ms => { calls.sleep.push(ms); return Promise.resolve(); },
    writeCrash: () => {},
    migrateLegacyUserData: () => calls.steps.push('migrate'),
    initStorage: async () => { calls.steps.push('init'); },
    vaultInit: async () => {}, normalizeBioCreds: () => {}, credStateLoad: () => {}, refreshPlugins: () => {}, ftsStart: () => {},
    fts, persistClusters: () => {}, getDb: () => db, saveDb: immediate => { calls.save.push(immediate); return overrides.saveDb ? overrides.saveDb(immediate) : Promise.resolve(); },
    running,
    createWindow: () => { windows.add({ isVisible: () => true, show() {}, focus() {} }); },
    buildTray: () => {}, resetTray: () => {}, rebuildShortcuts: () => {}, applyLoginItem: () => {},
    restoreLastRunning: () => { calls.restore++; }, startMetricsServer: () => {}, startLanServer: () => {}, startApiServer: () => {},
    startFed: overrides.startFed || (() => { calls.fed++; calls.steps.push('fed'); }),
    syncMirrorWatch: () => { calls.steps.push('mirrorWatch'); },
    fedHubLoop: () => {}, fedGossipLoop: () => {}, setupOpenTelemetry: () => { calls.otel++; },
    surfaceCheck: () => { calls.surface++; calls.steps.push('surface'); },
    fedLeaseLoad: () => {}, fedLeaseSave: () => {}, fedLeases: leases, fedSelfName: () => 'self',
    autoUpdater: null, stopAllEmbedded: () => { calls.stopAll++; },
    suiteDeps: {}, platform: 'win32',
    setTimeoutFn: (fn, ms) => { calls.timeouts.push({ fn, ms }); return { unref() {} }; },
    setIntervalFn: (fn, ms) => { calls.intervals.push({ fn, ms }); return { unref() {} }; },
    runSmokeFn: () => {}, runBenchFn: async () => ({}),
  });
  return { svc, app, calls, state, db };
}

test('B04 SOL-009 + SOL-012：HTTP 探针检查 res.ok（302/404/500 false）、插件探针严格解析信封且真实 plugin-host 回环通过', async () => {
  // 1) HTTP 状态码与插件信封（含拒绝）
  const srv = http.createServer((req, res) => {
    if (req.url === '/ok') { res.writeHead(200); res.end('ok'); }
    else if (req.url === '/redir') { res.writeHead(302, { Location: '/ok' }); res.end(); }
    else if (req.url === '/nf') { res.writeHead(404); res.end('nf'); }
    else { res.writeHead(500); res.end('err'); }
  });
  await new Promise(r => srv.listen(0, r));
  const port = srv.address().port;
  const envs = [
    { id: '1', ok: true, value: false },
    { id: '2', ok: false, error: 'boom' },
    { id: '3', ok: true, value: true },
    true, false, { id: '6', ok: true }, 'YES', 1, null, undefined,
  ];
  let ei = 0;
  let pluginMode = 'seq';
  const h = createHealthService({
    send() {}, getService: () => null, getPlugins: () => [{ name: 'plug1', status: 'ok' }],
    pluginCall: async () => { if (pluginMode === 'throw') throw new Error('call fail'); return envs[ei++]; },
    isRunning: () => true, isQuitting: () => false, t: k => k,
    ensureClusters() {}, pushLog() {}, notifyEvent() {}, evalEventAlerts() {},
    proposeAction: async () => ({}), stopServiceById() {}, launchServiceById: () => ({ ok: true }),
  });
  try {
    assert.equal(await h.probeOnce({ id: 'h', health: { type: 'http', port, path: '/ok' } }), true, 'HTTP 200 应健康');
    assert.equal(await h.probeOnce({ id: 'h', health: { type: 'http', port, path: '/redir' } }), false, 'HTTP 302（manual 不跟随）不应判健康');
    assert.equal(await h.probeOnce({ id: 'h', health: { type: 'http', port, path: '/nf' } }), false, 'HTTP 404 不应判健康');
    assert.equal(await h.probeOnce({ id: 'h', health: { type: 'http', port, path: '/se' } }), false, 'HTTP 500 不应判健康');
    const expectedEnv = [false, false, true, true, false, false, false, false, false, false];
    for (let i = 0; i < expectedEnv.length; i++) {
      const r = await h.probeOnce({ id: 'p', health: { type: 'plugin', port: 1234, pluginName: 'plug1' } });
      assert.equal(r, expectedEnv[i], `插件探针第 ${i} 个响应信封/原始值判定错误: ${r} !== ${expectedEnv[i]}`);
    }
    pluginMode = 'throw';
    assert.equal(await h.probeOnce({ id: 'p', health: { type: 'plugin', port: 1234, pluginName: 'plug1' } }), false, 'pluginCall reject 应解为 false 而非挂起');
  } finally {
    srv.closeAllConnections(); await new Promise(r => srv.close(r));
  }

  // 2) 真实 plugin-host（Node --permission 沙箱子进程）经 PluginSandbox.call 原始信封进 health-service
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b04-ph-'));
  const pluginsDir = path.join(tmp, 'plugins');
  for (const [name, body] of [['pf', 'module.exports={name:"pf",probe:async()=>false};'], ['pt', 'module.exports={name:"pt",probe:async()=>true};'], ['pe', 'module.exports={name:"pe",probe:async()=>{throw new Error("probe-boom");}};']]) {
    fs.mkdirSync(path.join(pluginsDir, name), { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, name, 'manifest.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
    fs.writeFileSync(path.join(pluginsDir, name, 'index.js'), body);
  }
  const db = { pluginPins: {} };
  const psvc = createPluginService({
    getDb: () => db, saveDb: () => {}, pluginsDir: () => pluginsDir, logsDir: () => path.join(tmp, 'logs'),
    verifyPluginDir: () => ({ status: 'ok', signed: false }), shell: { openPath() {} },
  });
  const plugList = psvc.refreshPlugins();
  assert.ok(plugList.length >= 3, '三个插件扫描为 ok');
  const hh = createHealthService({
    send() {}, getService: () => null, getPlugins: () => plugList,
    pluginCall: (name, s) => psvc.pluginSandbox.call(name, s),   // 与 main.js:227 一致
    isRunning: () => true, isQuitting: () => false, t: k => k,
    ensureClusters() {}, pushLog() {}, notifyEvent() {}, evalEventAlerts() {},
    proposeAction: async () => ({}), stopServiceById() {}, launchServiceById: () => ({ ok: true }),
  });
  try {
    assert.equal(await hh.probeOnce({ id: '1', health: { type: 'plugin', port: 23456, pluginName: 'pf' } }), false, '真实宿主 probe 返回 false（信封 value:false）必须判不健康');
    assert.equal(await hh.probeOnce({ id: '1', health: { type: 'plugin', port: 23456, pluginName: 'pt' } }), true, '真实宿主 probe 返回 true 应判健康');
    assert.equal(await hh.probeOnce({ id: '1', health: { type: 'plugin', port: 23456, pluginName: 'pe' } }), false, '真实宿主 probe 抛错（信封 ok:false）必须判不健康');
  } finally {
    try { psvc.pluginSandbox.kill(); } catch {}
    await tick(150);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  // Rust runtime.rs 源码同病分支同步检查（不依赖本地 cargo）
  const rs = fs.readFileSync(path.join(ROOT, 'src-tauri/src/runtime.rs'), 'utf8');
  const fnStart = rs.indexOf('fn plugin_host_result(');
  const fnBody = rs.slice(fnStart, rs.indexOf('\n}', fnStart) + 2);
  assert.ok(fnBody.includes('"ok"') && fnBody.includes('"value"'), 'runtime.rs plugin_host_result 必须检查 ok 与 value 字段');
});

test('B04 SOL-018：首启/损坏/高版本回退具备完整默认 settings，startFed 不抛且非致命子服务隔离、退出默认停内嵌', async () => {
  for (const mode of ['empty', 'corrupt', 'future']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b04-bs-'));
    let db = null;
    const boot = createMainBootstrap({
      app: { getPath: () => tmp, getLocale: () => 'zh-CN' },
      dialog: { showErrorBox() {} }, __dirname: ROOT, getDb: () => db, setDb: v => { db = v; },
    });
    db = boot.defaultDb;
    if (mode === 'corrupt') fs.writeFileSync(path.join(tmp, 'data.json'), '{broken');
    if (mode === 'future') fs.writeFileSync(path.join(tmp, 'data.json'), JSON.stringify({ version: 99, services: [{ id: 'x' }] }));
    const refBefore = db;
    await boot.initStorage();
    assert.equal(db, refBefore, `${mode} 分支保持 db 引用兼容`);
    const s = db.settings || {};
    for (const k of ['federation', 'lan', 'api', 'metrics', 'market', 'hotkeys', 'configRepo', 'crash']) assert.ok(s[k] && typeof s[k] === 'object', `${mode} settings.${k} 应为对象`);
    assert.equal(s.stopEmbeddedOnQuit, true, `${mode} stopEmbeddedOnQuit 默认为 true`);

    // startFed 不因空 settings 抛错
    const fedDb = { settings: mode === 'empty' ? {} : s };
    const fed = createFedService({
      getDb: () => fedDb, saveDb: () => {}, uuid: () => crypto.randomUUID(), resolveEnvValue: v => v,
      outboundOk: () => true, t: k => k, send() {}, auditLog: () => {}, sendWebhook: () => {},
      lanIp: () => '127.0.0.1', appVersion: () => '15.0.2', getUserData: () => tmp,
      running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => {},
      ftsSearch: async () => ({ ok: true, results: [] }),
    });
    try { fed.startFed(); assert.ok(true); } catch (e) { assert.fail('startFed 不应抛错: ' + e.message); }
    try { const sock = fed.getFedSock && fed.getFedSock(); if (sock) sock.close(); } catch {}

    // stopAllEmbedded 在 stopEmbeddedOnQuit 未显式 false（空 settings）时默认停止 embedded
    const hps = mkPs({ settings: {} });
    hps.db.settings = {};
    const child = mkChild(54321);
    hps.svc.running.set('e1', { mode: 'embedded', pid: 54321, procs: [child], token: 1, manual: false });
    hps.svc.stopAllEmbedded();
    assert.equal(hps.svc.running.has('e1'), false, '空 settings 时 stopEmbeddedOnQuit 默认 true 应停止 embedded');

    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  // lifecycle startFed 抛错不阻断后续 OTLP/surfaceCheck/restoreLastRunning
  const env = mkLifecycle({ startFed: () => { throw new Error('fed init boom'); } });
  env.svc.boot();
  await tick(40);
  assert.equal(env.calls.otel, 1, 'startFed 失败不得阻断 OTLP 初始化');
  assert.equal(env.calls.surface, 1, 'startFed 失败不得阻断 surfaceCheck');
  assert.ok(env.calls.timeouts.some(x => x.ms === 1500), 'startFed 失败不得阻断 restoreLastRunning 排程');
  assert.ok(env.calls.steps.includes('mirrorWatch'), 'startFed 失败不得阻断 mirrorWatch');
});

test('B04 SOL-019：自愈重启保留退避计数（n:1 sec:1 → n:2 sec:2 → arExhausted），手动启动才重置', async () => {
  const svcCfg = baseSvc({ id: 's1', autoRestart: { enabled: true, maxRetries: 2, backoffSec: 1 } });
  const db = { services: [svcCfg], terminals: [], settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true } };
  const arEvents = [];
  let childSeq = 9000, embeddedSpawns = 0;
  const allChildren = [];
  const fakeSpawn = (cmd, _args) => {
    const c = mkChild(++childSeq);
    if (cmd !== 'taskkill') { embeddedSpawns++; allChildren.push(c); }
    return c;
  };
  let ps = null;
  const health = createHealthService({
    send() {}, getService: id => db.services.find(s => s.id === id), getPlugins: () => [],
    pluginCall: async () => false, isRunning: id => ps.running.has(id), isQuitting: () => false,
    t: (k, p) => { if (k === 'log.arScheduled' || k === 'log.arExhausted' || k === 'log.arReset') arEvents.push({ k, n: p && p.n, sec: p && p.sec }); return k; },
    ensureClusters() {}, pushLog() {}, notifyEvent() {}, evalEventAlerts() {},
    proposeAction: async () => ({}), stopServiceById: id => ps.stopServiceById(id),
    launchServiceById: id => ps.launchServiceById(id),   // 与 main.js 生产包装一致（单参数转发）
  });
  ps = createProcessService({
    getDb: () => db, send() {}, t: k => k, pushLog() {}, rotateIfNeeded() {}, sanitizeDeep: v => v,
    resolveEnvValue: v => v, whichSync: () => null, asQuote: s => s, ptyMod: null, vault: { key: null, data: { secrets: {} } },
    recordLaunch() {}, recordExit() {}, notifyEvent() {}, evalEventAlerts() {},
    startHealth: id => health.startHealth(id), stopHealth: id => health.stopHealth(id), waitReady: async () => true,
    cancelAutoRestart: id => health.cancelAutoRestart(id), maybeAutoRestart: (id, r) => health.maybeAutoRestart(id, r),
    startMetrics() {}, stopMetrics() {}, getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    spawnFn: fakeSpawn, platform: 'win32',
  });

  try {
    const l0 = ps.launchServiceById('s1');
    assert.equal(l0.ok, true);
    // 第 1 次崩溃 → 排程第 1 次重启（1s 后启动第 2 个子进程）
    allChildren[0].emit('exit', 1, null);
    assert.ok(await waitFor(() => allChildren.length >= 2, 5000), '第 1 次自愈重启应在退避后拉起新进程');
    // 第 2 次崩溃（第 1 次自愈拉起后立刻退出）→ 退避必须指数增长为 n:2/sec:2 而不是重置回 n:1
    allChildren[1].emit('exit', 1, null);
    assert.ok(await waitFor(() => allChildren.length >= 3, 8000), '第 2 次自愈重启（2s 退避）应拉起第 3 个子进程');
    // 第 3 次崩溃 → 已达 maxRetries=2 → arExhausted，不再排程
    allChildren[2].emit('exit', 1, null);
    assert.ok(await waitFor(() => arEvents.some(e => e.k === 'log.arExhausted'), 2000), '达到 maxRetries 后必须记录 arExhausted');

    const scheduled = arEvents.filter(e => e.k === 'log.arScheduled').map(e => ({ n: e.n, sec: e.sec }));
    assert.deepEqual(scheduled.slice(0, 2), [{ n: 1, sec: 1 }, { n: 2, sec: 2 }], `退避应为 n:1 sec:1 → n:2 sec:2: ${JSON.stringify(arEvents)}`);
    assert.equal(embeddedSpawns, 3, '耗尽前总启动次数 = 首次 + maxRetries = 3，不得无限重启');
    await tick(300);
    assert.equal(embeddedSpawns, 3, 'arExhausted 后不得再排程新重启');

    // 手动 launchServiceById 会重置退避（cancelAutoRestart 外部调用仍有效）：随后崩溃再次从 n:1 起
    const lm = ps.launchServiceById('s1');
    assert.equal(lm.ok, true);
    const n0 = arEvents.filter(e => e.k === 'log.arScheduled').length;
    const lastChild = allChildren[allChildren.length - 1];
    lastChild.emit('exit', 1, null);
    assert.ok(await waitFor(() => arEvents.filter(e => e.k === 'log.arScheduled').length > n0, 2000), '手动重置后新的崩溃应重新排程');
    const lastSched = arEvents.filter(e => e.k === 'log.arScheduled').at(-1);
    assert.equal(lastSched.n, 1, '手动启动重置后首轮退避 n 应为 1');
  } finally {
    try { health.stopHealth('s1'); } catch {}
    health.cancelAutoRestart('s1');
    for (const c of allChildren) { try { c.emit('exit', 0, null); } catch {} }
  }
});

test('B04 SOL-021：信号杀死 exit(null, signal) 触发 crash 通知/告警/自愈，手动停止不触发', () => {
  const h = mkPs({ deps: { platform: 'linux' } });
  const d0 = { n: h.calls.notify.length, a: h.calls.alerts.length, m: h.calls.maybe.length };
  assert.equal(h.svc.launchServiceById('s1').ok, true);
  const c1 = h.calls.spawn.at(-1).child;
  c1.emit('exit', null, 'SIGKILL');
  assert.deepEqual([h.calls.notify.length - d0.n, h.calls.alerts.length - d0.a, h.calls.maybe.length - d0.m], [1, 1, 1], 'SIGKILL 信号退出须与 exit(1) 一致触发 crash 与自愈');
  assert.ok(h.calls.log.some(x => String(x[2]).includes('SIGKILL')), '日志应记录 SIGKILL 信号');

  assert.equal(h.svc.launchServiceById('s1').ok, true);
  const c2 = h.calls.spawn.at(-1).child;
  c2.emit('exit', 1, null);
  assert.deepEqual([h.calls.notify.length - d0.n, h.calls.alerts.length - d0.a, h.calls.maybe.length - d0.m], [2, 2, 2]);

  assert.equal(h.svc.launchServiceById('s1').ok, true);
  const c3 = h.calls.spawn.at(-1).child;
  h.svc.stopServiceById('s1');
  c3.emit('exit', null, 'SIGTERM');
  assert.deepEqual([h.calls.notify.length - d0.n, h.calls.alerts.length - d0.a, h.calls.maybe.length - d0.m], [2, 2, 2], '手动停止后信号退出不触发崩溃告警/自愈');
});

test('B04 SOL-024：spawn ENOENT error 清理 running 假记录且不崩进程，二次启动不报 err.running', async () => {
  let nSpawn = 0;
  const h = mkPs({
    db: { services: [baseSvc({ id: 's-enoent' })], terminals: [{ id: 't1', name: 'PS', type: 'powershell', path: 'ps.exe' }], settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true } },
    spawnFn: (cmd) => {
      if (cmd === 'taskkill') return mkChild(1);
      nSpawn++;
      const c = mkChild(8000 + nSpawn);
      setTimeout(() => c.emit('error', new Error('spawn ENOENT')), 25);
      return c;
    },
  });
  let uncaught = null;
  const onUncaught = e => { uncaught = e; };
  process.on('uncaughtException', onUncaught);
  try {
    const r1 = h.svc.launchServiceById('s-enoent');
    assert.equal(r1.ok, true);
    assert.equal(h.svc.running.has('s-enoent'), true);
    assert.ok(await waitFor(() => !h.svc.running.has('s-enoent'), 2000), 'legacy 路径 spawn error 后 running 假记录必须清理');
    const r2 = h.svc.launchServiceById('s-enoent');
    assert.notEqual(r2.error, 'err.running', '第二次启动不得因残留 running 假记录返回 err.running');
    await tick(80);
    assert.equal(uncaught, null, 'legacy spawn error 不得引发 uncaughtException');

    // external 本地模式 spawn error
    h.db.services.push(baseSvc({ id: 's-ext' }));
    const r3 = h.svc.launchServiceById('s-ext', 'external', 't1');
    assert.equal(r3.ok, true);
    assert.ok(await waitFor(() => !h.svc.running.has('s-ext'), 2000), 'external 路径 spawn error 后 running 必须清理');
    await tick(50);
    assert.equal(uncaught, null, 'external spawn error 不得引发 uncaughtException（无 error listener 会崩）');

    // 非本地 remote external（wsl）同样覆盖
    h.db.services.push(baseSvc({ id: 's-wsl', host: 'wsl', path: '/home/u' }));
    const r4 = h.svc.launchServiceById('s-wsl', 'external');
    assert.equal(r4.ok, true);
    assert.ok(await waitFor(() => !h.svc.running.has('s-wsl'), 2000), 'remote external spawn error 后 running 必须清理');
    assert.equal(uncaught, null);
  } finally { process.removeListener('uncaughtException', onUncaught); }
});

test('B04 SOL-025：探针 ready 后保留 ready 状态（silent 停止定时器），waitReady 快速成功且最终广播为 ready', async () => {
  const srv = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise(r => srv.listen(0, r));
  const port = srv.address().port;
  const sent = [];
  const svcObj = { id: 'hw', name: 'hw', health: { type: 'http', port, path: '/', interval: 3, timeout: 15 } };
  const h = createHealthService({
    send: (ch, p) => { if (ch === 'service:health') sent.push(p); }, getService: id => (id === 'hw' ? svcObj : null), getPlugins: () => [],
    pluginCall: async () => true, isRunning: () => true, isQuitting: () => false, t: k => k,
    ensureClusters() {}, pushLog() {}, notifyEvent() {}, evalEventAlerts() {},
    proposeAction: async () => ({}), stopServiceById() {}, launchServiceById: () => ({ ok: true }),
  });
  try {
    const t0 = Date.now();
    h.startHealth('hw');
    const ok = await h.waitReady('hw', 9000);
    assert.equal(ok, true, 'waitReady 应等到 ready');
    assert.ok(Date.now() - t0 < 7000, `waitReady 不应等满超时（实际 ${Date.now() - t0}ms）`);
    await tick(250);
    assert.equal(h.healthState.get('hw'), 'ready', 'ready 之后 healthState 不得被非静默 stopHealth 删除');
    assert.equal(h.healthTimers.has('hw'), false, 'ready 后探测定时器应清理');
    assert.equal(h.healthTimeouts.has('hw'), false, 'ready 后首探 timeout 句柄应清理');
    assert.equal(h.healthHistory.get('hw').at(-1).state, 'ready', '最后一条健康状态迁移记录必须是 ready 而非 off');
    h.stopHealth('hw', false);
    assert.equal(h.healthState.has('hw'), false, '显式非静默 stopHealth(id,false) 才清除状态');
  } finally {
    h.stopHealth('hw', false);
    srv.closeAllConnections(); await new Promise(r => srv.close(r));
  }
});

test('B04 SOL-040：ps5 串行·成功后前序失败即短路退出码非 0，keepAlive:false 并行不等待', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b04-bs5-'));
  try {
    const marker = path.join(tmp, 'marker.flag');
    const markerJs = path.join(tmp, 'mark.js');
    fs.writeFileSync(markerJs, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);

    // 注：PowerShell 参数模式下裸写 process.exit(7) 会被拆成两个 argv（node 只访问属性不调用、退出 0）；带引号才是真实 exit 7 命令
    const andScript = buildScript([{ cmd: 'node -e "process.exit(7)"', exec: 'and' }, { cmd: `node "${markerJs}"`, exec: 'and' }], 'ps5', { platform: 'win32', keepAlive: false });
    const slow1 = path.join(tmp, 's1.js'), slow2 = path.join(tmp, 's2.js');
    const done1 = path.join(tmp, 's1.done'), done2 = path.join(tmp, 's2.done');
    const pidFiles = [path.join(tmp, 's1.pid'), path.join(tmp, 's2.pid'), path.join(tmp, 'wait.pid')];
    /* [G3FINAL/RB11A] 只断言业务不变量「返回时慢任务完成标记未生成」（正向对照证明可区分等待），慢任务窗口 12s 留足冷启动余量且 spawnSync 超时 60s 防高并发误杀 */
    const slowSrc = (doneP, pidP, ms = 12000) => `require('fs').writeFileSync(${JSON.stringify(pidP)}, String(process.pid)); setTimeout(()=>{ require('fs').writeFileSync(${JSON.stringify(doneP)}, 'done'); }, ${ms});`;
    const parScript = buildScript([{ cmd: `node "${slow1}"`, exec: 'parallel' }, { cmd: `node "${slow2}"`, exec: 'parallel' }], 'ps5', { platform: 'win32', keepAlive: false });
    assert.ok(!parScript.includes('Wait-Process'), 'keepAlive:false 并行·不等待脚本不应包含 Wait-Process');

    const slowWait = path.join(tmp, 'sw.js');
    const waitScript = buildScript([{ cmd: `node "${slowWait}"`, exec: 'parallel' }], 'ps5', { platform: 'win32', keepAlive: true });
    assert.ok(waitScript.includes('Wait-Process'), 'keepAlive:true 对照脚本应包含 Wait-Process');

    /* [G3/CI-Linux] ps5 目标运行时为 Windows PowerShell 5.1（无 powershell.exe 的平台仅执行上方生成契约断言，实跑断言在 CI windows-latest 完整执行） */
    if (process.platform === 'win32') {
      const ps1 = path.join(tmp, 'and.ps1');
      fs.writeFileSync(ps1, andScript, 'utf8');
      const rAnd = cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { encoding: 'utf8', timeout: 60000 });
      assert.equal(fs.existsSync(marker), false, `ps5 and 前序 exit 7 后不得执行后续写标记脚本（生成脚本：${andScript}）`);
      assert.equal(rAnd.status, 7, 'ps5 and 前序失败整体退出码必须透传 7: ' + JSON.stringify({status: rAnd.status, err: rAnd.stderr, spawnErr: rAnd.error && rAnd.error.message}));

      fs.writeFileSync(slow1, slowSrc(done1, pidFiles[0]));
      fs.writeFileSync(slow2, slowSrc(done2, pidFiles[1]));
      const p1 = path.join(tmp, 'par.ps1');
      fs.writeFileSync(p1, parScript, 'utf8');
      const t0 = Date.now();
      const rPar = cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', p1], { stdio: 'ignore', timeout: 60000 });   // ignore 避免孙进程继承管道句柄使 spawnSync 等 EOF
      const wall = Date.now() - t0;
      assert.equal(rPar.status, 0, `keepAlive:false 并行脚本须正常退出而非超时杀掉（wall=${wall}ms, spawnErr=${rPar.error && rPar.error.message}）`);
      assert.ok(!fs.existsSync(done1) && !fs.existsSync(done2), `keepAlive:false 脚本返回时慢任务应仍在运行（done1/done2 完成标记须未生成，wall=${wall}ms）`);

      // 正向对照：keepAlive:true（含 Wait-Process）返回后慢任务完成标记必须已写出，证明上述断言对「等待慢任务」能稳定变红
      const waitDone = path.join(tmp, 'wait.done');
      fs.writeFileSync(slowWait, slowSrc(waitDone, pidFiles[2], 1200));
      const pw = path.join(tmp, 'wait.ps1');
      fs.writeFileSync(pw, waitScript, 'utf8');
      cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pw], { stdio: 'ignore', timeout: 60000 });
      assert.ok(fs.existsSync(waitDone), 'keepAlive:true 对照脚本返回后慢任务完成标记应已写出（对照证明测试可区分等待与不等待）');
    }

    // 纯字符串单测：ps5 any 不短路、ps7 and 用 &&
    assert.equal(buildScript([{ cmd: 'a', exec: 'any' }, { cmd: 'b', exec: 'any' }], 'ps5', {}), 'a; b');
    assert.equal(buildScript([{ cmd: 'a', exec: 'and' }, { cmd: 'b', exec: 'and' }], 'ps7', {}), 'a && b');
  } finally {
    for (const pf of ['s1.pid', 's2.pid', 'wait.pid']) {
      try { const f = path.join(tmp, pf); if (fs.existsSync(f)) process.kill(Number(fs.readFileSync(f, 'utf8').trim())); } catch {}
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('B04 SOL-050：globalShortcut.register 返回 false（未抛异常）也计入 shortcutErrors', () => {
  const db = { settings: { openAtLogin: false, language: 'zh-CN', hotkeys: {
    toggleWindow: { enabled: true, accel: 'Ctrl+Alt+W' },
    startAll: { enabled: true, accel: 'Ctrl+Alt+S' },
    stopAll: { enabled: false, accel: '' },
  } } };
  const globalShortcut = {
    unregisterAll() {},
    register(accel) { return accel !== 'Ctrl+Alt+S'; },   // S 被系统占用返回 false 不抛异常
  };
  const svc = createShellService({
    getDb: () => db, t: k => k, app: { setLoginItemSettings() {}, quit() {} }, BrowserWindow: function () {}, Tray: function () {},
    Menu: { buildFromTemplate: () => ({}) }, nativeImage: { createFromBuffer: () => ({}) }, globalShortcut, dialog: {},
    appDir: os.tmpdir(), windows: new Set(), getFocusWindow: () => null, setFocusWindow() {}, writeCrash() {},
    startAllRunning() {}, stopAllRunning() {}, launchServiceById() {}, sleep: async () => {}, isQuitting: () => false,
  });
  const errs = svc.rebuildShortcuts();
  assert.deepEqual(errs, ['Ctrl+Alt+S'], 'register 返回 false 的快捷键必须进入错误列表');

  const shellSrc = fs.readFileSync(path.join(ROOT, 'scripts/settings-service.js'), 'utf8');
  assert.ok(shellSrc.includes('shortcutErrors = rebuildShortcuts()'), 'settings-service 透出 shortcutErrors 契约保持数组');
});

test('B04 SOL-062：退出 saveDb reject 或悬挂都触发 stopAllEmbedded 与 app.quit，且无 unhandledRejection', async () => {
  for (const mode of ['reject', 'hang']) {
    const unhandled = [];
    const onUnh = e => { unhandled.push(e); };
    process.on('unhandledRejection', onUnh);
    try {
      const env = mkLifecycle({
        saveDb: () => (mode === 'reject' ? Promise.reject(new Error('disk full')) : new Promise(() => {})),
      });
      env.svc.boot();
      await tick(20);
      env.app.emit('before-quit', { preventDefault() {} });
      await tick(30);
      const quitAfterPhase1 = env.calls.quit;
      env.app.emit('before-quit', { preventDefault() {} });
      await tick(60);
      assert.ok(env.calls.quit > quitAfterPhase1, `${mode}：saveDb ${mode} 时第二阶段必须执行 app.quit()（实际 quit=${env.calls.quit}）`);
      assert.ok(env.calls.stopAll >= 1, `${mode}：第二阶段必须执行 stopAllEmbedded`);
      assert.deepEqual(unhandled, [], `${mode}：不得产生未处理 Promise rejection`);
    } finally { process.removeListener('unhandledRejection', onUnh); }
  }
});

test('B04 SOL-090：Agent 800ms 延迟重启在手动停止/退出时取消且 quitting 下 launch 拒绝，正常排程仍生效', async () => {
  const db = {
    services: [baseSvc({ id: 's1' }), baseSvc({ id: 's2' })], terminals: [],
    settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true }, agentProposals: [{ id: 'p-rb', serviceId: 's1', action: 'restart-service' }],
  };
  const state = { quitting: false };
  let ag = null;
  let agentLaunchCalls = [];
  const hps = mkPs({
    db,
    deps: {
      isQuitting: () => state.quitting,
      cancelAgentRestart: id => { if (ag) ag.cancelPendingAgentRestart(id); },
    },
  });
  // 包装 launchServiceById 计数：直接替换注入给 agent 的包装函数即可
  const psLaunch = hps.svc.launchServiceById;
  const agentLaunch = (id) => { agentLaunchCalls.push(id); return psLaunch(id); };
  ag = createAgentService({
    getDb: () => db, saveDb() {}, uuid: () => crypto.randomUUID(), sanitizeDeep: v => v, isValidServiceId: () => true,
    t: k => k, auditLog() {}, send() {}, pushLog() {},
    running: hps.svc.running, launchServiceById: agentLaunch, stopServiceById: id => hps.svc.stopServiceById(id), killTree() {},
    logBuf: new Map(), logBatcher: { discard() {} }, logLimit: 50, fts: { ready: false },
    analysisDir: () => os.tmpdir(), logsDir: () => os.tmpdir(),
    setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
    isQuitting: () => state.quitting,
  });

  try {
    // 1) 重启提案安排 800ms 延迟重启后，用户在 100ms 再次手动停止 → 必须取消拉起
    assert.equal(hps.svc.launchServiceById('s1').ok, true);
    ag.AGENT_ACTIONS['restart-service'].run({ serviceId: 's1' });
    agentLaunchCalls = [];
    await tick(100);
    hps.svc.stopServiceById('s1');   // 即使已不在 running 中也必须取消 Agent 延迟重启
    await tick(950);
    assert.deepEqual(agentLaunchCalls, [], '手动停止后 Agent 延迟定时器不得再把服务拉起');

    // 2) rollback 排程延迟重启后触发退出（quitting=true）→ 不得拉起
    assert.equal(hps.svc.launchServiceById('s1').ok, true);
    ag.rollback({ id: 'p-rb' });
    agentLaunchCalls = [];
    await tick(80);
    state.quitting = true;
    hps.svc.stopAllEmbedded();
    await tick(950);
    assert.deepEqual(agentLaunchCalls, [], '退出清理后 rollback 延迟重启不得拉起服务');
    // launchServiceById 全局 quitting 门禁
    assert.equal(psLaunch('s1').ok, false, 'quitting 时 launchServiceById 拒绝拉起');

    // 3) 正向对照：不手动停止、不退出时正常延迟重启生效
    state.quitting = false;
    assert.equal(hps.svc.launchServiceById('s1').ok, true);
    agentLaunchCalls = [];
    ag.AGENT_ACTIONS['restart-service'].run({ serviceId: 's1' });
    assert.ok(await waitFor(() => agentLaunchCalls.length === 1, 3000), '未取消的正常 800ms 延迟重启应执行一次启动');
    assert.deepEqual(agentLaunchCalls, ['s1']);
  } finally {
    state.quitting = false;
    hps.svc.stopAllEmbedded();
    ag.cancelPendingAgentRestart('s1');
  }
});

test('B04 SOL-091：Windows portHolderPid 精确匹配本地 LISTENING 端口与协议，系统关键进程拒杀', async () => {
  const netstatOut = [
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    10.0.0.5:51000         10.0.0.9:3000          ESTABLISHED     1111',
    '  TCP    0.0.0.0:30000          0.0.0.0:0              LISTENING       2222',
    '  UDP    0.0.0.0:3000           *:*                                    4444',
    '  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       3333',
    '  TCP    [::1]:3000             [::]:0                 LISTENING       5555',
  ].join('\r\n');
  const mkAgentWithOut = out => createAgentService({
    getDb: () => ({ services: [], settings: {}, agentProposals: [] }), saveDb() {}, uuid: () => 'u', sanitizeDeep: v => v,
    isValidServiceId: () => true, t: k => k, auditLog() {}, send() {}, pushLog() {},
    running: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => ({ ok: true }), killTree() {},
    logBuf: new Map(), logBatcher: { discard() {} }, logLimit: 50, fts: { ready: false },
    analysisDir: () => os.tmpdir(), logsDir: () => os.tmpdir(),
    platform: 'win32',
    spawnFn: cmd => {
      const c = mkChild(123);
      setTimeout(() => {
        if (cmd === 'cmd.exe') c.stdout.emit('data', Buffer.from(out));
        c.emit('close', 0);
      }, 5);
      return c;
    },
  });

  const svc = mkAgentWithOut(netstatOut);
  assert.equal(await svc.portHolderPid(3000), 3333, '必须选本地 LISTENING :3000 的 PID 3333，而非 ESTABLISHED 尾 PID 1111 或 :30000 前缀端口 PID 2222');
  assert.equal(await svc.portHolderPid(30000), 2222);
  assert.equal(await svc.portHolderPid(3999), null, '仅子串/无监听端口应返回 null');

  const onlyEst = mkAgentWithOut('  TCP    10.0.0.5:51000         10.0.0.9:3000          ESTABLISHED     1111\r\n');
  assert.equal(await onlyEst.portHolderPid(3000), null, '只有 ESTABLISHED 远端连接时不得误判为端口占用监听者');

  // 杀进程前系统关键 PID / 关键映像拒杀（含纯 PID 规则与 cmdline 映像规则）
  const kills = [];
  const svcGuard = createAgentService({
    getDb: () => ({ services: [], settings: {}, agentProposals: [] }), saveDb() {}, uuid: () => 'u', sanitizeDeep: v => v,
    isValidServiceId: () => true, t: k => k, auditLog() {}, send() {}, pushLog() {},
    running: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => ({ ok: true }),
    killTree: pid => kills.push(pid),
    logBuf: new Map(), logBatcher: { discard() {} }, logLimit: 50, fts: { ready: false },
    analysisDir: () => os.tmpdir(), logsDir: () => os.tmpdir(),
  });
  const run = p => svcGuard.AGENT_ACTIONS['kill-port'].run({ port: 3000 }, { snapshot: { killed: p } });
  for (const bad of [{ pid: 4, cmdline: 'System' }, { pid: process.pid, cmdline: 'node.exe' }, { pid: 8123, cmdline: 'C:\\Windows\\System32\\lsass.exe' }, { pid: 8124, cmdline: 'csrss.exe' }, { pid: 0 }]) {
    kills.length = 0;
    const r = run(bad);
    assert.ok(!String(r).startsWith('killed pid'), `系统关键目标 ${JSON.stringify(bad)} 必须拒绝执行 killTree: ${r}`);
    assert.equal(kills.length, 0, '拒杀目标不得调用 killTree');
  }
  kills.length = 0;
  assert.equal(run({ pid: 321, cmdline: 'node app.js' }), 'killed pid 321');
  assert.deepEqual(kills, [321], '普通业务进程 PID 仍正常终止');
});
