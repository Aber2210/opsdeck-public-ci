/** [N209-A] 剩余代码项回归：R52 崩溃标题 i18n 与安全退出、三入口全部启停统一编排、图标 basename 与 iconsBundle 跨机包、启动 dataDir 可写回退一致性 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createLifecycleService } = require('../../scripts/lifecycle-service.js');
const { createShellService } = require('../../scripts/shell-service.js');
const { createProcessService } = require('../../scripts/process-service.js');
const { createDataService } = require('../../scripts/data-service.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');
const { applyStartupDataDirSelection } = require('../../scripts/data-dir-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function pngBytes(extra = 256) { return Buffer.concat([PNG_HEAD, crypto.randomBytes(extra)]); }

function mkTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

/* ==================== A1 崩溃标题 i18n 与 uncaughtException 先落盘后安全退出 ==================== */

function mkLifecycleForCrash(depsOverride = {}) {
  const exitCalls = [], appExitCalls = [], crashes = [];
  const state = { quitting: false };
  const app = new EventEmitter();
  app.exit = code => { appExitCalls.push(code); };
  app.quit = () => {};
  app.requestSingleInstanceLock = () => true;
  const writeCrash = depsOverride.writeCrash || ((k, v) => { crashes.push([k, v]); return Promise.resolve(); });
  const svc = createLifecycleService({
    app, E2E: true, SMOKE: false, BENCH: false, appDir: ROOT,
    windows: new Set(), globalShortcut: { unregisterAll() {} },
    getQuitting: () => state.quitting, setQuitting: v => { state.quitting = v; },
    sleep, writeCrash,
    migrateLegacyUserData() {}, initStorage: async () => {}, vaultInit: async () => {}, normalizeBioCreds() {},
    credStateLoad() {}, refreshPlugins() {}, ftsStart() {}, fts: {}, persistClusters() {}, getDb: () => ({}), saveDb: async () => {},
    running: new Map(), createWindow() {}, buildTray() {}, resetTray() {}, rebuildShortcuts() {}, applyLoginItem() {},
    restoreLastRunning() {}, startMetricsServer() {}, startLanServer() {}, startApiServer() {}, startFed() {},
    fedHubLoop() {}, fedGossipLoop() {}, surfaceCheck() {}, fedLeaseLoad() {}, fedLeaseSave() {},
    fedLeases: new Map(), fedSelfName: () => 'n', stopAllEmbedded() {},
    fatalExitFn: depsOverride.fatalExitFn || (code => { exitCalls.push(code); }),
  });
  return { svc, state, exitCalls, appExitCalls, crashes };
}

test('A1 installCrashHandler 等慢 writeCrash 完成后退出一次、置 setQuitting(true) 且防崩溃风暴重复 exit', async () => {
  const order = [];
  const h = mkLifecycleForCrash({
    writeCrash: (k, v) => {
      order.push('writeStart:' + k + ':' + v.message);
      return new Promise(r => setTimeout(() => { order.push('writeDone'); r(true); }, 70));
    },
    fatalExitFn: code => { order.push('exit:' + code); h.exitCalls.push(code); },
  });
  const before = process.listenerCount('uncaughtException');
  const fn = h.svc.installCrashHandler();
  try {
    assert.equal(process.listenerCount('uncaughtException'), before + 1);
    fn(new Error('first-boom'));
    fn(new Error('second-boom'));
    assert.deepEqual(order, ['writeStart:uncaughtException:first-boom']);
    await sleep(25);
    assert.deepEqual(h.exitCalls, [], 'writeCrash 未完成前不得提前退出');
    assert.equal(h.state.quitting, false);
    await sleep(90);
    assert.deepEqual(order, ['writeStart:uncaughtException:first-boom', 'writeDone', 'exit:1']);
    assert.deepEqual(h.exitCalls, [1]);
    assert.equal(h.state.quitting, true);
    assert.equal(h.appExitCalls.length, 0, '有 fatalExitFn 时不重复调 app.exit');
  } finally {
    process.removeListener('uncaughtException', fn);
  }
  assert.equal(process.listenerCount('uncaughtException'), before);
});

test('A1 installCrashHandler 在 writeCrash reject、同步抛错或永不返回时仍在有界时间内安全退出', async () => {
  for (const writeCrash of [
    () => { const p = Promise.reject(new Error('disk-full')); p.catch(() => {}); return p; },
    () => { throw new Error('sync-fail'); },
  ]) {
    const h = mkLifecycleForCrash({ writeCrash });
    const fn = h.svc.installCrashHandler();
    try {
      fn(new Error('crash-x'));
      await sleep(40);
      assert.deepEqual(h.exitCalls, [1]);
      assert.equal(h.state.quitting, true);
    } finally { process.removeListener('uncaughtException', fn); }
  }
  const slow = mkLifecycleForCrash({ writeCrash: () => new Promise(() => {}) });
  const fn2 = slow.svc.installCrashHandler();
  try {
    fn2(new Error('hang-forever'));
    await sleep(250);
    assert.deepEqual(slow.exitCalls, [], '有界 1500ms 超时未到前不提前退出');
    await sleep(1450);
    assert.deepEqual(slow.exitCalls, [1], 'writeCrash 挂起也须在 1500ms 有界超时后退出');
  } finally { process.removeListener('uncaughtException', fn2); }
});

test('A1 shell-service 崩溃弹窗标题走 cr.crashedTitle 且 zh-CN/en 字典对称存在该键', async () => {
  const dict = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/js/i18n-strings.json'), 'utf8'));
  assert.equal(typeof dict['zh-CN']['cr.crashedTitle'], 'string');
  assert.equal(typeof dict.en['cr.crashedTitle'], 'string');
  assert.ok(dict['zh-CN']['cr.crashedTitle'].trim() && dict.en['cr.crashedTitle'].trim());

  const dialogs = [], crashes = [];
  class FakeWin extends EventEmitter {
    constructor() {
      super();
      this.webContents = new EventEmitter();
      this.webContents.reload = () => {};
      this.webContents.setWindowOpenHandler = () => {};
    }
    on(ev, fn) { return super.on(ev, fn); }
    once(ev, fn) { return super.once(ev, fn); }
    loadFile() {} show() {} focus() {} isVisible() { return true; } isFocused() { return false; } isDestroyed() { return false; }
  }
  const winRef = { w: null };
  class WinFactory extends FakeWin {
    constructor() { super(); winRef.w = this; }
  }
  const svc = createShellService({
    getDb: () => ({ settings: { language: 'zh-CN', hotkeys: {} } }),
    t: k => k, app: { getPath: () => os.tmpdir(), quit() {} },
    BrowserWindow: WinFactory, Tray: class {}, Menu: { buildFromTemplate: t => t },
    nativeImage: { createFromBuffer: () => ({}) }, globalShortcut: { unregisterAll() {}, register: () => true },
    dialog: { showMessageBox: async (_w, opts) => { dialogs.push(opts); return { response: 1 }; } },
    appDir: ROOT, windows: new Set(), getFocusWindow: () => null, setFocusWindow() {},
    writeCrash: async (kind, details) => { crashes.push([kind, details]); },
    startAllRunning() {}, stopAllRunning() {}, launchServiceById() {}, sleep: async () => {}, isQuitting: () => true,
  });
  svc.createWindow('');
  winRef.w.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  await sleep(30);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, 'cr.crashedTitle');
  assert.deepEqual(dialogs[0].buttons, ['cr.reload', 'common.close']);
  assert.deepEqual(crashes, [['render-process-gone', { reason: 'crashed' }]]);
});

/* ==================== A2 三入口全部启停统一后端拓扑与就绪/降级汇总 ==================== */

const baseCmds = cmd => [{ id: 'c-' + cmd, name: cmd, cmd: 'echo ' + cmd, cmdType: 'generic', enabled: true, exec: 'and' }];
const mkProcSvc = () => [{ id: 'db', name: 'DB', path: '/work/db', type: 'generic', host: 'local', env: [], dependsOn: [], health: { type: 'none', port: 5432, timeout: 5 }, commands: baseCmds('db') }, { id: 'app', name: 'App', path: '/work/app', type: 'generic', host: 'local', env: [], dependsOn: ['db'], health: { type: 'none', port: '', timeout: 5 }, commands: baseCmds('app') }];

function createProcHarness(services, overrides = {}) {
  const db = { services, terminals: [], settings: { launchMode: 'embedded', stopEmbeddedOnQuit: false } };
  const events = [], cancels = [], agentCancels = [];
  let pid = 1000;
  const spawnFn = overrides.spawnFn || ((cmd, args, opts) => {
    const cwd = String(opts && opts.cwd || '');
    if (cwd.endsWith('/db')) events.push('launch:db');
    else if (cwd.endsWith('/app')) events.push('launch:app');
    const c = new EventEmitter();
    c.pid = ++pid; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.kill = () => {}; c.unref = () => {};
    return c;
  });
  const svc = createProcessService({
    getDb: () => db, send: () => {}, t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    sanitizeDeep: v => v,
    pushLog: () => {}, rotateIfNeeded: () => {}, resolveEnvValue: v => String(v == null ? '' : v),
    whichSync: () => null, asQuote: s => `"${s}"`, ptyMod: null,
    vault: { key: null, blob: null, data: { secrets: {} } },
    recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    startHealth: () => {}, stopHealth: () => {},
    waitReady: overrides.waitReady || (async () => true),
    cancelAutoRestart: id => cancels.push(id),
    cancelAgentRestart: id => agentCancels.push(id),
    maybeAutoRestart: () => {}, startMetrics: () => {}, stopMetrics: () => {},
    getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    isPidAliveFn: overrides.isPidAliveFn || null,
    spawnFn, platform: 'win32', existsSync: () => false, homedir: () => 'C:\\Users\\test',
  });
  return { svc, db, events, cancels, agentCancels };
}

