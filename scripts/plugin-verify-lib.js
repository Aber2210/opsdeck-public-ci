/** [F-05] 多文件插件完整性核验单源（main.js scanPlugins 目录分支调用；node --test 直接可测）。
 *  背景：旧版多文件安装落盘 manifest 不带 files，rescan 无比对基准 → 安装后改任意 js 静默通过。
 *  语义：manifest.files 逐文件 sha256 比对；无 files 的存量插件按目录实际文件 TOFU 一次性重锚 pin
 *  并回写 manifest（跳过顶层 manifest.json 自引用与 *.pem/*.key 私钥文件）；已有 pin 且与磁盘不符 → tampered 不重锚。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { packageHashOf } = require('./util-lib.js');
const { stableStringify } = require('./canon-lib.js');

function sha256File(p) { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } }

/* 递归枚举插件目录实际文件 → [{path(相对, / 分隔), sha256}]；
 * 顶层 manifest.json 为 files 载体自引用剔除；[UC-059] 私钥 *.pem/*.key 永不入指纹/清单；[UC-056] 符号链接不跟随 */
function walkPluginFiles(dirAbs) {
  const files = [];
  const walk = (d, rel) => {
    let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (e.isSymbolicLink()) continue;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else { if (r === 'manifest.json' || /\.(pem|key)$/i.test(e.name)) continue;
        const h = sha256File(path.join(d, e.name)); if (h) files.push({ path: r, sha256: h }); }
    }
  };
  walk(dirAbs, '');
  return files;
}

/* [UC-059] 本地目录签名验签：与 plugin-sign.js / market-service.js 同一 canon-lib stableStringify（剔除 signature）与 raw SPKI 公钥编码 */
function verifyManifestSignature(manifest) {
  try {
    const s = manifest && manifest.signature;
    if (!s || typeof s !== 'object' || s.algo !== 'ed25519' || !s.pubkey || !s.sig) return null;
    const raw = Buffer.from(String(s.pubkey), 'base64');
    if (raw.length !== 32) return null;
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
    const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const sigBuf = Buffer.from(String(s.sig), 'base64');
    if (sigBuf.length !== 64) return null;
    const ok = crypto.verify(null, Buffer.from(stableStringify(manifest), 'utf8'), key, sigBuf);
    return ok ? String(s.pubkey) : null;
  } catch { return null; }
}

