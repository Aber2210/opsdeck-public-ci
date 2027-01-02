#!/usr/bin/env node
/** 插件签名工具：
 *  目录/本地模式：node scripts/plugin-sign.js <pluginDir> [--name X] [--key <pem私钥>]
 *    （或直接传 <pluginDir>/index.js 且目录已有 manifest.json）→ 更新 manifest.json（files + ed25519 signature），本地扫描即 signed:true。
 *  单文件发布模式：node scripts/plugin-sign.js <plugin.js> [--name X] [--probeCmd "..."] [--out dir] [--key ...]
 *    → 生成 lsm-plugin.json（dist + signature，用于 HTTP 市场 /publish）。
 *  密钥：--key <pem私钥路径或PEM文本> 或 env LSM_PLUGIN_KEY；无则生成并保存私钥。
 *  [UC-059] 本地目录模式默认私钥写到插件目录外的父目录（path.resolve(pluginDir,'..','plugin-key.pem')），
 *  且 walkPluginFiles 永久排除 *.pem/*.key，私钥绝不进入 manifest.files / packageHash。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { stableStringify } = require('./canon-lib.js');
const { walkPluginFiles } = require('./plugin-verify-lib.js');

const argv = process.argv.slice(2);
const file = argv[0];
const opt = k => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : null; };
if (!file || !fs.existsSync(file)) { console.error('用法：node scripts/plugin-sign.js <pluginDir|plugin.js> [--name] [--probeCmd] [--out] [--key]'); process.exit(1); }

const targetAbs = path.resolve(file);
const targetStat = fs.statSync(targetAbs);
const isDirTarget = targetStat.isDirectory();
const pluginDir = isDirTarget ? targetAbs : path.dirname(targetAbs);
const hasLocalManifest = fs.existsSync(path.join(pluginDir, 'manifest.json'));
const localMode = isDirTarget || hasLocalManifest || argv.includes('--local');

let keyPem = opt('key') || process.env.LSM_PLUGIN_KEY || '';
if (keyPem && fs.existsSync(keyPem)) keyPem = fs.readFileSync(keyPem, 'utf8');

/* 本地目录模式私钥默认在插件目录之外；单文件发布模式默认 cwd/plugin-key.pem（若已存在则复用而非覆盖重生成） */
const defaultKeyPath = localMode ? path.resolve(pluginDir, '..', 'plugin-key.pem') : path.resolve(process.cwd(), 'plugin-key.pem');
let keyPathUsed = null;
if (!keyPem || !keyPem.includes('PRIVATE KEY')) {
  if (!opt('key') && !process.env.LSM_PLUGIN_KEY && fs.existsSync(defaultKeyPath)) {
    keyPem = fs.readFileSync(defaultKeyPath, 'utf8');
    keyPathUsed = defaultKeyPath;
  } else {
    const kp = crypto.generateKeyPairSync('ed25519');
    keyPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const dest = (opt('key') && !opt('key').includes('PRIVATE KEY')) ? path.resolve(opt('key')) : defaultKeyPath;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, keyPem, { mode: 0o600 });
    keyPathUsed = dest;
    console.log(`已生成新密钥 ${dest}（妥善保管，丢失将无法升级签名插件）`);
  }
} else if (opt('key') || process.env.LSM_PLUGIN_KEY) {
  keyPathUsed = opt('key') || process.env.LSM_PLUGIN_KEY;
}
if (keyPathUsed) console.log(`私钥路径：${path.resolve(keyPathUsed)}`);

const priv = crypto.createPrivateKey({ key: keyPem });
const pubRaw = priv.asymmetricKeyType === 'ed25519' ? crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' }).slice(-32) : null;
if (!pubRaw) { console.error('仅支持 ed25519 私钥'); process.exit(1); }

if (localMode) {
  let base = {};
  try { base = JSON.parse(fs.readFileSync(path.join(pluginDir, 'manifest.json'), 'utf8')) || {}; } catch {}
  const rawName = opt('name') || base.name || path.basename(pluginDir);
  const name = String(rawName).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'plugin';
  let main = base.main || (!isDirTarget && file.endsWith('.js') ? path.basename(file) : 'index.js');
  if (main) main = String(main);
  const probeCmd = opt('probeCmd') || base.probeCmd || undefined;
  const files = walkPluginFiles(pluginDir);   /* 已排除 manifest.json、*.pem、*.key 与符号链接 */
  const manifest = Object.assign({}, base, {
    name, version: base.version || '1.0.0',
    description: base.description || `plugin ${name}`,
  });
  if (probeCmd) { manifest.probeCmd = probeCmd; if (!main) delete manifest.main; }
  else if (main) manifest.main = main;
  manifest.files = files;
  delete manifest.dist;
  delete manifest.signature;
  const sig = crypto.sign(null, Buffer.from(stableStringify(manifest), 'utf8'), priv);
  manifest.signature = { algo: 'ed25519', pubkey: pubRaw.toString('base64'), sig: sig.toString('base64') };
  const outMf = path.join(pluginDir, 'manifest.json');
  fs.writeFileSync(outMf, JSON.stringify(manifest, null, 2));
  console.log(`✓ 已签名（本地目录清单）：${outMf}`);
  console.log(`  name=${name} files=${files.length} pubkey=${manifest.signature.pubkey.slice(0, 12)}…`);
  console.log('  本地 pluginsDir 扫描即可识别 signed:true；完整性以 manifest.files 全量比对（私钥已排除）。');
} else {
  const buf = fs.readFileSync(targetAbs);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const name = opt('name') || path.basename(file).replace(/\.js$/, '');
  const probeCmd = opt('probeCmd') || undefined;
  const manifest = {
    name, version: '1.0.0',
    main: probeCmd ? undefined : path.basename(file),
    probeCmd,
    description: opt('name') ? '' : `plugin ${name}`,
    dist: { url: `./${path.basename(file)}`, sha256 },
  };
  const sig = crypto.sign(null, Buffer.from(stableStringify(manifest), 'utf8'), priv);
  manifest.signature = { algo: 'ed25519', pubkey: pubRaw.toString('base64'), sig: sig.toString('base64') };
  const outDir = opt('out') || path.dirname(targetAbs);
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'lsm-plugin.json');
  fs.writeFileSync(outFile, JSON.stringify(manifest, null, 2));
  console.log(`✓ 已签名：${outFile}`);
  console.log(`  name=${name} sha256=${sha256.slice(0, 16)}…`);
  console.log(`  发布：把 lsm-plugin.json 与插件文件放同一 HTTP 目录，安装时填 lsm-plugin.json 的 URL`);
}
