/** [N210 R1 独立审查整改] 对 R1-01..R1-07 的针对性行为回归测试（先 RED 后 GREEN） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { Worker } = require('node:worker_threads');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const { createProcessService } = require('../../scripts/process-service.js');
const { createDataService } = require('../../scripts/data-service.js');
const { createAlertService } = require('../../scripts/alert-service.js');
const soakLib = require('../../scripts/soak-harness.js');
const avLib = require('../../scripts/defender-lifecycle-probe.js');

const ROOT = path.join(__dirname, '..', '..');
const WORKER_FILE = path.join(ROOT, 'scripts', 'fts-worker.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function mkProcDeps(extra = {}) {
  const db = { services: [], terminals: [], settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true } };
  const deps = Object.assign({
    getDb: () => db, send: () => {}, t: k => k, pushLog: () => {}, rotateIfNeeded: () => {}, sanitizeDeep: v => v,
    resolveEnvValue: v => String(v == null ? '' : v), whichSync: () => null, asQuote: s => `"${s}"`, ptyMod: null,
    vault: { key: null, data: { secrets: {} } }, recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {},
    evalEventAlerts: () => {}, startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true,
    cancelAutoRestart: () => {}, cancelAgentRestart: () => {}, maybeAutoRestart: () => {}, startMetrics: () => {},
    stopMetrics: () => {}, getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    platform: process.platform, existsSync: fs.existsSync, homedir: () => os.homedir(), isQuitting: () => false,
  }, extra);
  return { db, deps, svc: createProcessService(deps) };
}

test('R1-01a 生产默认后代采集器（不注入 collectTreePidsFn）真实枚举到已知孙 node PID', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-r101a-'));
  const pidOutFile = path.join(tmp, 'grandchild.pid');
  const grandScript = path.join(tmp, 'grand-hold.js');
  fs.writeFileSync(grandScript, 'setInterval(()=>{}, 1000);\n', 'utf8');
  const parentScript = path.join(tmp, 'parent-spawn.js');
  fs.writeFileSync(parentScript, `const { spawn } = require('child_process'); const fs = require('fs'); const c = spawn(process.execPath, [${JSON.stringify(grandScript)}], { stdio: 'ignore', windowsHide: true }); fs.writeFileSync(${JSON.stringify(pidOutFile)}, String(c.pid)); setInterval(()=>{}, 1000);`, 'utf8');

  let parent = null;
  let grandPid = 0;
  try {
    parent = cp.spawn(process.execPath, [parentScript], { stdio: 'ignore', windowsHide: true });
    for (let i = 0; i < 60; i++) {
      try { const n = Number(fs.readFileSync(pidOutFile, 'utf8').trim()); if (n > 0) { grandPid = n; break; } } catch {}
      await sleep(100);
    }
    assert.ok(grandPid > 0, '测试前置：已知孙进程 PID 文件已写入');
    assert.ok(process.kill(grandPid, 0), '孙进程当前存活');

    const { svc } = mkProcDeps({ platform: 'win32', collectTreePidsFn: undefined });
    assert.equal(typeof svc._collectTreePids, 'function', 'process-service 须暴露非注入生产后代采集函数 _collectTreePids 供直接验证');
    const desc = await svc._collectTreePids(parent.pid);
    assert.ok(Array.isArray(desc) && desc.map(Number).includes(grandPid), `生产默认采集器须返回真实孙 PID ${grandPid}，实际返回 ${JSON.stringify(desc)}`);
  } finally {
    if (grandPid) { try { cp.spawn('taskkill', ['/PID', String(grandPid), '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} }
    if (parent) { try { parent.kill('SIGKILL'); } catch {} try { cp.spawn('taskkill', ['/PID', String(parent.pid), '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} }
    await sleep(500);
    for (const pid of [grandPid, parent && parent.pid].filter(Boolean)) {
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch {}
      if (alive) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('R1-01b 孙进程采集器抛错/不可用时 fail-closed：不得把孙状态未知当成已确认退出 exited:true', async () => {
  const { svc } = mkProcDeps({
    platform: 'win32',
    isPidAliveFn: () => false,
    collectTreePidsFn: async () => { throw new Error('simulated CIM collect failure'); },
  });
  svc.running.set('r101b', { mode: 'embedded', pid: 888111, procs: [{ pid: 888111, kill() {} }], startedAt: 1, token: 1, manual: false });
  const r = await svc.stopServiceByIdAsync('r101b', { timeoutMs: 200, pollMs: 30 });
  assert.equal(r.exited, false, '采集后代失败时不得谎报已确认树退出 exited:true');
});

test('R1-02 applyProfileByIdAsync 在停止超时(exited:false)/reject 时不拉起方案内服务并返回 ok:false', async () => {
  async function runCase(stopImpl) {
    const events = [], running = new Map([['outside-svc', { pid: 1 }]]);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-r102-'));
    const maps = { urlState: new Map(), logBuf: new Map(), logWriteQ: new Map(), logWriteDepth: new Map(), errClusters: new Map(), clusterDirty: new Set(), llmSessions: new Map(), healthState: new Map(), healthTimers: new Map(), healthTimeouts: new Map(), healthGen: new Map(), healthHistory: new Map(), alertState: new Map(), urlTail: new Map(), lastMetrics: new Map(), metricsHistory: new Map(), metricsPrev: new Map(), exiting: new Map() };
    const db = {
      services: [{ id: 'base-svc' }, { id: 'app-svc', dependsOn: ['base-svc'] }, { id: 'outside-svc' }],
      profiles: [{ id: 'pf1', name: 'P', serviceIds: ['app-svc', 'base-svc'] }],
      workspaces: [], terminals: [], lastRunning: [], templates: [], settings: { lan: {} },
    };
    const svc = createDataService({
      getDb: () => db, saveDb: () => {}, hasCycle: () => false, t: k => k, auditLog: () => {},
      app: { getPath: () => tmp, getVersion: () => '1' }, getPlugins: () => [], BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '',
      healthState: maps.healthState, fts: { ready: false, fatal: false }, vault: { key: null, data: { secrets: {} } }, running, urlState: maps.urlState, ptyMod: null,
      logBuf: maps.logBuf, logWriteQ: maps.logWriteQ, logWriteDepth: maps.logWriteDepth, logBatcher: { discard() {} },
      errClusters: maps.errClusters, clusterDirty: maps.clusterDirty, llmSessions: maps.llmSessions, healthTimers: maps.healthTimers,
      healthTimeouts: maps.healthTimeouts, healthGen: maps.healthGen, healthHistory: maps.healthHistory, cancelAutoRestart: () => {},
      alertState: maps.alertState, urlTail: maps.urlTail, lastMetrics: maps.lastMetrics, metricsHistory: maps.metricsHistory,
      metrics: { prev: maps.metricsPrev }, exiting: maps.exiting,
      stopServiceById: id => { running.delete(id); return { ok: true }; },
      launchServiceById: id => { events.push(id); running.set(id, { pid: 2 }); return { ok: true }; },
      stopServiceAsync: stopImpl,
      killTree: () => {}, broadcastStatus: () => {}, whichSync: () => null, analysisDir: () => tmp, logsDir: () => tmp,
      platform: 'win32', arch: 'x64',
    });
    try {
      const r = await svc.applyProfileByIdAsync('pf1', true);
      return { r, events };
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
  }

  const rTimeout = await runCase(async () => ({ ok: true, stopped: true, exited: false, timedOut: true }));
  assert.equal(rTimeout.r.ok, false, `停止超时未确认退出时 applyProfileByIdAsync 不得返回 ok:true（实际 ${JSON.stringify(rTimeout.r)}）`);
  assert.deepEqual(rTimeout.events, [], '旧服务未确认退出时不得拉起任何新方案服务');
  assert.ok(Array.isArray(rTimeout.r.failed) && rTimeout.r.failed.some(f => f.id === 'outside-svc'), '未确认退出服务应进入 failed 说明原因');

  const rReject = await runCase(async () => { throw new Error('stop rpc rejected'); });
  assert.equal(rReject.r.ok, false, 'stopServiceAsync reject 也不得吞掉后报 ok:true');
  assert.deepEqual(rReject.events, [], 'stop reject 时不得拉起新服务');

  const rOk = await runCase(async () => ({ ok: true, stopped: true, exited: true, timedOut: false }));
  assert.equal(rOk.r.ok, true);
  assert.deepEqual(rOk.r.started, ['base-svc', 'app-svc']);
});

test('R1-03 告警重启在 stopServiceAsync 返回 timedOut/exited:false 时不拉起新实例并记录跳过原因', async () => {
  const logs = [], launched = [];
  const running = new Map([['svc-r', { pid: 10 }]]);
  const db = { settings: { alerts: [] }, alertHistory: [] };
  const svc = createAlertService({
    getDb: () => db, saveDb: () => {}, auditLog: () => {}, t: k => k,
    pushLog: (id, st, txt) => logs.push(String(txt)), errClusters: new Map(), ensureClusters: () => new Map(),
    isRunning: id => running.has(id), runningIds: () => [...running.keys()], getMetricsHistory: () => ({}), getLastMetrics: () => ({}),
    healthHistory: new Map(), running, sendWebhook: () => {}, sendNtfy: () => {}, isQuitting: () => false,
    stopServiceById: id => { running.delete(id); },
    stopServiceAsync: async id => { running.delete(id); await sleep(10); return { ok: true, stopped: true, exited: false, timedOut: true }; },
    launchServiceById: id => launched.push(id),
    getFedSock: () => null, fedSign: () => '', fedSelfName: () => 'me',
  });
  svc.fireAlert({ id: 'a1', name: 'A', silenceUntil: 0, actions: { notify: false, restart: true } }, ['svc-r'], 'svc-r', 'cpu');
  await sleep(60);
  assert.equal(launched.length, 0, '旧实例未确认退出（timedOut:true）时告警重启不得拉起新实例');
  assert.ok(logs.some(l => l.includes('restart skipped') || l.includes('未确认')), '应记录重启跳过原因日志，实际 logs=' + JSON.stringify(logs));
});

function startFaultFts(dir, extraWorkerData = {}) {
  const w = new Worker(WORKER_FILE, { workerData: { dir, ...extraWorkerData } });
  const pending = new Map();
  const notes = [];
  let refSeq = 0, ended = false;
  const timers = new Set();
  const track = t => { timers.add(t); return t; };
  const untrack = t => { if (t) { clearTimeout(t); clearInterval(t); timers.delete(t); } };

  w.on('message', m => {
    if (m.cmd === 'result') { const p = pending.get(m.ref); if (p) { untrack(p.to); pending.delete(m.ref); p.res(m.payload); } }
    else notes.push(m);
  });
  w.on('exit', () => { ended = true; for (const [, p] of pending) { untrack(p.to); p.rej(new Error('worker exited')); } pending.clear(); });

  const readyPromise = new Promise((res, rej) => {
    const onm = m => { if (m.cmd === 'ready') { untrack(to); w.off('message', onm); res(m); } };
    const to = track(setTimeout(() => { untrack(to); w.off('message', onm); rej(new Error('ready timeout')); }, 40000));
    w.on('message', onm);
  });
  readyPromise.catch(() => {});

  const waitNoteNull = (pred, timeoutMs) => new Promise(res => {
    let settled = false;
    const finish = val => { if (settled) return; settled = true; untrack(iv); untrack(to); res(val); };
    const iv = track(setInterval(() => {
      const i = notes.findIndex(pred);
      if (i >= 0) finish(notes.splice(i, 1)[0]);
      else if (ended) finish(null);
    }, 20));
    const to = track(setTimeout(() => finish(null), timeoutMs));
  });

  return {
    ready: () => readyPromise, w,
    search: p => new Promise((res, rej) => { const ref = ++refSeq; const to = track(setTimeout(() => { pending.delete(ref); rej(new Error('search timeout')); }, 20000)); pending.set(ref, { res, to }); w.postMessage({ cmd: 'search', ref, p }); }),
    persist: () => new Promise((res, rej) => {
      const iv = track(setInterval(() => {
        const i = notes.findIndex(m => m.cmd === 'persisted' || m.cmd === 'persistedPartial');
        if (i >= 0) { const m = notes.splice(i, 1)[0]; untrack(iv); untrack(to); res(m); }
      }, 20));
      const to = track(setTimeout(() => { untrack(iv); rej(new Error('persist timeout')); }, 20000));
      w.postMessage({ cmd: 'persist' });
    }),
    waitFaultNote: () => waitNoteNull(m => m.cmd === 'faultCommitSimulated', 2500),
    terminate: async () => { for (const t of [...timers]) untrack(t); try { await w.terminate(); } catch {} },
  };
}

test('R1-04 FTS COMMIT 失败回滚后内存水位须与已提交 meta 一致，后续提交不把 meta 推超前导致重启漏行', { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-r104-'));
  const id = 'svc-wm-rollback-check';
  const shardOf = s => [...s].reduce((a, c) => a + c.charCodeAt(0), 0) % 4;
  const sh = shardOf(id);
  let s1 = null, s2 = null;
  try {
    const initL = Array.from({ length: 4 }, (_, i) => JSON.stringify({ text: 'wmproof 初始行 ' + i, ts: 100 + i, stream: 'stdout' }));
    fs.writeFileSync(path.join(dir, id + '.log'), initL.join('\n') + '\n');

    s1 = startFaultFts(dir, { faultFailLiveBatchShard: sh });
    await s1.ready();
    const batch1 = Array.from({ length: 64 }, (_, i) => JSON.stringify({ text: 'wmproof 第一批 ' + i, ts: 1000 + i, stream: 'stdout' }));
    fs.appendFileSync(path.join(dir, id + '.log'), batch1.join('\n') + '\n');
    for (const ln of batch1) s1.w.postMessage({ cmd: 'insert', id, entry: JSON.parse(ln) });

    const faultNote = await s1.waitFaultNote();
    assert.ok(faultNote, 'worker 应支持测试注入一次 live 批次 COMMIT 失败并发出 faultCommitSimulated 消息（用于验证回滚后水位重同步）');
    await s1.persist();

    const batch2 = Array.from({ length: 10 }, (_, i) => JSON.stringify({ text: 'wmproof 第二批 ' + i, ts: 2000 + i, stream: 'stdout' }));
    fs.appendFileSync(path.join(dir, id + '.log'), batch2.join('\n') + '\n');
    for (const ln of batch2) s1.w.postMessage({ cmd: 'insert', id, entry: JSON.parse(ln) });
    await s1.persist();
    await s1.terminate();
    s1 = null;

    const { DatabaseSync } = require('node:sqlite');
    const fdb = path.join(dir, `fts-${sh}.db`);
    const d = new DatabaseSync(fdb);
    const rowsBeforeRestart = Number(d.prepare('SELECT COUNT(*) AS c FROM logidx WHERE service = ?').get(id).c);
    const wmRow = d.prepare('SELECT v FROM meta WHERE k = ?').get('idx:' + id);
    const wmBeforeRestart = wmRow ? Number(wmRow.v) : 0;
    d.close();
    assert.ok(wmBeforeRestart <= rowsBeforeRestart, `提交后的 meta 水位(${wmBeforeRestart})不得大于实际落库行数(${rowsBeforeRestart})——超前水位会导致重启跳过未落库行`);

    s2 = startFaultFts(dir);
    await s2.ready();
    const after = await s2.search({ q: 'wmproof', limit: 500, serviceId: id });
    assert.equal(after.results.length, 78, `重启后应精确索引全部 .log 78 行（4+64+10=78），实际 ${after.results.length}（水位超前或滞后都会导致不符）`);
  } finally {
    if (s1) await s1.terminate();
    if (s2) await s2.terminate();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('R1-05 soak 门禁 fail-closed：persistedPartial 非成功、aborted:true 判不通过、缺失 RSS 字段判不通过', () => {
  const base = {
    durationMs: 30 * 60 * 1000, cyclesCompleted: 100, minCyclesExpected: 20,
    stopTimeouts: 0, stopErrors: 0, portRebindFailures: 0, launchFailures: 0,
    ftsPersistFailures: 0, ftsPersistPartial: 0, ftsSearchFailures: 0, ftsRestartRecoveryFailures: 0,
    unexpectedChildErrors: 0, survivingManagedProcesses: 0,
    rssFirstHalfMeanMb: 100, rssSecondHalfMeanMb: 101, rssGrowthMb: 2, rssSlopeMbPerHour: 5,
  };
  assert.deepEqual(soakLib.evaluateSoakMetrics(base, {}), { ok: true, reasons: [] }, '完全健康基准通过（含 ftsPersistPartial:0）');
  const rPart = soakLib.evaluateSoakMetrics({ ...base, ftsPersistPartial: 1 }, {});
  assert.equal(rPart.ok, false, 'persistedPartial（有脏分片未清干净）不得被视为全成功');

  const repAb = soakLib.buildReport({ ...base, aborted: true }, { aborted: true });
  assert.equal(repAb.ok, false, 'aborted:true 的报告 ok 必须为 false');
  assert.ok(repAb.reasons.length > 0);
  assert.equal(soakLib.evaluateSoakMetrics({ ...base, aborted: true }, {}).ok, false, 'aborted:true 指标门禁直接判失败');

  const noRssDelta = { ...base }; delete noRssDelta.rssGrowthMb;
  assert.equal(soakLib.evaluateSoakMetrics(noRssDelta, {}).ok, false, '缺 rssGrowthMb 不得默认判无泄漏');
  const noSlope = { ...base }; delete noSlope.rssSlopeMbPerHour;
  assert.equal(soakLib.evaluateSoakMetrics(noSlope, {}).ok, false, '≥20min 长跑缺 rssSlopeMbPerHour 不得默认 0 跳过斜率门');
});

test('R1-06 runSoak 异常退出路径释放 soak.lock 与句柄，同目录随后可再次启动', { timeout: 120000 }, async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-r106-lock-'));
  const lockPath = path.join(outDir, 'soak.lock');
  try {
    await assert.rejects(soakLib.runSoak({ durationMs: 3000, cycleIntervalMs: 200, logLinesPerCycle: 4, outDir, reportPath: outDir }), (e) => /EISDIR|EEXIST|EPERM|directory|illegal/i.test(String(e && (e.code || '') + ' ' + e.message)), '写报告到目录路径应抛目录写入类错误（不接受无关 ReferenceError 假通过）');
    assert.equal(fs.existsSync(lockPath), false, '异常抛出后 soak.lock 必须已被删除（旧实现遗留锁文件阻塞后续运行）');
    const r2 = await soakLib.runSoak({ durationMs: 3000, cycleIntervalMs: 200, logLinesPerCycle: 4, outDir, cleanup: false });
    assert.equal(typeof r2.ok, 'boolean');
  } finally { try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {} }
});

test('R1-07 AV 探针门禁要求完整 2 轮（6 启 6 停）与退出确认数、错误列表为空、威胁数值有限', () => {
  const healthy = {
    appLaunched: true, servicesLaunched: 6, servicesStopped: 6,
    stopEnvelopeOk: true, stopExitedConfirmedCount: 6, survivingChildProcesses: 0,
    newDefenderThreats: 0, defenderRtpActive: true, errors: [],
  };
  assert.deepEqual(avLib.evaluateDefenderProbeResult(healthy, {}), { ok: true, reasons: [] });

  const half = avLib.evaluateDefenderProbeResult({ ...healthy, servicesLaunched: 3, servicesStopped: 3 }, {});
  assert.equal(half.ok, false, '6 启 6 停设计只完成 3 启 3 停（一轮全败）不得判通过');

  const notExited = avLib.evaluateDefenderProbeResult({ ...healthy, stopExitedConfirmedCount: 2 }, {});
  assert.equal(notExited.ok, false, '停止未确认退出数量过多不得判通过');

  const withErr = avLib.evaluateDefenderProbeResult({ ...healthy, errors: ['cycle 1 launched 0/3'] }, {});
  assert.equal(withErr.ok, false, '探针运行期记录 errors 非空时不得判通过');

  const nanThreat = avLib.evaluateDefenderProbeResult({ ...healthy, newDefenderThreats: undefined }, {});
  assert.equal(nanThreat.ok, false, '威胁检测计数缺失/非有限数（如查询失败）必须 fail-closed 判失败');
});
