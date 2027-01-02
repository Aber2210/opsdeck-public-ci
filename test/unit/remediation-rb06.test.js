/** RB06 聚焦修复回归测试：UC-004 / UC-019 / UC-022 / UC-023 / UC-066 / UC-070 / UC-065 / UC-096 / UC-067 / UC-068 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createProcessService, validateSshTarget } = require('../../scripts/process-service.js');
const { buildScript } = require('../../scripts/build-script-lib.js');
const { createTerminalService } = require('../../scripts/terminal-service.js');
const { createHealthService } = require('../../scripts/health-service.js');
const { createLanService } = require('../../scripts/lan-service.js');
const { createMetricsService } = require('../../scripts/metrics-service.js');
const { createRestService } = require('../../scripts/rest-service.js');
const { closeHttpServer, listenHttp } = require('../../scripts/http-lifecycle-lib.js');

function mkChild(pid) {
  const c = new EventEmitter();
  c.pid = pid;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.killed = false;
  c.unrefed = 0;
  c.kill = () => { c.killed = true; };
  c.unref = () => { c.unrefed++; };
  return c;
}

function mkProcess(opts = {}) {
  const db = {
    services: opts.services || [],
    terminals: opts.terminals || [],
    settings: Object.assign({ launchMode: 'embedded', stopEmbeddedOnQuit: true }, opts.settings || {}),
  };
  const state = { pid: 1000, spawned: [], logs: [], launches: [], exits: [], healthStart: [], healthStop: [] };
  const spawnFn = (cmd, args, o) => {
    if (opts.onSpawn) { const r = opts.onSpawn(cmd, args, o); if (r) return r; }
    const c = mkChild(state.pid++);
    state.spawned.push({ cmd, args, opts: o, child: c });
    return c;
  };
  const deps = {
    getDb: () => db,
    send: () => {},
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    pushLog: (id, stream, text) => state.logs.push([id, stream, text]),
    rotateIfNeeded: () => {},
    resolveEnvValue: v => String(v == null ? '' : v),
    whichSync: () => null,
    asQuote: s => `"${s}"`,
    ptyMod: opts.ptyMod || null,
    vault: { key: null, data: { secrets: {} } },
    recordLaunch: id => { state.launches.push(id); },
    recordExit: (...a) => state.exits.push(a),
    notifyEvent: () => {},
    evalEventAlerts: opts.evalEventAlerts || (() => {}),
    startHealth: (id) => { state.healthStart.push(id); if (opts.onStartHealth) opts.onStartHealth(id); },
    stopHealth: (id) => { state.healthStop.push(id); if (opts.onStopHealth) opts.onStopHealth(id); },
    waitReady: async () => true,
    cancelAutoRestart: opts.cancelAutoRestart || (() => {}),
    maybeAutoRestart: opts.maybeAutoRestart || (() => {}),
    startMetrics: () => {},
    stopMetrics: () => {},
    getMetricsPrev: () => state.prev || (state.prev = new Map()),
    getMetricsHistory: () => state.hist || (state.hist = new Map()),
    spawnFn,
    platform: opts.platform || 'linux',
    existsSync: opts.existsSync || (() => false),
    homedir: () => '/home/u',
    cancelAgentRestart: opts.cancelAgentRestart || null,
    isQuitting: () => false,
  };
  if (opts.extraDeps) Object.assign(deps, typeof opts.extraDeps === 'function' ? opts.extraDeps(opts) : opts.extraDeps);
  const svc = createProcessService(deps);
  return { svc, db, state, spawnFn };
}

const svcBase = (extra = {}) => Object.assign({
  id: 's1', name: 'S1', path: '/tmp', type: 'generic', host: 'local', env: [],
  commands: [{ id: 'c1', cmd: 'echo hi', enabled: true, exec: 'and' }],
}, extra);

function makeFakeTimers() {
  let now = 1000000, seq = 1;
  const timers = new Map();
  const add = (fn, ms, interval, args) => {
    const msN = Number(ms) || 0;
    const h = { id: seq++, fn, ms: msN, interval: !!interval, args, at: now + msN };
    timers.set(h.id, h);
    return h;
  };
  return {
    setTimeoutFn: (fn, ms, ...args) => add(fn, ms, false, args),
    clearTimeoutFn: h => { if (h) timers.delete(h.id); },
    setIntervalFn: (fn, ms, ...args) => add(fn, ms, true, args),
    clearIntervalFn: h => { if (h) timers.delete(h.id); },
    advance(ms) {
      const target = now + ms;
      let guard = 0;
      while (guard++ < 2000) {
        let next = null;
        for (const h of timers.values()) if (h.at <= target && (!next || h.at < next.at)) next = h;
        if (!next) break;
        now = next.at;
        if (next.interval) next.at = now + Math.max(1, next.ms); else timers.delete(next.id);
        next.fn(...next.args);
      }
      now = target;
    },
    pendingCount: () => timers.size,
  };
}

function mkWiredPsHs({ withHealth = true, onEvalAlerts = null } = {}) {
  const service = svcBase({
    health: withHealth ? { type: 'http', url: 'http://127.0.0.1:1', interval: 5, timeout: 60 } : { type: 'none' },
    autoRestart: { enabled: true, maxRetries: 3, backoffSec: 1 },
  });
  const db = { services: [service], terminals: [], settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true } };
  const ft = makeFakeTimers();
  const stats = { launches: 0, pids: [], procs: [] };
  let ps = null, hs = null;
  const healthDeps = {
    getService: id => (id === 's1' ? service : null),
    getPlugins: () => [], pluginCall: async () => ({}),
    isRunning: id => ps.running.has(id), isQuitting: () => false, t: k => k,
    ensureClusters: () => {}, pushLog: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    proposeAction: async () => ({}), send: () => {},
    setTimeoutFn: ft.setTimeoutFn, clearTimeoutFn: ft.clearTimeoutFn,
    setIntervalFn: ft.setIntervalFn, clearIntervalFn: ft.clearIntervalFn,
    stopServiceById: id => ps.stopServiceById(id),
    launchServiceById: id => ps.launchServiceById(id),
  };
  if (withHealth) hs = createHealthService(healthDeps);
  ps = createProcessService({
    getDb: () => db, send: () => {}, t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    pushLog: () => {}, rotateIfNeeded: () => {}, resolveEnvValue: v => String(v == null ? '' : v),
    whichSync: () => null, asQuote: s => `"${s}"`, ptyMod: null,
    vault: { key: null, data: { secrets: {} } },
    recordLaunch: () => { stats.launches++; }, recordExit: () => {}, notifyEvent: () => {},
    evalEventAlerts: (m, s) => { if (onEvalAlerts) onEvalAlerts(m, s); },
    startHealth: hs ? id => hs.startHealth(id) : () => {},
    stopHealth: hs ? id => hs.stopHealth(id) : () => {},
    waitReady: async () => true,
    cancelAutoRestart: hs ? id => hs.cancelAutoRestart(id) : () => {},
    maybeAutoRestart: hs ? (id, r) => hs.maybeAutoRestart(id, r) : () => {},
    startMetrics: () => {}, stopMetrics: () => {},
    getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    spawnFn: () => { const c = mkChild(2000 + stats.pids.length); stats.pids.push(c.pid); stats.procs.push(c); return c; },
    platform: 'linux', existsSync: () => false, homedir: () => '/home/u', isQuitting: () => false,
  });
  return { ps, hs, ft, stats, db };
}

// ==================== UC-004 ====================
test('UC-004: validateSshTarget 白名单与非法 user/host 拒绝', () => {
  assert.equal(typeof validateSshTarget, 'function', 'validateSshTarget 必须导出');
  assert.deepEqual(validateSshTarget({ sshUser: 'u.name-1', sshHost: 'example.com' }), { ok: true, target: 'u.name-1@example.com' });
  assert.deepEqual(validateSshTarget({ sshUser: '', sshHost: '127.0.0.1' }), { ok: true, target: '127.0.0.1' });
  assert.deepEqual(validateSshTarget({ sshHost: '[::1]' }), { ok: true, target: '[::1]' });
  assert.deepEqual(validateSshTarget({ sshHost: 'my-host.local' }), { ok: true, target: 'my-host.local' });

  const badRemotes = [
    { sshUser: '-oProxyCommand=touch /tmp/pwn', sshHost: 'example.com' },
    { sshUser: '-Jfoo', sshHost: 'example.com' },
    { sshUser: 'u;id', sshHost: 'example.com' },
    { sshUser: 'u@x', sshHost: 'example.com' },
    { sshUser: 'a'.repeat(65), sshHost: 'example.com' },
    { sshUser: 'u name', sshHost: 'example.com' },
    { sshHost: '-oProxyCommand=calc' },
    { sshHost: 'host; touch /tmp/pwn' },
    { sshHost: 'host a' }, { sshHost: 'h@evil' }, { sshHost: "h'" }, { sshHost: 'h"' },
    { sshHost: 'h`id`' }, { sshHost: 'h$(id)' }, { sshHost: 'h\nid' }, { sshHost: '-J x' },
    { sshHost: '' }, { sshHost: null }, {},
  ];
  for (const r of badRemotes) {
    const res = validateSshTarget(r);
    assert.equal(res.ok, false, `应拒绝 ${JSON.stringify(r)}`);
    assert.equal(typeof res.error, 'string');
  }
});

test('UC-004: external / pty / legacy 三条 SSH 路径对注入目标绝不 spawn ssh 且返回 ok:false', () => {
  for (const badRemote of [
    { sshUser: '-oProxyCommand=touch /tmp/pwn #', sshHost: 'good.example', sshPort: 22, path: '/srv' },
    { sshUser: 'u', sshHost: '-oProxyCommand=calc', sshPort: 22, path: '/srv' },
    { sshUser: 'u', sshHost: 'good.example; touch /tmp/pwn', sshPort: 22, path: '/srv' },
  ]) {
    for (const mode of ['external', 'pty', 'legacy']) {
      const ptyCalls = [];
      const ptyMod = mode === 'pty' ? { spawn: (file, args) => { ptyCalls.push([file, args]); return { onData() {}, onExit() {}, pid: 9 }; } } : null;
      const h = mkProcess({ platform: 'win32', ptyMod });
      h.db.services = [svcBase({ host: 'ssh', remote: badRemote })];
      const r = h.svc.launchServiceById('s1', mode === 'external' ? 'external' : 'embedded');
      assert.equal(r.ok, false, `${mode} 应启动失败: ${JSON.stringify(badRemote)}`);
      assert.ok(!h.state.spawned.some(x => x.cmd === 'ssh'), `${mode} 不得 spawn ssh`);
      assert.equal(ptyCalls.length, 0, `${mode} 不得 pty.spawn ssh`);
      assert.equal(h.svc.running.size, 0);
      assert.ok(h.state.logs.some(x => x[1] === 'system'), '应有 system 错误日志');
    }
  }
  // 合法目标三条路径正常 spawn，target 作为独立单参数
  for (const mode of ['external', 'pty', 'legacy']) {
    const ptyCalls = [];
    const ptyMod = mode === 'pty' ? { spawn: (file, args) => { ptyCalls.push([file, args]); return { onData() {}, onExit() {}, pid: 9 }; } } : null;
    const h = mkProcess({ platform: 'win32', ptyMod });
    h.db.services = [svcBase({ host: 'ssh', remote: { sshUser: 'u', sshHost: 'example.com', sshPort: 2222, path: '/srv' } })];
    const r = h.svc.launchServiceById('s1', mode === 'external' ? 'external' : 'embedded');
    assert.equal(r.ok, true);
    const allSsh = mode === 'pty' ? ptyCalls.map(x => x[1]) : h.state.spawned.filter(x => x.cmd === 'ssh').map(x => x.args);
    assert.equal(allSsh.length, 1);
    assert.ok(allSsh[0].includes('u@example.com'), `argv 含目标: ${JSON.stringify(allSsh[0])}`);
    const idx = allSsh[0].indexOf('u@example.com');
    assert.equal(allSsh[0][idx + 1].startsWith('cd '), true, '远端脚本为最后一个参数');
  }
});

// ==================== UC-019 ====================
test('UC-019: buildScript 并行后接串行不插入组间 wait，末尾 keepAlive 保留 wait，bash -n 通过', () => {
  assert.equal(buildScript([{ cmd: 'a', exec: 'and' }, { cmd: 'b', exec: 'parallel' }, { cmd: 'c', exec: 'and' }], 'bash', {}), 'a && (b) & c');
  assert.equal(buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }, { cmd: 'c', exec: 'any' }], 'bash', {}), '(a) & (b) & c');
  assert.equal(buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }], 'bash', { keepAlive: true }), '(a) & (b) & wait');
  assert.equal(buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }, { cmd: 'c', exec: 'and' }], 'cmd', {}), 'start "" /b cmd /c "a" & start "" /b cmd /c "b" & c');
  const cases = [
    [{ cmd: 'sleep 0.2', exec: 'parallel' }, { cmd: 'echo x', exec: 'and' }],
    [{ cmd: 'sleep 0.2', exec: 'parallel' }, { cmd: 'echo x', exec: 'any' }],
    [{ cmd: 'sleep 0.2', exec: 'parallel' }, { cmd: 'sleep 0.2', exec: 'parallel' }, { cmd: 'echo x', exec: 'and' }],
    [{ cmd: 'echo a', exec: 'and' }, { cmd: 'sleep 0.2', exec: 'parallel' }, { cmd: 'sleep 0.2', exec: 'parallel' }],
  ];
  for (const keepAlive of [false, true]) {
    for (const items of cases) {
      const s = buildScript(items, 'bash', { keepAlive });
      const chk = spawnSync('bash', ['-n', '-c', s], { encoding: 'utf8' });
      assert.equal(chk.status, 0, `bash -n 失败: ${s}\n${chk.stderr}`);
    }
  }
});

test('UC-019: 真实 bash 下慢并行命令不阻塞后续串行命令写标记', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb06-par-'));
  const marker = path.join(dir, 'marker.txt');
  const slowDone = path.join(dir, 'slow-done.txt');
  const pidFile = path.join(dir, 'slow.pid');
  const slowJs = path.join(dir, 'slow.js');
  fs.writeFileSync(slowJs, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => require('fs').writeFileSync(${JSON.stringify(slowDone)}, '1'), 2500);\n`);
  t.after(() => {
    try { const pid = Number(fs.readFileSync(pidFile, 'utf8')); if (pid > 0) process.kill(pid); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const serialCmd = `node -e "require('fs').writeFileSync(process.env.MK,'done')"`;
  const script = buildScript([{ cmd: `node "${slowJs}"`, exec: 'parallel' }, { cmd: serialCmd, exec: 'and' }], 'bash', { keepAlive: false });
  const { spawn } = require('node:child_process');
  const child = spawn('bash', ['-c', script], { stdio: 'ignore', env: Object.assign({}, process.env, { MK: marker }) });
  t.after(() => { try { child.kill(); } catch {} });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { clearInterval(iv); reject(new Error('等待串行标记超时')); }, 8000);
    const iv = setInterval(() => {
      if (fs.existsSync(marker)) { clearInterval(iv); clearTimeout(timer); resolve(); }
    }, 20);
  });
  /* 业务不变量：串行标记已产生时，2.5s 慢并行任务尚未完成（无墙钟绝对阈值抗负载抖动） */
  assert.ok(!fs.existsSync(slowDone), '串行标记产生时慢并行任务必须仍未完成，证明后续串行未等待并行组');
});

