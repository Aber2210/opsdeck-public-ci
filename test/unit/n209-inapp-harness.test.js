/** N209-B：应用内一键升级构建计划、干净 VM harness 纯函数与 workflow 契约测试（全离线，绝不调用 main/真实打包）。 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..', '..');
const L = require('../../scripts/e4-inapp-upgrade-lib.js');
const B = require('../../scripts/build-inapp-upgrade-candidates.js');
const wfText = () => fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'inapp-upgrade-e4.yml'), 'utf8');
const wfDoc = () => yaml.load(wfText());

test('N209-U01 computeInappCandidatePlan 固定 4 包顺序、版本与 target/lsmBuildTarget 映射', () => {
  const out = path.join('D:', 'tmp', 'inapp out');
  const plan = B.computeInappCandidatePlan({ releaseVersion: '0.1.1', baseVersion: '0.1.0' }, out);
  assert.equal(plan.baseVersion, '0.1.0');
  assert.equal(plan.targetVersion, '0.1.1');
  assert.equal(plan.outRoot, path.resolve(out));
  assert.deepEqual(plan.packages.map(p => p.key), ['base-zip', 'base-nsis', 'target-zip', 'target-nsis']);
  assert.deepEqual(plan.packages.map(p => p.version), ['0.1.0', '0.1.0', '0.1.1', '0.1.1']);
  assert.deepEqual(plan.packages.map(p => p.target), ['zip', 'nsis', 'zip', 'nsis']);
  assert.deepEqual(plan.packages.map(p => p.lsmBuildTarget), ['zip', 'nsis', 'zip', 'nsis']);
  for (const p of plan.packages) {
    assert.equal(p.stageDir, p.key);
    assert.equal(typeof p.dirName, 'string');
    assert.ok(p.dirName.length > 0);
  }
});

test('N209-U02 computeInappCandidatePlan 默认 baseVersion=0.1.0 且拒绝同版本与非法版本', () => {
  const plan = B.computeInappCandidatePlan({ releaseVersion: '0.1.2' }, '/tmp/inapp-default-base');
  assert.equal(plan.baseVersion, '0.1.0');
  assert.equal(plan.targetVersion, '0.1.2');
  assert.throws(() => B.computeInappCandidatePlan({ releaseVersion: '0.1.0', baseVersion: '0.1.0' }, '/tmp/x'), /version|版本/i);
  assert.throws(() => B.computeInappCandidatePlan({ releaseVersion: 'bad', baseVersion: '0.1.0' }, '/tmp/x'), /version|版本/i);
  assert.throws(() => B.computeInappCandidatePlan({ releaseVersion: '0.1.1', baseVersion: '01.0.0' }, '/tmp/x'), /version|版本/i);
  assert.throws(() => B.computeInappCandidatePlan({}, '/tmp/x'), /version|版本/i);
});

test('N209-U03 parseInappArgs portable/nsis 合法参数解析与默认值', () => {
  const p = L.parseInappArgs(['--kind', 'portable', '--base-zip-dir', 'bz', '--target-zip-dir', 'tz', '--work', 'w', '--report', 'r.json']);
  assert.equal(p.kind, 'portable');
  assert.equal(p.baseZipDir, 'bz');
  assert.equal(p.targetZipDir, 'tz');
  assert.equal(p.workDir, 'w');
  assert.equal(p.reportPath, 'r.json');
  assert.equal(p.baseVersion, '0.1.0');
  assert.equal(p.targetVersion, undefined);
  assert.equal(p.liveGithub, false);
  assert.equal(p.expectTargetSha256, '');

  const n = L.parseInappArgs(['--kind', 'nsis', '--base-nsis-dir', 'bn', '--target-nsis-dir', 'tn', '--work', 'wn', '--report', 'rn.json', '--base-version', '0.2.0', '--target-version', '0.2.1']);
  assert.equal(n.kind, 'nsis');
  assert.equal(n.baseNsisDir, 'bn');
  assert.equal(n.targetNsisDir, 'tn');
  assert.equal(n.baseVersion, '0.2.0');
  assert.equal(n.targetVersion, '0.2.1');
});

test('N209-U04 parseInappArgs 缺必填或版本非法抛 Error 且消息指明参数/version', () => {
  assert.throws(() => L.parseInappArgs(['--base-zip-dir', 'bz', '--work', 'w', '--report', 'r']), /--kind/);
  assert.throws(() => L.parseInappArgs(['--kind', 'other', '--work', 'w', '--report', 'r']), /--kind/);
  assert.throws(() => L.parseInappArgs(['--kind', 'portable', '--base-zip-dir', 'bz', '--report', 'r']), /--work/);
  assert.throws(() => L.parseInappArgs(['--kind', 'portable', '--base-zip-dir', 'bz', '--work', 'w']), /--report/);
  assert.throws(() => L.parseInappArgs(['--kind', 'portable', '--work', 'w', '--report', 'r']), /--base-zip-dir/);
  assert.throws(() => L.parseInappArgs(['--kind', 'nsis', '--work', 'w', '--report', 'r']), /--base-nsis-dir/);
  assert.throws(() => L.parseInappArgs(['--kind', 'portable', '--base-zip-dir', 'bz', '--work', 'w', '--report', 'r', '--base-version', '1.2']), /version|版本/i);
  assert.throws(() => L.parseInappArgs(['--kind', 'portable', '--base-zip-dir', 'bz', '--work', 'w', '--report', 'r', '--target-version', 'x']), /version|版本/i);
});

test('N209-U05 parseInappArgs --live-github 布尔旗标与 live 模式目录规则', () => {
  const live = L.parseInappArgs(['--live-github', '--kind', 'nsis', '--base-nsis-dir', 'bn', '--work', 'w', '--report', 'r.json', '--target-version', '0.1.1']);
  assert.equal(live.liveGithub, true);
  assert.equal(live.kind, 'nsis');
  assert.equal(live.baseNsisDir, 'bn');
  assert.equal(live.targetNsisDir, '');
  assert.equal(live.targetVersion, '0.1.1');
  assert.throws(() => L.parseInappArgs(['--live-github', '--kind', 'portable', '--work', 'w', '--report', 'r']), /--base-zip-dir/);
});

test('N209-U06 parseInappArgs --expect-target-sha256 校验 64 位 hex 并转小写', () => {
  const hex = 'A'.repeat(64);
  const ok = L.parseInappArgs(['--kind', 'zip'.replace('zip', 'portable'), '--base-zip-dir', 'bz', '--work', 'w', '--report', 'r', '--expect-target-sha256', hex]);
  assert.equal(ok.expectTargetSha256, 'a'.repeat(64));
  assert.throws(() => L.parseInappArgs(['--kind', 'portable', '--base-zip-dir', 'bz', '--work', 'w', '--report', 'r', '--expect-target-sha256', 'abc']), /sha256|expect/i);
  assert.throws(() => L.parseInappArgs(['--kind', 'portable', '--base-zip-dir', 'bz', '--work', 'w', '--report', 'r', '--expect-target-sha256', 'g'.repeat(64)]), /sha256|expect/i);
});

test('N209-U07 sha256SumsText 排序、两空格分隔、去自引用与真实 sha256 格式', () => {
  const a = crypto.createHash('sha256').update('alpha').digest('hex');
  const b = crypto.createHash('sha256').update('beta').digest('hex');
  const s = L.sha256SumsText([
    { name: 'b.zip', sha256: b.toUpperCase() },
    { name: 'SHA256SUMS', sha256: a },
    { name: 'a.zip', sha256: a },
  ]);
  assert.equal(s, `${a}  a.zip\n${b}  b.zip\n`);
  assert.equal(L.sha256SumsText([]), '');
  assert.equal(L.sha256SumsText([{ name: 'sha256sums', sha256: a }]), '');
});

test('N209-U08 buildMockReleasePayload 白名单资产、URL 编码与 GitHub Release 字段', () => {
  const payload = L.buildMockReleasePayload({
    targetVersion: '0.1.1', baseUrl: 'http://127.0.0.1:54321/',
    assets: [
      { name: 'OpsDeck-0.1.1-win-x64.zip', size: 100 },
      { name: 'OpsDeck Setup 0.1.1.exe', size: 200 },
      { name: 'uninstall-OpsDeck.exe', size: 50 },
      { name: 'OpsDeck.exe.blockmap', size: 20 },
      { name: 'notes.txt', size: 5 },
      { name: 'SHA256SUMS', size: 120 },
    ],
  });
  assert.equal(payload.tag_name, 'v0.1.1');
  assert.equal(payload.name, 'OpsDeck v0.1.1');
  assert.equal(payload.html_url, 'http://127.0.0.1:54321');
  assert.equal(payload.body, 'In-app upgrade verification package');
  assert.ok(typeof payload.published_at === 'string' && payload.published_at.length > 0);
  const names = payload.assets.map(a => a.name).sort();
  assert.deepEqual(names, ['OpsDeck Setup 0.1.1.exe', 'OpsDeck-0.1.1-win-x64.zip', 'SHA256SUMS'].sort());
  for (const a of payload.assets) {
    const expectUrl = 'http://127.0.0.1:54321/' + encodeURIComponent(a.name);
    assert.equal(a.url, expectUrl);
    assert.equal(a.browser_download_url, expectUrl);
    assert.equal(a.content_type, 'application/octet-stream');
    assert.ok(a.size > 0);
  }
});

test('N209-U09 classifyInstallerButtonText 英文分类且 Cancel/Back 优先排除', () => {
  assert.equal(L.classifyInstallerButtonText('&Next >'), 'next');
  assert.equal(L.classifyInstallerButtonText('&Install'), 'install');
  assert.equal(L.classifyInstallerButtonText('&Finish'), 'finish');
  assert.equal(L.classifyInstallerButtonText('Cancel'), 'skip');
  assert.equal(L.classifyInstallerButtonText('<&Back'), 'skip');
  assert.equal(L.classifyInstallerButtonText('Next >'), 'next');
  assert.equal(L.classifyInstallerButtonText('OK'), 'ok');
  assert.equal(L.classifyInstallerButtonText('Yes'), 'ok');
  assert.equal(L.classifyInstallerButtonText('Cancel installation'), 'skip');
  assert.equal(L.classifyInstallerButtonText('Back to Install'), 'skip');
  assert.equal(L.classifyInstallerButtonText(''), 'other');
  assert.equal(L.classifyInstallerButtonText(null), 'other');
  assert.equal(L.classifyInstallerButtonText('Browse...'), 'other');
});

test('N209-U10 classifyInstallerButtonText 中文分类与优先级', () => {
  assert.equal(L.classifyInstallerButtonText('下一步(&N)'), 'next');
  assert.equal(L.classifyInstallerButtonText('安 装'), 'other');   /* 含中间空格非连续子串时不误判 */
  assert.equal(L.classifyInstallerButtonText('安装(&I)'), 'install');
  assert.equal(L.classifyInstallerButtonText('完成'), 'finish');
  assert.equal(L.classifyInstallerButtonText('取消'), 'skip');
  assert.equal(L.classifyInstallerButtonText('返回'), 'skip');
  assert.equal(L.classifyInstallerButtonText('确定'), 'ok');
  assert.equal(L.classifyInstallerButtonText('是'), 'ok');
  assert.equal(L.classifyInstallerButtonText('取消安装'), 'skip');
  assert.equal(L.classifyInstallerButtonText('安装 >'), 'install');
});

