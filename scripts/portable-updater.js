#!/usr/bin/env node
'use strict';
/* [N209-NOASAR] Electron 即便在 ELECTRON_RUN_AS_NODE=1 下仍启用 asar fs 补丁（会把磁盘上的 *.asar 文件 statSync 成目录导致 mkdir EEXIST）；
   helper 仅操作 app.asar.unpacked 与真实安装目录路径，关闭 asar fs 拦截以面对真实文件系统。 */
process.noAsar = true;
/**
 * [N168] 便携 zip 外部更新助手脚本（独立进程运行：Node 或 ELECTRON_RUN_AS_NODE=1 的 Electron 二进制）
 *
 * 用法：portable-updater.js <plan.json>
 * 为什么必须有独立进程：运行中的 Windows 程序 exe / DLL 被 OS 锁定不能直接覆盖自身；
 * 由外部 helper 等待原应用 PID 退出并释放句柄后，解压已验哈希的 zip、备份旧文件、覆盖替换（跳过受保护路径）、失败自动回滚、拉起新 exe。
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { executeUpdatePlan, decodePsJsonBase64 } = require('./portable-update-plan-lib.js');

function sleepSync(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/** 判断 PID 是否存活（Windows 用 tasklist CSV 按数字 PID 精确匹配，不依赖系统语言文案；其它平台用 signal 0 探活） */
function isPidAlive(pid) {
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return false;
  if (process.platform === 'win32') {
    try {
      const r = cp.spawnSync('tasklist', ['/FI', `PID eq ${p}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
      const out = String(r.stdout || '');
      const re = new RegExp(`^"[^"]*","${p}"`, 'm');
      return re.test(out);
    } catch { return false; }
  }
  try { process.kill(p, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

async function main(argv = process.argv.slice(2)) {
  const planPath = argv[0];
  if (!planPath || !fs.existsSync(planPath)) {
    console.error('用法: portable-updater.js <plan.json>（计划文件须存在）');
    return 2;
  }
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const timeoutMs = Number(plan.timeoutMs) || 30000;
  const deadline = Date.now() + timeoutMs;

  while (plan.parentPid && isPidAlive(plan.parentPid)) {
    if (Date.now() > deadline) {
      if (plan.resultFile) fs.writeFileSync(plan.resultFile, JSON.stringify({ ok: false, stage: 'wait-exit', error: '等待原进程退出超时' }), 'utf8');
      console.error('等待原进程退出超时');
      return 3;
    }
    await new Promise(r => setTimeout(r, 200));
  }

  await new Promise(r => setTimeout(r, 400));
  /* [N209-CRASHPAD] 主进程退出后清理同一 installDir 目标 exe 的残留子进程（典型 Crashpad handler 会驻留 50s+ 锁住 OpsDeck.exe） */
  try {
    const targetExe = (plan.relaunch && plan.relaunch.command) ? path.resolve(String(plan.relaunch.command)) : '';
    const instAbs = plan.installDir ? path.resolve(String(plan.installDir)).toLowerCase() + path.sep.toLowerCase() : '';
    if (targetExe && instAbs && targetExe.toLowerCase().startsWith(instAbs)) {
      const cr = terminateRemainingAppProcesses(targetExe);
      if (cr.killedPids && cr.killedPids.length) console.log('[portable-updater] 已清理锁定旧 exe 的残留实例 PID：' + cr.killedPids.join(','));
    }
  } catch (e) {
    console.error('[portable-updater] 残留实例清理告警（非致命，后续替换仍有重试兜底）：', String((e && e.message) || e));
  }
  const result = executeUpdatePlan(plan);
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  main().then(code => process.exit(code)).catch(e => { console.error(e); process.exit(1); });
}

function normExeKey(p) {
  return String(p || '').replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** [N209-CRASHPAD] Electron crashpad-handler / 残留子进程与主程序共用同一 exe 映像，app.quit() 主进程退出后仍可持续锁定 OpsDeck.exe 数十秒。
 *  仅当路径精确等于被替换 installDir 内的目标 exe 且非自身 PID 时清理残留实例，绝不触碰其它目录同名程序或外部 helper。 */
function terminateRemainingAppProcesses(targetExePath, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return { ok: true, killedPids: [], remaining: [], skipped: true };
  const targetKey = normExeKey(targetExePath);
  const selfPid = Number(opts.selfPid) || process.pid;
  const spawnSyncFn = opts.spawnSyncFn || ((...a) => cp.spawnSync(...a));
  const killFn = opts.killFn || (pid => { process.kill(pid, 'SIGKILL'); });
  const sleepSyncFn = opts.sleepSyncFn || sleepSync;
  const collect = () => {
    /* 输出 UTF-8 Base64 纯 ASCII，避免中文路径在系统代码页下解码成乱码导致漏匹配 */
    const ps = "$ErrorActionPreference='SilentlyContinue'; $items = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | Select-Object ProcessId,ExecutablePath); $s = ConvertTo-Json -InputObject $items -Compress -Depth 3; [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)))";
    const r = spawnSyncFn('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    const arr = decodePsJsonBase64(r && r.stdout);
    return arr.filter(x => x && Number(x.ProcessId) > 0 && Number(x.ProcessId) !== selfPid && normExeKey(x.ExecutablePath) === targetKey).map(x => Number(x.ProcessId));
  };
  if (!targetKey) return { ok: true, killedPids: [], remaining: [] };
  let remaining = collect();
  const killedPids = [];
  for (const pid of remaining) {
    try { killFn(pid); killedPids.push(pid); } catch {}
  }
  const deadline = Date.now() + (Number(opts.maxWaitMs) >= 0 ? Number(opts.maxWaitMs) : 15000);
  while (remaining.length && Date.now() < deadline) {
    sleepSyncFn(300);
    remaining = collect();
  }
  return { ok: remaining.length === 0, killedPids, remaining };
}

module.exports = { isPidAlive, main, sleepSync, terminateRemainingAppProcesses };
