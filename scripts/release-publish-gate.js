#!/usr/bin/env node
'use strict';
/** [N208-B7/M-P1-01] 发布硬门禁：tag 必须等于 releaseVersion 对应 tag（拒绝 15.0.2 内部刻度 tag），
 *  产物目录校验 latest.yml 版本、SHA256SUMS 双向完整性、安装包存在与 builder-*.yml 杂物排除。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { releaseTagForPackage } = require('./version-sync-lib.js');

const root = path.join(__dirname, '..');
const sha256File = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const isUninstall = f => /^uninstall/i.test(f);
const isLatestYml = f => /^latest(?:-[^/\\]+)?\.yml$/i.test(f);
const isPkgArchive = f => {
  if (isUninstall(f)) return false;
  const ext = path.extname(f).toLowerCase();
  return ext === '.exe' || ext === '.zip' || ext === '.dmg' || ext === '.appimage';
};
const isHashTracked = f => isPkgArchive(f) || path.extname(f).toLowerCase() === '.blockmap';

function extractYmlVersion(text) {
  const m = /^version:\s*['"]?([^\s'"]+)['"]?\s*$/m.exec(String(text || ''));
  return m ? m[1] : null;
}

function verifyReleasePublishGate({ dir = '', tag = '', pkg = {}, env = process.env, checkTagOnly = false } = {}) {
  const errors = [];
  const version = pkg && (pkg.releaseVersion || pkg.version) ? String(pkg.releaseVersion || pkg.version) : '';
  const expectedTag = version ? releaseTagForPackage(pkg) : '';
  let effTag = String(tag || '').trim();
  if (effTag.startsWith('refs/tags/')) effTag = effTag.slice('refs/tags/'.length);
  if (!effTag && env && String(env.GITHUB_REF || '').startsWith('refs/tags/')) {
    effTag = String(env.GITHUB_REF).slice('refs/tags/'.length);
  }

  if (!effTag) errors.push('缺少 tag（须传 tag 或设置 GITHUB_REF=refs/tags/<tag>）');
  else if (!expectedTag || effTag !== expectedTag) errors.push(`发布 tag ${effTag} 与 package.json releaseVersion 对应 tag ${expectedTag || '(空)'} 不一致（拒绝主仓内部刻度 tag）`);
  if (checkTagOnly) return { ok: errors.length === 0, errors, tag: effTag, expectedTag, version };

  const dirAbs = dir ? path.resolve(dir) : '';
  if (!dirAbs || !fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
    errors.push('产物目录不存在或不是目录：' + (dir || '(空)'));
    return { ok: false, errors, tag: effTag, expectedTag, version };
  }
  const entries = fs.readdirSync(dirAbs).filter(f => { try { return fs.statSync(path.join(dirAbs, f)).isFile(); } catch { return false; } });

  for (const f of entries) {
    if (/^builder-.*\.ya?ml$/i.test(f)) errors.push('产物目录混入构建调试文件（禁止发布）：' + f);
  }

  const latestFiles = entries.filter(isLatestYml).sort();
  if (!latestFiles.length) errors.push('产物目录缺少 latest.yml / latest-*.yml 更新源文件');
  for (const lf of latestFiles) {
    const lv = extractYmlVersion(fs.readFileSync(path.join(dirAbs, lf), 'utf8'));
    if (lv !== version) errors.push(`${lf} 的 version=${lv || '(未找到)'} 与期望发布版本 ${version} 不一致`);
  }

  if (!entries.some(isPkgArchive)) errors.push('产物目录缺少安装包/归档（非 uninstall 的 .exe/.zip/.dmg/.AppImage）');

  const sumsPath = path.join(dirAbs, 'SHA256SUMS');
  if (!fs.existsSync(sumsPath) || !fs.statSync(sumsPath).isFile() || fs.statSync(sumsPath).size === 0) {
    errors.push('缺少非空 SHA256SUMS 清单');
  } else {
    const listed = new Map();
    const lines = fs.readFileSync(sumsPath, 'utf8').split(/\r?\n/).filter(l => l.trim());
    for (const line of lines) {
      const m = /^([0-9a-fA-F]{64})[ \t]+(.+)$/.exec(line);
      if (!m) { errors.push('SHA256SUMS 行格式非法：' + line); continue; }
      const name = m[2].replace(/^\*/, '').trim();
      if (name.toLowerCase() === 'sha256sums') { errors.push('SHA256SUMS 不得包含自身条目'); continue; }
      if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
        errors.push('SHA256SUMS 含非当前目录安全文件名：' + name);
        continue;
      }
      if (listed.has(name)) { errors.push('SHA256SUMS 重复列出文件：' + name); continue; }
      listed.set(name, m[1].toLowerCase());
      const fp = path.join(dirAbs, name);
      if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) errors.push('SHA256SUMS 列出的文件不存在：' + name);
      else if (sha256File(fp) !== m[1].toLowerCase()) errors.push('SHA256SUMS 哈希不匹配（可能篡改）：' + name);
    }
    for (const f of entries.filter(isHashTracked)) {
      if (!listed.has(f)) errors.push('二进制/归档未列入 SHA256SUMS（反向校验 fail closed）：' + f);
    }
  }

  return { ok: errors.length === 0, errors, tag: effTag, expectedTag, version };
}

function argVal(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : '';
}

function main(argv = process.argv.slice(2)) {
  try {
    const pkgPath = argVal(argv, '--pkg') || path.join(root, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const r = verifyReleasePublishGate({
      dir: argVal(argv, '--dir'),
      tag: argVal(argv, '--tag'),
      pkg,
      env: process.env,
      checkTagOnly: argv.includes('--check-tag-only'),
    });
    if (!r.ok) {
      for (const e of r.errors) console.error('[release-publish-gate] ✗ ' + e);
      return 1;
    }
    console.log(`[release-publish-gate] ✓ tag=${r.tag} version=${r.version} 发布门禁通过`);
    return 0;
  } catch (e) {
    console.error('[release-publish-gate] ✗ 异常：' + ((e && e.message) || e));
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { verifyReleasePublishGate, main };
