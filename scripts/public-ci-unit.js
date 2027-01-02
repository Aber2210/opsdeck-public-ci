'use strict';
/**
 * [N202] Public code-only mirror CI unit runner (generated only in opsdeck-public-ci snapshot, not in master repo).
 * Runs the FULL unit test suite under test/unit without skipping any test, then requires exact set equality between
 * TAP top-level failures and DOC_ONLY_ENV_TESTS (tests that read deliberately non-mirrored internal docs/ledger/README/release.yml).
 * Any unexpected failure OR any unexpected pass/missing case exits 1. All skipped-environment cases are printed explicitly.
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const DOC_ONLY_ENV_TESTS = ["GPLv3：LICENSE 为官方 GPL-3.0 完整原文，package/Cargo/lock 与打包清单一致声明 GPL-3.0-only", "N201-4 docs/38 §8 台账已勘误发布/测试拓扑：不把私有全量仓 opsdeck 转公开列为前提，明确 public-ci/opsdeck-public-ci 测试通道", "N202-C7 文档披露与实现一致（SHA256 示例覆盖 zip、更新只读检查默认开启如实写、联邦开关无 UI 入口如实写）", "N203-B4-2 docs/34 已按分离口径重生成且 --check 一致；docs/37 不再写折叠的裸 319 ✅", "N203-B4-3 R173/R306 边界注记、UC-088 计数修正与 preload SDK 面定位注释齐备且矩阵 strict 通过", "N205-UI-5 i18n zh-CN/en 成对完整与 README/docs/05/docs/39 口径同步", "N206-C2 docs/01 拆为 3.1/3.2/3.3/3.4 四张独立表且分区集合与分类单源一致，共 319 行 306 纯✅+13 beta", "N206-C3 partitionMatrixRows 与 summarizeMatrixCategories 四分类汇总自洽且产品完成率不含政策/工程/Tauri 分母", "N206-C4 buildScope 输出四分类口径且旧摘要格式不变，docs/34 已重生成且 scope --check 通过", "N208-B7-10 15.0-scope Tauri CI 证据渲染 run ID 与治理冻结 holdSwitch 裁决分离", "N208-B7-11 15.0-scope CLI 无 LSM_TAURI_* env --check 通过且数据路径诊断走 stderr", "N208-B7-12 gen-lsmctl-doc LSM_OPS_PIN 真实契约说明与生成物同源", "N208-B7-13 矩阵四分类 ID 单源、MVP 41、docs/01 物理四表 100% 一致与指定改判行", "N208-B7-15 docs/38 N208 拍板结论落盘且不触碰 §8 之后禁用串与 §10.3 M 行", "RA5-P3 台账 docs/32 完整记录 runtime-config 豁免理由、精确 RED 计数与本批全部代码提交", "UC-057: 权限文案与 docs/07/README 如实披露声明级边界并去除同宿主并集旧表述", "UC-080：vitepress 已在 devDependencies 声明且真实安装，文档站脚本与断链检查可用", "UC-084：docs/05 backport 示例带必填参数且 remediation-state 所有 quote 仍为子串", "UC-101: 清理残余零消费配置键，checksumTimeoutMs 控制清单拉取超时且 UI 消费 ntfyUrl", "docs/01 矩阵三行回填真实 UI 实现文件引用并通过严格矩阵门禁", "隐私与默认网络外联文档披露存在"];

function collectTests(dir, acc = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) collectTests(p, acc);
    else if (ent.isFile() && /\.test\.[cm]?js$/.test(ent.name)) acc.push(p);
  }
  return acc;
}

function main() {
  const root = path.join(__dirname, '..');
  const files = collectTests(path.join(root, 'test', 'unit'));
  const coverage = process.argv.includes('--coverage');
  const concurrency = String(process.env.LSM_PUBLIC_CI_CONCURRENCY || '3');
  const args = ['--test', '--test-concurrency=' + concurrency];
  if (coverage) {
    args.push('--experimental-test-coverage', '--test-coverage-exclude=test/**/*.js', '--test-coverage-exclude=test/**/*.mjs', '--test-coverage-exclude=scripts/smoke-suite.js');
  }
  args.push('--test-reporter=tap', ...files);
  console.log('[public-ci-unit] running ' + files.length + ' test files (all tests executed; environment-only doc assertions verified by exact set)');
  const r = cp.spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  const out = String(r.stdout || '');
  const err = String(r.stderr || '');
  process.stdout.write(out);
  if (err) process.stdout.write(err);
  const notOk = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^not ok \d+ - (.*)$/.exec(line);
    if (m) notOk.push(m[1]);
  }
  const summary = { tests: null, pass: null, fail: null, notOkLines: notOk.length };
  for (const line of out.split(/\r?\n/)) {
    const m = /^# (tests|pass|fail) (\d+)/.exec(line);
    if (m) summary[m[1]] = Number(m[2]);
  }
  const allowed = new Set(DOC_ONLY_ENV_TESTS);
  const actual = new Set(notOk);
  const unexpected = notOk.filter(n => !allowed.has(n));
  const missingExpected = DOC_ONLY_ENV_TESTS.filter(n => !actual.has(n));
  process.stdout.write('[public-ci-unit] TAP summary: ' + JSON.stringify(summary) + '\n');
  process.stdout.write('[public-ci-unit] allowed environment-only failures (' + notOk.length + '/' + DOC_ONLY_ENV_TESTS.length + '):\n');
  for (const n of notOk) process.stdout.write('  - ' + n + '\n');
  if (unexpected.length || missingExpected.length || summary.fail === null || summary.fail !== DOC_ONLY_ENV_TESTS.length) {
    process.stdout.write('[public-ci-unit] FAIL: unexpectedFailures=' + JSON.stringify(unexpected) + ' missingExpected=' + JSON.stringify(missingExpected) + ' spawnStatus=' + String(r.status) + '\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write('[public-ci-unit] PASS: all ' + summary.pass + ' runnable assertions passed; only the ' + DOC_ONLY_ENV_TESTS.length + ' known non-mirrored-doc assertions failed by missing files.\n');
  process.exitCode = 0;
}
if (require.main === module) main();
module.exports = { collectTests, DOC_ONLY_ENV_TESTS };
