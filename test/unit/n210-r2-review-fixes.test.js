/** [N210 R2] 独立代码审查 R2 发现项回归测试：killTree 危险 PID 防护、FTS 回滚在途队列一致性、
 *  soak 孙进程 Base64 查询与 fail-closed、WQL BFS >112 宽度、方案切换自退服务不误判 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const { Worker } = require('node:worker_threads');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { createProcessService } = require('../../scripts/process-service.js');
let psMod = {};
try { psMod = require('../../scripts/process-service.js'); } catch {}
const { createDataService } = require('../../scripts/data-service.js');
const soakLib = require('../../scripts/soak-harness.js');
const WORKER_FILE = path.join(__dirname, '..', '..', 'scripts', 'fts-worker.js');

function startW(dir, extra = {}) {
  const w = new Worker(WORKER_FILE, { workerData: { dir, ...extra } });
  const notes = [];
  const pending = new Map();
  let ref = 0, ended = false, exitCode = null;
  w.on('message', m => {
    if (m.cmd === 'result') { const p = pending.get(m.ref); if (p) { clearTimeout(p.to); pending.delete(m.ref); p.res(m.payload); } }
    else notes.push(m);
  });
  w.on('exit', c => { ended = true; exitCode = c; for (const [, p] of pending) { clearTimeout(p.to); p.rej(new Error('worker exited ' + c)); } pending.clear(); });
  const readyP = new Promise((res, rej) => {
    let to = null;
    const done = (fn, v) => { clearInterval(iv); if (to) clearTimeout(to); fn(v); };
    const iv = setInterval(() => {
      if (notes.some(m => m.cmd === 'ready')) done(res, true);
      else if (ended) done(rej, new Error('worker exited before ready code=' + exitCode));
    }, 15);
    to = setTimeout(() => done(rej, new Error('ready timeout')), 30000);
  });
  const search = p => new Promise((res, rej) => {
    const r = ++ref;
    const to = setTimeout(() => { pending.delete(r); rej(new Error('search timeout')); }, 15000);
    pending.set(r, { res, to });
    w.postMessage({ cmd: 'search', ref: r, p });
  });
  const persist = () => new Promise((res, rej) => {
    let to = null;
    const done = (fn, v) => { clearInterval(iv); if (to) clearTimeout(to); fn(v); };
    const iv = setInterval(() => {
      const i = notes.findIndex(m => m.cmd === 'persisted' || m.cmd === 'persistedPartial');
      if (i >= 0) done(res, notes.splice(i, 1)[0]);
      else if (ended) done(rej, new Error('worker exited during persist'));
    }, 15);
    to = setTimeout(() => done(rej, new Error('persist timeout')), 20000);
    w.postMessage({ cmd: 'persist' });
  });
  const waitNote = (cmd, ms) => new Promise(res => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const i = notes.findIndex(m => m.cmd === cmd);
      if (i >= 0) { clearInterval(iv); res(notes.splice(i, 1)[0]); }
      else if (ended || Date.now() - t0 > ms) { clearInterval(iv); res(null); }
    }, 15);
  });
  return { w, ready: () => readyP, search, persist, waitNote, terminate: async () => { try { await w.terminate(); } catch {} } };
}

function readSvcTextsAndMeta(dir, sh, id, prefix) {
  const db = new DatabaseSync(path.join(dir, `fts-${sh}.db`));
  try {
    const rows = db.prepare('SELECT text FROM logidx WHERE service = ? ORDER BY text ASC').all(id).map(r => String(r.text)).filter(t => t.startsWith(prefix));
    const m = db.prepare('SELECT v FROM meta WHERE k = ?').get('idx:' + id);
    return { texts: rows, meta: m ? Number(m.v) : 0, allRows: db.prepare('SELECT COUNT(*) AS c FROM logidx WHERE service = ?').get(id).c };
  } finally { db.close(); }
}

test('KILL-SAFE-1 killTree 拒绝 PID<=1/负数/非整数（绝不发 kill(-1) 广播信号），正常高 PID 组杀不变', { timeout: 20000 }, async () => {
  const recorded = [];
  const origKill = process.kill;
  try {
    process.kill = function (p, sig) { recorded.push([Number(p), sig]); return true; };
    const svc = createProcessService({ platform: 'linux', spawnFn: () => { throw new Error('unexpected spawn'); } });
    svc.killTree(1);
    svc.killTree(0);
    svc.killTree(-1);
    svc.killTree(NaN);
    svc.killTree(987654);   /* 正向对照：正常非系统 PID 组杀仍须发信号 */
    await new Promise(r => setTimeout(r, 1650));   /* 1.5s SIGKILL 兜底定时器也在 mock 内触发完毕后再恢复，杜绝任何残留真实信号 */
  } finally { process.kill = origKill; }
  const dangerous = recorded.filter(([p]) => p >= -1 && p <= 1);
  assert.deepEqual(dangerous, [], `killTree 不得向 PID/PGID -1..1 发任何信号（实际 ${JSON.stringify(dangerous)}）`);
  assert.ok(recorded.some(([p, s]) => p === -987654 && s === 'SIGTERM'), '正常 PID 的 POSIX 进程组 SIGTERM 杀树须保留');
});

