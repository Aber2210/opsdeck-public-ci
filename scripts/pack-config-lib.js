'use strict';
/** [N168] electron-builder 打包配置生成与代码签名环境解析（纯函数，证书/密码路径全从 runtime-config.json 或 env 读取） */
const fs = require('fs');
const { deepMerge } = require('./runtime-config-lib.js');

/**
 * 由 package.json 的 build 字段生成 electron-builder 配置对象。
 * target: 'zip'（便携默认）或 'nsis'（安装版 profile）——不修改入参 pkg。
 */
function buildElectronBuilderConfig({ pkg, target = 'zip', appDir = process.cwd() } = {}) {
  const base = deepMerge({}, (pkg && pkg.build) || {});
  const win = deepMerge({}, base.win || {});
  if (target === 'nsis') {
    win.target = ['nsis'];
    const nsis = deepMerge({
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      // 升级时不删除用户数据（用户数据默认在系统 userData，亦显式保护）
      deleteAppDataOnUninstall: false,
    }, base.nsis || {});
    return Object.assign({}, base, {
      directories: Object.assign({ output: 'release', buildResources: 'build' }, base.directories || {}, { app: appDir }),
      win,
      nsis,
      /* [UC-006/N202] 真实包格式写入产物 package.json.lsmBuildTarget（electron-builder 26 禁止 extraMetadata.build 会直接抛 InvalidConfigurationError） */
      extraMetadata: { lsmBuildTarget: 'nsis' },
    });
  }
  win.target = ['zip'];
  return Object.assign({}, base, {
    directories: Object.assign({ output: 'release', buildResources: 'build' }, base.directories || {}, { app: appDir }),
    win,
    extraMetadata: { lsmBuildTarget: 'zip' },
  });
}

/**
 * 由 runtime-config.json 的 signing 节解析代码签名环境变量。
 * 密码优先级：已有 process.env[passwordEnv]（默认 CSC_KEY_PASSWORD） > signing.passwordFile 文件内容 trim。
 * 绝不打印或记录密码值；文件不存在且 env 也无密码时 passwordFile 缺失不强行抛错（交由 electron-builder/调用方判断），证书文件缺失返回明确错误由调用方处理。
 */
function resolveSigningEnv({ signing = {}, env = process.env } = {}) {
  const passwordEnvName = signing.passwordEnv || 'CSC_KEY_PASSWORD';
  const out = {};
  if (signing.certificateFile) out.CSC_LINK = String(signing.certificateFile);
  if (env[passwordEnvName]) {
    out[passwordEnvName] = String(env[passwordEnvName]);
    if (passwordEnvName !== 'CSC_KEY_PASSWORD') out.CSC_KEY_PASSWORD = String(env[passwordEnvName]);
  } else if (signing.passwordFile && fs.existsSync(signing.passwordFile)) {
    const pw = fs.readFileSync(signing.passwordFile, 'utf8').replace(/\r?\n/g, '').trim();
    if (pw) {
      out[passwordEnvName] = pw;
      if (passwordEnvName !== 'CSC_KEY_PASSWORD') out.CSC_KEY_PASSWORD = pw;
    }
  }
  if (signing.rfc3161TimestampServer) out.RFC3161_TIMESTAMP = String(signing.rfc3161TimestampServer);
  return out;
}

module.exports = { buildElectronBuilderConfig, resolveSigningEnv };
