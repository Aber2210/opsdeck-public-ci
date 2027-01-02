#!/usr/bin/env node
'use strict';
/** [N170] 统一打包入口（便携 zip / NSIS 安装版，可配 runtime-config.json 签名）：
 *  用法：node scripts/pack-target.js --target zip|nsis [--dir] [--sign] [--out <dir>]
 *  - 配置在内存/系统临时目录生成（buildElectronBuilderConfig），绝不修改仓库 package.json 的默认 win.target；
 *  - --sign 时按 runtime-config.json signing 读取证书与密码（env 优先，其次 passwordFile），证书转 base64 作为 CSC_LINK、
 *    密码仅通过子进程环境变量 CSC_KEY_PASSWORD 传递，stdout/stderr 打印前强制脱敏，绝不打印或落盘到仓库。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { buildElectronBuilderConfig, resolveSigningEnv } = require('./pack-config-lib.js');

function parsePackArgs(argv = []) {
  const out = { target: 'zip', dir: false, sign: false, outDir: '', offline: process.env.ELECTRON_BUILDER_OFFLINE === 'true' };   /* [N206] 仅传 --version 时才附 appVersion 键，保持默认返回对象形状不变 */
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target') {
      out.target = String(argv[++i] || '').toLowerCase();
    } else if (a === '--dir') out.dir = true;
    else if (a === '--sign') out.sign = true;
    else if (a === '--no-sign') out.sign = false;
    else if (a === '--out') out.outDir = String(argv[++i] || '');
    else if (a === '--version') {
      out.appVersion = String(argv[++i] || '').trim();
      if (!/^\d+\.\d+\.\d+$/.test(out.appVersion)) throw new Error('--version 须为合法 x.y.z 版本号：' + out.appVersion);
    }
    else if (a === '--offline') out.offline = true;
  }
  if (out.target !== 'zip' && out.target !== 'nsis') throw new Error('不支持的打包 target：' + out.target + '（仅支持 zip|nsis）');
  return out;
}

function redactSecret(text, secrets = []) {
  let s = String(text == null ? '' : text);
  for (const sec of secrets) {
    const v = String(sec || '');
    if (v.length >= 4) s = s.split(v).join('***');
  }
  return s;
}