test('R2-01a FTS live COMMIT 失败时 >64 在途消息不重复不丢失，meta 与落库一致且重启后精确等于 .log', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-r201a-'));
  const id = 'svc-r201a-inflight';
  const sh = [...id].reduce((a, c) => a + c.charCodeAt(0), 0) % 4;
  const expectedBatch = [];
  let s1 = null, s2 = null;
  try {
    const initLines = Array.from({ length: 4 }, (_, i) => JSON.stringify({ text: `r2init line ${i}`, ts: 10 + i, stream: 'stdout' }));
    fs.writeFileSync(path.join(dir, id + '.log'), initLines.join('\n') + '\n');
    s1 = startW(dir, { faultFailLiveBatchShard: sh });
    await s1.ready();

    const batch = Array.from({ length: 100 }, (_, i) => ({ text: `r2onemark item ${i}`, ts: 1000 + i, stream: 'stdout' }));
    expectedBatch.push(...batch.map(b => b.text));
    fs.appendFileSync(path.join(dir, id + '.log'), batch.map(b => JSON.stringify(b)).join('\n') + '\n');
    for (const entry of batch) s1.w.postMessage({ cmd: 'insert', id, entry });

    const fault = await s1.waitNote('faultCommitSimulated', 5000);
    assert.ok(fault, '应触发注入的首次 live COMMIT 失败');
    await s1.persist();
    await s1.terminate(); s1 = null;

    const before = readSvcTextsAndMeta(dir, sh, id, 'r2onemark');
    assert.equal(before.meta, 104, `提交后 meta 水位应精确为 4+100=104（实际 ${before.meta}）`);
    assert.deepEqual(before.texts, [...expectedBatch].sort(), '重启前实时落库 100 行须精确无重复无缺失（不得因追赶+在途队列重复插入）');
    assert.equal(before.allRows, 104, 'DB 总行数须为 104（无额外重复行）');

    s2 = startW(dir);
    await s2.ready();
    const afterSearch = await s2.search({ q: 'r2onemark', limit: 500, serviceId: id });
    await s2.terminate(); s2 = null;
    const after = readSvcTextsAndMeta(dir, sh, id, 'r2onemark');
    assert.equal(afterSearch.results.length, 100, '重启后检索须精确命中 100 行');
    assert.deepEqual(after.texts, [...expectedBatch].sort(), '重启后 100 行须与 .log 精确一一对应（零缺失零重复）');
  } finally {
    if (s1) await s1.terminate();
    if (s2) await s2.terminate();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('R2-01b FTS live COMMIT 失败时 .log 落盘滞后于 insert 投递也不错位（生产 50ms fileBufs 模型）', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-r201b-'));
  const id = 'svc-r201b-loglag';
  const sh = [...id].reduce((a, c) => a + c.charCodeAt(0), 0) % 4;
  let s1 = null, s2 = null;
  try {
    fs.writeFileSync(path.join(dir, id + '.log'), '');
    s1 = startW(dir, { faultFailLiveBatchShard: sh });
    await s1.ready();

    /* 生产常态：insert 先投递给 worker，.log 经 fileBufs 延迟 80ms 才落盘 */
    const first = Array.from({ length: 80 }, (_, i) => ({ text: `r2lagmark item ${i}`, ts: 2000 + i, stream: 'stdout' }));
    for (const entry of first) s1.w.postMessage({ cmd: 'insert', id, entry });
    await new Promise(r => setTimeout(r, 80));
    fs.appendFileSync(path.join(dir, id + '.log'), first.map(b => JSON.stringify(b)).join('\n') + '\n');

    const fault = await s1.waitNote('faultCommitSimulated', 5000);
    assert.ok(fault, '应触发注入的 COMMIT 失败');
    await s1.persist();

    const second = Array.from({ length: 10 }, (_, i) => ({ text: `r2lagmark tail ${i}`, ts: 3000 + i, stream: 'stdout' }));
    fs.appendFileSync(path.join(dir, id + '.log'), second.map(b => JSON.stringify(b)).join('\n') + '\n');
    for (const entry of second) s1.w.postMessage({ cmd: 'insert', id, entry });
    await s1.persist();
    await s1.terminate(); s1 = null;

    const expected = [...first.map(b => b.text), ...second.map(b => b.text)].sort();
    s2 = startW(dir);
    await s2.ready();
    const afterSearch = await s2.search({ q: 'r2lagmark', limit: 500, serviceId: id });
    await s2.terminate(); s2 = null;

    const after = readSvcTextsAndMeta(dir, sh, id, 'r2lagmark');
    assert.equal(after.meta, 90, `meta 水位须等于 .log 90 行（实际 ${after.meta}）`);
    assert.equal(afterSearch.results.length, 90, `重启后检索须为 90 行（实际 ${afterSearch.results.length}）`);
    assert.deepEqual(after.texts, expected, '重启后 90 行内容须与 .log 完全一致（无错位重复、无永久漏行）');
  } finally {
    if (s1) await s1.terminate();
    if (s2) await s2.terminate();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('R2-02a soak 门禁对 grandchildQueryErrors>0 fail-closed 拦截', () => {
  const base = {
    durationMs: 10 * 60 * 1000, cyclesCompleted: 50, minCyclesExpected: 5, aborted: false,
    stopTimeouts: 0, stopErrors: 0, portRebindFailures: 0, launchFailures: 0,
    ftsPersistFailures: 0, ftsPersistPartial: 0, ftsSearchFailures: 0, ftsRestartRecoveryFailures: 0,
    logWriteFailures: 0, unexpectedChildErrors: 0, survivingManagedProcesses: 0, grandchildQueryErrors: 0,
    rssGrowthMb: 1, rssSlopeMbPerHour: 1,
  };
  assert.equal(soakLib.evaluateSoakMetrics(base).ok, true, '健康基准（grandchildQueryErrors=0）须通过');
  const g = soakLib.evaluateSoakMetrics({ ...base, grandchildQueryErrors: 1 });
  assert.equal(g.ok, false, '孙进程查询失败计数 >0 时不得静默判绿');
});

test('R2-02b Windows 真实 runSoak 孙进程 Base64 查询正常解码且 grandchildQueryErrors=0', { skip: process.platform !== 'win32', timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-r202b-'));
  try {
    const report = await soakLib.runSoak({
      durationMs: 3200, minCycles: 1, sampleIntervalMs: 500, cycleIntervalMs: 150, logLinesPerCycle: 6,
      outDir: tmp, label: 'r2-survivor-query', avContext: 'unit-r2',
    });
    assert.equal(report.grandchildQueryErrors, 0, `孙进程存活查询不得有解码/执行错误，实际 errorsSample=${JSON.stringify(report.errorsSample)}`);
    assert.ok(!(report.errorsSample || []).some(s => String(s).includes('grandchild survivor query failed')), 'errorsSample 不得含孙进程查询失败记录');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('R2-03 WQL BFS 同层超过 112 个父进程时全部后代仍被采集且不丢第 113+ 节点的子进程', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const buildBody = psMod.buildTreeCollectBody;
  assert.equal(typeof buildBody, 'function', '须导出纯函数 buildTreeCollectBody 供直接验证 WQL 分层查询体');
  const rootPid = 100000;
  const body = buildBody(rootPid);
  const psScript = [
    'function Get-CimInstance {',
    '  [CmdletBinding()] param([string]$ClassName, [string]$Filter, [string[]]$Property)',
    '  $parents = @([regex]::Matches($Filter, "ParentProcessId = (\\d+)") | ForEach-Object { [int]$_.Groups[1].Value })',
    '  $res = @()',
    `  if ($parents -contains ${rootPid}) {`,
    '    for ($i = 1; $i -le 120; $i++) { $res += [pscustomobject]@{ ProcessId = (200000 + $i); ParentProcessId = ' + rootPid + '; Name = "node.exe" } }',
    `    $res += [pscustomobject]@{ ProcessId = 299999; ParentProcessId = ${rootPid}; Name = "conhost.exe" }`,
    '  }',
    '  for ($i = 1; $i -le 120; $i++) { if ($parents -contains (200000 + $i)) { $res += [pscustomobject]@{ ProcessId = (300000 + $i); ParentProcessId = (200000 + $i); Name = "node.exe" } } }',
    '  return $res',
    '}',
    `$out = @(& { ${body} })`,
    '$s = ConvertTo-Json -Compress -InputObject @($out)',
    '[Console]::Write($s)',
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', psScript], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(r.status, 0, 'PowerShell 执行 BFS 脚本应 exit 0，实际 stderr=' + String(r.stderr || '').slice(0, 400));
  const arr = JSON.parse(r.stdout.trim());
  const pids = (Array.isArray(arr) ? arr : [arr]).map(Number);
  const expected = [];
  for (let i = 1; i <= 120; i++) { expected.push(200000 + i); expected.push(300000 + i); }
  assert.deepEqual([...new Set(pids)].sort((a, b) => a - b), expected.sort((a, b) => a - b), '120 直接子 + 120 孙共 240 个 PID 须全部采集到且不包含 conhost.exe（>112 截断会漏 8 个孙）');
});

test('R2-04 applyProfileByIdAsync 串行停止中后一个方案外服务已自行退出（ok:false/exited:true）不误判失败并正常启动方案', async () => {
  const launched = [], running = new Map([['outside-a', { pid: 111 }], ['outside-b', { pid: 222 }]]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-r204-'));
  const maps = { urlState: new Map(), logBuf: new Map(), logWriteQ: new Map(), logWriteDepth: new Map(), errClusters: new Map(), clusterDirty: new Set(), llmSessions: new Map(), healthState: new Map(), healthTimers: new Map(), healthTimeouts: new Map(), healthGen: new Map(), healthHistory: new Map(), alertState: new Map(), urlTail: new Map(), lastMetrics: new Map(), metricsHistory: new Map(), metricsPrev: new Map(), exiting: new Map() };
  const db = {
    services: [{ id: 'base-svc' }, { id: 'app-svc', dependsOn: ['base-svc'] }, { id: 'outside-a' }, { id: 'outside-b' }],
    profiles: [{ id: 'pf1', name: 'P', serviceIds: ['app-svc', 'base-svc'] }],
    workspaces: [], terminals: [], lastRunning: [], templates: [], settings: { lan: {} },
  };
  let calls = 0;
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
    launchServiceById: id => { launched.push(id); running.set(id, { pid: 500 }); return { ok: true }; },
    stopServiceAsync: async id => {
      calls++;
      if (calls === 1) {
        /* 第一个服务停止期间，另一个方案外服务自行退出并从 running 移除 */
        for (const other of [...running.keys()]) if (other !== id) running.delete(other);
        running.delete(id);
        return { ok: true, stopped: true, exited: true, timedOut: false };
      }
      running.delete(id);
      /* 对应真实 stopServiceByIdAsync 在 !rec 分支的原样返回形状 */
      return { ok: false, error: 'err.notRunning', exited: true, timedOut: false };
    },
    killTree: () => {}, broadcastStatus: () => {}, whichSync: () => null, analysisDir: () => tmp, logsDir: () => tmp,
    platform: 'win32', arch: 'x64',
  });
  try {
    const r = await svc.applyProfileByIdAsync('pf1', true);
    assert.equal(r.ok, true, `两个方案外服务均已真实退出（一个被停止、一个自行退出）时应继续启动方案，实际 ${JSON.stringify(r)}`);
    assert.deepEqual(launched, ['base-svc', 'app-svc'], '方案内服务须按拓扑顺序正常拉起');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

function mkPidReuseProcSvc() {
  const svc = createProcessService({
    getDb: () => ({ services: [], settings: {} }), send: () => {}, t: k => k,
    pushLog: () => {}, rotateIfNeeded: () => {}, resolveEnvValue: v => String(v || ''), whichSync: () => null, asQuote: s => '"' + s + '"',
    ptyMod: null, vault: { key: null, data: { secrets: {} } }, recordLaunch: () => {}, recordExit: () => {},
    notifyEvent: () => {}, evalEventAlerts: () => {}, startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true,
    cancelAutoRestart: () => {}, maybeAutoRestart: () => {}, startMetrics: () => {}, stopMetrics: () => {},
    getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    spawnFn: () => { throw new Error('unexpected real spawn'); },
    platform: 'win32', existsSync: () => false, homedir: () => os.tmpdir(), isQuitting: () => false,
  });
  svc.running.set('svc-reuse', { mode: 'embedded', pid: 888001, procs: [{ pid: 888001, kill() {} }], startedAt: 1, token: 1, manual: false });
  return svc;
}

test('PID-REUSE-1 descPids 原 PID 被停止后新生进程复用时不得把新进程当原孤儿报超时，且原进程仍活/核验异常仍 fail-closed', { timeout: 30000 }, async () => {
  // Case 1: 直接子 PID 888001 已退出；desc PID 555777 对裸判活恒 true，但 CIM 身份显示该 PID 创建于 killStart 之后（新进程复用）→ 应确认已退出
  {
    const svc = mkPidReuseProcSvc();
    const r = await svc.stopServiceByIdAsync('svc-reuse', {
      timeoutMs: 1200, pollMs: 25,
      isPidAliveFn: pid => pid === 888001 ? false : true,
      collectTreePidsFn: async () => [555777],
      descIdentityFn: async pids => pids.map(p => ({ pid: p, createdMs: Date.now() + 60000 })),
    });
    assert.equal(r.exited, true, `PID 被停止后新进程复用时不应把无关新进程算作原服务未退出（实际 ${JSON.stringify(r)}）`);
    assert.equal(r.timedOut, false, `PID 复用误判场景不应报 timedOut:true（实际 ${JSON.stringify(r)}）`);
  }
  // Case 2: CIM 身份显示 PID 555777 对应进程创建于停止前（原树进程确实仍存活）→ 必须 fail-closed 报未退出
  {
    const svc = mkPidReuseProcSvc();
    const r = await svc.stopServiceByIdAsync('svc-reuse', {
      timeoutMs: 600, pollMs: 25,
      isPidAliveFn: () => true,
      collectTreePidsFn: async () => [555777],
      descIdentityFn: async pids => pids.map(p => ({ pid: p, createdMs: Date.now() - 60000 })),
    });
    assert.equal(r.exited, false, '原树孙进程经 CreationDate 核实仍存活时不得谎报 exited:true');
    assert.equal(r.timedOut, true, '原树孙进程仍存活时须如实 timedOut:true');
  }
  // Case 3: 身份核验抛错/不可用 → fail-closed 报未退出，绝不借核验异常放行
  {
    const svc = mkPidReuseProcSvc();
    const r = await svc.stopServiceByIdAsync('svc-reuse', {
      timeoutMs: 600, pollMs: 25,
      isPidAliveFn: () => true,
      collectTreePidsFn: async () => [555777],
      descIdentityFn: async () => { throw new Error('simulated CIM identity failure'); },
    });
    assert.equal(r.exited, false, 'PID 身份核验异常时必须 fail-closed exited:false');
    assert.equal(r.timedOut, true);
  }
});
