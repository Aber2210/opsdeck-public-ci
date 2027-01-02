#!/usr/bin/env node
/** [B01] 对 electron-builder 产出的解包应用二进制（*-unpacked 或 mac/*.app）执行真实 --smoke 门禁，而不是源码工作区。 */
const fs = require('fs');
const path = require('path');
const { runElectronSmoke } = require('./verify-packed.js');

const ROOT = path.join(__dirname, '..');
const REL = path.join(ROOT, 'release');

function findBinary() {
  if (process.platform === 'win32') {
    const p = path.join(REL, 'win-unpacked', 'OpsDeck.exe');
    return fs.existsSync(p) ? p : null;
  }
  if (process.platform === 'darwin') {
    const bases = fs.readdirSync(REL).filter(d => /^mac/.test(d) && fs.existsSync(path.join(REL, d)));
    for (const b of bases) {
      const apps = fs.readdirSync(path.join(REL, b)).filter(x => x.endsWith('.app'));
      for (const a of apps) {
        const binDir = path.join(REL, b, a, 'Contents', 'MacOS');
        if (!fs.existsSync(binDir)) continue;
        const bins = fs.readdirSync(binDir);
        if (bins.length) return path.join(binDir, bins[0]);
      }
    }
    return null;
  }
  const p = path.join(REL, 'linux-unpacked');
  if (!fs.existsSync(p)) return null;
  const candidates = ['opsdeck', 'OpsDeck', 'local-service-manager'];
  for (const c of candidates) {
    const f = path.join(p, c);
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
  }
  return null;
}

async function main() {
  const bin = findBinary();
  if (!bin) { console.error('[smoke-unpacked] 未找到打包解包二进制（release/*-unpacked）'); process.exit(1); }
  console.log('[smoke-unpacked] 运行打包二进制：' + bin);
  const r = await runElectronSmoke(bin, path.dirname(bin), 120000);
  if (!r.ok) {
    console.error('[smoke-unpacked] ✗ 打包二进制冒烟失败：', JSON.stringify(r));
    process.exit(1);
  }
  console.log(`[smoke-unpacked] ✓ 打包二进制冒烟通过：${JSON.stringify(r.smokeJson)}`);
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { findBinary };
