/** RB07 聚焦修复回归测试：健康代次/重叠/资源清理、指标截断与 token 引用/procs/Map 查找、告警 for 窗口、
 *  LLM 流式空闲超时、SIEM 复合键/引号脱敏与 UDP error、前端健康推送去重合并。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');

const { createHealthService } = require('../../scripts/health-service.js');
const { createDataService } = require('../../scripts/data-service.js');
const { createMetricsService } = require('../../scripts/metrics-service.js');
const { createAlertService } = require('../../scripts/alert-service.js');
const { normalizeAlert } = require('../../scripts/alert-lib.js');
const { createAnalysisService } = require('../../scripts/analysis-service.js');
const { redactSiemDetail, createUdpSender } = require('../../scripts/siem-lib.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const flushMicro = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function mkDataDeps(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb07-data-'));
  const maps = {};
  for (const k of ['running', 'logBuf', 'logWriteQ', 'logWriteDepth', 'errClusters', 'clusterDirty', 'llmSessions',
    'healthState', 'healthTimers', 'healthTimeouts', 'healthGen', 'healthHistory', 'alertState', 'urlState',
    'urlTail', 'lastMetrics', 'metricsHistory', 'exiting', 'metricsPrev']) maps[k] = new Map();
  const db = { services: [], profiles: [], workspaces: [], terminals: [], lastRunning: [], templates: [], settings: { alerts: [], lan: {} } };
  const deps = {
    getDb: () => db, saveDb: () => {}, hasCycle: () => false, t: k => k, auditLog: () => {},
    app: { getPath: () => tmp, getVersion: () => '0.0.0' }, getPlugins: () => [], BUILTIN_TEMPLATES: [],
    lanHttpsFingerprint: () => '', healthState: maps.healthState, fts: { ready: false, fatal: false },
    vault: { data: { secrets: {} } }, running: maps.running, urlState: maps.urlState, ptyMod: null,
    logBuf: maps.logBuf, logWriteQ: maps.logWriteQ, logWriteDepth: maps.logWriteDepth,
    logBatcher: { discard: () => {} }, errClusters: maps.errClusters, clusterDirty: maps.clusterDirty,
    llmSessions: maps.llmSessions, healthTimers: maps.healthTimers, healthTimeouts: maps.healthTimeouts,
    healthGen: maps.healthGen, healthHistory: maps.healthHistory, cancelAutoRestart: () => {},
    alertState: maps.alertState, urlTail: maps.urlTail, lastMetrics: maps.lastMetrics,
    metricsHistory: maps.metricsHistory, metrics: { prev: maps.metricsPrev }, exiting: maps.exiting,
    stopServiceById: () => {}, launchServiceById: () => ({ ok: true }), killTree: () => {}, broadcastStatus: () => {},
    whichSync: () => null, analysisDir: () => tmp, logsDir: () => tmp,
  };
  return { deps: Object.assign(deps, overrides), db, maps, tmp };
}

/* ---------- UC-024：删除服务递增 healthGen，旧在途探针不误停同 ID 新实例 ---------- */
test('UC-024 删除并同 ID 重建后旧在途探针超时返回不污染新代次/不停新服务', async () => {
  let now = 0;
  const stopped = [];
  const running = new Map([['svc-a', { pid: 111 }]]);
  let pendingResolve = null;
  const fetchFn = () => new Promise(r => { pendingResolve = r; });
  const svcDef = { id: 'svc-a', name: 'svc-a', type: 'generic', health: { type: 'http', port: 18080, path: '/', interval: 2, timeout: 10 } };
  const intervals = new Map(), timeouts = new Map();
  let seq = 0;
  const health = createHealthService({
    send: () => {}, getService: () => svcDef, getPlugins: () => [], pluginCall: async () => false,
    isRunning: id => running.has(id), isQuitting: () => false, t: k => k,
    ensureClusters: () => {}, pushLog: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    proposeAction: async () => ({}), stopServiceById: id => stopped.push(id), launchServiceById: () => ({ ok: true }),
    fetchFn, nowFn: () => now,
    setIntervalFn: fn => { const h = { id: ++seq, fn }; intervals.set(h.id, h); return h; },
    clearIntervalFn: h => { if (h) intervals.delete(h.id); },
    setTimeoutFn: fn => { const h = { id: ++seq, fn }; timeouts.set(h.id, h); return h; },
    clearTimeoutFn: h => { if (h) timeouts.delete(h.id); },
  });
  health.startHealth('svc-a');
  const oldGen = health.healthGen.get('svc-a');
  const firstTick = health.healthTimeouts.get('svc-a').fn();
  await flushMicro();
  assert.equal(typeof pendingResolve, 'function', '旧探针已发出并挂起');

  const d = mkDataDeps({
    healthGen: health.healthGen, healthTimers: health.healthTimers, healthTimeouts: health.healthTimeouts,
    healthState: health.healthState, healthHistory: health.healthHistory, running,
  });
  d.maps.healthTimers.set('svc-a', [...intervals.values()][0] || {});
  d.maps.healthTimeouts.set('svc-a', {});
  createDataService(d.deps).releaseServiceResources('svc-a');
  assert.ok(health.healthGen.get('svc-a') > oldGen, '删除后 healthGen 保留并递增');

  /* 同 ID 新实例启动 */
  running.set('svc-a', { pid: 222 });
  health.startHealth('svc-a');
  const newGen = health.healthGen.get('svc-a');
  assert.notEqual(newGen, oldGen, '新实例代次绝不与旧实例碰撞');

  /* 旧探针超时后迟到 false 返回，时间已超过旧实例 timeout */
  now = 20000;
  pendingResolve({ ok: false });
  await firstTick;
  await flushMicro();

  assert.deepEqual(stopped, [], '旧实例超时回调不得 stopServiceById 新实例');
  assert.notEqual(health.healthState.get('svc-a'), 'timeout', '旧探针超时不得把新实例健康状态写成 timeout');
  health.stopHealth('svc-a');
});