// ==================== UC-022 ====================
test('UC-022: 退避期手动 stopServiceById 取消自愈 timer 且到期不复活，返回码保持 err.notRunning', () => {
  const { ps, hs, ft, stats } = mkWiredPsHs({ withHealth: true });
  const r = ps.launchServiceById('s1');
  assert.equal(r.ok, true);
  assert.equal(stats.launches, 1);
  stats.procs[0].emit('exit', 1);   // 崩溃进入退避
  assert.equal(ps.running.has('s1'), false);
  assert.equal(hs.autoRestart.size, 1, '崩溃后应进入退避挂起');
  const stopRes = ps.stopServiceById('s1');
  assert.deepEqual(stopRes, { ok: false, error: 'err.notRunning' });
  assert.equal(hs.autoRestart.size, 0, '手动停止必须取消退避中的自愈定时器');
  ft.advance(10000);
  assert.equal(ps.running.has('s1'), false, '退避到期不得复活');
  assert.equal(stats.launches, 1);
});

test('UC-022: stopAllRunning 取消所有非归档服务挂起的自愈与 Agent 重启（含不在 running 的退避服务）', () => {
  const agentCancelled = [];
  const cancelled = [];
  const h2 = mkProcess({
    platform: 'linux',
    cancelAutoRestart: id => cancelled.push(id),
    cancelAgentRestart: id => agentCancelled.push(id),
    services: [svcBase({ id: 's1' }), svcBase({ id: 's2' }), svcBase({ id: 'arch', archived: true })],
  });
  h2.svc.stopAllRunning();
  assert.ok(cancelled.includes('s1') && cancelled.includes('s2'), 'stopAllRunning 应对非 running 服务也调 cancelAutoRestart');
  assert.ok(!cancelled.includes('arch'));
  assert.ok(agentCancelled.includes('s1') && agentCancelled.includes('s2'));

  // 真实退避 timer 挂在不在 running 的 s1 上，stopAllRunning 后清空且不复活
  const w = mkWiredPsHs({ withHealth: true });
  w.hs.maybeAutoRestart('s1', 'backoff-test');
  assert.equal(w.hs.autoRestart.size, 1);
  assert.equal(w.ps.running.has('s1'), false);
  w.ps.stopAllRunning();
  assert.equal(w.hs.autoRestart.size, 0, 'stopAllRunning 必须取消非 running 服务的退避定时器');
  w.ft.advance(10000);
  assert.equal(w.stats.launches, 0, '退避 timer 不得再拉起服务');
});

