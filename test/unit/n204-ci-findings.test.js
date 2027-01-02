/** N204 GitHub Actions 实跑发现的真实跨平台问题回归测试（smoke-unpacked path.dirname、SUID sandbox、tauri-matrix Linux 依赖、Linux 无 feed SHA256 校验） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..', '..');
function relDoc() { return yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8')); }

test('N204-FIX1 smoke-unpacked 使用 path.dirname(bin) 且 runElectronSmoke 打包分支携带 --no-sandbox', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'smoke-unpacked.js'), 'utf8');
  assert.ok(!src.includes('fs.dirname('), 'smoke-unpacked 不得调用不存在的 fs.dirname');
  assert.ok(src.includes('path.dirname(bin)'), 'smoke-unpacked 必须以 path.dirname(bin) 作为工作目录');

  const { runElectronSmoke } = require('../../scripts/verify-packed.js');
  const origSpawn = cp.spawn;
  const calls = [];
  cp.spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 999999;
    child.exitCode = 0;
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from('[LSM-SMOKE] {"total":21,"failed":0}\n'));
      child.emit('exit', 0);
    }, 5);
    return child;
  };
  try {
    const r1 = await runElectronSmoke('/tmp/release/linux-unpacked/opsdeck', '/tmp/release/linux-unpacked', 2000);
    assert.equal(r1.ok, true);
    assert.ok(calls[0].args.includes('--no-sandbox'), '打包二进制在 Linux 无 root 4755 chrome-sandbox 环境须带 --no-sandbox：' + JSON.stringify(calls[0].args));
  } finally {
    cp.spawn = origSpawn;
  }
});

test('N204-FIX2 release.yml 所有 Linux Electron GUI 命令/冒烟环境具备 SUID sandbox 防护', () => {
  const doc = relDoc();
  const bench = doc.jobs['scale-bench'].steps.find(s => String(s.run || '').includes('--bench'));
  assert.ok(bench, 'scale-bench 存在 --bench 步骤');
  assert.ok(String(bench.run).includes('--no-sandbox'), 'scale-bench 须显式 --no-sandbox：' + bench.run);
  assert.equal(String((bench.env || {}).ELECTRON_DISABLE_SANDBOX), '1', 'scale-bench 须设 ELECTRON_DISABLE_SANDBOX=1');

  const elSteps = doc.jobs.electron.steps;
  const pkgSmoke = elSteps.find(s => s.name === 'Smoke packaged binary');
  assert.equal(String((pkgSmoke.env || {}).ELECTRON_DISABLE_SANDBOX), '1', 'Smoke packaged binary 须设 ELECTRON_DISABLE_SANDBOX=1');
  const wsSmoke = elSteps.find(s => s.name === 'Smoke (workspace pure-function + CRUD)');
  assert.ok(String(wsSmoke.run).includes('--no-sandbox'), 'workspace smoke 须带 --no-sandbox');
  assert.equal(String((wsSmoke.env || {}).ELECTRON_DISABLE_SANDBOX), '1');
  const perf = elSteps.find(s => s.name === 'Perf budget');
  assert.equal(String((perf.env || {}).ELECTRON_DISABLE_SANDBOX), '1', 'Perf budget 须设 ELECTRON_DISABLE_SANDBOX=1');

  const rvSmoke = doc.jobs['release-verify'].steps.find(s => s.name === 'Smoke on artifacts');
  assert.ok(String(rvSmoke.run).includes('--no-sandbox'), 'release-verify smoke 须带 --no-sandbox');
  assert.equal(String((rvSmoke.env || {}).ELECTRON_DISABLE_SANDBOX), '1');
});

test('N204-FIX3 release.yml tauri-matrix 在 cargo test 前安装 Linux webkit/gtk 系统依赖', () => {
  const steps = relDoc().jobs['tauri-matrix'].steps;
  const cargoIdx = steps.findIndex(s => String(s.run || '').includes('cargo test'));
  assert.ok(cargoIdx >= 0, 'tauri-matrix 含 cargo test 步骤');
  const depIdx = steps.findIndex(s => String(s['if'] || '').includes('Linux') && String(s.run || '').includes('apt-get') && String(s.run).includes('libwebkit2gtk-4.1-dev'));
  assert.ok(depIdx >= 0 && depIdx < cargoIdx, 'tauri-matrix 须在 cargo test 前安装 libwebkit2gtk-4.1-dev 等 Linux 依赖');
  assert.ok(String(steps[depIdx].run).includes('libgtk-3-dev'), '依赖须含 libgtk-3-dev');
});

/* [N204/AGENTS §3 断言修正] N204-FIX4/FIX5 原断言要求 --artifact-only 分支，那是依据 postdist「未发现 zip 跳过」日志
   误判 Linux 无 latest-linux.yml 而加的特殊分支。Actions 首轮 release-verify 实跑报错「--artifact-only 模式不允许存在 latest*.yml」
   直接证明 Linux 产物里存在 electron-builder 自动生成的 latest-linux.yml（AppImageTarget isWriteUpdateInfo=true，字段为 {url,sha512}）。
   因此撤掉该多余特例、恢复标准 update-test.js 原文件原门禁与 release.yml 三平台统一标准 update-test.js（合并目录亦走标准 update-test）。 */
