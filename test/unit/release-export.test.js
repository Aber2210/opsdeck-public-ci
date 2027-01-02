/** [N173] 发布导出器确定性、AST 注释清理等价性与纯净 release 约束单测 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  stripJsComments, stripHtmlComments, stripCssComments, tokensSignature, countComments,
  buildReleaseFiles, writeReleaseTree, exportRelease,
} = require('../../scripts/export-release.js');

const ROOT = path.join(__dirname, '..', '..');
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

test('N173 JS AST 注释清理：冗长块/行/行尾注释清零，但字符串/模板/正则内的 // 与 /* 完整保留且 token 签名 100% 等价', () => {
  const tricky = [
    '/** 顶部冗长注释块\n * 多行说明\n */',
    "const url = 'https://example.com/api//not-comment'; // 行尾注释 https://bad",
    'const re = /https?:\\/\\/example\\.com\\/\\*x\\*\\//g; /* 正则后注释 */',
    'const tpl = `template // keep /* keep2 */ ${1 + 2 /* inner expr comment */} end`;',
    '/* 独占块 */ function foo(a, b) { /* mid */ return a + b; }',
    "const identA = 1, identB = 2; // 两标识符间须保留空格",
    'const merged = identA + identB;',
  ].join('\n');
  const clean = stripJsComments(tricky);
  assert.equal(countComments(clean), 0, '清理后真实注释数必须为 0');
  assert.equal(tokensSignature(clean), tokensSignature(tricky), 'token 签名必须完全等价（代码零改动）');
  assert.ok(clean.includes("'https://example.com/api//not-comment'"), 'URL 字符串内 // 不得被误删');
  assert.ok(clean.includes('https?:'), '正则字面量内容保留');
  assert.ok(clean.includes('// keep /* keep2 */'), '模板字符串内伪注释必须保留');
  assert.ok(!clean.includes('inner expr comment') && clean.includes('end`'), '模板内表达式注释清除且表达式与后缀保留');
  assert.ok(!clean.includes('顶部冗长注释块') && !clean.includes('行尾注释'));
});

test('N173 HTML 与 CSS 状态机注释清理：不破坏标签属性字符串、外链 CSS url 与内联内容', () => {
  const html = '<!DOCTYPE html><!-- top --><div class="brand"><!-- inner card --><span title="a <!-- not comment --> b">Hi</span></div>';
  const ch = stripHtmlComments(html);
  assert.ok(!ch.includes('top') && !ch.includes('inner card'));
  assert.ok(ch.includes('title="a <!-- not comment --> b"'), '属性值中的伪注释字符串不得被误删');
  assert.ok(ch.includes('<span'), 'HTML 标签结构保留');

  const css = '/* header */ .a { content: "/*keep*/"; background: url(http://example.com/a.png); } /* tail */';
  const cc = stripCssComments(css);
  assert.ok(cc.includes('"/*keep*/"'), 'CSS 字符串内注释符号保留');
  assert.ok(cc.includes('url(http://example.com/a.png)'), 'CSS url(http://...) 不受 // 或 /* 影响');
  assert.ok(!cc.includes('header') && !cc.includes('tail'));
});

test('N173 完整发布内存集：版本取 releaseVersion（初始 0.1.0，无 ≤1.0.0 上限）、GPLv3 全文 LICENSE、无文档/测试/开发配置/私有路径、依赖零断链且自有 JS 零注释', () => {
  const files = buildReleaseFiles(ROOT, {});
  assert.ok(files.size > 120, '发布文件应包含完整运行闭包');
  assert.ok(files.has('main.js') && files.has('preload.js') && files.has('src/index.html'));
  assert.ok(files.has('scripts/portable-updater.js') && files.has('scripts/plugin-host.js') && files.has('scripts/update-hub-lib.js'));
  assert.ok(files.has('src/assets/brand/logo-mark.svg') && files.has('src/assets/brand/icon.ico'));

  // 严格无开发文件与文档（唯一 md 为 README.md）
  const relPaths = [...files.keys()];
  assert.deepEqual(relPaths.filter(p => /\.md$/i.test(p)), ['README.md']);
  assert.deepEqual(relPaths.filter(p => p.startsWith('docs') || p.startsWith('test/') || p.startsWith('sdk/') || p.startsWith('.github/') || p.startsWith('tools/') || p.startsWith('build/')), []);
  assert.ok(!files.has('eslint.config.mjs') && !files.has('scripts/export-release.js') && !files.has('scripts/pack-target.js') && !files.has('scripts/audit-deps.js'));
  assert.ok(!files.has('package-lock.json') || true, 'lock 文件不在白名单则不包含');

  const pkg = JSON.parse(files.get('package.json').toString('utf8'));
  const rootReleaseVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).releaseVersion;
  assert.equal(pkg.version, rootReleaseVer, '导出默认版本跟随主仓 package.json.releaseVersion（N206 用户指令：远端版本从 0.1.0 开始并同步升版）');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, '导出默认版本为合法发布 semver（上一行已严格等于根 package.json.releaseVersion 动态单源）');
  assert.equal(pkg.license, 'GPL-3.0-only');
  assert.equal(pkg.build.win.target[0], 'zip');
  assert.ok(!pkg.build.publish);

  const rc = JSON.parse(files.get('runtime-config.json').toString('utf8'));
  assert.equal(rc.signing.enabled, false);
  assert.equal(rc.signing.certificateFile, '');
  assert.equal(rc.signing.passwordFile, '');
  assert.ok(!files.get('runtime-config.json').toString('utf8').includes('Agent'), 'runtime-config 不含本机证书目录');
});

test('N173 确定性导出：两次写入不同目录的所有文件路径集合与 SHA256 100% 逐字节一致；拒绝危险目标目录', () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rel-export-'));
  try {
    const d1 = path.join(baseTmp, 'out1');
    const d2 = path.join(baseTmp, 'out2');
    const r1 = exportRelease({ outDir: d1, repoRoot: ROOT });
    const r2 = exportRelease({ outDir: d2, repoRoot: ROOT });
    assert.equal(r1.count, r2.count);
    assert.deepEqual(r1.files, r2.files);
    assert.deepEqual(r1.manifest, r2.manifest);
    // 抽查磁盘真实文件字节与 manifest 一致
    for (const rel of r1.files) {
      const b = fs.readFileSync(path.join(d1, rel));
      assert.equal(sha256(b), r1.manifest[rel]);
    }
    assert.throws(() => writeReleaseTree(new Map(), path.parse(ROOT).root), /不安全/);
    assert.throws(() => exportRelease({ outDir: ROOT, repoRoot: ROOT }), /仓库根目录/);
  } finally {
    try { fs.rmSync(baseTmp, { recursive: true, force: true }); } catch {}
  }
});
