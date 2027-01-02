'use strict';
/** [N205] 数据存储位置解析与切换核心（Electron 主进程启动早绑定与设置页保存共用；便携更新保护纯函数） */
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('./util-lib.js');
const { resolveUpdateMode } = require('./update-hub-lib.js');

const POINTER_FILE_NAME = 'data-location.json';
/* 只列本应用自有数据文件/目录：绝不复制 Electron/Chromium 的 Cache/Cookies/Local Storage/Singleton* 锁，也不复制含历史更新备份的 update-center */
const APP_DATA_FILES = Object.freeze([
  'data.json', 'data.json.bak', 'vault.lsm', 'cred-state.json', 'runtime-config.local.json', 'config-rollback.json',
]);
const APP_DATA_DIRS = Object.freeze([
  'icons', 'logs', 'crash-reports', 'plugins', 'analysis', 'git-config', 'market-cache',
]);

function stripQuotes(s) {
  const t = String(s == null ? '' : s).trim();
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) return t.slice(1, -1).trim();
  return t;
}

function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const pa = path.resolve(String(a)), pb = path.resolve(String(b));
  return platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function isSubdirOf(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** [N208-B2] 解析真实路径用于防 junction/symlink 别名自复制：向上找最近存在祖先做 realpath 后拼回未存在剩余段 */
function realPathForCompare(p, fsImpl = fs) {
  const f = fsImpl || fs;
  const io = (f && typeof f.realpathSync === 'function') ? f : fs;
  const resolved = path.resolve(String(p));
  try {
    const existsFn = typeof f.existsSync === 'function' ? f.existsSync.bind(f) : fs.existsSync;
    let cur = resolved;
    const rest = [];
    while (true) {
      let exists = false;
      try { exists = existsFn(cur); } catch { exists = false; }
      if (exists) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
    const baseReal = io.realpathSync(cur);
    return path.resolve(baseReal, ...rest);
  } catch {
    return resolved;
  }
}

function validateCustomDataDir(raw, opts = {}) {
  const { currentDir = '', copyData = false } = opts || {};
  if (typeof raw !== 'string') return { ok: false, error: '数据目录路径必须为字符串' };
  const s = stripQuotes(raw);
  if (!s || s.includes('\0')) return { ok: false, error: '数据目录路径不能为空或包含 NUL 非法字符' };
  if (!path.isAbsolute(s)) return { ok: false, error: '数据目录必须为绝对路径：' + s };
  const dir = path.resolve(s);
  if (path.parse(dir).root === dir) return { ok: false, error: '不能将磁盘根目录直接作为数据目录，请选择其子文件夹' };
  if (copyData && currentDir) {
    const cur = path.resolve(currentDir);
    if (isSubdirOf(dir, cur) || isSubdirOf(cur, dir)) {
      return { ok: false, error: '复制数据时目标目录不能与当前数据目录互为父子目录（避免递归复制），请选择独立目录' };
    }
  }
  return { ok: true, dir };
}

function isPortableDataApplicable({ platform = process.platform, isPackaged = false, buildConfig = {}, portableExecutableDir = '' } = {}) {
  if (portableExecutableDir && String(portableExecutableDir).trim()) return true;
  if (platform !== 'win32' || !isPackaged) return false;
  return resolveUpdateMode({ platform, isPackaged: true, buildConfig }) === 'portable';
}

function portableDataDefaultDir({ exePath = '', portableExecutableDir = '' } = {}) {
  const root = portableExecutableDir && String(portableExecutableDir).trim()
    ? path.resolve(String(portableExecutableDir).trim())
    : path.dirname(path.resolve(String(exePath || process.execPath)));
  return path.join(root, 'data');
}

function parseCliDataDir(argv = []) {
  if (!Array.isArray(argv)) return '';
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '');
    if (a.startsWith('--data-dir=')) return stripQuotes(a.slice('--data-dir='.length));
    if (a === '--data-dir' && i + 1 < argv.length) return stripQuotes(argv[i + 1]);
  }
  return '';
}

