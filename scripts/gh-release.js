#!/usr/bin/env node
'use strict';
/** [更新通道 + N208-B7/M-P1-01 防误用重写] 将 E4/E2 已验证产物（--assets-dir）或全新导出树构建产物发布到 deck-compass。
 *  - tag 恒取 releaseVersion（主仓 v0.1.0），绝不默认在主仓直跑 electron-builder；
 *  - 无 --confirm 且非 --dry-run 返回退出码 2；--dry-run 只解析计划与校验资产契约；
 *  - 资产白名单：非 uninstall .exe / .zip / .blockmap / latest*.yml / SHA256SUMS（排除 builder-*.yml 与子目录）；
 *  - SHA256SUMS 先逐源校验再对合并二进制重算（不含自身），latest*.yml version 必须等于 expectedVersion；
 *  - gh CLI 全部 cp.spawnSync 参数数组调用，无 shell 拼接、无 2>nul。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const { releaseTagForPackage, isValidReleaseVersion } = require('./version-sync-lib.js');

const root = path.join(__dirname, '..');
const sha256File = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const isUninstall = f => /^uninstall/i.test(f);
const isLatestYml = f => /^latest(?:-[^/\\]+)?\.yml$/i.test(f);
const isCandidateFile = f => {
  const ext = path.extname(f).toLowerCase();
  if (ext === '.zip' || ext === '.blockmap') return true;
  if (ext === '.exe') return !isUninstall(f);
  return isLatestYml(f);
};
const isBinaryForSums = f => {
  const ext = path.extname(f).toLowerCase();
  if (ext === '.zip' || ext === '.blockmap') return true;
  return ext === '.exe' && !isUninstall(f);
};

function defaultPkg() {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
}

function samePath(a, b) {
  const pa = path.resolve(a), pb = path.resolve(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function parseCliArgs(argv = []) {
  const out = { assetsDir: [], autoExport: false, sourceDir: '', version: '', dryRun: false, confirm: false, notesFile: '', repo: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error('参数缺少值：' + a);
      return argv[++i];
    };
    if (a === '--assets-dir') out.assetsDir.push(...next().split(',').map(s => s.trim()).filter(Boolean));
    else if (a.startsWith('--assets-dir=')) out.assetsDir.push(...a.slice('--assets-dir='.length).split(',').map(s => s.trim()).filter(Boolean));
    else if (a === '--auto-export') out.autoExport = true;
    else if (a === '--source-dir') out.sourceDir = next();
    else if (a === '--version') out.version = next();
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--confirm') out.confirm = true;
    else if (a === '--notes-file') out.notesFile = next();
    else if (a === '--repo') out.repo = next();
  }
  return out;
}

function resolveRepo(pkg, explicitRepo) {
  if (explicitRepo && String(explicitRepo).trim()) return String(explicitRepo).trim();
  const pub = [].concat((pkg && pkg.build && pkg.build.publish) || [])[0] || {};
  if (typeof pub === 'string' && pub.includes('/')) return pub;
  return `${pub.owner || 'Aber2210'}/${pub.repo || 'deck-compass'}`;
}

function planGhRelease(opts = {}) {
  const parsed = parseCliArgs(opts.argv || []);
  const rawDirs = opts.assetsDir !== undefined ? opts.assetsDir
    : (opts.assetsDirs !== undefined ? opts.assetsDirs : parsed.assetsDir);
  const assetsDirs = (Array.isArray(rawDirs) ? rawDirs : (rawDirs ? [rawDirs] : []))
    .reduce((acc, d) => acc.concat(String(d).split(',').map(s => s.trim()).filter(Boolean)), [])
    .map(d => path.resolve(d));
  const autoExport = opts.autoExport !== undefined ? opts.autoExport : parsed.autoExport;
  const sourceDirRaw = opts.sourceDir !== undefined ? opts.sourceDir : parsed.sourceDir;
  const dryRun = opts.dryRun !== undefined ? opts.dryRun : parsed.dryRun;
  const confirm = opts.confirm !== undefined ? opts.confirm : parsed.confirm;
  const notesFile = opts.notesFile || parsed.notesFile || '';
  const rootDir = path.resolve(opts.rootDir || root);
  const pkg = opts.pkg || defaultPkg();

  const versionOverride = String(opts.version !== undefined ? opts.version : (parsed.version || '')).trim();
  const defaultExpected = String(pkg.releaseVersion || pkg.version || '').trim();
  const expectedVersion = versionOverride || defaultExpected;
  if (!isValidReleaseVersion(expectedVersion)) throw new Error('非法期望产物版本（须为 x.y.z）：' + expectedVersion);
  if (versionOverride && pkg.releaseVersion && String(pkg.releaseVersion).trim() !== expectedVersion) {
    throw new Error(`--version ${expectedVersion} 与 package.json.releaseVersion ${pkg.releaseVersion} semver 不一致`);
  }
  const tag = versionOverride ? 'v' + expectedVersion : releaseTagForPackage(pkg);
  const repo = resolveRepo(pkg, opts.repo || parsed.repo);

  let mode = '', sourceDirAbs = '';
  if (assetsDirs.length) {
    mode = 'assets';
  } else if (autoExport) {
    mode = 'auto-export';
  } else if (sourceDirRaw) {
    sourceDirAbs = path.resolve(sourceDirRaw);
    if (samePath(sourceDirAbs, rootDir)) throw new Error('拒绝把主仓根目录当作 --source-dir 导出树打包：' + sourceDirAbs);
    const srcPkgPath = path.join(sourceDirAbs, 'package.json');
    if (!fs.existsSync(srcPkgPath)) throw new Error('--source-dir 缺少 package.json（非导出源码树）：' + sourceDirAbs);
    let srcPkg;
    try { srcPkg = JSON.parse(fs.readFileSync(srcPkgPath, 'utf8')); }
    catch (e) { throw new Error('--source-dir package.json 解析失败：' + e.message); }
    if (String(srcPkg.version) !== expectedVersion) {
      throw new Error(`--source-dir package.json.version=${srcPkg.version} 与期望发布版本 ${expectedVersion} 不一致（拒绝冒充导出树）`);
    }
    mode = 'source-dir';
  } else {
    throw new Error('拒绝在主仓直接打包：请显式传 --assets-dir <E2/E4产物目录>（可多个）或 --auto-export 或 --source-dir <已导出源码目录>，并加 --confirm 执行或 --dry-run 仅校验');
  }

  return {
    mode, tag, repo, expectedVersion,
    assetsDirs, sourceDir: sourceDirAbs, autoExport: !!autoExport,
    dryRun: !!dryRun, confirm: !!confirm, notesFile, rootDir,
  };
}

function validateSourceSums(srcDir, selectedNames) {
  const sumsPath = path.join(srcDir, 'SHA256SUMS');
  if (!fs.existsSync(sumsPath)) return false;
  const listed = new Map();
  for (const line of fs.readFileSync(sumsPath, 'utf8').split(/\r?\n/).filter(l => l.trim())) {
    const m = /^([0-9a-fA-F]{64})[ \t]+(.+)$/.exec(line);
    if (!m) throw new Error(`${srcDir} SHA256SUMS 行格式非法：${line}`);
    const name = m[2].replace(/^\*/, '').trim();
    if (name.toLowerCase() === 'sha256sums') throw new Error(`${srcDir} SHA256SUMS 自引用非法`);
    if (name.includes('/') || name.includes('\\')) throw new Error(`${srcDir} SHA256SUMS 含子路径条目：${name}`);
    listed.set(name, m[1].toLowerCase());
  }
  for (const [name, hash] of listed) {
    const fp = path.join(srcDir, name);
    if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) throw new Error(`${srcDir} SHA256SUMS 列出文件不存在：${name}`);
    if (sha256File(fp) !== hash) throw new Error(`${srcDir} SHA256SUMS 哈希不匹配（疑似篡改）：${name}`);
  }
  for (const name of selectedNames.filter(isBinaryForSums)) {
    if (!listed.has(name)) throw new Error(`${srcDir} SHA256SUMS 漏列二进制文件：${name}`);
  }
  return true;
}

