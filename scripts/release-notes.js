#!/usr/bin/env node
/** [v9/N202] 生成面向用户 CHANGELOG.md：如实给出矩阵状态分布与近期迭代主题（不把固定末 20 行冒充本版新增，如实说明开发文档不包含在安装包内） */
const fs = require('fs'), path = require('path');
const { parseMatrix } = require('./check-capability-matrix.js');
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const ver = 'v' + pkg.version;
const req = fs.readFileSync(path.join(root, 'docs/01-需求文档.md'), 'utf8');
const iter = fs.readFileSync(path.join(root, 'docs/04-迭代记录.md'), 'utf8');
const rows = parseMatrix(req);
const betaCount = rows.filter(r => String(r.status).includes('beta')).length;
const pureDone = rows.filter(r => String(r.status).startsWith('✅') && !String(r.status).includes('beta')).length;
const heads = [...iter.matchAll(/^## (?:迭代 \d+|N\d+)[^\n]*/gm)].map(m => m[0].replace(/^## /, ''))
  .filter(h => !/台账|双检|盲席|TPIR|审查报告|代码审查/.test(h));
const recentThemes = [...new Set(heads)].slice(-8);
const out = [
  '# Changelog', '',
  `## ${ver} · ${new Date().toISOString().slice(0, 10)}`, '',
  `功能矩阵概览：共 ${rows.length} 项记录（纯 ✅ ${pureDone} 项、✅(beta) ${betaCount} 项；beta 项属于 Tauri 双轨实验边界，不属于本版新增清单）。`, '',
  '近期迭代主题：', '',
  (recentThemes.map(h => `- ${h}`).join('\n') || '- 详见本次 Release 说明'), '',
  '> 安装包内含 `LICENSE`（GPLv3 全文）与第三方许可声明；对应源码以本 Release 所在仓库的对应源码 tag 为准。', '',
].join('\n');
fs.writeFileSync(path.join(root, 'CHANGELOG.md'), out, 'utf8');
console.log(`[release-notes] CHANGELOG.md 生成（${ver}，矩阵 ${rows.length} 行，beta ${betaCount}）`);
