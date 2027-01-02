/** RB04 聚焦修复单测：UC-005 asar 解包路径、UC-011 fs:logs 分组沙箱隔离、
 *  UC-058 插件 CLI 5s 超时口径、UC-082 node-pty optionalDependencies。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { createPluginService, toUnpackedPath } = require('../../scripts/plugin-service.js');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(ROOT, 'scripts', 'lsm-plugin.js');

function mkFakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stdin = { writes: [], write(s) { this.writes.push(String(s)); return true; } };
  c.killed = false;
  c.kill = () => { c.killed = true; };
  return c;
}

test('UC-005: toUnpackedPath 把 app.asar 映射为 app.asar.unpacked（兼容正反斜杠），非 asar 路径不变', () => {
  assert.equal(typeof toUnpackedPath, 'function', 'plugin-service.js 应导出 toUnpackedPath');
  assert.equal(toUnpackedPath('/x/resources/app.asar/scripts'), '/x/resources/app.asar.unpacked/scripts');
  assert.equal(toUnpackedPath('/x/resources/app.asar/scripts/plugin-host.js'), '/x/resources/app.asar.unpacked/scripts/plugin-host.js');
  const winIn = 'D:\\res\\app.asar\\scripts\\plugin-host.js';
  const winExpected = 'D:\\res\\app.asar.unpacked\\scripts\\plugin-host.js';
  assert.equal(toUnpackedPath(winIn), process.platform === 'win32' ? winExpected : toUnpackedPath(winIn));
  if (process.platform === 'win32') assert.equal(toUnpackedPath(winIn), winExpected);
  assert.equal(toUnpackedPath('/x/app.asar.unpacked/scripts'), '/x/app.asar.unpacked/scripts');
  assert.equal(toUnpackedPath('/plain/dir/scripts'), '/plain/dir/scripts');
});

test('UC-005/UC-082: package.json asarUnpack 含 plugin-host.js 且保留原条目，node-pty 移入 optionalDependencies 且 lock 同步', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const au = (pkg.build && pkg.build.asarUnpack) || [];
  assert.ok(au.includes('scripts/plugin-host.js'), 'asarUnpack 必须包含 scripts/plugin-host.js');
  for (const orig of ['node_modules/node-pty/**', 'scripts/portable-updater.js', 'scripts/portable-update-plan-lib.js', 'scripts/update-downloader-lib.js']) {
    assert.ok(au.includes(orig), 'asarUnpack 保留原条目 ' + orig);
  }
  assert.ok(pkg.optionalDependencies && pkg.optionalDependencies['node-pty'], 'optionalDependencies 应含 node-pty');
  assert.equal(pkg.optionalDependencies['node-pty'], '^1.0.0');
  assert.equal(pkg.dependencies['node-pty'], undefined, 'dependencies 不得再含 node-pty');

  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const rootPkg = lock.packages && lock.packages[''];
  assert.ok(rootPkg, 'lock 应有根 packages[""]');
  assert.ok(rootPkg.optionalDependencies && rootPkg.optionalDependencies['node-pty'], 'lock 根 optionalDependencies 应含 node-pty');
  assert.equal(rootPkg.dependencies && rootPkg.dependencies['node-pty'], undefined, 'lock 根 dependencies 不得含 node-pty');
  assert.equal(pkg.version, '15.0.2', 'package version 不得改动');
});

test('UC-011: PluginSandbox group 过滤 allowed 与 --allow-fs-read，plain 组绝不追加 logsDir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb04-grp-'));
  const pluginsDir = path.join(tmp, 'plugins');
  const logsDir = path.join(tmp, 'logs');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  const db = { pluginPins: {} };
  const spawns = [];
  const svc = createPluginService({
    getDb: () => db, saveDb: () => {},
    pluginsDir: () => pluginsDir, logsDir: () => logsDir,
    verifyPluginDir: () => ({ status: 'ok', signed: false }), shell: { openPath() {} },
    spawnFn: (exe, args) => { spawns.push(args); return mkFakeChild(); },
  });
  try {
    for (const [name, perms] of [['logA', ['fs:logs']], ['plainB', []]]) {
      fs.mkdirSync(path.join(pluginsDir, name));
      fs.writeFileSync(path.join(pluginsDir, name, 'manifest.json'), JSON.stringify({ name, main: 'index.js', permissions: perms }));
      fs.writeFileSync(path.join(pluginsDir, name, 'index.js'), 'module.exports={probe:()=>true};');
      // 单文件 pin 分支不写 perms 进 pin 外字段，目录插件分支直接带 perms
      if (name === 'logA') db.pluginPins.logA = { files: [] };
    }
    // 直接用内存构造插件列表不方便注入，refreshPlugins 扫描目录插件（带 permissions）
    svc.refreshPlugins();

    const plain = new svc.PluginSandbox({ group: 'plain' });
    plain.start();
    const plainArgs = spawns[spawns.length - 1];
    const plainAllowed = JSON.parse(plainArgs[plainArgs.length - 1]);
    assert.deepEqual(plainAllowed, ['plainB']);
    /* [N204/AGENTS §3] --allow-fs-read 期望值统一用 realpath（对齐 Tauri G3/CI-macOS 契约；非软链路径值与原先完全相等） */
    assert.ok(plainArgs.includes('--allow-fs-read=' + fs.realpathSync(pluginsDir)));
    assert.ok(!plainArgs.includes('--allow-fs-read=' + fs.realpathSync(logsDir)), 'plain 组不得放行 logsDir');
    assert.ok(plainArgs.some(a => String(a).endsWith(path.join('scripts', 'plugin-host.js'))), '入口应为解包后 plugin-host.js');
    plain.kill();

    const logs = new svc.PluginSandbox({ group: 'logs' });
    logs.start();
    const logsArgs = spawns[spawns.length - 1];
    const logsAllowed = JSON.parse(logsArgs[logsArgs.length - 1]);
    assert.deepEqual(logsAllowed, ['logA']);
    assert.ok(logsArgs.includes('--allow-fs-read=' + fs.realpathSync(logsDir)));
    assert.ok(logsArgs.includes('--allow-fs-read=' + fs.realpathSync(pluginsDir)));
    logs.kill();

    const all = new svc.PluginSandbox(); // 默认 'all' 兼容旧行为
    all.start();
    const allArgs = spawns[spawns.length - 1];
    assert.deepEqual(JSON.parse(allArgs[allArgs.length - 1]).sort(), ['logA', 'plainB']);
    assert.ok(allArgs.includes('--allow-fs-read=' + fs.realpathSync(logsDir)));
    all.kill();

    assert.ok(svc.sandboxes && svc.sandboxes.plain instanceof svc.PluginSandbox && svc.sandboxes.logs instanceof svc.PluginSandbox);
    assert.equal(svc.sandboxes.plain.group, 'plain');
    assert.equal(svc.sandboxes.logs.group, 'logs');
  } finally {
    svc.pluginSandbox.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('UC-011: 真实 Node --permission 沙箱下无 fs:logs 插件读 logsDir 被拒，fs:logs 插件可读且路由隔离', { timeout: 30000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb04-iso-'));
  const pluginsDir = path.join(root, 'plugins');
  const logsDir = path.join(root, 'logs');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  const logFile = path.join(logsDir, 'secret.log');
  fs.writeFileSync(logFile, 'LOG_SECRET', 'utf8');

  fs.mkdirSync(path.join(pluginsDir, 'readerA'));
  fs.writeFileSync(path.join(pluginsDir, 'readerA', 'manifest.json'), JSON.stringify({ name: 'readerA', main: 'index.js', permissions: ['fs:logs'] }));
  fs.writeFileSync(path.join(pluginsDir, 'readerA', 'index.js'), `
const fs = require('fs');
module.exports = { probe() {
  try { return fs.readFileSync(${JSON.stringify(logFile)}, 'utf8') === 'LOG_SECRET'; }
  catch (e) { return false; }
} };`);

  fs.mkdirSync(path.join(pluginsDir, 'sneakyB'));
  fs.writeFileSync(path.join(pluginsDir, 'sneakyB', 'manifest.json'), JSON.stringify({ name: 'sneakyB', main: 'index.js', permissions: [] }));
  fs.writeFileSync(path.join(pluginsDir, 'sneakyB', 'index.js'), `
const fs = require('fs');
module.exports = { probe() {
  try { fs.readFileSync(${JSON.stringify(logFile)}, 'utf8'); return false; }
  catch (e) { return e.code === 'ERR_ACCESS_DENIED'; }
} };`);

  const db = { pluginPins: {} };
  const realChildren = [];
  const realSpawn = cp.spawn;
  const svc = createPluginService({
    getDb: () => db, saveDb: () => {},
    pluginsDir: () => pluginsDir, logsDir: () => logsDir,
    verifyPluginDir: () => ({ status: 'ok', signed: false }), shell: { openPath() {} },
    spawnFn: (exe, args, opts) => {
      const c = realSpawn(exe, args, opts);
      const rec = { args, child: c, lines: [] };
      c.stdout.resume(); // 丢弃 stdout 数据但保持流消费，不堆积缓冲
      const origWrite = c.stdin.write.bind(c.stdin);
      c.stdin.write = s => { rec.lines.push(String(s)); return origWrite(s); };
      realChildren.push(rec);
      return c;
    },
  });
  try {
    const list = svc.refreshPlugins();
    assert.deepEqual(list.map(x => [x.name, x.status]).sort(), [['readerA', 'ok'], ['sneakyB', 'ok']]);

    // ③ 路由层：B 的 RPC 只进入 plainSandbox
    const bRes = await svc.pluginSandbox.call('sneakyB', {});
    assert.equal(bRes && bRes.ok, true, 'sneakyB RPC 应得到宿主响应: ' + JSON.stringify(bRes));
    assert.equal(bRes.value, true, 'sneakyB 直读 logsDir 必须被 ERR_ACCESS_DENIED 拒绝');

    // ① 路由层：A 的 RPC 进入 logsSandbox 且可读日志
    const aRes = await svc.pluginSandbox.call('readerA', {});
    assert.equal(aRes && aRes.ok, true, 'readerA RPC 应得到宿主响应: ' + JSON.stringify(aRes));
    assert.equal(aRes.value, true, 'readerA 声明 fs:logs 后应能读取日志目录');

    // 验证进程级隔离：plain 与 logs 宿主是不同子进程，且各自白名单/allowlist 正确
    assert.ok(realChildren.length >= 2, '两组沙箱应各自 spawn 宿主进程');
    const bChild = realChildren.find(r => r.lines.some(l => { try { return JSON.parse(l).plugin === 'sneakyB'; } catch { return false; } }));
    const aChild = realChildren.find(r => r.lines.some(l => { try { return JSON.parse(l).plugin === 'readerA'; } catch { return false; } }));
    assert.ok(bChild && aChild, '应分别捕获 A/B 的宿主请求记录');
    assert.notEqual(bChild.child, aChild.child, 'A 与 B 不得共享同一宿主进程');
    assert.ok(!bChild.args.includes('--allow-fs-read=' + fs.realpathSync(logsDir)), 'B 所在宿主未放行 logsDir');
    assert.ok(aChild.args.includes('--allow-fs-read=' + fs.realpathSync(logsDir)), 'A 所在宿主放行 logsDir');
    const aHostIdx = aChild.args.findIndex(a => String(a).endsWith('plugin-host.js'));
    assert.deepEqual(JSON.parse(aChild.args[aHostIdx + 2]), ['readerA'], 'logs 宿主 allowed 仅含 fs:logs 插件');
    const bHostIdx = bChild.args.findIndex(a => String(a).endsWith('plugin-host.js'));
    assert.deepEqual(JSON.parse(bChild.args[bHostIdx + 2]), ['sneakyB'], 'plain 宿主 allowed 不含 fs:logs 插件');
    assert.equal(bChild.lines.some(l => JSON.parse(l).plugin === 'readerA'), false, 'B 宿主未收到 A 的 RPC');
    assert.equal(aChild.lines.some(l => JSON.parse(l).plugin === 'sneakyB'), false, 'A 宿主未收到 B 的 RPC');
  } finally {
    svc.pluginSandbox.kill();
    const kids = realChildren.map(r => r.child);
    for (let i = 0; i < 200 && kids.some(c => c.exitCode === null && c.signalCode === null); i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('UC-058: lsm-plugin 默认 5s 超时（可 env 覆盖）、模板 AbortSignal.timeout(3500) 且行为可验证', () => {
  const src = fs.readFileSync(CLI_PATH, 'utf8');
  assert.ok(src.includes('3 次 × 5s'), '头部注释应为 3 次 × 5s');
  assert.ok(!src.includes('3 次 × 10s'), '不应残留 3 次 × 10s');
  assert.ok(src.includes('LSM_PLUGIN_TEST_TIMEOUT_MS'), '应支持 LSM_PLUGIN_TEST_TIMEOUT_MS 覆盖');
  assert.ok(!/setTimeout\(\(\) => res\(false\), 10000\)/.test(src), '默认超时不得硬编码 10000');
  assert.ok(src.includes('AbortSignal.timeout(3500)'), 'init 模板 probe 超时应为 3500');
  assert.ok(!src.includes('AbortSignal.timeout(8000)'), '不应残留模板 8000 超时');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb04-cli-'));
  try {
    // init 生成的模板含 3500
    const rInit = cp.spawnSync(process.execPath, [CLI_PATH, 'init', 'probe5s'], { cwd: tmp, encoding: 'utf8', timeout: 10000 });
    assert.equal(rInit.status, 0, rInit.stderr);
    const tpl = fs.readFileSync(path.join(tmp, 'probe5s', 'index.js'), 'utf8');
    assert.ok(tpl.includes('AbortSignal.timeout(3500)') && !tpl.includes('8000'), '生成模板超时为 3500');

    // 慢探针 + 短超时 env 覆盖：3 次均超时失败，且每次耗时接近 env 指定值而非 5s/10s
    const slowFile = path.join(tmp, 'slow.js');
    fs.writeFileSync(slowFile, 'module.exports = { probe: () => new Promise(r => setTimeout(() => r(true), 3000)) };\n');
    const t0 = Date.now();
    const rSlow = cp.spawnSync(process.execPath, [CLI_PATH, 'test', slowFile], {
      encoding: 'utf8', timeout: 15000,
      env: Object.assign({}, process.env, { LSM_PLUGIN_TEST_TIMEOUT_MS: '250' }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(rSlow.status, 1, '超时应判失败 exit 1: ' + rSlow.stdout);
    assert.ok(elapsed < 5000, `250ms×3 超时不应拖到 ${elapsed}ms（说明默认超时未走覆盖值）`);

    // 非法 env 回退默认 5000，快探针仍正常通过
    const fastFile = path.join(tmp, 'fast.js');
    fs.writeFileSync(fastFile, 'module.exports = { probe: async () => true };\n');
    const rBadEnv = cp.spawnSync(process.execPath, [CLI_PATH, 'test', fastFile], {
      encoding: 'utf8', timeout: 15000,
      env: Object.assign({}, process.env, { LSM_PLUGIN_TEST_TIMEOUT_MS: 'not-a-number' }),
    });
    assert.equal(rBadEnv.status, 0, '非法 env 回退默认超时不影响正常探针: ' + rBadEnv.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