function ensureSha256Sums(dirOrOpts, maybeOpts = {}) {
  const dir = typeof dirOrOpts === 'string' ? dirOrOpts : (dirOrOpts && (dirOrOpts.dir || dirOrOpts.dirPath));
  const opts = typeof dirOrOpts === 'object' && dirOrOpts !== null ? dirOrOpts : (maybeOpts || {});
  if (!dir) throw new Error('ensureSha256Sums 缺少目标目录');
  fs.mkdirSync(dir, { recursive: true });
  const candidates = opts.files
    ? opts.files.filter(isBinaryForSums)
    : fs.readdirSync(dir).filter(f => { const p = path.join(dir, f); return fs.statSync(p).isFile() && isBinaryForSums(f); });
  const names = [...new Set(candidates)].sort();
  const text = names.map(f => `${sha256File(path.join(dir, f))}  ${f}`).join('\n') + (names.length ? '\n' : '');
  const sumsPath = path.join(dir, 'SHA256SUMS');
  fs.writeFileSync(sumsPath, text, 'utf8');
  return { sumsPath, text, files: names };
}

function collectGhReleaseAssets(opts = {}) {
  const raw = Array.isArray(opts) || typeof opts === 'string' ? opts : (opts.dirs || opts.assetsDirs || opts.assetsDir || opts.dir);
  const dirs = (Array.isArray(raw) ? raw : (raw ? [raw] : []))
    .reduce((acc, d) => acc.concat(String(d).split(',').map(s => s.trim()).filter(Boolean)), []);
  if (!dirs.length) throw new Error('collectGhReleaseAssets 至少需要一个产物目录');
  const expectedVersion = String((typeof opts === 'object' && !Array.isArray(opts) && opts.expectedVersion) || '');

  const byName = new Map();
  for (const d of dirs) {
    const dirAbs = path.resolve(d);
    if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) throw new Error('产物目录不存在：' + dirAbs);
    const names = fs.readdirSync(dirAbs)
      .filter(f => fs.statSync(path.join(dirAbs, f)).isFile() && isCandidateFile(f))
      .sort();
    validateSourceSums(dirAbs, names);
    for (const name of names) {
      const srcPath = path.join(dirAbs, name);
      const hash = sha256File(srcPath);
      if (byName.has(name)) {
        if (byName.get(name).sha256 !== hash) throw new Error(`多目录合并同名文件哈希冲突：${name}（${byName.get(name).dir} vs ${dirAbs}）`);
      } else {
        byName.set(name, { srcPath, sha256: hash, dir: dirAbs });
      }
    }
  }

  const allNames = [...byName.keys()];
  if (!allNames.some(f => (path.extname(f).toLowerCase() === '.exe' && !isUninstall(f)) || path.extname(f).toLowerCase() === '.zip')) {
    throw new Error('资产契约失败：资产集中至少需要一个非 uninstall 的 .exe 或 .zip 产物');
  }
  for (const f of allNames.filter(isLatestYml)) {
    const text = fs.readFileSync(byName.get(f).srcPath, 'utf8');
    const m = /^version:\s*['"]?([^\s'"]+)['"]?\s*$/m.exec(text);
    if (!m || m[1] !== expectedVersion) {
      throw new Error(`${f} version=${m ? m[1] : '(缺失)'} 与期望发布版本 ${expectedVersion} 不一致（拒绝错误更新源挂上发布 tag）`);
    }
  }

  const stagingDir = path.resolve((typeof opts === 'object' && opts.stagingDir) || fs.mkdtempSync(path.join(os.tmpdir(), 'opsdeck-assets-')));
  fs.mkdirSync(stagingDir, { recursive: true });
  for (const [name, info] of byName) {
    const dest = path.join(stagingDir, name);
    if (!samePath(info.srcPath, dest)) fs.copyFileSync(info.srcPath, dest);
  }
  const binaryNames = allNames.filter(isBinaryForSums).sort();
  const sums = ensureSha256Sums(stagingDir, { files: binaryNames });
  const files = [...new Set([...allNames, 'SHA256SUMS'])].sort();
  const paths = files.map(f => path.join(stagingDir, f));
  return { stagingDir, files, paths, sha256SumsPath: sums.sumsPath };
}

