#!/usr/bin/env node
'use strict';
/** [N206] E2 候选发布包构建器（在 GitHub Actions 上执行）：
 *  - 从主仓 export-release.js 导出干净 release 源码（version = package.json.releaseVersion，如 0.1.0）；
 *  - 在导出源码目录内真实执行 npm install（验证导出源码自身可安装依赖）；
 *  - 用 electron-builder 从该导出源码编译便携 zip、NSIS 安装包以及下一补丁版 NSIS 升级验证包（extraMetadata.version，不改仓库文件）；
 *  - 逐包核对 app.asar 内 package.json 的 version/lsmBuildTarget、verify-packed asar 门禁、verify-artifacts --dir、update-test；
 *  - 整理到 e2-stage/{zip,nsis,upgrade} 并生成 manifest（含逐文件 sha256）供 E4 独立 job 实测与后续发布核对。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const { isValidReleaseVersion, bumpVersion } = require('./version-sync-lib.js');

function computeCandidatePlan(pkg, outRoot) {
  const rv = pkg && pkg.releaseVersion;
  if (!isValidReleaseVersion(String(rv || ''))) throw new Error('package.json.releaseVersion 缺失或非法（须为 x.y.z）：' + rv);
  const uv = bumpVersion(rv, 'patch');
  return {
    releaseVersion: rv,
    upgradeVersion: uv,
    outRoot: path.resolve(outRoot),
    packages: [
      { key: 'zip', dirName: `v${rv}-zip`, version: rv, target: 'zip', lsmBuildTarget: 'zip', stageDir: 'zip' },
      { key: 'nsis', dirName: `v${rv}-nsis`, version: rv, target: 'nsis', lsmBuildTarget: 'nsis', stageDir: 'nsis' },
      { key: 'upgrade', dirName: `v${uv}-nsis-upgrade`, version: uv, target: 'nsis', lsmBuildTarget: 'nsis', stageDir: 'upgrade' },
    ],
  };
}

const sha256File = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/* [N206] Electron 45 已移除 postinstall：npm install 后显式执行 node install.js 获取二进制；仍失败则不设 config.electronDist，交 electron-builder 标准下载器兜底 */
function ensureElectronBinary({ exportSrcDir, spawnImpl = cp.spawnSync, fsImpl = fs } = {}) {
  const pkgDir = path.join(exportSrcDir, 'node_modules', 'electron');
  const installJs = path.join(pkgDir, 'install.js');
  const distDir = path.join(pkgDir, 'dist');
  if (fsImpl.existsSync(distDir)) return { dist: distDir, downloadedViaInstallScript: false };
  if (!fsImpl.existsSync(installJs)) {
    console.warn('[e2-build] 未找到 electron/install.js，交由 electron-builder 内置下载器获取 Electron');
    return { dist: null, downloadedViaInstallScript: false };
  }
  console.log('[e2-build] 显式执行 electron/install.js 下载 Electron 二进制（Electron 45 无 postinstall）');
  const r = spawnImpl(process.execPath, [installJs], { cwd: pkgDir, encoding: 'utf8', timeout: 300000 });
  if (!r || r.status !== 0) {
    console.warn('[e2-build] electron/install.js 未成功退出（交 electron-builder 下载兜底）：' + String((r && (r.stderr || r.stdout)) || '').slice(-300));
  }
  return { dist: fsImpl.existsSync(distDir) ? distDir : null, downloadedViaInstallScript: true };
}

function runNodeScript(rootDir, scriptRel, args = []) {
  const r = cp.spawnSync(process.execPath, [path.join(rootDir, scriptRel), ...args], { cwd: rootDir, encoding: 'utf8', timeout: 300000 });
  if (r.stdout && r.stdout.trim()) console.log(r.stdout.slice(-6000));
  if (r.stderr && r.stderr.trim()) console.error(r.stderr.slice(-4000));
  if (r.status !== 0) throw new Error(`子脚本失败 ${scriptRel} ${args.join(' ')} (exit=${r.status})`);
}

function runNpm(cwd, args) {
  console.log(`[e2-build] npm ${args.join(' ')} (cwd=${cwd})`);
  const r = cp.spawnSync('npm', args, { cwd, shell: true, encoding: 'utf8', timeout: 900000 });
  if (r.stdout) console.log(r.stdout.slice(-6000));
  if (r.stderr) console.error(r.stderr.slice(-4000));
  if (r.status !== 0) throw new Error(`npm ${args.join(' ')} 失败 exit=${r.status}`);
}