// ==================== UC-023 ====================
test('UC-023: crash 告警同步重入 restart 后，新实例健康定时器/状态保留且不排冗余自愈', () => {
  let psRef = null;
  const w = mkWiredPsHs({
    withHealth: true,
    onEvalAlerts: (metric, svc) => {
      if (metric !== 'crash') return;
      // 与 alert-service fireAlert restart 动作完全一致的同步序列
      psRef.stopServiceById(svc.id);
      psRef.launchServiceById(svc.id);
    },
  });
  psRef = w.ps;
  assert.equal(w.ps.launchServiceById('s1').ok, true);
  const oldToken = w.ps.running.get('s1').token;
  const oldHealthTimer = w.hs.healthTimers.get('s1');
  assert.ok(oldHealthTimer, '启动时应有健康定时器');
  w.stats.procs[0].emit('exit', 1);   // 崩溃退出触发告警 restart
  const rec = w.ps.running.get('s1');
  assert.ok(rec, '告警重启后服务应在运行');
  assert.notEqual(rec.token, oldToken);
  const newHealthTimer = w.hs.healthTimers.get('s1');
  assert.ok(newHealthTimer, '新实例健康定时器必须保留，不被旧退出栈清掉');
  assert.notEqual(newHealthTimer, oldHealthTimer);
  assert.equal(w.hs.healthState.get('s1'), 'probing', '新实例健康状态不应被旧栈改成 off');
  assert.equal(w.hs.autoRestart.size, 0, '已为运行中的新实例不得排冗余自愈');
  assert.equal(w.stats.launches, 2, '仅原始启动 + 告警重启两次，无额外自愈拉起');
});