function goodReport(kind, targetVersion = '0.1.1') {
  return {
    ok: true, mode: kind,
    steps: L.REQUIRED_INAPP_STEPS[kind].map(id => ({ id, ok: true })),
    summary: { baseVersion: '0.1.0', targetVersion, finalVersion: targetVersion, seedPreserved: true },
  };
}

test('N209-U11 validateInappReport 合法 portable/nsis 报告通过且必需步骤 ID 正确', () => {
  assert.deepEqual(L.REQUIRED_INAPP_STEPS.portable, [
    'preclean', 'extract-base', 'launch-base-seed',
    'inapp-check-download', 'inapp-apply-and-relaunch', 'verify-upgraded-runtime-and-data',
  ]);
  assert.deepEqual(L.REQUIRED_INAPP_STEPS.nsis, [
    'preclean', 'install-base-seed', 'launch-base',
    'inapp-check-download', 'inapp-launch-and-complete-installer', 'verify-upgraded-runtime-and-data',
  ]);
  assert.equal(Object.isFrozen(L.REQUIRED_INAPP_STEPS), true);
  for (const kind of ['portable', 'nsis']) {
    const v = L.validateInappReport(goodReport(kind), kind);
    assert.deepEqual(v, { ok: true, missingOrFailed: [] });
  }
});