function resolveNotes(plan, opts = {}) {
  if (opts.notesText !== undefined && opts.notesText !== null) return String(opts.notesText);
  if (plan.notesFile) return fs.readFileSync(path.resolve(plan.notesFile), 'utf8');
  return `OpsDeck ${plan.expectedVersion}（tag ${plan.tag}）。发布资产包含 Windows NSIS 安装包 .exe、便携 .zip 与自动更新元数据 latest.yml；请用随附 SHA256SUMS 核对下载文件完整性（sha256sum -c SHA256SUMS 或 Get-FileHash -Algorithm SHA256）。`;
}

function hasWindowsSigningCertEnv(env) {
  return !!(env && (env.CSC_LINK || env.WIN_CSC_LINK));
}

function ghUploadOrCreate(plan, assetPaths, opts, spawnImpl) {
  const view = spawnImpl('gh', ['release', 'view', plan.tag, '-R', plan.repo, '--json', 'name', '-q', '.name'], { encoding: 'utf8' });
  const exists = !!(view && view.status === 0);
  const ghArgs = exists
    ? ['release', 'upload', plan.tag, ...assetPaths, '-R', plan.repo, '--clobber']
    : ['release', 'create', plan.tag, ...assetPaths, '-R', plan.repo, '--title', 'OpsDeck ' + plan.expectedVersion, '--notes', resolveNotes(plan, opts)];
  const r = spawnImpl('gh', ghArgs, { encoding: 'utf8' });
  if (!r || r.status !== 0) {
    throw new Error(`gh release ${exists ? 'upload' : 'create'} 失败（exit=${r && r.status}）：${(r && (r.stderr || r.stdout)) || ''}`);
  }
  return { code: 0, action: exists ? 'upload' : 'create', tag: plan.tag, repo: plan.repo, assetPaths: assetPaths.slice(), files: assetPaths.map(p => path.basename(p)) };
}

