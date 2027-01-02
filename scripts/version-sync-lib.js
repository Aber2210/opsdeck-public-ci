'use strict';
/** [N206] 远端发布版本线与主仓同步升版单源纯函数：
 *  主仓 package.json.version 为内部刻度（如 15.0.2），package.json.releaseVersion 为远端/导出发布刻度（初始 0.1.0）。
 *  主仓升版时用 bumpPackageVersionsTogether 同步按同一类型 bump 两边，保证远端版本跟随主仓同步演进。 */
const DEFAULT_RELEASE_VERSION = '0.1.0';
const RELEASE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;   /* 禁前导零的严格 x.y.z */

function isValidReleaseVersion(v) {
  return typeof v === 'string' && RELEASE_SEMVER_RE.test(v.trim());
}

function bumpVersion(version, type) {
  if (!['patch', 'minor', 'major'].includes(type)) throw new Error('不支持的 bump 类型（仅 patch|minor|major）：' + type);
  const s = String(version || '').trim();
  if (!RELEASE_SEMVER_RE.test(s)) throw new Error('非法 x.y.z 版本号：' + version);
  const [x, y, z] = s.split('.').map(v => BigInt(v));   /* BigInt 防超 2^53 大组件精度丢失 */
  if (type === 'major') return (x + 1n).toString() + '.0.0';
  if (type === 'minor') return x.toString() + '.' + (y + 1n).toString() + '.0';
  return x.toString() + '.' + y.toString() + '.' + (z + 1n).toString();
}

function resolveReleaseVersion(pkg) {
  const rv = pkg && pkg.releaseVersion ? String(pkg.releaseVersion).trim() : DEFAULT_RELEASE_VERSION;
  if (!isValidReleaseVersion(rv)) throw new Error('非法 releaseVersion（须为 x.y.z）：' + rv);
  return rv;
}

function releaseTagForPackage(pkg) {
  const rv = pkg && pkg.releaseVersion ? String(pkg.releaseVersion).trim() : String(pkg && pkg.version || '').trim();
  return 'v' + rv;
}

function bumpPackageVersionsTogether(pkgJsonText, bumpType) {
  const pkg = JSON.parse(String(pkgJsonText));
  const nextMain = bumpVersion(pkg.version, bumpType);
  const nextRelease = bumpVersion(resolveReleaseVersion(pkg), bumpType);
  pkg.version = nextMain;
  pkg.releaseVersion = nextRelease;
  return JSON.stringify(pkg, null, 2) + '\n';
}

function bumpPackageLockVersions(lockJsonText, nextMainVersion) {
  if (!isValidReleaseVersion(String(nextMainVersion || ''))) throw new Error('非法目标主仓版本号：' + nextMainVersion);
  const lock = JSON.parse(String(lockJsonText));
  if (Object.prototype.hasOwnProperty.call(lock, 'version')) lock.version = nextMainVersion;
  if (lock.packages && typeof lock.packages === 'object' && lock.packages['']) lock.packages[''].version = nextMainVersion;
  return JSON.stringify(lock, null, 2) + '\n';
}

module.exports = {
  DEFAULT_RELEASE_VERSION, RELEASE_SEMVER_RE, isValidReleaseVersion,
  bumpVersion, resolveReleaseVersion, releaseTagForPackage,
  bumpPackageVersionsTogether, bumpPackageLockVersions,
};
