/** N208-B4 回归测试：探活端口 1–65535、健康徽章、自愈闭环、退出树杀有界等待、
 *  运行期日志轮转、方案部分失败如实上报、顶栏拓扑启停纯函数、Docker 退出码与依赖降级标记。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const utilLib = require('../../scripts/util-lib.js');
const normLib = require('../../scripts/normalize-lib.js');
const { createHealthService } = require('../../scripts/health-service.js');
const { createProcessService } = require('../../scripts/process-service.js');
const { createLifecycleService } = require('../../scripts/lifecycle-service.js');
const { createLogService } = require('../../scripts/log-service.js');
const { createDataService } = require('../../scripts/data-service.js');

const ROOT = path.join(__dirname, '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function importWithStubs(rel, stubs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n208-fe-'));
  let src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  let idx = 0;
  for (const [spec, content] of Object.entries(stubs || {})) {
    const fileName = `stub-${idx++}.mjs`;
    src = src.split(`from '${spec}'`).join(`from './${fileName}'`);
    fs.writeFileSync(path.join(tmp, fileName), content, 'utf8');
  }
  const copyPath = path.join(tmp, path.basename(rel).replace(/\.js$/, '') + '-copy.mjs');
  fs.writeFileSync(copyPath, src, 'utf8');
  try {
    const mod = await import(pathToFileURL(copyPath).href);
    return { mod, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    throw e;
  }
}

function makeFakeTimers() {
  const active = new Set();
  const all = [];
  let seq = 1;
  return {
    setTimeoutFn: (fn, ms) => { const h = { id: seq++, fn, ms, active: true }; active.add(h); all.push(h); return h; },
    clearTimeoutFn: h => { if (h) { h.active = false; active.delete(h); } },
    active, all,
  };
}

function mkHealth(overrides = {}) {
  const logs = [], launches = [];
  const svc = createHealthService(Object.assign({
    send: () => {}, getService: () => null, getPlugins: () => [], pluginCall: async () => false,
    isRunning: () => true, isQuitting: () => false,
    t: (k, p) => k + (p ? JSON.stringify(p) : ''),
    ensureClusters: () => {}, pushLog: (id, stream, text) => logs.push({ id, stream, text }),
    notifyEvent: () => {}, evalEventAlerts: () => {}, proposeAction: async () => ({}),
    stopServiceById: () => ({}), launchServiceById: id => { launches.push(id); return { ok: true }; },
  }, overrides));
  return { svc, logs, launches };
}

function mkProc(overrides = {}) {
  const state = { nextPid: 1000, spawned: [], logs: [] };
  const db = { services: overrides.services || [], terminals: [], settings: Object.assign({ launchMode: 'embedded', stopEmbeddedOnQuit: true }, overrides.settings || {}) };
  const mkChild = pid => {
    const c = new EventEmitter();
    c.pid = pid;
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.killed = false;
    c.kill = () => { c.killed = true; };
    c.unref = () => {};
    return c;
  };
  const deps = Object.assign({
    getDb: () => db, send: () => {}, t: (k, p) => (p ? k + JSON.stringify(p) : k),
    pushLog: (id, stream, text) => state.logs.push([id, stream, text]),
    rotateIfNeeded: () => {}, sanitizeDeep: v => v, resolveEnvValue: v => String(v == null ? '' : v),
    whichSync: () => null, asQuote: s => `"${s}"`, ptyMod: null,
    vault: { key: null, data: { secrets: {} } },
    recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true,
    cancelAutoRestart: () => {}, maybeAutoRestart: () => {},
    startMetrics: () => {}, stopMetrics: () => {},
    getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    spawnFn: (cmd, args, opts) => {
      const child = mkChild(state.nextPid++);
      state.spawned.push({ cmd, args, opts, child });
      return child;
    },
    platform: 'win32', existsSync: () => false, homedir: () => os.tmpdir(), isQuitting: () => false,
  }, overrides.deps || {});
  const svc = createProcessService(deps);
  return { svc, db, state };
}

// ==================== 1. coerceProbePort / normalizeService / probeOnce ====================
test('coerceProbePort 允许 1–65535 且 coercePort 监听端口语义与引用单源不变', () => {
  assert.equal(typeof utilLib.coerceProbePort, 'function', 'util-lib 须导出 coerceProbePort');
  for (const p of [80, 443, 22, 1, 65535]) assert.equal(utilLib.coerceProbePort(p, 9927), p);
  for (const bad of [0, -1, 70000, 'abc', '', null]) assert.equal(utilLib.coerceProbePort(bad, 9927), 9927);
  assert.equal(utilLib.coercePort(80, 9927), 9927, 'coercePort 仍限定 >=1024');
  assert.equal(normLib.coercePort, utilLib.coercePort, 'normalize-lib.coercePort 引用单源不变');

  for (const port of [80, 443]) {
    const s = normLib.normalizeService({ id: 's1', health: { type: 'http', port } });
    assert.equal(s.health.port, port, `health.port=${port} 应被保留`);
  }
  assert.equal(normLib.normalizeService({ id: 's2', health: { type: 'tcp', port: 0 } }).health.port, '');
  assert.equal(normLib.normalizeService({ id: 's3', remote: { sshUser: 'u', sshHost: 'h', sshPort: 80 } }).remote.sshPort, 80);
  assert.equal(normLib.normalizeService({ id: 's4', remote: { sshPort: 'notnum' } }).remote.sshPort, 22);
});

test('probeOnce 对 port:80 发起 localhost:80 HTTP 探活而非直接 false', async () => {
  const urls = [];
  const { svc } = mkHealth({
    fetchFn: async (url) => { urls.push(url); return { ok: true }; },
  });
  const ok = await svc.probeOnce({ health: { type: 'http', port: 80, path: '/' } });
  assert.equal(ok, true);
  assert.deepEqual(urls, ['http://localhost:80/']);
});

// ==================== 2. 健康徽章 ====================
test('pillHtml：timeout 在 showMetrics=false 时也展示告警文案且非纯绿 running，probing 展示探测中', async () => {
  globalThis.__n208B4Store = {
    services: [], running: { s1: { pid: 1 } }, health: { s1: 'timeout' }, metrics: {},
    settings: { card: { showMetrics: false } }, terminals: [],
  };
  const { mod, cleanup } = await importWithStubs('src/js/views/services.js', {
    '../store.js': 'export const state = globalThis.__n208B4Store; export const isRunning = id => !!state.running[id]; export const visibleServices = () => []; export const svcUrls = () => [];',
    '../ui.js': "export const esc = s => String(s ?? ''); export const iconHtml = () => ''; export const TYPE_META = { generic: { color: '#000' } }; export const typeLabel = () => 't';",
    '../i18n.js': 'export const t = (k, p) => (p ? k + JSON.stringify(p) : k);',
  });
  try {
    assert.equal(typeof mod.pillHtml, 'function', 'services.js 应导出 pillHtml 供纯渲染验证');
    const s = { id: 's1' };
    const timeoutHtml = mod.pillHtml(s, true);
    assert.ok(timeoutHtml.includes('hs.timeout'), `timeout 徽章须含 hs.timeout 文案: ${timeoutHtml}`);
    assert.ok(!timeoutHtml.includes('common.running'), `timeout 徽章不得只显示 common.running: ${timeoutHtml}`);
    assert.ok(!timeoutHtml.includes('status-pill on'), `timeout 徽章不得使用纯绿 status-pill on: ${timeoutHtml}`);

    globalThis.__n208B4Store.health.s1 = 'probing';
    const probingHtml = mod.pillHtml(s, true);
    assert.ok(probingHtml.includes('hs.probing') && !probingHtml.includes('common.running'), `probing 徽章须含探测中: ${probingHtml}`);

    globalThis.__n208B4Store.health.s1 = 'ready';
    assert.ok(mod.pillHtml(s, true).includes('hs.ready') && mod.pillHtml(s, true).includes('status-pill on'));
    assert.ok(mod.pillHtml(s, false).includes('common.stopped'));
  } finally { cleanup(); delete globalThis.__n208B4Store; }
});

// ==================== 3. 自愈状态机闭环 ====================
test('自愈：有 HTTP 探针服务进程活着但 healthState 非 ready 时 60s 不清零 retries，最终按 maxRetries 耗尽', () => {
  const ft = makeFakeTimers();
  const svcDef = { id: 's1', name: 'S1', health: { type: 'http', port: 80, timeout: 1 }, autoRestart: { enabled: true, maxRetries: 3, backoffSec: 1 } };
  const { svc, logs, launches } = mkHealth({
    getService: id => (id === 's1' ? svcDef : null), isRunning: () => true,
    setTimeoutFn: ft.setTimeoutFn, clearTimeoutFn: ft.clearTimeoutFn,
  });
  svc.healthState.set('s1', 'timeout');
  const st = () => svc.autoRestart.get('s1');
  for (let round = 1; round <= 3; round++) {
    svc.maybeAutoRestart('s1', 'hs.timeout');
    assert.equal(st().retries, round, `第 ${round} 轮排程后 retries=${round}`);
    const retryTimer = st().timer;
    assert.ok(retryTimer && retryTimer.active);
    retryTimer.fn(); // 触发重启（fake child launch ok）
    assert.equal(launches.length, round);
    const stabTimer = st().stabilityTimer;
    assert.ok(stabTimer && stabTimer.active, '拉起成功须 arm 60s 稳定计时');
    // 推进 60s 稳定计时：进程活着但健康仍 timeout，不得清零 retries
    stabTimer.fn();
    assert.equal(st().retries, round, `健康未 ready 时 60s 后 retries 不得清零（round ${round}）`);
  }
  // 第 4 次超时：已达 maxRetries=3，耗尽且不再排新重启 timer
  svc.maybeAutoRestart('s1', 'hs.timeout');
  assert.ok(logs.some(l => l.text.startsWith('log.arExhausted')), '应输出 log.arExhausted');
  assert.ok(!st() || !st().timer || !st().timer.active, '耗尽后不得再挂活动重启 timer');
  assert.equal(launches.length, 3);

  // 对照：转为 ready 且运行满 60s 后才清零
  st().retries = 0;
  svc.maybeAutoRestart('s1', 'rearm');
  st().timer.fn();
  svc.healthState.set('s1', 'ready');
  st().stabilityTimer.fn();
  assert.equal(st().retries, 0, '健康转 ready 且运行满 60s 后应清零 retries');
});

test('自愈：拉起返回 ok:false 不放弃而是继续指数退避重试，达 maxRetries 后停止', () => {
  const ft = makeFakeTimers();
  const svcDef = { id: 's1', name: 'S1', health: { type: 'http', port: 8080 }, autoRestart: { enabled: true, maxRetries: 2, backoffSec: 1 } };
  let calls = 0;
  const { svc, logs } = mkHealth({
    getService: id => (id === 's1' ? svcDef : null), isRunning: () => false,
    launchServiceById: () => { calls++; return { ok: false, error: 'locked' }; },
    setTimeoutFn: ft.setTimeoutFn, clearTimeoutFn: ft.clearTimeoutFn,
  });
  svc.maybeAutoRestart('s1', 'exit 1');
  const h1 = svc.autoRestart.get('s1').timer;
  h1.fn(); // 第 1 次拉起失败
  assert.equal(svc.autoRestart.has('s1'), true, '拉起失败不得 delete 放弃剩余重试');
  assert.equal(calls, 1);
  const h2 = svc.autoRestart.get('s1').timer;
  assert.ok(h2 && h2 !== h1 && h2.active, '拉起失败须排下一次退避 timer');
  assert.equal(svc.autoRestart.get('s1').retries, 2);
  assert.equal(h2.ms, 2000, '第二次退避应为 2s');

  h2.fn(); // 第 2 次拉起失败
  assert.equal(calls, 2);
  assert.ok(logs.some(l => l.text.startsWith('log.arExhausted')), '第 2 次失败后达 maxRetries=2 应耗尽');
  assert.ok(!svc.autoRestart.get('s1').timer || !svc.autoRestart.get('s1').timer.active, '耗尽后无活动 timer');
});

test('自愈：重入替换旧 timer 且 cancelAutoRestart 后手动触发全部捕获回调也零拉起', () => {
  const ft = makeFakeTimers();
  const svcDef = { id: 's1', name: 'S1', health: { type: 'none' }, autoRestart: { enabled: true, maxRetries: 5, backoffSec: 1 } };
  const { svc, launches } = mkHealth({
    getService: id => (id === 's1' ? svcDef : null),
    setTimeoutFn: ft.setTimeoutFn, clearTimeoutFn: ft.clearTimeoutFn,
  });
  svc.maybeAutoRestart('s1', 'first');
  const h1 = svc.autoRestart.get('s1').timer;
  svc.maybeAutoRestart('s1', 'second');
  const h2 = svc.autoRestart.get('s1').timer;
  assert.notEqual(h1, h2, '重入必须生成新 timer 句柄');
  assert.equal(h1.active, false, '重入必须 clear 旧挂起 timer');
  svc.cancelAutoRestart('s1');
  assert.equal(svc.autoRestart.has('s1'), false);
  // 模拟极端调度竞争：即使已 clear 的旧/新回调仍被触发，代次/句柄/Map 守卫也必须拦截
  for (const h of ft.all) { try { h.fn(); } catch {} }
  assert.equal(launches.length, 0, '取消后任何捕获 timer 回调都不得拉起服务');
});

test('自愈：无探针（health.type=none）服务进程活着满 60s 仍清零 retries（原语义兼容）', () => {
  const ft = makeFakeTimers();
  const svcDef = { id: 's1', name: 'S1', health: { type: 'none' }, autoRestart: { enabled: true, maxRetries: 5, backoffSec: 1 } };
  const { svc, logs } = mkHealth({
    getService: id => (id === 's1' ? svcDef : null), isRunning: () => true,
    setTimeoutFn: ft.setTimeoutFn, clearTimeoutFn: ft.clearTimeoutFn,
  });
  svc.maybeAutoRestart('s1', 'exit 1');
  const st = svc.autoRestart.get('s1');
  st.timer.fn();
  assert.ok(st.stabilityTimer);
  st.stabilityTimer.fn();
  assert.equal(st.retries, 0, '无探针服务进程活着 60s 应清零 retries');
  assert.ok(logs.some(l => l.text.startsWith('log.arReset')));
});

// ==================== 4. 运行期日志轮转 ====================
test('运行期 2MB（注入小阈值）日志轮转自动截断保留最新行，外部清空后计数重同步', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n208-log-'));
  const logsDir = path.join(tmp, 'logs'), anDir = path.join(tmp, 'an');
  fs.mkdirSync(logsDir, { recursive: true }); fs.mkdirSync(anDir, { recursive: true });
  const id = 'abcdef12';
  const svc = createLogService({
    getDb: () => ({ services: [] }), send: () => {}, logsDir: () => logsDir, analysisDir: () => anDir,
    isValidServiceId: sid => /^[a-f0-9]{8}$/.test(String(sid)), sanitizeDeep: v => v, t: k => k,
    proposeAction: async () => ({}), onOtlp: () => {}, isQuitting: () => true,
    maxLogBytes: 400, fileBatchMs: 10,
  });
  try {
    for (let i = 0; i < 40; i++) svc.pushLog(id, 'stdout', `line-${String(i).padStart(3, '0')}-` + 'x'.repeat(40));
    const expectedTotal = [...Array(40).keys()].reduce((acc, i) => acc + JSON.stringify({ ts: 0, stream: 'stdout', text: `line-${String(i).padStart(3, '0')}-` + 'x'.repeat(40) }).length + 1, 0);
    svc.logBatcher.flush();
    await svc.flushAllLogWrites();
    const file = path.join(logsDir, id + '.log');
    const size = fs.statSync(file).size;
    assert.ok(size > 0 && size < expectedTotal && size <= 600, `运行中日志应已自动轮转截断（实际 ${size}，原始累计约 ${expectedTotal}）`);
    const parsed = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).text);
    assert.equal(parsed.at(-1), 'line-039-' + 'x'.repeat(40), '轮转后最新一行必须保留');

    // 外部经 writeLogFileSerial 清空文件后再写少量日志：不得因缓存字节数未同步而误触发轮转丢行
    await svc.writeLogFileSerial(id, () => fs.promises.writeFile(file, '', 'utf8'));
    svc.pushLog(id, 'stdout', 'after-clear-1');
    svc.pushLog(id, 'stdout', 'after-clear-2');
    svc.logBatcher.flush();
    await svc.flushAllLogWrites();
    const after = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).text);
    assert.deepEqual(after, ['after-clear-1', 'after-clear-2'], '清空后小量追加须完整保留不丢行');
  } finally {
    svc.logBatcher.flush();
    await svc.flushAllLogWrites();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ==================== 5. 退出树杀有界等待与 lifecycle 兼容 ====================
test('stopAllEmbeddedAsync 等待嵌入式子进程退出后才 resolve 并清理 running 与 SIGKILL 兜底 timer', async () => {
  const fakeProc = new EventEmitter();
  fakeProc.pid = 555;
  fakeProc.kill = () => {};
  let alive = true;
  const h = mkProc({
    settings: { stopEmbeddedOnQuit: true },
    deps: { isPidAliveFn: () => alive },
  });
  h.svc.running.set('e1', { mode: 'embedded', pid: 555, procs: [fakeProc], token: 1 });
  h.svc.running.set('ext1', { mode: 'external', pid: 777, procs: [], token: 2 });
  assert.equal(typeof h.svc.stopAllEmbeddedAsync, 'function', 'process-service 须导出 stopAllEmbeddedAsync');

  let resolved = false;
  const t0 = Date.now();
  const p = h.svc.stopAllEmbeddedAsync().then(() => { resolved = true; });
  assert.equal(h.svc.running.has('e1'), false, '嵌入式记录立即从 running 移除');
  assert.equal(h.svc.running.has('ext1'), true, 'external 记录不被退出清理误删');
  await sleep(120);
  assert.equal(resolved, false, '子进程尚未退出（isPidAliveFn=true）时不得提前 resolve');
  alive = false;
  await p;
  assert.ok(Date.now() - t0 < 800, '确认退出后应及时返回而非等满超时');
  assert.equal(h.svc._killTimersSize(), 0, '完成后 SIGKILL 兜底 timer 已清理');

  // 开关关闭时直接返回
  h.db.settings.stopEmbeddedOnQuit = false;
  h.svc.running.set('e2', { mode: 'embedded', pid: 556, procs: [fakeProc], token: 3 });
  await h.svc.stopAllEmbeddedAsync({ timeoutMs: 100 });
  assert.equal(h.svc.running.has('e2'), true, 'stopEmbeddedOnQuit=false 时保持原开关语义不停止');
});

test('lifecycle 注入 stopAllEmbeddedAsync 时 app.quit 必须等待树杀完成；未注入走原路径', async () => {
  const order = [];
  const app = new EventEmitter();
  app.quit = () => { order.push('quit'); };
  app.whenReady = () => new Promise(() => {}); // 挂起 whenReady 只注册 before-quit，不触发启动引导链
  app.requestSingleInstanceLock = () => true;
  let quitting = true; // 直接触发第二阶段
  const mkLc = extra => ({ app, svc: createLifecycleService(Object.assign({
    app, E2E: false, SMOKE: false, BENCH: false, appDir: ROOT,
    windows: new Set(), globalShortcut: { unregisterAll: () => {} },
    getQuitting: () => quitting, setQuitting: v => { quitting = v; },
    sleep: () => Promise.resolve(), writeCrash: () => {},
    persistClusters: () => Promise.resolve(), getDb: () => ({ lastRunning: [] }),
    saveDb: () => Promise.resolve(), running: new Map(),
    stopAllEmbedded: () => order.push('syncStop'),
    setIntervalFn: () => ({ unref() {} }), setTimeoutFn: (fn) => setTimeout(fn, 0),
  }, extra)) });

  const injected = mkLc({
    stopAllEmbeddedAsync: () => new Promise(r => setTimeout(() => { order.push('asyncStopDone'); r(); }, 80)),
  });
  injected.svc.main();
  injected.app.emit('before-quit', { preventDefault() {} });
  await sleep(30);
  assert.deepEqual(order, [], '异步树杀未完成前不得调用 app.quit');
  await sleep(120);
  assert.deepEqual(order, ['asyncStopDone', 'quit'], 'app.quit 必须在 stopAllEmbeddedAsync 完成之后调用');

  order.length = 0;
  quitting = true;
  const legacyApp = new EventEmitter();
  legacyApp.whenReady = () => new Promise(() => {});
  const legacyEvents = [];
  legacyApp.quit = () => legacyEvents.push('quit');
  legacyApp.on('before-quit', () => {});
  const legacy = createLifecycleService({
    app: legacyApp, E2E: false, SMOKE: false, BENCH: false, appDir: ROOT,
    windows: new Set(), globalShortcut: { unregisterAll: () => {} },
    getQuitting: () => true, setQuitting: () => {},
    sleep: () => Promise.resolve(), writeCrash: () => {},
    persistClusters: () => Promise.resolve(), getDb: () => ({}), saveDb: () => Promise.resolve(), running: new Map(),
    stopAllEmbedded: () => legacyEvents.push('syncStop'),
  });
  legacy.main();
  legacyApp.emit('before-quit', { preventDefault() {} });
  await sleep(30);
  assert.deepEqual(legacyEvents, ['syncStop', 'quit'], '未注入 stopAllEmbeddedAsync 时保持原 stopAllEmbedded→quit 路径');
});

// ==================== 6. applyProfileById 如实报告失败 ====================
function mkData(launchImpl, stopImpl) {
  const running = new Map();
  const db = {
    services: [{ id: 's-a', name: 'SvcA', dependsOn: [] }, { id: 's-b', name: 'SvcB', dependsOn: ['s-a'] }],
    profiles: [{ id: 'pf1', name: 'PF1', serviceIds: ['s-a', 's-b'] }],
    workspaces: [], terminals: [], settings: {},
  };
  const maps = {};
  for (const k of ['logBuf', 'logWriteQ', 'logWriteDepth', 'errClusters', 'clusterDirty', 'llmSessions',
    'healthState', 'healthTimers', 'healthTimeouts', 'healthGen', 'healthHistory', 'alertState', 'urlState',
    'urlTail', 'lastMetrics', 'metricsHistory', 'exiting', 'metricsPrev']) maps[k] = new Map();
  const svc = createDataService(Object.assign({
    getDb: () => db, saveDb: () => {}, hasCycle: () => false, t: (k, p) => (p ? k + JSON.stringify(p) : k),
    auditLog: () => {}, app: { getPath: () => os.tmpdir(), getVersion: () => '1' }, getPlugins: () => [],
    BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '', fts: { ready: false }, vault: {},
    running, urlState: maps.urlState, ptyMod: null, logBatcher: { discard() {} },
    stopServiceById: id => { running.delete(id); if (stopImpl) stopImpl(id); return { ok: true }; },
    launchServiceById: launchImpl,
    killTree: () => {}, broadcastStatus: () => {}, whichSync: () => null,
    analysisDir: () => os.tmpdir(), logsDir: () => os.tmpdir(), isValidServiceId: () => true,
  }, maps));
  return { svc, db, running };
}

test('applyProfileById：全部成功返回精确原三字段；部分启动失败返回 ok:false/partial/failed 明细', () => {
  const okH = mkData(id => { okH.running.set(id, { pid: 1 }); return { ok: true, pid: 1 }; });
  const rOk = okH.svc.applyProfileById('pf1', true);
  assert.deepEqual(rOk, { ok: true, started: ['s-a', 's-b'], stopped: [] }, 'happy path 返回形状必须零新增键');

  const failH = mkData(id => {
    if (id === 's-b') return { ok: false, error: 'locked' };
    failH.running.set(id, { pid: 2 });
    return { ok: true, pid: 2 };
  });
  failH.running.set('out', { pid: 9 });
  const rFail = failH.svc.applyProfileById('pf1', true);
  assert.equal(rFail.ok, false, '有服务启动失败时不得再恒报 ok:true');
  assert.equal(rFail.partial, true);
  assert.deepEqual(rFail.started, ['s-a']);
  assert.deepEqual(rFail.stopped, ['out']);
  assert.ok(Array.isArray(rFail.failed) && rFail.failed.length === 1);
  assert.equal(rFail.failed[0].id, 's-b');
  assert.ok(String(rFail.failed[0].error).includes('locked'));
  assert.ok(String(rFail.error).length > 0);
});

// ==================== 7. topoOrderServiceIds / dockerAction / launchWithDeps ====================
test('topoOrderServiceIds：依赖在前、只排目标集合、环安全且不修改入参', async () => {
  const { mod, cleanup } = await importWithStubs('src/js/app-lib.js', {});
  try {
    assert.equal(typeof mod.topoOrderServiceIds, 'function', 'app-lib.js 须导出 topoOrderServiceIds');
    const services = [
      { id: 'app', dependsOn: ['db', 'cache'] },
      { id: 'cache', dependsOn: ['db'] },
      { id: 'db', dependsOn: [] },
      { id: 'other', dependsOn: ['app'] },
      { id: 'x', dependsOn: ['y'] },
      { id: 'y', dependsOn: ['x'] },
    ];
    const snapshot = JSON.stringify(services);
    const order = mod.topoOrderServiceIds(services, ['app', 'cache', 'db']);
    assert.deepEqual(order, ['db', 'cache', 'app']);
    assert.ok(order.indexOf('db') < order.indexOf('cache') && order.indexOf('cache') < order.indexOf('app'));
    assert.ok(!order.includes('other'), '非目标依赖外节点不混入结果');
    const cyc = mod.topoOrderServiceIds(services, ['x', 'y']);
    assert.equal(cyc.length, 2);
    assert.equal(JSON.stringify(services), snapshot, '不得修改入参');
  } finally { cleanup(); }
});

test('dockerAction：up/down 注入 svc.env 并等待退出码（0→ok:true，非 0/error→ok:false），logs 立即返回 ok:true', async () => {
  const svcRow = { id: 's1', name: 'D', path: '/tmp', env: [{ key: 'MY_DOCKER_VAR', value: 'from-svc-env' }] };
  const h = mkProc({ services: [svcRow] });
  assert.deepEqual(await h.svc.dockerAction({ serviceId: 'nope', action: 'up' }), { ok: false, error: 'err.svcNotFound' });
  assert.deepEqual(await h.svc.dockerAction({ serviceId: 's1', action: 'bad' }), { ok: false, error: 'unknown action' });

  const pUpOk = h.svc.dockerAction({ serviceId: 's1', action: 'up' });
  const sp1 = h.state.spawned.at(-1);
  assert.equal(sp1.opts.env.MY_DOCKER_VAR, 'from-svc-env', 'dockerAction 必须把 svc.env 传入 childEnv(svc)');
  sp1.child.emit('close', 0);
  assert.deepEqual(await pUpOk, { ok: true });

  const pUpFail = h.svc.dockerAction({ serviceId: 's1', action: 'up' });
  const sp2 = h.state.spawned.at(-1);
  sp2.child.stderr.emit('data', Buffer.from('compose pull denied'));
  sp2.child.emit('exit', 1);
  const rFail = await pUpFail;
  assert.equal(rFail.ok, false, `docker up 非零退出码须返回 ok:false: ${JSON.stringify(rFail)}`);
  assert.ok(String(rFail.error).length > 0);

  const pErr = h.svc.dockerAction({ serviceId: 's1', action: 'down' });
  const sp3 = h.state.spawned.at(-1);
  sp3.child.emit('error', new Error('docker missing'));
  assert.equal((await pErr).ok, false, 'spawn error 须返回 ok:false');

  const rLogs = await h.svc.dockerAction({ serviceId: 's1', action: 'logs' });
  assert.deepEqual(rLogs, { ok: true }, 'logs 跟随流应立即返回 ok:true');
  assert.equal(h.svc._dockerFollowersSize(), 1);
  h.svc.stopAllEmbedded();
});

test('launchWithDeps：健康等待超时记 degradedDependencies 且目标仍拉起；硬依赖启动失败仍 ok:false', async () => {
  const dep = { id: 'd1', name: 'SlowDep', path: '/tmp', host: 'local', type: 'generic', env: [], dependsOn: [], health: { type: 'http', port: 8080, timeout: 5 }, commands: [{ cmd: 'echo d', enabled: true }] };
  const target = { id: 't1', name: 'Target', path: '/tmp', host: 'local', type: 'generic', env: [], dependsOn: ['d1'], commands: [{ cmd: 'echo t', enabled: true }] };
  const h = mkProc({ services: [dep, target], deps: { waitReady: async () => false } });
  const r = await h.svc.launchWithDeps('t1');
  assert.equal(r.ok, true, '仅健康超时仍允许拉起目标');
  assert.ok(Array.isArray(r.degradedDependencies) && r.degradedDependencies.includes('SlowDep'), `须带 degradedDependencies 标记: ${JSON.stringify(r)}`);

  // 全成功（无探针或 ready）不带额外键
  const hOk = mkProc({ services: [dep, target], deps: { waitReady: async () => true } });
  const rOk = await hOk.svc.launchWithDeps('t1');
  assert.equal(rOk.ok, true);
  assert.ok(!('degradedDependencies' in rOk), '无降级时返回对象形状保持原样');

  // 硬依赖启动失败仍返回 ok:false（N202-C4 不回归）
  const badDep = Object.assign({}, dep, { commands: [] });
  const hHard = mkProc({ services: [badDep, target] });
  const rHard = await hHard.svc.launchWithDeps('t1');
  assert.equal(rHard.ok, false);
  assert.deepEqual(rHard.failedDeps, ['SlowDep']);
});
