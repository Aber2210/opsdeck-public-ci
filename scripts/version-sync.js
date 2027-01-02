#!/usr/bin/env node
'use strict';
/** [N206] 远端发布版本线同步升版 CLI：
 *  node scripts/version-sync.js [--dir <目录>] --check
 *  node scripts/version-sync.js [--dir <目录>] --bump patch|minor|major
 *  --bump 同时按同一类型升主仓 package.json.version 与远端 releaseVersion（并同步 package-lock.json 根版本）；
 *  默认 --check 只校验不修改文件。 */
const fs = require('fs');
const path = require('path');
const { isValidReleaseVersion, releaseTagForPackage, bumpPackageVersionsTogether, bumpPackageLockVersions } = require('./version-sync-lib.js');

function runVersionSyncCli(argv = process.argv.slice(2)) {
  const dirIdx = argv.indexOf('--dir');
  const dir = path.resolve(dirIdx >= 0 && argv[dirIdx + 1] ? argv[dirIdx + 1] : path.join(__dirname, '..'));
  const bumpIdx = argv.indexOf('--bump');
  const bumpType = bumpIdx >= 0 ? String(argv[bumpIdx + 1] || '') : null;
  const checkMode = bumpIdx < 0;   /* 出现 --bump 即进入 bump 模式，参数缺失/非法须 exit 2 而非静默回落 check */

  const pkgPath = path.join(dir, 'package.json');
  const lockPath = path.join(dir, 'package-lock.json');
  const pkgRaw = fs.readFileSync(pkgPath, 'utf8');
  const pkg = JSON.parse(pkgRaw);

  if (!checkMode) {
    if (!['patch', 'minor', 'major'].includes(bumpType || '')) {
      console.error('[version-sync] ✗ --bump 仅支持 patch|minor|major：' + bumpType);
      return 2;
    }
    const nextPkgRaw = bumpPackageVersionsTogether(pkgRaw, bumpType);
    const nextPkg = JSON.parse(nextPkgRaw);
    let nextLockRaw = null;
    if (fs.existsSync(lockPath)) {
      nextLockRaw = bumpPackageLockVersions(fs.readFileSync(lockPath, 'utf8'), nextPkg.version);
    }
    fs.writeFileSync(pkgPath, nextPkgRaw, 'utf8');
    if (nextLockRaw != null) fs.writeFileSync(lockPath, nextLockRaw, 'utf8');
    console.log(`[version-sync] 同步升版完成：主仓 ${pkg.version}→${nextPkg.version}，远端 releaseVersion ${pkg.releaseVersion || '(未设置)'}→${nextPkg.releaseVersion}（tag ${releaseTagForPackage(nextPkg)}）`);
    return 0;
  }

  try {
    if (!isValidReleaseVersion(pkg.releaseVersion || '')) throw new Error('package.json.releaseVersion 缺失或非法（须为 x.y.z，如 0.1.0）');
    if (!isValidReleaseVersion(pkg.version || '')) throw new Error('package.json.version 须为合法 x.y.z');
    if (fs.existsSync(lockPath)) {
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (lock.version !== pkg.version || (lock.packages && lock.packages[''] && lock.packages[''].version !== pkg.version)) {
        throw new Error(`package-lock.json 根版本与 package.json.version(${pkg.version}) 不一致`);
      }
    }
    const rcPath = path.join(dir, 'runtime-config.json');
    if (fs.existsSync(rcPath)) {
      const rc = JSON.parse(fs.readFileSync(rcPath, 'utf8'));
      const pub = Array.isArray(pkg.build && pkg.build.publish) ? pkg.build.publish[0] : (pkg.build && pkg.build.publish);
      if (pub && pub.provider === 'github' && rc.update && (rc.update.owner !== pub.owner || rc.update.repo !== pub.repo)) {
        throw new Error(`build.publish 更新源 ${pub.owner}/${pub.repo} 与 runtime-config update ${rc.update.owner}/${rc.update.repo} 不一致`);
      }
    }
    console.log(`[version-sync] ✓ 版本线校验通过：主仓 version=${pkg.version}，远端 releaseVersion=${pkg.releaseVersion}（远端 tag ${releaseTagForPackage(pkg)}）`);
    return 0;
  } catch (e) {
    console.error('[version-sync] ✗ ' + (e && e.message || e));
    return 1;
  }
}

if (require.main === module) process.exit(runVersionSyncCli());

module.exports = { runVersionSyncCli };