async function buildAndCollect(plan, opts) {
  const env = opts.env || process.env;
  const cleanups = [];
  try {
    let srcDir = plan.sourceDir;
    if (plan.mode === 'auto-export') {
      srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opsdeck-ghrel-'));
      cleanups.push(srcDir);
      const { exportRelease } = require('./export-release.js');
      exportRelease({ outDir: srcDir, version: plan.expectedVersion });
    }
    const srcPkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'));
    const { buildElectronBuilderConfig } = require('./pack-config-lib.js');
    const { ensureLatestYml } = require('./build-e2-release-candidates.js');
    const eb = opts.eb || require('electron-builder');
    const buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opsdeck-ghbuild-'));
    cleanups.push(buildRoot);

    const outDirs = [];
    for (const target of ['zip', 'nsis']) {
      const outDir = path.join(buildRoot, target);
      fs.mkdirSync(outDir, { recursive: true });
      const cfg = buildElectronBuilderConfig({ pkg: srcPkg, target, appDir: srcDir });
      cfg.directories = Object.assign({}, cfg.directories || {}, { app: srcDir, output: outDir });
      cfg.npmRebuild = false;
      cfg.win = Object.assign({}, cfg.win || {}, { target: [target] });
      const hasCert = hasWindowsSigningCertEnv(env);
      if (hasCert) {
        if ('signAndEditExecutable' in cfg.win) delete cfg.win.signAndEditExecutable;
        if (!process.env.CSC_LINK && env.WIN_CSC_LINK) process.env.CSC_LINK = env.WIN_CSC_LINK;
        if (!process.env.CSC_KEY_PASSWORD && env.WIN_CSC_KEY_PASSWORD) process.env.CSC_KEY_PASSWORD = env.WIN_CSC_KEY_PASSWORD;
      } else {
        cfg.win.signAndEditExecutable = false;
        process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
      }
      cfg.extraMetadata = Object.assign({}, cfg.extraMetadata || {}, { version: plan.expectedVersion, lsmBuildTarget: target });
      cfg.publish = [{ provider: 'github', owner: 'Aber2210', repo: 'deck-compass' }];   /* 仅内存元数据，不写盘 package.json */

      await eb.build({
        targets: eb.Platform.WINDOWS.createTarget([target], eb.Arch.x64),
        projectDir: srcDir,
        config: cfg,
        publish: 'never',
      });
      if (target === 'nsis' && !fs.existsSync(path.join(outDir, 'latest.yml'))) {
        ensureLatestYml({ outDir, version: plan.expectedVersion });
      }
      outDirs.push(outDir);
    }
    return collectGhReleaseAssets({ dirs: outDirs, expectedVersion: plan.expectedVersion, stagingDir: opts.stagingDir });
  } finally {
    for (const d of cleanups) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  }
}

