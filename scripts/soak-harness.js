/** [N210-D] 可参数化时长的进程启停/重启端口复用与 FTS 一致性 soak 测试驱动（纯 Node 内置模块，无外部依赖）。
 *  本地物理机/虚拟机：`node scripts/soak-harness.js --hours 8 --workdir D:/soak-run`（或 --minutes 30）；
 *  GitHub Actions 干净 VM：--minutes 30（受 6h 平台上限约束，workflow 设 timeout-minutes 并校验参数上限）。
 *  驱动真实 createProcessService（生产 launchServiceById 与 taskkill/SIGTERM 树杀）+ 真实 scripts/fts-worker.js；
 *  日志先写 `<id>.log` JSON 行再投递一条 FTS insert（与生产 1:1 行序水位一致）；每轮对固定端口 HTTP 子进程做
 *  「有界异步停止 → 立即尝试重新 bind 端口 → 拉起 → HTTP 200 探活」；内存/句柄资源用内置 API 采样写 JSONL。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');
const { Worker } = require('worker_threads');
const { createProcessService } = require('./process-service.js');

const MIN_DURATION_MS = 3000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const SLOPE_GATE_MIN_DURATION_MS = 20 * 60 * 1000;

function parseDurationMs(opts = {}) {
  const o = opts || {};
  let n;
  if (o.durationMs != null) n = Number(o.durationMs);
  else if (o.minutes != null) n = Number(o.minutes) * 60 * 1000;
  else if (o.hours != null) n = Number(o.hours) * 60 * 60 * 1000;
  else n = 5 * 60 * 1000;
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`invalid duration/minutes/hours value: ${JSON.stringify({ minutes: o.minutes, hours: o.hours, durationMs: o.durationMs })}`);
  }
  if (n > MAX_DURATION_MS) throw new Error('duration exceeds 24 hours limit (max 24h per single run)');
  return Math.round(Math.max(MIN_DURATION_MS, n));
}

function parseCliArgs(argv = []) {
  const out = { cleanup: false, label: '', avContext: '' };
  const takesValue = new Set(['--minutes', '--hours', '--duration-ms', '--out', '--workdir', '--label', '--av-context', '--sample-ms', '--cycle-ms', '--min-cycles']);
  const arr = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < arr.length; i++) {
    let flag = String(arr[i]);
    let inlineVal = null;
    if (flag.startsWith('--') && flag.includes('=')) {
      const idx = flag.indexOf('=');
      inlineVal = flag.slice(idx + 1);
      flag = flag.slice(0, idx);
    }
    if (flag === '--cleanup') { out.cleanup = true; continue; }
    if (!takesValue.has(flag)) throw new Error(`unknown arg/flag: ${flag}`);
    let val;
    if (inlineVal !== null) val = inlineVal;
    else {
      if (i + 1 >= arr.length || String(arr[i + 1]).startsWith('--')) throw new Error(`missing value for ${flag}`);
      val = String(arr[++i]);
    }
    if (flag === '--minutes') out.minutes = Number(val);
    else if (flag === '--hours') out.hours = Number(val);
    else if (flag === '--duration-ms') out.durationMs = Number(val);
    else if (flag === '--out') out.reportPath = val;
    else if (flag === '--workdir') out.workDir = val;
    else if (flag === '--label') out.label = val;
    else if (flag === '--av-context') out.avContext = val;
    else if (flag === '--sample-ms') out.sampleIntervalMs = Number(val);
    else if (flag === '--cycle-ms') out.cycleIntervalMs = Number(val);
    else if (flag === '--min-cycles') out.minCycles = Number(val);
  }
  out.durationMs = parseDurationMs(out);
  return out;
}

function computeLinearSlopePerHour(points) {
  const pts = (Array.isArray(points) ? points : []).filter(p => p && Number.isFinite(p.t) && Number.isFinite(p.v));
  if (pts.length < 2) return 0;
  const tm = pts.reduce((a, p) => a + p.t, 0) / pts.length;
  const vm = pts.reduce((a, p) => a + p.v, 0) / pts.length;
  let num = 0, den = 0;
  for (const p of pts) { num += (p.t - tm) * (p.v - vm); den += (p.t - tm) * (p.t - tm); }
  if (den === 0) return 0;
  return (num / den) * 3600 * 1000;
}

function evaluateSoakMetrics(m = {}, limits = {}) {
  const lim = limits || {};
  const slopeMax = Number.isFinite(lim.rssSlopeMbPerHour) ? lim.rssSlopeMbPerHour : 128;
  const maxDelta = Number.isFinite(lim.rssMaxDeltaMb) ? lim.rssMaxDeltaMb : 256;
  const hasFinite = v => typeof v === 'number' && Number.isFinite(v);
  const reasons = [];

  if (m.aborted) reasons.push('soak run aborted before requested completion');
  if (m.wallCapExceeded) reasons.push('loop wall cap exceeded before targetCycles completed');
  if ((m.cyclesCompleted || 0) < (m.minCyclesExpected || 1)) reasons.push(`cycles completed ${m.cyclesCompleted || 0} below minimum ${m.minCyclesExpected || 1}`);
  if ((m.portRebindFailures || 0) > 0) reasons.push(`port rebind failures detected: ${m.portRebindFailures}`);
  if ((m.stopTimeouts || 0) > 0) reasons.push(`stop timeout count: ${m.stopTimeouts}`);
  if ((m.stopErrors || 0) > 0) reasons.push(`stop errors detected: ${m.stopErrors}`);
  if ((m.launchFailures || 0) > 0) reasons.push(`launch failures detected: ${m.launchFailures}`);
  if ((m.ftsPersistFailures || 0) > 0) reasons.push(`fts persist failures detected: ${m.ftsPersistFailures}`);
  if ((m.ftsPersistPartial || 0) > 0) reasons.push(`fts persistedPartial non-clean persist count: ${m.ftsPersistPartial}`);
  if ((m.logWriteFailures || 0) > 0) reasons.push(`log write failures: ${m.logWriteFailures}`);
  if ((m.ftsSearchFailures || 0) > 0) reasons.push(`fts search check failures: ${m.ftsSearchFailures}`);
  if ((m.ftsRestartRecoveryFailures || 0) > 0) reasons.push(`fts restart recovery failures: ${m.ftsRestartRecoveryFailures}`);
  if ((m.unexpectedChildErrors || 0) > 0) reasons.push(`unexpected child process errors: ${m.unexpectedChildErrors}`);
  if ((m.survivingManagedProcesses || 0) > 0) reasons.push(`surviving child processes after cleanup: ${m.survivingManagedProcesses}`);
  if ((m.grandchildQueryErrors || 0) > 0) reasons.push(`grandchild survivor query errors (fail-closed): ${m.grandchildQueryErrors}`);

  // RSS 指标 fail-closed：缺失/非有限数不得默认当 0 判过
  if (!hasFinite(m.rssGrowthMb)) reasons.push('rssGrowthMb missing or non-finite');
  if (!hasFinite(m.rssSlopeMbPerHour)) reasons.push('rssSlopeMbPerHour missing or non-finite');
  else {
    const dur = Number(m.durationMs) || 0;
    if (dur >= SLOPE_GATE_MIN_DURATION_MS && m.rssSlopeMbPerHour > slopeMax) {
      reasons.push(`rss slope ${m.rssSlopeMbPerHour} MB/h exceeds leak slope threshold ${slopeMax} (memory leak trend)`);
    }
  }
  if (hasFinite(m.rssGrowthMb) && m.rssGrowthMb > maxDelta) {
    reasons.push(`rss absolute growth ${m.rssGrowthMb} MB exceeds threshold ${maxDelta}`);
  }
  return { ok: reasons.length === 0, reasons };
}

function buildReport(rawMetrics = {}, meta = {}) {
  const m = Object.assign({}, meta || {});
  const lim = m.limits || {};
  delete m.limits;
  const mergedForGate = Object.assign({}, rawMetrics, { aborted: !!(rawMetrics.aborted || m.aborted) });
  const gate = evaluateSoakMetrics(mergedForGate, lim);
  return Object.assign({ schemaVersion: 1 }, m, rawMetrics, { ok: gate.ok, reasons: gate.reasons });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(err => (err ? reject(err) : resolve(p))); });
  });
}

function canBindOnce(port) {
  return new Promise(resolve => {
    const s = net.createServer();
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      if (!ok) { try { s.close(); } catch {} resolve(false); return; }
      try { s.close(() => resolve(true)); } catch { resolve(true); }
    };
    s.once('error', () => done(false));
    try { s.listen(port, '127.0.0.1', () => done(true)); } catch { done(false); }
  });
}

async function waitPortBindable(port, timeoutMs = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await canBindOnce(port)) return { ok: true, waitedMs: Date.now() - t0 };
    await new Promise(r => setTimeout(r, 25));
  }
  return { ok: await canBindOnce(port), waitedMs: Date.now() - t0 };
}

function httpOk(port, timeoutMs = 2000) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v); };
    let req;
    try {
      req = http.get({ host: '127.0.0.1', port, path: '/', timeout: timeoutMs, agent: false }, res => {
        res.resume();
        res.on('end', () => finish(res.statusCode === 200));
      });
    } catch { finish(false); return; }
    req.on('timeout', () => { try { req.destroy(); } catch {} finish(false); });
    req.on('error', () => finish(false));
  });
}

async function waitHttpReady(port, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await httpOk(port)) return { ok: true, waitedMs: Date.now() - t0 };
    await new Promise(r => setTimeout(r, 100));
  }
  return { ok: false, waitedMs: Date.now() - t0 };
}

function startFtsSession(dir, timeoutMs = 45000) {
  const w = new Worker(path.join(__dirname, 'fts-worker.js'), { workerData: { dir } });
  let seq = 0;
  const pending = new Map();
  const mBox = [];
  const timers = new Set();
  let ended = false, terminated = false;

  const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };
  const clearT = t => { if (t != null) { clearTimeout(t); clearInterval(t); timers.delete(t); } };
  const removeBoxListener = fn => { try { w.off('message', fn); } catch {} };

  const readyPromise = new Promise((res, rej) => {
    const onMsg = m => { if (m.cmd === 'ready') { clearT(to); removeBoxListener(onMsg); res(m); } };
    const to = later(() => { removeBoxListener(onMsg); rej(new Error('fts ready timeout')); }, timeoutMs);
    w.on('message', onMsg);
  });
  readyPromise.catch(() => {});

  w.on('message', m => {
    if (m.cmd === 'result') {
      const p = pending.get(m.ref);
      if (p) { pending.delete(m.ref); clearT(p.to); p.resolve(m.payload); }
      return;
    }
    mBox.push(m);
  });
  w.on('exit', () => {
    ended = true;
    for (const [, p] of pending) { clearT(p.to); p.reject(new Error('fts worker exited')); }
    pending.clear();
  });

  const waitCmd = cmds => new Promise((res, rej) => {
    const settle = fn => arg => { clearT(to); clearT(iv); fn(arg); };
    const ok = settle(res), bad = settle(rej);
    const iv = setInterval(() => {
      const idx = mBox.findIndex(x => cmds.includes(x.cmd));
      if (idx >= 0) ok(mBox.splice(idx, 1)[0]);
      else if (ended) bad(new Error('fts exited waiting ' + cmds.join('/')));
    }, 20);
    const to = later(() => bad(new Error('fts timeout waiting ' + cmds.join('/'))), timeoutMs);
    timers.add(iv);
    const idx0 = mBox.findIndex(x => cmds.includes(x.cmd));
    if (idx0 >= 0) ok(mBox.splice(idx0, 1)[0]);
  });

  return {
    w,
    isReady: () => !ended && !terminated,
    isEnded: () => ended || terminated,
    ready: () => readyPromise,
    search: p => new Promise((res, rej) => {
      const ref = ++seq;
      const to = later(() => { pending.delete(ref); rej(new Error('fts search timeout')); }, timeoutMs);
      pending.set(ref, { resolve: res, to });
      w.postMessage({ cmd: 'search', ref, p });
    }),
    persist: async () => {
      const pr = waitCmd(['persisted', 'persistedPartial']);
      w.postMessage({ cmd: 'persist' });
      return pr;
    },
    terminate: async () => {
      if (terminated) return;
      terminated = true;
      ended = true;
      for (const t of [...timers]) clearT(t);
      try { await w.terminate(); } catch {}
    },
  };
}

async function runSoak(opts = {}, deps = {}) {
  const durationMs = parseDurationMs(opts);
  const sampleIntervalMs = Math.max(200, Number(opts.sampleIntervalMs) || 5000);
  const cycleIntervalMs = Math.max(100, Number(opts.cycleIntervalMs) || 2000);
  const logLinesPerCycle = Math.max(1, Number(opts.logLinesPerCycle) || 20);
  const ftsCheckEvery = Math.max(1, Number(opts.ftsCheckEveryCycles) || 5);

  const outDir = opts.outDir || opts.workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-soak-'));   /* 兼容 CLI --workdir 映射的 workDir */
  fs.mkdirSync(outDir, { recursive: true });
  const lockPath = path.join(outDir, 'soak.lock');
  let lockFd = null;
  try { lockFd = fs.openSync(lockPath, 'wx'); fs.writeSync(lockFd, String(process.pid)); }
  catch (e) { throw new Error(`soak lock exists (another instance running in ${outDir}?): ${e.message}`); }

  try {
  const logsDir = path.join(outDir, 'logs');
  const childDir = path.join(outDir, 'child');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(childDir, { recursive: true });
  const childScriptBase = `soak-http-child-${process.pid}-${Date.now()}.js`;
  const childScript = path.join(childDir, childScriptBase);
  fs.writeFileSync(childScript, [
    "const http = require('http');",
    'const port = Number(process.argv[2]);',
    "const tag = process.argv[3] || 'child';",
    "const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, tag, pid: process.pid })); });",
    "srv.listen(port, '127.0.0.1', () => { console.log('CHILD_READY ' + tag + ' ' + port); });",
    "setInterval(() => { console.log('heartbeat ' + tag + ' ' + Date.now()); }, 1000);",
    "process.on('SIGTERM', () => { try { srv.close(() => process.exit(0)); } catch { process.exit(0); } setTimeout(() => process.exit(0), 500).unref(); });",
  ].join('\n'), 'utf8');

  const reportPath = opts.reportPath || path.join(outDir, 'soak-report.json');
  const samplesFile = path.join(outDir, 'soak-samples.jsonl');
  const checkpointFile = path.join(outDir, 'soak-checkpoint.json');
  fs.writeFileSync(samplesFile, '', 'utf8');

  const portA = await getFreePort();
  let portB = await getFreePort();
  while (portB === portA) portB = await getFreePort();

  const svcIds = ['soak-svc-a', 'soak-svc-b'];
  const svcPorts = { 'soak-svc-a': portA, 'soak-svc-b': portB };
  const scriptQ = childScript.includes(' ') ? `"${childScript}"` : childScript;
  const db = {
    services: svcIds.map(id => ({
      id, name: id, path: childDir, host: 'local', type: 'generic', archived: false,
      dependsOn: [],
      commands: [{ id: 'cmd1', cmd: `node ${scriptQ} ${svcPorts[id]} ${id}`, enabled: true, exec: 'and', cmdType: 'generic' }],
      health: { type: 'none' }, autoRestart: { enabled: false }, env: [],
    })),
    terminals: [],
    settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true },
  };

  const startedAt = new Date().toISOString();
  const tStart = Date.now();
  const samples = [];
  const canaries = [];
  const timers = new Set();
  const trackedTimeout = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };

  let cyclesCompleted = 0, starts = 0, stops = 0, stopTimeouts = 0, stopErrors = 0, portRebindFailures = 0, portRebindOk = 0, launchFailures = 0;
  const targetCycles = Number.isFinite(Number(opts.targetCycles)) && Number(opts.targetCycles) > 0 ? Math.floor(Number(opts.targetCycles)) : 0;
  const loopWallCapMs = targetCycles > 0 ? Math.max(durationMs * 4, 120000) : durationMs;
  let wallCapExceeded = false;
  let portFreeWaitMaxMs = 0, maxStopWaitMs = 0, ftsPersistsOk = 0, ftsPersistPartial = 0, ftsPersistFailures = 0, ftsSearchChecksOk = 0, ftsSearchFailures = 0, ftsRestartRecoveryFailures = 0, ftsRestartTests = 0;
  let unexpectedChildErrors = 0, logLinesWritten = 0, logWriteFailures = 0;
  const minCyclesExpected = Number.isFinite(Number(opts.minCycles)) && Number(opts.minCycles) > 0 ? Math.floor(Number(opts.minCycles)) : 1;
  const errorsSample = [];
  const pushErr = msg => { if (errorsSample.length < 30) errorsSample.push(String(msg).slice(0, 300)); };

  let fts = null;
  let ftsQueue = [];
  const drainFtsQueue = () => {
    if (!fts || fts.isEnded()) return;
    const q = ftsQueue.splice(0, ftsQueue.length);
    for (const it of q) fts.w.postMessage({ cmd: 'insert', id: it.id, entry: it.entry });
  };
  const recordLog = (serviceId, stream, text) => {
    const entry = { text: String(text == null ? '' : text).slice(0, 3800), ts: Date.now(), stream: String(stream || 'stdout') };
    try { fs.appendFileSync(path.join(logsDir, serviceId + '.log'), JSON.stringify(entry) + '\n', 'utf8'); } catch (e) { logWriteFailures++; pushErr('log write: ' + e.message); }
    if (fts && !fts.isEnded()) {
      if (fts.isReady()) fts.w.postMessage({ cmd: 'insert', id: serviceId, entry });
      else ftsQueue.push({ id: serviceId, entry });
    }
  };

  const metricsPrev = new Map();
  const serviceChildren = [];
  const exitedChildren = new Set();
  const realSpawn = deps.spawnFn || spawn;
  const spawnFn = (cmd, args, sopts) => {
    const c = realSpawn(cmd, args, sopts);
    if (cmd !== 'taskkill') {
      serviceChildren.push(c);
      c.on('exit', () => exitedChildren.add(c));
      c.on('error', err => { unexpectedChildErrors++; pushErr(`child error ${cmd}: ${(err && err.message) || err}`); });
    }
    return c;
  };

  const procSvc = createProcessService({
    getDb: () => db, send: () => {}, t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    pushLog: recordLog, rotateIfNeeded: () => {}, sanitizeDeep: v => v, resolveEnvValue: v => String(v == null ? '' : v),
    whichSync: () => null, asQuote: s => `"${s}"`, ptyMod: null,
    vault: { key: null, blob: null, data: { secrets: {} } },
    recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true,
    cancelAutoRestart: () => {}, cancelAgentRestart: () => {}, maybeAutoRestart: () => {},
    startMetrics: () => {}, stopMetrics: () => {}, getMetricsPrev: () => metricsPrev, getMetricsHistory: () => new Map(),
    spawnFn, platform: process.platform, existsSync: fs.existsSync, homedir: () => os.homedir(), isQuitting: () => false,
  });

  let aborted = false;
  const onAbortSignal = () => { aborted = true; };
  process.on('SIGINT', onAbortSignal);
  process.on('SIGTERM', onAbortSignal);

  const startAndVerify = async id => {
    const lr = procSvc.launchServiceById(id);
    if (lr && lr.ok) starts++; else { launchFailures++; pushErr(`launch failed ${id}: ${lr && lr.error}`); return false; }
    const w = await waitHttpReady(svcPorts[id], 15000);
    if (!w.ok) { launchFailures++; pushErr(`http not ready ${id} port=${svcPorts[id]}`); return false; }
    return true;
  };

  try {
    fts = startFtsSession(logsDir);
    await fts.ready();
    drainFtsQueue();

    for (const id of svcIds) await startAndVerify(id);
    const tLoopStart = Date.now();   /* 稳态循环计时从初始服务就绪后开始，初始冷启动不消耗用户设定 soak 时长 */

    let lastSampleT = Date.now();
    let ftsRestartDone = false;
    const ftsRestartAtMs = Math.min(3500, Math.floor(durationMs * 0.45));

    while (!aborted) {
      if (targetCycles > 0) {
        if (cyclesCompleted >= targetCycles) break;
        if (Date.now() - tLoopStart >= loopWallCapMs) { wallCapExceeded = true; break; }
      } else if (Date.now() - tLoopStart >= durationMs) {
        break;
      }
      const cycleT0 = Date.now();
      const target = svcIds[cyclesCompleted % svcIds.length];

      /* Defender RTP 开启的干净 VM 高频启停尾部延迟可逼近 8s：单次预算用 API 上限 15000ms，但 stopTimeouts 门禁仍硬查 === 0 不放宽 */
      const sr = await procSvc.stopServiceByIdAsync(target, { timeoutMs: 15000, pollMs: 25 });
      if (sr && Number(sr.waitedMs) > maxStopWaitMs) maxStopWaitMs = Number(sr.waitedMs);
      stops++;
      if (sr && sr.timedOut) { stopTimeouts++; pushErr(`stop timeout on ${target}: waitedMs=${sr.waitedMs} exited=${sr.exited}`); }
      if (!sr || !sr.ok) stopErrors++;

      const rb = await waitPortBindable(svcPorts[target], 3000);
      if (rb.ok) { portRebindOk++; if (rb.waitedMs > portFreeWaitMaxMs) portFreeWaitMaxMs = rb.waitedMs; }
      else { portRebindFailures++; pushErr(`port not rebindable after stop: ${svcPorts[target]}`); }

      await startAndVerify(target);

      for (let j = 0; j < logLinesPerCycle; j++) {
        const token = `soakcanary${cyclesCompleted}x${j % 3}mark`;
        recordLog(svcIds[(cyclesCompleted + j) % svcIds.length], 'canary', `${token} heartbeat payload ${j}`);
      }
      canaries.push({ token: `soakcanary${cyclesCompleted}x0mark`, serviceId: svcIds[cyclesCompleted % svcIds.length] });
      logLinesWritten += logLinesPerCycle;
      while (canaries.length > 60) canaries.shift();
      cyclesCompleted++;

      if (cyclesCompleted % ftsCheckEvery === 0 && canaries.length) {
        try {
          const pr = await fts.persist();
          if (pr.cmd === 'persisted') ftsPersistsOk++;
          else { ftsPersistPartial++; }   /* persistedPartial 不计入干净成功数，由门禁按 >0 判失败 */
        } catch (e) { ftsPersistFailures++; pushErr('persist: ' + e.message); }
        for (const c of canaries.slice(-2)) {
          try {
            const r = await fts.search({ q: c.token, limit: 20 });
            if (r && r.ok && Array.isArray(r.results) && r.results.length >= 1) ftsSearchChecksOk++;
            else { ftsSearchFailures++; pushErr('canary not found: ' + c.token); }
          } catch (e) { ftsSearchFailures++; pushErr('search err: ' + e.message); }
        }
      }

      if (!ftsRestartDone && Date.now() - tLoopStart >= ftsRestartAtMs) {
        ftsRestartDone = true;
        try { await fts.persist(); } catch {}
        try { await fts.terminate(); } catch {}
        const newFts = startFtsSession(logsDir);
        fts = newFts;
        try {
          await newFts.ready();
          drainFtsQueue();
          ftsRestartTests++;
          for (const c of canaries.slice(-3, -1)) {
            try {
              const r = await newFts.search({ q: c.token, limit: 20 });
              if (r && r.ok && Array.isArray(r.results) && r.results.length >= 1) ftsSearchChecksOk++;
              else { ftsRestartRecoveryFailures++; pushErr('after fts restart missing canary ' + c.token); }
            } catch (e) { ftsRestartRecoveryFailures++; pushErr('after restart search err ' + e.message); }
          }
        } catch (e) { ftsRestartRecoveryFailures++; pushErr('fts restart failed: ' + e.message); }
      }

      if (Date.now() - lastSampleT >= sampleIntervalMs || cyclesCompleted === 1) {
        lastSampleT = Date.now();
        const mu = process.memoryUsage();
        const s = { t: Date.now(), rssMb: +(mu.rss / 1048576).toFixed(2), heapMb: +(mu.heapUsed / 1048576).toFixed(2), externalMb: +(mu.external / 1048576).toFixed(2), activeResources: process.getActiveResourcesInfo().length, runningCount: procSvc.running.size, cyclesCompleted };
        samples.push(s);
        try { fs.appendFileSync(samplesFile, JSON.stringify(s) + '\n', 'utf8'); } catch {}
        if (samples.length % 5 === 0) {
          try { fs.writeFileSync(checkpointFile + '.tmp', JSON.stringify({ updatedAt: new Date().toISOString(), cyclesCompleted, elapsedMs: Date.now() - tStart, samples: samples.length }), 'utf8'); fs.renameSync(checkpointFile + '.tmp', checkpointFile); } catch {}
        }
      }

      const remainMs = cycleIntervalMs - (Date.now() - cycleT0);
      if (remainMs > 0 && !aborted) await new Promise(r => trackedTimeout(r, remainMs));
    }

    // 收尾前强制做一次最终 FTS persist 与 canary 核对（确保短时跑也有持久化/检索证据）
    if (fts && !fts.isEnded()) {
      try {
        const pr = await fts.persist();
        if (pr.cmd === 'persisted') ftsPersistsOk++;
        else { ftsPersistPartial++; }
      } catch (e) { ftsPersistFailures++; pushErr('final persist: ' + e.message); }
      if (canaries.length) {
        const c = canaries[canaries.length - 1];
        try {
          const r = await fts.search({ q: c.token, limit: 20 });
          if (r && r.ok && Array.isArray(r.results) && r.results.length >= 1) ftsSearchChecksOk++;
          else { ftsSearchFailures++; pushErr('final canary missing: ' + c.token); }
        } catch (e) { ftsSearchFailures++; pushErr('final search: ' + e.message); }
      }
    }
  } finally {
    for (const t of [...timers]) clearTimeout(t);
    timers.clear();
    for (const id of [...procSvc.running.keys()]) {
      try { await procSvc.stopServiceByIdAsync(id, { timeoutMs: 15000, pollMs: 25 }); } catch (e) { pushErr('cleanup stop: ' + e.message); }
    }
    const aliveLeft = serviceChildren.filter(c => !exitedChildren.has(c));
    if (aliveLeft.length) {
      for (const c of aliveLeft) { try { procSvc.killTree(c.pid); } catch {} try { c.kill('SIGKILL'); } catch {} }
      const wt0 = Date.now();
      while (Date.now() - wt0 < 2000 && serviceChildren.some(c => !exitedChildren.has(c))) await new Promise(r => setTimeout(r, 50));
    }
    try { if (fts) await fts.terminate(); } catch {}
    process.off('SIGINT', onAbortSignal);
    process.off('SIGTERM', onAbortSignal);
  }

  const finishedAt = new Date().toISOString();
  const actualDurationMs = Date.now() - tStart;
  const mid = Math.floor(samples.length / 2);
  const mean = arr => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const rssFirstHalfMeanMb = +mean(samples.slice(0, Math.max(1, mid)).map(s => s.rssMb)).toFixed(2);
  const rssSecondHalfMeanMb = +mean(samples.slice(Math.max(1, mid)).map(s => s.rssMb)).toFixed(2);
  const rssGrowthMb = +(rssSecondHalfMeanMb - rssFirstHalfMeanMb).toFixed(2);
  const rssSlopeMbPerHour = +computeLinearSlopePerHour(samples.map(s => ({ t: s.t, v: s.rssMb }))).toFixed(2);
  const peakRssMb = +Math.max(0, ...samples.map(s => s.rssMb)).toFixed(2);

  const topSurviving = serviceChildren.filter(c => !exitedChildren.has(c)).length;
  let grandSurviving = 0, grandchildQueryErrors = 0;
  if (process.platform === 'win32') {
    try {
      const { execFileSync } = require('child_process');
      const ps = `$items = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${childScriptBase}') -and $_.ProcessId -ne $PID } | Select-Object -ExpandProperty ProcessId); $s = ConvertTo-Json -Compress -InputObject @($items); [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)))`;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
      /* [N210 R2-02] PowerShell 输出为 UTF-8 Base64，须先解码再 JSON.parse；失败计入 grandchildQueryErrors 硬门禁 fail-closed */
      if (out) {
        const decoded = Buffer.from(out.replace(/\s+/g, ''), 'base64').toString('utf8');
        const j = decoded.trim() ? JSON.parse(decoded) : null;
        const arr = j == null ? [] : (Array.isArray(j) ? j : [j]);
        grandSurviving = arr.filter(x => Number(x) > 0).length;
      }
    } catch (e) { grandchildQueryErrors++; pushErr('grandchild survivor query failed: ' + (e && e.message || e)); }
  }
  const survivingManagedCount = Math.max(topSurviving, grandSurviving);

  const rawMetrics = {
    durationMs: actualDurationMs, cyclesCompleted, minCyclesExpected, wallCapExceeded,
    starts, stops, stopTimeouts, stopErrors,
    portRebindOk, portRebindFailures, portFreeWaitMaxMs, maxStopWaitMs, launchFailures,
    logLinesWritten, logWriteFailures, ftsPersistsOk, ftsPersistPartial, ftsPersistFailures,
    ftsSearchChecksOk, ftsSearchFailures, ftsRestartTests, ftsRestartRecoveryFailures,
    unexpectedChildErrors,
    survivingManagedProcesses: survivingManagedCount, grandchildQueryErrors,
    rssFirstHalfMeanMb, rssSecondHalfMeanMb, rssGrowthMb, rssSlopeMbPerHour, peakRssMb,
    samplesCount: samples.length, errorsSample,
  };
  const report = buildReport(rawMetrics, {
    startedAt, finishedAt, aborted,
    mode: 'node-real-process-service-and-fts-worker',
    nodeVersion: process.version,
    host: { platform: process.platform, release: os.release(), arch: os.arch(), cpus: os.cpus().length, totalMemGb: +(os.totalmem() / (1073741824)).toFixed(2) },
    label: opts.label || '', avContext: opts.avContext || '',
    workDir: outDir, reportPath, samplesFile,
  });

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  if (opts.cleanup) { try { fs.rmSync(logsDir, { recursive: true, force: true }); fs.rmSync(childDir, { recursive: true, force: true }); } catch {} }
  return report;
  } finally {
    /* 外层锁清理独立于业务路径：任何 throw（含写报告 EISDIR/磁盘错误）或正常返回均释放 lockFd 并删除 soak.lock */
    try { if (lockFd !== null) fs.closeSync(lockFd); } catch {}
    lockFd = null;
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

async function mainCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const report = await runSoak(args);
  process.stdout.write(JSON.stringify({ ok: report.ok, durationMs: report.durationMs, cycles: report.cyclesCompleted, reasons: report.reasons, reportPath: report.reportPath }, null, 2) + '\n');
  process.exit(report.aborted ? 3 : (report.ok ? 0 : 1));
}

if (require.main === module) {
  mainCli().catch(e => {
    try { process.stderr.write('soak-harness fatal: ' + ((e && e.stack) || e) + '\n'); } catch {}
    process.exit(2);
  });
}

module.exports = {
  MIN_DURATION_MS, MAX_DURATION_MS,
  parseDurationMs, parseCliArgs, computeLinearSlopePerHour, evaluateSoakMetrics, buildReport,
  runSoak,
};