test('N209-U12 validateInappReport 对缺步、失败步、ok/mode/summary 异常 fail-closed', () => {
  const miss = goodReport('portable');
  miss.steps = miss.steps.filter(s => s.id !== 'inapp-check-download');
  const vm = L.validateInappReport(miss, 'portable');
  assert.equal(vm.ok, false);
  assert.ok(vm.missingOrFailed.includes('inapp-check-download'));

  const failed = goodReport('nsis');
  failed.steps.find(s => s.id === 'inapp-launch-and-complete-installer').ok = false;
  assert.ok(L.validateInappReport(failed, 'nsis').missingOrFailed.includes('inapp-launch-and-complete-installer'));

  for (const mutate of [
    r => { r.ok = false; },
    r => { r.mode = 'nsis'; },
    r => { r.summary.finalVersion = '0.1.0'; },
    r => { r.summary.seedPreserved = false; },
    r => { r.summary = null; },
  ]) {
    const r = goodReport('portable');
    mutate(r);
    const v = L.validateInappReport(r, 'portable');
    assert.equal(v.ok, false);
    assert.ok(v.missingOrFailed.length > 0);
  }
  assert.equal(L.validateInappReport(goodReport('portable'), 'unknown').ok, false);
});

test('N209-U13 redactSecretText 全量替换 token 且空 secret 原样返回', () => {
  const secret = 'ghp_exampleSecretToken1234567890';
  const text = `Authorization failed for ${secret}: retry ${secret} failed`;
  const red = L.redactSecretText(text, secret);
  assert.ok(!red.includes(secret));
  assert.equal(red, 'Authorization failed for ***REDACTED***: retry ***REDACTED*** failed');
  assert.equal(L.redactSecretText('plain text', ''), 'plain text');
  assert.equal(L.redactSecretText('plain text', null), 'plain text');
  assert.equal(L.redactSecretText('', secret), '');
});