/* ---------- UC-026：注入 clear 函数、清理回调数组、alertState 规则键清理 ---------- */
test('UC-026 releaseServiceResources 调用注入 clear 函数/清理回调并精准清理对应规则 alertState', () => {
  const handleI = { fake: 'interval-handle' }, handleT = { fake: 'timeout-handle' };
  const clearedI = [], clearedT = [], cbCalls = [];
  const d = mkDataDeps();
  d.maps.healthTimers.set('s1', handleI);
  d.maps.healthTimeouts.set('s1', handleT);
  d.maps.healthGen.set('s1', 7);
  d.maps.alertState.set('rule-s1', { active: true });
  d.maps.alertState.set('rule-s2', { active: true });
  d.maps.alertState.set('rule-all', { active: true });
  d.db.settings.alerts = [
    { id: 'rule-s1', serviceId: 's1' },
    { id: 'rule-s2', serviceId: 's2' },
    { id: 'rule-all', serviceId: '*' },
  ];
  const serviceCleanupHandlers = [
    id => cbCalls.push(['a', id]),
    () => { throw new Error('boom in one domain'); },
    id => cbCalls.push(['b', id]),
  ];
  const svc = createDataService(Object.assign(d.deps, {
    clearIntervalFn: h => { clearedI.push(h); },
    clearTimeoutFn: h => { clearedT.push(h); },
    serviceCleanupHandlers,
  }));
  svc.releaseServiceResources('s1');
  assert.deepEqual(clearedI, [handleI], '用注入 clearIntervalFn 而非全局 clearInterval');
  assert.deepEqual(clearedT, [handleT], '用注入 clearTimeoutFn 而非全局 clearTimeout');
  assert.deepEqual(cbCalls, [['a', 's1'], ['b', 's1']], '外部清理回调逐个执行且异常隔离');
  assert.equal(d.maps.alertState.has('rule-s1'), false, '本服务专属规则状态已清');
  assert.equal(d.maps.alertState.has('rule-s2'), true, '其它服务规则状态不误删');
  assert.equal(d.maps.alertState.has('rule-all'), true, '通配规则状态不误删');
  assert.equal(d.maps.healthGen.get('s1'), 8, 'healthGen 单调递增而非删除');

  const mainSrc = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  assert.ok((mainSrc.match(/registerServiceCleanup\(/g) || []).length >= 2, 'main.js 向清理注册表注册领域清理回调');
});

/* ---------- UC-025：慢探针在途去重，不并发重叠，完成后正常再探 ---------- */
test('UC-025 慢探针未完成期间 interval/timeout tick 跳过且并发活跃探针不超过 1', async () => {
  let active = 0, maxActive = 0;
  const pending = [];
  let intCb = null, firstCb = null;
  const health = createHealthService({
    send: () => {}, getService: () => ({ id: 's1', name: 's1', health: { type: 'http', port: 18081, interval: 2, timeout: 60 } }),
    getPlugins: () => [], pluginCall: async () => false, isRunning: () => true, isQuitting: () => false,
    t: k => k, ensureClusters: () => {}, pushLog: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    proposeAction: async () => ({}), stopServiceById: () => {}, launchServiceById: () => ({ ok: true }),
    fetchFn: () => new Promise(r => { active++; maxActive = Math.max(maxActive, active); pending.push(v => { active--; r(v); }); }),
    setIntervalFn: fn => { intCb = fn; return { h: 'i' }; },
    clearIntervalFn: () => {},
    setTimeoutFn: fn => { firstCb = fn; return { h: 't' }; },
    clearTimeoutFn: () => {},
  });
  health.startHealth('s1');
  const p1 = firstCb();
  const p2 = intCb();
  const p3 = intCb();
  await flushMicro();
  assert.equal(pending.length, 1, '在途探针未结束时不再并发发起新探针');
  assert.equal(maxActive, 1);
  pending[0]({ ok: false });
  await Promise.all([p1, p2, p3]);
  const p4 = intCb();
  await flushMicro();
  assert.equal(pending.length, 2, '前一次探针完成后下一 tick 正常发起');
  pending[1]({ ok: false });
  await p4;
  health.stopHealth('s1');
});

/* ---------- UC-027 + UC-104：历史含 procs 且采样用 Map 而非循环内 find ---------- */
test('UC-027/UC-104 metricsHistory 保留 procs 且采样不做循环内 Array.find', async () => {
  const MB = 1048576;
  const db = { services: Array.from({ length: 2000 }, (_, i) => ({ id: 'svc' + i, name: 'n' + i, host: 'local' })), settings: {} };
  let findCalls = 0;
  const proxied = new Proxy(db.services, { get(t, prop, r) { if (prop === 'find') findCalls++; return Reflect.get(t, prop, r); } });
  db.services = proxied;
  const running = new Map([['svc0', { pid: 100 }], ['svc5', { pid: 200 }]]);
  const metrics = createMetricsService({
    getDb: () => db, running, hasWindow: () => true, SMOKE: false,
    send: () => {}, evalThresholdAlerts: () => {}, now: (() => { let c = 10000; return () => (c += 5000); })(),
    snapshotProcesses: async () => new Map([
      [100, { ppid: 0, mem: 10 * MB, cpuSecs: 5 }], [101, { ppid: 100, mem: 5 * MB, cpuSecs: 1 }],
      [200, { ppid: 0, mem: 2 * MB, cpuSecs: 2 }],
    ]),
  });
  await metrics.sampleMetrics();
  await metrics.sampleMetrics();
  const hist = metrics.metricsHistory.get('svc0');
  assert.equal(hist.length, 2);
  assert.equal(hist[0].procs, 2, '历史样本含 procs 字段');
  assert.equal(hist[1].procs, 2);
  assert.equal(findCalls, 0, '采样循环不调用 db.services.find');
});

/* ---------- UC-029：>64KB CIM 分块完整解析（含跨块多字节字符）+ 损坏 JSON 不清空指标 ---------- */
test('UC-029 >64KB CIM JSON 跨 chunk 多字节完整解析；损坏 JSON 告警且不清空现有指标', async () => {
  const cp = require('node:child_process');
  const origSpawn = cp.spawn;
  let nextOutput = Buffer.alloc(0);
  cp.spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    const full = nextOutput;
    setTimeout(() => {
      for (let off = 0; off < full.length; off += 7001) {
        child.stdout.emit('data', full.subarray(off, Math.min(full.length, off + 7001)));
      }
      child.emit('close', 0);
    }, 5);
    return child;
  };
  const reloadMetrics = () => {
    delete require.cache[require.resolve('../../scripts/metrics-service.js')];
    return require('../../scripts/metrics-service.js').createMetricsService;
  };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const rows = Array.from({ length: 700 }, (_, i) => ({
      ProcessId: 1000 + i, ParentProcessId: i ? 1000 : 0, WorkingSetSize: (10 + i) * 1048576,
      UserModeTime: i * 1000000, KernelModeTime: 500000, Name: `进程-${i}-中文备注字段填充`.repeat(2),
    }));
    const json = JSON.stringify(rows);
    assert.ok(Buffer.byteLength(json, 'utf8') > 70000, `测试载荷 >64KB（实际 ${Buffer.byteLength(json, 'utf8')}）`);
    nextOutput = Buffer.from(json, 'utf8');
    const createM = reloadMetrics();
    const running = new Map([['s1', { pid: 1000 }]]);
    const svc = createM({
      getDb: () => ({ services: [{ id: 's1', host: 'local' }], settings: {} }),
      running, hasWindow: () => true, SMOKE: false, send: () => {}, evalThresholdAlerts: () => {},
      platform: 'win32',
    });
    const snap = await svc.snapshotProcesses();
    assert.ok(snap instanceof Map, '大快照解析为 Map 而非 null');
    assert.equal(snap.size, 700, '700 个进程全部解析');

    /* 损坏 JSON：不清空已运行服务的 lastMetrics 与历史 */
    svc.lastMetrics.set('s1', { cpu: 12, mem: 20, procs: 3 });
    svc.metricsHistory.set('s1', [{ t: 1, cpu: 12, mem: 20, procs: 3 }]);
    nextOutput = Buffer.from(json.slice(0, 40000), 'utf8');   /* 半截截断/损坏 JSON */
    await svc.sampleMetrics();
    assert.deepEqual(svc.lastMetrics.get('s1'), { cpu: 12, mem: 20, procs: 3 });
    assert.equal(svc.metricsHistory.get('s1').length, 1);
    assert.ok(warns.some(w => /metrics/i.test(w)), '损坏/无效快照输出至少告警一次');
  } finally {
    cp.spawn = origSpawn;
    console.warn = origWarn;
    delete require.cache[require.resolve('../../scripts/metrics-service.js')];
  }
});

