/** N204 macOS CI 实跑发现：Electron plugin-service --allow-fs-read 未与宿主目录统一 realpath（macOS /var->/private/var 报 ERR_ACCESS_DENIED）与 tauri-migrate 探测无超时契约测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPluginService } = require('../../scripts/plugin-service.js');
const migrateMod = require('../../scripts/tauri-migrate.js');

function makeJunctionSandbox(t, withLogsPerm = false) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'n204-junc-'));
  const realRoot = path.join(base, 'real-plugins');
  const realLogs = path.join(base, 'real-logs');
  fs.mkdirSync(realRoot, { recursive: true });
  fs.mkdirSync(realLogs, { recursive: true });
  const linkRoot = path.join(base, 'link-plugins');
  const linkLogs = path.join(base, 'link-logs');
  fs.symlinkSync(realRoot, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(realLogs, linkLogs, process.platform === 'win32' ? 'junction' : 'dir');
  const name = 'linkp';
  fs.mkdirSync(path.join(realRoot, name));
  fs.writeFileSync(path.join(realRoot, name, 'manifest.json'), JSON.stringify({ name, main: 'index.js', permissions: withLogsPerm ? ['fs:logs'] : [] }));
  fs.writeFileSync(path.join(realRoot, name, 'index.js'), 'module.exports = { probe: () => true };');
  fs.writeFileSync(path.join(realLogs, 'app.log'), 'ok');
  const db = { pluginPins: {} };
  const svc = createPluginService({
    getDb: () => db, saveDb: () => {}, pluginsDir: () => linkRoot, logsDir: () => linkLogs,
    verifyPluginDir: () => ({ status: 'ok', signed: false }),
  });
  t.after(() => {
    try { svc.pluginSandbox.kill(); } catch {}
    try { svc.sandboxes.plain.kill(); } catch {}
    try { svc.sandboxes.logs.kill(); } catch {}
    for (const lp of [linkLogs, linkRoot]) {
      try { fs.unlinkSync(lp); } catch { try { fs.rmdirSync(lp); } catch {} }
    }
    try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
  });
  return { svc, linkRoot, linkLogs, realRoot, realLogs, name };
}

test('N204-PERM1 PluginSandbox 的 --allow-fs-read 与传给宿主的插件目录参数统一为 realpath（含 logsDir）', t => {
  const { svc, linkRoot, linkLogs } = makeJunctionSandbox(t, true);
  const realLinkRoot = fs.realpathSync(linkRoot);
  const realLinkLogs = fs.realpathSync(linkLogs);
  assert.notEqual(realLinkRoot, linkRoot, 'junction/symlink 应解析出不同的真实路径（本测试前置成立）');

  // 用桩 spawnFn 捕获三组沙箱参数（先 kill 真实宿主）
  try { svc.pluginSandbox.kill(); } catch {}
  try { svc.sandboxes.plain.kill(); } catch {}
  const spawns = [];
  const fakeChild = () => {
    const c = { stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {}, pid: 12345 };
    return c;
  };
  const svcStub = createPluginService({
    getDb: () => ({ pluginPins: {} }), saveDb: () => {},
    pluginsDir: () => linkRoot, logsDir: () => linkLogs,
    verifyPluginDir: () => ({ status: 'ok', signed: false }),
    spawnFn: (exe, args) => { spawns.push(args); return fakeChild(); },
  });
  t.after(() => { try { svcStub.pluginSandbox.kill(); } catch {} try { svcStub.sandboxes.logs.kill(); } catch {} });
  svcStub.refreshPlugins();
  const logsBox = new svcStub.PluginSandbox({ group: 'logs' });
  logsBox.start();
  assert.ok(spawns.length >= 1);
  const args = spawns[spawns.length - 1];
  assert.ok(args.includes('--allow-fs-read=' + realLinkRoot), '插件目录授权须用 realpath：' + JSON.stringify(args));
  assert.ok(args.includes('--allow-fs-read=' + realLinkLogs), 'logsDir 授权须用 realpath');
  assert.ok(args.includes('--allow-fs-read=' + path.resolve(linkRoot)), '同时包含字面路径形式以兼容插件内 readFileSync(字面路径)（同一目标目录）');
  const hostIdx = args.findIndex(a => String(a).endsWith('plugin-host.js'));
  assert.ok(hostIdx > 0);
  assert.equal(args[hostIdx + 1], realLinkRoot, '传给宿主 argv 的插件目录须与授权目录同为 realpath');
  logsBox.kill();
});

test('N204-PERM2 真实 plugin-host 子进程在 junction/symlink 插件根目录下仍能加载并执行 probe（防 macOS /var 软链 ERR_ACCESS_DENIED）', async t => {
  const { svc, name } = makeJunctionSandbox(t, false);
  svc.refreshPlugins();
  const list = svc.getPlugins();
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'ok');
  const r = await svc.pluginSandbox.plainSandbox.call(name, {});
  assert.equal(r && r.ok, true, 'junction/软链插件根下真实宿主 probe 应成功：' + JSON.stringify(r));
  assert.equal(r.value, true);
});

test('N204-MIG1 tauri-migrate 环境探测 hasCommand 带硬超时，工具 --version 卡死时在超时内返回 false 且不误判真工具', () => {
  assert.equal(typeof migrateMod.hasCommand, 'function', 'tauri-migrate.js 须导出可测的 hasCommand(cmd, args, timeoutMs)');
  const t0 = Date.now();
  assert.equal(migrateMod.hasCommand(process.execPath, ['--version'], 3000), true, 'node --version 应立即返回 true');
  assert.ok(Date.now() - t0 < 3000, '正向 --version 探测也须在超时窗口内返回');
  const t1 = Date.now();
  const blocked = migrateMod.hasCommand(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], 500);
  const dt = Date.now() - t1;
  assert.equal(blocked, false, '超时被杀的探测命令须返回 false');
  assert.ok(dt < 3000, '500ms 超时的卡死探测须在 3s 内返回（实际 ' + dt + 'ms）');
  assert.equal(migrateMod.hasCommand('definitely-not-a-real-binary-n204-xyz', ['--version'], 1000), false, '不存在命令返回 false');
});

test('N204-PERM3 符号链接/junction 字面路径读日志在 fs:logs 组放行且写仍被拒，plain 组同路径读取仍 ERR_ACCESS_DENIED', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'n204-loglink-'));
  const realPlugins = path.join(base, 'real-plugins');
  const realLogs = path.join(base, 'real-logs');
  fs.mkdirSync(path.join(realPlugins, 'reader'), { recursive: true });
  fs.mkdirSync(path.join(realPlugins, 'sneaky'), { recursive: true });
  fs.mkdirSync(realLogs, { recursive: true });
  const linkPlugins = path.join(base, 'link-plugins');
  const linkLogs = path.join(base, 'link-logs');
  fs.symlinkSync(realPlugins, linkPlugins, process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(realLogs, linkLogs, process.platform === 'win32' ? 'junction' : 'dir');
  const literalLogFile = path.join(linkLogs, 'svc.log');  // 故意用带链接的字面路径传给 readFileSync（与测试插件硬编码一致）
  fs.writeFileSync(literalLogFile, 'LOGOK');
  fs.writeFileSync(path.join(realPlugins, 'reader', 'manifest.json'), JSON.stringify({ name: 'reader', main: 'index.js', permissions: ['fs:logs'] }));
  fs.writeFileSync(path.join(realPlugins, 'reader', 'index.js'), `
const fs = require('fs');
module.exports = { probe() {
  try {
    const v = fs.readFileSync(${JSON.stringify(literalLogFile)}, 'utf8');
    let writeDenied = false;
    try { fs.writeFileSync(${JSON.stringify(path.join(linkLogs, 'pwn.txt'))}, 'x'); } catch (e) { writeDenied = e.code === 'ERR_ACCESS_DENIED'; }
    return v === 'LOGOK' && writeDenied;
  } catch (e) { return false; }
} };`);
  fs.writeFileSync(path.join(realPlugins, 'sneaky', 'manifest.json'), JSON.stringify({ name: 'sneaky', main: 'index.js', permissions: [] }));
  fs.writeFileSync(path.join(realPlugins, 'sneaky', 'index.js'), `
const fs = require('fs');
module.exports = { probe() {
  try { fs.readFileSync(${JSON.stringify(literalLogFile)}, 'utf8'); return false; }
  catch (e) { return e.code === 'ERR_ACCESS_DENIED'; }
} };`);
  const svc = createPluginService({
    getDb: () => ({ pluginPins: {} }), saveDb: () => {},
    pluginsDir: () => linkPlugins, logsDir: () => linkLogs,
    verifyPluginDir: () => ({ status: 'ok', signed: false }), shell: { openPath() {} },
  });
  t.after(() => {
    try { svc.pluginSandbox.kill(); } catch {}
    try { svc.sandboxes.plain.kill(); } catch {}
    try { svc.sandboxes.logs.kill(); } catch {}
    for (const lp of [linkLogs, linkPlugins]) { try { fs.unlinkSync(lp); } catch { try { fs.rmdirSync(lp); } catch {} } }
    try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
  });
  svc.refreshPlugins();
  const b = await svc.pluginSandbox.call('sneaky', {});
  assert.equal(b && b.ok, true, 'plain 组 RPC 正常响应');
  assert.equal(b.value, true, '无 fs:logs 权限插件读符号链接日志仍须 ERR_ACCESS_DENIED（安全边界不变）');
  const a = await svc.pluginSandbox.call('reader', {});
  assert.equal(a && a.ok, true, 'fs:logs 组 RPC 正常响应');
  assert.equal(a.value, true, 'fs:logs 插件按字面链接路径读日志须成功且写日志目录仍被拒：' + JSON.stringify(a));
  assert.equal(fs.existsSync(path.join(realLogs, 'pwn.txt')), false);
});