test('N209-U14 workflow 仅 workflow_dispatch、权限只读、5 个 windows-latest job 且无 Release 发布动作', () => {
  const doc = wfDoc();
  assert.equal(doc.name, 'In-App Upgrade Clean Windows VM (E4)');
  const on = doc.on || doc['on'];
  assert.ok(on && typeof on === 'object');
  assert.deepEqual(Object.keys(on), ['workflow_dispatch']);
  assert.equal(on.workflow_dispatch.inputs.useLiveGithubSource.default, false);
  assert.equal(on.workflow_dispatch.inputs.useLiveGithubSource.type, 'boolean');
  assert.deepEqual(doc.permissions, { contents: 'read' });
  const jobs = doc.jobs || {};
  assert.deepEqual(Object.keys(jobs).sort(), [
    'build-inapp-candidates', 'inapp-nsis-clean-vm', 'inapp-nsis-live-github',
    'inapp-portable-clean-vm', 'inapp-portable-live-github',
  ].sort());
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(job['runs-on'], 'windows-latest', name + ' runs-on windows-latest');
    assert.deepEqual(job.permissions, { contents: 'read' }, name + ' job 级只读权限');
  }
  assert.ok(!wfText().includes('softprops/action-gh-release'));
});

test('N209-U15 workflow 条件分流、secret 精确仅 2 处且 harness step 无外部静默覆盖安装', () => {
  const raw = wfText();
  const doc = wfDoc();
  const jobs = doc.jobs;
  const secretRefs = raw.match(/secrets\.RELEASE_GH_TOKEN/g) || [];
  assert.equal(secretRefs.length, 2, 'secrets.RELEASE_GH_TOKEN 全文恰好出现 2 次');

  for (const name of ['inapp-portable-clean-vm', 'inapp-nsis-clean-vm']) {
    assert.ok(String(jobs[name].if || '').includes('useLiveGithubSource'), name + ' 有 useLiveGithubSource 条件');
    assert.ok(!JSON.stringify(jobs[name]).includes('secrets.'), name + ' mock job 绝不引用 secrets');
  }
  for (const name of ['inapp-portable-live-github', 'inapp-nsis-live-github']) {
    assert.ok(String(jobs[name].if || '').includes('useLiveGithubSource'), name + ' 有 useLiveGithubSource 条件');
    assert.deepEqual(jobs[name].needs, ['build-inapp-candidates']);
  }
  assert.equal(jobs['build-inapp-candidates'].if, undefined);

  let liveSecretSteps = 0;
  let harnessSteps = 0;
  for (const [jname, job] of Object.entries(jobs)) {
    for (const step of job.steps || []) {
      const run = String(step.run || '');
      const stepJson = JSON.stringify(step);
      if (stepJson.includes('secrets.')) {
        assert.ok(run.includes('e4-inapp-upgrade.js') && run.includes('--live-github'), '只有 live harness step 引用 secrets');
        assert.equal(step.env && step.env.RELEASE_GH_TOKEN, '${{ secrets.RELEASE_GH_TOKEN }}');
        liveSecretSteps++;
      }
      assert.ok(!(step.env && step.env.LSM_UPDATE_MOCK_RELEASE), 'workflow 不预设 mock env');
      if (run.includes('e4-inapp-upgrade.js')) {
        harnessSteps++;
        assert.ok(!run.includes('/S') && !run.includes('/s'), jname + ' harness step 不得含外部 /S 覆盖安装参数');
        if (jname.endsWith('live-github')) {
          assert.ok(run.includes('--live-github'));
          assert.ok(!run.includes('--target-zip-dir') && !run.includes('--target-nsis-dir'), 'live step 不依赖本地 target 目录');
          assert.ok(run.includes('--base-zip-dir') && run.includes('--base-nsis-dir'), 'live step 传起点目录');
          assert.ok(!run.includes('--expect-target-sha256'));
        } else {
          assert.ok(!run.includes('--live-github'), 'mock harness step 不传 --live-github');
        }
      }
    }
  }
  assert.equal(liveSecretSteps, 2);
  assert.equal(harnessSteps, 4, '2 个 mock + 2 个 live 共 4 个 harness step');
  const buildJobRuns = (jobs['build-inapp-candidates'].steps || []).map(s => String(s.run || '')).join('\n');
  assert.ok(buildJobRuns.includes('scripts/build-inapp-upgrade-candidates.js'));
  assert.ok(!buildJobRuns.includes('secrets.'));
});

