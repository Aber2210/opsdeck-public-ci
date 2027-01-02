'use strict';
/** [N168] 便携 zip 外部更新计划与文件替换/回滚核心（零 Electron 依赖，纯文件操作可单测） */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { extractZipArchive } = require('./update-downloader-lib.js');

function normRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
}

/** 判断相对路径是否命中保护清单（自身或子路径均视为受保护，不被替换覆盖） */
function isProtectedPath(relPath, preservePaths = []) {
  const r = normRel(relPath);
  if (!r) return false;
  for (const raw of preservePaths || []) {
    const p = normRel(raw);
    if (p && (r === p || r.startsWith(p + '/'))) return true;
  }
  return false;
}

/* [N209-CR03] 清理拉起桌面应用的环境变量：helper 自身以 ELECTRON_RUN_AS_NODE=1 运行，若透传给被拉起的新应用，
   Electron 会进入纯 Node 模式（打包应用 args=[] 时约 0.5s 即 exit 0 秒退）。大小写不敏感全剥离。 */
function cleanRelaunchEnv(baseEnv = process.env) {
  const env = Object.assign({}, baseEnv || {});
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === 'electron_run_as_node') delete env[k];
  }
  return env;
}

function createUpdatePlan(opts = {}) {
  if (!opts.zipPath || !opts.installDir) throw new Error('createUpdatePlan 缺少 zipPath 或 installDir');
  return {
    zipPath: String(opts.zipPath),
    installDir: String(opts.installDir),
    parentPid: Number(opts.parentPid) || 0,
    stagingDir: String(opts.stagingDir || path.join(path.dirname(opts.installDir), '.lsm-update-staging-' + Date.now())),
    backupDir: String(opts.backupDir || path.join(path.dirname(opts.installDir), '.lsm-update-backup-' + Date.now())),
    preservePaths: Array.isArray(opts.preservePaths) ? opts.preservePaths.map(String) : [],
    relaunch: opts.relaunch ? { command: String(opts.relaunch.command || ''), args: Array.isArray(opts.relaunch.args) ? opts.relaunch.args.map(String) : [] } : null,
    relaunchSync: !!opts.relaunchSync,
    resultFile: opts.resultFile ? String(opts.resultFile) : '',
    timeoutMs: Number(opts.timeoutMs) || 30000,
    tarCommand: opts.tarCommand || '',
    unzipCommand: opts.unzipCommand || '',
  };
}

function listRelativeEntries(rootDir, fsMod = fs) {
  const out = [];
  function walk(cur, rel) {
    for (const ent of fsMod.readdirSync(cur, { withFileTypes: true })) {
      const r = rel ? rel + '/' + ent.name : ent.name;
      out.push(r);
      if (ent.isDirectory()) walk(path.join(cur, ent.name), r);
    }
  }
  walk(rootDir, '');
  return out.sort();
}

/* 同步有界休眠（供同步 copyFileSync 重试给句柄释放留时间；测试注入 sleepFn 时零真实等待） */
function sleepSyncDefault(ms) {
  if (!(ms > 0)) return;
  const ia = new Int32Array(new globalThis.SharedArrayBuffer(4));
  globalThis.Atomics.wait(ia, 0, 0, ms);
}

