/** N195 G3 独立确认缺口补修回归：UC-057、UC-066、UC-028、UC-046（全部调用真实产品函数/子进程） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createPluginService } = require('../../scripts/plugin-service.js');
const { createProcessService } = require('../../scripts/process-service.js');
const { createShellService } = require('../../scripts/shell-service.js');
const { normalizeAlert, evalNodeMetric } = require('../../scripts/alert-lib.js');
const { redactSiemDetail } = require('../../scripts/siem-lib.js');

const ROOT = path.join(__dirname, '..', '..');

function fakeChild(pid) {
  const c = new EventEmitter();
  c.pid = pid || 4242;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.killed = false;
  c.stdin = { writes: [], write(s) { this.writes.push(String(s)); } };
  c.kill = () => { c.killed = true; };
  c.unref = () => {};
  return c;
}

function mkPluginSandboxDeps(root, extra = {}) {
  return Object.assign({
    getDb: () => ({ pluginPins: {} }),
    saveDb: () => {},
    pluginsDir: () => path.join(root, 'plugins'),
    logsDir: () => path.join(root, 'logs'),
    verifyPluginDir: () => ({ status: 'ok', signed: false }),
    shell: { openPath: () => {} },
  }, extra);
}

test('UC-057: 插件宿主 spawn env 采用白名单，剥离主进程敏感变量并保留基础运行变量', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n195-penv-'));
  const prevSecret = process.env.N195_MAIN_ONLY_SECRET;
  const prevNodeOpts = process.env.NODE_OPTIONS;
  process.env.N195_MAIN_ONLY_SECRET = 'top-secret-db-password-999';
  process.env.NODE_OPTIONS = '--max-old-space-size=512';
  const spawns = [];
  try {
    const pdir = path.join(root, 'plugins', 'plainp');
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'manifest.json'), JSON.stringify({ name: 'plainp', main: 'index.js' }));
    fs.writeFileSync(path.join(pdir, 'index.js'), 'module.exports = { probe: async () => true };');
    const svc = createPluginService(mkPluginSandboxDeps(root, {
      spawnFn: (exe, args, opts) => { spawns.push({ exe, args, opts }); return fakeChild(1001); },
    }));
    svc.refreshPlugins();
    svc.pluginSandbox.plainSandbox.start();
    assert.equal(spawns.length, 1, '宿主已 spawn');
    const env = spawns[0].opts.env;
    assert.equal(env.N195_MAIN_ONLY_SECRET, undefined, '主进程自定义秘密变量不得传入插件宿主');
    assert.equal(env.NODE_OPTIONS, undefined, 'NODE_OPTIONS 必须剥离');
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
    assert.ok(typeof env.PATH === 'string' && env.PATH.length > 0, '基础 PATH 白名单保留');
    svc.pluginSandbox.kill();
  } finally {
    if (prevSecret === undefined) delete process.env.N195_MAIN_ONLY_SECRET; else process.env.N195_MAIN_ONLY_SECRET = prevSecret;
    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prevNodeOpts;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('UC-057: 真实 plugin-host 子进程内 process.env 读不到主进程秘密哨兵', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n195-preal-'));
  const prev = process.env.N195_REAL_SECRET;
  process.env.N195_REAL_SECRET = 'real-secret-value-xyz';
  let svc = null;
  try {
    const pdir = path.join(root, 'plugins', 'envprobe');
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'manifest.json'), JSON.stringify({ name: 'envprobe', main: 'index.js' }));
    fs.writeFileSync(path.join(pdir, 'index.js'),
      'module.exports = { probe: () => process.env.N195_REAL_SECRET === undefined && typeof process.env.PATH === "string" && process.env.NODE_OPTIONS === undefined };');
    svc = createPluginService(mkPluginSandboxDeps(root));
    assert.deepEqual(svc.refreshPlugins().map(x => x.status), ['ok']);
    const r = await svc.pluginSandbox.plainSandbox.call('envprobe', {});
    assert.equal(r.ok, true, '真实宿主响应正常: ' + JSON.stringify(r));
    assert.equal(r.value, true, '未授权插件在宿主内直接读 process.env 也拿不到主进程秘密');
  } finally {
    if (svc) {
      const child = svc.pluginSandbox.plainSandbox.proc;
      svc.pluginSandbox.kill();
      if (child) {
        for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i++) {
          await new Promise(res => setTimeout(res, 10));
        }
      }
    }
    if (prev === undefined) delete process.env.N195_REAL_SECRET; else process.env.N195_REAL_SECRET = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('UC-057: 权限文案与 docs/07/README 如实披露声明级边界并去除同宿主并集旧表述', () => {
  const i18n = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/js/i18n-strings.json'), 'utf8'));
  const zhNet = i18n['zh-CN']['pl.p_net'];
  const enNet = i18n.en['pl.p_net'];
  assert.ok(/声明|协作|不拦截|非强制/.test(zhNet) && /声明|协作|不拦截|非强制/.test(i18n['zh-CN']['pl.p_ctx_env']),
    '中文权限标签须披露声明/协作级或非隔离边界: ' + zhNet);
  assert.ok(/consent|declaration|not block|not enforced|does not block/i.test(enNet), '英文 net 标签须披露非强制边界: ' + enNet);
  const doc7 = fs.readFileSync(path.join(ROOT, 'docs/07-security.md'), 'utf8');
  assert.ok(!doc7.includes('同一宿主进程内为所有已加载插件并集'), 'docs/07 不得残留同宿主并集旧表述');
  assert.ok(doc7.includes('白名单'), 'docs/07 须记录宿主环境变量白名单策略');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(!readme.includes('（ctx:env 运行时强制）'), 'README 不得继续无差别宣称 ctx:env 运行时强制');
});

function mkProcHarness(services, waits) {
  const db = { services, terminals: [], settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true } };
  const state = { pid: 2000, launches: [], healthStart: [] };
  const deps = {
    getDb: () => db, send: () => {}, t: (k) => k, pushLog: () => {}, rotateIfNeeded: () => {},
    resolveEnvValue: v => String(v == null ? '' : v), whichSync: () => null, asQuote: s => `"${s}"`,
    ptyMod: null, vault: { key: null, data: { secrets: {} } },
    recordLaunch: id => state.launches.push(id), recordExit: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    startHealth: id => state.healthStart.push(id), stopHealth: () => {},
    waitReady: async id => { waits.push(id); return true; },
    cancelAutoRestart: () => {}, maybeAutoRestart: () => {}, startMetrics: () => {}, stopMetrics: () => {},
    getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    spawnFn: () => fakeChild(deps && ++state.pid), platform: 'linux', existsSync: () => false,
    homedir: () => '/home/u', cancelAgentRestart: null, isQuitting: () => false,
  };
  return { svc: createProcessService(deps), state };
}

test('UC-066: startAllRunning 同步拓扑拉起保持兼容且异步等待健康就绪', async () => {
  const waits = [];
  const services = [
    { id: 'app', name: 'app', path: '/tmp', type: 'generic', host: 'local', env: [], dependsOn: ['db'], health: { type: 'http', port: 18080, timeout: 5 }, commands: [{ id: 'c1', cmd: 'echo app', enabled: true }] },
    { id: 'db', name: 'db', path: '/tmp', type: 'generic', host: 'local', env: [], health: { type: 'tcp', port: 15432, timeout: 5 }, commands: [{ id: 'c1', cmd: 'echo db', enabled: true }] },
  ];
  const { svc, state } = mkProcHarness(services, waits);
  const p = svc.startAllRunning();
  assert.deepEqual(state.launches, ['db', 'app'], '同步调用方立即看到拓扑序拉起');
  await p;
  assert.ok(waits.includes('db') && waits.includes('app'), `startAllRunning 必须触发健康就绪等待，实际 waits=${JSON.stringify(waits)}`);
});

test('UC-066: shell-service restoreLastRunning 按拓扑序恢复并等待健康就绪', async () => {
  const launches = [], waits = [], sleeps = [];
  const services = [
    { id: 'app', dependsOn: ['db'], health: { type: 'http', port: 8080, timeout: 3 } },
    { id: 'db', health: { type: 'http', port: 5432, timeout: 3 } },
  ];
  const svc = createShellService({
    getDb: () => ({ services, settings: { restoreOnStart: true }, lastRunning: ['app', 'db'] }),
    launchServiceById: id => { launches.push(id); return { ok: true }; },
    sleep: async ms => { sleeps.push(ms); },
    waitReady: async id => { waits.push(id); return true; },
  });
  await svc.restoreLastRunning();
  assert.deepEqual(launches, ['db', 'app'], `restoreLastRunning 须按拓扑序启动，实际 ${JSON.stringify(launches)}`);
  assert.ok(waits.includes('db') && waits.includes('app'), `restoreLastRunning 须等待健康就绪，实际 waits=${JSON.stringify(waits)}`);
});

test('UC-028: 非采样间隔整数倍的 for 窗口到期触发且中途回落不误触（含非整对齐变体）', () => {
  const ast45 = normalizeAlert({ expr: 'cpu > 80 for 45s' }).ast;
  const ast25 = normalizeAlert({ expr: 'cpu > 80 for 25s' }).ast;
  for (const [sustainMs, intervalMs, ast] of [[45000, 10000, ast45], [25000, 15000, ast25]]) {
    const arr = [];
    let firstFire = null;
    for (let sec = 0; sec <= 120; sec += intervalMs / 1000) {
      const t = 1000000 + sec * 1000;
      arr.push({ t, cpu: 95 });
      const mh = new Map([['s1', [...arr]]]);
      if (evalNodeMetric(ast, 's1', 9, mh, { sustainMs, intervalMs, nowMs: t }) && firstFire === null) firstFire = sec;
    }
    assert.ok(firstFire !== null && firstFire >= sustainMs / 1000 && firstFire <= sustainMs / 1000 + intervalMs / 1000,
      `sustain=${sustainMs}ms interval=${intervalMs}ms 首次触发 ${firstFire}s 应在目标窗口内`);

    // 非整对齐样本时间戳变体（模拟调度抖动）
    const jittered = [0, 4.3, 13.9, 23.1, 32.7, 42.2, 51.8, 61.4, 71.2, 80.5].map(s => ({ t: 1000000 + s * 1000, cpu: 95 }));
    const nowMs = 1000000 + 70 * 1000;
    assert.equal(evalNodeMetric(ast45, 's1', 9, new Map([['s1', jittered]]), { sustainMs, intervalMs, nowMs }), true,
      '非整对齐但持续覆盖 sustain 窗口的高负载样本应判为持续成立');
  }

  // 中途回落不误触：45s 窗口在高负载 30s 后回落为 10
  const dip = [];
  for (let sec = 0; sec <= 120; sec += 10) {
    dip.push({ t: 1000000 + sec * 1000, cpu: (sec >= 10 && sec < 40) ? 95 : 10 });
    assert.equal(evalNodeMetric(ast45, 's1', 9, new Map([['s1', [...dip]]]), { sustainMs: 45000, intervalMs: 10000, nowMs: 1000000 + sec * 1000 }), false,
      `中途回落样本在 t=${sec}s 不得触发 for 45s`);
  }
});

test('UC-046: SIEM camelCase 复合敏感键在对象与字符串两路径均脱敏且不误伤普通键', () => {
  const obj = {
    accessToken: 'v-atok-1', authToken: 'v-htok-2', clientSecret: 'v-csec-3', refreshToken: 'v-rtok-4',
    sessionToken: 'v-stok-5', apiSecret: 'v-asec-6',
    tokenCount: 7, normal: 'keep-me',
  };
  const sObj = redactSiemDetail(obj, 2000);
  for (const secret of ['v-atok-1', 'v-htok-2', 'v-csec-3', 'v-rtok-4', 'v-stok-5', 'v-asec-6']) {
    assert.ok(!sObj.includes(secret), `对象路径泄露秘密 ${secret}: ${sObj}`);
  }
  assert.ok(sObj.includes('7') && sObj.includes('keep-me'), 'tokenCount 与普通字段不被误伤');

  const sStr = redactSiemDetail('accessToken="str-atok-9" authToken=str-htok-8 clientSecret="str-csec-7" refreshToken=str-rtok-6', 500);
  for (const secret of ['str-atok-9', 'str-htok-8', 'str-csec-7', 'str-rtok-6']) {
    assert.ok(!sStr.includes(secret), `字符串路径泄露秘密 ${secret}: ${sStr}`);
  }
});
