/** [N210-B / M-P1-04] 单服务有界异步停止契约与防重启端口竞态：真实子进程、超时诚实回报、IPC、方案切换、告警重启 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const { createProcessService } = require('../../scripts/process-service.js');
const { createDataService } = require('../../scripts/data-service.js');
const { createAlertService } = require('../../scripts/alert-service.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function makeProcSvc(extraDeps = {}) {
  const db = { services: [], terminals: [], settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true } };
  const cancels = [], agentCancels = [], logs = [];
  const taskkills = [];
  const spawnFn = extraDeps.spawnFn || ((cmd, args) => {
    if (cmd === 'taskkill') {
      taskkills.push(args);
      const e = new EventEmitter();
      e.unref = () => {};
      return e;
    }
    const c = new EventEmitter();
    c.pid = 10000 + taskkills.length + 1; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.kill = () => {}; c.unref = () => {};
    return c;
  });
  const svc = createProcessService({
    getDb: () => db, send: () => {}, t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    sanitizeDeep: v => v, pushLog: (id, st, txt) => logs.push({ id, st, txt }), rotateIfNeeded: () => {},
    resolveEnvValue: v => String(v == null ? '' : v), whichSync: () => null, asQuote: s => `"${s}"`, ptyMod: null,
    vault: { key: null, blob: null, data: { secrets: {} } },
    recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true,
    cancelAutoRestart: id => cancels.push(id), cancelAgentRestart: id => agentCancels.push(id),
    maybeAutoRestart: () => {}, startMetrics: () => {}, stopMetrics: () => {},
    getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    spawnFn, platform: 'win32', existsSync: () => false, homedir: () => os.tmpdir(),   /* 假 PID 走 mock taskkill 分支，防 Linux CI 真发 kill(-pid) 误伤真实进程 */
    isQuitting: () => false, ...extraDeps,
  });
  return { svc, db, cancels, agentCancels, logs, taskkills };
}

test('N210-B01 stopServiceByIdAsync 导出存在；同步 stopServiceById 原契约不变；未运行返回 ok:false 且取消重启', async () => {
  const h = makeProcSvc();
  assert.equal(typeof h.svc.stopServiceByIdAsync, 'function', 'process-service 须导出 stopServiceByIdAsync');
  // 同步原函数保持同步返回非 Promise 且形状不变（兼容内部同步调用方与既有测试）
  h.svc.running.set('s1', { mode: 'embedded', pid: 4242, procs: [], startedAt: 1, token: 1, manual: false });
  const syncR = h.svc.stopServiceById('s1');
  assert.equal(typeof syncR.then, 'undefined', '原 stopServiceById 仍同步返回非 Promise');
  assert.deepEqual(syncR, { ok: true });

  const r = await h.svc.stopServiceByIdAsync('never-running', { timeoutMs: 100 });
  assert.equal(r.ok, false);
  assert.ok(r.error, '未运行须带原 err.notRunning 错误文本');
  assert.ok(h.cancels.includes('never-running') && h.agentCancels.includes('never-running'), '未运行手动停止同样取消自愈/Agent 延迟重启');
});

test('N210-B02 真实子进程：stopServiceByIdAsync 在子进程真实发出 exit 后才 resolve（exited:true）', { timeout: 20000 }, async () => {
  const h = makeProcSvc({ platform: process.platform });   /* 真实子进程 PID 才使用真实平台信号/taskkill */
  assert.equal(typeof h.svc.stopServiceByIdAsync, 'function', 'process-service 须导出 stopServiceByIdAsync');
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000);'], { stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true });
  let exitFired = false;
  child.on('exit', () => { exitFired = true; });
  try {
    // 等子进程 spawn 成功可发信号
    await new Promise((res, rej) => { child.once('spawn', res); child.once('error', rej); });
    h.svc.running.set('real-proc', { mode: 'embedded', pid: child.pid, procs: [child], startedAt: Date.now(), token: 777, manual: false });

    const t0 = Date.now();
    const r = await h.svc.stopServiceByIdAsync('real-proc', { timeoutMs: 8000, pollMs: 25 });
    const dt = Date.now() - t0;
    assert.equal(r.ok, true);
    assert.equal(r.exited, true, '返回 exited:true 必须确实已确认进程退出');
    assert.equal(r.timedOut, false);
    assert.equal(typeof r.waitedMs, 'number');
    assert.ok(dt < 7500, `有界返回应在超时内完成（实际 ${dt}ms）`);
    assert.equal(exitFired, true, 'stopServiceByIdAsync resolve 时真实子进程 exit 事件必须已经发生（旧实现此处 exit 尚未触发）');
    assert.equal(h.svc.running.has('real-proc'), false);
  } finally {
    if (!exitFired) { try { process.kill(child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } }
  }
});

