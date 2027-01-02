#!/usr/bin/env node
/** [v9] 发布前四重门禁：版本一致性 / parity / 冒烟报告 / 标签匹配 */
const fs = require('fs'), path = require('path'), cp = require('child_process');
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const fail = m => { console.error('[release-check] ✗ ' + m); process.exit(1); };
const ok = m => console.log('[release-check] ✓ ' + m);
/* 1) 版本一致 */
const mainjs = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const tauri = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
for (const [name, v] of [['package.json', pkg.version], ['main.js header', /v(\d+\.\d+\.\d+)/.exec(mainjs)?.[1]], ['tauri.conf', tauri.version]])
  if (v !== pkg.version) fail(`${name} 版本 ${v} ≠ ${pkg.version}`);
ok(`版本一致 ${pkg.version}（package/main/tauri）`);
/* [S-21] 更新通道断言：占位符 URL 发布出的产物永远无法自动更新 */
const pub = pkg.build && pkg.build.publish && [].concat(pkg.build.publish)[0];
if (pub && pub.provider === 'github') {
  if (!pub.owner || !pub.repo) fail('build.publish.github 缺 owner/repo');
  else ok(`更新通道 github://${pub.owner}/${pub.repo}（私有仓库，PAT 检查/下载）`);
} else if (pub && /example\.com/i.test(String(pub.url || ''))) fail('build.publish.url 仍是占位符——发布前必须配置真实更新服务器');
else if (pub) ok(`更新通道 ${pub.url}`);
/* 2) parity（仅运行一次：stdio inherit 展示输出并检查同一进程退出码） */
const parityRun = cp.spawnSync(process.execPath, ['scripts/parity-report.js'], { stdio: 'inherit', cwd: root });
if (parityRun.status !== 0) fail('parity 未通过');
/* 3) 冒烟报告存在且全绿（CI 先跑 npm run smoke） */
/* [v15.0.1] 与 main.js 冒烟写盘同源：LSM_REPORT_DIR 优先 */
const reportDir = process.env.LSM_REPORT_DIR || (process.env.APPDATA ? path.join(process.env.APPDATA, 'local-service-manager')
  : path.join(process.env.HOME || '', '.config', 'local-service-manager'));
const smokePath = path.join(reportDir, 'smoke-report.json');
/* [RA2] CI/tag/严格模式下 fail-closed：报告必须存在、total>0、failed=0、JSON 有效且在时效窗口内 */
const isCI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true' || process.env.LSM_REQUIRE_SMOKE === '1';
if (!fs.existsSync(smokePath)) {
  if (isCI) fail(`未找到冒烟报告 ${smokePath}（CI/严格发布模式必须存在，禁止跳过）`);
  console.warn('[release-check] ! 未找到冒烟报告（仅本地非 CI 开发允许跳过）');
} else {
  let sr;
  try { sr = JSON.parse(fs.readFileSync(smokePath, 'utf8')); } catch (e) { fail('冒烟报告 JSON 解析失败：' + (e && e.message)); }
  const s = sr && sr.summary;
  if (!s || !Number.isFinite(Number(s.total)) || Number(s.total) <= 0) fail('冒烟报告 summary.total 非正整数（禁止 0 项全绿假报告放行）');
  if (Number(s.failed) !== 0) fail(`冒烟失败 ${s.failed} 项`);
  if (isCI) {
    const ageMs = Date.now() - fs.statSync(smokePath).mtimeMs;
    const maxAgeMs = Number(process.env.LSM_SMOKE_MAX_AGE_MS) || 24 * 3600 * 1000;
    if (ageMs > maxAgeMs || ageMs < -60000) fail(`冒烟报告时间戳超出允许窗口（age=${(ageMs / 3600000).toFixed(1)}h，上限 ${(maxAgeMs / 3600000).toFixed(1)}h）`);
  }
  ok(`冒烟 ${s.total} 项全绿`);
}
/* 4) tag 匹配（仅 CI tag 构建时） */
if (process.env.GITHUB_REF && process.env.GITHUB_REF.startsWith('refs/tags/')) {
  const tag = process.env.GITHUB_REF.replace('refs/tags/', '');
  if (tag.replace(/^v/, '') !== pkg.version) fail(`tag ${tag} ≠ 版本 ${pkg.version}`);
  ok(`tag 匹配 ${tag}`);
}
console.log('[release-check] 通过');