// ==================== UC-066 ====================
test('UC-066: startAllRunning 按依赖拓扑序而非 db.services 存储顺序启动，循环依赖安全终止', () => {
  const h = mkProcess({ platform: 'linux' });
  h.db.services = [
    svcBase({ id: 'app', dependsOn: ['db'] }),
    svcBase({ id: 'cache', dependsOn: ['db'] }),
    svcBase({ id: 'db' }),
    svcBase({ id: 'arch', archived: true }),
    svcBase({ id: 'dis', commands: [{ cmd: 'x', enabled: false }] }),
  ];
  h.svc.startAllRunning();
  assert.equal(h.state.launches[0], 'db', `db 必须先于依赖方启动，实际: ${h.state.launches}`);
  assert.ok(h.state.launches.indexOf('db') < h.state.launches.indexOf('app'));
  assert.ok(h.state.launches.indexOf('db') < h.state.launches.indexOf('cache'));
  assert.ok(!h.state.launches.includes('arch') && !h.state.launches.includes('dis'));

  const cyc = mkProcess({ platform: 'linux' });
  cyc.db.services = [svcBase({ id: 'x', dependsOn: ['y'] }), svcBase({ id: 'y', dependsOn: ['x'] })];
  assert.doesNotThrow(() => cyc.svc.startAllRunning());
});