test('N210-B03 超时诚实回报：进程迟迟未退时不谎报 exited:true，按时限返回 exited:false/timedOut:true 且 timer 清理', async () => {
  const h = makeProcSvc();
  h.svc.running.set('stubborn', { mode: 'embedded', pid: 987654, procs: [{ pid: 987654, kill() {} }], startedAt: 1, token: 88, manual: false });
  assert.equal(typeof h.svc.stopServiceByIdAsync, 'function', 'stopServiceByIdAsync 须存在');

  const t0 = Date.now();
  const r = await h.svc.stopServiceByIdAsync('stubborn', { timeoutMs: 160, pollMs: 20, isPidAliveFn: () => true });
  const dt = Date.now() - t0;
  assert.ok(dt < 1200, `超时分支须在硬上界附近返回（实际 ${dt}ms）`);
  assert.equal(r.ok, true, '停止已受理且 running 已清理时 ok 保持 true 兼容前端');
  assert.equal(r.exited, false, '进程未确认退出不得谎报 exited:true');
  assert.equal(r.timedOut, true, '超时须显式 timedOut:true');
  assert.equal(h.svc.running.has('stubborn'), false);
});

test('N210-B07 后代采集挂死时受预算有界中断并 fail-closed（不永久悬挂、不谎报 exited:true）', async () => {
  const h = makeProcSvc();
  h.svc.running.set('hang-collect', { mode: 'embedded', pid: 987655, procs: [{ pid: 987655, kill() {} }], startedAt: 1, token: 89, manual: false });
  const t0 = Date.now();
  let guardTo = null;
  let r;
  try {
    r = await Promise.race([
      h.svc.stopServiceByIdAsync('hang-collect', { timeoutMs: 400, pollMs: 20, collectTreePidsFn: () => new Promise(() => {}), isPidAliveFn: () => false }),
      new Promise(res => { guardTo = setTimeout(() => res('HUNG'), 2000); }),
    ]);
  } finally { if (guardTo) clearTimeout(guardTo); }
  const dt = Date.now() - t0;
  assert.notEqual(r, 'HUNG', '后代采集永不返回时 stopServiceByIdAsync 不得无限挂死');
  assert.ok(dt < 1500, `须在 timeoutMs=400 硬上界附近返回（实际 ${dt}ms）`);
  assert.equal(r.exited, false, '采集超时失败时须 fail-closed exited:false');
  assert.equal(r.timedOut, true, '采集超时失败时须 timedOut:true');
});

test('N210-B04 IPC service:stop：普通单服务返回有界异步结果（await 后 exited:true），__all_services__ 保持同步契约', async () => {
  const h = makeProcSvc({ isPidAliveFn: () => false });
  const handlers = {};
  h.svc.registerIpc((ch, fn) => { handlers[ch] = fn; });

  // __all_services__ 保持原同步返回形状（n209 A2 契约锁）
  h.db.services.push({ id: 'b' });
  h.svc.running.set('b', { mode: 'embedded', pid: 21, procs: [], startedAt: 1, token: 1, manual: false });
  const allR = handlers['service:stop'](null, '__all_services__');
  assert.deepEqual(allR, { ok: true, stopped: ['b'] }, '__all_services__ 分支仍同步返回 {ok:true, stopped}');

  h.svc.running.set('one-svc', { mode: 'embedded', pid: 22, procs: [], startedAt: 1, token: 2, manual: false });
  const pr = handlers['service:stop'](null, 'one-svc');
  assert.ok(pr && typeof pr.then === 'function', '普通单服务 service:stop 须返回 Promise 供 ipcMain.handle await 有界等待');
  const r = await pr;
  assert.equal(r.ok, true);
  assert.equal(r.exited, true, 'isPidAliveFn=false 下确认退出后 exited:true');
  assert.equal(r.timedOut, false);
});