function runGhRelease(opts = {}) {
  const parsed = parseCliArgs(opts.argv || []);
  const wantConfirm = opts.confirm !== undefined ? opts.confirm : parsed.confirm;
  const wantDryRun = opts.dryRun !== undefined ? opts.dryRun : parsed.dryRun;
  if (!wantConfirm && !wantDryRun) {
    console.error('[gh-release] 拒绝执行：需显式加 --confirm 才执行构建/发布类动作，或加 --dry-run 仅做计划与资产校验。');
    return { code: 2, refused: true };
  }

  const plan = planGhRelease(opts);
  const spawnImpl = opts.spawnImpl || cp.spawnSync;

  if (plan.dryRun) {
    let files = [];
    if (plan.mode === 'assets') {
      const col = collectGhReleaseAssets({ dirs: plan.assetsDirs, expectedVersion: plan.expectedVersion, stagingDir: opts.stagingDir });
      files = col.files;
    }
    const summary = { code: 0, dryRun: true, tag: plan.tag, repo: plan.repo, mode: plan.mode, expectedVersion: plan.expectedVersion, files };
    console.log(`[gh-release] --dry-run 计划：tag=${plan.tag} repo=${plan.repo} mode=${plan.mode}${files.length ? ' assets=' + files.join(',') : ''}`);
    return summary;
  }

  if (plan.mode === 'assets') {
    const col = collectGhReleaseAssets({ dirs: plan.assetsDirs, expectedVersion: plan.expectedVersion, stagingDir: opts.stagingDir });
    return ghUploadOrCreate(plan, col.paths, opts, spawnImpl);
  }

  if (opts.skipBuild) {
    return { code: 0, skippedBuild: true, tag: plan.tag, repo: plan.repo, mode: plan.mode };
  }
  return buildAndCollect(plan, opts).then(col => ghUploadOrCreate(plan, col.paths, opts, spawnImpl));
}

function main(argv = process.argv.slice(2)) {
  try {
    const r = runGhRelease({ argv });
    if (r && typeof r.then === 'function') {
      r.then(res => { process.exitCode = (res && res.code) || 0; }, e => {
        console.error('[gh-release] 失败：' + ((e && e.stack) || e));
        process.exitCode = 1;
      });
      return undefined;
    }
    process.exitCode = (r && r.code) || 0;
    return process.exitCode;
  } catch (e) {
    console.error('[gh-release] 失败：' + ((e && e.message) || e));
    process.exitCode = 1;
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { planGhRelease, collectGhReleaseAssets, ensureSha256Sums, runGhRelease, main };
