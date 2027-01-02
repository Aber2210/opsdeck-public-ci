'use strict';
/** 生成 THIRD_PARTY_NOTICES.md（确定性、无时间戳；与 test/unit/ra1-license.test.js 锁定一致） */
const fs = require('fs');
const path = require('path');
const { APACHE_2_0_TEXT } = require('./license-texts-lib.js');

const ROOT = path.join(__dirname, '..');

function loadLock() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
}

function readLicenseFile(name) {
  const dir = path.join(ROOT, 'node_modules', name);
  for (const f of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'license.txt', 'License']) {
    const p = path.join(dir, f);
    try { if (fs.statSync(p).isFile()) return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n').trim(); } catch {}
  }
  return null;
}

function declaredOf(lock, name) {
  const e = (lock.packages || {})['node_modules/' + name] || {};
  return e.license || 'unknown';
}
function versionOf(lock, name) {
  const e = (lock.packages || {})['node_modules/' + name] || {};
  return e.version || 'unknown';
}

function forgeBsdText() {
  const full = readLicenseFile('node-forge') || '';
  const s = full.indexOf('New BSD License (3-clause)');
  const e = s >= 0 ? full.indexOf('\n-------------------------------------------------------------------------------', s) : -1;
  return (s >= 0 ? full.slice(s, e > s ? e : undefined) : full).trim();
}

function buildNotices() {
  const lock = loadLock();
  const lines = [
    '# THIRD_PARTY_NOTICES.md（第三方许可与版权声明）',
    '',
    'OpsDeck 本体按 **GPL-3.0-only**（GNU General Public License v3.0，全文见 `LICENSE`）授权。其分发物中包含或链接的下列第三方组件仍按各自原有许可证授权。本文件由 `node scripts/gen-third-party-notices.js` 确定性生成，随安装包一并分发。',
    '',
    '> 双许可证选型声明：`node-forge` 声明为 `(BSD-3-Clause OR GPL-2.0)`。为满足 GPLv3 组合兼容性，本分发显式**选择 BSD-3-Clause** 分支授权（不采用 GPL-2.0 分支），并完整保留其 BSD 版权与条款。',
    '',
  ];
  const entries = [
    { name: '@xterm/xterm', role: '渲染层内嵌终端前端组件（vendor 打包；同附于 src/vendor/xterm.LICENSE.txt）' },
    { name: '@xterm/addon-fit', role: '内嵌终端自适应尺寸插件（vendor 打包；同附于 src/vendor/addon-fit.LICENSE.txt）' },
    { name: 'qrcode', role: '运行时依赖（二维码生成）' },
    { name: 'electron-updater', role: '运行时依赖（自动更新）' },
    { name: 'node-pty', role: '可选运行时依赖（交互式伪终端）' },
    { name: 'node-forge', role: '运行时依赖（密码学工具）', customText: forgeBsdText(), chosen: 'BSD-3-Clause（在 BSD-3-Clause OR GPL-2.0 双许可中显式选择）' },
    { name: '@sqlite.org/sqlite-wasm', role: '运行时依赖（SQLite WASM）', customText: APACHE_2_0_TEXT.trim(), chosen: 'Apache-2.0（该包 package.json 声明 Apache-2.0，包内未附独立 LICENSE 文件，此处附官方全文）' },
    { name: 'electron', role: '桌面运行时外壳（MIT；Electron 二进制另随附 Chromium 等 LICENSES.chromium.html）' },
  ];
  for (const e of entries) {
    lines.push(`## ${e.name}（版本 ${versionOf(lock, e.name)}）`);
    lines.push('');
    lines.push(`- 用途：${e.role}`);
    lines.push(`- package.json / lock 声明许可证：\`${declaredOf(lock, e.name)}\``);
    lines.push(`- 本分发采用许可证：${e.chosen || declaredOf(lock, e.name)}`);
    lines.push('');
    lines.push('```text');
    lines.push(e.customText || readLicenseFile(e.name) || '见对应上游仓库许可证文件');
    lines.push('```');
    lines.push('');
  }
  return lines.join('\n');
}

if (require.main === module) {
  const out = path.join(ROOT, 'THIRD_PARTY_NOTICES.md');
  const content = buildNotices();
  fs.writeFileSync(out, content, 'utf8');
  console.log('[notices] written', out, content.length, 'chars');
}
module.exports = { buildNotices };
