/** N206-A：releaseVersion 版本同步线（0.1.0 起步随主仓同步升版）、导出编译契约与 S1 证书分流/zip 内嵌签名校验测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..', '..');
const NODE = process.execPath;
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const mkTmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rmTmp = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };

test('N206-A1 package.json 具备 releaseVersion=0.1.0 且主仓 version 保持 15.0.2、package-lock 版本一致', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(pkg.version, '15.0.2', '主仓内部刻度保持 15.0.2');
  assert.match(pkg.releaseVersion, /^\d+\.\d+\.\d+$/, '远端发布版本线 releaseVersion 必须为合法 x.y.z semver（初值 0.1.0，随发布递进）');
  assert.equal(lock.version, pkg.version, 'package-lock 根 version 与 package.json 一致');
  assert.equal(lock.packages[''].version, pkg.version, 'package-lock packages[""].version 一致');
});

test('N206-A2 export-release 默认取 releaseVersion、导出包不含 releaseVersion 字段且去掉主号≤1限制与便携 README 旧表述', () => {
  const { buildReleaseFiles, DEFAULT_VERSION } = require('../../scripts/export-release.js');
  const rootPkgForDef = JSON.parse(read('package.json'));
  assert.equal(DEFAULT_VERSION, rootPkgForDef.releaseVersion, '导出器默认兜底 DEFAULT_VERSION 必须与 package.json.releaseVersion 单源一致');
  const files = buildReleaseFiles(ROOT, {});
  const relPkg = JSON.parse(files.get('package.json').toString('utf8'));
  assert.equal(relPkg.version, rootPkgForDef.releaseVersion, '默认导出 package.json.version 必须等于 releaseVersion（动态单源）而非旧 1.0.0');
  assert.ok(!('releaseVersion' in relPkg), '导出包只保留 version 字段，不残留 releaseVersion');
  assert.equal(relPkg.license, 'GPL-3.0-only');

  const nextMinor = JSON.parse(buildReleaseFiles(ROOT, { version: '0.2.0' }).get('package.json').toString('utf8'));
  assert.equal(nextMinor.version, '0.2.0', '跟随主仓升版可导出 0.2.0');
  const nextMajor = JSON.parse(buildReleaseFiles(ROOT, { version: '2.0.0' }).get('package.json').toString('utf8'));
  assert.equal(nextMajor.version, '2.0.0', '未来主号升过 1 也不得被旧 ≤1.0.0 上限拦截');
  assert.throws(() => buildReleaseFiles(ROOT, { version: 'bad-version' }), /版本|version/i, '非法版本号仍 fail-closed 拒绝');

  const readme = files.get('README.md').toString('utf8');
  assert.ok(!readme.includes('stored in your operating system user-data directory, so updating or moving the portable folder keeps your configuration safe'),
    '导出英文 README 不得保留便携数据只存系统目录的旧表述');
  assert.ok(readme.includes('data') && /program folder|next to|beside/i.test(readme) && readme.includes('Settings'), '导出英文 README 如实说明便携默认程序目录 data 与设置中更改数据位置');
});

test('N206-A3 version-sync 同步 bump 主仓与远端版本并保持 lock 一致，--check 校验仓库通过', () => {
  const V = require('../../scripts/version-sync-lib.js');
  assert.equal(V.bumpVersion('15.0.2', 'patch'), '15.0.3');
  assert.equal(V.bumpVersion('0.1.0', 'minor'), '0.2.0');
  assert.equal(V.bumpVersion('0.1.0', 'major'), '1.0.0');
  assert.throws(() => V.bumpVersion('0.1.0', 'huge'), /bump|类型/i);
  assert.throws(() => V.bumpVersion('not-semver', 'patch'), /版本|version|semver/i);

  const both = JSON.parse(V.bumpPackageVersionsTogether(JSON.stringify({ name: 'opsdeck', version: '15.0.2', releaseVersion: '0.1.0' }, null, 2) + '\n', 'minor'));
  assert.equal(both.version, '15.1.0', '主仓 version 同步 minor 升版');
  assert.equal(both.releaseVersion, '0.2.0', '远端 releaseVersion 同步 minor 升版');
  const tag = V.releaseTagForPackage({ version: '15.0.2', releaseVersion: '0.1.0' });
  assert.equal(tag, 'v0.1.0', 'gh-release tag 使用远端 releaseVersion');
  assert.equal(V.releaseTagForPackage({ version: '0.1.0' }), 'v0.1.0', '导出树无 releaseVersion 时回退 package.version');

  const tmp = mkTmp('n206-vsync-');
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'opsdeck', version: '15.0.2', releaseVersion: '0.1.0', build: { publish: [{ provider: 'github', owner: 'Aber2210', repo: 'deck-compass' }] } }, null, 2) + '\n');
    fs.writeFileSync(path.join(tmp, 'package-lock.json'), JSON.stringify({ name: 'opsdeck', version: '15.0.2', lockfileVersion: 3, packages: { '': { name: 'opsdeck', version: '15.0.2' } } }, null, 2) + '\n');
    const r = cp.spawnSync(NODE, [path.join(ROOT, 'scripts/version-sync.js'), '--dir', tmp, '--bump', 'patch'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, '临时目录 --bump patch 应 exit 0: ' + (r.stderr || r.stdout));
    const p2 = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'));
    const l2 = JSON.parse(fs.readFileSync(path.join(tmp, 'package-lock.json'), 'utf8'));
    assert.equal(p2.version, '15.0.3');
    assert.equal(p2.releaseVersion, '0.1.1');
    assert.equal(l2.version, '15.0.3', 'bump 主仓版本时同步更新 package-lock version');
    assert.equal(l2.packages[''].version, '15.0.3', 'bump 时同步更新 packages[""].version');

    const chkTmp = cp.spawnSync(NODE, [path.join(ROOT, 'scripts/version-sync.js'), '--dir', tmp, '--check'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(chkTmp.status, 0, 'bump 后临时目录 --check 应通过: ' + (chkTmp.stderr || chkTmp.stdout));
  } finally { rmTmp(tmp); }

  const chkRepo = cp.spawnSync(NODE, [path.join(ROOT, 'scripts/version-sync.js'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(chkRepo.status, 0, '真实仓库 --check 应通过: ' + (chkRepo.stderr || chkRepo.stdout));
});

test('N206-A4 gh-release 使用 releaseVersion 单源；update-test 支持 --version 期望版本且默认仍校验 package.json.version', () => {
  const GH = require('../../scripts/gh-release.js');
  const mainPkg = JSON.parse(read('package.json'));
  const dryTmp = mkTmp('n206-gh-dry-');
  const assetsTmp = mkTmp('n206-gh-assets-');
  try {
    fs.writeFileSync(path.join(dryTmp, 'package.json'), JSON.stringify({ name: 'opsdeck', version: mainPkg.releaseVersion }));
    const p = GH.planGhRelease({ argv: ['--dry-run', '--source-dir', dryTmp], pkg: mainPkg, rootDir: ROOT });
    assert.equal(p.tag, 'v' + mainPkg.releaseVersion, 'gh-release.js 计划 tag 必须使用远端 releaseVersion 动态单源（不得只读内部 15.0.2）');
    assert.equal(p.expectedVersion, mainPkg.releaseVersion);
    assert.throws(() => GH.planGhRelease({ argv: ['--dry-run'], pkg: mainPkg, rootDir: ROOT }), /assets-dir|auto-export|拒绝/);

    fs.writeFileSync(path.join(assetsTmp, 'OpsDeck-0.1.0-win-x64.exe'), Buffer.from('mz-exe-0.1.0'));
    fs.writeFileSync(path.join(assetsTmp, 'OpsDeck-0.1.0-win-x64.zip'), Buffer.from('zip-bytes-0.1.0'));
    const col = GH.collectGhReleaseAssets({ dirs: [assetsTmp], expectedVersion: '0.1.0' });
    assert.ok(col.files.includes('SHA256SUMS') && col.files.includes('OpsDeck-0.1.0-win-x64.zip') && col.files.includes('OpsDeck-0.1.0-win-x64.exe'), 'collectGhReleaseAssets 自动补齐 SHA256SUMS 并含 zip/exe');
    const sumsFp = path.join(col.stagingDir, 'SHA256SUMS');
    const goodSums = fs.readFileSync(sumsFp, 'utf8');
    assert.ok(!goodSums.split(/\r?\n/).some(l => /\sSHA256SUMS$/.test(l)), 'SHA256SUMS 不含自身');
    fs.rmSync(col.stagingDir, { recursive: true, force: true });

    // 注入篡改的源清单 -> fail closed
    fs.writeFileSync(path.join(assetsTmp, 'SHA256SUMS'), '0'.repeat(64) + '  OpsDeck-0.1.0-win-x64.zip\n');
    assert.throws(() => GH.collectGhReleaseAssets({ dirs: [assetsTmp], expectedVersion: '0.1.0' }), /SHA256|哈希|不匹配/);
    fs.rmSync(path.join(assetsTmp, 'SHA256SUMS'));

    const ghCalls = [];
    const mockSpawn = (cmd, args) => {
      ghCalls.push([cmd, args]);
      return { status: args[1] === 'view' ? 1 : 0, stdout: '', stderr: '' };
    };
    const runOk = GH.runGhRelease({ confirm: true, assetsDir: assetsTmp, spawnImpl: mockSpawn, pkg: mainPkg, rootDir: ROOT });
    assert.equal(runOk.code, 0);
    const pubCall = ghCalls.find(c => c[0] === 'gh' && c[1][0] === 'release' && (c[1][1] === 'create' || c[1][1] === 'upload'));
    assert.ok(pubCall, 'mock spawnImpl 收到 gh release create/upload 参数数组调用');
    assert.ok(pubCall[1].includes('v' + mainPkg.releaseVersion) && !pubCall[1].includes('v15.0.2'), '发布 tag 参数为 v<releaseVersion> 动态单源（非 v15.0.2）');
    assert.ok(pubCall[1].some(a => path.basename(String(a)) === 'SHA256SUMS'), 'gh 上传参数含 SHA256SUMS 路径');
    const rIdx = pubCall[1].indexOf('-R');
    assert.ok(rIdx >= 0 && pubCall[1][rIdx + 1] === 'Aber2210/deck-compass', '-R 后为 deck-compass 发布仓');
    assert.ok(!pubCall[1].some(a => String(a).includes('2>nul')), '参数数组不含 shell 重定向 2>nul');

    const beforeCount = ghCalls.length;
    const unconfirmed = GH.runGhRelease({ confirm: false, assetsDir: assetsTmp, spawnImpl: mockSpawn, pkg: mainPkg, rootDir: ROOT });
    assert.ok(unconfirmed.code === 2 || unconfirmed.refused === true, '未传 confirm 非 dry-run 拒绝执行');
    assert.equal(ghCalls.length, beforeCount, '未确认时不产生任何 gh 子进程调用');
  } finally { rmTmp(dryTmp); rmTmp(assetsTmp); }

  const tmp = mkTmp('n206-uptest-');
  try {
    const buf = Buffer.from('zip-bytes-for-0.1.0');
    const sha512 = require('crypto').createHash('sha512').update(buf).digest('base64');
    const name = 'OpsDeck-0.1.0-win-x64.zip';
    fs.writeFileSync(path.join(tmp, name), buf);
    fs.writeFileSync(path.join(tmp, 'latest.yml'), `version: 0.1.0\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\npath: ${name}\n`);
    const script = path.join(ROOT, 'scripts/update-test.js');
    const defR = cp.spawnSync(NODE, [script, '--dir', tmp], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(defR.status, 1, '不传 --version 时 master（15.0.2）对 0.1.0 yml 应拒绝');
    const okR = cp.spawnSync(NODE, [script, '--dir', tmp, '--version', '0.1.0'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(okR.status, 0, '传 --version 0.1.0 时应通过更新源完整性校验: ' + (okR.stderr || okR.stdout));
  } finally { rmTmp(tmp); }
});

test('N206-A5 release.yml 按 OS 分流 WIN_CSC_LINK/MAC_CSC_LINK 并回退 CSC_LINK，且保留 n204 全部静态契约', () => {
  const doc = yaml.load(read('.github/workflows/release.yml'));
  const el = doc.jobs.electron;
  const flag = String((el.env || {}).HAS_SIGNING_CERT || '') + String((el.env || {}).HAS_MAC_SIGNING_CERT || '') + String((el.env || {}).HAS_WIN_SIGNING_CERT || '');
  assert.ok(flag.includes('MAC_CSC_LINK') && flag.includes('WIN_CSC_LINK') && flag.includes('secrets.CSC_LINK'), 'HAS_SIGNING_CERT 系列 env 按 OS 区分专属 secret 并兼容回退 CSC_LINK');

  const signed = el.steps.find(s => s.run === 'npm run dist -- --publish never' && String(s.if || '').includes('HAS_MAC_SIGNING_CERT'));
  assert.ok(signed, '保留精确 run 的签名 dist 分支（n204-A4/FIX6 契约）');
  assert.ok(String(signed.env.CSC_LINK).includes('secrets.MAC_CSC_LINK') && String(signed.env.CSC_LINK).includes('secrets.WIN_CSC_LINK') && String(signed.env.CSC_LINK).includes('secrets.CSC_LINK'),
    '签名 dist CSC_LINK 按 runner.os 取 MAC/WIN 专属 secret 并回退 CSC_LINK');
  assert.ok(signed.env.CSC_KEY_PASSWORD, '签名 dist 保留 CSC_KEY_PASSWORD');
  assert.ok(!('GH_TOKEN' in signed.env), 'dist 步不注入 GH_TOKEN');

  const verifyStep = el.steps.find(s => String(s.run || '').includes('verify-artifacts.js'));
  assert.ok(verifyStep && verifyStep.env && String(verifyStep.env.CSC_LINK || '').includes('MAC_CSC_LINK') && String(verifyStep.env.CSC_LINK || '').includes('WIN_CSC_LINK'),
    'verify-artifacts 步同样按 OS 获得正确平台证书环境变量');

  const unsigned = el.steps.find(s => String(s.run || '').startsWith('npm run dist') && String(s.if || '').includes("HAS_MAC_SIGNING_CERT != '1'"));
  assert.ok(unsigned && (!unsigned.env || !('CSC_LINK' in unsigned.env)), '无证书分支仍不注入 CSC_LINK 空串');
});

test('N206-A6 S1 zip-only 设置证书时必须真实提取内嵌 exe 验签：漏签/非 Valid/zip 内缺 exe 全部 fail 不再 warn 跳过', () => {
  const { verifyWindowsExeSignatures } = require('../../scripts/verify-signature-lib.js');
  const tmp = mkTmp('n206-sig-a6-');
  try {
    const zipPath = path.join(tmp, 'OpsDeck-0.1.0-win-x64.zip');
    fs.writeFileSync(zipPath, Buffer.from('fake-zip-container-for-unit-mock'));
    let extractedDest = '';
    const extractOk = (zp, exeName, destDir) => {
      assert.equal(path.resolve(zp), path.resolve(zipPath));
      extractedDest = path.join(destDir, exeName);
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(extractedDest, Buffer.from('mz-inner-exe'));
      return { ok: true, filePath: extractedDest };
    };
    // 1. 内嵌有效签名通过
    const calls = [];
    const okR = verifyWindowsExeSignatures({
      relDir: tmp, exeName: 'OpsDeck.exe', requireSigned: true, platform: 'win32',
      extractZipEntryImpl: extractOk,
      runImpl: (cmd, args) => { calls.push({ cmd, args }); return { code: 0, out: 'AUTH_STATUS=Valid\r\n' }; },
    });
    assert.equal(okR.ok, true, '内嵌 exe 签名 Valid 应通过: ' + JSON.stringify(okR.errors));
    assert.ok(okR.checkedInnerCount >= 1, '至少真实检查 1 个内嵌 exe');
    assert.ok(calls.length >= 1 && calls.every(c => c.cmd.toLowerCase().includes('powershell')), '确实调用了 PowerShell Get-AuthenticodeSignature');

    // 2. 内嵌漏签 NotSigned -> fail
    const notSigned = verifyWindowsExeSignatures({
      relDir: tmp, exeName: 'OpsDeck.exe', requireSigned: true, platform: 'win32',
      extractZipEntryImpl: extractOk,
      runImpl: () => ({ code: 0, out: 'AUTH_STATUS=NotSigned\r\n' }),
    });
    assert.equal(notSigned.ok, false, 'zip 内嵌 exe NotSigned 必须判失败（原只 warn 跳过的漏洞）');
    assert.ok(notSigned.errors.length >= 1);

    // 3. 内嵌 Valid 但顶层安装器 NotSigned -> 也 fail（顶层同样校验）
    // 4. zip 内找不到 OpsDeck.exe -> fail 而非 warn
    const missingInner = verifyWindowsExeSignatures({
      relDir: tmp, exeName: 'OpsDeck.exe', requireSigned: true, platform: 'win32',
      extractZipEntryImpl: () => ({ ok: false, error: 'entry OpsDeck.exe not found in zip' }),
      runImpl: () => ({ code: 0, out: 'AUTH_STATUS=Valid\r\n' }),
    });
    assert.equal(missingInner.ok, false, 'zip 内找不到主 exe 必须 fail');
    assert.ok(missingInner.errors.some(e => /OpsDeck\.exe|内嵌|zip/i.test(e)));
  } finally { rmTmp(tmp); }
});

test('N206-A7 S1 未签名 zip 模式不伪造签名通过，但强制核验 zip 内嵌主 exe 真实存在可提取；非 Windows 安全跳过', () => {
  const { verifyWindowsExeSignatures } = require('../../scripts/verify-signature-lib.js');
  const tmp = mkTmp('n206-sig-a7-');
  try {
    fs.writeFileSync(path.join(tmp, 'OpsDeck-0.1.0-win-x64.zip'), Buffer.from('zip'));
    const extractOk = (zp, exeName, destDir) => {
      const fp = path.join(destDir, exeName);
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(fp, 'mz');
      return { ok: true, filePath: fp };
    };
    const unsigned = verifyWindowsExeSignatures({
      relDir: tmp, exeName: 'OpsDeck.exe', requireSigned: false, platform: 'win32',
      extractZipEntryImpl: extractOk,
      runImpl: () => ({ code: 0, out: 'AUTH_STATUS=NotSigned\r\n' }),
    });
    assert.equal(unsigned.ok, true, '未签名 CI 构建可继续但记录状态: ' + JSON.stringify(unsigned.errors));
    assert.equal(unsigned.unsignedMode, true);
    assert.ok(unsigned.checkedInnerCount >= 1, '未签名模式也检查内嵌 exe 存在与状态记录');
    assert.ok(unsigned.checkedSignedCount === 0, '未签名模式不得把 NotSigned 计为签名有效通过');

    const brokenZip = verifyWindowsExeSignatures({
      relDir: tmp, exeName: 'OpsDeck.exe', requireSigned: false, platform: 'win32',
      extractZipEntryImpl: () => ({ ok: false, error: 'zip corrupt or missing entry' }),
      runImpl: () => ({ code: 0, out: 'AUTH_STATUS=NotSigned\r\n' }),
    });
    assert.equal(brokenZip.ok, false, '即使未签名模式 zip 损坏或缺主 exe 也必须失败（防坏包发布）');

    const mac = verifyWindowsExeSignatures({ relDir: tmp, platform: 'darwin', requireSigned: false });
    assert.equal(mac.ok, true);
  } finally { rmTmp(tmp); }
});

test('N206-A8 pack-target 支持 --version 覆盖产物版本且保留 lsmBuildTarget 与 NSIS 设置；verify-artifacts 支持 --dir', () => {
  const P = require('../../scripts/pack-target.js');
  const parsed = P.parsePackArgs(['--target', 'nsis', '--version', '0.1.1']);
  assert.equal(parsed.appVersion, '0.1.1');
  assert.throws(() => P.parsePackArgs(['--target', 'nsis', '--version', 'abc']), /--version|版本|version/);
  assert.equal(P.parsePackArgs(['--target', 'nsis']).appVersion, undefined, '默认不带 --version 时不附加 appVersion 键');

  const rootDir = ROOT;
  const pkg = JSON.parse(read('package.json'));
  const runtimeConfig = JSON.parse(read('runtime-config.json'));
  const plan = P.buildPackPlan({ rootDir, pkg, runtimeConfig, argv: ['--target', 'nsis', '--version', '0.1.1', '--out', path.join(os.tmpdir(), 'n206-pack-plan-out')] });
  assert.equal(plan.config.extraMetadata.lsmBuildTarget, 'nsis', 'extraMetadata.lsmBuildTarget 不被 version 覆盖丢失');
  assert.equal(plan.config.extraMetadata.version, '0.1.1', 'extraMetadata.version 写入目标升级版本');
  assert.equal(plan.config.nsis.deleteAppDataOnUninstall, false);
  const planDef = P.buildPackPlan({ rootDir, pkg, runtimeConfig, argv: ['--target', 'nsis'] });
  assert.equal(planDef.config.extraMetadata.version, undefined, '不传 --version 时不注入 version 字段');

  const tmp = mkTmp('n206-va-dir-');
  try {
    fs.writeFileSync(path.join(tmp, 'OpsDeck-dummy-test.exe'), Buffer.from('MZ-dummy-content'));
    const r = cp.spawnSync(NODE, [path.join(ROOT, 'scripts/verify-artifacts.js'), '--dir', tmp], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, 'verify-artifacts --dir 对自定义目录未签名文件应 exit 0: ' + (r.stderr || r.stdout));
    assert.ok(fs.existsSync(path.join(tmp, 'SHA256SUMS')), 'SHA256SUMS 写入 --dir 指定目录而非写死仓库 release/');
  } finally { rmTmp(tmp); }
});

test('N206-S1-FIX parseAuthStatus 行首锚定与唯一行校验、非零退出码不得判 Valid、zip 按根路径精确匹配与解包缺主 exe 必 fail', () => {
  const { verifyWindowsExeSignatures, parseAuthStatus, buildZipExtractCommand } = require('../../scripts/verify-signature-lib.js');
  assert.equal(parseAuthStatus('NOT_AUTH_STATUS=Valid\r\n'), '', 'NOT_AUTH_STATUS= 不得被当作 AUTH_STATUS=');
  assert.equal(parseAuthStatus('警告 AUTH_STATUS=Valid\nAUTH_STATUS=NotSigned'), '', '多个候选行或混在行内的字样不得误判首个为 Valid');

  const tmp = mkTmp('n206-sig-fix-');
  try {
    // 1. 非零退出码即使输出 Valid 也必须判失败
    fs.writeFileSync(path.join(tmp, 'Setup-1.0-win.exe'), 'mz');
    const codeFail = verifyWindowsExeSignatures({
      relDir: tmp, exeName: 'OpsDeck.exe', requireSigned: true, platform: 'win32',
      runImpl: () => ({ code: 1, out: 'AUTH_STATUS=Valid\n' }),
    });
    assert.equal(codeFail.ok, false, 'powershell 退出码非 0 时不得因输出含 Valid 判签名有效');

    // 2. win-unpacked 目录存在但缺主程序 exe：未签名与签名模式都必须 fail
    fs.rmSync(path.join(tmp, 'Setup-1.0-win.exe'));
    fs.mkdirSync(path.join(tmp, 'win-unpacked'), { recursive: true });
    const missingUnpackedUnsigned = verifyWindowsExeSignatures({
      relDir: tmp, exeName: 'OpsDeck.exe', requireSigned: false, platform: 'win32',
      runImpl: () => ({ code: 0, out: 'AUTH_STATUS=NotSigned\n' }),
    });
    assert.equal(missingUnpackedUnsigned.ok, false, 'win-unpacked 存在但缺 OpsDeck.exe 时未签名模式也须 fail');
    assert.ok(missingUnpackedUnsigned.errors.length >= 1);

    // 3. zip 提取 PowerShell 脚本必须按 FullName 全路径（根路径）匹配而非叶子名 .Name
    const cmd = buildZipExtractCommand('C://a//b.zip', 'OpsDeck.exe', 'C://a//out//OpsDeck.exe');
    assert.ok(!cmd.includes('$_.Name -eq'), '不得只按叶子名 .Name 匹配嵌套同名文件');
    assert.ok(cmd.includes('FullName'), '按 FullName 匹配确保根目录 OpsDeck.exe');

    // 4. Windows 实测真实 zip 只含 sub/OpsDeck.exe 时提取失败（交叉平台下验证命令语义单测覆盖上面断言）
    if (process.platform === 'win32') {
      const realZip = path.join(tmp, 'nested-only.zip');
      const psMake = [
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem;",
        `$z=[System.IO.Compression.ZipFile]::Open('${realZip.replace(/'/g, "''")}','Create');`,
        'try { $e=$z.CreateEntry("sub/OpsDeck.exe"); $w=New-Object System.IO.StreamWriter($e.Open()); $w.Write("mz"); $w.Dispose() } finally { $z.Dispose() }',
      ].join(' ');
      const mk = require('child_process').spawnSync('powershell.exe', ['-NoProfile', '-Command', psMake], { encoding: 'utf8' });
      assert.equal(mk.status, 0, '创建测试 zip: ' + mk.stderr);
      const realDir = path.join(tmp, 'realzip-case'); fs.mkdirSync(realDir);
      fs.copyFileSync(realZip, path.join(realDir, 'nested-only.zip'));
      const realExtract = require('../../scripts/verify-signature-lib.js').verifyWindowsExeSignatures({
        relDir: realDir, exeName: 'OpsDeck.exe', requireSigned: false, platform: 'win32',
      });
      assert.equal(realExtract.ok, false, '真实 zip 只含 sub/OpsDeck.exe 根目录无 exe 时内嵌校验必须 fail');
    }
  } finally { rmTmp(tmp); }
});

test('N206-S1-FIX2 version-sync 裸 --bump 拒绝退出 2、禁前导零版本、BigInt 大数无精度损失', () => {
  const V = require('../../scripts/version-sync-lib.js');
  assert.equal(V.RELEASE_SEMVER_RE.test('01.2.3'), false, '禁止主号前导零');
  assert.equal(V.RELEASE_SEMVER_RE.test('1.02.3'), false, '禁止次版本前导零');
  assert.equal(V.RELEASE_SEMVER_RE.test('0.1.0'), true);
  assert.equal(V.bumpVersion('9007199254740993.0.0', 'patch'), '9007199254740993.0.1', '超 2^53 大组件 patch 递增不丢精度（原 Number 会算成 9007199254740992.0.1）');
  assert.equal(V.bumpVersion('9007199254740993.0.0', 'major'), '9007199254740994.0.0', '超 2^53 大组件 major 递增精确');

  const tmp = mkTmp('n206-vs-bare-');
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'x', version: '15.0.2', releaseVersion: '0.1.0' }, null, 2) + '\n');
    const before = fs.readFileSync(path.join(tmp, 'package.json'), 'utf8');
    const r = require('child_process').spawnSync(process.execPath, [path.join(ROOT, 'scripts/version-sync.js'), '--dir', tmp, '--bump'], { encoding: 'utf8' });
    assert.equal(r.status, 2, '裸 --bump 无类型参数须 exit 2 而非回落 --check');
    assert.equal(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'), before, '非法 bump 不改动文件');
  } finally { rmTmp(tmp); }
});
