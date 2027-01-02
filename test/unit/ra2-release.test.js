/** RA2 回归：发布门禁 CI fail-closed、latest.yml 版本一致、--with-dist 死旗标、CI 签名 env 与单发布者产物合并 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const mkTmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rmTmp = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const sha512b64 = b => crypto.createHash('sha512').update(b).digest('base64');

function runScript(script, args = [], env = {}) {
  return cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
    env: Object.assign({}, process.env, { GITHUB_REF: '', GITHUB_ACTIONS: '', CI: '' }, env),
  });
}

test('release-check：CI/严格模式下缺冒烟报告或 total=0/陈旧报告判红，本地非 CI 仍允许显式跳过', () => {
  const tmp = mkTmp('ra2-smoke-');
  try {
    const r1 = runScript('release-check.js', [], { CI: 'true', GITHUB_ACTIONS: 'true', LSM_REPORT_DIR: tmp });
    assert.equal(r1.status, 1, `CI 缺冒烟报告必须 exit 1（实际 ${r1.status}: ${r1.stdout} ${r1.stderr}）`);
    assert.ok((r1.stdout + r1.stderr).includes('版本一致'), '版本门禁仍先执行');

    const smokeFile = path.join(tmp, 'smoke-report.json');
    fs.writeFileSync(smokeFile, JSON.stringify({ summary: { total: 0, failed: 0 } }));
    const old = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(smokeFile, old, old);
    const r2 = runScript('release-check.js', [], { CI: 'true', GITHUB_ACTIONS: 'true', LSM_REPORT_DIR: tmp });
    assert.equal(r2.status, 1, 'CI 下 total=0 假报告必须判红');

    fs.writeFileSync(smokeFile, JSON.stringify({ summary: { total: 21, failed: 0 } }));
    fs.utimesSync(smokeFile, old, old);
    const r3 = runScript('release-check.js', [], { CI: 'true', GITHUB_ACTIONS: 'true', LSM_REPORT_DIR: tmp });
    assert.equal(r3.status, 1, 'CI 下 48h 前陈旧冒烟报告必须判红');

    // 新鲜且 21/21 全绿（tag 匹配当前版本）通过
    const pkg = JSON.parse(read('package.json'));
    fs.writeFileSync(smokeFile, JSON.stringify({ summary: { total: 21, failed: 0 } }));
    const r4 = runScript('release-check.js', [], { CI: 'true', GITHUB_ACTIONS: 'true', LSM_REPORT_DIR: tmp, GITHUB_REF: 'refs/tags/v' + pkg.version });
    assert.equal(r4.status, 0, `CI 有效冒烟+匹配 tag 应通过: ${r4.stderr || r4.stdout}`);

    const r5 = runScript('release-check.js', [], { CI: 'false', GITHUB_ACTIONS: 'false', LSM_REPORT_DIR: path.join(tmp, 'empty-dir') });
    assert.equal(r5.status, 0, '本地非 CI 缺报告保留显式跳过');
  } finally { rmTmp(tmp); }
});

test('update-test：latest.yml version 必须等于 package.json version，防发错版本更新源', () => {
  const tmp = mkTmp('ra2-upd-');
  try {
    const buf = Buffer.from('fixture zip v');
    fs.writeFileSync(path.join(tmp, 'OpsDeck-99.99.99-win.zip'), buf);
    fs.writeFileSync(path.join(tmp, 'latest.yml'),
      `version: 99.99.99\nfiles:\n  - url: OpsDeck-99.99.99-win.zip\n    sha512: ${sha512b64(buf)}\n`);
    const bad = runScript('update-test.js', ['--dir', tmp]);
    assert.equal(bad.status, 1, 'yml 版本与包版本不一致必须 exit 1');
    assert.ok(/版本|version/i.test(bad.stderr || bad.stdout), '报错明确指出版本不一致');

    const pkg = JSON.parse(read('package.json'));
    const okBuf = Buffer.from('good zip');
    fs.writeFileSync(path.join(tmp, `OpsDeck-${pkg.version}-win.zip`), okBuf);
    fs.writeFileSync(path.join(tmp, 'latest.yml'),
      `version: ${pkg.version}\nfiles:\n  - url: OpsDeck-${pkg.version}-win.zip\n    sha512: ${sha512b64(okBuf)}\n`);
    const ok = runScript('update-test.js', ['--dir', tmp]);
    assert.equal(ok.status, 0, `正确版本 yml 应通过: ${ok.stderr}`);
  } finally { rmTmp(tmp); }
});

test('release-drill：--with-dist 参数被真实解析，无产物时判失败而非静默跳过；未知参数直接 exit 2', () => {
  const lib = require('../../scripts/release-drill-lib.js');
  assert.deepEqual(lib.parseDrillArgs(['--with-dist']), { withDist: true });
  assert.throws(() => lib.parseDrillArgs(['--bogus-flag']), /未知参数/);
  const bad = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts/release-drill.js'), '--bogus-flag'], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
  assert.equal(bad.status, 2, `未知参数应立即 exit 2（实际 ${bad.status}）`);
  const src = read('scripts/release-drill.js');
  assert.ok(/withDist\s*&&\s*!hasArtifacts/.test(src), '源码对 --with-dist 且缺产物有显式失败分支');
});

test('merge-release-artifacts：合并多平台同名 SHA256SUMS 不互相覆盖、校验哈希、拒绝损坏产物', () => {
  const { mergeReleaseArtifacts } = require('../../scripts/merge-release-artifacts.js');
  const { parseExpectedSha } = require('../../scripts/update-downloader-lib.js');
  const root = mkTmp('ra2-merge-');
  try {
    const inDir = path.join(root, 'in'), outDir = path.join(root, 'out');
    for (const osName of ['windows', 'macos']) fs.mkdirSync(path.join(inDir, `lsm-electron-${osName}`), { recursive: true });
    const winBuf = Buffer.from('win zip payload'), macBuf = Buffer.from('mac zip payload');
    fs.writeFileSync(path.join(inDir, 'lsm-electron-windows', 'OpsDeck-15.0.2-win.zip'), winBuf);
    fs.writeFileSync(path.join(inDir, 'lsm-electron-windows', 'latest.yml'), 'version: 15.0.2\n');
    fs.writeFileSync(path.join(inDir, 'lsm-electron-windows', 'SHA256SUMS'), `${sha256(winBuf)}  OpsDeck-15.0.2-win.zip\n`);
    fs.writeFileSync(path.join(inDir, 'lsm-electron-macos', 'OpsDeck-15.0.2-mac.zip'), macBuf);
    fs.writeFileSync(path.join(inDir, 'lsm-electron-macos', 'latest-mac.yml'), 'version: 15.0.2\n');
    fs.writeFileSync(path.join(inDir, 'lsm-electron-macos', 'SHA256SUMS'), `${sha256(macBuf)}  OpsDeck-15.0.2-mac.zip\n`);

    const res = mergeReleaseArtifacts(inDir, outDir);
    assert.equal(res.counts.packages, 2);
    assert.ok(fs.existsSync(path.join(outDir, 'OpsDeck-15.0.2-win.zip')) && fs.existsSync(path.join(outDir, 'OpsDeck-15.0.2-mac.zip')));
    assert.ok(fs.existsSync(path.join(outDir, 'latest.yml')) && fs.existsSync(path.join(outDir, 'latest-mac.yml')));
    const mergedSums = fs.readFileSync(path.join(outDir, 'SHA256SUMS'), 'utf8');
    assert.equal(parseExpectedSha(mergedSums, 'OpsDeck-15.0.2-win.zip'), sha256(winBuf), '合并清单含 win 正确哈希');
    assert.equal(parseExpectedSha(mergedSums, 'OpsDeck-15.0.2-mac.zip'), sha256(macBuf), '合并清单含 mac 正确哈希');

    // 损坏清单哈希负向变体：必须拒绝合并而非生成错清单
    fs.writeFileSync(path.join(inDir, 'lsm-electron-macos', 'SHA256SUMS'), `${'0'.repeat(64)}  OpsDeck-15.0.2-mac.zip\n`);
    assert.throws(() => mergeReleaseArtifacts(inDir, path.join(root, 'out-bad')), /SHA256|哈希|不匹配/);
  } finally { rmTmp(root); }
});

test('release.yml：签名 env 在 npm run dist 步、不在 npm ci；矩阵不直接发 Release；单发布 job 在 verify 后合并发布', () => {
  const yml = read('.github/workflows/release.yml');
  const ciIdx = yml.indexOf('- run: npm ci');
  const ciBlock = yml.slice(ciIdx, yml.indexOf('- run: npm run dist', ciIdx));
  assert.ok(!ciBlock.includes('CSC_LINK'), 'npm ci 步不再携带签名证书 env');

  const distIdx = yml.indexOf('- run: npm run dist');
  const distBlock = yml.slice(distIdx, yml.indexOf('- name:', distIdx));
  assert.ok(distBlock.includes('CSC_LINK') && distBlock.includes('CSC_KEY_PASSWORD'), 'npm run dist 步携带签名证书 env');
  assert.ok(/--publish[ =]never/.test(distBlock), '矩阵构建传 --publish never 禁止 electron-builder 自行发布');
  assert.ok(!distBlock.includes('GH_TOKEN:'), 'dist 步不再注入 GH_TOKEN 触发双发布');

  const elStart = yml.indexOf('  electron:'), taStart = yml.indexOf('  tauri:');
  assert.ok(elStart >= 0 && taStart > elStart, '定位 electron job 区段');
  assert.ok(!yml.slice(elStart, taStart).includes('softprops/action-gh-release'), 'electron 矩阵 job 不再各自调 action-gh-release 上传同名文件');

  const relStart = yml.indexOf('\n  release:'), rvStart = yml.indexOf('\n  release-verify:');
  assert.ok(relStart >= 0 && rvStart > relStart, 'release 在 release-verify 前定义便于 needs 引用');
  const relJob = yml.slice(relStart, rvStart);
  assert.ok(relJob.includes('needs: [release-verify]'), 'release 发布 job 依赖 release-verify 先通过');
  assert.ok(relJob.includes('merge-release-artifacts.js') && relJob.includes('softprops/action-gh-release'), 'release job 合并产物后统一发布');
  assert.ok(relJob.includes('out-release/'), '发布文件来自合并后的 out-release/ 目录');
});