function writeStageDir(srcOutDir, stageDir, allowedExts, version) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  const copied = [];
  for (const f of fs.readdirSync(srcOutDir).sort()) {
    const full = path.join(srcOutDir, f);
    if (!fs.statSync(full).isFile()) continue;
    if (/^SHA256SUMS$/i.test(f)) continue;   /* [N206] 绝不复制旧 SHA256SUMS 再对其自求哈希（自引用必错） */
    if (allowedExts.includes(path.extname(f).toLowerCase()) || /^latest.*\.yml$/i.test(f)) {
      fs.copyFileSync(full, path.join(stageDir, f));
      copied.push(f);
    }
  }
  const sums = copied.filter(f => !/^latest.*\.yml$/i.test(f)).map(f => `${sha256File(path.join(stageDir, f))}  ${f}`);
  fs.writeFileSync(path.join(stageDir, 'SHA256SUMS'), sums.join('\n') + '\n');
  return { stageDir, version, files: fs.readdirSync(stageDir).sort().map(f => ({ file: f, sha256: sha256File(path.join(stageDir, f)) })) };
}

/* [N206] 生成单个候选包的 electron-builder 纯配置：严格单 target 防数组 deepMerge 混打；内存 publish 元数据供 builder 生成 updateInfo（publish:'never' 不上传且不写磁盘 package.json） */
function hasWindowsSigningCert(env = {}) {
  return !!(env && (env.CSC_LINK || env.WIN_CSC_LINK));
}

function buildCandidateElectronBuilderConfig({ exportedPkg, item, exportSrcDir, outDir, electronDist = null, env = {} } = {}) {
  const { buildElectronBuilderConfig } = require('./pack-config-lib.js');
  const cfg = buildElectronBuilderConfig({ pkg: exportedPkg, target: item.target, appDir: exportSrcDir });
  cfg.directories = Object.assign({}, cfg.directories || {}, { app: exportSrcDir, output: outDir });
  cfg.npmRebuild = false;
  if (electronDist) cfg.electronDist = electronDist;
  cfg.win = Object.assign({}, cfg.win || {}, { target: [item.target] });
  if (hasWindowsSigningCert(env || {})) {
    if ('signAndEditExecutable' in cfg.win) delete cfg.win.signAndEditExecutable;
  } else {
    cfg.win.signAndEditExecutable = false;
  }
  cfg.extraMetadata = Object.assign({}, cfg.extraMetadata || {}, { version: item.version, lsmBuildTarget: item.lsmBuildTarget });
  cfg.publish = [{ provider: 'github', owner: 'Aber2210', repo: 'deck-compass' }];
  return { cfg, targetList: [item.target] };
}

/* [N206] 用仓库单源 update-yml-lib 为 NSIS 目录确定性生成 latest.yml（保证 electron-builder 26 未产出时仍有严格 sha512 匹配的更新源文件） */
function ensureLatestYml({ outDir, version }) {
  const { sha512Base64, renderLatestYml } = require('./update-yml-lib.js');
  const exes = fs.readdirSync(outDir)
    .filter(f => f.toLowerCase().endsWith('.exe') && !/^uninstall/i.test(f))
    .sort();
  if (!exes.length) throw new Error('ensureLatestYml 未在输出目录找到 NSIS .exe 产物：' + outDir);
  const files = exes.map(f => {
    const buf = fs.readFileSync(path.join(outDir, f));
    return { url: f, sha512: sha512Base64(buf), size: buf.length };
  });
  const outFile = path.join(outDir, 'latest.yml');
  fs.writeFileSync(outFile, renderLatestYml({ version, files, releaseDate: new Date().toISOString() }), 'utf8');
  return outFile;
}