function parsePointerText(pointerText, pointerReadError = '') {
  if (pointerReadError) return { dataDir: '', error: '读取数据目录配置失败，已回退默认位置' };
  if (pointerText == null || String(pointerText).trim() === '') return { dataDir: '', error: '' };
  try {
    const j = JSON.parse(String(pointerText));
    if (j && typeof j.dataDir === 'string') return { dataDir: j.dataDir.trim(), error: '' };
    if (j && typeof j === 'object' && j.dataDir !== undefined && j.dataDir !== null) {
      return { dataDir: '', error: '数据目录配置 dataDir 字段类型非法（应为字符串），已回退默认位置' };
    }
    return { dataDir: '', error: '' };
  } catch {
    return { dataDir: '', error: '数据目录配置文件损坏（JSON 无法解析），已回退默认位置' };
  }
}

function resolveStartupUserData(opts = {}) {
  const {
    headless = false, headlessUserData = '', systemDefaultDir = '',
    pointerText = null, pointerReadError = '',
    env = {}, argv = [], isPackaged = false, buildConfig = {},
    platform = process.platform, exePath = '', portableExecutableDir = '',
  } = opts || {};
  const sysDef = path.resolve(systemDefaultDir || systemDefaultDir);
  const pointerFile = headless
    ? path.join(path.resolve(headlessUserData), POINTER_FILE_NAME)
    : (opts.pointerFile ? path.resolve(opts.pointerFile) : path.join(sysDef, POINTER_FILE_NAME));
  const portableApplicable = isPortableDataApplicable({ platform, isPackaged, buildConfig, portableExecutableDir });
  const portableDefaultDir = portableDataDefaultDir({ exePath, portableExecutableDir });
  const resetDefaultDir = headless ? path.resolve(headlessUserData || sysDef) : (portableApplicable ? portableDefaultDir : sysDef);
  const baseMeta = { systemDefaultDir: sysDef, portableDefaultDir, resetDefaultDir, portableApplicable, pointerFile };

  if (headless) {
    const hd = path.resolve(headlessUserData || sysDef);
    return { ...baseMeta, dir: hd, resetDefaultDir: hd, mode: 'headless', source: 'headless', warning: '' };
  }

  let warning = '';
  const cliDir = parseCliDataDir(argv);
  const envDir = env && typeof env.LSM_DATA_DIR === 'string' ? env.LSM_DATA_DIR.trim() : '';
  const overrideCand = cliDir || envDir;
  if (overrideCand) {
    const v = validateCustomDataDir(overrideCand, { copyData: false });
    if (v.ok) {
      return { ...baseMeta, dir: v.dir, mode: 'override', source: cliDir ? 'cli' : 'env', warning: '' };
    }
    warning = '启动参数/环境变量指定的数据目录无效：' + v.error + '；已回退';
  }

  const ptr = parsePointerText(pointerText, pointerReadError);
  if (ptr.error) warning = warning ? warning + '；' + ptr.error : ptr.error;
  if (ptr.dataDir) {
    const v = validateCustomDataDir(ptr.dataDir, { copyData: false });
    if (v.ok) {
      return { ...baseMeta, dir: v.dir, mode: 'custom', source: 'pointer', warning };
    }
    const msg = '自定义数据目录配置无效：' + v.error + '，已回退默认位置';
    warning = warning ? warning + '；' + msg : msg;
  }

  if (portableApplicable) {
    return { ...baseMeta, dir: portableDefaultDir, mode: 'portable-default', source: 'portable', warning };
  }
  return { ...baseMeta, dir: sysDef, mode: 'default', source: 'system-default', warning };
}

