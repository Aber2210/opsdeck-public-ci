/** N206-B：E4 GitHub Actions 干净 Windows VM 生命周期与便携/自定义数据目录验证脚本/工作流契约测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..', '..');

test('N206-E4-U1 parseE4Args 校验 NSIS/portable 必填参数并默认推导下一补丁版本', () => {
  const L = require('../../scripts/e4-win-lifecycle-lib.js');
  const ns = L.parseE4Args(['--mode', 'nsis', '--installer-dir', 'a', '--next-installer-dir', 'b', '--work', 'w', '--report', 'r.json']);
  assert.equal(ns.mode, 'nsis');
  assert.equal(ns.oldVersion, '0.1.0', '默认期望旧版本来自 releaseVersion 初值 0.1.0');
  assert.equal(ns.newVersion, '0.1.1', '默认升级目标版本由 patch bump 推导为 0.1.1');
  assert.throws(() => L.parseE4Args(['--mode', 'nsis', '--installer-dir', 'a', '--work', 'w', '--report', 'r.json']), /--next-installer-dir|升级/);

  const pp = L.parseE4Args(['--mode', 'portable', '--zip-dir', 'z', '--work', 'w', '--report', 'r.json']);
  assert.equal(pp.mode, 'portable');
  assert.equal(pp.zipDir, 'z');
  assert.throws(() => L.parseE4Args(['--mode', 'linux', '--work', 'w', '--report', 'r.json']), /mode/);
  assert.throws(() => L.parseE4Args(['--mode', 'portable', '--work', 'w', '--report', 'r.json']), /--zip-dir/);
});

test('N206-E4-U2 干净预检与运行时非 HEADLESS 断言逻辑精确判定', () => {
  const L = require('../../scripts/e4-win-lifecycle-lib.js');
  assert.equal(L.evaluateCleanPreconditions({ sysUserDataExists: false, installRegExists: false, installDirExists: false }).ok, true);
  const dirty = L.evaluateCleanPreconditions({ sysUserDataExists: true, installRegExists: false, installDirExists: false });
  assert.equal(dirty.ok, false);
  assert.ok(dirty.problems.length >= 1);

  const goodInfo = { version: '0.1.0', userData: path.join('C:', 'Users', 'u', 'AppData', 'Roaming', 'OpsDeck'), isPackaged: true, headless: false };
  assert.equal(L.checkRuntimeInfo(goodInfo, { expectedVersion: '0.1.0', expectedUserData: goodInfo.userData }).ok, true);
  const wrongVer = L.checkRuntimeInfo({ ...goodInfo, version: '15.0.2' }, { expectedVersion: '0.1.0', expectedUserData: goodInfo.userData });
  assert.equal(wrongVer.ok, false);
  const hl = L.checkRuntimeInfo({ ...goodInfo, headless: true }, { expectedVersion: '0.1.0', expectedUserData: goodInfo.userData });
  assert.equal(hl.ok, false, 'HEADLESS 隔离启动不得冒充真实非 HEADLESS 安装测试');

  assert.equal(L.expectedPortableUserData(path.join('D:', 'Portable Apps', 'OpsDeck App', 'OpsDeck.exe')), path.join('D:', 'Portable Apps', 'OpsDeck App', 'data'));
});

test('N206-E4-U3 指针文件断言、种子保留与 E4 报告完整性校验有效', () => {
  const L = require('../../scripts/e4-win-lifecycle-lib.js');
  const dir = path.join(os_tmp(), 'my custom data');
  assert.equal(L.verifyPointerText(JSON.stringify({ version: 1, dataDir: dir }), dir).ok, true);
  assert.equal(L.verifyPointerText(JSON.stringify({ version: 1, dataDir: dir }), null).ok, false);
  assert.equal(L.verifyPointerText('not json', dir).ok, false);
  assert.equal(L.verifySeedPreserved([{ id: 'x1', name: 'E4-Seed-DataDir' }], 'E4-Seed-DataDir'), true);
  assert.equal(L.verifySeedPreserved([{ id: 'x1', name: 'other' }], 'E4-Seed-DataDir'), false);

  const env = L.buildCleanElectronEnv({ PATH: '/bin', LSM_E2E: '1', LSM_SMOKE: '1', LSM_BENCH: '1', PORTABLE_EXECUTABLE_DIR: '/p' });
  assert.equal(env.PATH, '/bin');
  assert.ok(!('LSM_E2E' in env) && !('LSM_SMOKE' in env) && !('LSM_BENCH' in env) && !('PORTABLE_EXECUTABLE_DIR' in env), '剥离会触发 HEADLESS 或篡改便携识别的环境变量');
  assert.equal(env.ELECTRON_DISABLE_SANDBOX, '1');

  const reqIds = L.requiredStepIds('nsis');
  const rep = { ok: true, mode: 'nsis', steps: reqIds.map(id => ({ id, ok: true })) };
  assert.equal(L.validateE4Report(rep, 'nsis').ok, true);
  const badRep = { ok: false, mode: 'nsis', steps: reqIds.map(id => ({ id, ok: id !== reqIds[2] })) };
  const badV = L.validateE4Report(badRep, 'nsis');
  assert.equal(badV.ok, false, '任一步骤失败时报告验证必须判失败（防假全绿）');
  assert.ok(badV.missingOrFailed.includes(reqIds[2]));
});

function os_tmp() { return require('os').tmpdir(); }

test('N206-E4-U4 buildCandidatePlan 从 package.json.releaseVersion 推导 v 与下一补丁升级包', () => {
  const B = require('../../scripts/build-e2-release-candidates.js');
  const plan = B.computeCandidatePlan({ releaseVersion: '0.1.0', version: '15.0.2', productName: 'OpsDeck', build: {} }, '/tmp/out-root');
  assert.equal(plan.releaseVersion, '0.1.0');
  assert.equal(plan.upgradeVersion, '0.1.1');
  assert.deepEqual(plan.packages.map(p => p.dirName).sort(), ['v0.1.0-nsis', 'v0.1.0-zip', 'v0.1.1-nsis-upgrade'].sort());
  assert.throws(() => B.computeCandidatePlan({ version: '15.0.2' }, '/tmp/x'), /releaseVersion/);
});

test('N206-E4-U5 CLI --help 与 --dry-plan 在当前平台可执行且不触碰系统', () => {
  const cli = path.join(ROOT, 'scripts/e4-win-lifecycle.js');
  const h = cp.spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(h.status, 0, '--help exit 0');
  const dp = cp.spawnSync(process.execPath, [cli, '--dry-plan', '--mode', 'nsis'], { encoding: 'utf8' });
  assert.equal(dp.status, 0, '--dry-plan exit 0: ' + dp.stderr);
  const plan = JSON.parse(dp.stdout.trim());
  assert.equal(plan.mode, 'nsis');
  assert.ok(Array.isArray(plan.steps) && plan.steps.length >= 7, 'dry-plan 列出 NSIS 完整步骤序列');
});

test('N206-E4-U6 e2-cleanvm-lifecycle.yml 工作流最小权限、fresh Windows job、产物传递与报告上传契约', () => {
  const wfPath = path.join(ROOT, '.github', 'workflows', 'e2-cleanvm-lifecycle.yml');
  const raw = fs.readFileSync(wfPath, 'utf8');
  const doc = yaml.load(raw);
  assert.equal((doc.permissions || {}).contents, 'read', 'workflow 顶层 contents: read 最小权限');
  const onCfg = doc.on || doc[true];
  assert.ok(onCfg && onCfg.workflow_dispatch !== undefined, '支持 workflow_dispatch 手动触发');
  assert.ok(!doc.jobs.release, '不在该工作流内直接创建公开/私有 GitHub Release（发布隔离在独立验收后执行）');

  const b = doc.jobs['build-release-candidates'];
  assert.equal(b['runs-on'], 'windows-latest');
  assert.ok(b.steps.some(s => String(s.run || '').includes('build-e2-release-candidates.js')), 'build job 调用候选包构建脚本');
  const uploads = b.steps.filter(s => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-artifact'));
  assert.ok(uploads.length >= 3, '至少分别上传便携 zip、NSIS 安装包与升级 NSIS 产物');

  for (const [jk, needText] of [['e4-nsis-clean-vm', '--mode nsis'], ['e4-portable-clean-vm', '--mode portable']]) {
    const job = doc.jobs[jk];
    assert.ok(job, `存在 ${jk} job`);
    assert.equal(job['runs-on'], 'windows-latest');
    assert.equal(job.needs, 'build-release-candidates');
    assert.ok(job.steps.some(s => typeof s.uses === 'string' && s.uses.startsWith('actions/download-artifact')), `${jk} 下载构建产物实测`);
    const runStep = job.steps.find(s => String(s.run || '').includes('scripts/e4-win-lifecycle.js') && String(s.run || '').includes(needText));
    assert.ok(runStep, `${jk} 以 ${needText} 运行生命周期实测脚本`);
    const up = job.steps.find(s => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-artifact'));
    assert.ok(up && String(up.if || '').includes('always()'), `${jk} 无论成败都上传 E4 JSON 报告供审计`);
  }
});

test('N206-E4-FIX writeStageDir 重新生成无自引用的 SHA256SUMS 且条目哈希全部真实匹配', () => {
  const fs = require('fs');
  const os = require('os');
  const crypto = require('crypto');
  const B = require('../../scripts/build-e2-release-candidates.js');
  assert.equal(typeof B.writeStageDir, 'function', '导出 writeStageDir 供单测直接核验');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'n206-stg-'));
  try {
    const srcDir = path.join(base, 'src'); fs.mkdirSync(srcDir);
    fs.writeFileSync(path.join(srcDir, 'OpsDeck-0.1.0-win-x64.exe'), 'nsis-binary-bytes');
    fs.writeFileSync(path.join(srcDir, 'latest.yml'), 'version: 0.1.0\n');
    fs.writeFileSync(path.join(srcDir, 'SHA256SUMS'), '000000  stale-old-entry\n');
    const dstDir = path.join(base, 'stage');
    B.writeStageDir(srcDir, dstDir, ['.exe', '.blockmap'], '0.1.0');
    const sums = fs.readFileSync(path.join(dstDir, 'SHA256SUMS'), 'utf8').trim().split('\n');
    assert.ok(sums.every(l => !/\s+SHA256SUMS$/.test(l)), 'SHA256SUMS 内不得包含 SHA256SUMS 自身条目（原复制旧文件后哈希自引用必错）');
    const listed = new Set();
    for (const l of sums) {
      const m = /^([0-9a-f]{64})  (.+)$/.exec(l);
      assert.ok(m, 'SHA256SUMS 行格式合法: ' + l);
      listed.add(m[2]);
      const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(dstDir, m[2]))).digest('hex');
      assert.equal(h, m[1], m[2] + ' 的 sha256 与实际文件一致');
    }
    assert.ok(listed.has('OpsDeck-0.1.0-win-x64.exe'), '被测安装包在 SHA256SUMS 清单中');
  } finally { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }
});

test('N206-E4-FIX2 ensureElectronBinary 在缺二进制时调用 install.js 并支持交 electron-builder 下载兜底（跨平台文件名）', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const B = require('../../scripts/build-e2-release-candidates.js');
  assert.equal(typeof B.ensureElectronBinary, 'function', '导出 ensureElectronBinary');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'n206-eb-'));
  try {
    const pkgDir = path.join(base, 'node_modules', 'electron');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'install.js'), '// electron install script placeholder');
    const binName = process.platform === 'win32' ? 'electron.exe' : (process.platform === 'darwin' ? 'Electron' : 'electron');
    const distBin = path.join(pkgDir, 'dist', binName);
    let calls = 0;
    const fakeSpawn = (exe, args, _opts) => {
      calls++;
      assert.ok(String(args[0]).endsWith('install.js'), '调用 electron/install.js');
      fs.mkdirSync(path.dirname(distBin), { recursive: true });
      fs.writeFileSync(distBin, 'binary');
      return { status: 0 };
    };
    const r1 = B.ensureElectronBinary({ exportSrcDir: base, spawnImpl: fakeSpawn });
    assert.equal(calls, 1, '初始缺 dist 时显式执行 install.js 一次');
    assert.equal(r1.downloadedViaInstallScript, true);
    assert.ok(r1.dist && fs.existsSync(path.join(r1.dist, binName)), 'install.js 后 dist 二进制就绪');
    const r2 = B.ensureElectronBinary({ exportSrcDir: base, spawnImpl: fakeSpawn });
    assert.equal(calls, 1, 'dist 已就绪时不重复下载');
    assert.equal(r2.dist, r1.dist);

    // 模拟 install.js 无法下载的场景：不抛错阻断，返回 dist:null 交由 electron-builder 标准下载器处理
    fs.rmSync(path.join(pkgDir, 'dist'), { recursive: true, force: true });
    const r3 = B.ensureElectronBinary({ exportSrcDir: base, spawnImpl: () => ({ status: 1 }) });
    assert.equal(r3.dist, null, 'install.js 未产出二进制时不硬抛错（交 electron-builder 自下载）');
  } finally { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }
});

test('N206-E4-FIX3 buildCandidateElectronBuilderConfig 单 target 不串打、内存 publish 仅用于生成 latest.yml 且不写盘/不改入参', () => {
  const B = require('../../scripts/build-e2-release-candidates.js');
  assert.equal(typeof B.buildCandidateElectronBuilderConfig, 'function', '导出纯函数 buildCandidateElectronBuilderConfig');
  const inputPkg = {
    name: 'opsdeck', version: '0.1.0', productName: 'OpsDeck',
    build: { appId: 'com.opsdeck.app', artifactName: '${productName}-${version}-${os}-${arch}.${ext}', win: { target: ['zip'] } },
  };
  const before = JSON.stringify(inputPkg);
  const itemNsis = { target: 'nsis', version: '0.1.0', lsmBuildTarget: 'nsis' };
  const rNsis = B.buildCandidateElectronBuilderConfig({ exportedPkg: inputPkg, item: itemNsis, exportSrcDir: '/exp', outDir: '/out-nsis', electronDist: '/exp-dist' });
  assert.deepEqual(rNsis.cfg.win.target, ['nsis'], 'NSIS 配置 win.target 必须为 [nsis]，不能同时打 zip');
  assert.equal(rNsis.targetList.length, 1);
  assert.equal(rNsis.targetList[0], 'nsis', 'targetList 明确只含 nsis');
  assert.ok(rNsis.cfg.publish && rNsis.cfg.publish[0] && rNsis.cfg.publish[0].provider === 'github' && rNsis.cfg.publish[0].repo === 'deck-compass',
    '内存 config.publish 含发布仓元数据供 electron-builder 生成 latest.yml');
  assert.equal(rNsis.cfg.npmRebuild, false);
  assert.equal(rNsis.cfg.win.signAndEditExecutable, false);
  assert.equal(rNsis.cfg.extraMetadata.version, '0.1.0');
  assert.equal(rNsis.cfg.extraMetadata.lsmBuildTarget, 'nsis');
  assert.equal(rNsis.cfg.electronDist, '/exp-dist');
  assert.equal(JSON.stringify(inputPkg), before, '纯函数不修改入参 exportedPkg（尤其不在磁盘 package.json 写 publish）');

  const rZip = B.buildCandidateElectronBuilderConfig({ exportedPkg: inputPkg, item: { target: 'zip', version: '0.1.0', lsmBuildTarget: 'zip' }, exportSrcDir: '/exp', outDir: '/out-zip', electronDist: null });
  assert.deepEqual(rZip.cfg.win.target, ['zip']);
  assert.ok(!('electronDist' in rZip.cfg) || rZip.cfg.electronDist == null, 'electronDist 为空时不写入 config');
});

test('N206-E4-FIX4 ensureLatestYml 用 update-yml-lib 生成与安装包 sha512 严格匹配的 latest.yml 并通过 update-test 门禁', () => {
  const fs = require('fs');
  const os = require('os');
  const cp = require('child_process');
  const B = require('../../scripts/build-e2-release-candidates.js');
  assert.equal(typeof B.ensureLatestYml, 'function', '导出 ensureLatestYml');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n206-lyml-'));
  try {
    const name = 'OpsDeck-0.1.0-win-x64.exe';
    fs.writeFileSync(path.join(tmp, name), Buffer.from('real-nsis-installer-bytes-for-0.1.0'));
    const p = B.ensureLatestYml({ outDir: tmp, version: '0.1.0' });
    assert.ok(fs.existsSync(p) && p.endsWith('latest.yml'));
    const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts/update-test.js'), '--dir', tmp, '--version', '0.1.0'], { encoding: 'utf8' });
    assert.equal(r.status, 0, '生成的 latest.yml 须通过 update-test sha512/版本门禁: ' + (r.stderr || r.stdout));
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});