test('A2 startAllOrchestrated 按拓扑序等待上游健康就绪后才拉下游（launch:db → waitDone:db → launch:app）', async () => {
  const svcs = mkProcSvc();
  svcs[0].health = { type: 'http', port: 5432, timeout: 5 };   /* db 有健康探针，app 依赖 db */
  const events = [];
  let releaseDb = null;
  const dbGate = new Promise(r => { releaseDb = () => r(true); });
  const h = createProcHarness(svcs, {
    spawnFn: (cmd, args, opts) => {
      const tag = String(opts && opts.cwd).endsWith('db') ? 'db' : 'app';
      events.push('launch:' + tag);
      const c = new EventEmitter();
      c.pid = tag === 'db' ? 501 : 502; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
      c.kill = () => {}; c.unref = () => {};
      return c;
    },
    waitReady: id => {
      events.push('waitStart:' + id);
      return dbGate.then(v => { events.push('waitDone:' + id); return v; });
    },
  });
  const p = h.svc.startAllOrchestrated();
  await sleep(20);
  const earlyEvents = [...events];
  releaseDb();
  const r = await p;
  assert.deepEqual(earlyEvents, ['launch:db', 'waitStart:db'], 'db 健康探针未就绪前不得提前拉起 app');
  assert.deepEqual(events, ['launch:db', 'waitStart:db', 'waitDone:db', 'launch:app']);
  assert.deepEqual(r, { ok: true, partial: false, started: ['db', 'app'], failed: [], degradedDependencies: [] });
});

test('A2 startAllOrchestrated 跳过已在 running 的服务、失败项入 failed 不中断其余分支且降级名称去重汇总', async () => {
  const svcs = [
    { id: 'already', name: 'Already', path: '/work/already', host: 'local', env: [], dependsOn: [], health: { type: 'none' }, commands: baseCmds('already') },
    { id: 'bad', name: 'BadSvc', path: '/work/bad', host: 'local', env: [], dependsOn: [], health: { type: 'none' }, commands: baseCmds('bad') },
    { id: 'slow1', name: 'SlowSvc', path: '/work/slow1', host: 'local', env: [], dependsOn: [], health: { type: 'http', port: 18081, timeout: 5 }, commands: baseCmds('slow1') },
    { id: 'slow2', name: 'SlowSvc', path: '/work/slow2', host: 'local', env: [], dependsOn: [], health: { type: 'http', port: 18082, timeout: 5 }, commands: baseCmds('slow2') },
    { id: 'ok1', name: 'Ok1', path: '/work/ok1', host: 'local', env: [], dependsOn: [], health: { type: 'none' }, commands: baseCmds('ok1') },
    { id: 'archived', name: 'Arch', path: '/work/arch', archived: true, host: 'local', env: [], dependsOn: [], health: { type: 'none' }, commands: baseCmds('arch') },
    { id: 'nocmd', name: 'NoCmd', path: '/work/nocmd', host: 'local', env: [], dependsOn: [], health: { type: 'none' }, commands: [] },
  ];
  const spawnedCwds = [];
  const h = createProcHarness(svcs, {
    spawnFn: (cmd, args, opts) => {
      const cwd = String(opts && opts.cwd || '');
      spawnedCwds.push(cwd);
      if (cwd.endsWith('/bad')) throw new Error('boom-launch');
      const c = new EventEmitter();
      c.pid = 2000 + spawnedCwds.length; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
      c.kill = () => {}; c.unref = () => {};
      return c;
    },
    waitReady: async id => id !== 'slow1' && id !== 'slow2' ? true : false,
  });
  h.svc.running.set('already', { mode: 'embedded', pid: 77, procs: [{ kill() {} }], startedAt: 1, manual: false });
  const r = await h.svc.startAllOrchestrated();
  assert.equal(r.ok, false);
  assert.equal(r.partial, true);
  assert.deepEqual([...r.started].sort(), ['ok1', 'slow1', 'slow2']);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].id, 'bad');
  assert.equal(r.failed[0].name, 'BadSvc');
  assert.ok(String(r.failed[0].error).includes('boom-launch'));
  assert.deepEqual(r.degradedDependencies, ['SlowSvc'], '同名/重复降级依赖汇总去重');
  assert.ok(!spawnedCwds.some(p => p.endsWith('/already') || p.endsWith('/arch') || p.endsWith('/nocmd')), 'running/归档/无命令目标不得重复拉起');
});

test('A2 stopAllOrchestrated 逆拓扑先停依赖方并取消自动重启、返回 {ok:true, stopped}', () => {
  const h = createProcHarness(mkProcSvc());
  for (const id of ['db', 'app']) h.svc.running.set(id, { mode: 'embedded', pid: id === 'db' ? 11 : 12, procs: [{ kill() {} }], startedAt: 1, manual: false });
  const res = h.svc.stopAllOrchestrated();
  assert.deepEqual(res, { ok: true, stopped: ['app', 'db'] });
  assert.equal(h.svc.running.size, 0);
  assert.ok(h.cancels.includes('app') && h.cancels.includes('db'), 'cancelAutoRestart 被取消调用');
  assert.ok(h.agentCancels.includes('app') && h.agentCancels.includes('db'), 'cancelAgentRestart 被取消调用');
});

test('A2 IPC service:launch / service:stop 经 __all_services__ 哨兵路由到编排且 handler 键与普通 id 路径不变', async () => {
  const svcs = mkProcSvc();
  const h = createProcHarness(svcs, { isPidAliveFn: () => false });
  const handlers = {};
  h.svc.registerIpc((ch, fn) => { handlers[ch] = fn; });
  assert.deepEqual(Object.keys(handlers).sort(), ['service:launch', 'service:stop', 'service:stopCascade', 'pty:write', 'pty:resize', 'docker:action'].sort());

  const lr = await handlers['service:launch'](null, { serviceId: '__all_services__' });
  assert.equal(lr.ok, true);
  assert.deepEqual(lr.started, ['db', 'app']);
  const lr2 = await handlers['service:launch'](null, { serviceId: '__all_services__' });
  assert.deepEqual(lr2.started, [], '已运行服务经哨兵第二次触发不重复拉起');

  const singleMissing = await handlers['service:launch'](null, { serviceId: 'not-exist-id' });
  assert.equal(singleMissing.ok, false, '普通 serviceId 仍走原 launchServiceById/launchWithDeps 单服务路径');

  const sr = handlers['service:stop'](null, '__all_services__');
  assert.deepEqual(sr, { ok: true, stopped: ['app', 'db'] });
  assert.equal(h.svc.running.size, 0);

  h.svc.running.set('db', { mode: 'embedded', pid: 11, procs: [{ kill() {} }], startedAt: 1, manual: false });
  const normalStop = await handlers['service:stop'](null, 'db');   /* [N210-B AGENTS §3] 单服务停止契约升级为有界异步确认退出（原同步 {ok:true} 不再适用） */
  assert.equal(normalStop.ok, true);
  assert.equal(normalStop.exited, true);
});

function extractAsyncFns(relPath, names) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  let code = '';
  for (const name of names) {
    const start = src.indexOf(`async function ${name}(`);
    assert.ok(start >= 0, `${name} 函数存在`);
    const open = src.indexOf('{', start);
    let depth = 0, end = -1;
    for (let i = open; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    assert.ok(end > start, `${name} 函数体完整`);
    code += src.slice(start, end) + '\n';
  }
  return new Function('state', 'isRunning', 'api', 'toast', 't', 'topoOrderServiceIds',
    code + `\nreturn { ${names.join(', ')} };`);
}