/** 便携更新保护：自动保护 installDir 内的 userData 相对目录，并将 staging/backup 放到 tmpDir（程序目录之外） */
function computePortableProtection({ installDir, userDataDir = '', configuredPreserve = [], tmpDir = osTmp(), ts = Date.now() } = {}) {
  const ins = path.resolve(installDir);
  const preservePaths = [];
  for (const raw of Array.isArray(configuredPreserve) ? configuredPreserve : []) {
    const p = String(raw == null ? '' : raw).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (p && !p.startsWith('..') && !preservePaths.includes(p)) preservePaths.push(p);
  }
  if (userDataDir) {
    const rel = path.relative(ins, path.resolve(userDataDir));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const relNorm = rel.split(path.sep).join('/');
      if (!preservePaths.includes(relNorm)) preservePaths.push(relNorm);
    }
  }
  const tmpBase = path.resolve(tmpDir || osTmp());
  let stagingDir = path.join(tmpBase, 'lsm-update-staging-' + ts);
  let backupDir = path.join(tmpBase, 'lsm-update-backup-' + ts);
  if (stagingDir === ins || isSubdirOf(stagingDir, ins)) stagingDir = path.join(osTmp(), 'lsm-update-staging-' + ts + '-' + process.pid);
  if (backupDir === ins || isSubdirOf(backupDir, ins)) backupDir = path.join(osTmp(), 'lsm-update-backup-' + ts + '-' + process.pid);
  return { preservePaths, stagingDir, backupDir };
}

function osTmp() { return require('os').tmpdir(); }

async function writeDataLocationPointer(pointerFile, dataDir) {
  await fs.promises.mkdir(path.dirname(pointerFile), { recursive: true });
  if (!dataDir) {
    await fs.promises.rm(pointerFile, { force: true });
    return;
  }
  await writeJsonAtomic(pointerFile, JSON.stringify({ version: 1, dataDir: String(dataDir) }, null, 2));
}

/**
 * 应用数据目录更改（fail-closed）：先校验与可写探测 → saveDb(true) → 白名单复制（不动源目录）→ 原子写指针 → 按需调度重启。
 * 任何关键步骤失败均不写指针、不重启，原数据目录保持不动。
 */
let switchInFlight = false;

async function applyDataDirChange(opts = {}) {
  /* [N208-B2] 模块级切换互斥：任何时刻只允许一次数据目录切换在执行，并发第二次立即拒绝 */
  if (switchInFlight) return { ok: false, error: '数据目录切换正在进行中，请稍后再试' };
  switchInFlight = true;
  try { return await runDataDirChange(opts); }
  finally { switchInFlight = false; }
}

