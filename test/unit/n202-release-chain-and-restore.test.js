/** N202 独立评估抓出的发布链/启动恢复链真实缺陷回归：mac .app asar 校验、SHA256SUMS 缺失条目反查、restoreLastRunning/launchWithDeps 失败透传、空队列不空写、release.yml 与 release-notes 真实性 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const asar = require('@electron/asar');
const yaml = require('js-yaml');

const { verifyUnpackedAsars } = require('../../scripts/verify-packed.js');
const { mergeReleaseArtifacts } = require('../../scripts/merge-release-artifacts.js');
const { createShellService } = require('../../scripts/shell-service.js');
const { createProcessService } = require('../../scripts/process-service.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');

const ROOT = path.join(__dirname, '..', '..');
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

test('N202-C1 verifyUnpackedAsars 能定位标准 macOS `<dir>/<App>.app/Contents/Resources/app.asar` 且检出缺文件', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-macasar-'));
  try {
    async function makeAsar(asarPath, omit) {
      const src = path.join(tmp, 'src-' + Math.random().toString(36).slice(2, 7));
      fs.mkdirSync(src, { recursive: true });
      const files = { 'package.json': '{"name":"opsdeck"}', 'main.js': 'console.log(1)', 'preload.js': 'console.log(2)', 'lsm-schema.json': '{}', 'deprecations.json': '{}' };
      for (const [k, v] of Object.entries(files)) if (k !== omit) fs.writeFileSync(path.join(src, k), v);
      fs.mkdirSync(path.dirname(asarPath), { recursive: true });
      await asar.createPackage(src, asarPath);
    }
    await makeAsar(path.join(tmp, 'mac-arm64', 'OpsDeck.app', 'Contents', 'Resources', 'app.asar'), null);
    await makeAsar(path.join(tmp, 'win-unpacked', 'resources', 'app.asar'), null);

    const rs = verifyUnpackedAsars(tmp);
    assert.equal(rs.length, 2, 'mac `.app` 包与 Windows 解包目录都应被识别，不能只找到 win-unpacked');
    assert.ok(rs.every(r => r.ok), '完整 asar 均应通过完整性检查');

    // 缺失 preload 的 mac 包必须判 ok:false
    await makeAsar(path.join(tmp, 'mac', 'Broken.app', 'Contents', 'Resources', 'app.asar'), 'preload.js');
    const rs2 = verifyUnpackedAsars(tmp);
    assert.ok(rs2.some(r => r.dir.includes(`${path.sep}mac`) || r.dir.endsWith(`${path.sep}mac`)), 'mac 目录被覆盖');
    const broken = rs2.find(r => r.dir.endsWith(`${path.sep}mac`));
    assert.ok(broken && !broken.ok && broken.missing.includes('preload.js'), 'mac .app 内缺 preload.js 必须检出失败而非漏查');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N202-C2 merge-release-artifacts 反查 SHA256SUMS 声明但磁盘缺失的文件（拒绝漏传 blockmap 后静默放行）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-merge-'));
  try {
    const sub = path.join(tmp, 'in', 'lsm-electron-windows-latest');
    fs.mkdirSync(sub, { recursive: true });
    const pkgBuf = Buffer.from('fake zip bytes for merge test');
    const blkBuf = Buffer.from('fake blockmap bytes');
    fs.writeFileSync(path.join(sub, 'OpsDeck-15.0.2-win-x64.zip'), pkgBuf);
    // 平台 SHA256SUMS 含 blockmap 但目录里没有 blockmap 文件
    fs.writeFileSync(path.join(sub, 'SHA256SUMS'), `${sha256(pkgBuf)}  OpsDeck-15.0.2-win-x64.zip\n${sha256(blkBuf)}  OpsDeck-15.0.2-win-x64.zip.blockmap\n`);
    assert.throws(() => mergeReleaseArtifacts(path.join(tmp, 'in'), path.join(tmp, 'out')), /缺失|SHA256|清单/);

    // 补齐 blockmap 后应成功合并，合并清单包含安装包与 blockmap
    fs.writeFileSync(path.join(sub, 'OpsDeck-15.0.2-win-x64.zip.blockmap'), blkBuf);
    const r = mergeReleaseArtifacts(path.join(tmp, 'in'), path.join(tmp, 'out'));
    assert.ok(r.counts.packages >= 2);
    const mergedSums = fs.readFileSync(path.join(tmp, 'out', 'SHA256SUMS'), 'utf8');
    assert.ok(mergedSums.includes('OpsDeck-15.0.2-win-x64.zip.blockmap'));
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'OpsDeck-15.0.2-win-x64.zip.blockmap')));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N202-C3 restoreLastRunning 启动失败立即跳过 sleep/waitReady 并返回失败汇总与审计记录', async () => {
  const launches = [], waits = [], sleeps = [], audits = [];
  const services = [
    { id: 'app', dependsOn: ['db'], health: { type: 'http', port: 8080, timeout: 3 } },
    { id: 'db', health: { type: 'http', port: 5432, timeout: 3 } },
  ];
  const svc = createShellService({
    getDb: () => ({ services, settings: { restoreOnStart: true }, lastRunning: ['app', 'db'] }),
    launchServiceById: id => { launches.push(id); return id === 'db' ? { ok: false, error: 'secret locked' } : { ok: true }; },
    sleep: async ms => { sleeps.push(ms); },
    waitReady: async id => { waits.push(id); return true; },
    auditLog: (...a) => audits.push(a),
  });
  const r = await svc.restoreLastRunning();
  assert.deepEqual(launches, ['db', 'app']);
  assert.ok(!waits.includes('db'), '启动失败的依赖服务不得再空等 waitReady（默认 120s）');
  assert.equal(sleeps.length, 1, '启动失败项跳过无意义 sleep(500)，只给成功启动项等待');
  assert.ok(r && r.ok === false && Array.isArray(r.failed) && r.failed.includes('db'), '返回值须包含失败汇总 ok:false 与 failed 列表');
  assert.ok(audits.some(a => String(a[0]).includes('restore')), '失败汇总须写审计日志留痕');
});

function mkPsForDeps() {
  const vault = { key: null, data: { secrets: {} } };
  const db = {
    terminals: [], settings: { launchMode: 'embedded' },
    services: [
      { id: 's-bad', name: 'bad', path: os.tmpdir(), host: 'local', commands: [], env: [], health: { type: 'none' } },
      { id: 's-target', name: 'target', path: os.tmpdir(), host: 'local', dependsOn: ['s-bad'], commands: [{ id: 'c', cmd: 'node y.js', enabled: true, exec: 'and' }], env: [], health: { type: 'none' } },
    ],
  };
  const ps = createProcessService({
    getDb: () => db, send: () => {}, t: k => k, pushLog: () => {}, rotateIfNeeded: () => {}, sanitizeDeep: x => x,
    resolveEnvValue: v => v, whichSync: () => null, asQuote: s => s, ptyMod: null, vault,
    recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true, cancelAutoRestart: () => {}, maybeAutoRestart: () => {},
    startMetrics: () => {}, stopMetrics: () => {}, getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    platform: 'win32', spawnFn: () => { const c = new EventEmitter(); c.pid = 4321; c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {}; c.unref = () => {}; return c; },
  });
  return { ps, db };
}

test('N202-C4 launchWithDeps 硬依赖启动失败时返回 ok:false 且不强拉依赖目标造成假成功', async () => {
  const { ps } = mkPsForDeps();
  const r = await ps.launchWithDeps('s-target');
  assert.equal(r.ok, false, 'dependsOn 硬依赖启动失败时不得返回 ok:true 让上层弹绿色成功 toast');
  assert.equal(ps.running.has('s-target'), false, '依赖未起来不应把目标标记为已运行');
  assert.ok(r.failedDeps || r.depFailed || r.error, '失败原因须可定位到依赖');
});

test('N202-C5 WebDAV 同步队列每 5 分钟空重试不再无意义重写 data.json', async () => {
  let saves = 0;
  const db = { settings: { sync: {} }, syncQueue: [] };
  const svc = createDataSyncService({
    getDb: () => db, saveDb: () => { saves++; }, uuid: () => 'u', hasCycle: () => false,
    t: k => k, auditLog: () => {}, send: () => {}, resolveEnvValue: v => v, outboundOk: () => true,
    dialog: {}, getAnyWin: () => null, getDownloadsDir: () => os.tmpdir(),
    snapshotConfigBase: () => {}, configPushNow: async () => ({}), cfgsvcPushNow: async () => ({}),
  });
  try {
    const r = await svc.retrySyncNow();
    assert.deepEqual(r, { ok: true, results: [] });
    assert.equal(saves, 0, '同步队列为空时不应调用 saveDb 触发磁盘原子写与 .bak 复制');
  } finally { svc.stopAutoRetry(); }
});

test('N202-C6 release.yml 最小权限/含 blockmap 上传/单发布指向 deck-compass；release-notes 不含虚假“新增/随包 docs”宣称', () => {
  const doc = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8'));
  assert.equal(doc.jobs.electron.permissions.contents, 'read', 'electron 矩阵仅打包上传 workflow artifact，不需 contents:write');
  const up = doc.jobs.electron.steps.find(s => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-artifact'));
  assert.ok(String(up.with.path).includes('release/*.blockmap'), 'upload-artifact 须包含 blockmap，与 SHA256SUMS 条目一致');
  const relSteps = doc.jobs.release.steps;
  const pub = relSteps.find(s => typeof s.uses === 'string' && s.uses.startsWith('softprops/action-gh-release'));
  assert.ok(pub && pub.with && pub.with.repository, 'action-gh-release 必须显式指定发布仓 repository（防默认发到私有全量仓）');
  assert.ok(String(pub.with.repository).includes('deck-compass'), '默认发布仓应为 deck-compass（可用 vars 覆盖）');
  assert.ok(pub.with.token, '跨仓发布须显式配置 token（支持 RELEASE_GH_TOKEN Secret 回退）');

  const rn = fs.readFileSync(path.join(ROOT, 'scripts/release-notes.js'), 'utf8');
  assert.ok(!rn.includes('本版本需求矩阵新增（全部 ✅）'), 'release-notes 不得把矩阵固定末 20 行冒充本版新增');
  assert.ok(!rn.includes('随包交付'), 'release-notes 不得声称未打包的 docs/ 随包交付');
});

test('N202-C7 文档披露与实现一致（SHA256 示例覆盖 zip、更新只读检查默认开启如实写、联邦开关无 UI 入口如实写）', () => {
  const guide = fs.readFileSync(path.join(ROOT, 'docs', '05-使用指南.md'), 'utf8');
  assert.ok(!guide.includes('Get-FileHash .\\OpsDeck-*.exe'), '手册默认产物为 zip，Get-FileHash 示例不能只写 .exe');
  const plan = fs.readFileSync(path.join(ROOT, 'docs', '38-remediation-plan.md'), 'utf8');
  assert.ok(!plan.includes('后台与网络面已全部默认关闭并在手册声明 Non-goals'), '更新只读检查默认开启，不能笼统宣称所有后台与网络面全部关闭');
});