test('A2 app.js 顶栏 startAll/stopAll 改走 __all_services__ 单次 IPC 并保留早退、失败与降级提示', async () => {
  const toasts = [], launchCalls = [], stopCalls = [];
  const state = {
    services: [
      { id: 'db', name: 'DB', dependsOn: [], commands: [{ cmd: 'run-db', enabled: true }] },
      { id: 'app', name: 'App', dependsOn: ['db'], commands: [{ cmd: 'run-app', enabled: true }] },
    ],
    running: { db: {} },
  };
  const api = {
    launchService: async (...a) => { launchCalls.push(a); return { ok: true, started: ['app'], failed: [{ id: 'app', name: 'App', error: 'port busy' }], degradedDependencies: ['DB'] }; },
    stopService: async id => { stopCalls.push(id); return { ok: true, stopped: ['db'] }; },
  };
  const toast = (...a) => toasts.push(a);
  const t = (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k);
  const topoOrderServiceIds = (all, ids) => ids;
  const { startAll, stopAll } = extractAsyncFns('src/js/app.js', ['startAll', 'stopAll'])(
    state, id => !!state.running[id], api, toast, t, topoOrderServiceIds);

  await startAll();
  assert.equal(launchCalls.length, 1, 'startAll 只发一次 __all_services__ 编排 IPC，不再逐个循环调用');
  assert.equal(launchCalls[0][0], '__all_services__');
  assert.ok(toasts.some(a => a[1] === 'err' && a[0].includes('App') && a[0].includes('port busy')), '失败项名称与错误须 toast 提示');
  assert.ok(toasts.some(a => a[1] === 'warn' && a[0].includes('toast.depDegraded')), '降级依赖提示保留');

  toasts.length = 0;
  await stopAll();
  assert.deepEqual(stopCalls, ['__all_services__']);
  assert.ok(toasts.some(a => a[0] === 'toast.stoppedAll' && a[1] === 'ok'));

  state.running = {};
  stopCalls.length = 0;
  await stopAll();
  assert.deepEqual(stopCalls, [], '无运行实例 stopAll 早退不发 IPC');

  state.services = [{ id: 'empty', name: 'E', commands: [] }];
  toasts.length = 0;
  launchCalls.length = 0;
  await startAll();
  assert.deepEqual(toasts, [['toast.noStartable', 'info']]);
  assert.deepEqual(launchCalls, []);
});

/* ==================== A3 图标 basename 存库、显示解析与 iconsBundle 跨机闭环 ==================== */

function mkDataHarness(root, iconDirRef, services = []) {
  const db = {
    services, terminals: [], profiles: [], workspaces: [], templates: [], settings: { language: 'zh-CN', api: { token: 'SECRET-TOKEN' }, lan: {} },
    history: [], pluginPins: {}, syncQueue: [],
  };
  const logsDir = path.join(root, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const dsDeps = {
    getDb: () => db, saveDb: () => {}, hasCycle: () => false, t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k), auditLog: () => {},
    app: { getPath: () => root, getVersion: () => '15.0.0' }, getPlugins: () => [], BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '',
    healthState: new Map(), fts: { ready: true, fatal: false }, vault: { blob: null, key: null, data: { secrets: {} } },
    running: new Map(), urlState: new Map(), ptyMod: null,
    logBuf: new Map(), logWriteQ: new Map(), logWriteDepth: new Map(), logBatcher: { discard() {} }, errClusters: new Map(), clusterDirty: new Map(),
    llmSessions: new Map(), healthTimers: new Map(), healthTimeouts: new Map(), healthGen: new Map(), healthHistory: new Map(),
    cancelAutoRestart() {}, alertState: new Map(), urlTail: new Map(), lastMetrics: new Map(), metricsHistory: new Map(), metrics: { prev: new Map() },
    exiting: new Map(), stopServiceById() {}, launchServiceById() {}, killTree() {}, broadcastStatus() {}, whichSync: () => null,
    analysisDir: () => root, logsDir: () => logsDir, iconsDir: () => iconDirRef.dir,
  };
  const dataSvc = createDataService(dsDeps);
  return { db, dataSvc, dsDeps };
}

function mkSyncHarness(db, iconDirRef, tmpDir, overrides = {}) {
  const svc = createDataSyncService(Object.assign({
    getDb: () => db, saveDb: () => {}, uuid: () => crypto.randomUUID(), hasCycle: () => false,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k), auditLog: () => {}, send: () => {},
    resolveEnvValue: v => v, outboundOk: () => true,
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: path.join(tmpDir, 'backup.json') }),
      showOpenDialog: async () => ({ canceled: true }),
      showMessageBox: async () => ({ response: 0 }),
    },
    getAnyWin: () => null, getDownloadsDir: () => tmpDir,
    snapshotConfigBase() {}, configPushNow: async () => ({ ok: true }), cfgsvcPushNow: async () => ({ ok: true }),
    iconsDir: () => iconDirRef.dir,
  }, overrides));
  return svc;
}

test('A3 saveService 存 basename、返回副本与 getDataPayload 展开当前 iconsDir 绝对路径、同名冲突改名与跨目录幂等', t => {
  const tmp = mkTmp(t, 'lsm-n209-icon-');
  const srcDir = path.join(tmp, 'src-a'), srcDir2 = path.join(tmp, 'src-b');
  fs.mkdirSync(srcDir); fs.mkdirSync(srcDir2);
  const p1 = path.join(srcDir, 'logo.png'); fs.writeFileSync(p1, pngBytes(32));
  const p2 = path.join(srcDir2, 'logo.png'); fs.writeFileSync(p2, pngBytes(64));
  const iconDirRef = { dir: path.join(tmp, 'icons1') };
  const { db, dataSvc } = mkDataHarness(tmp, iconDirRef);

  const r1 = dataSvc.saveService({ name: 'A', path: '/pa', icon: { type: 'file', value: p1 }, commands: baseCmds('a') });
  assert.equal(r1.ok, true);
  const id = r1.service.id;
  assert.equal(path.basename(db.services[0].icon.value), db.services[0].icon.value, 'db 内 icon.value 必须为纯 basename');
  const bn1 = db.services[0].icon.value;
  assert.ok(fs.existsSync(path.join(iconDirRef.dir, bn1)), '文件已复制到 iconsDir');
  assert.equal(r1.service.icon.value, path.join(iconDirRef.dir, bn1), 'saveService 返回副本展开绝对路径供前端渲染');
  assert.ok(fs.existsSync(r1.service.icon.value));

  /* 再次保存已展开的绝对路径或 basename 均幂等归一为同一 basename */
  const rUpd = dataSvc.saveService({ id, name: 'A2', path: '/pa', icon: { type: 'file', value: r1.service.icon.value } });
  assert.equal(rUpd.ok, true);
  assert.equal(db.services[0].icon.value, bn1, '展开后再保存幂等回到同一 basename');
  assert.equal(fs.readdirSync(iconDirRef.dir).filter(n => n.startsWith('logo')).length, 1);

  /* 同名不同内容的外部图标冲突改名、不覆盖原文件 */
  const r2 = dataSvc.saveService({ name: 'B', path: '/pb', icon: { type: 'file', value: p2 }, commands: baseCmds('b') });
  assert.equal(r2.ok, true);
  const bn2 = db.services.find(s => s.id === r2.service.id).icon.value;
  assert.notEqual(bn2, bn1, '同名不同内容须改名避免覆盖');
  assert.equal(sha256(fs.readFileSync(path.join(iconDirRef.dir, bn1))), sha256(fs.readFileSync(p1)));
  assert.equal(sha256(fs.readFileSync(path.join(iconDirRef.dir, bn2))), sha256(fs.readFileSync(p2)));

  /* 切换 iconsDir 目录后 getDataPayload 展开新目录下路径 */
  const dir2 = path.join(tmp, 'icons2');
  fs.mkdirSync(dir2);
  fs.copyFileSync(path.join(iconDirRef.dir, bn1), path.join(dir2, bn1));
  iconDirRef.dir = dir2;
  const payload = dataSvc.getDataPayload();
  const s1View = payload.services.find(s => s.id === id);
  assert.equal(s1View.icon.value, path.join(dir2, bn1));
  assert.ok(fs.existsSync(s1View.icon.value));

  /* B6B 兼容：旧不存在绝对路径仍回退当前 iconsDir/basename */
  const legacyAbs = path.join(tmp, 'old-machine', 'logo.png');
  db.services.find(s => s.id === id).icon = { type: 'file', value: legacyAbs };
  assert.equal(dataSvc.getDataPayload().services.find(s => s.id === id).icon.value, path.join(dir2, bn1));
});

test('A3 saveServiceDirect 同样将真实外部图标归一为 basename 并返回展开路径', t => {
  const tmp = mkTmp(t, 'lsm-n209-direct-');
  const iconDirRef = { dir: path.join(tmp, 'icons') };
  const src = path.join(tmp, 'direct.png');
  fs.writeFileSync(src, pngBytes(16));
  const { db, dataSvc } = mkDataHarness(tmp, iconDirRef);
  const r = dataSvc.saveServiceDirect({ name: 'D', path: '/d', icon: { type: 'file', value: src }, commands: baseCmds('d') });
  assert.equal(r.ok, true);
  const stored = db.services[0].icon.value;
  assert.equal(path.basename(stored), stored);
  assert.notEqual(stored, src);
  assert.ok(fs.existsSync(path.join(iconDirRef.dir, stored)));
  assert.equal(r.service.icon.value, path.join(iconDirRef.dir, stored));
});