// ==================== UC-070 ====================
test('UC-070: docker logs -f 子进程跟踪、重复点击替换、停止/退出/down 清理且不复活误删新句柄', () => {
  assert.equal(typeof createProcessService, 'function');
  const h = mkProcess({ platform: 'win32' });
  h.db.services = [svcBase({ id: 's1' })];
  const dockerChildren = [];
  const origSpawn = h.svc.dockerAction; // 记录所有 spawn 通过 state.spawned 筛选
  void origSpawn;
  h.svc.dockerAction({ serviceId: 's1', action: 'logs' });
  h.svc.dockerAction({ serviceId: 's1', action: 'logs' });
  const spawnedLogs = h.state.spawned.filter(x => x.cmd !== 'taskkill');
  assert.equal(spawnedLogs.length, 2);
  const c1 = spawnedLogs[0].child, c2 = spawnedLogs[1].child;
  dockerChildren.push(c1, c2);
  assert.equal(c1.killed, true, '第二次 logs 必须先杀第一个 follower');
  assert.equal(typeof h.svc._dockerFollowersSize, 'function');
  assert.equal(h.svc._dockerFollowersSize(), 1);
  // 旧 child 晚到的 exit 不得误删当前 Map 中的新 child
  c1.emit('exit', 0);
  assert.equal(h.svc._dockerFollowersSize(), 1);
  // 未在 running 中的服务 stopServiceById 也要清理 follower
  h.svc.stopServiceById('s1');
  assert.equal(c2.killed, true, 'stopServiceById 应 kill 当前 follower');
  assert.equal(h.svc._dockerFollowersSize(), 0);

  h.svc.dockerAction({ serviceId: 's1', action: 'logs' });
  const c3 = h.state.spawned.filter(x => x.cmd !== 'taskkill').at(-1).child;
  h.svc.stopAllEmbedded();
  assert.equal(c3.killed, true, 'stopAllEmbedded 应清理 follower');
  assert.equal(h.svc._dockerFollowersSize(), 0);

  h.svc.dockerAction({ serviceId: 's1', action: 'logs' });
  const c4 = h.state.spawned.filter(x => x.cmd !== 'taskkill').at(-1).child;
  h.svc.dockerAction({ serviceId: 's1', action: 'down' });
  assert.equal(c4.killed, true, 'down 应停止 logs follower');
  h.svc.dockerAction({ serviceId: 's1', action: 'logs' });
  const c5 = h.state.spawned.filter(x => x.cmd !== 'taskkill').at(-1).child;
  c5.emit('error', new Error('boom'));
  assert.equal(h.svc._dockerFollowersSize(), 0, 'follower error 退出后自动从 Map 移除');
});

