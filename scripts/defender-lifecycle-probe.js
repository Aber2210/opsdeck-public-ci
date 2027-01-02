/** [N210-D] 杀软（尤其 GitHub 干净 VM 默认开启的 Windows Defender）环境下真实应用生命周期探针：
 *  通过 Playwright 驱动真实 Electron/OpsDeck 窗口，连续两轮创建并启动 3 个真实 node 子进程服务再经 IPC 停止，
 *  用 Win32_Process 按唯一 token 精确核对子进程存活数归零、IPC 返回带布尔 ok、Defender 威胁检测数无新增。
 *  纯函数 evaluateDefenderProbeResult 负责 fail-closed 门禁（默认强制要求 Defender 实时防护开启；
 *  本机被动模式自检可显式 --no-require-rtp 只验证流程机制，并在报告中如实记录 defenderRtpActive=false）。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function evaluateDefenderProbeResult(data = {}, opts = {}) {
  const requireRtp = (opts && opts.requireDefenderActive !== undefined) ? !!opts.requireDefenderActive : true;
  const minExp = (opts && opts.minExpectedLifecycle != null) ? Number(opts.minExpectedLifecycle) : 6;
  const reasons = [];
  if (data.appLaunched !== true) reasons.push('app launch failed');
  if (!(Number.isFinite(Number(data.servicesLaunched)) && Number(data.servicesLaunched) >= minExp)) reasons.push(`lifecycle launched count ${data.servicesLaunched} below expected ${minExp}`);
  if (!(Number.isFinite(Number(data.servicesStopped)) && Number(data.servicesStopped) >= minExp)) reasons.push(`lifecycle stopped count ${data.servicesStopped} below expected ${minExp}`);
  if (data.stopEnvelopeOk !== true) reasons.push('stop IPC envelope ok field invalid');
  if (data.stopExitedConfirmedCount !== undefined && !(Number.isFinite(Number(data.stopExitedConfirmedCount)) && Number(data.stopExitedConfirmedCount) >= minExp)) reasons.push(`stopExitedConfirmedCount ${data.stopExitedConfirmedCount} below expected ${minExp}`);
  if (data.survivingChildProcesses !== 0) reasons.push(`surviving child processes after stop: ${data.survivingChildProcesses}`);
  if (!(typeof data.newDefenderThreats === 'number' && Number.isFinite(data.newDefenderThreats) && data.newDefenderThreats === 0)) reasons.push(`Defender threat detections non-zero or unknown (fail-closed): ${data.newDefenderThreats}`);
  if (data.peakConcurrentChildren !== undefined && !(Number.isFinite(Number(data.peakConcurrentChildren)) && Number(data.peakConcurrentChildren) >= 3)) reasons.push(`peakConcurrentChildren below 3: ${data.peakConcurrentChildren}`);
  if (Array.isArray(data.errors) && data.errors.length > 0) reasons.push(`probe recorded runtime errors (${data.errors.length}): ${String(data.errors[0]).slice(0, 120)}`);
  if (requireRtp && data.defenderRtpActive !== true) reasons.push('Defender real-time protection is not active (fail-closed for clean VM AV test)');
  return { ok: reasons.length === 0, reasons };
}

function parseProbeArgs(argv = []) {
  const out = { requireDefenderActive: true };
  const takes = new Set(['--exe', '--app', '--out', '--workdir']);
  const arr = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < arr.length; i++) {
    const a = String(arr[i]);
    if (a === '--no-require-rtp') { out.requireDefenderActive = false; continue; }
    if (!takes.has(a)) throw new Error(`unknown arg: ${a}`);
    if (i + 1 >= arr.length) throw new Error(`missing value for ${a}`);
    const v = String(arr[++i]);
    if (a === '--exe') out.exe = v;
    else if (a === '--app') out.app = v;
    else if (a === '--out') out.out = v;
    else if (a === '--workdir') out.workDir = v;
  }
  if (!out.exe) throw new Error('--exe is required (path to Electron or OpsDeck.exe)');
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function runPsJson(scriptBody, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    /* EAP=Stop 使非终止 WMI/Defender 错误转为非零退出 fail-closed；空数组管道结果为 $null 时显式写 JSON 'null' 防 GetBytes($null) 抛错 */
    const ps = `$ErrorActionPreference = 'Stop'; $__r = (& { ${scriptBody} }); $s = ConvertTo-Json -Compress -InputObject $__r; if ($null -eq $s) { $s = 'null' } [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)))`;
    const c = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', ps], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', done = false;
    const finish = (val, isErr) => {
      if (done) return;
      done = true;
      clearTimeout(to);
      if (isErr) reject(new Error(err || 'powershell failed'));
      else resolve(val);
    };
    const to = setTimeout(() => { try { c.kill(); } catch {} finish(null, true); }, timeoutMs);
    c.stdout.on('data', d => { out += d.toString('utf8'); });
    c.stderr.on('data', d => { err += d.toString('utf8'); });
    c.on('error', e => finish(null, e));
    c.on('close', code => {
      if (code !== 0) { finish(new Error(`powershell exit code ${code}: ${err.slice(0, 200)}`), true); return; }
      try {
        const t = out.trim();
        const j = t ? JSON.parse(Buffer.from(t.replace(/\s+/g, ''), 'base64').toString('utf8')) : null;
        finish(j, false);
      } catch (e) { finish(e, true); }
    });
  });
}