/* 目录插件核验：{status:'ok'|'tampered', signed, pkgHash}。pin 持久化经 persistPin 注入（main.js 侧 db.pluginPins+saveDb）。 */
function verifyPluginDir({ dirAbs, mf, manifest, pin, persistPin }) {
  /* [O-3] manifest 自身入指纹基：probeCmd 是主进程 cmd /c 直执面且不在 files 内，manifest 被改必须触发 tampered。
     manifestHash 为增量字段：存量 pin 无此字段时本次核验补登记（TOFU），已登记后不一致即 tampered */
  const manifestHash = (() => { try { return sha256File(mf); } catch { return null; } })();
  const mfChanged = !!(pin && pin.manifestHash && manifestHash && pin.manifestHash !== manifestHash);
  /* [B02/R1-A-07] manifestHash 校验先于所有早退分支，纯 probeCmd 目录也不例外 */
  if (mfChanged) return { status: 'tampered', signed: false };
  /* [UC-059] 携带 signature 的清单必须通过 ed25519 自验签；验签失败判篡改（私钥不在场无法伪造） */
  const hasSig = !!(manifest && manifest.signature);
  const sigPub = hasSig ? verifyManifestSignature(manifest) : null;
  if (hasSig && !sigPub) return { status: 'tampered', signed: false };
  if (sigPub && pin && pin.pub && pin.pub !== sigPub) return { status: 'tampered', signed: false };
  /* [N208-B6B] main 入口 realpath 不得经 .. 或符号链接越出插件目录 realpath（防宿主 require 外部未核验脚本） */
  const mainRel = manifest && typeof manifest.main === 'string' && manifest.main.trim() ? manifest.main
    : (manifest && manifest.probeCmd ? '' : 'index.js');
  if (mainRel) {
    try {
      if (path.isAbsolute(mainRel) || mainRel.includes('\0')) return { status: 'tampered', signed: false };
      const mainPath = path.resolve(dirAbs, mainRel);
      if (fs.existsSync(mainPath)) {
        const baseReal = fs.realpathSync(dirAbs), mainReal = fs.realpathSync(mainPath);
        if (mainReal !== baseReal && !mainReal.startsWith(baseReal + path.sep)) return { status: 'tampered', signed: false };
      }
    } catch { return { status: 'tampered', signed: false }; }
  }
  const keepPerms = pin && pin.perms !== undefined ? { perms: pin.perms } : {};
  const files = (Array.isArray(manifest.files) ? manifest.files : []).map(f => ({ path: f.path, sha256: f.sha256 }));
  if (!files.length) {
    /* 存量无 files 插件：按磁盘实际文件 TOFU 重锚（已有 pin 且与磁盘不符 = 安装后被改动 → tampered） */
    const diskFiles = walkPluginFiles(dirAbs);
    if (!diskFiles.length) {
      /* 纯 probeCmd 目录：磁盘唯一文件 manifest.json 以 manifestHash 钉扎；首次补登记后任何改动判 tampered */
      if (!pin || !pin.manifestHash) {
        if (manifestHash && persistPin) {
          persistPin({ ...(pin || {}), hash: pin ? pin.hash : packageHashOf([]), pub: sigPub || (pin && pin.pub) || null, manifestHash, ...keepPerms });
        }
        return { status: 'ok', signed: !!(sigPub || (pin && pin.pub)), pkgHash: (pin && pin.hash) || null };
      }
      return { status: 'ok', signed: !!pin.pub, pkgHash: pin.hash };
    }
    const diskHash = packageHashOf(diskFiles);
    if (pin && pin.hash && pin.hash !== diskHash) return { status: 'tampered' };
    /* [N208-B6B] 带签名清单绝不回写 manifest.json（回写 files 会改变 stableStringify 外的原始字节/manifestHash 语义并引入自引用变化；
       磁盘文件哈希由 pin.hash 钉扎，下次无 files 分支继续走上方 pin.hash 比对防篡改）。无签名存量仍按原语义回写。 */
    if (!hasSig) { try { manifest.files = diskFiles; fs.writeFileSync(mf, JSON.stringify(manifest, null, 2)); } catch {} }
    /* [O-3] manifest 回写后再取指纹（重锚会改写 manifest，预取值必与回写后不一致） */
    const manifestHashAfter = (() => { try { return sha256File(mf); } catch { return null; } })();
    const newPin = { hash: diskHash, pub: sigPub || (pin && pin.pub) || null, manifestHash: manifestHashAfter, ...keepPerms };
    if (persistPin) persistPin(newPin);
    return { status: 'ok', signed: !!newPin.pub, pkgHash: diskHash };
  }
  const pkgHash = packageHashOf(files);
  for (const f of files) { if (sha256File(path.join(dirAbs, f.path)) !== f.sha256) return { status: 'tampered' }; }
  /* [UC-056] 磁盘实际文件集合必须与 manifest.files 完全一致：多出未声明文件（含子目录）判 tampered */
  const diskFiles = walkPluginFiles(dirAbs);
  const listed = new Set(files.map(f => f.path));
  if (diskFiles.length !== files.length || listed.size !== files.length || diskFiles.some(f => !listed.has(f.path))) {
    return { status: 'tampered', signed: false };
  }
  const nextPub = sigPub || (pin && pin.pub) || null;
  if (!pin) { if (persistPin) persistPin({ hash: pkgHash, pub: nextPub, manifestHash }); return { status: 'ok', signed: !!nextPub, pkgHash }; }
  if (pin.hash !== pkgHash) return { status: 'tampered' };
  if ((!pin.manifestHash && manifestHash) || (sigPub && pin.pub !== sigPub)) {
    if (persistPin) persistPin({ hash: pin.hash, pub: nextPub, manifestHash: manifestHash || pin.manifestHash, ...keepPerms });   /* [O-3]/[UC-059] 补登记或绑定已验签公钥 */
  }
  return { status: 'ok', signed: !!nextPub, pkgHash };
}

module.exports = { sha256File, walkPluginFiles, verifyPluginDir, verifyManifestSignature };