// ==================== UC-065 ====================
test('UC-065: POSIX SIGKILL 兜底定时器不 unref，到期发 SIGKILL，子进程退出即 clearTimeout', async (t) => {
  // 1) 验证真实定时器 hasRef() === true（不被 unref 提前失效）
  const captured = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', function (fn, ms, ...rest) {
    const h = realSetTimeout(fn, ms, ...rest);
    captured.push(h);
    return h;
  });
  const hRef = mkProcess({ platform: 'linux' });
  try { process.kill(999999, 0); } catch {}
  const origKill = process.kill;
  const killCalls = [];
  process.kill = (...a) => { killCalls.push(a); return true; };
  try {
    hRef.svc.killTree(43210);
    assert.ok(captured.length >= 1, 'POSIX killTree 应创建 1.5s SIGKILL 定时器');
    assert.equal(captured[0].hasRef(), true, 'SIGKILL 兜底定时器不得 unref');
  } finally {
    for (const h of captured) clearTimeout(h);
    t.mock.restoreAll();
  }

  // 2) 假定时器验证到期触发与子进程退出后 clearTimeout
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    process.kill = (...a) => { killCalls.push(a); return true; };
    try {
      const a = mkProcess({ platform: 'linux' });
      killCalls.length = 0;
      a.svc.killTree(43211);
      assert.deepEqual(killCalls[0], [-43211, 'SIGTERM']);
      t.mock.timers.tick(1500);
      assert.ok(killCalls.some(x => x[0] === -43211 && x[1] === 'SIGKILL'), '1.5s 到期应发送 SIGKILL');

      // 子进程确认退出后定时器必须清理，不再发 SIGKILL
      const b = mkProcess({ platform: 'linux' });
      b.db.services = [svcBase({ id: 's1' })];
      assert.equal(b.svc.launchServiceById('s1').ok, true);
      const child = b.state.spawned.at(-1).child;
      const pid = child.pid;
      b.svc.killTree(pid);
      killCalls.length = 0;
      child.emit('exit', 0, 'SIGTERM');
      t.mock.timers.tick(2000);
      assert.equal(killCalls.filter(x => x[1] === 'SIGKILL' && (x[0] === -pid || x[0] === pid)).length, 0, '子进程已退出不得再发 SIGKILL');
    } finally {
      process.kill = origKill;
    }
  } finally {
    process.kill = origKill;
  }
});

// ==================== UC-096 ====================
test('UC-096: startPtyService 并行 shell 选择/降级正常无 const 重赋值隐患', () => {
  for (const hasPs of [true, false]) {
    const ptyCalls = [];
    const ptyMod = {
      spawn: (file, args) => {
        const proc = mkChild(555);
        proc.onData = () => {}; proc.onExit = () => {}; proc.write = () => {};
        ptyCalls.push({ file, args, proc });
        return proc;
      },
    };
    const h = mkProcess({
      platform: 'win32', ptyMod,
      existsSync: p => hasPs && /powershell\.exe$/i.test(p),
      services: [svcBase({ commands: [{ id: 'c', cmd: 'echo a', exec: 'parallel', enabled: true }] })],
    });
    const r = h.svc.launchServiceById('s1', 'embedded');
    assert.equal(r.ok, true, `hasPs=${hasPs} 启动成功`);
    assert.equal(ptyCalls.length, 1);
    if (hasPs) assert.ok(/powershell\.exe$/i.test(ptyCalls[0].file));
    else assert.equal(ptyCalls[0].file, 'cmd.exe');
  }
});

