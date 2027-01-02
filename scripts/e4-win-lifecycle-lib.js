'use strict';
/** [N206-B] E4 Windows 干净 VM 生命周期验证纯函数库（跨平台可单测，零 Electron 副作用） */
const path = require('path');
const { bumpVersion, isValidReleaseVersion } = require('./version-sync-lib.js');

const REQUIRED_STEPS = Object.freeze({
  nsis: Object.freeze([
    'preclean', 'install-v-old', 'launch-v-old-default', 'seed-persist',
    'upgrade-v-new', 'custom-datadir', 'reset-datadir', 'uninstall',
  ]),
  portable: Object.freeze([
    'preclean', 'extract-zip', 'launch-portable-default',
    'seed-persist', 'custom-datadir', 'reset-portable-default',
  ]),
});

function flagVal(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function parseE4Args(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const help = args.includes('--help') || args.includes('-h');
  const dryPlan = args.includes('--dry-plan');
  const mode = flagVal(args, '--mode') || (dryPlan ? 'nsis' : '');
  if (!help && !['nsis', 'portable'].includes(mode)) throw new Error('非法或缺失 --mode（须为 nsis|portable）：' + mode);

  const oldVersion = flagVal(args, '--old-version') || '0.1.0';
  if (!isValidReleaseVersion(oldVersion)) throw new Error('--old-version 须为 x.y.z：' + oldVersion);
  const newVersion = flagVal(args, '--new-version') || bumpVersion(oldVersion, 'patch');
  if (!isValidReleaseVersion(newVersion)) throw new Error('--new-version 须为 x.y.z：' + newVersion);

  const out = {
    help, dryPlan, mode, oldVersion, newVersion,
    installerDir: flagVal(args, '--installer-dir') || '',
    nextInstallerDir: flagVal(args, '--next-installer-dir') || '',
    zipDir: flagVal(args, '--zip-dir') || '',
    workDir: flagVal(args, '--work') || '',
    reportPath: flagVal(args, '--report') || '',
  };
  if (help || dryPlan) return out;
  if (!out.workDir) throw new Error('缺少 --work 工作目录');
  if (!out.reportPath) throw new Error('缺少 --report 报告路径');
  if (mode === 'nsis') {
    if (!out.installerDir) throw new Error('NSIS 模式缺少 --installer-dir');
    if (!out.nextInstallerDir) throw new Error('NSIS 模式缺少 --next-installer-dir（升级目标包目录）');
  } else if (!out.zipDir) {
    throw new Error('portable 模式缺少 --zip-dir');
  }
  return out;
}

function evaluateCleanPreconditions(s = {}) {
  const problems = [];
  if (s.sysUserDataExists) problems.push('干净预检失败：系统默认 userData 已存在（%APPDATA%\\OpsDeck）');
  if (s.installRegExists) problems.push('干净预检失败：注册表已存在 OpsDeck 卸载项（曾被安装）');
  if (s.installDirExists) problems.push('干净预检失败：默认安装目录已存在');
  return { ok: problems.length === 0, problems };
}

function expectedPortableUserData(exePath) {
  return path.join(path.dirname(exePath), 'data');
}

function samePathLoose(a, b) {
  if (!a || !b) return false;
  return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
}

function checkRuntimeInfo(info, { expectedVersion, expectedUserData } = {}) {
  const problems = [];
  if (!info || typeof info !== 'object') return { ok: false, problems: ['运行时信息为空'] };
  if (info.isPackaged !== true) problems.push('被测进程 isPackaged 非 true');
  if (info.headless !== false) problems.push('被测进程处于 HEADLESS 旗标模式（E4 要求真实非 HEADLESS 启动）');
  if (info.version !== expectedVersion) problems.push(`版本不符：实测 ${info.version}，期望 ${expectedVersion}`);
  if (!samePathLoose(info.userData, expectedUserData)) problems.push(`userData 不符：实测 ${info.userData}，期望 ${expectedUserData}`);
  return { ok: problems.length === 0, problems };
}

function verifyPointerText(text, expectedDirOrNull) {
  if (expectedDirOrNull === null || expectedDirOrNull === undefined || expectedDirOrNull === '') {
    if (text === null || text === undefined || String(text).trim() === '') return { ok: true };
    try {
      const j = JSON.parse(text);
      return { ok: !j || !j.dataDir, value: j && j.dataDir };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  try {
    const j = JSON.parse(text);
    if (!j || typeof j.dataDir !== 'string') return { ok: false, error: '指针缺少字符串 dataDir' };
    return { ok: samePathLoose(j.dataDir, expectedDirOrNull), actual: j.dataDir };
  } catch (e) { return { ok: false, error: e.message }; }
}

function verifySeedPreserved(services, seedName) {
  return Array.isArray(services) && services.some(s => s && s.name === seedName);
}

function buildCleanElectronEnv(baseEnv = process.env) {
  const env = Object.assign({}, baseEnv || {});
  for (const k of ['LSM_E2E', 'LSM_SMOKE', 'LSM_BENCH', 'PORTABLE_EXECUTABLE_DIR', 'LSM_DATA_DIR']) delete env[k];
  env.ELECTRON_DISABLE_SANDBOX = '1';
  return env;
}

function requiredStepIds(mode) {
  if (!REQUIRED_STEPS[mode]) throw new Error('未知 E4 mode：' + mode);
  return [...REQUIRED_STEPS[mode]];
}

function validateE4Report(report, mode) {
  const missingOrFailed = [];
  const steps = (report && Array.isArray(report.steps)) ? report.steps : [];
  for (const id of requiredStepIds(mode)) {
    const row = steps.find(s => s && s.id === id);
    if (!row || row.ok !== true) missingOrFailed.push(id);
  }
  const ok = !!(report && report.ok === true && report.mode === mode && missingOrFailed.length === 0);
  return { ok, missingOrFailed };
}

module.exports = {
  REQUIRED_STEPS, parseE4Args, evaluateCleanPreconditions, expectedPortableUserData,
  checkRuntimeInfo, verifyPointerText, verifySeedPreserved, buildCleanElectronEnv,
  requiredStepIds, validateE4Report,
};
