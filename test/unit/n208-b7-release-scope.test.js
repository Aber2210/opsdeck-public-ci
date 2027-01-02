/** N208-B7：发布工具防误用（M-P1-01）、E2 签名开关、导出 README 披露（M-P1-20）、范围仪表与矩阵四表/Tauri 冻结（M-P2-11/12/13、R31） */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..', '..');
const NODE = process.execPath;
const GH = require('../../scripts/gh-release.js');
const GATE = require('../../scripts/release-publish-gate.js');
const E2 = require('../../scripts/build-e2-release-candidates.js');
const EXP = require('../../scripts/export-release.js');
const QR = require('../../scripts/quorum-review.js');
const SCOPE = require('../../scripts/15.0-scope.js');
const LSM_DOC = require('../../scripts/gen-lsmctl-doc.js');
const C = require('../../scripts/matrix-categories-lib.js');
const { parseMatrix } = require('../../scripts/check-capability-matrix.js');

const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sha256Hex = buf => crypto.createHash('sha256').update(buf).digest('hex');
const mkTmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rmTmp = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };
const writeJson = (p, obj) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(obj, null, 2)); };
const cleanEnv = () => {
  const env = Object.assign({}, process.env);
  delete env.LSM_TAURI_CARGO_OK;
  delete env.LSM_TAURI_E2E_OK;
  return env;
};
const ROOT_PKG = JSON.parse(read('package.json'));

function rowLinesOf(text) {
  return text.split(/\r?\n/).filter(l => /^\|\s*R\d+[a-z]?\s*\|/.test(l));
}