// ==================== UC-067 ====================
test('UC-067: terminal.test 在 ENOENT 异步 error 时返回 ok:false 且无 uncaughtException，spawn 成功返回 ok:true', async (t) => {
  const uncaught = [];
  const onUncaught = e => { uncaught.push(e); };
  process.on('uncaughtException', onUncaught);
  t.after(() => process.removeListener('uncaughtException', onUncaught));

  function mkTerm(spawnFn, extra = {}) {
    const db = { terminals: [{ id: 't', type: 'cmd', path: 'C:\\fake-terminal.exe' }], services: [] };
    return createTerminalService(Object.assign({
      getDb: () => db, saveDb: () => {}, uuid: () => 'u1', sanitizeDeep: x => x,
      t: k => k, whichSync: () => null, asQuote: s => `"${s}"`, platform: 'win32',
      spawnFn, terminalTestTimeoutMs: 60,
    }, extra));
  }

  // 模拟真实 child_process.spawn 行为：同步返回 child，下一 tick 异步发 error（无监听则崩 uncaughtException）
  const svcErr = mkTerm(() => {
    const c = new EventEmitter();
    c.unref = () => {};
    setTimeout(() => c.emit('error', new Error('spawn ENOENT')), 0);
    return c;
  });
  const rErr = await svcErr.test('t');
  assert.equal(rErr.ok, false, `ENOENT 不得返回 ok:true，实际 ${JSON.stringify(rErr)}`);
  assert.match(String(rErr.error), /ENOENT/);

  // 真实 spawn 不存在路径验证（ok:false 且进程不崩溃）
  const dbReal = { terminals: [{ id: 't', type: 'other', path: path.join(os.tmpdir(), `nonexistent-lsm-term-${Date.now()}.exe`) }], services: [] };
  const realTerm = createTerminalService({
    getDb: () => dbReal, saveDb: () => {}, uuid: () => 'u2', sanitizeDeep: x => x,
    t: k => k, whichSync: () => null, asQuote: s => `"${s}"`, platform: 'win32', terminalTestTimeoutMs: 200,
  });
  const rReal = await realTerm.test('t');
  assert.equal(rReal.ok, false, '真实不存在 exe 应返回 ok:false');
  await new Promise(r => setTimeout(r, 50));

  // spawn 事件先到时返回 ok:true 且 unref 一次
  let unrefCount = 0;
  const svcOk = mkTerm(() => {
    const c = new EventEmitter();
    c.unref = () => { unrefCount++; };
    setTimeout(() => c.emit('spawn'), 0);
    return c;
  });
  const rOk = await svcOk.test('t');
  assert.deepEqual(rOk, { ok: true });
  assert.equal(unrefCount, 1);

  // 无事件慢启动超时兜底返回 ok:true
  const svcSlow = mkTerm(() => { const c = new EventEmitter(); c.unref = () => {}; return c; });
  assert.deepEqual(await svcSlow.test('t'), { ok: true });

  // 同步 throw 与找不到终端
  const svcThrow = mkTerm(() => { throw new Error('boom'); });
  assert.deepEqual(await svcThrow.test('t'), { ok: false, error: 'boom' });
  assert.equal((await svcThrow.test('nope')).ok, false);
  assert.deepEqual(uncaught, [], '不得有 error 事件冒泡为 uncaughtException');
});

// ==================== UC-068 ====================
function httpGet(port, p = '/') {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p }, res => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('req timeout')));
  });
}

test('UC-068: listenHttp 在 EADDRINUSE 时 reject 真实错误、正常监听 resolve、同步 throw reject', async (t) => {
  const s1 = http.createServer();
  t.after(() => { try { s1.close(); } catch {} });
  await listenHttp(s1, 0, '127.0.0.1');
  assert.equal(s1.listening, true);
  const port = s1.address().port;

  const s2 = http.createServer();
  t.after(() => { try { s2.close(); } catch {} });
  await assert.rejects(listenHttp(s2, port, '127.0.0.1'), err => err && err.code === 'EADDRINUSE');
  assert.equal(s2.listening, false);

  const fakeSrv = new EventEmitter();
  fakeSrv.listen = () => { throw new Error('sync-listen-fail'); };
  fakeSrv.close = cb => cb && cb();
  await assert.rejects(listenHttp(fakeSrv, 1234, '127.0.0.1'), /sync-listen-fail/);
});