/* ---------- UC-013 metrics：token 引用经 resolveEnvValue 解析，空解析 fail-closed ---------- */
test('UC-013 /metrics Bearer 校验使用 resolveEnvValue 解析后的 secret 且拒绝字面量引用', async () => {
  const freePort = await new Promise(resolve => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  let secretVal = 's3cret';
  const db = { services: [], settings: { metrics: { enabled: true, port: freePort, bind: '127.0.0.1', token: '${SECRET:metrics.token}' } } };
  const svc = createMetricsService({
    getDb: () => db,
    running: new Map(), hasWindow: () => true, SMOKE: false, send: () => {}, evalThresholdAlerts: () => {},
    resolveEnvValue: () => secretVal,
  });
  await svc.startMetricsServer();
  try {
    const reqStatus = headers => new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: freePort, path: '/metrics', headers }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
    });
    assert.equal(await reqStatus({ authorization: 'Bearer s3cret' }), 200, '真实 secret 200');
    assert.equal(await reqStatus({ authorization: 'Bearer ${SECRET:metrics.token}' }), 403, '字面量引用 403');
    secretVal = '';   /* 模拟保险库锁定解析为空 */
    assert.equal(await reqStatus({ authorization: 'Bearer s3cret' }), 403, '解析为空 fail-closed');
  } finally {
    db.settings.metrics.enabled = false;
    await svc.startMetricsServer();
  }
});

