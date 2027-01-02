/** N201 回归测试：按 N173/N174 孤立 release / deck-compass 发布仓与 public-ci 公开 CI 测试模型对齐更新源、导出合规与 SECURITY 入口 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createUpdateService } = require('../../scripts/update-service.js');
const { buildReleaseFiles } = require('../../scripts/export-release.js');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('N201-1 更新源坐标指向对外发布仓 deck-compass（build.publish 与 runtime-config 一致，hub repoUrl 同步）', async () => {
  const rc = JSON.parse(read('runtime-config.json'));
  assert.equal(rc.update.owner, 'Aber2210');
  assert.equal(rc.update.repo, 'deck-compass', 'runtime-config update.repo 必须指向孤立 release 的发布仓，不能指向私有全量仓 opsdeck');

  const pkg = JSON.parse(read('package.json'));
  const pub = [].concat(pkg.build.publish || [])[0] || {};
  assert.equal(pub.owner, 'Aber2210');
  assert.equal(pub.repo, 'deck-compass', 'build.publish.repo 也须指向发布仓 deck-compass，避免本地 dev/直接打包与导出包不一致');

  // 无 build.publish 的纯导出包回退路径同样走 deck-compass
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n201-up-'));
  try {
    const pkgPath = path.join(tmp, 'package.json');
    fs.writeFileSync(pkgPath, JSON.stringify({ name: 'opsdeck', build: {} }));
    const app = { getVersion: () => '1.0.0', isPackaged: false, getPath: () => tmp };
    const svc = createUpdateService({
      getDb: () => ({ settings: { update: {} } }), t: k => k, app, autoUpdater: null,
      auditLog: () => {}, resolveEnvValue: v => v, packageJsonPath: pkgPath, appDir: ROOT,
      downloadsDir: () => tmp, platform: 'win32', outboundOk: () => true,
      fetchFn: async () => { throw new Error('no fetch expected'); },
    });
    const handlers = new Map();
    svc.registerIpc((ch, fn) => handlers.set(ch, fn));
    const snap = handlers.get('update:centerGet')(null, {});
    assert.equal(snap.repoUrl, 'https://github.com/Aber2210/deck-compass', 'hub repoUrl 回退路径须指向 deck-compass');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N201-2 孤立 release 导出树包含 LICENSE 与 THIRD_PARTY_NOTICES.txt，打包 files 纳入二者且开源 README 引用声明', () => {
  const files = buildReleaseFiles(ROOT, {});
  assert.ok(files.has('LICENSE'), '导出集必须含 LICENSE');
  assert.ok(files.has('THIRD_PARTY_NOTICES.txt'), '导出集必须含 .txt 形式的第三方许可声明（白名单禁非 README 的 .md）');
  const mdFiles = [...files.keys()].filter(p => /\.md$/i.test(p));
  assert.deepEqual(mdFiles, ['README.md']);

  const pkg = JSON.parse(files.get('package.json').toString('utf8'));
  assert.ok(!pkg.build.publish, '导出 package.json 仍不带 publish 字段（断言不破坏）');
  for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.txt']) assert.ok(pkg.build.files.includes(f), `导出 build.files 必须打包 ${f}`);
  assert.ok(pkg.build.files.includes('src/js/quick-add-lib.js') || pkg.build.files.includes('src/**/*'), '运行源码闭包打包正常');

  const rc = JSON.parse(files.get('runtime-config.json').toString('utf8'));
  assert.equal(rc.update.repo, 'deck-compass', '导出 runtime-config 的更新源必须是发布仓 deck-compass');

  const txt = files.get('THIRD_PARTY_NOTICES.txt').toString('utf8');
  assert.ok(txt.includes('BSD-3-Clause') && txt.includes('node-forge'), '第三方声明保留 node-forge BSD-3-Clause 选型');
  assert.ok(txt.includes('Apache License') && txt.includes('The xterm.js authors'), '声明含 sqlite-wasm Apache-2.0 与 xterm MIT 原文');
  assert.ok(!txt.includes('Aber2210/opsdeck') && !txt.includes('D:\\Code'), '导出声明不得包含私有全量仓引用或本机私有路径');

  const readme = files.get('README.md').toString('utf8');
  assert.ok(readme.includes('THIRD_PARTY_NOTICES.txt'), '开源 README 须指向随附的 THIRD_PARTY_NOTICES.txt');
  assert.ok(readme.includes('deck-compass'), '开源 README 应说明对外发布仓/Release 来源 deck-compass');
  assert.ok(!readme.includes('Aber2210/opsdeck'), '开源 README 不得引导用户去私有全量仓');
});

test('N201-3 SECURITY.md 指向公开报告归属仓 deck-compass，明确私有全量仓 opsdeck 不接收外部报告', () => {
  const sec = read('SECURITY.md');
  assert.ok(sec.includes('https://github.com/Aber2210/deck-compass/security/advisories/new'), 'PVR 链接须指向 deck-compass');
  assert.ok(sec.includes('https://github.com/Aber2210/deck-compass/security'), 'Security 标签页链接须指向 deck-compass');
  assert.ok(!sec.includes('https://github.com/Aber2210/opsdeck/security'), '不得引导外部研究者访问私有全量仓 opsdeck 的 Security 链接');
  assert.ok(sec.includes('deck-compass') && sec.includes('opsdeck') && /私有|private/i.test(sec) && /release|发布/i.test(sec), '须说明 release/deck-compass 与私有全量仓的分工');
});

test('N201-4 docs/38 §8 台账已勘误发布/测试拓扑：不把私有全量仓 opsdeck 转公开列为前提，明确 public-ci/opsdeck-public-ci 测试通道', () => {
  const plan = read('docs/38-remediation-plan.md');
  const idx = plan.lastIndexOf('## 8.');
  const seg = plan.slice(idx);
  assert.ok(seg.includes('deck-compass') && seg.includes('opsdeck-public-ci'), 'docs/38 §8 须写明 deck-compass 发布仓与 opsdeck-public-ci 公开测试通道');
  assert.ok(!seg.includes('把 `Aber2210/opsdeck` 转为公开仓') && !seg.includes('仓库转公开与开启 PVR（私有仓实测 PVR API 404，转公开不可逆须用户确认）'), '不得继续把私有全量仓 opsdeck 转公开写成外部前提');
});