test('UC-068: lan/metrics/rest 三调用方端口冲突返回 ok:false 且不残留假监听状态，端口释放后可重启成功', async (t) => {
  const blocker = http.createServer();
  await listenHttp(blocker, 0, '0.0.0.0');   /* LAN 固定绑 0.0.0.0，占用同地址确保跨平台稳定 EADDRINUSE */
  const busyPort = blocker.address().port;
  t.after(() => { try { blocker.close(); } catch {} });

  // LAN
  {
    const db = { services: [], settings: { lan: { enabled: true, port: busyPort, token: 'tok123', https: false } }, profiles: [], workspaces: [] };
    const lan = createLanService({
      getDb: () => db, saveDb: () => {}, getUserData: () => os.tmpdir(), t: k => k, resolvedLang: () => 'zh-CN',
      send: () => {}, auditLog: () => {}, sendWebhook: () => {}, launchServiceById: () => ({}), stopServiceById: () => ({}),
      running: new Map(), healthState: new Map(), lastMetrics: new Map(), urlState: new Map(),
      closeHttpServer, listenHttp, eqToken: (a, b) => a === b,
    });
    t.after(() => lan.stopLanServer());
    const rFail = await lan.startLanServer();
    assert.ok(rFail && rFail.ok === false && rFail.error, `LAN 冲突应返回失败结构，实际 ${JSON.stringify(rFail)}`);
    // 释放占用端口后立即在同端口重启应成功（旧失败 srv 已复位清理）
    await new Promise(r => blocker.close(r));
    const freePort = busyPort;
    db.settings.lan.port = freePort;
    await lan.startLanServer();
    const res = await httpGet(freePort, '/');
    assert.ok(res.status === 200 || res.status === 401 || res.status === 403, `释放端口后 LAN 重启应能响应 HTTP，实际 ${res.status}`);
  }
  // REST
  {
    const blocker2 = http.createServer();
    await listenHttp(blocker2, 0, '127.0.0.1');
    const p2 = blocker2.address().port;
    const db = { services: [], settings: { api: { enabled: true, port: p2, bind: '127.0.0.1', token: 'api-token' }, federation: {} }, profiles: [] };
    const rest = createRestService({
      getDb: () => db, saveDb: () => {}, resolveEnvValue: v => v, outboundOk: () => true, t: k => k, auditLog: () => {},
      ftsSearch: () => [], running: new Map(), healthState: new Map(), lastMetrics: new Map(),
      alertsApiPayload: () => ({}), svcUrlsMain: () => [], handleOps: async () => ({}), fedList: () => [], fedLeases: new Map(),
      applyProfileById: () => ({}), appVersion: () => '15.0', closeHttpServer, listenHttp,
      sendWebhook: () => {}, sendNtfy: () => {},
    });
    t.after(async () => { await rest.stopApiServer(); try { blocker2.close(); } catch {} });
    const rFail = await rest.startApiServer();
    assert.ok(rFail && rFail.ok === false, `REST 冲突应返回 ok:false，实际 ${JSON.stringify(rFail)}`);
    await new Promise(r => blocker2.close(r));
    await rest.startApiServer();
    const res = await httpGet(p2, '/api/v1/status');
    assert.ok(res.status === 200 || res.status === 403, `释放端口后重启应能响应 HTTP，实际 ${res.status}`);
  }
  // Metrics
  {
    const blocker3 = http.createServer();
    await listenHttp(blocker3, 0, '127.0.0.1');
    const p3 = blocker3.address().port;
    const db = { services: [], settings: { metrics: { enabled: true, port: p3, bind: '127.0.0.1' } } };
    const metrics = createMetricsService({
      getDb: () => db, running: new Map(), hasWindow: () => false, SMOKE: false, send: () => {}, evalThresholdAlerts: () => {},
      closeHttpServer,
    });
    t.after(async () => { db.settings.metrics.enabled = false; await metrics.startMetricsServer(); try { blocker3.close(); } catch {} });
    const rFail = await metrics.startMetricsServer();
    assert.ok(rFail && rFail.ok === false, `Metrics 冲突应返回 ok:false，实际 ${JSON.stringify(rFail)}`);
    await new Promise(r => blocker3.close(r));
    await metrics.startMetricsServer();
    const res = await httpGet(p3, '/metrics');
    assert.equal(res.status, 200);
  }
});