async function runDataDirChange(opts = {}) {
  const {
    spec = {}, currentDir = '', resetDefaultDir = '', pointerFile = '',
    saveDb = null, scheduleRelaunch = null, fsImpl = fs, platform = process.platform,
    writeDbToDir = null, getRunningIds = null, beforeFinalFlush = null,
  } = opts || {};
  if (!currentDir || !pointerFile) return { ok: false, error: '数据目录内部配置缺失（currentDir/pointerFile）' };
  const cur = path.resolve(currentDir);
  const isReset = spec.action === 'reset';
  const copyData = spec.copyData !== false;

  let target = '';
  if (isReset) {
    const rv = validateCustomDataDir(String(resetDefaultDir || ''), { copyData: false });
    if (!rv.ok) return { ok: false, error: '默认数据目录无效：' + rv.error };
    target = rv.dir;
  } else {
    const v = validateCustomDataDir(spec.path, { currentDir: cur, copyData, platform });
    if (!v.ok) return { ok: false, error: v.error };
    target = v.dir;
  }

  const needRestart = !samePath(target, cur, platform);

  // 真实路径（realpath 解 junction/symlink 别名）防线：仅在真正跨目录且复制（needRestart && copyData）时拒绝同/父子 canonical；
  // needRestart=false 属原地同步/清除指针（不做任何复制），允许直接走下方早退分支（兼容 HEADLESS resetDefaultDir===currentDir 复位指针）。
  if (needRestart && copyData) {
    const curCanon = realPathForCompare(cur, fsImpl);
    const targetCanon = realPathForCompare(target, fsImpl);
    if (samePath(targetCanon, curCanon, platform) || isSubdirOf(targetCanon, curCanon) || isSubdirOf(curCanon, targetCanon)) {
      return { ok: false, error: '目标目录与当前数据目录真实路径相同或互为父子目录（含 junction/符号链接别名），已拒绝复制切换以避免自复制' };
    }
  }

  // 当前已在目标目录：只同步持久化指针，无需复制或重启
  if (!needRestart) {
    try { await writeDataLocationPointer(pointerFile, isReset ? '' : target); }
    catch (e) { return { ok: false, error: '写入数据目录配置失败：' + String(e && e.message || e) }; }
    return { ok: true, unchanged: true, needRestart: false, restarting: false, dir: cur, copied: [], skipped: [] };
  }

  // 1. 目标目录创建与写权限探测
  let probe = '';
  try {
    fsImpl.mkdirSync(target, { recursive: true });
    probe = path.join(target, '.lsm-write-probe-' + process.pid + '-' + Date.now());
    fsImpl.writeFileSync(probe, 'ok', { flag: 'wx' });
    fsImpl.unlinkSync(probe);
    probe = '';
  } catch (e) {
    if (probe) { try { fsImpl.unlinkSync(probe); } catch {} }
    return { ok: false, error: '目标数据目录不可创建或不可写：' + String(e && e.message || e) };
  }

  // 2. 复制模式：先把当前内存库立即落盘再复制白名单应用数据（全部白名单项 fail-closed）
  const copied = [], skipped = [];
  if (copyData) {
    if (typeof saveDb === 'function') {
      try {
        const sr = await Promise.resolve(saveDb(true));
        if (sr && sr.ok === false) throw new Error(sr.error || 'saveDb failed');
      } catch (e) {
        return { ok: false, error: '保存当前数据失败，已取消切换（原目录未改动）：' + String(e && e.message || e), skipped: [] };
      }
    }
    for (const f of APP_DATA_FILES) {
      const src = path.join(cur, f);
      if (!fsImpl.existsSync(src)) continue;
      try {
        fsImpl.copyFileSync(src, path.join(target, f));
        if (f === 'data.json') {
          const readFn = typeof fsImpl.readFileSync === 'function' ? fsImpl.readFileSync.bind(fsImpl) : fs.readFileSync;
          const parsed = JSON.parse(readFn(path.join(target, f), 'utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('目标 data.json 不是有效 JSON 对象');
        }
        copied.push(f);
      } catch (e) {
        return { ok: false, error: '复制数据项 ' + f + ' 失败，已取消切换（原目录未改动）：' + String(e && e.message || e), copied, skipped };
      }
    }
    for (const d of APP_DATA_DIRS) {
      const src = path.join(cur, d);
      if (!fsImpl.existsSync(src)) continue;
      try {
        fsImpl.cpSync(src, path.join(target, d), { recursive: true, force: true });
        copied.push(d + '/');
      } catch (e) {
        skipped.push({ item: d + '/', error: String(e && e.code || e && e.message || e) });
        return { ok: false, error: '复制数据项 ' + d + '/ 失败，已取消切换（原目录未改动）：' + String(e && e.message || e), copied, skipped };
      }
    }
  }

  // 3. 写指针前最终目标落盘（仅 copyData:true 时执行；copyData:false 表示用户明确不复制数据，绝不写库或覆盖目标已有 data.json）
  if (copyData) {
    try {
      if (typeof beforeFinalFlush === 'function') {
        try { beforeFinalFlush(target); } catch {}
      }
      if (typeof writeDbToDir === 'function') {
        const wr = await writeDbToDir(target);
        if (wr && wr.ok === false) throw new Error(wr.error || 'writeDbToDir failed');
      }
      const targetJson = path.join(target, 'data.json');
      if (typeof getRunningIds === 'function' && fsImpl.existsSync(targetJson)) {
        const readFn = typeof fsImpl.readFileSync === 'function' ? fsImpl.readFileSync.bind(fsImpl) : fs.readFileSync;
        const writeFn = typeof fsImpl.writeFileSync === 'function' ? fsImpl.writeFileSync.bind(fsImpl) : fs.writeFileSync;
        const renameFn = typeof fsImpl.renameSync === 'function' ? fsImpl.renameSync.bind(fsImpl) : fs.renameSync;
        const doc = JSON.parse(readFn(targetJson, 'utf8'));
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('目标 data.json 内容不是有效 JSON 对象');
        const rawIds = getRunningIds();
        doc.lastRunning = Array.from(new Set((Array.isArray(rawIds) ? rawIds : []).map(String)));
        const tmpFile = targetJson + '.switch-tmp';
        try {
          writeFn(tmpFile, JSON.stringify(doc, null, 2), 'utf8');
          renameFn(tmpFile, targetJson);
        } catch (e) {
          try { if (fsImpl.existsSync(tmpFile)) fsImpl.unlinkSync(tmpFile); } catch {}
          throw e;
        }
      }
    } catch (e) {
      return { ok: false, error: '写入目标目录最终数据失败，已取消切换（原目录未改动）：' + String(e && e.message || e), copied, skipped };
    }
  }

  // 4. 原子写指针（reset 清除指针）——必须在调度重启之前完成
  try { await writeDataLocationPointer(pointerFile, isReset ? '' : target); }
  catch (e) { return { ok: false, error: '写入数据目录指针失败，未执行重启（原目录仍在使用）：' + String(e && e.message || e), copied, skipped }; }

  const restarting = needRestart && spec.restart !== false && typeof scheduleRelaunch === 'function';
  if (restarting) scheduleRelaunch();
  return { ok: true, unchanged: false, needRestart, restarting, dir: target, mode: isReset ? 'reset' : 'custom', copied, skipped };
}

/** [N209-A] 启动数据目录创建 + 可写预检 + setPath 应用（fs/setPath 全注入纯函数式）：不可写/不可建时回退系统默认并同步修正 mode/source */
function applyStartupDataDirSelection({ startup, systemDefaultDir, currentUserDataDir, mkdirFn, accessFn, setPathFn, platform = process.platform } = {}) {
  try {
    if (!startup || !startup.dir) throw new Error('启动数据目录为空');
    mkdirFn(startup.dir);
    if (typeof accessFn === 'function') accessFn(startup.dir);
    const targetAbs = path.resolve(startup.dir);
    if (!samePath(targetAbs, currentUserDataDir, platform)) setPathFn(targetAbs);
    return {
      effectiveDir: targetAbs, mode: startup.mode, source: startup.source,
      warning: startup.warning || '', fellBack: false,
    };
  } catch (e) {
    try { mkdirFn(systemDefaultDir); } catch {}
    try { setPathFn(path.resolve(systemDefaultDir)); } catch {}
    try { if (typeof accessFn === 'function') accessFn(systemDefaultDir); } catch {}
    return {
      effectiveDir: path.resolve(systemDefaultDir), mode: 'default', source: 'fallback',
      warning: '数据目录不可用，已回退系统默认位置：' + String((e && e.message) || e), fellBack: true,
    };
  }
}

module.exports = {
  POINTER_FILE_NAME, APP_DATA_FILES, APP_DATA_DIRS, applyStartupDataDirSelection,
  stripQuotes, samePath, isSubdirOf, validateCustomDataDir,
  isPortableDataApplicable, portableDataDefaultDir, parseCliDataDir,
  resolveStartupUserData, computePortableProtection,
  writeDataLocationPointer, applyDataDirChange,
};