function buildPackPlan({ rootDir, pkg, runtimeConfig, argv = [], env = process.env, certBase64 = '', passwordValue }) {
  const parsed = parsePackArgs(argv);
  const cfg = buildElectronBuilderConfig({ pkg, target: parsed.target, appDir: rootDir });
  if (parsed.appVersion) cfg.extraMetadata = Object.assign({}, cfg.extraMetadata || {}, { version: parsed.appVersion });   /* [N206] 覆盖产物版本（保留 lsmBuildTarget）供 E4 升级验证 */
  cfg.directories = Object.assign({}, cfg.directories || {}, {
    app: rootDir,
    output: parsed.outDir ? path.resolve(parsed.outDir) : path.join(rootDir, 'release'),
  });
  const cliRel = path.join('node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
  const args = [cliRel, '--win', parsed.target];
  if (parsed.dir) args.push('--dir');
  args.push('--config', '__CONFIG_PATH__', '--projectDir', rootDir);

  let envPatch = {};
  let secrets = [];
  if (!parsed.sign) {
    envPatch = { CSC_IDENTITY_AUTO_DISCOVERY: 'false' };
  } else {
    const signing = (runtimeConfig && runtimeConfig.signing) || {};
    const se = resolveSigningEnv({
      signing,
      env: passwordValue !== undefined ? Object.assign({}, env, { [signing.passwordEnv || 'CSC_KEY_PASSWORD']: passwordValue }) : env,
    });
    envPatch = {
      CSC_LINK: certBase64 || se.CSC_LINK || '',
      CSC_KEY_PASSWORD: passwordValue !== undefined ? passwordValue : (se[signing.passwordEnv || 'CSC_KEY_PASSWORD'] || ''),
    };
    // electron-builder 需要明确算法与可选时间戳（空则不传，避免自签名强连外部时间戳失败）
    if (signing.digestAlgorithm) envPatch.CSC_DIGEST_ALGORITHM = String(signing.digestAlgorithm);
    if (signing.rfc3161TimestampServer) envPatch.CSC_RFC3161_TIME_STAMP_SERVER = String(signing.rfc3161TimestampServer);
    secrets = [envPatch.CSC_KEY_PASSWORD, envPatch.CSC_LINK].filter(Boolean);
  }
  if (parsed.offline) {
    /* 离线模式：使用本地 node_modules/electron/dist（跳过 GitHub 下载 Electron zip）；
       未显式 --sign 时关闭 signAndEditExecutable（跳过 rcedit/winCodeSign 下载），随后可由 signtool 后签。 */
    const localDist = path.join(rootDir, 'node_modules', 'electron', 'dist');
    cfg.electronDist = localDist;   /* 离线模式显式指定本地 dist：纯函数配置输出确定；不存在时由 builder 明确报错而非静默联网 */
    if (!parsed.sign) cfg.win = Object.assign({}, cfg.win || {}, { signAndEditExecutable: false });
    envPatch = Object.assign({}, envPatch, { ELECTRON_BUILDER_OFFLINE: 'true' });
  }
  return { parsed, config: cfg, cliRel, args, envPatch, secrets };
}

function runPack({ argv = process.argv.slice(2), rootDir = path.join(__dirname, '..') } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const { getRuntimeConfig } = require('./runtime-config-lib.js');
  const rt = getRuntimeConfig();
  const parsed = parsePackArgs(argv);

  let certBase64 = '';
  let passwordValue;
  if (parsed.sign) {
    const signing = rt.signing || {};
    const pfx = signing.certificateFile;
    if (!pfx || !fs.existsSync(pfx)) {
      console.error('[pack-target] 证书文件不存在，请检查 runtime-config.json signing.certificateFile');
      return 2;
    }
    certBase64 = fs.readFileSync(pfx).toString('base64');
    const pwEnvName = signing.passwordEnv || 'CSC_KEY_PASSWORD';
    if (process.env[pwEnvName]) passwordValue = process.env[pwEnvName];
    else if (signing.passwordFile && fs.existsSync(signing.passwordFile)) passwordValue = fs.readFileSync(signing.passwordFile, 'utf8').trim();
    else {
      console.error('[pack-target] 未找到签名密码（环境变量 ' + pwEnvName + ' 或 signing.passwordFile）');
      return 2;
    }
  }

  const plan = buildPackPlan({ rootDir, pkg, runtimeConfig: rt, argv, env: process.env, certBase64, passwordValue });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-pack-cfg-'));
  const cfgPath = path.join(tmpDir, 'electron-builder.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(plan.config, null, 2), 'utf8');
  const args = plan.args.map(a => (a === '__CONFIG_PATH__' ? cfgPath : a));
  const secrets = plan.secrets.concat([certBase64].filter(Boolean));

  console.log(`[pack-target] 开始打包 target=${plan.parsed.target} dir=${plan.parsed.dir} sign=${plan.parsed.sign} output=${plan.config.directories.output}`);
  try {
    const r = cp.spawnSync(process.execPath, args, {
      cwd: rootDir,
      env: Object.assign({}, process.env, plan.envPatch),
      encoding: 'utf8',
      timeout: 900000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const out = redactSecret(r.stdout || '', secrets);
    const err = redactSecret(r.stderr || '', secrets);
    if (out.trim()) console.log(out.slice(-12000));
    if (err.trim()) console.error(err.slice(-12000));
    const code = r.status == null ? 1 : r.status;
    console.log(`[pack-target] electron-builder 退出码=${code}`);
    return code;
  } catch (e) {
    console.error(redactSecret(String((e && e.message) || e), secrets));
    return 1;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) process.exit(runPack());

module.exports = { parsePackArgs, buildPackPlan, redactSecret, runPack };