test('A3 exportData 有 file 图标写 iconsBundle 且脱敏 token、无 file 图标不加 iconsBundle 键', async t => {
  const tmp = mkTmp(t, 'lsm-n209-exp-');
  const iconDirRef = { dir: path.join(tmp, 'icons') };
  fs.mkdirSync(iconDirRef.dir, { recursive: true });
  const iconFile = path.join(iconDirRef.dir, 'exp.png');
  const bytes = pngBytes(40);
  fs.writeFileSync(iconFile, bytes);
  const { db, dataSvc } = mkDataHarness(tmp, iconDirRef);
  dataSvc.saveService({ id: crypto.randomUUID(), name: 'WithIcon', path: '/wi', icon: { type: 'file', value: iconFile }, commands: baseCmds('w') });
  const syncSvc = mkSyncHarness(db, iconDirRef, tmp);
  t.after(() => syncSvc.stopAutoRetry());

  const out1 = await syncSvc.exportData();
  assert.ok(out1 && fs.existsSync(out1));
  const j1 = JSON.parse(fs.readFileSync(out1, 'utf8'));
  assert.ok(j1.iconsBundle && typeof j1.iconsBundle === 'object');
  const ids = Object.keys(j1.iconsBundle);
  assert.equal(ids.length, 1);
  assert.equal(j1.iconsBundle[ids[0]].data, bytes.toString('base64'));
  assert.ok(j1.iconsBundle[ids[0]].name.endsWith('.png'));
  assert.equal(j1.settings.api.token, '', 'settings.api.token 保持掩码为空字符串');

  const db2Root = mkTmp(t, 'lsm-n209-exp2-');
  const ref2 = { dir: path.join(db2Root, 'icons') };
  const { db: db2 } = mkDataHarness(db2Root, ref2, [{ id: crypto.randomUUID(), name: 'Letter', path: '/l', icon: { type: 'letter', value: 'L' } }]);
  const sync2 = mkSyncHarness(db2, ref2, db2Root);
  t.after(() => sync2.stopAutoRetry());
  const out2 = await sync2.exportData();
  const j2 = JSON.parse(fs.readFileSync(out2, 'utf8'));
  assert.ok(!('iconsBundle' in j2), '无 file 图标时导出 JSON 不加 iconsBundle 键');
});

test('A3 跨机 iconsBundle 导入恢复真实字节 sha256、目标机 basename 存库与展开路径、不污染无关本地服务', t => {
  const tmpA = mkTmp(t, 'lsm-n209-pcA-');
  const refA = { dir: path.join(tmpA, 'icons') };
  const srcPng = path.join(tmpA, 'origin.png');
  const bytes = pngBytes(1024);
  fs.writeFileSync(srcPng, bytes);
  const srcId = crypto.randomUUID();
  const a = mkDataHarness(tmpA, refA, []);
  a.dataSvc.saveService({ id: srcId, name: 'SvcA', path: '/machineA/app', icon: { type: 'file', value: srcPng }, commands: baseCmds('x') });

  const tmpB = mkTmp(t, 'lsm-n209-pcB-');
  const refB = { dir: path.join(tmpB, 'machineB-icons') };
  fs.mkdirSync(refB.dir, { recursive: true });
  const localIconFile = path.join(refB.dir, 'keep-local.png');
  fs.writeFileSync(localIconFile, Buffer.from('LOCAL-ICON-BYTES'));
  const unrelatedId = crypto.randomUUID();
  const b = mkDataHarness(tmpB, refB, [
    { id: unrelatedId, name: 'LocalOnly', path: '/local/only', icon: { type: 'file', value: path.basename(localIconFile) } },
  ]);
  const syncB = mkSyncHarness(b.db, refB, tmpB);
  t.after(() => syncB.stopAutoRetry());

  /* 模拟跨机：B 上不存在 A 的原路径 srcPng；将 A 的导出 JSON 直接落盘后解析导入 */
  return Promise.resolve().then(async () => {
    const syncA = mkSyncHarness(a.db, refA, tmpA);
    t.after(() => syncA.stopAutoRetry());
    const exportedPath = await syncA.exportData();
    const exportedObj = JSON.parse(fs.readFileSync(exportedPath, 'utf8'));
    /* 额外塞入一条针对 B 本地无关服务的图标键：恢复只应作用于本次导入涉及的服务 */
    if (!exportedObj.iconsBundle || typeof exportedObj.iconsBundle !== 'object') exportedObj.iconsBundle = {};
    exportedObj.iconsBundle[unrelatedId] = { name: 'hijack.png', data: pngBytes(12).toString('base64') };

    const r = syncB.applyImportedData(exportedObj);
    assert.deepEqual(r, { ok: true, added: 1, updated: 0, terminals: 0 }, 'applyImportedData 返回键严格保持原 4 键不增不减');
    assert.deepEqual(Object.keys(r).sort(), ['added', 'ok', 'terminals', 'updated']);
    const importedSvc = b.db.services.find(s => s.name === 'SvcA');
    assert.ok(importedSvc);
    assert.equal(path.basename(importedSvc.icon.value), importedSvc.icon.value);
    assert.equal(importedSvc.icon.type, 'file');
    const newFp = path.join(refB.dir, importedSvc.icon.value);
    assert.ok(fs.existsSync(newFp));
    assert.equal(sha256(fs.readFileSync(newFp)), sha256(bytes), '跨机恢复图标字节 sha256 与源完全一致');
    const view = b.dataSvc.getDataPayload().services.find(s => s.id === importedSvc.id);
    assert.equal(view.icon.value, newFp);
    assert.ok(fs.existsSync(view.icon.value));

    const localOnly = b.db.services.find(s => s.id === unrelatedId);
    assert.deepEqual(localOnly.icon, { type: 'file', value: path.basename(localIconFile) }, 'iconsBundle 中指向未导入本地服务的键不得篡改本地无关服务');
    assert.equal(fs.readFileSync(localIconFile, 'utf8'), 'LOCAL-ICON-BYTES');
  });
});

test('A3 大于 200KB base64 的图标经 applyImportedData（含 sanitizeDeep 前置）仍完整无损恢复', t => {
  const tmp = mkTmp(t, 'lsm-n209-big-');
  const ref = { dir: path.join(tmp, 'icons') };
  const { db } = mkDataHarness(tmp, ref, []);
  const sync = mkSyncHarness(db, ref, tmp);
  t.after(() => sync.stopAutoRetry());
  const bigBytes = pngBytes(220 * 1024);   /* base64 约 300KB，超过 sanitizeDeep 20 万字符截断阈值 */
  const b64 = bigBytes.toString('base64');
  assert.ok(b64.length > 200000);
  const sid = crypto.randomUUID();
  const r = sync.applyImportedData({
    services: [{ id: sid, name: 'BigIcon', path: '/big', commands: baseCmds('b') }],
    iconsBundle: { [sid]: { name: 'big.png', data: b64 } },
  });
  assert.deepEqual(r, { ok: true, added: 1, updated: 0, terminals: 0 });
  const s = db.services.find(x => x.id === sid);
  assert.ok(s && s.icon && s.icon.type === 'file');
  const fp = path.join(ref.dir, s.icon.value);
  assert.ok(fs.existsSync(fp));
  assert.equal(sha256(fs.readFileSync(fp)), sha256(bigBytes), '大图未被 sanitizeDeep 截断');
});

test('A3 恶意 iconsBundle（穿越名/非图片扩展/伪造魔数/超限大小/含 script SVG）只跳过坏图标且不落盘到目录外', t => {
  const tmp = mkTmp(t, 'lsm-n209-evil-');
  const ref = { dir: path.join(tmp, 'icons') };
  const { db } = mkDataHarness(tmp, ref, []);
  const sync = mkSyncHarness(db, ref, tmp);
  t.after(() => sync.stopAutoRetry());

  const png = pngBytes(64), pngB64 = png.toString('base64');
  const bigBuf = Buffer.alloc(512 * 1024 + 16, 0x41); png.copy(bigBuf, 0);
  const services = Array.from({ length: 7 }, (_, i) => ({
    id: `11111111-2222-4333-8444-${String(i + 1).padStart(12, '0')}`,
    name: 'M' + i, path: '/m/' + i, icon: { type: 'letter', value: '' }, commands: baseCmds('c' + i),
  }));
  const imported = {
    services,
    iconsBundle: {
      [services[0].id]: { name: '../evil.js', data: Buffer.from('alert(1)').toString('base64') },
      [services[1].id]: { name: 'evil.exe', data: pngB64 },
      [services[2].id]: { name: 'fake.png', data: Buffer.from('MZ9000-not-a-png').toString('base64') },
      [services[3].id]: { name: 'oversize.png', data: bigBuf.toString('base64') },
      [services[4].id]: { name: 'xss.svg', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64') },
      /* 合法 PNG 但 entry.name 带目录穿越：扩展名 .png 合法 → 恢复时必须用随机安全文件名落在 iconsDir 内 */
      [services[5].id]: { name: '../../escape.png', data: pngB64 },
      /* 合法 SVG（无 script）→ 正常恢复 */
      [services[6].id]: { name: 'ok.svg', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>').toString('base64') },
    },
  };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a); };
  let r;
  try { r = sync.applyImportedData(imported); } finally { console.warn = origWarn; }

  assert.deepEqual(r, { ok: true, added: 7, updated: 0, terminals: 0 }, '单个坏图标不拖垮整包导入且不新增返回键');
  assert.deepEqual(Object.keys(r).sort(), ['added', 'ok', 'terminals', 'updated']);
  for (let i = 0; i <= 4; i++) {
    const s = db.services.find(x => x.id === services[i].id);
    assert.ok(!s.icon || s.icon.type !== 'file', `坏图标 ${i} 未写入服务 icon`);
  }
  const goodPngSvc = db.services.find(x => x.id === services[5].id);
  const goodSvgSvc = db.services.find(x => x.id === services[6].id);
  assert.ok(goodPngSvc.icon && path.basename(goodPngSvc.icon.value) === goodPngSvc.icon.value);
  assert.equal(path.extname(goodPngSvc.icon.value), '.png');
  assert.equal(goodPngSvc.icon.value, path.basename(goodPngSvc.icon.value));
  assert.equal(goodPngSvc.icon.value.includes('..'), false);
  assert.equal(sha256(fs.readFileSync(path.join(ref.dir, goodPngSvc.icon.value))), sha256(png));
  assert.ok(goodSvgSvc.icon && path.extname(goodSvgSvc.icon.value) === '.svg');
  const iconsFiles = fs.readdirSync(ref.dir);
  assert.equal(iconsFiles.length, 2, `iconsDir 内应只有 2 个通过校验的图标，实际：${JSON.stringify(iconsFiles)}`);
  assert.deepEqual(fs.readdirSync(tmp).sort(), ['icons', 'logs'], '临时根目录下除 icons/logs 外无任何逃逸/外落文件（evil.js/escape.png 均未落盘）');
});

