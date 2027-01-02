/** N205 自定义数据存储位置与便携默认程序所在文件夹核心测试（全部使用临时目录，绝不触碰真实用户目录） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

let lib = null;
try { lib = require('../../scripts/data-dir-lib.js'); } catch { lib = null; }
function needLib() { assert.ok(lib, 'scripts/data-dir-lib.js 须存在并导出核心函数'); return lib; }

function mkTmp(prefix = 'n205-dd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function rmTmp(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }

test('N205-CORE-1 resolveStartupUserData 优先级：HEADLESS 隔离最高 > CLI/env > 自定义指针 > 便携默认程序目录/data > 系统默认', () => {
  const L = needLib();
  const fakeRoot = path.join(os.tmpdir(), 'n205-fake-abs');
  const sysDef = path.join(fakeRoot, 'SysRoaming', 'OpsDeck');
  const headlessDir = path.join(fakeRoot, 'headless-iso');
  const abs = (...xs) => path.join(fakeRoot, ...xs);
  const common = { headless: false, systemDefaultDir: sysDef, env: {}, argv: [], isPackaged: false, buildConfig: { win: { target: ['zip'] } }, platform: 'win32', exePath: abs('Dev', 'electron.exe') };

  // 1) HEADLESS 即便有 LSM_DATA_DIR 与自定义指针也必须用隔离目录，且指针文件也在隔离目录内
  const h = L.resolveStartupUserData({
    ...common, headless: true, headlessUserData: headlessDir, env: { LSM_DATA_DIR: abs('ShouldNotUse') },
    pointerText: JSON.stringify({ dataDir: abs('PointerAlsoNotUse') }),
  });
  assert.equal(h.mode, 'headless');
  assert.equal(path.resolve(h.dir), path.resolve(headlessDir));
  assert.ok(path.resolve(h.pointerFile).startsWith(path.resolve(headlessDir) + path.sep), 'HEADLESS 指针文件必须在隔离目录内');

  // 2) CLI --data-dir= 与 --data-dir 形式及 env.LSM_DATA_DIR 优先于持久化指针（platform 用当前平台语义解析绝对路径）
  const cBase = { ...common, platform: process.platform };
  const c1 = L.resolveStartupUserData({ ...cBase, argv: ['electron', '--data-dir=' + abs('CliData')], env: { LSM_DATA_DIR: abs('EnvData') }, pointerText: JSON.stringify({ dataDir: abs('PtrData') }) });
  assert.equal(c1.mode, 'override');
  assert.equal(path.resolve(c1.dir), path.resolve(abs('CliData')));
  const c2 = L.resolveStartupUserData({ ...cBase, argv: ['electron', '--data-dir', abs('CliData2')], env: { LSM_DATA_DIR: abs('EnvData') }, pointerText: JSON.stringify({ dataDir: abs('PtrData') }) });
  assert.equal(path.resolve(c2.dir), path.resolve(abs('CliData2')));
  const c3 = L.resolveStartupUserData({ ...cBase, env: { LSM_DATA_DIR: abs('EnvData') }, pointerText: JSON.stringify({ dataDir: abs('PtrData') }) });
  assert.equal(path.resolve(c3.dir), path.resolve(abs('EnvData')));

  // 3) 自定义指针生效（非便携默认环境）
  const p1 = L.resolveStartupUserData({ ...cBase, pointerText: JSON.stringify({ version: 1, dataDir: abs('PtrData') }) });
  assert.equal(p1.mode, 'custom');
  assert.equal(path.resolve(p1.dir), path.resolve(abs('PtrData')));

  // 4) 便携打包 zip 默认 <程序所在文件夹>/data（便携路径语义用平台无关方式构造）
  const pExe = path.join(fakeRoot, 'PortableApp', 'OpsDeck.exe');
  const portableCfg = { platform: process.platform, isPackaged: true, buildConfig: { lsmBuildTarget: process.platform === 'win32' ? 'zip' : 'zip' }, exePath: pExe };
  const pt = L.resolveStartupUserData({ ...common, ...portableCfg, buildConfig: { win: { target: ['zip'] }, lsmBuildTarget: 'zip' } });
  if (process.platform === 'win32') {
    assert.equal(pt.mode, 'portable-default');
    assert.equal(path.resolve(pt.dir), path.resolve(path.join(fakeRoot, 'PortableApp', 'data')), '便携默认须在程序所在文件夹下的 data 目录');
    assert.equal(path.resolve(pt.resetDefaultDir), path.resolve(path.join(fakeRoot, 'PortableApp', 'data')));
  }
  // PORTABLE_EXECUTABLE_DIR 显式存在时跨平台均作为便携根
  const ptEnv = L.resolveStartupUserData({ ...common, isPackaged: true, platform: process.platform, exePath: pExe, portableExecutableDir: path.join(fakeRoot, 'LauncherDir') });
  assert.equal(path.resolve(ptEnv.dir), path.resolve(path.join(fakeRoot, 'LauncherDir', 'data')), 'PORTABLE_EXECUTABLE_DIR 指定时默认数据在 <便携根>/data');

  // 5) 非便携（NSIS、未打包 dev）走系统默认
  const nsis = L.resolveStartupUserData({ ...cBase, isPackaged: true, buildConfig: { lsmBuildTarget: 'nsis', win: { target: ['nsis'] } }, exePath: pExe });
  assert.equal(nsis.mode, 'default');
  assert.equal(path.resolve(nsis.dir), path.resolve(sysDef));
  assert.equal(path.resolve(nsis.resetDefaultDir), path.resolve(sysDef));
  const dev = L.resolveStartupUserData({ ...cBase, isPackaged: false, buildConfig: { lsmBuildTarget: 'zip' } });
  assert.equal(dev.mode, 'default');

  // 6) 损坏/非法指针 fail-safe 回退默认并给 warning，绝不抛异常（根目录取当前平台根）
  const bad = L.resolveStartupUserData({ ...cBase, pointerText: '{bad json' });
  assert.equal(bad.mode, 'default');
  assert.ok(bad.warning && bad.warning.length > 0, '损坏指针须给出可展示 warning');
  const rootStr = path.parse(os.tmpdir()).root;
  const rootPtr = L.resolveStartupUserData({ ...cBase, pointerText: JSON.stringify({ dataDir: rootStr }) });
  assert.equal(rootPtr.mode, 'default');
  assert.ok(rootPtr.warning, '磁盘根目录指针须被拒绝并告警');
});

test('N205-CORE-2 validateCustomDataDir 拒绝相对路径/根目录/空/NUL，copyData 时拒绝与当前目录互为父子', () => {
  const L = needLib();
  assert.equal(L.validateCustomDataDir('', {}).ok, false);
  assert.equal(L.validateCustomDataDir('relative/path', {}).ok, false);
  assert.equal(L.validateCustomDataDir(path.parse(process.cwd()).root, {}).ok, false);
  assert.equal(L.validateCustomDataDir('bad\0dir', {}).ok, false);
  const base = mkTmp('n205-val-');
  try {
    const cur = path.join(base, 'cur');
    const dst = path.join(base, 'dst');
    assert.equal(L.validateCustomDataDir(`"${dst}"`, { currentDir: cur, copyData: true }).ok, true, '拖拽带引号路径应去引号并规范化');
    assert.equal(L.validateCustomDataDir(path.join(cur, 'sub'), { currentDir: cur, copyData: true }).ok, false, 'copyData 时目标为当前子目录须拒绝（防递归复制）');
    assert.equal(L.validateCustomDataDir(path.join(cur, 'sub'), { currentDir: cur, copyData: false }).ok, true, '不复制数据时子目录可用于新启动位置');
    assert.equal(L.validateCustomDataDir(base, { currentDir: cur, copyData: true }).ok, false, 'copyData 时目标为当前父目录须拒绝');
  } finally { rmTmp(base); }
});

test('N205-CORE-3 applyDataDirChange 先 saveDb(true) 再白名单复制、原子写指针后才调度重启，不动 Chromium 缓存与源目录', async () => {
  const L = needLib();
  const base = mkTmp('n205-apply-');
  try {
    const cur = path.join(base, 'current-userdata');
    const dst = path.join(base, 'custom-data');
    fs.mkdirSync(cur, { recursive: true });
    fs.writeFileSync(path.join(cur, 'data.json'), '{"version":9,"services":[{"id":"svc1"}]}');
    fs.writeFileSync(path.join(cur, 'data.json.bak'), '{"version":9}');
    fs.writeFileSync(path.join(cur, 'vault.lsm'), 'VAULTBIN');
    fs.writeFileSync(path.join(cur, 'runtime-config.local.json'), '{}');
    for (const d of ['icons', 'logs', 'plugins', 'analysis']) {
      fs.mkdirSync(path.join(cur, d), { recursive: true });
      fs.writeFileSync(path.join(cur, d, 'f.txt'), d + '-content');
    }
    // Chromium 缓存/锁与更新缓存：必须不被复制
    for (const d of ['Cache', 'GPUCache', 'update-center']) {
      fs.mkdirSync(path.join(cur, d), { recursive: true });
      fs.writeFileSync(path.join(cur, d, 'junk.bin'), 'CHROMIUM_OR_UPDATE_CACHE');
    }
    fs.writeFileSync(path.join(cur, 'Cookies'), 'SQLITE_COOKIE');
    fs.writeFileSync(path.join(cur, 'SingletonLock'), 'LOCK');

    const ptrFile = path.join(base, 'sys-default', 'data-location.json');
    const order = [];
    const r = await L.applyDataDirChange({
      spec: { action: 'set', path: dst, copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: path.join(base, 'reset-default'), pointerFile: ptrFile,
      saveDb: imm => { order.push('saveDb:' + imm); return Promise.resolve(); },
      scheduleRelaunch: () => {
        order.push('relaunch');
        assert.ok(fs.existsSync(ptrFile), '调度重启时指针文件必须已真实落盘');
      },
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.needRestart, true);
    assert.equal(r.restarting, true);
    assert.deepEqual(order, ['saveDb:true', 'relaunch'], '必须先立即落盘再复制写指针，指针落盘后才调度重启');
    const ptrJson = JSON.parse(fs.readFileSync(ptrFile, 'utf8'));
    assert.equal(path.resolve(ptrJson.dataDir), path.resolve(dst));

    assert.equal(JSON.parse(fs.readFileSync(path.join(dst, 'data.json'), 'utf8')).services[0].id, 'svc1');
    assert.equal(fs.readFileSync(path.join(dst, 'vault.lsm'), 'utf8'), 'VAULTBIN');
    assert.equal(fs.readFileSync(path.join(dst, 'logs', 'f.txt'), 'utf8'), 'logs-content');
    for (const forbidden of ['Cache', 'GPUCache', 'update-center', 'Cookies', 'SingletonLock']) {
      assert.equal(fs.existsSync(path.join(dst, forbidden)), false, `不得复制 Chromium/更新缓存项 ${forbidden}`);
    }
    assert.ok(fs.existsSync(path.join(cur, 'data.json')), '源目录绝不删除/移动，保留原数据可回退');

    // reset 移除指针：restore default 不触发重启（restart:false 时不调 scheduleRelaunch）
    let relaunchCalls = 0;
    const rr = await L.applyDataDirChange({
      spec: { action: 'reset', copyData: false, restart: false },
      currentDir: dst, resetDefaultDir: dst, pointerFile: ptrFile, saveDb: () => Promise.resolve(),
      scheduleRelaunch: () => { relaunchCalls++; },
    });
    assert.equal(rr.ok, true);
    assert.equal(fs.existsSync(ptrFile), false, 'reset 后应移除自定义指针文件');
    assert.equal(relaunchCalls, 0, 'restart:false 绝不调度重启');
  } finally { rmTmp(base); }
});

test('N205-CORE-4 applyDataDirChange 目标不可写/嵌套复制/复制 data.json 失败时不写指针也不调度重启（fail-closed）', async () => {
  const L = needLib();
  const base = mkTmp('n205-fail-');
  try {
    const cur = path.join(base, 'cur');
    fs.mkdirSync(cur, { recursive: true });
    fs.writeFileSync(path.join(cur, 'data.json'), '{"ok":true}');
    const ptrDir = path.join(base, 'ptr');
    fs.mkdirSync(ptrDir, { recursive: true });
    const ptrFile = path.join(ptrDir, 'data-location.json');
    fs.writeFileSync(ptrFile, JSON.stringify({ version: 1, dataDir: path.join(base, 'previous') }), 'utf8');
    const beforePtr = fs.readFileSync(ptrFile, 'utf8');
    let relaunches = 0;
    const common = { currentDir: cur, resetDefaultDir: cur, pointerFile: ptrFile, saveDb: () => Promise.resolve(), scheduleRelaunch: () => { relaunches++; } };

    // 目标父路径是文件 → mkdir 失败
    const fileBlocker = path.join(base, 'not-a-dir');
    fs.writeFileSync(fileBlocker, 'file');
    const r1 = await L.applyDataDirChange({ ...common, spec: { action: 'set', path: path.join(fileBlocker, 'sub'), copyData: true, restart: true } });
    assert.equal(r1.ok, false);
    assert.equal(fs.readFileSync(ptrFile, 'utf8'), beforePtr, '失败时原指针不得改动');
    assert.equal(relaunches, 0);

    // 嵌套复制（目标在源目录内）→ 拒绝
    const r2 = await L.applyDataDirChange({ ...common, spec: { action: 'set', path: path.join(cur, 'nested-target'), copyData: true, restart: true } });
    assert.equal(r2.ok, false);
    assert.equal(relaunches, 0);

    // 相对路径/根目录拒绝
    const r3 = await L.applyDataDirChange({ ...common, spec: { action: 'set', path: 'not-absolute-xyz', copyData: true, restart: true } });
    assert.equal(r3.ok, false);
  } finally { rmTmp(base); }
});

test('N205-PORT-1 applyStagedTree 嵌套 preservePaths 不被父目录 cpSync 绕过且受保护项不进备份', () => {
  const { applyStagedTree } = require('../../scripts/portable-update-plan-lib.js');
  const tmp = mkTmp('n205-preserve-');
  try {
    const inst = path.join(tmp, 'inst'), staged = path.join(tmp, 'staged'), backup = path.join(tmp, 'backup');
    fs.mkdirSync(path.join(inst, 'resources', 'custom-data'), { recursive: true });
    fs.mkdirSync(path.join(inst, 'data', 'update-center'), { recursive: true });
    fs.mkdirSync(path.join(staged, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(inst, 'resources', 'app.asar'), 'OLD-ASAR');
    fs.writeFileSync(path.join(inst, 'resources', 'custom-data', 'cfg.json'), 'USER-NESTED-KEEP');
    fs.writeFileSync(path.join(staged, 'resources', 'app.asar'), 'NEW-ASAR');
    fs.writeFileSync(path.join(staged, 'resources', 'custom-data'), 'SHOULD-NEVER-REPLACE'); // 文件占用同名以暴露父目录绕过
    fs.writeFileSync(path.join(inst, 'data', 'u.json'), 'DATA-KEEP');
    fs.writeFileSync(path.join(inst, 'data', 'update-center', 'prev.txt'), 'OLD-BACKUP-CACHE');

    const r = applyStagedTree(staged, inst, backup, { preservePaths: ['resources/custom-data', 'data'] });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(fs.readFileSync(path.join(inst, 'resources', 'app.asar'), 'utf8'), 'NEW-ASAR', '未保护文件照常更新');
    assert.ok(fs.statSync(path.join(inst, 'resources', 'custom-data')).isDirectory(), '受保护嵌套目录不被父目录 cpSync 覆盖成文件');
    assert.equal(fs.readFileSync(path.join(inst, 'resources', 'custom-data', 'cfg.json'), 'utf8'), 'USER-NESTED-KEEP');
    assert.equal(fs.readFileSync(path.join(inst, 'data', 'u.json'), 'utf8'), 'DATA-KEEP');
    assert.equal(fs.existsSync(path.join(backup, 'data')), false, '受保护数据目录不进入备份（防 update-center 自拷贝膨胀）');
    assert.equal(fs.existsSync(path.join(backup, 'resources', 'custom-data')), false, '受保护嵌套目录不进入备份');
    assert.equal(fs.readFileSync(path.join(backup, 'resources', 'app.asar'), 'utf8'), 'OLD-ASAR', '非保护旧文件仍正常备份');
  } finally { rmTmp(tmp); }
});

test('N205-PORT-2 computePortableProtection 自动把 installDir 内 userData 入保护，staging/backup 位于程序目录外 tmpDir', () => {
  const L = needLib();
  const tmpDir = path.join(os.tmpdir(), 'n205-tmp-root');
  const inst = path.join(os.tmpdir(), 'n205-port-root', 'OpsDeck');
  const ud = path.join(inst, 'data');
  const r = L.computePortableProtection({ installDir: inst, userDataDir: ud, configuredPreserve: ['keep.cfg', 'data'], tmpDir, ts: 12345 });
  assert.ok(r.preservePaths.includes('keep.cfg'));
  assert.ok(r.preservePaths.some(p => p === 'data'), '位于 installDir 内的 userData 相对路径 data 须自动加入 preservePaths');
  assert.equal(r.preservePaths.filter(p => p === 'data').length, 1, '重复项去重');
  assert.ok(path.resolve(r.stagingDir).startsWith(path.resolve(tmpDir) + path.sep), 'stagingDir 在 tmpDir 下（程序目录外）');
  assert.ok(path.resolve(r.backupDir).startsWith(path.resolve(tmpDir) + path.sep), 'backupDir 在 tmpDir 下（程序目录外）');
  assert.ok(!path.resolve(r.stagingDir).startsWith(path.resolve(inst) + path.sep), 'stagingDir 不在 installDir 内');
  assert.ok(!path.resolve(r.backupDir).startsWith(path.resolve(inst) + path.sep), 'backupDir 不在 installDir 内');

  const out = L.computePortableProtection({ installDir: inst, userDataDir: path.join(os.tmpdir(), 'other-appdata', 'OpsDeck'), configuredPreserve: [], tmpDir, ts: 1 });
  assert.ok(!out.preservePaths.some(p => p === 'data'), 'userData 不在程序目录内时不强加 data');
});

test('N205-MAIN-1 main.js 在 configureRuntimeConfig 前解析并设置自定义 userData，update-service 使用便携保护纯函数', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'main.js'), 'utf8');
  const iSet = mainSrc.indexOf('resolveStartupUserData');
  const iCfg = mainSrc.indexOf("configureRuntimeConfig({ userDataDir: app.getPath('userData') })");
  assert.ok(iSet > 0 && iCfg > iSet, 'main.js 须在 configureRuntimeConfig 之前调用 resolveStartupUserData 解析数据目录');
  const between = mainSrc.slice(iSet, iCfg);
  assert.ok(between.includes("app.setPath('userData'"), '启动解析块须调用 app.setPath(userData) 生效');

  const upSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'update-service.js'), 'utf8');
  assert.ok(upSrc.includes('computePortableProtection'), 'update-service buildPortablePlan 须使用 computePortableProtection 计算保护清单与外移 staging/backup');
});