async function queryChildPids(baseToken) {
  const safe = String(baseToken).replace(/[^A-Za-z0-9]/g, '');
  const rows = await runPsJson(`@(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${safe}') -and $_.ProcessId -ne $PID } | ForEach-Object { [int]$_.ProcessId })`);
  if (rows == null) return [];
  return (Array.isArray(rows) ? rows : [rows]).map(Number).filter(n => Number.isInteger(n) && n > 0);
}

async function queryDefenderState() {
  const o = await runPsJson(`$s = Get-MpComputerStatus; [pscustomobject]@{ AntivirusEnabled = [bool]$s.AntivirusEnabled; RealTimeProtectionEnabled = [bool]$s.RealTimeProtectionEnabled; Signature = [string]$s.AntivirusSignatureVersion }`);
  return o && typeof o === 'object' && !Array.isArray(o) ? o : { AntivirusEnabled: false, RealTimeProtectionEnabled: false, Signature: null };
}

async function queryThreatCount() {
  const n = await runPsJson(`@(Get-MpThreatDetection -ErrorAction Stop).Count`);
  return (typeof n === 'number' && Number.isFinite(n)) ? n : undefined;   /* 非有限数值如实返回 undefined 供门禁 fail-closed */
}

async function runProbe(opts = {}) {
  const exe = opts.exe;
  const appArg = opts.app || '';
  const workDir = opts.workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'avprobe-'));
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(workDir, 'appdata'), { recursive: true });
  const outPath = opts.out || path.join(workDir, 'defender-lifecycle-probe.json');
  const requireDefenderActive = opts.requireDefenderActive !== undefined ? !!opts.requireDefenderActive : true;

  const baseToken = 'avsoaktok' + process.pid + Date.now();
  const childScript = path.join(workDir, 'probe-child.js');
  fs.writeFileSync(childScript, [
    'setInterval(() => { try { process.stdout.write("alive\\n"); } catch {} }, 500);',
  ].join('\n'), 'utf8');
  if (childScript.includes(' ')) throw new Error('workDir path contains spaces (use space-free temp workdir): ' + childScript);

  const defBefore = await queryDefenderState().catch(() => ({ AntivirusEnabled: false, RealTimeProtectionEnabled: false }));
  const threatsBefore = await queryThreatCount().catch(() => null);

  const { _electron } = require('@playwright/test');
  let app = null;
  let appLaunched = false;
  let servicesLaunched = 0, servicesStopped = 0, stopEnvelopeOk = true, stopExitedConfirmedCount = 0;
  let peakConcurrentChildren = 0, survivingAfterCycles = 0;
  const errors = [];

  try {
    const env = { ...process.env, LSM_E2E: '1', APPDATA: path.join(workDir, 'appdata'), ELECTRON_DISABLE_SANDBOX: '1' };
    app = await _electron.launch({ executablePath: exe, args: appArg ? [appArg] : [], env, timeout: 60000 });
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await sleep(1800);
    appLaunched = true;

    // 创建 3 个服务（直接调真实 globalThis.api，不经 UI 弹窗）
    const ids = await win.evaluate(async ({ workDir, baseToken }) => {
      const created = [];
      for (let i = 0; i < 3; i++) {
        const r = await globalThis.api.saveService({
          name: 'av-probe-svc-' + i + '-' + baseToken.slice(-4),
          path: workDir, type: 'generic', host: 'local',
          commands: [{ id: 'c' + i, label: 'hold', cmd: 'node ' + workDir + '/probe-child.js ' + baseToken + '_' + i, enabled: true, exec: 'and', cmdType: 'generic' }],
          health: { type: 'none' }, autoRestart: { enabled: false }, env: [],
        });
        if (r && r.ok && r.service && r.service.id) created.push(r.service.id);
        else if (r && r.id) created.push(r.id);
      }
      return created;
    }, { workDir: workDir.replace(/\\/g, '/'), baseToken });

    // 若创建返回未带 id，从 getData 按名称补查
    let serviceIds = ids;
    if (serviceIds.length < 3) {
      serviceIds = await win.evaluate(async () => {
        const d = await globalThis.api.getData();
        return (d.services || []).filter(s => String(s.name || '').startsWith('av-probe-svc-')).map(s => s.id);
      });
    }

    for (let cycle = 0; cycle < 2; cycle++) {
      const lr = await win.evaluate(async ids2 => {
        const arr = [];
        for (const id of ids2) arr.push(await globalThis.api.launchService(id, undefined, undefined, false));
        return arr;
      }, serviceIds);
      const okLaunchCount = lr.filter(r => r && r.ok === true).length;
      servicesLaunched += okLaunchCount;
      if (okLaunchCount < serviceIds.length) errors.push(`cycle ${cycle} launched ${okLaunchCount}/${serviceIds.length}`);

      // 轮询 OS 进程表中本 token 子进程达到 3
      for (let i = 0; i < 80; i++) {
        const pids = await queryChildPids(baseToken);
        if (pids.length > peakConcurrentChildren) peakConcurrentChildren = pids.length;
        if (pids.length >= 3) break;
        await sleep(150);
      }
      await sleep(400);

      const sr = await win.evaluate(async ids2 => {
        const arr = [];
        for (const id of ids2) arr.push(await globalThis.api.stopService(id));
        return arr;
      }, serviceIds);
      for (const r of sr) {
        if (!r || typeof r.ok !== 'boolean') stopEnvelopeOk = false;
        if (r && r.ok === true) servicesStopped++;
        if (r && r.exited === true) stopExitedConfirmedCount++;
      }
      // 轮询 OS 进程表直到残留归零（最多 10s）
      let left = [];
      for (let i = 0; i < 70; i++) {
        left = await queryChildPids(baseToken);
        if (left.length === 0) break;
        await sleep(150);
      }
      survivingAfterCycles += left.length;
      if (left.length) errors.push(`cycle ${cycle} surviving children ${JSON.stringify(left)}`);
    }

    await sleep(800);
    const finalLeft = await queryChildPids(baseToken);
    const finalSurviving = Math.max(survivingAfterCycles, finalLeft.length);

    const defAfter = await queryDefenderState().catch(() => null);
    const threatsAfter = await queryThreatCount().catch(() => null);

    const data = {
      appLaunched, servicesLaunched, servicesStopped, stopEnvelopeOk,
      stopExitedConfirmedCount, peakConcurrentChildren,
      survivingChildProcesses: finalSurviving,
      newDefenderThreats: (typeof threatsAfter === 'number' && Number.isFinite(threatsAfter) && typeof threatsBefore === 'number' && Number.isFinite(threatsBefore)) ? Math.max(0, threatsAfter - threatsBefore) : undefined,
      defenderRtpActive: !!(defAfter && defAfter.RealTimeProtectionEnabled === true && defAfter.AntivirusEnabled !== false),
      errors: errors.slice(),
    };
    const gate = evaluateDefenderProbeResult(data, { requireDefenderActive });
    const report = Object.assign({
      ok: gate.ok, reasons: gate.reasons,
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      requireDefenderActive, exe, appArg,
      defenderBefore: defBefore, defenderAfter: defAfter,
      threatsBefore, threatsAfter,
      ipcExitedConfirmedCount: stopExitedConfirmedCount,
    }, data);
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    return report;
  } catch (e) {
    const defAfter = await queryDefenderState().catch(() => ({}));
    const left = await queryChildPids(baseToken).catch(() => []);
    const report = {
      ok: false, reasons: ['probe threw exception: ' + ((e && e.message) || e)],
      appLaunched, servicesLaunched, servicesStopped, stopEnvelopeOk, survivingChildProcesses: left.length,
      newDefenderThreats: 0, defenderRtpActive: !!(defAfter && defAfter.RealTimeProtectionEnabled === true),
      error: String((e && e.stack) || e), errors, finishedAt: new Date().toISOString(),
    };
    try { fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8'); } catch {}
    return report;
  } finally {
    if (app) {
      try { await Promise.race([app.close(), sleep(12000)]); } catch {}
      try {
        const proc = app.process();
        if (proc && proc.exitCode == null && proc.signalCode == null) {
          if (process.platform === 'win32' && proc.pid) spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          else try { proc.kill('SIGKILL'); } catch {}
        }
      } catch {}
    }
    // 兜底清理任何仍带本 token 的残留测试子进程（只杀本探针产生的精确 token 匹配项）
    try {
      const left = await queryChildPids(baseToken);
      for (const pid of left) {
        if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
        else try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    } catch {}
  }
}

async function mainCli() {
  const opts = parseProbeArgs(process.argv.slice(2));
  const report = await runProbe(opts);
  process.stdout.write(JSON.stringify({ ok: report.ok, reasons: report.reasons, out: opts.out || (report && report.exe) }, null, 2) + '\n');
  process.exit(report.ok ? 0 : 1);
}

if (require.main === module) {
  mainCli().catch(e => { try { process.stderr.write('defender-probe fatal: ' + ((e && e.stack) || e) + '\n'); } catch {} process.exit(2); });
}

module.exports = { evaluateDefenderProbeResult, parseProbeArgs, runProbe };