function mkDataSvcHarness(extraDeps = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n210-pf-'));
  const running = new Map();
  running.set('outside-svc', { pid: 901 });
  const maps = { running, urlState: new Map(), logBuf: new Map(), logWriteQ: new Map(), logWriteDepth: new Map(), errClusters: new Map(), clusterDirty: new Set(), llmSessions: new Map(), healthState: new Map(), healthTimers: new Map(), healthTimeouts: new Map(), healthGen: new Map(), healthHistory: new Map(), alertState: new Map(), urlTail: new Map(), lastMetrics: new Map(), metricsHistory: new Map(), metricsPrev: new Map(), exiting: new Map() };
  const db = {
    services: [{ id: 'base-svc' }, { id: 'app-svc', dependsOn: ['base-svc'] }, { id: 'outside-svc' }],
    profiles: [
      { id: 'pf1', name: 'Prod', serviceIds: ['app-svc', 'base-svc'] },
      { id: 'cyc', name: 'Cyc', serviceIds: ['cyc-a', 'cyc-b'] },
    ],
    workspaces: [], terminals: [], lastRunning: [], templates: [], settings: { lan: {} },
  };
  db.services.push({ id: 'cyc-a', dependsOn: ['cyc-b'] }, { id: 'cyc-b', dependsOn: ['cyc-a'] });
  const deps = {
    getDb: () => db, saveDb: () => {}, hasCycle: (list) => (list || []).some(s => s && (s.dependsOn || []).length > 1) || undefined,
    t: k => k, auditLog: () => {}, app: { getPath: () => tmp, getVersion: () => '1' }, getPlugins: () => [], BUILTIN_TEMPLATES: [],
    lanHttpsFingerprint: () => '', healthState: maps.healthState, fts: { ready: true, fatal: false },
    vault: { key: null, data: { secrets: {} } }, running, urlState: maps.urlState, ptyMod: null,
    logBuf: maps.logBuf, logWriteQ: maps.logWriteQ, logWriteDepth: maps.logWriteDepth, logBatcher: { discard() {} },
    errClusters: maps.errClusters, clusterDirty: maps.clusterDirty, llmSessions: maps.llmSessions, healthTimers: maps.healthTimers,
    healthTimeouts: maps.healthTimeouts, healthGen: maps.healthGen, healthHistory: maps.healthHistory, cancelAutoRestart: () => {},
    alertState: maps.alertState, urlTail: maps.urlTail, lastMetrics: maps.lastMetrics, metricsHistory: maps.metricsHistory,
    metrics: { prev: maps.metricsPrev }, exiting: maps.exiting, killTree: () => {}, broadcastStatus: () => {},
    whichSync: () => null, analysisDir: () => tmp, logsDir: () => tmp, fetchFn: async () => ({ ok: true }),
    platform: 'win32', arch: 'x64', ...extraDeps,
  };
  return { tmp, running, db, deps };
}

test('N210-B05 profile:apply 异步先确认停止方案外服务再按拓扑启动，返回键与同步版一致；同步版与检环保护不变', async () => {
  const events = [];
  const h = mkDataSvcHarness({
    stopServiceById: id => { events.push('syncStop:' + id); h.running.delete(id); },
    launchServiceById: id => { events.push('launch:' + id); h.running.set(id, { pid: 902 }); return { ok: true }; },
    stopServiceAsync: async id => { events.push('stopStart:' + id); await sleep(50); h.running.delete(id); events.push('stopDone:' + id); return { ok: true, exited: true }; },
  });
  // hasCycle 用 dep-lib 拓扑判环（内部 applyProfile 已用 topoSortServices 检环，不依赖 hasCycle）
  h.deps.hasCycle = () => false;
  try {
    const svc = createDataService(h.deps);
    assert.equal(typeof svc.applyProfileByIdAsync, 'function', 'data-service 须导出 applyProfileByIdAsync');
    const handlers = {};
    svc.registerIpc((ch, fn) => { handlers[ch] = fn; });

    const p = handlers['profile:apply'](null, { id: 'pf1', stopOthers: true });
    assert.ok(p && typeof p.then === 'function', 'IPC profile:apply 须返回 Promise 供调用方 await 完整停启');
    const r = await p;
    assert.deepEqual(r, { ok: true, started: ['base-svc', 'app-svc'], stopped: ['outside-svc'] }, '返回字段形状与原 applyProfileById 完全一致; events=' + JSON.stringify(events));
    assert.ok(!events.some(e => e.startsWith('syncStop:')), '异步方案切换须用有界 stopServiceAsync 而非同步即发即忘 stopServiceById');
    const doneIdx = events.indexOf('stopDone:outside-svc');
    const baseLaunchIdx = events.indexOf('launch:base-svc');
    const appLaunchIdx = events.indexOf('launch:app-svc');
    assert.ok(doneIdx >= 0 && baseLaunchIdx > doneIdx, `必须在旧服务确认退出(stopDone)后才启动新服务，events=${JSON.stringify(events)}`);
    assert.ok(appLaunchIdx > baseLaunchIdx, '拓扑序 base 在 app 之前启动');

    // 同步版契约保持原样（SOL-129 锁）；先清空上一轮已启动服务避免幂等跳过干扰
    h.running.clear();
    h.running.set('outside-svc', { pid: 903 });
    events.length = 0;
    const syncR = svc.applyProfileById('pf1', true);
    assert.deepEqual(syncR, { ok: true, started: ['base-svc', 'app-svc'], stopped: ['outside-svc'] });
    assert.ok(events.includes('syncStop:outside-svc'), '同步 applyProfileById 仍走原同步 stopServiceById');

    // 环保护在异步版同样先检环后停服（b03 R3-B-03 安全语义保持）
    const rCyc = await svc.applyProfileByIdAsync('cyc', true);
    assert.equal(rCyc.ok, false, '环依赖方案拒绝执行返回 ok:false');
  } finally { try { fs.rmSync(h.tmp, { recursive: true, force: true }); } catch {} }
});

