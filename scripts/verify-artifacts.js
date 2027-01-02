/** 产物验证：签名状态 / dmg 完整性 / SHA256SUMS；CI 在 dist 后执行，失败退出码 1 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const dirIdx = process.argv.indexOf('--dir');
const REL = dirIdx >= 0 && process.argv[dirIdx + 1]
  ? path.resolve(process.argv[dirIdx + 1])
  : (process.env.LSM_RELEASE_DIR ? path.resolve(process.env.LSM_RELEASE_DIR) : path.join(__dirname, '..', 'release'));   /* [N206] 支持 --dir 指定自定义产物目录 */
const run = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8' }); return { code: r.status, out: String(r.stdout || '') + String(r.stderr || '') }; };
const ok = m => console.log('\x1b[32m[✓]\x1b[0m ' + m);
const warn = m => console.log('\x1b[33m[!]\x1b[0m ' + m);
const fail = m => { console.error('\x1b[31m[✗]\x1b[0m ' + m); process.exitCode = 1; };
if (!fs.existsSync(REL)) { fail('release/ 不存在'); process.exit(1); }
const sums = [];
for (const f of fs.readdirSync(REL)) {
  const p = path.join(REL, f);
  if (!fs.statSync(p).isFile()) continue;
  if (/\.(exe|dmg|AppImage|zip|blockmap)$/.test(f)) {
    const h = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    sums.push(`${h}  ${f}`);
    ok(`${f}  sha256=${h.slice(0, 16)}…`);
  }
}
if (sums.length) { fs.writeFileSync(path.join(REL, 'SHA256SUMS'), sums.join('\n') + '\n'); ok(`SHA256SUMS 已写入（${sums.length} 个文件）`); }
else warn('没有发现可校验的安装包');
/* [N206/S1] Windows 顶层安装器 + 解包内嵌主 exe + zip 内嵌主 exe 全部实检；zip-only 不再 warn 跳过 */
try {
  const { verifyWindowsExeSignatures } = require('./verify-signature-lib.js');
  const pkgMeta = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const exeName = String(pkgMeta.productName || (pkgMeta.build && pkgMeta.build.productName) || 'OpsDeck') + '.exe';
  const sr = verifyWindowsExeSignatures({
    relDir: REL, exeName, platform: process.platform,
    requireSigned: process.platform === 'win32' && (!!process.env.CSC_LINK || process.env.LSM_REQUIRE_SIGNED === '1'),
  });
  for (const m of sr.infos) ok(m);
  for (const w of sr.warnings) warn(w);
  for (const e of sr.errors) fail(e);
  if (process.platform === 'win32' && sr.unsignedMode) warn('未设置签名证书（CSC_LINK）或 LSM_REQUIRE_SIGNED=1：按未签名模式记录签名状态，并已强制校验 zip 内嵌主程序可提取');
} catch (e) { fail('Authenticode 校验执行异常：' + String(e && e.message || e)); }
/* [B01/T2-ARCH-04] zip 便携交付：显式校验解包目录 app.asar 内包含运行时必需文件且不含内部 docs 台账，杜绝签名循环空转无感 */
try {
  const { verifyUnpackedAsars } = require('./verify-packed.js');
  const ar = verifyUnpackedAsars(REL);
  if (!ar.length) warn('未发现解包目录（*-unpacked）app.asar，跳过 asar 完整性核对');
  for (const r of ar) {
    if (r.ok) ok(`${path.basename(r.dir)} app.asar 运行时文件完整且无内部 docs 泄漏（${r.total} 项）`);
    else fail(`${path.basename(r.dir)} app.asar 缺文件=${JSON.stringify(r.missing)} 混入内部文档=${JSON.stringify(r.leaked)}`);
  }

} catch (e) { fail('asar 完整性检查异常：' + String(e && e.message || e)); }
if (process.platform === 'darwin') {
  for (const f of fs.readdirSync(REL).filter(x => x.endsWith('.dmg'))) {
    const r = run('hdiutil', ['verify', path.join(REL, f)]);
    if (r.code === 0) ok(`${f} dmg 校验通过`); else fail(`${f} dmg 校验失败`);
  }
  for (const dir of ['mac', 'mac-arm64', 'mac-universal']) {
    const d = path.join(REL, dir);
    if (!fs.existsSync(d)) continue;
    for (const sub of fs.readdirSync(d)) {
      const app = path.join(d, sub);
      if (sub.endsWith('.app')) {
        const r = run('codesign', ['--verify', '--deep', '--strict', app]);
        if (r.code === 0) ok(`${sub} codesign 通过`); else fail(`${sub} codesign 失败：${r.out.slice(0, 120)}`);
      }
    }
  }
}
console.log(process.exitCode ? '\n验证未全部通过' : '\n验证完成');
