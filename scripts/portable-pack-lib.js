/** [B01] 便携交付清单与暂存单源（纯函数/可测）：与 package.json build.files 保持同源，防止手工清单漏运行时文件或打入内部 docs 台账。 */
const fs = require('fs');
const path = require('path');

function buildPortableEntries(pkg) {
  const p = pkg || {};
  const patterns = (p.build && Array.isArray(p.build.files)) ? p.build.files : [];
  const entries = [];
  for (const raw of patterns) {
    const s = String(raw || '').replace(/^\.\//, '').replace(/\\/g, '/');
    if (!s || s.startsWith('!')) continue;
    const top = s.split('/')[0];
    if (!top || top === 'docs' || entries.includes(top)) continue;
    entries.push(top);
  }
  /* 防御性兜底：即使未来有人从 build.files 误删，顶层清单显式提示缺项（assertPortableTreeComplete 会拒绝） */
  return entries.sort();
}

function stagePortableTree(srcRoot, destDir, opts = {}) {
  const pkg = opts.pkg || JSON.parse(fs.readFileSync(path.join(srcRoot, 'package.json'), 'utf8'));
  const entries = buildPortableEntries(pkg);
  fs.mkdirSync(destDir, { recursive: true });
  const copied = [];
  for (const entry of entries) {
    const from = path.join(srcRoot, entry);
    const to = path.join(destDir, entry);
    if (!fs.existsSync(from)) continue;
    fs.cpSync(from, to, {
      recursive: true,
      filter: s => !s.includes(`${path.sep}node_modules${path.sep}`) && !s.endsWith(`${path.sep}.git`),
    });
    copied.push(entry);
  }
  return { entries, copied, destDir };
}

function assertPortableTreeComplete(stageDir) {
  for (const rel of ['main.js', 'preload.js', 'package.json', 'lsm-schema.json', 'deprecations.json']) {
    if (!fs.existsSync(path.join(stageDir, rel))) throw new Error('便携目录缺少必需文件: ' + rel);
  }
  const schema = JSON.parse(fs.readFileSync(path.join(stageDir, 'lsm-schema.json'), 'utf8'));
  if (!Number.isInteger(Number(schema.version)) || Number(schema.version) < 1) throw new Error('lsm-schema.json 缺少合法 version');
  JSON.parse(fs.readFileSync(path.join(stageDir, 'deprecations.json'), 'utf8'));
  if (fs.existsSync(path.join(stageDir, 'docs'))) throw new Error('便携目录不应包含内部 docs 目录');
  return true;
}

module.exports = { buildPortableEntries, stagePortableTree, assertPortableTreeComplete };