/* ==================== A4 启动数据目录可写性预检与 mode/source 回退一致性 ==================== */

test('A4 applyStartupDataDirSelection 成功路径做 mkdir + W_OK 可写预检并按需 setPath，返回原 mode/source/warning', () => {
  const calls = [];
  const target = path.join(os.tmpdir(), 'lsm-n209-custom-dir');
  const sysDef = path.join(os.tmpdir(), 'lsm-n209-sysdef');
  const res = applyStartupDataDirSelection({
    startup: { dir: target, mode: 'custom', source: 'pointer', warning: 'pointer note' },
    systemDefaultDir: sysDef, currentUserDataDir: path.join(os.tmpdir(), 'other-userdata'),
    mkdirFn: (...a) => { calls.push(['mkdir', ...a]); },
    accessFn: (...a) => { calls.push(['access', ...a]); },
    setPathFn: (...a) => { calls.push(['setPath', ...a]); },
  });
  assert.deepEqual(calls, [
    ['mkdir', target],
    ['access', target],
    ['setPath', path.resolve(target)],
  ]);
  assert.deepEqual(res, {
    effectiveDir: path.resolve(target), mode: 'custom', source: 'pointer',
    warning: 'pointer note', fellBack: false,
  });

  const callsSame = [];
  const sameRes = applyStartupDataDirSelection({
    startup: { dir: target, mode: 'default', source: 'system-default', warning: '' },
    systemDefaultDir: sysDef, currentUserDataDir: target,
    mkdirFn: d => callsSame.push(['mkdir', d]), accessFn: d => callsSame.push(['access', d]), setPathFn: d => callsSame.push(['setPath', d]),
  });
  assert.deepEqual(callsSame, [['mkdir', target], ['access', target]], '目录与当前 userData 相同时无需重复 setPath');
  assert.equal(sameRes.fellBack, false);
  assert.equal(sameRes.mode, 'default');
});

test('A4 applyStartupDataDirSelection 在 mkdir 成功但 access(W_OK) 抛 EACCES 时回退 systemDefault 且 mode/source 同步改 default', () => {
  const calls = [];
  const target = path.join(os.tmpdir(), 'lsm-n209-readonly-portable');
  const sysDef = path.join(os.tmpdir(), 'lsm-n209-fallback-sys');
  const res = applyStartupDataDirSelection({
    startup: { dir: target, mode: 'portable-default', source: 'portable', warning: '' },
    systemDefaultDir: sysDef, currentUserDataDir: path.join(os.tmpdir(), 'cur'),
    mkdirFn: d => calls.push(['mkdir', d]),
    accessFn: d => { calls.push(['access', d]); if (path.resolve(d) === path.resolve(target)) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; } },
    setPathFn: d => calls.push(['setPath', d]),
  });
  assert.deepEqual(calls, [
    ['mkdir', target], ['access', target],
    ['mkdir', sysDef], ['setPath', path.resolve(sysDef)], ['access', sysDef],
  ]);
  assert.equal(res.effectiveDir, path.resolve(sysDef));
  assert.equal(res.mode, 'default', '回退系统默认位置后 mode 必须改 default 而非原 portable-default');
  assert.equal(res.source, 'fallback');
  assert.equal(res.fellBack, true);
  assert.ok(res.warning.startsWith('数据目录不可用，已回退系统默认位置：'));
  assert.ok(res.warning.includes('EACCES'));
});

test('A4 applyStartupDataDirSelection 目标 mkdir 失败且回退目录部分步骤再失败时仍不抛裸错并返回一致回退结果', () => {
  const sysDef = path.join(os.tmpdir(), 'lsm-n209-fb2-sys');
  const res = applyStartupDataDirSelection({
    startup: { dir: path.join(os.tmpdir(), 'lsm-n209-bad-root-sub'), mode: 'override', source: 'cli', warning: 'cli warn' },
    systemDefaultDir: sysDef, currentUserDataDir: '',
    mkdirFn: d => { if (path.resolve(d) !== path.resolve(sysDef)) throw new Error('mkdir denied'); throw new Error('fb mkdir denied'); },
    accessFn: d => { if (path.resolve(d) === path.resolve(sysDef)) throw new Error('fb access denied'); },
    setPathFn: () => { throw new Error('setPath denied'); },
  });
  assert.equal(res.effectiveDir, path.resolve(sysDef));
  assert.equal(res.mode, 'default');
  assert.equal(res.source, 'fallback');
  assert.equal(res.fellBack, true);
  assert.ok(res.warning.startsWith('数据目录不可用，已回退系统默认位置：'));
  assert.ok(res.warning.includes('mkdir denied'));
});

test('A4 main.js 在 configureRuntimeConfig 之前经 applyStartupDataDirSelection 处理启动数据目录且保留字面 setPath 调用', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('applyStartupDataDirSelection'), 'main.js 应使用 applyStartupDataDirSelection 预检与回退');
  const iCfg = mainSrc.indexOf("configureRuntimeConfig({ userDataDir: app.getPath('userData') })");
  assert.ok(iCfg > 0);
  assert.ok(mainSrc.slice(0, iCfg).includes("app.setPath('userData'"), 'configureRuntimeConfig 前保留字面 app.setPath(userData');
});

/* ==================== N209-C 独立审查修复回归（CR-02 / CR-03 / CR-04） ==================== */

function isOutsideDir(childDir, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childDir));
  return !!rel && rel.startsWith('..') && !path.isAbsolute(rel);
}

/* 纯 Node 构造 STORE 法最小 zip（跨平台，无外部命令依赖） */
function makeStoredZip(entriesObj) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunks = [], central = [];
  let offset = 0;
  for (const [name, data] of Object.entries(entriesObj)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const content = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const crc = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(content.length, 18); local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, content);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12); cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(content.length, 20); cd.writeUInt32LE(content.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt16LE(0, 30); cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34); cd.writeUInt16LE(0, 36); cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
    offset += local.length + nameBuf.length + content.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(central.length, 8); eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

