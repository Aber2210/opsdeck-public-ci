'use strict';
/** 合并 GitHub Actions 多平台矩阵下载后的 workflow artifacts 到单一发布目录：
 *  - 各平台 artifact 目录独立存放同名 SHA256SUMS，先逐条核验其声明 sha256 与目录内实际文件一致（损坏即拒绝）；
 *  - 按文件名去重（不同平台出现同名不同内容文件直接报错，绝不静默覆盖）；
 *  - 输出扁平 outDir（安装包/更新 zip/blockmap/latest*.yml）并生成覆盖全部平台产物的唯一合并 SHA256SUMS。
 *  用法：node scripts/merge-release-artifacts.js <输入根目录> <输出目录> */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseExpectedSha } = require('./update-downloader-lib.js');

const PKG_RE = /\.(?:exe|dmg|AppImage|zip|blockmap)$/i;
const YML_RE = /^latest.*\.yml$/i;
const SUMS_RE = /^SHA256SUMS(?:\.txt)?$/i;
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, out);
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

function mergeReleaseArtifacts(inputRoot, outDir) {
  const inAbs = path.resolve(inputRoot), outAbs = path.resolve(outDir);
  if (inAbs === outAbs || inAbs.startsWith(outAbs + path.sep)) throw new Error('输出目录不能等于或包含输入目录');
  if (!fs.existsSync(inAbs)) throw new Error(`输入目录不存在：${inAbs}`);

  const allFiles = walkFiles(inAbs);
  const sumsFiles = allFiles.filter(p => SUMS_RE.test(path.basename(p)));
  // 1. 校验每份平台 SHA256SUMS 中的每条记录与其实际文件哈希一致
  for (const sf of sumsFiles) {
    const sdir = path.dirname(sf);
    const text = fs.readFileSync(sf, 'utf8');
    const localFiles = walkFiles(sdir).filter(p => PKG_RE.test(p));
    /* [N202] 反向核验：平台 SHA256SUMS 声明的每个产物文件（含 blockmap）必须真实存在于产物目录，杜绝漏传后静默跳过 */
    for (const rawLine of text.split(/\r?\n/)) {
      const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(rawLine.trim());
      if (!m) continue;
      const expectedName = path.basename(m[2]);
      const declared = parseExpectedSha(text, expectedName) || m[1];
      if (!localFiles.some(p => path.basename(p) === expectedName)) {
        throw new Error(`SHA256SUMS 声明的文件在产物目录缺失：${expectedName}（目录 ${path.basename(sdir)}）`);
      }
      if (declared.toLowerCase() !== m[1].toLowerCase()) throw new Error('清单内部 sha256 解析异常：' + expectedName);
    }
    for (const lf of localFiles) {
      const name = path.basename(lf);
      const declared = parseExpectedSha(text, name);
      if (!declared) continue;   // 清单未列该文件（如部分 blockmap），下方合并清单按实际字节计算
      const actual = sha256(fs.readFileSync(lf));
      if (actual !== declared.toLowerCase()) throw new Error(`SHA256 哈希不匹配（清单与产物不一致）：${name}`);
    }
  }

  // 2. 汇总候选文件并拒绝同名不同内容覆盖
  const byName = new Map();
  for (const f of allFiles) {
    const name = path.basename(f);
    if (SUMS_RE.test(name)) continue;
    if (!PKG_RE.test(name) && !YML_RE.test(name)) continue;
    const buf = fs.readFileSync(f);
    if (byName.has(name) && !byName.get(name).buf.equals(buf)) {
      throw new Error(`多平台产物出现同名不同内容文件，拒绝静默覆盖：${name}`);
    }
    if (!byName.has(name)) byName.set(name, { buf, sha: sha256(buf) });
  }
  const pkgs = [...byName.keys()].filter(n => PKG_RE.test(n)).sort();
  if (!pkgs.length) throw new Error(`未在输入目录找到任何可发布安装包/zip（${inAbs}）`);

  fs.rmSync(outAbs, { recursive: true, force: true });
  fs.mkdirSync(outAbs, { recursive: true });
  for (const [name, info] of byName) fs.writeFileSync(path.join(outAbs, name), info.buf);
  const sumsText = pkgs.map(n => `${byName.get(n).sha}  ${n}\n`).join('');
  fs.writeFileSync(path.join(outAbs, 'SHA256SUMS'), sumsText, 'utf8');
  return { outDir: outAbs, counts: { packages: pkgs.length, yml: [...byName.keys()].filter(n => YML_RE.test(n)).length } };
}

if (require.main === module) {
  const [, , inputRoot, outDir] = process.argv;
  if (!inputRoot || !outDir) { console.error('用法：node scripts/merge-release-artifacts.js <输入根目录> <输出目录>'); process.exit(2); }
  try {
    const r = mergeReleaseArtifacts(inputRoot, outDir);
    console.log(`[merge-release] 合并完成 → ${r.outDir}（包 ${r.counts.packages}、yml ${r.counts.yml}）`);
  } catch (e) {
    console.error('[merge-release] ✗ ' + ((e && e.message) || e));
    process.exit(1);
  }
}
module.exports = { mergeReleaseArtifacts };
