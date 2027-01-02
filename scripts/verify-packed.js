#!/usr/bin/env node
/** [B01] 打包完整性校验（CI 与本地共用）：
 *  1. 默认模式：用 electron-builder FileMatcher 验证 package.json build.files 官方过滤结果，并暂存目录实测模块加载链与真实 Electron --smoke（--electron）。
 *  2. `--unpacked` 模式：检查 release/*-unpacked 下 app.asar 内包含运行时必需文件且不含内部 docs 台账。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { stagePortableTree, assertPortableTreeComplete } = require('./portable-pack-lib.js');

const ROOT = path.join(__dirname, '..');

function filterFromBuildFiles(rootDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const { FileMatcher } = require('app-builder-lib/out/fileMatcher.js');
  const m = new FileMatcher(rootDir, path.join(os.tmpdir(), 'lsm-verify-packed-out'), s => s, pkg.build.files);
  return m.createFilter();
}

function checkAsarEntries(asarFile) {
  const asar = require('@electron/asar');
  const raw = asar.listPackage(asarFile).map(p => String(p).replace(/\\/g, '/'));
  const has = rel => raw.includes('/' + rel) || raw.includes(rel);
  const must = ['lsm-schema.json', 'deprecations.json', 'main.js', 'preload.js'];
  const missing = must.filter(r => !has(r));
  const leaked = ['docs/32-remediation-ledger.md', 'docs/03-上下文管理策略.md', 'docs/04-迭代记录.md'].filter(r => has(r));
  return { ok: missing.length === 0 && leaked.length === 0, missing, leaked, total: raw.length };
}

function findUnpackedDirs(relDir) {
  if (!fs.existsSync(relDir)) return [];
  return fs.readdirSync(relDir)
    .filter(d => /-unpacked$/.test(d) || d === 'mac' || d.startsWith('mac-'))
    .map(d => path.join(relDir, d))
    .filter(p => fs.existsSync(p) && fs.statSync(p).isDirectory());
}

function findAsarPathInDir(d) {
  for (const r of [path.join(d, 'resources'), path.join(d, 'Contents', 'Resources')]) {
    const f = path.join(r, 'app.asar');
    if (fs.existsSync(f)) return f;
  }
  /* [N202] 标准 macOS 解包布局：<dir>/<Product>.app/Contents/Resources/app.asar（原实现漏掉中间 .app 层导致 mac 返回空数组） */
  try {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.endsWith('.app')) continue;
      const f = path.join(d, ent.name, 'Contents', 'Resources', 'app.asar');
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  return null;
}

function verifyUnpackedAsars(relDir) {
  const dirs = findUnpackedDirs(relDir);
  const results = [];
  for (const d of dirs) {
    const asar = findAsarPathInDir(d);
    if (asar) results.push({ dir: d, asar, ...checkAsarEntries(asar) });
  }
  return results;
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') cp.spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch {}
}

function runElectronSmoke(electronBin, appDir, timeoutMs = 90000) {
  return new Promise((resolve, _reject) => {
    /* [N204] 所有 Electron 二进制（含打包后的非 electron 命名二进制）均显式 --no-sandbox，兼容 Linux 无 root 4755 chrome-sandbox 的 CI 环境 */
    const args = path.basename(electronBin).toLowerCase().includes('electron') && !electronBin.endsWith('OpsDeck.exe')
      ? [appDir, '--smoke', '--no-sandbox'] : ['--smoke', '--no-sandbox'];
    const child = cp.spawn(electronBin, args, { cwd: appDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    let out = '', err = '', settled = false;
    const fin = (ok, extra) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ ok, code: child.exitCode, out: out.slice(-1500), err: err.slice(-1500), ...extra }); };
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { err += d.toString('utf8'); });
    child.on('error', e => fin(false, { error: String(e.message || e) }));
    child.on('exit', code => {
      setTimeout(() => {
        const m = out.match(/\[LSM-SMOKE\] (\{[^\n]*\})/);
        let smokeJson = null;
        try { smokeJson = m ? JSON.parse(m[1]) : null; } catch {}
        fin(code === 0 && !!(smokeJson && smokeJson.failed === 0), { smokeJson });
      }, 200);
    });
    const timer = setTimeout(() => { killTree(child.pid); try { child.kill('SIGKILL'); } catch {} fin(false, { timedOut: true }); }, timeoutMs);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const relDir = path.join(ROOT, 'release');
  if (args.includes('--unpacked')) {
    const rs = verifyUnpackedAsars(relDir);
    if (!rs.length) { console.error('[verify-packed] 未找到 release 解包目录（*-unpacked）app.asar'); process.exit(1); }
    let bad = false;
    for (const r of rs) {
      if (r.ok) console.log(`[verify-packed] ✓ ${path.basename(r.dir)} app.asar 完整（文件条目 ${r.total}）`);
      else { bad = true; console.error(`[verify-packed] ✗ ${r.dir} missing=${r.missing} leaked=${r.leaked}`); }
    }
    process.exit(bad ? 1 : 0);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-verify-packed-'));
  try {
    const filter = filterFromBuildFiles(ROOT);
    const inPkg = rel => !!filter(path.join(ROOT, rel), { isDirectory: () => false });
    for (const must of ['lsm-schema.json', 'deprecations.json', 'main.js', 'preload.js', 'scripts/plugin-host.js']) {
      if (!inPkg(must)) { console.error('[verify-packed] ✗ build.files 漏入包文件: ' + must); process.exit(1); }
    }
    if (inPkg('docs/32-remediation-ledger.md') || inPkg('docs/03-上下文管理策略.md')) {
      console.error('[verify-packed] ✗ build.files 错误打入了内部台账 docs'); process.exit(1);
    }
    const stage = path.join(tmp, 'app');
    stagePortableTree(ROOT, stage);
    assertPortableTreeComplete(stage);
    const loadCode = `require(${JSON.stringify(path.join(stage, 'scripts/config-schema-lib.js'))});require(${JSON.stringify(path.join(stage, 'scripts/config-service.js'))});console.log('LOADED_OK');`;
    cp.execFileSync(process.execPath, ['-e', loadCode], { cwd: stage, stdio: 'pipe', encoding: 'utf8' });
    console.log('[verify-packed] ✓ build.files 过滤与暂存目录加载链校验通过');
    if (args.includes('--electron')) {
      const electronBin = require('electron');
      const r = await runElectronSmoke(electronBin, stage, 90000);
      if (!r.ok) {
        console.error('[verify-packed] ✗ 暂存目录真实 Electron --smoke 未通过：', JSON.stringify(r));
        process.exit(1);
      }
      console.log(`[verify-packed] ✓ 暂存目录真实 Electron --smoke 通过：${JSON.stringify(r.smokeJson)}`);
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) {
  main().catch(e => { console.error('[verify-packed] 异常：', e); process.exit(1); });
}

module.exports = { checkAsarEntries, verifyUnpackedAsars, runElectronSmoke, filterFromBuildFiles };