test('N209-CR02-1 preparePortableHelperRunner 把 Electron 与数据文件复制到 installDir 外独立目录、清理过期目录并拒绝 installDir 内 tmp', async () => {
  const US = require('../../scripts/update-service.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n209-cr02-prep-'));
  try {
    const installDir = path.join(root, 'install');
    const tmpDir = path.join(root, 'tmp');
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    const exePath = path.join(installDir, 'OpsDeck.exe');
    fs.writeFileSync(exePath, 'FAKE-ELECTRON-IMAGE');
    fs.writeFileSync(path.join(installDir, 'icudtl.dat'), 'ICU-DATA');
    fs.writeFileSync(path.join(installDir, 'snapshot_blob.bin'), 'SNAP');
    fs.writeFileSync(path.join(installDir, 'v8_context_snapshot.bin'), 'V8SNAP');

    const stale = path.join(tmpDir, 'opsdeck-update-runner-stale-old');
    fs.mkdirSync(stale, { recursive: true });
    const oldDate = new Date(Date.now() - 45 * 60 * 1000);
    fs.utimesSync(stale, oldDate, oldDate);

    const r = await US.preparePortableHelperRunner({ execPath: exePath, installDir, tmpDir });
    assert.ok(r && typeof r.command === 'string' && typeof r.cwd === 'string' && r.cwd.length > 0, '须返回非空 command 与 cwd');
    assert.ok(isOutsideDir(r.cwd, installDir), 'runner 工作目录必须在 installDir 之外：' + r.cwd);
    assert.notEqual(path.resolve(r.command), path.resolve(exePath), 'runner 可执行文件绝不能仍是被替换的 OpsDeck.exe');
    assert.equal(path.resolve(path.dirname(r.command)), path.resolve(r.cwd), 'runner 可执行文件应位于 runner cwd 内');
    assert.equal(fs.readFileSync(r.command, 'utf8'), 'FAKE-ELECTRON-IMAGE', 'runner exe 必须是独立物理副本');
    assert.equal(fs.readFileSync(path.join(r.cwd, 'icudtl.dat'), 'utf8'), 'ICU-DATA', '必须复制 icudtl.dat 到外部目录防 ICU 启动崩溃');
    assert.equal(fs.readFileSync(path.join(r.cwd, 'snapshot_blob.bin'), 'utf8'), 'SNAP');
    assert.equal(fs.readFileSync(path.join(r.cwd, 'v8_context_snapshot.bin'), 'utf8'), 'V8SNAP');
    assert.equal(fs.existsSync(stale), false, '超过 30 分钟的旧 runner 临时目录应被顺手清理');
    assert.ok(fs.existsSync(exePath), '原 installDir 文件原样未动');
    const r2cache = await US.preparePortableHelperRunner({ execPath: exePath, installDir, tmpDir });
    assert.equal(r2cache.command, r.command, '相同 exe 指纹第二次准备命中稳定缓存复用同一 runner 路径');
    assert.equal(r2cache.reused, true, '第二次缓存命中标记 reused=true');

    await assert.rejects(
      US.preparePortableHelperRunner({ execPath: exePath, installDir, tmpDir: installDir }),
      /installDir/,
      'tmpDir 位于 installDir 内时必须拒绝以防自锁'
    );
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('N209-CR02-2 applyUpdateAdapter 打包真实 exe 文件场景用 installDir 外临时副本启动 helper，relaunch.command 仍为原应用 exe', async () => {
  const { createUpdateService } = require('../../scripts/update-service.js');
  const { EventEmitter } = require('node:events');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n209-cr02-apply-'));
  let spawnedCwd = '';
  try {
    const appExeDir = path.join(root, 'app-install');
    const userData = path.join(root, 'userData');
    const dlDir = path.join(root, 'downloads');
    for (const d of [appExeDir, userData, dlDir]) fs.mkdirSync(d, { recursive: true });
    const appExe = path.join(appExeDir, 'OpsDeck.exe');
    fs.writeFileSync(appExe, 'PACKAGED-ELECTRON-EXE');
    fs.writeFileSync(path.join(appExeDir, 'icudtl.dat'), 'ICU');
    fs.writeFileSync(path.join(appExeDir, 'snapshot_blob.bin'), 'SNAP');
    fs.writeFileSync(path.join(appExeDir, 'v8_context_snapshot.bin'), 'V8SNAP');
    const pkgPath = path.join(userData, 'package.json');
    fs.writeFileSync(pkgPath, JSON.stringify({ name: 'opsdeck', build: { win: { target: ['zip'] } } }));

    const spawnCalls = [];
    let quitCalls = 0;
    const fakeChild = new EventEmitter();
    fakeChild.unref = () => {};
    fakeChild.pid = 54321;

    const svc = createUpdateService({
      getDb: () => ({ settings: { update: {} } }), saveDb: () => {}, send: () => {}, t: k => k,
      app: { isPackaged: true, getPath: k => (k === 'exe' ? appExe : userData), getVersion: () => '0.1.0', quit: () => { quitCalls++; } },
      autoUpdater: null, auditLog: () => {}, resolveEnvValue: v => v,
      packageJsonPath: pkgPath, appDir: ROOT, downloadsDir: () => dlDir,
      updateDryRun: false, platform: 'win32', outboundOk: () => true, fetchFn: async () => { throw new Error('no net'); },
      spawnFn: (...a) => { spawnCalls.push(a); return fakeChild; },
      graceMs: 30,
    });
    const zipPath = path.join(root, 'target.zip');
    fs.writeFileSync(zipPath, 'zip-dummy');

    const r = await svc.applyUpdateAdapter({ packagePath: zipPath, mode: 'portable' });
    assert.equal(r.ok, true, 'helper 启动存活过宽限窗应 ok:true：' + JSON.stringify(r));
    assert.equal(quitCalls, 1, 'helper 确认存活过宽限窗后应用退出次数恰为 1');
    assert.equal(spawnCalls.length, 1, '只 spawn 一次外部 helper');
    const [cmd, args, opts] = spawnCalls[0];
    spawnedCwd = opts && opts.cwd;
    assert.notEqual(cmd, process.execPath, '不应直接用 process.execPath（避免与目标 installDir 同映像自锁）');
    assert.notEqual(cmd, appExe, 'helper command 绝不能是被替换的 app OpsDeck.exe 本体');
    assert.ok(spawnedCwd && path.isAbsolute(spawnedCwd), 'spawn opts.cwd 必须是绝对临时目录');
    assert.equal(opts.env && opts.env.ELECTRON_RUN_AS_NODE, '1', 'helper 以 ELECTRON_RUN_AS_NODE=1 跑纯 Node');
    assert.ok(Array.isArray(args) && args[0].endsWith('portable-updater.js') && args[1].endsWith('.json'), 'helper argv 为脚本绝对路径与 plan JSON');

    const plan = JSON.parse(fs.readFileSync(args[1], 'utf8'));
    assert.equal(path.resolve(plan.relaunch.command), path.resolve(process.execPath), 'plan.relaunch.command 保持原应用启动命令不变');
  } finally {
    if (spawnedCwd && path.basename(path.dirname(spawnedCwd)) === 'opsdeck-update-runtime') {
      try { fs.rmSync(spawnedCwd, { recursive: true, force: true }); } catch {}
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('N209-CR03 cleanRelaunchEnv 剥离 ELECTRON_RUN_AS_NODE 且 executeUpdatePlan 拉起子进程不继承该变量', async () => {
  const cp = require('child_process');
  const PU = require('../../scripts/portable-update-plan-lib.js');
  const clean = PU.cleanRelaunchEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1', KEEP_ME: 'x' });
  assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined, 'cleanRelaunchEnv 不得保留 ELECTRON_RUN_AS_NODE');
  assert.equal(clean.electron_run_as_node, undefined, 'cleanRelaunchEnv 不得保留小写 electron_run_as_node');
  assert.equal(clean.KEEP_ME, 'x');
  assert.equal(clean.PATH, '/bin');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n209-cr03-plan-'));
  const realSpawn = cp.spawn;
  const prevEnv = process.env.ELECTRON_RUN_AS_NODE;
  let capturedEnv = null;
  try {
    const inst = path.join(root, 'inst');
    fs.mkdirSync(inst, { recursive: true });
    fs.writeFileSync(path.join(inst, 'OpsDeck.exe'), 'OLD');
    const zipPath = path.join(root, 'new.zip');
    fs.writeFileSync(zipPath, makeStoredZip({ 'OpsDeck.exe': 'NEW', 'app.txt': 'v2' }));
    const resultFile = path.join(root, 'result.json');
    process.env.ELECTRON_RUN_AS_NODE = '1';
    cp.spawn = (cmd, args, opts) => {
      capturedEnv = (opts && opts.env) || {};
      const e = new (require('node:events').EventEmitter)();
      e.unref = () => {};
      e.pid = 34567;
      return e;
    };
    let out;
    try {
      out = PU.executeUpdatePlan({
        zipPath, installDir: inst, parentPid: 0, stagingDir: path.join(root, 'st'), backupDir: path.join(root, 'bk'),
        preservePaths: [], relaunch: { command: process.execPath, args: [] }, resultFile, timeoutMs: 10000,
      });
    } finally { cp.spawn = realSpawn; }
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.ok(capturedEnv, 'relaunch 必须调用 cp.spawn 并传 env');
    for (const k of Object.keys(capturedEnv)) assert.notEqual(k.toLowerCase(), 'electron_run_as_node', '拉起新应用的 env 不得含任何大小写的 ELECTRON_RUN_AS_NODE');
    assert.equal(out.relaunchPid, 34567);
  } finally {
    cp.spawn = realSpawn;
    if (prevEnv === undefined) delete process.env.ELECTRON_RUN_AS_NODE; else process.env.ELECTRON_RUN_AS_NODE = prevEnv;
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('N209-CR04 app.js 顶栏 startAll/stopAll 在 Tauri 运行时走逐服务拓扑启停不发哨兵，非 Tauri 仍走 __all_services__', async () => {
  const toasts = [], launchCalls = [], stopCalls = [];
  const state = {
    services: [
      { id: 'db', name: 'DB', dependsOn: [], commands: [{ cmd: 'run-db', enabled: true }] },
      { id: 'app', name: 'App', dependsOn: ['db'], commands: [{ cmd: 'run-app', enabled: true }] },
    ],
    running: {},
  };
  const api = {
    launchService: async (...a) => { launchCalls.push(a); return { ok: true }; },
    stopService: async id => { stopCalls.push(id); return { ok: true }; },
  };
  const toast = (...a) => toasts.push(a);
  const t = (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k);
  const topoOrderServiceIds = (all, ids) => ids;
  const { startAll, stopAll } = extractAsyncFns('src/js/app.js', ['startAll', 'stopAll'])(
    state, id => !!state.running[id], api, toast, t, topoOrderServiceIds);

  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prevWindow = globalThis.window;
  try {
    globalThis.window = { __TAURI__: { core: {} } };
    await startAll();
    assert.ok(launchCalls.length === 2 && launchCalls.every(c => c[0] !== '__all_services__'), 'Tauri startAll 不得发送 __all_services__ 哨兵：' + JSON.stringify(launchCalls.map(c => c[0])));
    assert.deepEqual(launchCalls.map(c => c[0]), ['db', 'app'], 'Tauri startAll 应按目标拓扑顺序逐个启动');
    assert.equal(launchCalls[0][3], true, 'Tauri 启动带 withDeps=true 依赖保护');

    launchCalls.length = 0;
    state.running = { db: {}, app: {} };
    await stopAll();
    assert.ok(stopCalls.length === 2 && stopCalls.every(id => id !== '__all_services__'), 'Tauri stopAll 不得发送 __all_services__ 哨兵：' + JSON.stringify(stopCalls));
    assert.ok(toasts.some(a => a[0] === 'toast.stoppedAll' && a[1] === 'ok'));

    globalThis.window = undefined;
    delete globalThis.window;
    stopCalls.length = 0;
    launchCalls.length = 0;
    state.running = { db: {} };
    await stopAll();
    assert.deepEqual(stopCalls, ['__all_services__'], 'Electron 仍走统一后端 __all_services__ 停止哨兵');
    state.running = {};
    await startAll();
    assert.equal(launchCalls[0][0], '__all_services__', 'Electron 仍走统一后端 __all_services__ 启动哨兵');
  } finally {
    if (hadWindow) globalThis.window = prevWindow; else { try { delete globalThis.window; } catch {} }
  }
});

test('N209-CR05 runtime-config 同毫秒连续隔离多个损坏 override 绝不覆盖历史 .corrupt-* 现场（冻结 Date.now 确定性碰撞）', () => {
  const { loadRuntimeConfig } = require('../../scripts/runtime-config-lib.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n209-cr05-quar-'));
  const realNow = Date.now;
  try {
    const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime-config.json'), 'utf8'));
    const cfgFile = path.join(root, 'runtime-config.json');
    const localFile = path.join(root, 'runtime-config.local.json');
    fs.writeFileSync(cfgFile, JSON.stringify(base));
    Date.now = () => 1700000000123;   // 强制所有隔离都发生在同一毫秒，跨平台确定性复现同名覆盖

    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(localFile, '{broken-cr05-' + i);
      const out = loadRuntimeConfig({ configPath: cfgFile, localOverridePath: localFile, env: {} });
      assert.deepEqual(out.endpoints, base.endpoints, `第 ${i} 次坏 override 应回退 base`);
      assert.equal(fs.existsSync(localFile), false, `第 ${i} 次坏文件应被移走`);
    }
    Date.now = realNow;

    const files = fs.readdirSync(root).filter(n => n.startsWith('runtime-config.local.json.corrupt-')).sort();
    assert.equal(files.length, 5, `同毫秒 5 次损坏隔离必须保留 5 份独立现场文件，实际只有 ${files.length} 份（同名覆盖丢失证据）`);
    const contents = files.map(f => fs.readFileSync(path.join(root, f), 'utf8')).sort();
    assert.deepEqual(contents, ['{broken-cr05-0', '{broken-cr05-1', '{broken-cr05-2', '{broken-cr05-3', '{broken-cr05-4'], '5 份现场内容必须与 5 次输入一一对应、零覆盖丢失');
  } finally {
    Date.now = realNow;
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('N209-CR06 closeElectronAppSafe 在 close() 快速完成时清理有界等待 timer（不残留 12s timer 拖慢进程退出）', async () => {
  const { closeElectronAppSafe } = require('../../scripts/e4-inapp-upgrade-lib.js');
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const liveHandles = new Set();
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const h = realSetTimeout(fn, ms, ...rest);
    if (typeof ms === 'number' && ms >= 10000) liveHandles.add(h);
    return h;
  };
  globalThis.clearTimeout = h => {
    liveHandles.delete(h);
    return realClearTimeout(h);
  };
  try {
    let closed = 0;
    const app = { process: () => ({ pid: 0, exitCode: 0 }), close: async () => { closed++; } };
    await closeElectronAppSafe(app, { timeoutMs: 12000 });
    assert.equal(closed, 1, 'app.close 应被调用');
    assert.equal(liveHandles.size, 0, `close 完成后不应残留未清理的有界超时 timer（当前残留 ${liveHandles.size} 个会拖住 Node 事件循环）`);
  } finally {
    for (const h of liveHandles) realClearTimeout(h);
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

test('N209-HUB-READY hub 后台非手动自动检查在 ready 状态不得清空已下载包/打回 available（防启动 15s 延迟检查竞态）', async () => {
  const { createUpdateHub } = require('../../scripts/update-hub-lib.js');
  let fetchCalls = 0, applyCalls = 0, lastApplyPkg = null;
  const hub = createUpdateHub({
    getCurrentVersion: () => '0.1.0',
    getMode: () => 'portable',
    getRepoUrl: () => 'r',
    fetchLatestRelease: async () => { fetchCalls++; return { tagName: 'v0.1.1', publishedAt: '2026-12-31T00:00:00Z', body: '' }; },
    downloadAsset: async () => ({ packagePath: path.join(os.tmpdir(), 'n209-hub-ready-pkg.zip'), size: 1024, sha256Verified: true }),
    applyUpdate: async ({ packagePath }) => { applyCalls++; lastApplyPkg = packagePath; return { ok: true }; },
  });

  await hub.check({ manual: true });
  const ready = await hub.startDownload();
  assert.equal(ready.state, 'ready');
  const readyPkg = ready.packagePath;
  assert.ok(readyPkg, 'ready 后必须有 packagePath');

  // 模拟 startAutoCheck 15s 延迟定时器在用户已手动下载完成之后才触发
  const bg = await hub.check({ manual: false });
  assert.equal(bg.state, 'ready', `后台非手动检查不得把 ready 打回 ${bg.state}（会冲掉已下载待安装包）`);
  assert.equal(bg.packagePath, readyPkg, '后台非手动检查不得清空已下载的 packagePath');
  assert.equal(fetchCalls, 1, 'ready 状态下的后台自动检查应直接跳过不重复请求');

  const rr = await hub.restartToUpdate();
  assert.equal(rr.ok, true, '经过后台自动检查窗口后 restartToUpdate 仍应成功：' + JSON.stringify(rr));
  assert.equal(applyCalls, 1, 'applyUpdate 适配器恰好被调用一次');
  assert.equal(lastApplyPkg, readyPkg, '传递给 applyUpdate 的仍是已校验的原 packagePath');
});

test('N209-CR02-3 applyUpdateAdapter 并发重复触发便携更新只启动一个外部 helper（幂等守卫防双 helper 交叉覆盖同一 installDir）', async () => {
  const { createUpdateService } = require('../../scripts/update-service.js');
  const { EventEmitter } = require('node:events');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n209-cr02-conc-'));
  try {
    const userData = path.join(root, 'ud'), dlDir = path.join(root, 'dl');
    fs.mkdirSync(userData, { recursive: true }); fs.mkdirSync(dlDir, { recursive: true });
    const pkgPath = path.join(root, 'package.json');
    fs.writeFileSync(pkgPath, JSON.stringify({ name: 'opsdeck', build: { win: { target: ['zip'] } } }));
    const spawnCalls = [];
    const svc = createUpdateService({
      getDb: () => ({ settings: { update: {} } }), saveDb: () => {}, send: () => {}, t: k => k,
      app: { isPackaged: false, getPath: () => userData, getVersion: () => '0.1.0', quit: () => {} },
      autoUpdater: null, auditLog: () => {}, resolveEnvValue: v => v,
      packageJsonPath: pkgPath, appDir: ROOT, downloadsDir: () => dlDir,
      updateDryRun: false, platform: 'win32', outboundOk: () => true, fetchFn: async () => { throw new Error('no net'); },
      prepareHelperRunnerFn: () => ({ command: process.execPath, cwd: root }),
      spawnFn: (...a) => { spawnCalls.push(a); const c = new EventEmitter(); c.unref = () => {}; c.pid = 11223; return c; },
      graceMs: 40,
    });
    const zipPath = path.join(root, 'pkg.zip');
    fs.writeFileSync(zipPath, 'dummy');
    const [r1, r2] = await Promise.all([
      svc.applyUpdateAdapter({ packagePath: zipPath, mode: 'portable' }),
      svc.applyUpdateAdapter({ packagePath: zipPath, mode: 'portable' }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(spawnCalls.length, 1, `并发触发便携 apply 只应 spawn 1 个外部 helper，实际 spawn ${spawnCalls.length} 次`);
    const plans = fs.readdirSync(path.join(userData, 'update-center')).filter(f => /^update-plan-.*\.json$/.test(f));
    assert.equal(plans.length, 1, '并发触发只写一份 update-plan 计划文件');
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('N209-COPY-RETRY applyStagedTree 对 EBUSY/EPERM 瞬时文件锁做有界重试，普通错误不重试', () => {
  const { applyStagedTree } = require('../../scripts/portable-update-plan-lib.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n209-copy-retry-'));
  try {
    const staged = path.join(root, 'staged'), inst = path.join(root, 'inst'), backup = path.join(root, 'backup');
    fs.mkdirSync(staged, { recursive: true }); fs.mkdirSync(inst, { recursive: true });
    fs.writeFileSync(path.join(staged, 'app.bin'), 'NEW-V2');
    fs.writeFileSync(path.join(inst, 'app.bin'), 'OLD-V1');

    let busyLeft = 2;
    const realFs = fs;
    const fsMod = Object.create(realFs, {
      copyFileSync: {
        value: (src, dst) => {
          if (path.resolve(src).startsWith(path.resolve(staged) + path.sep) && busyLeft > 0) {
            busyLeft--;
            const e = new Error('EBUSY: resource busy or locked, copyfile'); e.code = 'EBUSY'; throw e;
          }
          return realFs.copyFileSync(src, dst);
        },
      },
    });
    let sleepCalls = 0;
    const r = applyStagedTree(staged, inst, backup, {
      preservePaths: [], fsMod,
      copyRetry: { maxAttempts: 5, sleepMs: 1, sleepFn: () => { sleepCalls++; } },
    });
    assert.equal(r.ok, true, '前 2 次 EBUSY 瞬时锁经重试后第 3 次复制应成功：' + JSON.stringify(r));
    assert.equal(busyLeft, 0, '2 次 EBUSY 均已触发');
    assert.ok(sleepCalls >= 2, '重试间隔须调用 sleep（给外部句柄释放时间），实际调用 ' + sleepCalls + ' 次');
    assert.equal(fs.readFileSync(path.join(inst, 'app.bin'), 'utf8'), 'NEW-V2');

    // 非锁类错误（如磁盘满/无 code）绝不重试：只调用 1 次 copyFileSync 即进入失败回滚
    let nonBusyCalls = 0;
    const fsModDiskFull = Object.create(realFs, {
      copyFileSync: {
        value: (src, dst) => {
          if (path.resolve(src).startsWith(path.resolve(staged) + path.sep)) { nonBusyCalls++; throw new Error('DISK_FULL_NO_RETRY'); }
          return realFs.copyFileSync(src, dst);
        },
      },
    });
    const r2 = applyStagedTree(staged, inst, backup, { preservePaths: [], fsMod: fsModDiskFull, copyRetry: { maxAttempts: 5, sleepMs: 1, sleepFn: () => { throw new Error('must not sleep on non-lock error'); } } });
    assert.equal(r2.ok, false);
    assert.equal(nonBusyCalls, 1, `非 EBUSY/EPERM 错误不得重试（期望 1 次尝试，实际 ${nonBusyCalls} 次）`);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('N209-PS-B64 decodePsJsonBase64 解码 UTF-8 Base64 的 JSON（含中文路径、空数组、坏输入安全降级）', () => {
  const { decodePsJsonBase64 } = require('../../scripts/portable-update-plan-lib.js');
  const payload = [{ ProcessId: 12, ExecutablePath: 'D:\\便携 应用\\含 空格\\OpsDeck.exe' }];
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  assert.deepEqual(decodePsJsonBase64(b64 + '\n'), payload, 'Base64(UTF-8 JSON) 含中文路径须原样解码');
  assert.deepEqual(decodePsJsonBase64(Buffer.from('[]', 'utf8').toString('base64')), []);
  assert.deepEqual(decodePsJsonBase64(''), []);
  assert.deepEqual(decodePsJsonBase64('!!!not-valid-json-b64###'), []);
});

test('N209-CRASHPAD terminateRemainingAppProcesses 只清理目标 installDir 内精确匹配 exe 路径的残留进程（含中文路径），不误杀其它目录同名程序或自身', () => {
  const PU = require('../../scripts/portable-updater.js');
  const killed = [];
  let queryCalls = 0;
  const b64 = obj => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
  const fakeList = [
    { ProcessId: 111, ExecutablePath: 'D:\\便携 应用\\含 空格\\OpsDeck.exe' },
    { ProcessId: 222, ExecutablePath: 'd:/便携 应用/含 空格/opsdeck.exe' },
    { ProcessId: 333, ExecutablePath: 'D:\\OtherFolder\\OpsDeck.exe' },
    { ProcessId: 999, ExecutablePath: process.execPath },
  ];
  const r = PU.terminateRemainingAppProcesses('D:\\便携 应用\\含 空格\\OpsDeck.exe', {
    platform: 'win32',
    selfPid: 999,
    spawnSyncFn: () => { queryCalls++; return { status: 0, stdout: queryCalls === 1 ? b64(fakeList) : b64([]) }; },
    killFn: pid => { killed.push(Number(pid)); },
    sleepSyncFn: () => {},
    maxWaitMs: 100,
  });
  assert.deepEqual(killed.slice().sort((a, b) => a - b), [111, 222], '中文路径大小写/分隔符归一后精确匹配才杀；其它目录同名不杀');
  assert.deepEqual(r.killedPids.slice().sort((a, b) => a - b), [111, 222]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.remaining, []);

  const rPosix = PU.terminateRemainingAppProcesses('/opt/opsdeck/OpsDeck', {
    platform: 'linux', spawnSyncFn: () => { throw new Error('must not spawn on linux'); }, killFn: () => { throw new Error('must not kill on linux'); },
  });
  assert.equal(rPosix.ok, true);
});

test('N209-NOASAR portable-updater.js 在加载/执行 fs 前启用 process.noAsar=true 且 applyStagedTree 把 *.asar 当普通文件复制（防 Electron asar fs 虚拟目录误判 EEXIST）', () => {
  const puSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'portable-updater.js'), 'utf8');
  const idxNoAsar = puSrc.indexOf('process.noAsar = true;');
  assert.ok(idxNoAsar > 0 && idxNoAsar < puSrc.indexOf('function main('), 'portable-updater.js 必须在 main 定义前设置 process.noAsar = true');

  const PU = require('../../scripts/portable-update-plan-lib.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n209-asar-file-'));
  try {
    const st = path.join(root, 'st'), inst = path.join(root, 'inst'), bk = path.join(root, 'bk');
    fs.mkdirSync(path.join(st, 'resources'), { recursive: true });
    fs.mkdirSync(path.join(inst, 'resources'), { recursive: true });
    const bytes = Buffer.from('PK-MOCK-ASAR-ARCHIVE-BYTES');
    fs.writeFileSync(path.join(st, 'resources', 'app.asar'), bytes);
    fs.writeFileSync(path.join(inst, 'resources', 'app.asar'), 'OLD-ASAR');
    // 模拟即便 fs.statSync 受 asar 补丁影响把 .asar 报成目录时 copyEntry 也不应走 mkdir 分支
    const fakeFs = Object.create(fs, {
      statSync: {
        value: p => {
          const stReal = fs.statSync(p);
          if (/\.asar$/i.test(String(p))) return { isDirectory: () => true, isFile: () => false, size: stReal.size };
          return stReal;
        },
      },
    });
    const r = PU.applyStagedTree(st, inst, bk, { preservePaths: [], fsMod: fakeFs });
    assert.equal(r.ok, true, '即使 statSync 被 asar 补丁伪报为目录，.asar 路径仍应按文件 copyFileSync 复制：' + JSON.stringify(r));
    assert.equal(fs.statSync(path.join(inst, 'resources', 'app.asar')).isDirectory(), false, '目标 app.asar 必须保持真实文件');
    assert.deepEqual(fs.readFileSync(path.join(inst, 'resources', 'app.asar')), bytes, 'app.asar 归档字节必须原样复制一致');
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('N209-ASAR-UNCACHE readAsarPackageFresh 每次读 app.asar 前先 uncache 清路径 header 缓存再 extractFile，避免原地替换后读到旧偏移 NUL', () => {
  const { readAsarPackageFresh } = require('../../scripts/e4-inapp-upgrade-lib.js');
  const calls = [];
  const fakeAsar = {
    uncache(file) { calls.push(['uncache', file]); },
    extractFile(file, name) { calls.push(['extractFile', file, name]); return Buffer.from(JSON.stringify({ version: '0.1.1', name: 'opsdeck' })); },
  };
  const r = readAsarPackageFresh(fakeAsar, 'C:\\app\\resources\\app.asar');
  assert.equal(r.version, '0.1.1');
  assert.equal(calls.length, 2, '必须先调 uncache 再调 extractFile，各一次');
  assert.equal(calls[0][0], 'uncache');
  assert.equal(calls[1][0], 'extractFile');
  // 无 uncache 方法兜底 uncacheAll
  const calls2 = [];
  const fakeAsar2 = {
    uncacheAll() { calls2.push('uncacheAll'); },
    extractFile() { calls2.push('extractFile'); return Buffer.from('{"version":"0.1.1"}'); },
  };
  const r2 = readAsarPackageFresh(fakeAsar2, '/a/app.asar');
  assert.equal(r2.version, '0.1.1');
  assert.deepEqual(calls2, ['uncacheAll', 'extractFile']);
});