function mkAlertDeps(extra = {}) {
  const logs = [];
  const db = { settings: { alerts: [] }, alertHistory: [] };
  const launched = [], stoppedSync = [];
  return {
    deps: {
      getDb: () => db, saveDb: () => {}, auditLog: () => {}, t: k => k, pushLog: (id, st, text) => logs.push(text),
      errClusters: new Map(), ensureClusters: () => new Map(), isRunning: id => id === 'svc-r',
      runningIds: () => ['svc-r'], getMetricsHistory: () => ({}), getLastMetrics: () => ({}),
      healthHistory: new Map(), running: new Map([['svc-r', { pid: 1 }]]),
      sendWebhook: () => {}, sendNtfy: () => {}, isQuitting: () => false,
      stopServiceById: id => stoppedSync.push(id), launchServiceById: id => launched.push({ id, ts: Date.now() }),
      getFedSock: () => null, fedSign: () => '', fedSelfName: () => 'me', ...extra,
    },
    launched, stoppedSync, logs,
  };
}

test('N210-B06 告警重启动作：注入 stopServiceAsync 时先等旧实例退出再拉起；未注入时保留原同步路径', async () => {
  // 1) 未注入 stopServiceAsync 的旧宿主/单测 mock：完全保持同步原行为
  const legacy = mkAlertDeps();
  const legacySvc = createAlertService(legacy.deps);
  const al = { id: 'al1', name: 'HighCPU', silenceUntil: 0, actions: { notify: false, restart: true } };
  legacySvc.fireAlert(al, ['svc-r'], 'svc-r', 'cpu>90');
  assert.deepEqual(legacy.stoppedSync, ['svc-r']);
  assert.equal(legacy.launched.length, 1, '未注入异步停止能力时保留原同步停启行为兼容既有 mock');

  // 2) 生产注入 stopServiceAsync：外函数仍同步返回（不破坏调用方契约），但内部先停稳再启动
  const order = [];
  let stopFinished = 0;
  const rMap = new Map([['svc-r', { pid: 1 }]]);
  const asyncCase = mkAlertDeps({
    running: rMap,
    stopServiceAsync: async (id) => { order.push('stopStart:' + id); await sleep(60); rMap.delete(id); stopFinished = Date.now(); order.push('stopDone:' + id); return { ok: true, exited: true }; },
    launchServiceById: (id) => { order.push('launch:' + id); asyncCase.launched.push({ id, ts: Date.now() }); },
  });
  const svc2 = createAlertService(asyncCase.deps);
  const ret = svc2.fireAlert(al, ['svc-r'], 'svc-r', 'cpu>90');
  assert.equal(ret, undefined, 'fireAlert 外函数同步返回 undefined 不变');
  assert.equal(asyncCase.launched.length, 0, '异步停止未完成前不得立即拉起新实例（否则同端口冲突）');
  assert.ok(order.includes('stopStart:svc-r'), '重启动作须走有界 stopServiceAsync');
  await sleep(120);
  assert.equal(asyncCase.launched.length, 1, '停止完成后拉起一次新实例');
  assert.ok(stopFinished > 0 && asyncCase.launched[0].ts >= stopFinished, `launch 必须发生在 stopServiceAsync 完成之后 order=${JSON.stringify(order)}`);
});