/* ---------- UC-028：告警 for 持续窗口在 5s/10s/15s 自适应采样间隔下按真实时长触发 ---------- */
test('UC-028 for 30s 在 5s/10s/15s 间隔下触发时间均在 [30, 30+interval] 且抖动不误触', () => {
  const BASE = 1000000;   /* 起始时钟远离 lastFire=0，避免默认 cooldown 从 0 起算抑制首次触发 */
  for (const intervalMs of [5000, 10000, 15000]) {
    let clock = BASE;
    const metricsHistory = new Map([['s1', []]]);
    const db = { services: [{ id: 's1', name: 'svc1' }], settings: { alerts: [normalizeAlert({ id: 'a1', name: 'hi', expr: 'cpu > 80 for 30s', serviceId: 's1' })], federation: {} }, alertHistory: [] };
    const svc = createAlertService({
      getDb: () => db, saveDb: () => {}, auditLog: () => {}, t: k => k, pushLog: () => {},
      errClusters: new Map(), ensureClusters: () => new Map(), isRunning: () => true, runningIds: () => ['s1'],
      getMetricsHistory: () => metricsHistory, getLastMetrics: () => new Map(), healthHistory: new Map(),
      running: new Map([['s1', {}]]), sendWebhook: () => {}, isQuitting: () => false,
      stopServiceById: () => {}, launchServiceById: () => ({ ok: true }),
      now: () => clock, getMetricsInterval: () => intervalMs,
    });
    const intervalSec = intervalMs / 1000;
    let firstFireSec = null;
    for (let t = 0; t <= 150; t += intervalSec) {
      clock = BASE + t * 1000;
      metricsHistory.set('s1', [...metricsHistory.get('s1'), { t: clock, cpu: 90, mem: 10 }]);
      svc.evalThresholdAlerts();
      if (svc.alertState.get('a1').active && firstFireSec === null) firstFireSec = t;
    }
    assert.ok(firstFireSec !== null && firstFireSec >= 30 && firstFireSec <= 30 + intervalSec,
      `interval=${intervalSec}s 首次触发 t=${firstFireSec}s 应在 [30, ${30 + intervalSec}]`);

    /* 中途抖动：不足 30s 高负载后回落不触发 */
    const mh2 = new Map([['s1', []]]);
    let clock2 = BASE;
    const svc2 = createAlertService({
      getDb: () => ({ services: [{ id: 's1', name: 'svc1' }], settings: { alerts: [normalizeAlert({ id: 'a2', name: 'hi', expr: 'cpu > 80 for 30s', serviceId: 's1' })] }, alertHistory: [] }),
      saveDb: () => {}, auditLog: () => {}, t: k => k, pushLog: () => {}, errClusters: new Map(), ensureClusters: () => new Map(),
      isRunning: () => true, runningIds: () => ['s1'], getMetricsHistory: () => mh2, getLastMetrics: () => new Map(),
      healthHistory: new Map(), running: new Map([['s1', {}]]), sendWebhook: () => {}, isQuitting: () => false,
      stopServiceById: () => {}, launchServiceById: () => ({ ok: true }), now: () => clock2, getMetricsInterval: () => intervalMs,
    });
    let fired = false;
    for (let t = 0; t <= 90; t += intervalSec) {
      clock2 = BASE + t * 1000;
      const cpu = (t >= 10 && t < 10 + 20) ? 95 : 10;   /* 高负载持续 20s 即中断 */
      mh2.set('s1', [...mh2.get('s1'), { t: clock2, cpu, mem: 10 }]);
      svc2.evalThresholdAlerts();
      if (svc2.alertState.get('a2').active) fired = true;
    }
    assert.equal(fired, false, `interval=${intervalSec}s 仅持续 20s 的中途抖动不触发 for 30s`);
  }
});