test('N209-CR01 closeElectronAppSafe 对 app.process() 抛 TypeError / app.close() reject / kill 抛错全部容错且仍尝试 close', async () => {
  const { closeElectronAppSafe } = require('../../scripts/e4-inapp-upgrade-lib.js');
  let closeCalls = 0;
  const brokenProcApp = {
    process() { throw new TypeError("Cannot read properties of undefined (reading '_object')"); },
    async close() { closeCalls++; },
  };
  await assert.doesNotReject(() => closeElectronAppSafe(brokenProcApp, { sleepFn: async () => {}, pidAliveFn: () => false, timeoutMs: 100 }),
    'process() 抛错时 closeElectronAppSafe 绝不向调用方 reject');
  await closeElectronAppSafe(brokenProcApp, { sleepFn: async () => {}, pidAliveFn: () => false, timeoutMs: 100 });
  assert.equal(closeCalls, 2, 'process() 取不到仍须尝试 app.close()');

  let killCalled = 0;
  const closeRejectApp = {
    process() { return { pid: 12345, exitCode: null, kill() { killCalled++; } }; },
    close() { return Promise.reject(new Error('Target closed')); },
  };
  await assert.doesNotReject(() => closeElectronAppSafe(closeRejectApp, { sleepFn: async () => {}, pidAliveFn: () => false, timeoutMs: 100 }));
  assert.equal(killCalled, 1, 'app.close() 拒绝且 proc 未退出时应容错尝试 proc.kill()');
  await assert.doesNotReject(() => closeElectronAppSafe(null, {}), 'null app 直接安全返回');
});

test('N209-FINALIZE finalizeInappReport 对 6 步全 ok 且 summary 合法的初始 ok:false 报告正确置 ok:true，失败步骤不误标', () => {
  const { finalizeInappReport, REQUIRED_INAPP_STEPS } = require('../../scripts/e4-inapp-upgrade-lib.js');
  for (const kind of ['portable', 'nsis']) {
    const mkRep = () => ({
      ok: false, mode: kind,
      steps: REQUIRED_INAPP_STEPS[kind].map(id => ({ id, ok: true, ms: 10, detail: {} })),
      summary: { baseVersion: '0.1.0', targetVersion: '0.1.1', finalVersion: '0.1.1', seedPreserved: true },
    });
    const good = mkRep();
    assert.equal(finalizeInappReport(good, kind), true, `kind=${kind} 6 步全过不应因初始 ok:false 自引用被误判失败`);
    assert.equal(good.ok, true, 'finalizeInappReport 必须把通过的 report.ok 写成 true 供落盘');
    assert.ok(!good.diagnostics, '成功报告不得写入 validationMissingOrFailed diagnostics');

    const badStep = mkRep();
    badStep.steps[2].ok = false;
    assert.equal(finalizeInappReport(badStep, kind), false, '存在失败步骤时不得判 ok:true');
    assert.equal(badStep.ok, false);

    const badVer = mkRep();
    badVer.summary.finalVersion = '0.1.0';
    assert.equal(finalizeInappReport(badVer, kind), false, 'finalVersion 不等于 targetVersion 必须判失败');
  }
});