function copyEntry(srcRoot, dstRoot, rel, fsMod = fs, copyRetry = {}) {
  const from = path.join(srcRoot, ...rel.split('/'));
  const to = path.join(dstRoot, ...rel.split('/'));
  /* [N205] 按 listRelativeEntries 枚举项逐条复制（目录只建目录、文件 copyFileSync），避免对父目录 cpSync(recursive)
     绕过位于其子路径上的 preservePaths 保护项；listRelativeEntries 已包含全部子文件/子目录故整树复制结果不变。 */
  /* [N209-NOASAR] .asar 在真实磁盘上恒为归档文件；双保险防止 Electron asar fs 把 statSync 伪报为目录而误走 mkdir */
  if (!/\.asar$/i.test(rel) && fsMod.statSync(from).isDirectory()) {
    fsMod.mkdirSync(to, { recursive: true });
    return;
  }
  fsMod.mkdirSync(path.dirname(to), { recursive: true });
  /* [N209-COPY-RETRY] 仅对 EBUSY/EPERM 瞬时文件占用做有界重试；非锁错误（磁盘满/权限策略硬失败等）立即抛出交回滚，不掩盖故障 */
  const maxAttempts = Math.max(1, Number(copyRetry.maxAttempts) || 20);
  const sleepMs = copyRetry.sleepMs !== undefined ? Number(copyRetry.sleepMs) : 500;
  const doSleep = typeof copyRetry.sleepFn === 'function' ? copyRetry.sleepFn : sleepSyncDefault;
  for (let attempt = 1; ; attempt++) {
    try { fsMod.copyFileSync(from, to); return; }
    catch (e) {
      const code = e && e.code;
      if ((code !== 'EBUSY' && code !== 'EPERM') || attempt >= maxAttempts) throw e;
      doSleep(sleepMs);
    }
  }
}

/**
 * 将 stagedDir 内容覆盖到 installDir（跳过 preservePaths），先备份原 installDir 到 backupDir；
 * 复制中途发生任何异常自动从 backupDir 回滚原文件。返回 { ok, rolledBack, error?, backupDir }。
 * [N208-B3] rolledBack 真实反映回滚是否完整恢复（回滚失败为 false，调用方据此禁止拉起半新半旧目录）；
 * opts.fsMod 仅用于单测故障注入，生产默认 fs。
 */
function applyStagedTree(stagedDir, installDir, backupDir, opts = {}) {
  const fsMod = opts.fsMod || fs;
  const preservePaths = opts.preservePaths || [];
  const hooks = opts.hooks || {};
  const stagedEntries = listRelativeEntries(stagedDir, fsMod);
  const copyRetryOpts = opts.copyRetry || {};
  /* [N205] 受保护项既不替换也不备份：避免把体积庞大的便携数据目录拷入备份，以及保护目录内含 backupDir 时自拷贝递归 */
  const origEntries = (fsMod.existsSync(installDir) ? listRelativeEntries(installDir, fsMod) : []).filter(rel => !isProtectedPath(rel, preservePaths));

  try {
    fsMod.rmSync(backupDir, { recursive: true, force: true });
    fsMod.mkdirSync(backupDir, { recursive: true });
    for (const rel of origEntries) copyEntry(installDir, backupDir, rel, fsMod, copyRetryOpts);
  } catch (e) {
    return { ok: false, rolledBack: false, error: '备份当前目录失败（未执行替换）：' + (e.message || e), backupDir };
  }

  try {
    for (const rel of stagedEntries) {
      if (isProtectedPath(rel, preservePaths)) continue;
      if (hooks.onBeforeCopy) hooks.onBeforeCopy(rel);
      copyEntry(stagedDir, installDir, rel, fsMod, copyRetryOpts);
    }
    return { ok: true, rolledBack: false, backupDir };
  } catch (e) {
    let restoreFailed = false;
    let restoreErr = '';
    try {
      /* [N199] 回滚先清除本次已复制的新增文件/目录（不在原快照中），再恢复被覆盖的原文件 */
      const origSet = new Set(origEntries);
      const byDepth = [...stagedEntries].sort((a, b) => b.split('/').length - a.split('/').length);
      for (const rel of byDepth) {
        if (origSet.has(rel) || isProtectedPath(rel, preservePaths)) continue;
        try { fsMod.rmSync(path.join(installDir, ...rel.split('/')), { recursive: true, force: true }); } catch {}
      }
      for (const rel of origEntries) {
        if (isProtectedPath(rel, preservePaths)) continue;
        copyEntry(backupDir, installDir, rel, fsMod, copyRetryOpts);
      }
    } catch (re) { restoreFailed = true; restoreErr = '；回滚异常：' + (re.message || re); }
    const msg = restoreFailed
      ? '替换更新失败且回滚未完成（目录可能半新半旧）：' + (e.message || e) + restoreErr
      : '替换更新失败已回滚：' + (e.message || e);
    return { ok: false, rolledBack: !restoreFailed, error: msg, backupDir };
  }
}

