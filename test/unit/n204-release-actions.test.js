/** N204 release.yml 用 GitHub Actions 干跑发布流水线（verifyOnly）与跨平台 xvfb/合并校验改造契约测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..', '..');
function relDoc() { return yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8')); }

test('N204-A1 release.yml workflow_dispatch 支持 verifyOnly 布尔输入，release 发布 job 在 verifyOnly 下不运行而 tag 正常', () => {
  const doc = relDoc();
  const onCfg = doc['on'] || doc[true] || {};
  const wd = onCfg.workflow_dispatch || {};
  assert.ok(wd.inputs && wd.inputs.verifyOnly, 'workflow_dispatch.inputs.verifyOnly 必须存在');
  assert.equal(wd.inputs.verifyOnly.type, 'boolean');
  assert.equal(wd.inputs.verifyOnly.default, true, 'workflow_dispatch 手动触发默认 verifyOnly 干跑，防一键误发布');

  const relIf = String(doc.jobs.release['if'] || '');
  assert.ok(relIf.includes('refs/tags/'), 'release 仍只允许 tag 触发');
  assert.ok(relIf.includes('!inputs.verifyOnly') || relIf.includes('! inputs.verifyOnly') || relIf.includes('! (inputs.verifyOnly)'), 'release 发布 job 必须排除 verifyOnly');
  assert.deepEqual(doc.jobs.release.needs, ['release-verify'], 'release 仍依赖 release-verify（原断言契约不变）');

  const rvIf = String(doc.jobs['release-verify']['if'] || '');
  assert.ok(rvIf.includes('refs/tags/') && rvIf.includes('inputs.verifyOnly') && !rvIf.includes('!inputs.verifyOnly'), 'release-verify 在 tag 或 verifyOnly 时均运行');
});

test('N204-A2 release-verify 在 verifyOnly 也执行逐平台 update-test 并在 ubuntu leg 做全平台合并与合并 update-test', () => {
  const doc = relDoc();
  const steps = doc.jobs['release-verify'].steps;
  assert.ok(steps.some(s => String(s.run || '').includes('node scripts/update-test.js')), '保留逐平台 update-test');
  const dlAll = steps.find(s => typeof s.uses === 'string' && s.uses.startsWith('actions/download-artifact') && s.with && s.with.pattern === 'lsm-electron-*');
  assert.ok(dlAll, 'release-verify 含下载全部 lsm-electron-* 产物的步骤');
  assert.equal(dlAll.with['merge-multiple'], false, '各 OS 产物分目录存放避免同名覆盖');
  assert.ok(String(dlAll['if'] || '').includes('ubuntu-latest'), '全平台下载只在 ubuntu leg 做一次');
  const mergeStep = steps.find(s => String(s.run || '').includes('merge-release-artifacts.js'));
  assert.ok(mergeStep && String(mergeStep.run).includes('update-test.js --dir'), '合并步骤后紧跟合并目录 update-test');
  assert.ok(String(mergeStep['if'] || '').includes('ubuntu-latest'), '合并步骤限定在 ubuntu leg');
});

test('N204-A3 electron / release-verify / scale-bench 在 Linux 的 Electron GUI 冒烟与基准包装 xvfb-run', () => {
  const doc = relDoc();
  for (const jobKey of ['electron', 'release-verify']) {
    const steps = doc.jobs[jobKey].steps;
    const inst = steps.find(s => String(s['if'] || '').includes('Linux') && String(s.run || '').includes('apt-get') && String(s.run).includes('xvfb'));
    assert.ok(inst, `${jobKey} 须有 Linux 安装 xvfb 步骤`);
    const wanted = jobKey === 'electron' ? ['Smoke packaged binary', 'Smoke (workspace pure-function + CRUD)', 'Perf budget'] : ['Smoke on artifacts'];
    const smokeSteps = steps.filter(s => wanted.includes(String(s.name || '')));
    assert.equal(smokeSteps.length, wanted.length, `${jobKey} 精确找到 ${wanted.length} 个待检查步骤`);
    for (const st of smokeSteps) assert.ok(String(st.run).includes('xvfb-run -a'), `${jobKey} 步骤 ${st.name || st.run} 须在 Linux 分支包装 xvfb-run -a`);
  }
  const benchStep = doc.jobs['scale-bench'].steps.find(s => String(s.run || '').includes('--bench'));
  assert.ok(benchStep && String(benchStep.run).includes('xvfb-run -a'), 'scale-bench 在 ubuntu 须 xvfb-run -a');
});

test('N204-A4 tauri-matrix 不再上传数 GB 的 src-tauri/target/ 中间产物，打包与签名 env 契约保持原样', () => {
  const doc = relDoc();
  const steps = doc.jobs['tauri-matrix'].steps;
  const badUp = steps.find(s => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-artifact') && String((s.with || {}).path || '').includes('src-tauri/target'));
  assert.ok(!badUp, 'tauri-matrix 不得把编译中间目录整体作为 workflow artifact 上传');

  const dist = doc.jobs.electron.steps.find(s => s.run === 'npm run dist -- --publish never');
  assert.ok(dist && dist.env && dist.env.CSC_LINK && dist.env.CSC_KEY_PASSWORD && !('GH_TOKEN' in dist.env), 'dist --publish never 与签名 env 契约不变');
  const pub = doc.jobs.release.steps.find(s => typeof s.uses === 'string' && s.uses.startsWith('softprops/action-gh-release'));
  assert.ok(pub && String(pub.with.repository).includes('deck-compass'), 'release 发布目标仍指向 deck-compass');
});

test('N204-MAC-PIN release.yml 四处 macOS 矩阵统一显式钉为 macos-15（避免浮动 macos-latest 队列饥饿且 artifact 名称跨 job 对称）', () => {
  const doc = relDoc();
  const macOf = jobKey => {
    const osArr = Array.isArray(doc.jobs[jobKey].strategy.matrix.os) ? doc.jobs[jobKey].strategy.matrix.os : [doc.jobs[jobKey].strategy.matrix.os];
    return osArr.filter(x => String(x).startsWith('macos'));
  };
  const keys = ['electron', 'tauri', 'tauri-matrix', 'release-verify'];
  for (const k of keys) {
    assert.deepEqual(macOf(k), ['macos-15'], `${k} 的 macOS runner 须显式为 macos-15`);
  }
  for (const k of keys) {
    const osArr = doc.jobs[k].strategy.matrix.os;
    assert.ok(osArr.includes('ubuntu-latest') && osArr.includes('windows-latest'), `${k} 仍含 ubuntu-latest 与 windows-latest`);
  }
});