/* ---------- UC-069：LLM 流式响应体空闲超时与逐 chunk 重置 ---------- */
test('UC-069 LLM SSE 先吐一块后永久挂起在注入小超时内失败；持续小间隔 chunk 不误超时', async () => {
  const mkSvc = (readerImpl, extra = {}) => createAnalysisService(Object.assign({
    getDb: () => ({ services: [{ id: 's1', name: 'svc1', commands: [] }], settings: { llm: { endpoint: 'https://llm.example/v1', apiKey: 'test-key', stream: true } } }),
    ensureClusters: () => new Map(), logBuf: new Map(), stripAnsi: s => s, redactText: s => s, sanitizeDeep: x => x,
    isValidServiceId: () => true, t: k => k, resolveEnvValue: v => v, outboundOk: () => true,
    extractLsmAction: () => null, proposeAction: async () => ({}), send: () => {}, writeJsonAtomic: async () => {},
    analysisDir: () => os.tmpdir(),
    fetchFn: async () => ({ ok: true, headers: { get: () => 'text/event-stream' }, body: { getReader: () => readerImpl } }),
  }, extra));

  const enc = new TextEncoder();
  let firstRead = true;
  const hangingReader = {
    read: () => {
      if (firstRead) { firstRead = false; return Promise.resolve({ done: false, value: enc.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n') }); }
      return new Promise(() => {});
    },
    cancel: () => Promise.resolve(),
  };
  const h1 = mkSvc(hangingReader, { llmStreamTimeoutMs: 100 });
  const t0 = Date.now();
  const r1 = await Promise.race([h1.llmChat({ serviceId: 's1' }), sleep(600).then(() => 'STILL_PENDING')]);
  const elapsed = Date.now() - t0;
  assert.notEqual(r1, 'STILL_PENDING', 'SSE 流挂起后 llmChat 在超时内 settle 而非永久 pending');
  assert.equal(r1.ok, false);
  assert.equal(r1.error, 'llm.errTimeout');
  assert.ok(elapsed < 450, `超时收敛耗时合理（${elapsed}ms）`);

  /* 活跃流：每 50ms 一块，总时长 > idle 超时也不被误杀 */
  const deltas = ['a', 'b', 'c', 'd'];
  let idx = 0;
  const activeReader = {
    read: async () => {
      if (idx >= deltas.length) return { done: true };
      await sleep(50);
      const d = deltas[idx++];
      return { done: false, value: enc.encode(`data: {"choices":[{"delta":{"content":"${d}"}}]}\n\n`) };
    },
    cancel: () => Promise.resolve(),
  };
  const h2 = mkSvc(activeReader, { llmStreamTimeoutMs: 100 });
  const r2 = await h2.llmChat({ serviceId: 's1' });
  assert.deepEqual(r2, { ok: true, text: 'abcd', streamed: true }, '每次收到 chunk 重置空闲计时器');
});

/* ---------- UC-046/047：SIEM 复合键与单双引号值脱敏 ---------- */
test('UC-046/047 SIEM 结构化复合敏感键与字符串引号值统一脱敏、普通字段不误伤', () => {
  const obj = {
    access_token: 'tok_A', auth_token: 'tok_B', refresh_token: 'tok_C', session_token: 'tok_D',
    client_secret: 'sec_A', api_secret: 'sec_B', aws_secret_access_key: 'key_A', secret_access_key: 'key_B',
    password: 'pw_A', private_key: 'pk_A', apiKey: 'ak_A',
    username: 'alice', count: 42, tokenCount: 7,
  };
  const s = redactSiemDetail(obj, 2000);
  for (const v of ['tok_A', 'tok_B', 'tok_C', 'tok_D', 'sec_A', 'sec_B', 'key_A', 'key_B', 'pw_A', 'pk_A', 'ak_A']) {
    assert.ok(!s.includes(v), `秘密 ${v} 不得外发: ${s}`);
  }
  assert.ok(s.includes('alice') && s.includes('42') && s.includes('7'), '普通字段保留');

  const cases = [
    ['password="abc def" next=1', 'password="***"', 'abc def'],
    ["token='xyz abc' next=1", "token='***'", 'xyz abc'],
    ['token: abc123', 'token: ***', 'abc123'],
    ['{"token":"abc"}', '"token":"***"', 'abc'],
    ['access_token="tok sec" client_secret="cs val"', 'client_secret="***"', 'tok sec'],
  ];
  for (const [input, expectPart, secret] of cases) {
    const out = redactSiemDetail(input, 500);
    assert.ok(out.includes(expectPart), `${input} -> ${out} 应含 ${expectPart}`);
    assert.ok(!out.includes(secret), `${input} -> ${out} 不含原文 ${secret}`);
  }
  assert.equal(redactSiemDetail('password="abc def"', 500), 'password="***"');
});

/* ---------- UC-048：UDP error 监听安全 settle 且 close 一次 ---------- */
test('UC-048 createUdpSender 监听 socket error 并 resolve(false)，close 仅一次且不抛未捕获异常', async () => {
  const makeFakeDgram = behavior => {
    const state = { closeCount: 0, sock: null };
    const dgramMod = {
      createSocket: () => {
        const s = new EventEmitter();
        s.close = () => { state.closeCount++; };
        s.send = (buf, off, len, port, host, cb) => behavior(s, cb);
        state.sock = s;
        return s;
      },
    };
    return { dgramMod, state };
  };

  const f1 = makeFakeDgram((s) => { s.sendAsync = true; });
  const p1 = createUdpSender(f1.dgramMod)('hello', '127.0.0.1', 514);
  let emitThrew = false;
  try { f1.state.sock.emit('error', new Error('ECONNREFUSED')); } catch { emitThrew = true; }
  const r1 = await Promise.race([p1, sleep(200).then(() => 'PENDING')]);
  assert.equal(emitThrew, false, 'socket error 事件有监听者不抛出');
  assert.equal(r1, false, 'error 时 resolve false');
  assert.equal(f1.state.closeCount, 1, 'error 时 close 恰好一次');

  /* error 后迟到 send 回调再触发 error：不二次 close/resolve，也不抛未捕获异常 */
  let lateThrew = false;
  try { f1.state.sock.emit('error', new Error('late')); } catch { lateThrew = true; }
  assert.equal(lateThrew, false);
  assert.equal(f1.state.closeCount, 1);

  const f2 = makeFakeDgram((s, cb) => setTimeout(() => cb(null), 5));
  assert.equal(await createUdpSender(f2.dgramMod)('ok', '127.0.0.1', 514), true);
  assert.equal(f2.state.closeCount, 1);
});

/* ---------- UC-073：前端健康推送浅比较去重 + 50ms 合并 ---------- */
async function importWithStubs(rel, stubs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb07-fe-'));
  let src = fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
  let idx = 0;
  for (const [spec, content] of Object.entries(stubs)) {
    const fileName = `stub-${idx++}.mjs`;
    src = src.split(`from '${spec}'`).join(`from './${fileName}'`);
    fs.writeFileSync(path.join(tmp, fileName), content, 'utf8');
  }
  const copyPath = path.join(tmp, 'app-subscriptions-copy.mjs');
  fs.writeFileSync(copyPath, src, 'utf8');
  const mod = await import(pathToFileURL(copyPath).href);
  return { mod, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('UC-073 前端 onHealth 浅比较去重并合并连续变化推送，非 services/depgraph 视图不 render', async () => {
  const handlers = {};
  const state = { view: 'services', running: {}, metrics: {}, health: {}, settings: {}, services: [], urls: {} };
  let renders = 0;
  globalThis.__rb07Api = {
    onStatus: fn => { handlers.status = fn; }, onLogBatch: fn => { handlers.logBatch = fn; },
    onUrl: fn => { handlers.url = fn; }, onHealth: fn => { handlers.health = fn; },
    onMetrics: fn => { handlers.metrics = fn; }, onPtyData: fn => { handlers.pty = fn; },
    onUpdate: fn => { handlers.update = fn; },
  };
  globalThis.__rb07State = state;
  globalThis.__rb07Render = () => { renders++; };
  const { mod, cleanup } = await importWithStubs('src/js/app-subscriptions.js', {
    './ui.js': 'export const api = globalThis.__rb07Api; export const toast = () => {}; export const esc = s => String(s);',
    './i18n.js': 'export const t = k => k;',
    './store.js': 'export const state = globalThis.__rb07State;',
    './components/logPanel.js': 'export const refreshLogTabs=()=>{}, appendLogEntry=()=>{}, appendLogEntries=()=>{}, appendPtyData=()=>{}, invalidateLocalLogs=()=>{};',
    './views/fed.js': 'export const setFedResults=()=>{};',
    './views/services.js': 'export const runInfoHtml=()=>"";',
  });
  const origMatchMedia = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ addEventListener: () => {} });
  try {
    mod.subscribeEvents({ doRender: () => {}, renderContent: () => globalThis.__rb07Render(), applyTheme: () => {} });
    assert.equal(typeof handlers.health, 'function');
    for (const v of ['probing', 'ready', 'off', 'timeout', 'ready']) handlers.health({ s1: v });
    assert.equal(renders, 0, '50ms 窗口内合并，不立即同步整页 render');
    await sleep(100);
    assert.equal(renders, 1, '连续 5 次变化推送合并为 1 次 render');
    assert.deepEqual(state.health, { s1: 'ready' });

    handlers.health({ s1: 'ready' });
    await sleep(100);
    assert.equal(renders, 1, '与当前相同数据不重复触发 render');

    handlers.health({ s1: 'off', s2: 'ready' });
    handlers.health({ s1: 'off', s2: 'ready' });
    await sleep(100);
    assert.equal(renders, 2, '窗口内变化 + 重复合并后再触发 1 次');

    state.view = 'settings';
    handlers.health({ s1: 'probing' });
    await sleep(100);
    assert.equal(renders, 2, '非 services/depgraph 视图不触发 renderContent');
    assert.equal(state.health.s1, 'probing', 'state.health 仍同步最新值');
  } finally {
    if (origMatchMedia) globalThis.matchMedia = origMatchMedia; else delete globalThis.matchMedia;
    delete globalThis.__rb07Api; delete globalThis.__rb07State; delete globalThis.__rb07Render;
    cleanup();
  }
});