function resolveStagedRoot(stagingDir, exeName = '') {
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
  if (entries.length === 1 && entries[0].isDirectory()) {
    const inner = path.join(stagingDir, entries[0].name);
    const innerItems = fs.readdirSync(inner);
    const hasExe = innerItems.some(n => /\.exe$/i.test(n) && !/uninstall/i.test(n));
    if (innerItems.includes('package.json') || (exeName && innerItems.includes(exeName)) || hasExe) return inner;
  }
  return stagingDir;
}

/** 供外部 helper 调用的完整计划执行（解压→根目录哨兵校验→备份→替换/回滚→拉起新进程→写 resultFile）；保持同步返回契约 */
function executeUpdatePlan(plan, opts = {}) {
  const fsMod = opts.fsMod || fs;
  const writeResult = obj => {
    if (plan.resultFile) {
      try { fs.mkdirSync(path.dirname(plan.resultFile), { recursive: true }); fs.writeFileSync(plan.resultFile, JSON.stringify(obj, null, 2), 'utf8'); } catch {}
    }
  };
  const cleanupStaging = () => {
    try {
      if (plan.stagingDir && plan.installDir && path.resolve(plan.stagingDir) !== path.resolve(plan.installDir)) {
        fs.rmSync(plan.stagingDir, { recursive: true, force: true });
      }
    } catch {}
  };
  let relaunchDone = false;
  const runRelaunch = () => {
    if (!plan.relaunch || !plan.relaunch.command) return 0;
    const cmd = String(plan.relaunch.command);
    if ((path.isAbsolute(cmd) || /[\\/]/.test(cmd)) && !fs.existsSync(cmd)) {
      throw new Error('拉起目标路径不存在：' + cmd);
    }
    const relaunchEnv = cleanRelaunchEnv(process.env);
    if (plan.relaunchSync) {
      const r = cp.spawnSync(cmd, plan.relaunch.args || [], { stdio: 'ignore', windowsHide: true, timeout: 15000, env: relaunchEnv });
      if (r.error) throw r.error;
      relaunchDone = true;
      return 0;
    }
    /* windowsHide:true 避免桌面应用更新后闪现控制台窗口；立即挂 error 监听防 uv_spawn 异步失败 uncaughtException 崩 helper */
    /* [N209-CR03] 显式剥离 helper 自身的 ELECTRON_RUN_AS_NODE，防被拉起的桌面应用以纯 Node 模式秒退 */
    const child = cp.spawn(cmd, plan.relaunch.args || [], { detached: true, stdio: 'ignore', windowsHide: true, env: relaunchEnv });
    child.on('error', err => {
      const msg = String((err && err.message) || err);
      writeResult({ ok: false, stage: 'relaunch', rolledBack: false, relaunchError: msg, error: '拉起新进程失败：' + msg });
    });
    try { child.unref(); } catch (_) {}
    relaunchDone = true;
    return child.pid || 0;
  };
  const failWithRecovery = out => {
    cleanupStaging();
    if (!relaunchDone && out.stage !== 'relaunch' && !(out.stage === 'apply' && out.rolledBack === false)) {
      /* [N199] 父应用已退出场景：解压/校验/替换失败且已回滚时必须把旧应用拉起；回滚失败（半新半旧目录）绝不自动拉起 */
      try { out.relaunchPid = runRelaunch(); } catch (re) { out.relaunchError = String((re && re.message) || re); }
    }
    writeResult(out);
    return out;
  };
  try {
    fs.rmSync(plan.stagingDir, { recursive: true, force: true });
    fs.mkdirSync(plan.stagingDir, { recursive: true });
    const ex = extractZipArchive(plan.zipPath, plan.stagingDir, { tarCommand: plan.tarCommand, unzipCommand: plan.unzipCommand });
    if (!ex.ok) return failWithRecovery({ ok: false, stage: 'extract', rolledBack: false, error: ex.error });
    const srcRoot = resolveStagedRoot(plan.stagingDir, plan.exeName || '');
    /* [N208-B3] verify-root 哨兵：防止把普通文档 zip / 错误包覆盖进安装目录。
       主可执行文件（.exe 非 uninstall）或 package.json 存在即认可；兼容无 exe/package.json 但包含计划显式拉起入口脚本的工程测试包。 */
    const rootItems = fsMod.readdirSync(srcRoot);
    const hasExe = rootItems.some(n => /\.exe$/i.test(n) && !/uninstall/i.test(n) && fsMod.statSync(path.join(srcRoot, n)).isFile())
      || !!(plan.exeName && rootItems.includes(plan.exeName));
    const hasPkg = rootItems.includes('package.json');
    const instAbs = path.resolve(plan.installDir || '');
    const relaunchEntryOk = !!(plan.relaunch && Array.isArray(plan.relaunch.args) && plan.relaunch.args.some(arg => {
      const rel = path.relative(instAbs, path.resolve(String(arg)));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
      try { return fsMod.statSync(path.join(srcRoot, rel)).isFile(); } catch (_) { return false; }
    }));
    if ((plan.exeName || plan.requireExe === true) && !hasExe) {
      return failWithRecovery({ ok: false, stage: 'verify-root', rolledBack: false, error: '解压包未包含指定可执行主程序（疑似错误 zip）' });
    }
    if (!hasExe && !hasPkg && !relaunchEntryOk) {
      return failWithRecovery({ ok: false, stage: 'verify-root', rolledBack: false, error: '解压包未包含可执行主程序（疑似错误 zip）' });
    }
    const applied = applyStagedTree(srcRoot, plan.installDir, plan.backupDir, { preservePaths: plan.preservePaths || [], fsMod });
    if (!applied.ok) return failWithRecovery({ ok: false, stage: 'apply', rolledBack: applied.rolledBack, error: applied.error });

    let relaunchPid = 0;
    if (plan.relaunch && plan.relaunch.command) {
      try { relaunchPid = runRelaunch(); } catch (e) {
        return failWithRecovery({ ok: false, stage: 'relaunch', rolledBack: false, error: '已替换文件但拉起新进程失败：' + (e.message || e) });
      }
    }
    const out = { ok: true, stage: 'done', rolledBack: false, backupDir: plan.backupDir, installDir: plan.installDir, relaunchPid };
    cleanupStaging();
    writeResult(out);
    return out;
  } catch (e) {
    return failWithRecovery({ ok: false, stage: 'exception', rolledBack: false, error: String((e && e.message) || e) });
  }
}

/* [N209-PS-B64] 解码 PowerShell [Console]::Write(Base64(UTF-8 JSON)) 输出——纯 ASCII 传输不受系统 OEM 代码页（GBK/CP1252）影响，中文路径不丢字节 */
function decodePsJsonBase64(b64Text) {
  try {
    const b64 = String(b64Text || '').replace(/\s+/g, '');
    if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return [];
    const txt = Buffer.from(b64, 'base64').toString('utf8').trim();
    if (!txt) return [];
    const j = JSON.parse(txt);
    if (Array.isArray(j)) return j;
    return j && typeof j === 'object' ? [j] : [];
  } catch { return []; }
}

module.exports = { createUpdatePlan, applyStagedTree, isProtectedPath, listRelativeEntries, executeUpdatePlan, resolveStagedRoot, cleanRelaunchEnv, decodePsJsonBase64 };