test('N204-FIX4 update-test.js 保持标准 feed 门禁原样并能严格校验 electron-builder AppImage latest-linux.yml 格式', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'update-test.js'), 'utf8');
  assert.ok(!src.includes('--artifact-only'), 'update-test.js 不应保留基于误判加入的 --artifact-only 分支');
  assert.ok(src.includes("if (!ymls.length) fail('未找到 latest*.yml（electron-updater 无法发现更新）')"), '标准无 latest*.yml 拒止门禁保持原样');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-std-linux-feed-'));
  try {
    const ver = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    const name = `OpsDeck-${ver}-linux-x86_64.AppImage`;
    const bytes = Buffer.from('real-appimage-bytes-for-sha512-check');
    fs.writeFileSync(path.join(tmp, name), bytes);
    const sha512 = crypto.createHash('sha512').update(bytes).digest('base64');
    // electron-builder updateInfoBuilder.js 格式：version + files: [{ url, sha512, size }] + path/sha512/releaseDate
    const yml = [
      `version: ${ver}`, 'files:', `  - url: ${name}`, `    sha512: ${sha512}`, `    size: ${bytes.length}`,
      `path: ${name}`, `sha512: ${sha512}`, `releaseDate: '${new Date().toISOString()}'`, '',
    ].join('\n');
    fs.writeFileSync(path.join(tmp, 'latest-linux.yml'), yml, 'utf8');
    const script = path.join(ROOT, 'scripts', 'update-test.js');
    const run = args => cp.spawnSync(process.execPath, [script, '--dir', tmp, ...args], { encoding: 'utf8' });
    const ok = run([]);
    assert.equal(ok.status, 0, '标准 update-test 应校验 electron-builder AppImage latest-linux.yml 通过：' + ok.stdout + ok.stderr);

    fs.writeFileSync(path.join(tmp, 'SHA256SUMS'), `${'0'.repeat(64)}  ${name}\n`); // 损坏 sha256 但 yml sha512 仍正确 -> 标准门禁看 yml sha512
    assert.equal(run([]).status, 0, '标准 update-test 语义以 latest*.yml sha512 为准（不受无关文件影响）');
    fs.writeFileSync(path.join(tmp, 'SHA256SUMS'), ''); fs.unlinkSync(path.join(tmp, 'SHA256SUMS'));
    fs.writeFileSync(path.join(tmp, 'latest-linux.yml'), yml.replace(sha512, Buffer.alloc(64).toString('base64')) + '\n', 'utf8');
    assert.equal(run([]).status, 1, 'latest-linux.yml sha512 不匹配时标准门禁必须失败');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('N204-FIX5 release.yml release-verify 三平台统一标准 update-test 且合并目录统一 update-test --dir', () => {
  const steps = relDoc().jobs['release-verify'].steps;
  const up = steps.find(s => String(s.run || '').includes('Update-feed integrity') || String(s.name || '') === 'Update-feed integrity + drill gates');
  assert.ok(up, '找到 Update-feed integrity + drill gates 步骤');
  assert.ok(String(up.run).includes('node scripts/update-test.js'), '保留标准 node scripts/update-test.js');
  assert.ok(!String(up.run).includes('artifact-only'), '不再按 OS 分支传入非标准 artifact-only 参数');
  const merge = steps.find(s => String(s.run || '').includes('merge-release-artifacts.js'));
  assert.ok(merge && String(merge.run).includes('node scripts/update-test.js --dir'), '合并后仍跑标准 update-test.js --dir');
});

test('N204-FIX6 macOS 无证书 CI 构建不注入空 CSC_LINK 字符串且用 ad-hoc 签名，有证书时保留原签名 dist 契约', () => {
  const doc = relDoc();
  const el = doc.jobs.electron;
  const flagExpr = String((el.env || {}).HAS_SIGNING_CERT || '');
  assert.ok(flagExpr.includes('secrets.CSC_LINK'), 'electron job 须以 job 级 env 判断签名 secret 是否存在（避免 secrets 直接进 if）');

  const runSteps = el.steps.filter(s => String(s.run || '').startsWith('npm run dist'));
  assert.ok(runSteps.length >= 2, 'dist 步骤须区分有证书与无证书两个分支');
  /* [N206/AGENTS §3] S1 按 OS 分流证书后，签名条件拆为 OS 专属 secret 判定（job env 禁 runner 上下文故在 step if 组合 runner.os） */
  assert.ok(flagExpr.includes('secrets.MAC_CSC_LINK') || String((el.env || {}).HAS_MAC_SIGNING_CERT || '').includes('secrets.MAC_CSC_LINK'), 'job env 含 MAC 证书判定');
  assert.ok(String((el.env || {}).HAS_WIN_SIGNING_CERT || '').includes('secrets.WIN_CSC_LINK'), 'job env 含 WIN 证书判定（不含 runner 上下文）');
  assert.ok(!String((el.env || {}).HAS_MAC_SIGNING_CERT).includes('runner.') && !String((el.env || {}).HAS_WIN_SIGNING_CERT).includes('runner.'), 'job 级 env 严禁使用 runner 上下文（GitHub 工作流解析器会拒绝）');
  const signed = el.steps.find(s => s.run === 'npm run dist -- --publish never' && String(s['if'] || '').includes('HAS_MAC_SIGNING_CERT'));
  assert.ok(signed, '须保留精确 run 为 npm run dist -- --publish never 的签名分支步骤');
  assert.ok(signed.env && String(signed.env.CSC_LINK || '').includes('secrets.CSC_LINK'), '签名分支保留 CSC_LINK env 契约');
  assert.ok(String(signed['if']).includes("HAS_MAC_SIGNING_CERT == '1'") && String(signed['if']).includes("HAS_WIN_SIGNING_CERT == '1'") && String(signed['if']).includes('runner.os'), '签名分支按 OS 仅在对应平台证书 secret 就位时运行');

  const unsigned = el.steps.find(s => String(s.run || '').startsWith('npm run dist') && String(s['if'] || '').includes("HAS_MAC_SIGNING_CERT != '1'"));
  assert.ok(unsigned, '须存在无证书构建分支步骤');
  assert.ok(!unsigned.env || !('CSC_LINK' in unsigned.env), '无证书分支严禁注入 CSC_LINK（空字符串在 electron-builder 中会被当作证书路径导致 not a file）');
  assert.ok(String(unsigned.run).includes('mac.identity=-'), 'macOS 无证书构建须显式 ad-hoc identity=- 以通过 codesign --verify 并支持 arm64 运行');
  assert.ok(el.steps.indexOf(signed) < el.steps.indexOf(unsigned), '签名 dist 步骤须在数组中排在无证书 dist 之前以兼容既有静态契约查找');

  const yml = require('fs').readFileSync(require('path').join(ROOT, '.github/workflows/release.yml'), 'utf8');
  const ciIdx = yml.indexOf('- run: npm ci');
  const ciBlock = yml.slice(ciIdx, yml.indexOf('- run: npm run dist', ciIdx));
  assert.ok(!ciBlock.includes('CSC_LINK'), 'npm ci 到首个签名 dist 之间的文本片段仍不得含 CSC_LINK');
});
