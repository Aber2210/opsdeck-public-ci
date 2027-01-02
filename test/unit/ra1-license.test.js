/** RA1 回归：GPLv3 许可证落地、第三方许可声明生成器与打包包含、SECURITY.md PVR 说明准确 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('GPLv3：LICENSE 为官方 GPL-3.0 完整原文，package/Cargo/lock 与打包清单一致声明 GPL-3.0-only', () => {
  const raw = read('LICENSE');
  const lf = raw.replace(/\r\n/g, '\n');
  const sha = crypto.createHash('sha256').update(lf, 'utf8').digest('hex');
  assert.equal(Buffer.byteLength(lf, 'utf8'), 35149, 'GPL-3.0 官方原文规范化字节数应为 35149');
  assert.equal(sha, '3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986', 'LICENSE 须为官方 GPL-3.0 逐字原文');
  assert.ok(lf.includes('Version 3, 29 June 2007') && lf.includes('END OF TERMS AND CONDITIONS'));

  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.license, 'GPL-3.0-only');
  assert.ok(pkg.build.files.includes('LICENSE') && pkg.build.files.includes('THIRD_PARTY_NOTICES.md'), '打包 build.files 必须包含 LICENSE 与第三方声明');
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.packages[''].license, 'GPL-3.0-only', 'package-lock 根包 license 同步');

  const cargo = read('src-tauri/Cargo.toml');
  assert.match(cargo, /\nlicense\s*=\s*"GPL-3\.0-only"/, 'Cargo.toml [package] 声明 license = GPL-3.0-only');

  const readme = read('README.md');
  assert.ok(readme.includes('## 许可证') && readme.includes('GPL-3.0') && readme.includes('THIRD_PARTY_NOTICES.md'), 'README 许可证章节说明 GPLv3 与第三方声明');
});

test('第三方声明：生成器确定性与文件一致，含 xterm MIT、node-forge 显式选 BSD-3-Clause、sqlite-wasm Apache-2.0，vendor 附许可文件', () => {
  const notices = read('THIRD_PARTY_NOTICES.md').replace(/\r\n/g, '\n');   /* [N202 / AGENTS §3] Windows autocrlf 未命中 .gitattributes 时可能读出 CRLF，内容比对统一规范化换行；.gitattributes 已钉 eol=lf */
  const { buildNotices } = require('../../scripts/gen-third-party-notices.js');
  assert.equal(buildNotices(), notices, 'THIRD_PARTY_NOTICES.md 须与生成器输出一致（无手改漂移）');
  assert.ok(notices.includes('The xterm.js authors') && notices.includes('Permission is hereby granted'), '包含 xterm 真实 MIT 版权与许可全文');
  assert.ok(notices.includes('BSD-3-Clause') && notices.includes('Digital Bazaar, Inc.'), 'node-forge 明确选择 BSD-3-Clause 并保留版权');
  assert.ok(/BSD-3-Clause（在 BSD-3-Clause OR GPL-2\.0 双许可中显式选择）|选择 BSD-3-Clause/.test(notices), '写明为兼容 GPLv3 显式选 BSD-3-Clause 分支');
  assert.ok(notices.includes('Apache License') && notices.includes('Version 2.0, January 2004') && notices.includes('sqlite-wasm'), 'sqlite-wasm 附带 Apache-2.0 许可全文');

  for (const rel of ['src/vendor/xterm.LICENSE.txt', 'src/vendor/addon-fit.LICENSE.txt']) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)) && read(rel).includes('The xterm.js authors'), `${rel} 存在且含 xterm MIT 版权`);
  }
});

test('SECURITY.md：如实说明 PVR 启用前提与安全兜底，未开启时不引导公开泄露漏洞细节，无占位邮箱', () => {
  const sec = read('SECURITY.md');
  assert.ok(sec.includes('https://github.com/Aber2210/deck-compass/security/advisories/new') && sec.includes('https://github.com/Aber2210/deck-compass/security'));
  assert.ok(sec.includes('72') && sec.includes('90') && /PGP/.test(sec) && /未单独公布|未公布/.test(sec));
  assert.ok(!/security@[A-Za-z0-9.-]*<|security@<|security@your/i.test(sec) && !sec.includes('<your-domain>'), '无占位邮箱/域名');
  assert.ok(/公开仓库|public/i.test(sec) && /Private Vulnerability Reporting|私密漏洞/.test(sec), '说明 PVR 需公开仓库且启用开关');
  assert.ok(/不要在公开|勿在公开|不要.*公开 issue.*细节/i.test(sec) && /\[security-contact\]/.test(sec), '给出未开启 PVR 时不泄露细节的联系请求兜底');
});