async function main() {
  const rootDir = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const outRoot = path.resolve(process.argv[2] || 'e2-out');
  const stageRoot = path.resolve(process.argv[3] || 'e2-stage');
  const plan = computeCandidatePlan(pkg, outRoot);
  fs.mkdirSync(outRoot, { recursive: true });
  fs.mkdirSync(stageRoot, { recursive: true });

  const exportSrcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2-rel-src-'));
  const manifest = { ok: false, releaseVersion: plan.releaseVersion, upgradeVersion: plan.upgradeVersion, packages: [], stages: [] };
  try {
    const { exportRelease } = require('./export-release.js');
    const ex = exportRelease({ outDir: exportSrcDir, version: plan.releaseVersion });
    const exportedPkg = JSON.parse(fs.readFileSync(path.join(exportSrcDir, 'package.json'), 'utf8'));
    if (exportedPkg.version !== plan.releaseVersion) throw new Error('导出 package.json.version 与 releaseVersion 不一致：' + exportedPkg.version);
    if (exportedPkg.productName !== 'OpsDeck') throw new Error('导出 productName 应为 OpsDeck，实测 ' + exportedPkg.productName);
    manifest.exportedFileCount = ex.count;
    console.log(`[e2-build] 已导出 ${ex.count} 文件到临时源目录（version=${exportedPkg.version}）`);

    // 验证导出源码自身可安装依赖（不依赖主仓 node_modules）
    runNpm(exportSrcDir, ['install', '--include=dev', '--no-audit', '--no-fund']);   /* 显式安装 devDependencies 验证导出源码依赖可安装 */
    const ebBin = ensureElectronBinary({ exportSrcDir });

    const { verifyUnpackedAsars } = require('./verify-packed.js');
    const asar = require('@electron/asar');
    const eb = require('electron-builder');   /* [N206] 用主仓 npm ci 已验证的 electron-builder 引擎打包导出 projectDir */
    /* [N208-B7] 仅无证书时关闭签名与证书发现；有证书时映射 WIN_CSC_* 到 electron-builder 默认读取的 CSC_* */
    if (hasWindowsSigningCert(process.env)) {
      if (!process.env.CSC_LINK && process.env.WIN_CSC_LINK) process.env.CSC_LINK = process.env.WIN_CSC_LINK;
      if (!process.env.CSC_KEY_PASSWORD && process.env.WIN_CSC_KEY_PASSWORD) process.env.CSC_KEY_PASSWORD = process.env.WIN_CSC_KEY_PASSWORD;
    } else {
      process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    }

    for (const item of plan.packages) {
      const outDir = path.join(outRoot, item.dirName);
      fs.rmSync(outDir, { recursive: true, force: true });
      const { cfg, targetList } = buildCandidateElectronBuilderConfig({ exportedPkg, item, exportSrcDir, outDir, electronDist: ebBin.dist, env: process.env });
      console.log(`[e2-build] electron-builder 编译 target=${targetList.join(',')} version=${item.version} -> ${outDir}`);
      await eb.build({
        targets: eb.Platform.WINDOWS.createTarget(targetList, eb.Arch.x64),
        projectDir: exportSrcDir,
        config: cfg,
        publish: 'never',
      });
      if (item.target === 'nsis') ensureLatestYml({ outDir, version: item.version });

      // 实测 app.asar 内打包版本与包格式标记
      const unpackedDir = path.join(outDir, 'win-unpacked');
      const asarPkg = JSON.parse(asar.extractFile(path.join(unpackedDir, 'resources', 'app.asar'), 'package.json').toString('utf8'));
      if (asarPkg.version !== item.version) throw new Error(`${item.dirName} app.asar package.json.version=${asarPkg.version} ≠ ${item.version}`);
      if (asarPkg.lsmBuildTarget !== item.lsmBuildTarget) throw new Error(`${item.dirName} lsmBuildTarget=${asarPkg.lsmBuildTarget} ≠ ${item.lsmBuildTarget}`);
      const vr = verifyUnpackedAsars(outDir);
      for (const r of vr) if (!r.ok) throw new Error(`asar 完整性门禁失败：${JSON.stringify(r)}`);
      if (item.lsmBuildTarget === 'nsis' && !fs.existsSync(path.join(unpackedDir, 'OpsDeck.exe'))) {
        throw new Error(`${item.dirName} win-unpacked 缺少 OpsDeck.exe`);
      }

      runNodeScript(rootDir, 'scripts/verify-artifacts.js', ['--dir', outDir]);
      if (item.target === 'nsis') {
        runNodeScript(rootDir, 'scripts/update-test.js', ['--dir', outDir, '--version', item.version]);
      }

      const exts = item.target === 'zip' ? ['.zip'] : ['.exe', '.blockmap'];
      const st = writeStageDir(outDir, path.join(stageRoot, item.stageDir), exts, item.version);
      manifest.packages.push({
        key: item.key, dirName: item.dirName, version: item.version, target: item.target,
        lsmBuildTarget: asarPkg.lsmBuildTarget, asarVersion: asarPkg.version,
        unpackedSmokeVersionVerified: true,
        stagedFiles: st.files,
      });
      manifest.stages.push({ name: item.stageDir, version: item.version });
    }
    manifest.ok = true;
    console.log('[e2-build] 全部候选包构建与门禁通过');
  } catch (e) {
    manifest.error = String(e && e.stack || e);
    throw e;
  } finally {
    try {
      const mJson = JSON.stringify(manifest, null, 2) + '\n';
      fs.writeFileSync(path.join(outRoot, 'build-e2-manifest.json'), mJson);
      fs.copyFileSync(path.join(outRoot, 'build-e2-manifest.json'), path.join(stageRoot, 'build-e2-manifest.json'));
    } catch (me) { console.error('[e2-build] 写 manifest 非致命异常：' + (me && me.message || me)); }
    try { fs.rmSync(exportSrcDir, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) {
  main().then(() => { process.exitCode = 0; }, e => { console.error('[e2-build] 失败：' + (e && e.stack || e)); process.exitCode = 1; });
}

module.exports = {
  computeCandidatePlan, ensureElectronBinary, writeStageDir,
  buildCandidateElectronBuilderConfig, ensureLatestYml, hasWindowsSigningCert, main,
};


