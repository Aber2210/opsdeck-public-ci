/** [N208-B8] 全量门禁修复回归：导出 README 安全报告链接严格取自 runtime-config 的 webBaseUrl，不在产品代码硬编码兜底外部 URL 字面量 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..', '..');

test('N208-B8-G1 buildOpenSourceReadme 未传 webBaseUrl 时不硬编码 https://github.com 字面量，传配置 webBaseUrl 时输出完整链接', () => {
  const { buildOpenSourceReadme, buildReleaseFiles } = require('../../scripts/export-release.js');
  const noUrl = buildOpenSourceReadme('0.1.0', {});
  assert.ok(!noUrl.includes('https://github.com'), '缺省 opts 下不得输出硬编码 https://github.com 兜底 URL');
  assert.ok(!noUrl.includes('/undefined/') && !noUrl.includes('//deck-compass/security'), '缺省 webBaseUrl 回退不得拼出 //deck-compass 坏链接');
  assert.ok(noUrl.includes('deck-compass') && noUrl.includes('Reporting Security Vulnerabilities'), '安全报告章节与仓库名仍保留');

  const rc = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime-config.json'), 'utf8'));
  const webBase = rc.endpoints.githubWebBaseUrl;
  assert.ok(webBase && /^https:\/\//.test(webBase), 'runtime-config endpoints.githubWebBaseUrl 提供外部域名');
  const withUrl = buildOpenSourceReadme('0.1.0', { webBaseUrl: webBase });
  assert.ok(withUrl.includes(`${webBase}/Aber2210/deck-compass/security`), '有配置 webBaseUrl 时输出完整 Security 链接');
  assert.ok(withUrl.includes(`${webBase}/Aber2210/deck-compass/security/advisories/new`), '有配置 webBaseUrl 时输出完整 PVR advisories/new 链接');

  // 内存完整导出集也必须与配置域名一致且通过 AST 闭包与唯一 README 约束
  const files = buildReleaseFiles(ROOT, {});
  const relReadme = files.get('README.md').toString('utf8');
  assert.ok(relReadme.includes(`${webBase}/Aber2210/deck-compass/security/advisories/new`), '导出集英文 README 的 PVR 链接来自 runtime-config');
  assert.deepEqual([...files.keys()].filter(k => k.endsWith('.md')), ['README.md']);
});