test('N208-B7-01 gh-release planGhRelease 取 releaseVersion、默认拒绝主仓直打、--confirm/--dry-run 门槛', () => {
  const tmp = mkTmp('n208-gh-plan-');
  try {
    fs.writeFileSync(path.join(tmp, 'OpsDeck-0.1.0-win-x64.zip'), Buffer.from('zip-bytes'));
    const plan = GH.planGhRelease({ argv: ['--dry-run', '--assets-dir', tmp], pkg: ROOT_PKG, rootDir: ROOT });
    assert.equal(plan.tag, 'v' + ROOT_PKG.releaseVersion, 'tag 必须取 releaseVersion 动态单源而非主仓 15.0.2');
    assert.equal(plan.expectedVersion, ROOT_PKG.releaseVersion);
    assert.equal(plan.repo, 'Aber2210/deck-compass');
    assert.equal(plan.mode, 'assets');
    assert.equal(plan.dryRun, true);

    assert.throws(() => GH.planGhRelease({ argv: [], pkg: ROOT_PKG, rootDir: ROOT }), /assets-dir|auto-export|拒绝|打包/);
    assert.throws(() => GH.planGhRelease({ argv: ['--dry-run', '--version', '0.2.0', '--assets-dir', tmp], pkg: ROOT_PKG, rootDir: ROOT }), /version|releaseVersion|版本/);
    assert.throws(() => GH.planGhRelease({ argv: ['--dry-run', '--source-dir', ROOT], pkg: ROOT_PKG, rootDir: ROOT }), /主仓|source-dir|根目录|导出/);

    const badSrc = path.join(tmp, 'bad-src');
    writeJson(path.join(badSrc, 'package.json'), { name: 'opsdeck', version: '15.0.2' });
    assert.throws(() => GH.planGhRelease({ argv: ['--dry-run', '--source-dir', badSrc], pkg: ROOT_PKG, rootDir: ROOT }), /version|版本|不一致/);

    const okSrc = path.join(tmp, 'ok-src');
    writeJson(path.join(okSrc, 'package.json'), { name: 'opsdeck', version: ROOT_PKG.releaseVersion });
    const srcPlan = GH.planGhRelease({ argv: ['--confirm', '--source-dir', okSrc], pkg: ROOT_PKG, rootDir: ROOT });
    assert.equal(srcPlan.mode, 'source-dir');
    assert.equal(srcPlan.tag, 'v' + ROOT_PKG.releaseVersion);
    assert.equal(srcPlan.confirm, true);

    const calls = [];
    const mock = (cmd, args) => { calls.push([cmd, args]); return { status: 0, stdout: '', stderr: '' }; };
    const refused = GH.runGhRelease({ assetsDir: tmp, spawnImpl: mock, pkg: ROOT_PKG, rootDir: ROOT });
    assert.equal(refused.code, 2, '既无 --confirm 又无 --dry-run 必须返回退出码 2 防误运行');
    assert.equal(refused.refused, true);
    assert.equal(calls.length, 0, '未确认时不得调用 gh/build 子进程');

    const dry = GH.runGhRelease({ argv: ['--dry-run', '--assets-dir', tmp], spawnImpl: mock, pkg: ROOT_PKG, rootDir: ROOT });
    assert.equal(dry.code, 0);
    assert.equal(dry.dryRun, true);
    assert.equal(calls.length, 0, '--dry-run 绝不调用 gh');

    const cli = cp.spawnSync(NODE, [path.join(ROOT, 'scripts', 'gh-release.js')], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(cli.status, 2, 'CLI 裸运行 npm run release:gh 必须 exit 2 拒绝执行');
  } finally { rmTmp(tmp); }
});

test('N208-B7-02 gh-release 多目录合并资产白名单、SHA256SUMS 生成/校验与 latest.yml 契约', () => {
  const tmp = mkTmp('n208-gh-assets-');
  try {
    const nsisDir = path.join(tmp, 'nsis'), zipDir = path.join(tmp, 'zip'), extraDir = path.join(tmp, 'extra');
    fs.mkdirSync(path.join(nsisDir, 'sub'), { recursive: true });
    fs.mkdirSync(zipDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    const exeBuf = Buffer.from('fake-nsis-installer-bytes');
    const zipBuf = Buffer.from('fake-portable-zip-bytes');
    const bmBuf = Buffer.from('fake-blockmap-bytes');
    fs.writeFileSync(path.join(nsisDir, 'OpsDeck-0.1.0-win-x64.exe'), exeBuf);
    fs.writeFileSync(path.join(nsisDir, 'OpsDeck-0.1.0-win-x64.exe.blockmap'), bmBuf);
    fs.writeFileSync(path.join(nsisDir, 'latest.yml'), 'version: 0.1.0\npath: OpsDeck-0.1.0-win-x64.exe\n');
    fs.writeFileSync(path.join(nsisDir, 'uninstall-OpsDeck.exe'), Buffer.from('uninstaller'));
    fs.writeFileSync(path.join(nsisDir, 'builder-debug.yml'), 'debug: true\n');
    fs.writeFileSync(path.join(nsisDir, 'sub', 'nested-0.1.0.exe'), Buffer.from('nested'));
    fs.writeFileSync(path.join(zipDir, 'OpsDeck-0.1.0-win-x64.zip'), zipBuf);
    fs.writeFileSync(path.join(zipDir, 'builder-effective-config.yaml'), 'a: b\n');

    const srcSums = [
      `${sha256Hex(bmBuf)}  OpsDeck-0.1.0-win-x64.exe.blockmap`,
      `${sha256Hex(exeBuf)}  OpsDeck-0.1.0-win-x64.exe`,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(nsisDir, 'SHA256SUMS'), srcSums);

    const res = GH.collectGhReleaseAssets({ dirs: [nsisDir, zipDir], expectedVersion: '0.1.0' });
    const expectedNames = [
      'OpsDeck-0.1.0-win-x64.exe',
      'OpsDeck-0.1.0-win-x64.exe.blockmap',
      'OpsDeck-0.1.0-win-x64.zip',
      'SHA256SUMS',
      'latest.yml',
    ].sort();
    assert.deepEqual(res.files, expectedNames, '资产名白名单精确匹配（含 SHA256SUMS、排除 builder-*/uninstall/子目录）');
    assert.ok(Array.isArray(res.paths) && res.paths.length === 5 && res.paths.every(p => path.isAbsolute(p) && fs.existsSync(p)));
    const mergedSumsText = fs.readFileSync(path.join(res.stagingDir, 'SHA256SUMS'), 'utf8');
    const lines = mergedSumsText.trim().split(/\r?\n/).sort();
    assert.deepEqual(lines, [
      `${sha256Hex(bmBuf)}  OpsDeck-0.1.0-win-x64.exe.blockmap`,
      `${sha256Hex(exeBuf)}  OpsDeck-0.1.0-win-x64.exe`,
      `${sha256Hex(zipBuf)}  OpsDeck-0.1.0-win-x64.zip`,
    ].sort(), '合并 SHA256SUMS 对全部选中二进制按 <64hex小写>  双空格 文件名 生成且不含自身');
    assert.equal(fs.readFileSync(path.join(nsisDir, 'SHA256SUMS'), 'utf8'), srcSums, '不修改用户原目录里的 SHA256SUMS');
    assert.ok(res.paths.some(p => p.endsWith('SHA256SUMS')));

    // 无源 SHA256SUMS 时自动补齐（zip/ 未带 SHA256SUMS，单独收集）
    const zipOnly = GH.collectGhReleaseAssets({ dirs: [zipDir], expectedVersion: '0.1.0' });
    assert.deepEqual(zipOnly.files, ['OpsDeck-0.1.0-win-x64.zip', 'SHA256SUMS']);

    // 同名不同哈希冲突 fail
    fs.writeFileSync(path.join(extraDir, 'OpsDeck-0.1.0-win-x64.zip'), Buffer.from('conflicting-bytes'));
    assert.throws(() => GH.collectGhReleaseAssets({ dirs: [zipDir, extraDir], expectedVersion: '0.1.0' }), /冲突|同名|hash|哈希/i);

    // 源目录已有 SHA256SUMS 被篡改 -> fail closed
    fs.writeFileSync(path.join(nsisDir, 'SHA256SUMS'), srcSums.replace(sha256Hex(exeBuf), '0'.repeat(64)));
    assert.throws(() => GH.collectGhReleaseAssets({ dirs: [nsisDir, zipDir], expectedVersion: '0.1.0' }), /SHA256|哈希|不匹配/);
    // 源目录 SHA256SUMS 漏列二进制 -> fail closed
    fs.writeFileSync(path.join(nsisDir, 'SHA256SUMS'), `${sha256Hex(exeBuf)}  OpsDeck-0.1.0-win-x64.exe\n`);
    assert.throws(() => GH.collectGhReleaseAssets({ dirs: [nsisDir], expectedVersion: '0.1.0' }), /SHA256|清单|漏|未包含/);

    // latest.yml version 与 expectedVersion 不符 fail closed（防 15.0.2 更新源挂 0.1.0 tag）
    const badVerDir = path.join(tmp, 'bad-ver');
    fs.mkdirSync(badVerDir);
    fs.writeFileSync(path.join(badVerDir, 'OpsDeck-15.0.2-win-x64.zip'), zipBuf);
    fs.writeFileSync(path.join(badVerDir, 'latest.yml'), 'version: 15.0.2\n');
    assert.throws(() => GH.collectGhReleaseAssets({ dirs: [badVerDir], expectedVersion: '0.1.0' }), /latest|version|版本/);

    // 缺 .exe/.zip 安装包 fail
    const onlyMeta = path.join(tmp, 'only-meta');
    fs.mkdirSync(onlyMeta);
    fs.writeFileSync(path.join(onlyMeta, 'latest.yml'), 'version: 0.1.0\n');
    assert.throws(() => GH.collectGhReleaseAssets({ dirs: [onlyMeta], expectedVersion: '0.1.0' }), /exe|zip|安装包|产物/);
  } finally { rmTmp(tmp); }
});

test('N208-B7-03 gh-release mock spawnImpl 验证 gh upload/create 参数数组含 SHA256SUMS、v0.1.0 且无 shell 重定向', () => {
  const tmp = mkTmp('n208-gh-mock-');
  const testPkg = { version: '15.0.2', releaseVersion: '0.1.0' };
  try {
    const names = ['OpsDeck-0.1.0-win-x64.exe', 'OpsDeck-0.1.0-win-x64.exe.blockmap', 'OpsDeck-0.1.0-win-x64.zip'];
    for (const n of names) fs.writeFileSync(path.join(tmp, n), Buffer.from('bytes-of-' + n));
    fs.writeFileSync(path.join(tmp, 'latest.yml'), 'version: 0.1.0\npath: OpsDeck-0.1.0-win-x64.exe\n');

    const upCalls = [];
    const mockUpload = (cmd, args) => {
      upCalls.push([cmd, args]);
      return { status: args[1] === 'view' ? 0 : 0, stdout: 'OpsDeck 0.1.0\n', stderr: '' };
    };
    const upRes = GH.runGhRelease({ confirm: true, assetsDir: tmp, spawnImpl: mockUpload, pkg: testPkg, rootDir: ROOT });
    assert.equal(upRes.code, 0);
    const upGh = upCalls.filter(c => c[0] === 'gh' && c[1][0] === 'release');
    assert.ok(upGh.some(c => c[1][1] === 'view' && c[1][2] === 'v0.1.0'), '先 gh release view v0.1.0 判存在');
    const up = upGh.find(c => c[1][1] === 'upload');
    assert.ok(up, '已存在 release 走 upload 而非 create');
    assert.equal(up[1][2], 'v0.1.0');
    const uRepoIdx = up[1].indexOf('-R');
    assert.ok(uRepoIdx > 0 && up[1][uRepoIdx + 1] === 'Aber2210/deck-compass');
    assert.ok(up[1].includes('--clobber'));
    for (const n of [...names, 'latest.yml', 'SHA256SUMS']) {
      assert.ok(up[1].some(a => typeof a === 'string' && path.basename(a) === n), 'upload 参数含资产 ' + n);
    }
    assert.ok(!up[1].some(a => String(a).includes('2>nul')));

    const createCalls = [];
    const mockCreate = (cmd, args) => {
      createCalls.push([cmd, args]);
      return { status: args[1] === 'view' ? 1 : 0, stdout: '', stderr: 'release not found' };
    };
    const crRes = GH.runGhRelease({ confirm: true, assetsDir: tmp, spawnImpl: mockCreate, pkg: testPkg, rootDir: ROOT });
    assert.equal(crRes.code, 0);
    const cr = createCalls.map(c => c[1]).find(a => a[0] === 'release' && a[1] === 'create');
    assert.ok(cr, 'view 非 0 时走 create');
    assert.equal(cr[2], 'v0.1.0');
    assert.ok(cr.includes('--title') && cr[cr.indexOf('--title') + 1] === 'OpsDeck 0.1.0');
    assert.ok(cr.includes('--notes'));
    assert.ok(cr.some(a => typeof a === 'string' && path.basename(a) === 'SHA256SUMS'));
    assert.ok(!cr.some(a => String(a).includes('2>nul')));
  } finally { rmTmp(tmp); }
});

test('N208-B7-04 release-publish-gate tag 硬门禁、完整资产校验与 CLI exit code', () => {
  const tmp = mkTmp('n208-gate-');
  try {
    const pkg = { version: '15.0.2', releaseVersion: '0.1.0' };
    assert.equal(GATE.verifyReleasePublishGate({ pkg, tag: 'v15.0.2', checkTagOnly: true }).ok, false);
    assert.equal(GATE.verifyReleasePublishGate({ pkg, tag: 'v0.2.0', checkTagOnly: true }).ok, false);
    assert.equal(GATE.verifyReleasePublishGate({ pkg, checkTagOnly: true }).ok, false, '无 tag 拒绝');
    const okTag = GATE.verifyReleasePublishGate({ pkg, env: { GITHUB_REF: 'refs/tags/v0.1.0' }, checkTagOnly: true });
    assert.equal(okTag.ok, true);
    assert.equal(okTag.expectedTag, 'v0.1.0');
    assert.equal(okTag.version, '0.1.0');

    const dir = path.join(tmp, 'out-release');
    fs.mkdirSync(dir);
    const exe = Buffer.from('installer-0.1.0');
    const bm = Buffer.from('blockmap-0.1.0');
    fs.writeFileSync(path.join(dir, 'OpsDeck-0.1.0-win-x64.exe'), exe);
    fs.writeFileSync(path.join(dir, 'OpsDeck-0.1.0-win-x64.exe.blockmap'), bm);
    fs.writeFileSync(path.join(dir, 'latest.yml'), 'version: 0.1.0\n');
    const writeSums = () => fs.writeFileSync(path.join(dir, 'SHA256SUMS'),
      `${sha256Hex(exe)}  OpsDeck-0.1.0-win-x64.exe\n${sha256Hex(bm)}  OpsDeck-0.1.0-win-x64.exe.blockmap\n`);
    writeSums();
    const fullOk = GATE.verifyReleasePublishGate({ dir, pkg, tag: 'v0.1.0' });
    assert.equal(fullOk.ok, true, '完整目录校验应通过: ' + JSON.stringify(fullOk.errors));

    // 未入清单的额外 .exe -> fail
    fs.writeFileSync(path.join(dir, 'OpsDeck-extra-0.1.0.exe'), Buffer.from('extra'));
    assert.equal(GATE.verifyReleasePublishGate({ dir, pkg, tag: 'v0.1.0' }).ok, false, '漏入 SHA256SUMS 的 exe 必须拒绝');
    fs.rmSync(path.join(dir, 'OpsDeck-extra-0.1.0.exe'));

    // builder-debug.yml 混入 -> fail
    fs.writeFileSync(path.join(dir, 'builder-debug.yml'), 'x: 1\n');
    assert.equal(GATE.verifyReleasePublishGate({ dir, pkg, tag: 'v0.1.0' }).ok, false);
    fs.rmSync(path.join(dir, 'builder-debug.yml'));

    // 缺 SHA256SUMS -> fail
    fs.rmSync(path.join(dir, 'SHA256SUMS'));
    assert.equal(GATE.verifyReleasePublishGate({ dir, pkg, tag: 'v0.1.0' }).ok, false);
    writeSums();

    // CLI 验证 --check-tag-only 与 --dir
    const envOk = Object.assign({}, process.env, { GITHUB_REF: 'refs/tags/v0.1.0' });
    const envBad = Object.assign({}, process.env, { GITHUB_REF: 'refs/tags/v15.0.2' });
    const script = path.join(ROOT, 'scripts', 'release-publish-gate.js');
    const cliPkgPath = path.join(tmp, 'cli-pkg.json');
    fs.writeFileSync(cliPkgPath, JSON.stringify(pkg));
    assert.equal(cp.spawnSync(NODE, [script, '--pkg', cliPkgPath, '--check-tag-only'], { env: envOk, encoding: 'utf8' }).status, 0);
    assert.equal(cp.spawnSync(NODE, [script, '--pkg', cliPkgPath, '--check-tag-only'], { env: envBad, encoding: 'utf8' }).status, 1);
    assert.equal(cp.spawnSync(NODE, [script, '--pkg', cliPkgPath, '--dir', dir], { env: envOk, encoding: 'utf8' }).status, 0);
    assert.equal(cp.spawnSync(NODE, [script, '--pkg', cliPkgPath, '--dir', path.join(tmp, 'nonexistent')], { env: envOk, encoding: 'utf8' }).status, 1);
  } finally { rmTmp(tmp); }
});

test('N208-B7-05 build-e2-release-candidates 证书 env 分流 signAndEditExecutable 且不污染入参', () => {
  assert.equal(typeof E2.hasWindowsSigningCert, 'function');
  assert.equal(E2.hasWindowsSigningCert({}), false);
  assert.equal(E2.hasWindowsSigningCert({ CSC_LINK: '' }), false);
  assert.equal(E2.hasWindowsSigningCert({ CSC_LINK: 'a.p12' }), true);
  assert.equal(E2.hasWindowsSigningCert({ WIN_CSC_LINK: 'w.p12' }), true);

  const exportedPkg = { name: 'opsdeck', version: '0.1.0', build: { win: { target: ['zip'] } } };
  const snap = JSON.stringify(exportedPkg);
  const baseArgs = { exportedPkg, item: { target: 'nsis', version: '0.1.0', lsmBuildTarget: 'nsis' }, exportSrcDir: ROOT, outDir: path.join(os.tmpdir(), 'n208-e2-cfg-out') };

  const hadCsc = Object.prototype.hasOwnProperty.call(process.env, 'CSC_LINK');
  const prevCsc = process.env.CSC_LINK;
  process.env.CSC_LINK = 'host-machine-cert.p12';
  try {
    const defCfg = E2.buildCandidateElectronBuilderConfig(baseArgs).cfg;
    assert.equal(defCfg.win.signAndEditExecutable, false, '不传 env 时默认 {} 而非 process.env，恒禁用签名');
  } finally {
    if (hadCsc) process.env.CSC_LINK = prevCsc; else delete process.env.CSC_LINK;
  }

  const cscCfg = E2.buildCandidateElectronBuilderConfig(Object.assign({}, baseArgs, { env: { CSC_LINK: 'a.p12' } })).cfg;
  assert.notEqual(cscCfg.win.signAndEditExecutable, false, '有 CSC_LINK 时不写 false 走默认签名');
  const winCfg = E2.buildCandidateElectronBuilderConfig(Object.assign({}, baseArgs, { env: { WIN_CSC_LINK: 'b.p12' } })).cfg;
  assert.notEqual(winCfg.win.signAndEditExecutable, false, '有 WIN_CSC_LINK 时不写 false');
  assert.equal(JSON.stringify(exportedPkg), snap, '入参 exportedPkg 不被修改');
});

test('N208-B7-06 export-release dist:nsis 脚本与 zip 默认 target/publish 约束', () => {
  const files = EXP.buildReleaseFiles(ROOT, {});
  const relPkg = JSON.parse(files.get('package.json').toString('utf8'));
  assert.equal(relPkg.scripts['dist:nsis'], 'electron-builder --win nsis');
  assert.ok(!String(relPkg.scripts['dist:nsis']).includes('pack-target'));
  assert.equal(relPkg.scripts.dist, 'electron-builder --win zip');
  assert.equal(relPkg.build.win.target[0], 'zip');
  assert.ok(!relPkg.build.publish);
  assert.ok(!('releaseVersion' in relPkg));
  for (const k of ['test', 'lint', 'postinstall', 'e2e']) assert.ok(!(k in relPkg.scripts));
});

test('N208-B7-07 export-release 英文 README SmartScreen/SHA256/NSIS 卸载/私有仓 PAT/PVR 披露完整', () => {
  const files = EXP.buildReleaseFiles(ROOT, {});
  const readme = files.get('README.md').toString('utf8');
  for (const needle of [
    'SmartScreen', 'SHA256SUMS', '%APPDATA%\\OpsDeck', 'Get-FileHash', 'More info', 'Run anyway',
    'autoCheckOnStart', '15', 'autoDownload: false', 'PAT', 'Contents: Read', 'update.ghToken', '${SECRET:',
    'deck-compass/security/advisories/new', 'deck-compass/security', '[security-contact]',
    'Private Vulnerability Reporting', 'npm run dist:nsis', 'data-location.json', '404', '72', '90',
  ]) {
    assert.ok(readme.includes(needle), '英文 README 缺少披露锚点：' + needle);
  }
  assert.match(readme, /uninstall/i, 'README 说明 NSIS uninstall 行为');
  assert.match(readme, /preserv|retain|keep/i, 'README 说明卸载保留用户数据');
  assert.ok(readme.includes('<h1 align="center">OpsDeck</h1>') && readme.includes('## ✨ Features') && readme.includes('THIRD_PARTY_NOTICES.txt'));
  assert.ok(readme.includes('data') && /program folder|next to|beside/i.test(readme) && readme.includes('Settings'));
  assert.ok(!readme.includes('Aber2210/opsdeck'), 'README 不出现私有全量仓名');
  assert.ok(!readme.includes('](./SECURITY.md)'), '导出集不含 SECURITY.md 不得链接 ./SECURITY.md');
  assert.ok(!readme.includes('stored in your operating system user-data directory, so updating or moving the portable folder keeps your configuration safe'));
});

test('N208-B7-08 quorum-review resolveQuorumDataFile 指针优先/默认/legacy 顺序且绝不读 ~/.local-service-manager', () => {
  assert.equal(typeof QR.resolveQuorumDataFile, 'function');
  const tmp = mkTmp('n208-quorum-res-');
  try {
    const appData = path.join(tmp, 'AppData', 'Roaming');
    const homeDir = path.join(tmp, 'home');
    const customDir = path.join(tmp, 'custom-data');
    const env = { APPDATA: appData };
    const sysDir = path.join(appData, 'OpsDeck');

    writeJson(path.join(sysDir, 'data.json'), { fedLeaseStats: { conflicts: 1, firstAt: 1 } });
    writeJson(path.join(appData, 'local-service-manager', 'data.json'), { fedLeaseStats: { conflicts: 2 } });
    writeJson(path.join(appData, 'Local Service Manager', 'data.json'), { fedLeaseStats: { conflicts: 3 } });
    const defRes = QR.resolveQuorumDataFile({ env, platform: 'win32', homeDir });
    assert.equal(defRes.filePath, path.join(sysDir, 'data.json'));
    assert.equal(defRes.source, 'default');

    writeJson(path.join(sysDir, 'data-location.json'), { dataDir: customDir });
    const missingPtr = QR.resolveQuorumDataFile({ env, platform: 'win32', homeDir });
    assert.equal(missingPtr.filePath, path.join(sysDir, 'data.json'), '指针指向目录尚无 data.json 时回退默认目录');

    writeJson(path.join(customDir, 'data.json'), { fedLeaseStats: { conflicts: 9, firstAt: 1 } });
    const ptrRes = QR.resolveQuorumDataFile({ env, platform: 'win32', homeDir });
    assert.equal(ptrRes.filePath, path.join(customDir, 'data.json'));
    assert.equal(ptrRes.source, 'pointer');

    const explicit = path.join(tmp, 'explicit-data.json');
    const expMiss = QR.resolveQuorumDataFile({ explicitPath: explicit, env, platform: 'win32', homeDir });
    assert.equal(expMiss.filePath, null);
    assert.equal(expMiss.source, 'none');
    assert.deepEqual(expMiss.searched, [path.resolve(explicit)]);
    writeJson(explicit, { fedLeaseStats: { conflicts: 4 } });
    assert.equal(QR.resolveQuorumDataFile({ explicitPath: explicit, env, platform: 'win32', homeDir }).source, 'explicit');

    // 清空所有候选数据文件（保留指针与损坏指针两种场景）
    fs.rmSync(path.join(sysDir, 'data.json'));
    fs.rmSync(path.join(customDir, 'data.json'));
    fs.writeFileSync(path.join(sysDir, 'data-location.json'), '{broken-json');
    fs.rmSync(path.join(appData, 'local-service-manager', 'data.json'));
    fs.rmSync(path.join(appData, 'Local Service Manager', 'data.json'));
    const none = QR.resolveQuorumDataFile({ env, platform: 'win32', homeDir });
    assert.equal(none.filePath, null);
    assert.equal(none.source, 'none');
    assert.ok(none.searched.length >= 3, 'searched 列出全部查找过的候选路径');
    assert.ok(none.searched.every(p => path.isAbsolute(p)));
    assert.ok(none.searched.every(p => !p.includes('.local-service-manager')), '绝不查找 ~/.local-service-manager');
    assert.ok(none.searched.some(p => p.includes('Local Service Manager')));
  } finally { rmTmp(tmp); }
});

test('N208-B7-09 quorum-review readQuorumStats 天数与损坏容错、CLI 未找到诊断', () => {
  const tmp = mkTmp('n208-quorum-stat-');
  try {
    const now = 1700000000000;
    const f = path.join(tmp, 'data.json');
    writeJson(f, { fedLeaseStats: { conflicts: 7, firstAt: now - 120 * 86400000 } });
    const ok = QR.readQuorumStats(f, { now });
    assert.ok(ok.stats, 'readQuorumStats 对合法 JSON 返回 stats 对象');
    assert.equal(ok.stats.conflicts, 7);
    assert.equal(ok.days, 120);
    assert.ok(!ok.error);

    const bad = path.join(tmp, 'bad.json');
    fs.writeFileSync(bad, '{invalid');
    const badRes = QR.readQuorumStats(bad, { now });
    assert.equal(badRes.stats, null);
    assert.equal(badRes.days, 0);
    assert.ok(typeof badRes.error === 'string' && badRes.error.length > 0);

    const missing = path.join(tmp, 'definitely-missing-data.json');
    const cli = cp.spawnSync(NODE, [path.join(ROOT, 'scripts', 'quorum-review.js'), '--data', missing], { encoding: 'utf8' });
    assert.equal(cli.status, 0, 'CLI 找不到数据文件也正常退出 0（按无数据评审）');
    const out = (cli.stdout || '') + (cli.stderr || '');
    assert.ok(out.includes('未找到用户数据文件'), 'CLI 明确打印未找到而非静默当作零冲突：' + out);
    assert.ok(out.includes(path.resolve(missing)), 'CLI 打印查找过的路径');
    assert.ok(out.includes('[quorum-review] verdict=insufficient'));

    const posCli = cp.spawnSync(NODE, [path.join(ROOT, 'scripts', 'quorum-review.js'), f], { encoding: 'utf8' });
    assert.equal(posCli.status, 0);
    assert.ok(((posCli.stdout || '') + (posCli.stderr || '')).includes('数据源文件'), '位置参数传数据文件路径兼容且打印数据源');
  } finally { rmTmp(tmp); }
});

test('N208-B7-10 15.0-scope Tauri CI 证据渲染 run ID 与治理冻结 holdSwitch 裁决分离', () => {
  assert.equal(typeof SCOPE.tauriEvidenceToOptions, 'function');
  const ev = JSON.parse(read('docs/tauri-evidence.json'));
  assert.equal(ev.trackSwitchApproved, false);
  assert.equal(ev.cargoTest.runId, 52449225691);
  assert.equal(ev.e2e.runId, 52371790310);
  assert.equal(ev.cargoTest.jobs.length, 4);
  assert.equal(ev.e2e.jobs.length, 7);

  const fullParity = [
    '| 通道 | Electron | Tauri |', '|---|---|---|', '| `a:x` | ✅ | ✅ |',
  ].join('\n');
  const opts = SCOPE.tauriEvidenceToOptions(ev);
  assert.equal(opts.cargoTestGreen, true);
  assert.equal(opts.e2eGreen, true);
  assert.equal(opts.holdSwitch, true);
  assert.deepEqual(opts.evidence, ev);

  const s = SCOPE.buildScope({ matrixText: '', parityMd: fullParity, tauri: Object.assign({ parityMd: fullParity }, opts) });
  assert.equal(s.tauri.c3, true);
  assert.equal(s.tauri.c4, true);
  assert.equal(s.tauri.verdict, '维持 Electron 默认轨', '治理冻结下即便 c3/c4 true 且 parity 全绿也维持 Electron 默认轨');
  assert.equal(s.tauri.evalVerdict, '切换 Tauri 默认轨', 'evalVerdict 如实保留原评估器判定');
  assert.ok(s.markdown.includes('52449225691') && s.markdown.includes('52371790310'));
  assert.ok(s.markdown.includes('opsdeck-public-ci'));
  assert.ok(s.markdown.includes('判据 3（三平台 cargo test）：✅ 已提供') && s.markdown.includes('判据 4（双轨 e2e）：✅ 已提供'));
  assert.ok(s.markdown.includes('- 当前裁决：**维持 Electron 默认轨**'));
  assert.ok(!s.markdown.includes('当前裁决：**切换 Tauri 默认轨**'));

  const evApproved = JSON.parse(JSON.stringify(ev));
  evApproved.trackSwitchApproved = true;
  const optsApproved = SCOPE.tauriEvidenceToOptions(evApproved);
  assert.equal(optsApproved.holdSwitch, false, '显式 trackSwitchApproved=true 时不强制 hold');
  const sApproved = SCOPE.buildScope({ tauri: Object.assign({ parityMd: fullParity }, optsApproved) });
  assert.equal(sApproved.tauri.verdict, '切换 Tauri 默认轨');

  // 旧测试兼容：不传 holdSwitch 时纯由 c3/c4 决定
  const legacy = SCOPE.buildScope({ tauri: { parityMd: fullParity, cargoTestGreen: true, e2eGreen: true } });
  assert.equal(legacy.tauri.verdict, '切换 Tauri 默认轨');
});

test('N208-B7-11 15.0-scope CLI 无 LSM_TAURI_* env --check 通过且数据路径诊断走 stderr', () => {
  const env = cleanEnv();
  const r = cp.spawnSync(NODE, [path.join(ROOT, 'scripts', '15.0-scope.js'), '--check'], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(r.status, 0, '无临时 env 时 --check 须 exit 0: ' + (r.stdout || '') + (r.stderr || ''));

  const missingData = path.join(os.tmpdir(), 'n208-no-such-quorum-' + Date.now(), 'data.json');
  const pr = cp.spawnSync(NODE, [path.join(ROOT, 'scripts', '15.0-scope.js'), '--print', '--data', missingData], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(pr.status, 0);
  assert.ok((pr.stderr || '').includes('未找到用户数据文件') && (pr.stderr || '').includes(path.resolve(missingData)), '未找到时 stderr 打印诊断与全部 searched 路径');
  assert.ok(!(pr.stdout || '').includes(missingData), '本机路径不写进 docs/34 markdown 保证跨机器确定性');
});

test('N208-B7-12 gen-lsmctl-doc LSM_OPS_PIN 真实契约说明与生成物同源', () => {
  const md = LSM_DOC.renderContract();
  for (const s of ['settings.api.token', 'settings.lan.ops', '允许操控', 'lan.pinHash', 'S-07', '生物凭据']) {
    assert.ok(md.includes(s), 'LSM_OPS_PIN 说明须含核实事实：' + s);
  }
  assert.ok(!md.includes('`start`/`stop` 写操作 confirm 协议所需 PIN（启用时）'), '不再保留旧模糊尾注');
  assert.equal(LSM_DOC.checkLsmctlDoc(ROOT).ok, true, 'docs/25 与 docs-site/guide 已由生成器同步');
});

test('N208-B7-13 矩阵四分类 ID 单源、MVP 41、docs/01 物理四表 100% 一致与指定改判行', () => {
  assert.equal(C.POLICY_IDS.length, 3);
  assert.equal(C.ENGINEERING_IDS.length, 64);
  assert.equal(C.TAURI_IDS.length, 16);
  assert.equal(C.ALPHA_MVP_41_IDS.length, 41);
  const groups = [C.POLICY_IDS, C.ENGINEERING_IDS, C.TAURI_IDS];
  for (const g of groups) {
    assert.equal(new Set(g).size, g.length);
    for (const id of g) assert.match(id, /^R\d+[a-z]?$/);
  }
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      assert.deepEqual(groups[i].filter(id => groups[j].includes(id)), [], `第 ${i} 与第 ${j} 集合无交集`);
    }
  }

  const expectedMvp = [];
  for (let n = 1; n <= 17; n++) expectedMvp.push('R' + n);
  for (let n = 19; n <= 31; n++) expectedMvp.push('R' + n);
  for (let n = 34; n <= 39; n++) expectedMvp.push('R' + n);
  for (const n of [47, 48, 49, 52, 103]) expectedMvp.push('R' + n);
  assert.deepEqual([...C.ALPHA_MVP_41_IDS].sort(), expectedMvp.sort());
  assert.ok(!C.ALPHA_MVP_41_IDS.includes('R18'));

  const text = read('docs/01-需求文档.md');
  const allRows = parseMatrix(text);
  assert.equal(allRows.length, 319);
  const sum = C.summarizeMatrixCategories(rowsOrTextHelper(text));
  assert.deepEqual([sum.overall.total, sum.overall.ok, sum.overall.beta, sum.overall.warn, sum.overall.no], [319, 306, 13, 0, 0]);
  assert.deepEqual([sum.product.total, sum.product.ok, sum.product.beta, sum.product.okPct], [236, 236, 0, '100.00%']);
  assert.deepEqual([sum.policy.total, sum.policy.ok], [3, 3]);
  assert.deepEqual([sum.engineering.total, sum.engineering.ok, sum.engineering.beta], [64, 64, 0]);
  assert.deepEqual([sum.tauri.total, sum.tauri.ok, sum.tauri.beta], [16, 3, 13]);

  const heads = [
    '### 3.1 产品功能 AC 矩阵',
    '### 3.2 政策声明记录',
    '### 3.3 工程任务、测试与文档治理台账',
    '### 3.4 Tauri 实验轨表',
  ];
  const idxs = heads.map(h => text.indexOf(h));
  assert.ok(idxs.every(i => i >= 0), '四小节标题齐备');
  assert.ok(idxs[0] < idxs[1] && idxs[1] < idxs[2] && idxs[2] < idxs[3], '四小节顺序 3.1→3.2→3.3→3.4');
  let tail = text.slice(idxs[3]);
  const nextH2 = tail.indexOf('\n## ');
  if (nextH2 >= 0) tail = tail.slice(0, nextH2);
  const buckets = [
    rowLinesOf(text.slice(idxs[0], idxs[1])).map(l => l.split('|')[1].trim()),
    rowLinesOf(text.slice(idxs[1], idxs[2])).map(l => l.split('|')[1].trim()),
    rowLinesOf(text.slice(idxs[2], idxs[3])).map(l => l.split('|')[1].trim()),
    rowLinesOf(tail).map(l => l.split('|')[1].trim()),
  ];
  assert.deepEqual(buckets.map(b => b.length), [236, 3, 64, 16]);
  const expectedCats = ['product', 'policy', 'engineering', 'tauri'];
  buckets.forEach((ids, i) => {
    for (const id of ids) assert.equal(C.classifyRow({ id }), expectedCats[i], `${id} 物理归属与 classifyRow 一致`);
  });
  const part = C.partitionMatrixRows(allRows);
  ['product', 'policy', 'engineering', 'tauri'].forEach((k, i) => {
    assert.deepEqual(buckets[i].slice().sort(), part[k].map(r => r.id).sort(), `3.${i + 1} 物理行与 partitionMatrixRows.${k} 一致`);
  });
  for (const id of C.ALPHA_MVP_41_IDS) assert.ok(buckets[0].includes(id), id + ' 在 3.1 产品表');
  assert.ok(buckets[0].includes('R18'), 'R18 保留在 3.1 设计基线');

  const byId = Object.fromEntries(allRows.map(r => [r.id, r]));
  for (const id of ['R285', 'R286', 'R299']) {
    assert.equal(byId[id].status, '✅(beta)', id + ' 状态改判 ✅(beta)');
    assert.ok(byId[id].impl.includes('UC-086') && byId[id].impl.includes('未接线'), id + ' impl 注记含 UC-086 与未接线');
    assert.ok(buckets[3].includes(id), id + ' 位于 3.4 Tauri 轨表');
  }
  assert.ok(byId.R306.impl.includes('UC-086') && byId.R306.impl.includes('未接线'));
  assert.ok(buckets[3].includes('R306'));
  assert.ok(buckets[1].includes('R173'));
  assert.ok(byId.R31.title.includes('默认退出') && byId.R31.title.includes('最小化到托盘'));
  assert.ok(!text.includes('| R31 | 系统托盘（关闭最小化） |'));
  assert.ok(text.includes('全部 20 项需求已满足。'));

  const doc34 = read('docs/34-15.0-scope.md');
  assert.ok(doc34.includes('纯 ✅ 306') && doc34.includes('✅(beta) 13'));
  assert.ok(doc34.includes('52449225691') && doc34.includes('52371790310'));
  assert.ok(doc34.includes('矩阵四分类拆分') && doc34.includes('Tauri 实验轨表'));
  assert.ok(doc34.includes('- 当前裁决：**维持 Electron 默认轨**'));
  assert.ok(!doc34.includes('- 当前裁决：**切换 Tauri 默认轨**'));
});

function rowsOrTextHelper(text) { return text; }

test('N208-B7-14 release.yml 默认 verifyOnly 干跑、仓库变量门禁与 publish-gate 步骤顺序', () => {
  const raw = read('.github/workflows/release.yml');
  const doc = yaml.load(raw);
  const onCfg = doc['on'] || doc[true];
  assert.equal(onCfg.workflow_dispatch.inputs.verifyOnly.default, true);
  const relIf = String(doc.jobs.release['if']);
  assert.ok(relIf.includes('refs/tags/') && relIf.includes('!inputs.verifyOnly') && relIf.includes('LSM_ENABLE_LEGACY_RELEASE'));
  assert.deepEqual(doc.jobs.release.needs, ['release-verify']);

  const topComment = raw.slice(0, raw.indexOf('name:'));
  assert.ok(topComment.includes('opsdeck-public-ci') && topComment.includes('deck-compass'));
  assert.ok(!topComment.includes('CSC_LINK') && !topComment.includes('softprops/action-gh-release'));

  const steps = doc.jobs.release.steps;
  const npmCiIdx = steps.findIndex(s => String(s.run || '').startsWith('npm ci'));
  const tagGateIdx = steps.findIndex(s => String(s.run || '').includes('release-publish-gate.js --check-tag-only'));
  const notesIdx = steps.findIndex(s => String(s.run || '').includes('release-notes.js'));
  const mergeIdx = steps.findIndex(s => String(s.run || '').includes('merge-release-artifacts.js'));
  const artGateIdx = steps.findIndex(s => String(s.run || '').includes('release-publish-gate.js --dir out-release'));
  const pubIdx = steps.findIndex(s => String(s.uses || '').startsWith('softprops/action-gh-release'));
  assert.ok(npmCiIdx >= 0 && tagGateIdx > npmCiIdx && tagGateIdx < notesIdx, 'tag 门禁在 npm ci 后 release-notes 前早失败');
  assert.ok(mergeIdx >= 0 && artGateIdx > mergeIdx && artGateIdx < pubIdx, '产物门禁在合并校验后 action-gh-release 前');

  // release-verify 原有 update-test 锁不受影响
  const up = doc.jobs['release-verify'].steps.find(s => s.name === 'Update-feed integrity + drill gates');
  assert.ok(String(up.run).includes('node scripts/update-test.js') && !String(up.run).includes('artifact-only'));
});

test('N208-B7-15 docs/38 N208 拍板结论落盘且不触碰 §8 之后禁用串与 §10.3 M 行', () => {
  const plan = read('docs/38-remediation-plan.md');
  const seg = plan.slice(plan.lastIndexOf('## 8.'));
  assert.ok(seg.includes('deck-compass') && seg.includes('opsdeck-public-ci'));
  assert.ok(!seg.includes('把 `Aber2210/opsdeck` 转为公开仓') && !seg.includes('仓库转公开与开启 PVR（私有仓实测 PVR API 404，转公开不可逆须用户确认）'));
  for (const mId of ['M-P1-01', 'M-P1-20', 'M-P2-11', 'M-P2-12', 'M-P2-13']) assert.ok(plan.includes('`' + mId + '`'), '§10.3 保留 ' + mId);
  assert.ok(plan.includes('N208-B7 治理核销记录'));
  assert.ok(plan.includes('ALPHA_MVP_41_IDS') && plan.includes('维持 Electron 默认轨'));
});
