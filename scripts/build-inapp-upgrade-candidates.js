#!/usr/bin/env node
'use strict';
/** [N209-B] 应用内一键升级候选包构建器（在 GitHub Actions windows-latest 上执行；本机绝不执行 main 真实打包）：
 *  单次导出 release 源码、单次 npm install，循环 4 个候选（base zip / base nsis / target zip / target nsis）分别编译，
 *  逐包硬断言 app.asar 内 version 与 lsmBuildTarget、verifyUnpackedAsars、verify-artifacts（NSIS 另跑 update-test），
 *  writeStageDir 生成无自引用 SHA256SUMS 与 latest*.yml，写 inapp-build-manifest.json。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { isValidReleaseVersion } = require('./version-sync-lib.js');
const {
  ensureElectronBinary, writeStageDir, buildCandidateElectronBuilderConfig,
  ensureLatestYml, hasWindowsSigningCert,
} = require('./build-e2-release-candidates.js');

function computeInappCandidatePlan({ releaseVersion, baseVersion = '0.1.0' } = {}, outRoot) {
  const rv = typeof releaseVersion === 'string' ? releaseVersion.trim() : '';
  const bv = typeof baseVersion === 'string' ? baseVersion.trim() : '';
  if (!isValidReleaseVersion(rv)) throw new Error('非法 releaseVersion version（须为 x.y.z）：' + releaseVersion);
  if (!isValidReleaseVersion(bv)) throw new Error('非法 baseVersion version（须为 x.y.z）：' + baseVersion);
  if (rv === bv) throw new Error('baseVersion 与 releaseVersion version 必须不同，否则 hub 判 up-to-date 无法测应用内升级：' + rv);
  const packages = [
    { key: 'base-zip', version: bv, target: 'zip', lsmBuildTarget: 'zip', dirName: 'base-zip', stageDir: 'base-zip' },
    { key: 'base-nsis', version: bv, target: 'nsis', lsmBuildTarget: 'nsis', dirName: 'base-nsis', stageDir: 'base-nsis' },
    { key: 'target-zip', version: rv, target: 'zip', lsmBuildTarget: 'zip', dirName: 'target-zip', stageDir: 'target-zip' },
    { key: 'target-nsis', version: rv, target: 'nsis', lsmBuildTarget: 'nsis', dirName: 'target-nsis', stageDir: 'target-nsis' },
  ];
  return { baseVersion: bv, targetVersion: rv, outRoot: path.resolve(outRoot || 'inapp-out'), packages };
}

function runNodeScript(rootDir, scriptRel, args = []) {
  const r = cp.spawnSync(process.execPath, [path.join(rootDir, scriptRel), ...args], { cwd: rootDir, stdio: 'inherit', timeout: 300000 });
  if (r.status !== 0) throw new Error(`子脚本失败 ${scriptRel} ${args.join(' ')} (exit=${r.status})`);
}

function runNpm(cwd, args) {
  console.log(`[inapp-build] npm ${args.join(' ')} (cwd=${cwd})`);
  const r = cp.spawnSync('npm', args, { cwd, shell: true, stdio: 'inherit', timeout: 900000 });
  if (r.status !== 0) throw new Error(`npm ${args.join(' ')} 失败 exit=${r.status}`);
}

async function main() {
  const rootDir = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const baseVersion = process.env.INAPP_BASE_VERSION || '0.1.0';
  const outRoot = path.resolve(process.argv[2] || 'inapp-out');
  const stageRoot = path.resolve(process.argv[3] || 'inapp-stage');
  const plan = computeInappCandidatePlan({ releaseVersion: pkg.releaseVersion, baseVersion }, outRoot);
  fs.mkdirSync(outRoot, { recursive: true });
  fs.mkdirSync(stageRoot, { recursive: true });

  const exportSrcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inapp-rel-src-'));
  const manifest = { ok: false, baseVersion: plan.baseVersion, targetVersion: plan.targetVersion, packages: [], stages: [] };
  try {
    const { exportRelease } = require('./export-release.js');
    const ex = exportRelease({ outDir: exportSrcDir, version: plan.targetVersion });
    const exportedPkg = JSON.parse(fs.readFileSync(path.join(exportSrcDir, 'package.json'), 'utf8'));
    if (exportedPkg.version !== plan.targetVersion) throw new Error('导出 package.json.version 与 targetVersion 不一致：' + exportedPkg.version);
    if (exportedPkg.productName !== 'OpsDeck') throw new Error('导出 productName 应为 OpsDeck，实测 ' + exportedPkg.productName);
    manifest.exportedFileCount = ex.count;
    console.log(`[inapp-build] 已单次导出 ${ex.count} 文件到临时源目录（targetVersion=${plan.targetVersion}）`);

    runNpm(exportSrcDir, ['install', '--include=dev', '--no-audit', '--no-fund']);
    const ebBin = ensureElectronBinary({ exportSrcDir });

    const { verifyUnpackedAsars } = require('./verify-packed.js');
    const asar = require('@electron/asar');
    const eb = require('electron-builder');   /* 复用主仓 npm ci 已验证的 electron-builder 引擎打包导出 projectDir */

    /* [N208-B7] 仅无证书时关闭签名与证书发现；有证书时映射 WIN_CSC_* 到 CSC_*（与 E2 main 完全一致） */
    if (hasWindowsSigningCert(process.env)) {
      if (!process.env.CSC_LINK && process.env.WIN_CSC_LINK) process.env.CSC_LINK = process.env.WIN_CSC_LINK;
      if (!process.env.CSC_KEY_PASSWORD && process.env.WIN_CSC_KEY_PASSWORD) process.env.CSC_KEY_PASSWORD = process.env.WIN_CSC_KEY_PASSWORD;
    } else {
      process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    }

    for (const item of plan.packages) {
      const outDir = path.join(outRoot, item.dirName);
      fs.rmSync(outDir, { recursive: true, force: true });
      const itemPkg = Object.assign({}, exportedPkg, { version: item.version });
      const { cfg, targetList } = buildCandidateElectronBuilderConfig({
        exportedPkg: itemPkg, item, exportSrcDir, outDir, electronDist: ebBin.dist, env: process.env,
      });
      console.log(`[inapp-build] electron-builder 编译 ${item.key} target=${targetList.join(',')} version=${item.version} -> ${outDir}`);
      await eb.build({
        targets: eb.Platform.WINDOWS.createTarget(targetList, eb.Arch.x64),
        projectDir: exportSrcDir,
        config: cfg,
        publish: 'never',
      });
      if (item.target === 'nsis') ensureLatestYml({ outDir, version: item.version });

      const unpackedDir = path.join(outDir, 'win-unpacked');
      const asarPkg = JSON.parse(asar.extractFile(path.join(unpackedDir, 'resources', 'app.asar'), 'package.json').toString('utf8'));
      if (asarPkg.version !== item.version) throw new Error(`${item.dirName} app.asar package.json.version=${asarPkg.version} ≠ ${item.version}`);
      if (asarPkg.lsmBuildTarget !== item.lsmBuildTarget) throw new Error(`${item.dirName} lsmBuildTarget=${asarPkg.lsmBuildTarget} ≠ ${item.lsmBuildTarget}`);
      if (!fs.existsSync(path.join(unpackedDir, 'OpsDeck.exe'))) throw new Error(`${item.dirName} win-unpacked 缺少 OpsDeck.exe`);
      const vr = verifyUnpackedAsars(outDir);
      for (const r of vr) if (!r.ok) throw new Error(`asar 完整性门禁失败：${JSON.stringify(r)}`);

      runNodeScript(rootDir, 'scripts/verify-artifacts.js', ['--dir', outDir]);
      if (item.target === 'nsis') runNodeScript(rootDir, 'scripts/update-test.js', ['--dir', outDir, '--version', item.version]);

      const exts = item.target === 'zip' ? ['.zip'] : ['.exe', '.blockmap'];
      const st = writeStageDir(outDir, path.join(stageRoot, item.stageDir), exts, item.version);
      manifest.packages.push({
        key: item.key, dirName: item.dirName, stageDir: item.stageDir, version: item.version, target: item.target,
        lsmBuildTarget: asarPkg.lsmBuildTarget, asarVersion: asarPkg.version,
        stagedFiles: st.files,
      });
      manifest.stages.push({ name: item.stageDir, version: item.version });
    }
    manifest.ok = true;
    console.log('[inapp-build] 4 个应用内升级候选包构建与门禁全部通过');
  } catch (e) {
    manifest.error = String(e && e.stack || e);
    throw e;
  } finally {
    try {
      const mJson = JSON.stringify(manifest, null, 2) + '\n';
      fs.writeFileSync(path.join(stageRoot, 'inapp-build-manifest.json'), mJson, 'utf8');
      fs.writeFileSync(path.join(outRoot, 'inapp-build-manifest.json'), mJson, 'utf8');
    } catch (me) { console.error('[inapp-build] 写 manifest 异常：' + (me && me.message || me)); }
    try { fs.rmSync(exportSrcDir, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) {
  main().then(() => { process.exitCode = 0; }, e => { console.error('[inapp-build] 失败：' + (e && e.stack || e)); process.exitCode = 1; });
}

module.exports = { computeInappCandidatePlan, main };
