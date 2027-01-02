/** [N52] 进程运行 / 依赖拓扑启动 / Docker 动作领域服务（自 main.js 迁出）：
 *  运行态表 running/exiting/urlState/urlTail、退出台账与自愈/崩溃通知联动、广播状态、
 *  本地 pty/legacy 与外部终端/WSL/SSH 启动、停止/级联/全部启停/嵌入式退出清理、URL 探测、
 *  Docker compose 动作与 pty 输入/尺寸。
 *  状态由服务持有并导出；进程/健康/指标/告警能力经 deps 注入（后置服务以延迟回调避免初始化环）。
 *  IPC 注册已迁入本文件 registerIpc（main.js 调用 processSvc.registerIpc(ipcHandle)）。 */   /* [B11/SOL-127] */
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { coercePort, toWslPath } = require('./util-lib.js');
const { buildScript } = require('./build-script-lib.js');
const { isValidEnvKey } = require('./normalize-lib.js');   /* [B05/SOL-030] */
const { topoSortServices, depClosure } = require('./dep-lib.js');

/* [UC-004] SSH user@host 目标严格白名单：拒绝前导 -（防 -oProxyCommand 选项注入）与任何 shell/ssh 元字符 */
const SSH_USER_RE = /^[a-zA-Z0-9._][a-zA-Z0-9._-]{0,63}$/;
const SSH_HOST_RE = /^[a-zA-Z0-9._:\[\]-]{1,253}$/;
function validateSshTarget(r) {
  const remote = r || {};
  const u = remote.sshUser == null ? '' : remote.sshUser;
  const h = remote.sshHost;
  if (typeof u !== 'string') return { ok: false, error: 'invalid sshUser' };
  if (u !== '' && !SSH_USER_RE.test(u)) return { ok: false, error: 'invalid sshUser' };
  if (typeof h !== 'string' || !h || h.startsWith('-') || !SSH_HOST_RE.test(h)) return { ok: false, error: 'invalid sshHost' };
  return { ok: true, target: u ? `${u}@${h}` : h };
}

/* [N210-B/R2-03] 模块级纯函数：构造单次 PowerShell 内按 ParentProcessId 分块（16/批）WQL 分层 BFS 查询体；
   覆盖任意单层宽度（不硬编码 0..96 只查 112 父节点），排除系统控制台宿主 conhost.exe */
function buildTreeCollectBody(rp) {
  const n = Number(rp);
  if (!Number.isInteger(n) || n <= 1) throw new Error('invalid rootPid for tree collect');
  return [
    `$__root = ${n}`,
      '$__out = New-Object System.Collections.ArrayList',
      '$__q = New-Object System.Collections.Queue',
      '$__q.Enqueue($__root)',
      '$__seen = @{}',
      '$__seen[$__root] = $true',
      'while ($__q.Count -gt 0) {',
      '  $__level = @()',
      '  while ($__q.Count -gt 0) { $__level += [int]$__q.Dequeue() }',
      '  for ($__chunkStart = 0; $__chunkStart -lt $__level.Count; $__chunkStart += 16) {',
      '    $__chunk = $__level[$__chunkStart..([Math]::Min($__chunkStart + 15, $__level.Count - 1))]',
      '    $__wql = ($__chunk | ForEach-Object { "ParentProcessId = $_" }) -join " OR "',
      '    $__kids = @(Get-CimInstance Win32_Process -Filter $__wql -Property ProcessId,ParentProcessId,Name -ErrorAction Stop | Where-Object { $_.Name -ne "conhost.exe" })',
      '    foreach ($__k in $__kids) { $__kp = [int]$__k.ProcessId; if (-not $__seen.ContainsKey([string]$__kp)) { $__seen[[string]$__kp] = $true; [void]$__out.Add($__kp); $__q.Enqueue($__kp) } }',
      '  }',
      '}',
      'return @($__out.ToArray())',
  ].join('\n');
}

function createProcessService(deps) {
  const {
    getDb, send, t, pushLog, rotateIfNeeded, sanitizeDeep,
    resolveEnvValue, whichSync, asQuote, ptyMod, vault,
    recordLaunch, recordExit, notifyEvent,
    evalEventAlerts, startHealth, stopHealth, waitReady, cancelAutoRestart, maybeAutoRestart,
    startMetrics, stopMetrics, getMetricsPrev, getMetricsHistory,
    spawnFn = (...a) => spawn(...a),
    platform = process.platform,
    existsSync = fs.existsSync,
    homedir = () => os.homedir(),
    isQuitting = () => false,          /* [B04/SOL-090] 可选注入：默认 false 兼容既有测试/宿主 */
    cancelAgentRestart = null,         /* [B04/SOL-090] 可选注入：手动停止/退出清理时取消 Agent 延迟重启 */
  } = deps;

  const running = new Map();
  const dockerFollowers = new Map();   /* [UC-070] serviceId → docker compose logs -f 跟随子进程 */
  const killTimers = new Map();        /* [UC-065] timer → pid：POSIX 1.5s SIGKILL 兜底句柄，子进程退出即清理 */
  const exiting = new Map();   /* [F-23] 手动停止在途：id→{token}（stopServiceById 先删 running，进程退出事件需兜底补记账） */
  const urlState = new Map();
  const urlTail = new Map();
  let tokenSeq = 0;

  /* [B07/SOL-120] PTY → 渲染 IPC 合批：空闲首 chunk 立即发保交互低延迟，窗口内后续 chunk 合并于 ptyBatchMs 到点一次发出；退出/停止前 flush 尾批 */
  const ptyBatchMs = Number.isFinite(deps.ptyBatchMs) && deps.ptyBatchMs > 0 ? deps.ptyBatchMs : 16;
  const ptyIpcBuf = new Map();
  function flushPtyIpc(serviceId) {
    const b = ptyIpcBuf.get(serviceId);
    if (!b) return;
    if (b.timer) { clearTimeout(b.timer); b.timer = null; }
    ptyIpcBuf.delete(serviceId);
    if (b.text) send('pty:data', { serviceId, data: b.text });
  }
  function queuePtyIpc(serviceId, d) {
    const chunk = String(d == null ? '' : d);
    if (!chunk) return;
    const cur = ptyIpcBuf.get(serviceId);
    if (!cur) {
      send('pty:data', { serviceId, data: chunk });
      const rec = { text: '', timer: null };
      rec.timer = setTimeout(() => flushPtyIpc(serviceId), ptyBatchMs);
      ptyIpcBuf.set(serviceId, rec);
      return;
    }
    cur.text += chunk;
    if (cur.text.length >= 16384) flushPtyIpc(serviceId);
  }
  function flushAllPtyIpc() { for (const id of [...ptyIpcBuf.keys()]) flushPtyIpc(id); }

  function broadcastStatus() {
    const info = {};
    for (const [id, rec] of running) info[id] = { mode: rec.mode, startedAt: rec.startedAt, pid: rec.pid, terminalId: rec.terminalId, pty: !!rec.pty };
    send('service:status', info);
  }

  function childEnv(svc) {
    const env = Object.assign({}, process.env);
    env.PYTHONIOENCODING = 'utf-8';
    env.FORCE_COLOR = '1';
    if (svc && Array.isArray(svc.env)) for (const { key, value } of svc.env) if (key && isValidEnvKey(String(key))) env[key] = resolveEnvValue(value);   /* [B05/SOL-030] */
    return env;
  }

  function clearKillTimersForPids(pids) {
    const set = new Set((pids || []).filter(Boolean));
    if (!set.size) return;
    for (const [timer, p] of [...killTimers]) {
      if (set.has(p)) { clearTimeout(timer); killTimers.delete(timer); }
    }
  }
  function recPids(rec) { return [rec && rec.pid, ...((rec && rec.procs) || []).map(p => p && p.pid)]; }

  function killTree(pid) {
    const n = Number(pid);
    /* [N210 R2/CI-Linux 根因] 拒绝 0/1/负数/非整数 PID：POSIX kill(-1, SIGTERM) 会广播给全机可信号进程（曾致 CI runner 被 SIGTERM 终止） */
    if (!Number.isInteger(n) || n <= 1) return;
    if (platform === 'win32') {
      /* 异步 taskkill：原 spawnSync 阻塞主进程停止/删除/退出路径；stdio ignore + unref 不持有事件循环 */
      try {
        const c = spawnFn('taskkill', ['/pid', String(n), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        c.on('error', () => {});
        if (c.unref) c.unref();
      } catch {}
    } else {
      try { process.kill(-n, 'SIGTERM'); } catch { try { process.kill(n, 'SIGTERM'); } catch {} }
      /* [UC-065] 不 unref：保证 1.5s 兜底 SIGKILL 在停止/退出清理期真实触发；子进程确认退出即 clearTimeout 防句柄驻留 */
      const timer = setTimeout(() => {
        killTimers.delete(timer);
        try { process.kill(-n, 'SIGKILL'); } catch { try { process.kill(n, 'SIGKILL'); } catch {} }
      }, 1500);
      killTimers.set(timer, n);
    }
  }

  /* [N210-B] PowerShell CIM UTF-8 Base64 查询辅助（仅用于生产 win32 树 PID 采集/活动存活确认，模块级 spawn 不经测试 spawnFn） */
  function runPsJsonItems(bodyJs, timeoutMs = 2500) {
    return new Promise((resolve, reject) => {
      const script = `$items = @(& { ${bodyJs} }); $s = ConvertTo-Json -Compress -InputObject @($items); [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)))`;
      let out = '', errBuf = '', settled = false, child = null;
      const finish = (val, errObj) => {
        if (settled) return;
        settled = true;
        if (to) clearTimeout(to);
        if (errObj) reject(errObj);
        else resolve(val);
      };
      let to = null;
      try {
        child = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { finish(null, e); return; }
      to = setTimeout(() => {
        try { child.kill(); } catch {}
        try { console.warn('[LSM] PowerShell tree query timeout after ms:', timeoutMs); } catch {}
        finish(null, new Error('powershell tree query timeout'));
      }, timeoutMs);
      child.stdout.on('data', d => { out += d.toString('utf8'); });
      child.stderr.on('data', d => { errBuf += d.toString('utf8'); });
      child.on('error', e => finish(null, e));
      child.on('close', code => {
        if (code === 0 && out.trim()) {
          try {
            const j = JSON.parse(Buffer.from(out.replace(/\s+/g, ''), 'base64').toString('utf8'));
            finish(Array.isArray(j) ? j : (j != null ? [j] : []), null);
            return;
          } catch (e) {
            try { console.warn('[LSM] PowerShell tree JSON parse failed:', (e && e.message) || e); } catch {}
            finish(null, e);
            return;
          }
        }
        const msg = `powershell tree query failed code=${code} ${errBuf.slice(0, 200)}`.trim();
        try { console.warn('[LSM] ' + msg); } catch {}
        finish(null, new Error(msg));
      });
    });
  }

  async function defaultCollectTreePids(rootPid, budgetMs = 4000) {
    const rp = Number(rootPid);
    if (!Number.isInteger(rp) || rp <= 1 || platform !== 'win32') return [];
    /* 单次 PowerShell 进程内按 ParentProcessId 分块 WQL 分层 BFS（动态覆盖任意层宽，排除 conhost.exe）；
       默认采集预算 4000ms（GitHub 干净 Windows VM 冷 PowerShell + Defender CIM 首查实测可超过旧 1200ms） */
    const body = buildTreeCollectBody(rp);
    const capMs = Number.isFinite(Number(budgetMs)) && Number(budgetMs) > 0 ? Math.max(500, Number(budgetMs)) : 4000;
    const rows = await runPsJsonItems(body, capMs);
    return rows.map(r => Number(r)).filter(n => Number.isInteger(n) && n > 0);
  }

  /* [N210-E / PID 复用防护] 批量查询候选 PID 当前在 Win32_Process 中的 ProcessId 与 CreationDate（Unix ms）。
     原进程已退出但其 PID 被新生进程复用时，CreationDate 会晚于本次 kill 发起时刻，据此与真存活孙进程严格区分。 */
  async function defaultCheckDescendantIdentity(pids, budgetMs = 2500) {
    const list = [...new Set((Array.isArray(pids) ? pids : []).map(Number).filter(n => Number.isInteger(n) && n > 1))];
    if (!list.length || platform !== 'win32') return [];
    const body = [
      '$ErrorActionPreference = "Stop"',
      `$__pids = @(${list.join(',')})`,
      '$__found = New-Object System.Collections.ArrayList',
      'for ($i = 0; $i -lt $__pids.Count; $i += 32) {',
      '  $__end = [Math]::Min($i + 31, $__pids.Count - 1)',
      '  $__chunk = $__pids[$i..$__end]',
      '  $__wql = ($__chunk | ForEach-Object { "ProcessId = $_" }) -join " OR "',
      '  $__rows = @(Get-CimInstance Win32_Process -Filter $__wql -Property ProcessId,CreationDate -ErrorAction Stop)',
      '  foreach ($__r in $__rows) {',
      '    $__ms = 0.0',
      '    if ($__r.CreationDate) { try { $__ms = [double](([datetimeoffset]$__r.CreationDate).ToUnixTimeMilliseconds()) } catch { $__ms = 0.0 } }',
      '    [void]$__found.Add([pscustomobject]@{ pid = [int]$__r.ProcessId; createdMs = $__ms })',
      '  }',
      '}',
      'return @($__found)',
    ].join('\n');
    const capMs = Number.isFinite(Number(budgetMs)) && Number(budgetMs) >= 200 ? Math.min(10000, Number(budgetMs)) : 2500;
    return await runPsJsonItems(body, capMs);
  }

  function onProcExit(id, token, code, signal) {
    flushPtyIpc(id);   /* [B07/SOL-120] 退出前 flush PTY 尾批不丢数据 */
    const rec = running.get(id);
    if (!rec || rec.token !== token) {
      const ex = exiting.get(id);
      if (ex && ex.token === token) { exiting.delete(id); clearKillTimersForPids(ex.pids); recordExit(id, code); broadcastStatus(); }
      return;
    }
    clearKillTimersForPids(recPids(rec));
    running.delete(id);
    clearUrls(id);   /* [N200 RA4] 进程退出清空服务 URL 与尾缓冲并广播，避免退出后残留 🌐 */
    recordExit(id, code);
    pushLog(id, 'system', t('log.exited', { code: code ?? signal ?? 'null' }));
    /* [B04/SOL-021] code === null（信号杀死）同样是非零异常退出；仅 code===0 为正常退出 */
    const abnormalExit = code !== 0;
    const codeLabel = code ?? signal ?? 'null';
    const svc = getDb().services.find(s => s.id === id);
    /* [UC-023] 先完成旧实例 stopHealth/指标清理再触发 crash 告警，防告警 restart 同步拉起的新实例被旧栈清理 */
    stopHealth(id);
    getMetricsPrev().delete(id);
    getMetricsHistory().delete(id);
    broadcastStatus();
    if (!running.size) stopMetrics();
    if (svc && abnormalExit && !rec.manual) { notifyEvent('crash', svc, t('log.exited', { code: codeLabel })); evalEventAlerts('crash', svc); }
    /* [UC-023] 告警动作已重入拉起新实例（running 已有新 token）时不再排冗余自愈 timer */
    if (!rec.manual && abnormalExit && !running.has(id)) maybeAutoRestart(id, `exit ${codeLabel}`);
  }

  /* [B04/SOL-024] spawn 'error'（如 ENOENT，不触发 exit）：清理同 token 假 running 记录与监控，防二次启动误报 err.running */
  function handleSpawnError(serviceId, token, err) {
    flushPtyIpc(serviceId);
    const cur = running.get(serviceId);
    if (!cur || cur.token !== token) return;
    clearKillTimersForPids(recPids(cur));
    running.delete(serviceId);
    exiting.delete(serviceId);
    clearUrls(serviceId);   /* [N200 RA4] spawn error 同样清空 URL 状态 */
    stopHealth(serviceId);
    getMetricsPrev().delete(serviceId);
    getMetricsHistory().delete(serviceId);
    broadcastStatus();
    if (!running.size) stopMetrics();
    pushLog(serviceId, 'system', t('log.procError', { msg: String((err && err.message) || err) }));
  }

  const CMD_TYPE_PREF = {
    npm: ['bash', 'powershell', 'pwsh', 'cmd', 'wt'],
    python: ['powershell', 'pwsh', 'cmd', 'bash', 'wt'],
    pwsh: ['pwsh', 'powershell', 'wt'], powershell: ['powershell', 'pwsh', 'wt'],
    bash: ['bash', 'wt', 'powershell', 'pwsh', 'cmd'],
    docker: ['bash', 'powershell', 'pwsh', 'cmd', 'wt'],
    generic: ['bash', 'powershell', 'pwsh', 'cmd', 'wt', 'other'],
  };
  function sniffCmdType(cmd) {
    const c = String(cmd || '').trim();
    if (/^(npm|npx|yarn|pnpm|bun|node|deno|nvm)\b/.test(c)) return 'npm';
    if (/^(python|python3|py|pip|pip3|uv|poetry|conda)\b/.test(c)) return 'python';
    if (/^pwsh\b/.test(c)) return 'pwsh';
    if (/^powershell\b/.test(c)) return 'powershell';
    if (/^(bash|sh|zsh|git)\b/.test(c)) return 'bash';
    if (/^(docker|docker-compose|podman|kubectl)\b/.test(c)) return 'docker';
    return 'generic';
  }
  function resolveTerminal(svc, cmds) {
    const db = getDb();
    if (!db.terminals.length) return null;
    const byId = id => db.terminals.find(x => x.id === id && x.path);
    for (const c of cmds) if (c.terminalId) { const t2 = byId(c.terminalId); if (t2) return t2; }
    const svcFallback = ({ node: 'npm', python: 'python', docker: 'docker' })[svc.type] || 'generic';
    const ordered = [];
    for (const ct of cmds.map(c => c.cmdType || sniffCmdType(c)))
      for (const tt of (CMD_TYPE_PREF[ct] || CMD_TYPE_PREF.generic)) if (!ordered.includes(tt)) ordered.push(tt);
    for (const tt of CMD_TYPE_PREF[svcFallback]) if (!ordered.includes(tt)) ordered.push(tt);
    for (const tt of ordered) { const t2 = db.terminals.find(x => x.type === tt && x.path); if (t2) return t2; }
    return db.terminals.find(x => x.isDefault) || db.terminals[0];
  }
  function findPowerShellExe() {
    const db = getDb();
    const tm = db.terminals.find(x => x.type === 'pwsh' && x.path) || db.terminals.find(x => x.type === 'powershell' && x.path);
    if (tm) return { exe: tm.path, ps7: tm.type === 'pwsh' };
    const shCfg = require('./runtime-config-lib.js').getRuntimeConfig().shells;
    const psCandidates = shCfg.windowsPwsh.map(p => [p, true]).concat(shCfg.windowsPowerShell.map(p => [p, false]));
    for (const [p, ps7] of psCandidates)
      if (existsSync(p)) return { exe: p, ps7 };
    return null;
  }
  function pickEmbeddedShell(cmds) {
    if (platform === 'win32') {
      if (cmds.some(c => c.exec === 'parallel')) { const ps = findPowerShellExe(); if (ps) return { kind: ps.ps7 ? 'ps7' : 'ps5', exe: ps.exe }; }
      return { kind: 'cmd' };
    }
    return { kind: 'bash' };
  }
  const psQuote = s => "'" + String(s).replace(/'/g, "''") + "'";
  const shQuote = s => "'" + String(s).replace(/'/g, `'\\''`) + "'";
  function remoteFull(svc, cmds, keepAlive) {
    const r = svc.remote || {};
    const dir = svc.host === 'wsl' ? (r.path || toWslPath(svc.path)) : (r.path || svc.path);
    const exports = (svc.env || []).filter(e => e && isValidEnvKey(String(e.key))).map(({ key, value }) => `export ${String(key)}=${shQuote(resolveEnvValue(value))}`).join(' && ');   /* [B05/SOL-030] key 白名单防 export 拼接注入 */
    const script = buildScript(cmds, 'bash', { keepAlive });
    return `cd ${shQuote(dir)}${exports ? ' && ' + exports : ''} && ${script}`;
  }
  function spawnExternal(svc, script, terminal) {
    const opts = { cwd: svc.path, detached: true, stdio: 'ignore', windowsHide: false, env: childEnv(svc) };
    if (platform === 'win32') {
      let args;
      switch (terminal.type) {
        case 'bash': args = ['-l', '-c', `${script}; exec bash`]; break;
        case 'cmd':  args = ['/k', `chcp 65001>nul & ${script}`]; break;
        case 'wt':   args = ['-d', svc.path, 'cmd', '/k', `chcp 65001>nul & ${script}`]; break;
        default:     args = ['-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', `Set-Location -LiteralPath ${psQuote(svc.path)}; ${script}`];
      }
      const child = spawnFn(terminal.path, args, opts); child.unref(); return child;
    }
    if (platform === 'darwin') {
      const child = spawnFn('osascript', ['-e', `tell application "Terminal" to do script ${asQuote(`cd ${shQuote(svc.path)} && ${script}`)}`], opts);
      child.unref(); return child;
    }
    for (const [exe, argFn] of [
      ['gnome-terminal', c => ['--', 'bash', '-c', c]], ['konsole', c => ['-e', 'bash', '-c', c]],
      ['x-terminal-emulator', c => ['-e', 'bash', '-c', c]], ['xterm', c => ['-e', 'bash', '-c', c]],
    ]) if (whichSync(exe)) { try { const c = spawnFn(exe, argFn(`${script}; exec bash`), opts); c.unref(); return c; } catch {} }
    return spawnFn(process.env.SHELL || '/bin/bash', ['-lc', script], { cwd: svc.path, stdio: 'ignore', detached: true });
  }
  function sshTargetOrThrow(r) {
    const v = validateSshTarget(r);
    if (!v.ok) throw new Error(v.error);
    return v.target;
  }
  function spawnRemoteExternal(svc, full) {
    if (svc.host === 'wsl')
      return spawnFn('wsl.exe', ['-e', 'bash', '-lc', `${full}; exec bash`], { detached: true, stdio: 'ignore', windowsHide: false, env: childEnv() });
    const r = svc.remote || {};
    const target = sshTargetOrThrow(r);   /* [UC-004] 先校验再 spawn，非法目标绝不拉起 ssh */
    return spawnFn('ssh', ['-t', '-p', String(coercePort(r.sshPort, 22)), target, full],   /* [F-15] */
      { detached: true, stdio: 'ignore', windowsHide: false, env: childEnv() });
  }
  function startPtyService(svc, cmds) {
    const ptyOpts = { name: 'xterm-256color', cwd: svc.host === 'local' ? svc.path : homedir(), env: childEnv(svc), cols: 100, rows: 30 };
    if (svc.host === 'wsl') {
      const full = remoteFull(svc, cmds, false);
      return { proc: ptyMod.spawn('wsl.exe', ['-e', 'bash', '-lc', full], ptyOpts), script: full };
    }
    if (svc.host === 'ssh') {
      const r = svc.remote || {};
      const target = sshTargetOrThrow(r);   /* [UC-004] */
      const full = remoteFull(svc, cmds, false);
      return { proc: ptyMod.spawn('ssh', ['-t', '-p', String(coercePort(r.sshPort, 22)), target, full], ptyOpts), script: full };
    }
    /* [UC-096] pickEmbeddedShell 已保证 parallel 且有 PS 时直接返回 ps5/ps7，下方 else 分支与 pickEmbeddedShell 判定一致走降级；let 消除潜在 const 重赋值 TypeError */
    let shell = pickEmbeddedShell(cmds);
    let effCmds = cmds;
    if (shell.kind === 'cmd' && cmds.some(c => c.exec === 'parallel')) {
      /* [O-7] 与 startLegacyService 同语义：PowerShell 可用则切 PS 承载并行；缺失则并行→any 降级并日志明示 */
      const ps = findPowerShellExe();
      if (ps) shell = { kind: ps.ps7 ? 'ps7' : 'ps5', exe: ps.exe };
      else { effCmds = cmds.map(c => (c.exec === 'parallel' ? Object.assign({}, c, { exec: 'any' }) : c)); pushLog(svc.id, 'system', t('log.parallelDegrade')); }
    }
    const script = buildScript(effCmds, shell.kind === 'bash' ? 'bash' : shell.kind, { keepAlive: false });
    let proc;
    if (shell.kind === 'cmd') { proc = ptyMod.spawn('cmd.exe', [], ptyOpts); proc.write('chcp 65001>nul\r\n' + script + '\r\n'); }
    else if (shell.kind === 'ps5' || shell.kind === 'ps7') {
      proc = ptyMod.spawn(shell.exe, ['-NoLogo'], ptyOpts);
      proc.write(`[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\r\n${script}\r\n`);
    } else { proc = ptyMod.spawn(process.env.SHELL || '/bin/bash', ['-l'], ptyOpts); proc.write(script + '\n'); }
    return { proc, script };
  }
  function startLegacyService(svc, cmds) {
    if (svc.host !== 'local') {
      const full = remoteFull(svc, cmds, true);
      const file = svc.host === 'wsl' ? 'wsl.exe' : 'ssh';
      const r = svc.remote || {};
      const args = svc.host === 'wsl' ? ['-e', 'bash', '-lc', full] : ['-p', String(coercePort(r.sshPort, 22)), sshTargetOrThrow(r), full];   /* [F-15][UC-004] */
      const child = spawnFn(file, args, { cwd: homedir(), env: childEnv(), windowsHide: true, detached: true });
      child.stdout.on('data', d => { pushLog(svc.id, 'stdout', d.toString('utf8')); detectUrls(svc.id, d.toString('utf8')); });
      child.stderr.on('data', d => pushLog(svc.id, 'stderr', d.toString('utf8')));
      return { proc: child, script: full };
    }
    let shell = pickEmbeddedShell(cmds);
    let effCmds = cmds;
    if (shell.kind === 'cmd' && cmds.some(c => c.exec === 'parallel')) {
      const ps = findPowerShellExe();
      if (ps) shell = { kind: ps.ps7 ? 'ps7' : 'ps5', exe: ps.exe };
      else {
        effCmds = cmds.map(c => (c.exec === 'parallel' ? Object.assign({}, c, { exec: 'any' }) : c));
        pushLog(svc.id, 'system', t('log.parallelDegrade'));
      }
    }
    const script = buildScript(effCmds, shell.kind === 'bash' ? 'bash' : shell.kind, { keepAlive: true });
    let file, args;
    if (shell.kind === 'cmd') { file = 'cmd.exe'; args = ['/d', '/s', '/c', `chcp 65001>nul & ${script}`]; }
    else if (shell.kind === 'ps5' || shell.kind === 'ps7') { file = shell.exe; args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]; }
    else { file = process.env.SHELL || '/bin/bash'; args = ['-lc', script]; }
    const child = spawnFn(file, args, { cwd: svc.path, env: childEnv(svc), windowsHide: true, detached: true });
    child.stdout.on('data', d => { pushLog(svc.id, 'stdout', d.toString('utf8')); detectUrls(svc.id, d.toString('utf8')); });
    child.stderr.on('data', d => pushLog(svc.id, 'stderr', d.toString('utf8')));
    return { proc: child, script };
  }
  function clearUrls(id) {
    urlState.delete(id); urlTail.delete(id);
    send('service:url', { serviceId: id, urls: [] });
  }
  function detectUrls(id, text) {
    let s = urlState.get(id);
    if (!s) { s = new Set(); urlState.set(id, s); }
    /* [N200 RA4] 跨块拼接仅保留末行不完整尾段（完整行不再重复扫入下块），并剔除 EADDRINUSE/Error/失败 等错误行——
       避免「Error: listen EADDRINUSE ... http://localhost:3000」误点亮 🌐 徽标；端口限定 1..65535 */
    const buf = (urlTail.get(id) || '') + String(text);
    const lines = buf.split(/\r?\n/);
    urlTail.set(id, (lines[lines.length - 1] || '').slice(-200));
    const clean = lines.filter(l => !/(?:EADDRINUSE|address already in use|\berror\b|\bERR!|err_\w+|failed|ECONNREFUSED|ENOTFOUND|失败|错误|无法启动)/i.test(l)).join('\n');
    const ports = new Set();
    let m;
    const re1 = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?!\d)/gi;
    while ((m = re1.exec(clean))) { const p = Number(m[1]); if (p >= 1 && p <= 65535) ports.add(String(p)); }
    const re2 = /\b(?:on port|端口)\s*[:：]?\s*(\d{4,5})\b/gi;
    while ((m = re2.exec(clean))) { const p = Number(m[1]); if (p >= 1 && p <= 65535) ports.add(String(p)); }
    let changed = false;
    for (const p of ports) { const u = 'http://localhost:' + p; if (!s.has(u)) { s.add(u); changed = true; } }
    if (changed) send('service:url', { serviceId: id, urls: [...s] });
  }
  function missingSecrets(svc) {
    const miss = new Set();
    for (const item of (Array.isArray(svc && svc.env) ? svc.env : [])) {
      for (const mm of (String((item && item.value) ?? '').match(/\$\{SECRET:([^}]+)\}/g) || [])) {
        const name = mm.slice(9, -1);
        if (!(vault.key && vault.data.secrets && vault.data.secrets[name] != null)) miss.add(name);
      }
    }
    return [...miss];
  }
  function launchServiceById(serviceId, mode, terminalId) {
    if (isQuitting()) return { ok: false, error: t('err.quitting') };   /* [B04/SOL-090] 退出中拒绝拉起任何服务（N208-B6A 本地化） */
    const db = getDb();
    const svc = db.services.find(s => s.id === serviceId);
    if (!svc) return { ok: false, error: t('err.svcNotFound') };
    if (svc.archived) return { ok: false, error: t('err.archived') };
    if (running.has(serviceId)) return { ok: false, error: t('err.running') };
    const cmds = (svc.commands || []).filter(c => c && c.cmd && c.enabled !== false);
    if (!cmds.length) return { ok: false, error: t('err.noCmds') };
    if (svc.host === 'wsl' && platform !== 'win32') return { ok: false, error: t('err.wslWin') };
    if (svc.host === 'ssh' && !(svc.remote && svc.remote.sshHost)) return { ok: false, error: t('err.sshHost') };
    const useMode = (mode === 'external' || mode === 'embedded') ? mode : db.settings.launchMode;
    const token = ++tokenSeq;
    const miss = missingSecrets(svc);
    if (miss.length) {
      /* [N200 RA4] 锁定/缺失密钥拒启：原实现只记日志仍把 "" 注入子进程拉起，导致服务带空凭据启动甚至覆盖线上状态 */
      pushLog(serviceId, 'system', t('log.secretMissing', { name: miss.join('、') }));
      return { ok: false, error: t('err.secretLocked', { name: miss.join('、') }), secretLocked: true };
    }
    urlState.set(serviceId, new Set()); urlTail.delete(serviceId);
    send('service:url', { serviceId, urls: [] });
    rotateIfNeeded(serviceId);
    cancelAutoRestart(serviceId);
    try {
      if (svc.host !== 'local') {
        const full = remoteFull(svc, cmds, useMode === 'external');
        pushLog(serviceId, 'system',
          `${svc.host === 'wsl' ? t('log.launchExtWsl') : t('log.launchExtSsh', { user: svc.remote.sshUser, host: svc.remote.sshHost })}\n  $ ${full}`);
        if (useMode === 'external') {
          const child = spawnRemoteExternal(svc, full);
          running.set(serviceId, { procs: [child], pid: child.pid, mode: 'external', pty: false, terminalId: null, startedAt: Date.now(), token, manual: false });
          const cb = (code, sig) => onProcExit(serviceId, token, code, sig);
          if (child.on) { child.on('exit', cb); child.on('error', err => handleSpawnError(serviceId, token, err)); }
          recordLaunch(serviceId, full, 'external');
        } else if (ptyMod) {
          const r = startPtyService(svc, cmds);
          pushLog(serviceId, 'system', `${t('log.launchEmbPty')}\n  $ ${r.script}`);
          r.proc.onData(d => { pushLog(serviceId, 'stdout', d); detectUrls(serviceId, d); queuePtyIpc(serviceId, d); });
          running.set(serviceId, { procs: [r.proc], pid: r.proc.pid, mode: 'embedded', pty: true, terminalId: null, startedAt: Date.now(), token, manual: false });
          r.proc.onExit(({ exitCode }) => onProcExit(serviceId, token, exitCode));
          recordLaunch(serviceId, r.script, 'embedded');
        } else return launchLegacy(svc, cmds, token);
      } else if (useMode === 'external') {
        const terminal = (terminalId && db.terminals.find(x => x.id === terminalId)) || resolveTerminal(svc, cmds);
        if (!terminal) return { ok: false, error: t('err.noTerminal') };
        const kind = terminal.type === 'bash' ? 'bash' : terminal.type === 'pwsh' ? 'ps7' : terminal.type === 'powershell' ? 'ps5' : 'cmd';
        const script = buildScript(cmds, kind, { keepAlive: true });
        pushLog(serviceId, 'system', `${t('log.launchExt', { term: terminal.name })}\n  $ ${script}\n  ⤷ ${svc.path}`);
        const child = spawnExternal(svc, script, terminal);
        running.set(serviceId, { procs: [child], pid: child.pid, mode: 'external', pty: false, terminalId: terminal.id, startedAt: Date.now(), token, manual: false });
        const cb = (code, sig) => onProcExit(serviceId, token, code, sig);
        if (child.on) { child.on('exit', cb); child.on('error', err => handleSpawnError(serviceId, token, err)); } else if (child.onExit) child.onExit(({ exitCode }) => cb(exitCode));
        recordLaunch(serviceId, script, 'external:' + terminal.name);
      } else if (ptyMod) {
        try {
          const r = startPtyService(svc, cmds);
          pushLog(serviceId, 'system', `${t('log.launchEmbPty')}\n  $ ${r.script}\n  ⤷ ${svc.path}`);
          r.proc.onData(d => { pushLog(serviceId, 'stdout', d); detectUrls(serviceId, d); queuePtyIpc(serviceId, d); });
          running.set(serviceId, { procs: [r.proc], pid: r.proc.pid, mode: 'embedded', pty: true, terminalId: null, startedAt: Date.now(), token, manual: false });
          r.proc.onExit(({ exitCode }) => onProcExit(serviceId, token, exitCode));
          recordLaunch(serviceId, r.script, 'embedded');
        } catch (err) {
          pushLog(serviceId, 'system', t('log.ptyFail', { msg: err.message }));
          return launchLegacy(svc, cmds, token);
        }
      } else return launchLegacy(svc, cmds, token);
    } catch (err) {
      pushLog(serviceId, 'system', t('log.launchFail', { msg: err.message }));
      return { ok: false, error: err.message };
    }
    broadcastStatus(); startMetrics(); startHealth(serviceId);
    const rec = running.get(serviceId);
    return { ok: true, pid: rec ? rec.pid : null, mode: useMode, pty: rec ? !!rec.pty : false };
  }
  function launchLegacy(svc, cmds, token) {
    const r = startLegacyService(svc, cmds);
    pushLog(svc.id, 'system', `${t('log.launchEmbLog')}\n  $ ${r.script}\n  ⤷ ${svc.host === 'local' ? svc.path : (svc.remote && svc.remote.path) || svc.path}`);
    running.set(svc.id, { procs: [r.proc], pid: r.proc.pid, mode: 'embedded', pty: false, terminalId: null, startedAt: Date.now(), token, manual: false });
    r.proc.on('exit', (code, sig) => onProcExit(svc.id, token, code, sig));
    r.proc.on('error', err => handleSpawnError(svc.id, token, err));
    recordLaunch(svc.id, r.script, 'embedded');
    broadcastStatus(); startMetrics(); startHealth(svc.id);
    return { ok: true, pid: r.proc.pid, mode: 'embedded', pty: false };
  }
  function stopServiceById(serviceId) {
    flushPtyIpc(serviceId);
    /* [B04/SOL-090][UC-022] 必须在 !rec 早退之前取消 Agent/自愈延迟重启：退避期服务已不在 running，手动停止不得复活 */
    if (typeof cancelAgentRestart === 'function') { try { cancelAgentRestart(serviceId); } catch {} }
    try { cancelAutoRestart(serviceId); } catch {}
    stopDockerFollower(serviceId);   /* [UC-070] 未在 running 的 follower 一并清理 */
    const rec = running.get(serviceId);
    if (!rec) return { ok: false, error: t('err.notRunning') };
    rec.manual = true;
    pushLog(serviceId, 'system', t('log.stopping'));
    killTree(rec.pid);
    if (rec.pty) { try { rec.procs[0].kill(); } catch {} }
    else if (platform !== 'win32') { for (const p of rec.procs) { try { p.kill(); } catch {} } }
    else {
      /* [N210-B/树杀孤儿根因修复] win32 非 PTY：taskkill 为异步子进程，若立即 p.kill() 壳 cmd.exe，
         后续 taskkill 按 /pid /T 枚举树时根进程已死会漏杀孙进程产生孤儿继续占端口；
         将壳兜底 kill 延迟到 1800ms 并注册进 killTimers（onProcExit 经 clearKillTimersForPids 自动清除，且校验同 token 仍在退出）。 */
      const fbTimer = setTimeout(() => {
        killTimers.delete(fbTimer);
        const ex = exiting.get(serviceId);
        if (!ex || ex.token !== rec.token) return;
        for (const p of (rec.procs || [])) {
          try { if (p && p.exitCode == null && p.signalCode == null) p.kill(); } catch {}
        }
      }, 1800);
      if (fbTimer && typeof fbTimer.unref === 'function') fbTimer.unref();
      killTimers.set(fbTimer, rec.pid);
    }
    exiting.set(serviceId, { token: rec.token, pids: recPids(rec) });   /* [F-23] running.delete 前登记：onProcExit 兜底补 recordExit */
    running.delete(serviceId);
    clearUrls(serviceId);   /* [N200 RA4] 手动停止立即清空 URL 徽标，不等延迟退出事件 */
    stopHealth(serviceId);
    getMetricsPrev().delete(serviceId);
    broadcastStatus();
    if (!running.size) stopMetrics();
    return { ok: true };
  }
  /* [N210-B / M-P1-04] 单服务有界异步停止：发起 stopServiceById（含取消自愈/Agent 重启与树杀）后，
     有界轮询等待目标进程真实退出（直接子进程 exit 事件集合 + isPidAliveFn 判活双判据）。
     返回 {ok, stopped, exited, timedOut, waitedMs}：进程未确认退出时如实 exited:false/timedOut:true，绝不谎报；
     未在运行时保留原 {ok:false, error} 形状并附 exited/timedOut（若有在途 exiting 也做有界等待）。 */
  async function stopServiceByIdAsync(serviceId, opts = {}) {
    const t0 = Date.now();   /* 统一预算计时从进入函数即开始（含后代快照采集时间） */
    const id = String(serviceId);
    const rec = running.get(id) || null;
    const rawTimeout = Number(opts.timeoutMs != null ? opts.timeoutMs : deps.manualStopTimeoutMs);
    const timeoutMs = Math.max(50, Math.min(15000, Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 6000));   /* 默认 6s 含快照采集+taskkill+后代确认，防无限悬挂 */
    const rawPoll = Number(opts.pollMs);
    const pollMs = Math.max(5, Math.min(500, Number.isFinite(rawPoll) && rawPoll > 0 ? rawPoll : 50));
    const isAliveFn = (typeof opts.isPidAliveFn === 'function') ? opts.isPidAliveFn
      : (typeof deps.isPidAliveFn === 'function' ? deps.isPidAliveFn
        : (pid => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } }));
    const safeAlive = pid => { try { return !!isAliveFn(pid); } catch { return false; } };

    if (!rec) {
      const r0 = stopServiceById(id);   /* 保留取消重启与 follower 清理副作用及原 notRunning 返回 */
      const ex0 = exiting.get(id);
      if (!ex0) return Object.assign({}, r0, { exited: true, timedOut: false });
      const exToken = ex0.token;
      const stillExiting = () => { const ex = exiting.get(id); return !!(ex && ex.token === exToken); };
      await new Promise(resolve => {
        let done = false, pollTimer = null;
        const finish = () => { if (done) return; done = true; if (pollTimer) clearTimeout(pollTimer); clearTimeout(capTimer); resolve(); };
        const poll = () => { if (done) return; if (!stillExiting()) { finish(); return; } pollTimer = setTimeout(poll, pollMs); };
        const capTimer = setTimeout(finish, Math.max(0, timeoutMs - (Date.now() - t0)));
        poll();
      });
      return Object.assign({}, r0, { exited: !stillExiting(), timedOut: stillExiting() });
    }

    /* 孙进程 PID 快照（在 stopServiceById 发起树杀前一次性采集，保证父子关系仍存在）：
       显式注入 collectTreePidsFn 优先；否则生产 win32 未注入自定义 isPidAliveFn 时用单次 PowerShell BFS；
       孙进程轮询判活统一走本地 process.kill(pid,0)（非本进程持有的孙进程退出后即不可 OpenProcess，微秒级无子进程开销）。 */
    const collectFn = (typeof opts.collectTreePidsFn === 'function') ? opts.collectTreePidsFn
      : (typeof deps.collectTreePidsFn === 'function') ? deps.collectTreePidsFn
        : ((platform === 'win32' && typeof opts.isPidAliveFn !== 'function' && typeof deps.isPidAliveFn !== 'function') ? defaultCollectTreePids : null);
    let descPids = [];
    let collectFailed = false;
    if (collectFn) {
      let collectTo = null;
      try {
        /* 总预算 timeoutMs 为硬上界：为停止确认预留 minConfirmMs（默认 timeoutMs=6000 时预留 1.5s），
           其余给采集（上限 4000ms，PowerShell 正常启动+WQL 实测约 0.9s）；显式小 timeoutMs 按比例缩小采集预算 */
        const minConfirmMs = Math.min(1500, Math.max(20, Math.floor(timeoutMs * 0.4)));
        const collectBudget = Math.max(20, Math.min(4000, timeoutMs - (Date.now() - t0) - minConfirmMs));
        const raw = await Promise.race([
          Promise.resolve().then(() => collectFn(rec.pid, collectBudget)),
          new Promise((_, rej) => { collectTo = setTimeout(() => rej(new Error('descendant collect timeout')), collectBudget); }),
        ]);
        descPids = [...new Set((Array.isArray(raw) ? raw : []).map(Number).filter(n => Number.isInteger(n) && n > 0 && n !== rec.pid))];
      } catch (e) {
        collectFailed = true;
        descPids = [];
        try { console.warn('[LSM] stopServiceByIdAsync descendant collect failed for', id, (e && e.message) || e); } catch {}
      } finally {
        if (collectTo) clearTimeout(collectTo);
      }
    }

    const trackedPids = [...new Set([rec.pid, ...recPids(rec)].filter(Boolean))];
    const exitedPids = new Set();
    const directByPid = new Map();
    for (const p of (rec.procs || [])) {
      if (p && p.pid != null) directByPid.set(p.pid, p);
      if (p && typeof p.once === 'function') {
        const ppid = (p && p.pid != null) ? p.pid : rec.pid;
        try { p.once('exit', () => exitedPids.add(ppid)); } catch {}
      }
    }
    const isOneGone = tp => {
      const dp = directByPid.get(tp);
      if (dp && ('exitCode' in dp || typeof dp.once === 'function')) return exitedPids.has(tp) || dp.exitCode != null || dp.signalCode != null;
      return exitedPids.has(tp) || !safeAlive(tp);
    };
    /* [N210-E] PID 复用防护：树杀后对超过宽限期仍被裸判活判为 alive 的 descPids，用 CIM CreationDate 核对是否仍是原进程。
       仅原进程确已不在进程表、或该 PID 已换成 killStart 之后创建的新进程时才标记确认退出；核验异常或原进程仍在均 fail-closed 保持未确认。 */
    const descConfirmedGone = new Set();
    const useCustomAlive = typeof opts.isPidAliveFn === 'function' || typeof deps.isPidAliveFn === 'function';
    const identityFn = (typeof opts.descIdentityFn === 'function') ? opts.descIdentityFn
      : (typeof deps.descIdentityFn === 'function') ? deps.descIdentityFn
        : ((platform === 'win32' && !collectFailed && descPids.length > 0 && !useCustomAlive) ? defaultCheckDescendantIdentity : null);
    const descGraceMs = Math.min(2000, Math.max(50, Math.floor(timeoutMs * 0.25)));
    const descRecheckMs = Math.max(250, Math.min(1500, descGraceMs));
    let lastDescVerifyMs = 0, descVerifyInFlight = false;
    const allGone = () => !collectFailed && trackedPids.every(isOneGone) && descPids.every(tp => descConfirmedGone.has(tp) || !safeAlive(tp));

    const killStartMs = Date.now();
    const rStart = stopServiceById(id);   /* 始终调用以取消自愈/Agent 重启并清理 running/health */
    if (!rStart || !rStart.ok) {
      if (!exiting.has(id) && allGone()) return { ok: false, error: (rStart && rStart.error) || t('err.notRunning'), exited: true, timedOut: false };
    }

    await new Promise(resolve => {
      let done = false, pollTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (pollTimer) clearTimeout(pollTimer);
        clearTimeout(capTimer);
        resolve();
      };
      const verifyDescIdentity = () => {
        if (done || !identityFn || descVerifyInFlight) return;
        const now = Date.now();
        if (now - killStartMs < descGraceMs) return;
        if (lastDescVerifyMs && now - lastDescVerifyMs < descRecheckMs) return;
        /* 剩余预算过短时不再启动新 PowerShell CIM 查询（冷启动不足会白耗尾部窗口刷超时告警），继续用本地 25ms 轮询到总上限 */
        const minVerifyBudgetMs = Math.min(1800, Math.max(250, Math.floor(timeoutMs * 0.25)));
        const remainBudgetMs = timeoutMs - (now - t0) - 50;
        if (remainBudgetMs < minVerifyBudgetMs) return;
        const checkIds = descPids.filter(tp => !descConfirmedGone.has(tp) && safeAlive(tp));
        if (!checkIds.length) return;
        descVerifyInFlight = true;
        lastDescVerifyMs = now;
        const verifyBudget = Math.max(200, Math.min(3000, remainBudgetMs));
        Promise.resolve()
          .then(() => identityFn(checkIds, verifyBudget))
          .then(list => {
            if (done || !Array.isArray(list)) return;
            const byPid = new Map(list.map(x => [Number(x && (x.pid != null ? x.pid : x.ProcessId)), Number(x && (x.createdMs != null ? x.createdMs : x.ctMs))]));
            for (const pid of checkIds) {
              if (!byPid.has(pid)) descConfirmedGone.add(pid);   /* 当前进程表已无此 PID → 原孙进程已终止 */
              else {
                const cms = byPid.get(pid);
                /* createdMs=0（转换失败兜底）按原进程保守处理；仅明确晚于 killStartMs 才判为新进程复用 */
                if (Number.isFinite(cms) && cms > killStartMs + 1) descConfirmedGone.add(pid);
              }
            }
          })
          .catch(e => { try { console.warn('[LSM] descendant PID identity verify skipped (fail-closed):', id, (e && e.message) || e); } catch {} })
          .finally(() => { descVerifyInFlight = false; });
      };
      const poll = () => {
        if (done) return;
        if (allGone()) { finish(); return; }
        verifyDescIdentity();
        pollTimer = setTimeout(poll, pollMs);
      };
      const remainCap = Math.max(0, timeoutMs - (Date.now() - t0));   /* 严格服从总预算硬上界（采集已在预算内预留确认窗口） */
      const capTimer = setTimeout(finish, remainCap);
      if (capTimer && typeof capTimer.unref === 'function') capTimer.unref();
      poll();
    });
    const exited = !collectFailed && allGone();
    return { ok: true, stopped: true, exited: !!exited, timedOut: !exited, waitedMs: Date.now() - t0 };
  }
  async function launchWithDeps(serviceId) {
    const db = getDb();
    const byId = new Map();   /* [B09/SOL-121] 一次建索引，循环内 O(1) 查找 */
    for (const s of db.services) if (s && !byId.has(s.id)) byId.set(s.id, s);
    const target = byId.get(serviceId);
    if (!target) return { ok: false, error: t('err.svcNotFound') };
    const { order, cycle } = topoSortServices(depClosure(db.services, serviceId));
    if (cycle) return { ok: false, error: t('err.cycle') };
    const failedDeps = [], degradedDeps = [];
    for (const id of order) {
      if (id === serviceId) continue;
      const dep = byId.get(id);
      if (!dep) continue;
      if (running.has(id)) { pushLog(serviceId, 'system', t('log.depSkip', { name: dep.name })); continue; }
      const r = launchServiceById(id);
      if (!r || r.ok === false) { pushLog(serviceId, 'system', t('log.depFail', { name: dep.name, msg: (r && r.error) || '' })); failedDeps.push(dep.name); continue; }
      if (dep.health && dep.health.type !== 'none') {
        pushLog(serviceId, 'system', t('log.depWaitReady', { name: dep.name }));
        const okReady = await waitReady(id, Math.max(10, Number(dep.health.timeout) || 120) * 1000);
        if (!okReady) { pushLog(serviceId, 'system', t('log.depReadyTimeout', { name: dep.name })); degradedDeps.push(dep.name); }   /* [N208-B4] 健康超时降级标记 */
      }
    }
    /* [N202] 硬依赖启动失败不再带着 ok:true 拉起目标：记录完依赖尝试日志后返回失败原因供上层弹错误提示 */
    if (failedDeps.length) return { ok: false, error: t('err.depLaunchFailed', { names: failedDeps.join('、') }) || ('dependency failed: ' + failedDeps.join(', ')), failedDeps };
    const out = launchServiceById(serviceId);
    if (out && out.ok && degradedDeps.length) out.degradedDependencies = degradedDeps;   /* [N208-B4] 仅非空时附加键 */
    return out;
  }
  function cascadeStop(id) {
    const db = getDb();
    /* [B09/SOL-121] 反向依赖邻接表 + Set 查找替代内层全数组扫描与 list.includes */
    const dependentsOf = new Map();
    for (const s of db.services) {
      if (!s) continue;
      for (const depId of (s.dependsOn || [])) {
        let arr = dependentsOf.get(depId);
        if (!arr) { arr = []; dependentsOf.set(depId, arr); }
        arr.push(s.id);
      }
    }
    const dependents = new Set();
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop();
      for (const sid of (dependentsOf.get(cur) || []))
        if (running.has(sid) && !dependents.has(sid)) { dependents.add(sid); stack.push(sid); }
    }
    const idSet = new Set([id, ...dependents]);
    const { order } = topoSortServices(db.services.filter(s => s && idSet.has(s.id)));
    for (const sid of order.slice().reverse()) if (running.has(sid)) stopServiceById(sid);
    return [...dependents];
  }
  function startAllRunning() {
    const db = getDb();
    /* [UC-066] 按拓扑序启动依赖在前；topoSortServices 自带 state 防死循环，cycle 时 order 仍有限安全 */
    const activeSvcs = (db.services || []).filter(s => s && !s.archived);
    const byId = new Map();
    for (const s of activeSvcs) if (!byId.has(s.id)) byId.set(s.id, s);
    const { order } = topoSortServices(activeSvcs);
    const started = [];
    for (const id of order) {
      const s = byId.get(id);
      if (!s || running.has(id)) continue;
      if (!(s.commands || []).some(c => c && c.cmd && c.enabled !== false)) continue;
      launchServiceById(id);
      started.push(s);
    }
    /* [UC-066] 同步拓扑拉起保持同步调用方立即顺序可见；返回 Promise 汇总健康就绪等待 */
    return Promise.all(started
      .filter(s => running.has(s.id) && s.health && s.health.type !== 'none' && typeof waitReady === 'function')
      .map(s => Promise.resolve(waitReady(s.id, Math.max(10, Number(s.health.timeout) || 120) * 1000)).catch(() => false)));
  }
  function stopAllRunning() {
    const db = getDb();
    const activeSvcs = (db.services || []).filter(s => s && !s.archived);
    /* [UC-022] 先对全部非归档服务取消挂起的自愈/Agent 重启（退避项不在 running），再逆拓扑停运行实例 */
    for (const s of activeSvcs) {
      try { cancelAutoRestart(s.id); } catch {}
      if (typeof cancelAgentRestart === 'function') { try { cancelAgentRestart(s.id); } catch {} }
      stopDockerFollower(s.id);
    }
    const { order } = topoSortServices(activeSvcs);
    for (const id of order.slice().reverse()) if (running.has(id)) stopServiceById(id);
  }
  function stopAllEmbedded() {
    flushAllPtyIpc();
    for (const id of [...dockerFollowers.keys()]) stopDockerFollower(id);   /* [UC-070] 退出清理不遗留 logs -f 跟随进程 */
    const db = getDb();
    if ((db.settings || {}).stopEmbeddedOnQuit === false) return;   /* [B04/SOL-018] undefined 默认 true（对齐 DEFAULT_SETTINGS） */
    for (const [id, rec] of [...running]) {
      if (typeof cancelAgentRestart === 'function') { try { cancelAgentRestart(id); } catch {} }
      if (rec.mode !== 'embedded' || !rec.pid) continue;
      rec.manual = true;
      cancelAutoRestart(id);
      killTree(rec.pid);
      const pids = recPids(rec);   /* [UC-065] 句柄退出即撤销未触发的 SIGKILL 兜底 */
      for (const p of (rec.procs || [])) if (p && typeof p.once === 'function') p.once('exit', () => clearKillTimersForPids(pids));
      running.delete(id);
    }
  }
  /* [N208-B4] 退出专用异步树杀：发起 killTree 与 procs kill 后有界等待进程真实退出（≤1.7s），
     到期对仍存活 POSIX 进程组补发 SIGKILL 并清理兜底 timer，保证主进程退出前子进程已被回收而非带着 timer 退出。
     内部只用真实 setTimeout（不经 lifecycle 注入 sleep），硬上界 ≤1.8s 不悬挂事件循环。 */
  async function stopAllEmbeddedAsync(opts = {}) {
    flushAllPtyIpc();
    for (const id of [...dockerFollowers.keys()]) stopDockerFollower(id);   /* 退出清理不遗留 logs -f 跟随进程 */
    const db = getDb();
    if ((db.settings || {}).stopEmbeddedOnQuit === false) return;   /* 与 stopAllEmbedded 开关一致 */
    const timeoutMs = Math.max(50, Math.min(1700, Number(opts.timeoutMs) || Number(deps.embeddedQuitTimeoutMs) || 1500));
    const isAliveFn = typeof deps.isPidAliveFn === 'function'
      ? deps.isPidAliveFn
      : (pid => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } });
    const safeAlive = pid => { try { return !!isAliveFn(pid); } catch { return false; } };
    const targets = [];
    for (const [id, rec] of [...running]) {
      if (typeof cancelAgentRestart === 'function') { try { cancelAgentRestart(id); } catch {} }
      if (rec.mode !== 'embedded' || !rec.pid) continue;
      rec.manual = true;
      try { cancelAutoRestart(id); } catch {}
      const exitedPids = new Set();
      for (const p of (rec.procs || [])) {
        const ppid = (p && p.pid) || rec.pid;
        if (p && typeof p.on === 'function') {
          const mark = () => exitedPids.add(ppid);
          p.on('exit', mark);
          p.on('close', mark);
        }
      }
      targets.push({ pid: rec.pid, pids: recPids(rec).filter(Boolean), exitedPids });
      try { killTree(rec.pid); } catch {}
      for (const p of (rec.procs || [])) { try { if (p && typeof p.kill === 'function') p.kill(); } catch {} }
      running.delete(id);
    }
    if (targets.length) { try { broadcastStatus(); } catch {} }
    if (!running.size) { try { stopMetrics(); } catch {} }
    const allPids = [...new Set(targets.flatMap(t => t.pids))];
    await new Promise(resolve => {
      let done = false, pollTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (pollTimer) clearTimeout(pollTimer);
        clearTimeout(capTimer);
        resolve();
      };
      const poll = () => {
        if (done) return;
        if (targets.every(t => t.exitedPids.has(t.pid) || !safeAlive(t.pid))) { finish(); return; }
        pollTimer = setTimeout(poll, 50);
      };
      const capTimer = setTimeout(finish, timeoutMs);
      if (capTimer && typeof capTimer.unref === 'function') capTimer.unref();
      poll();
    });
    if (platform !== 'win32') {
      for (const t of targets) {
        if (t.exitedPids.has(t.pid) || !safeAlive(t.pid)) continue;
        try { process.kill(-t.pid, 'SIGKILL'); } catch { try { process.kill(t.pid, 'SIGKILL'); } catch {} }
      }
    }
    clearKillTimersForPids(allPids);
  }
  /* ==================== pty 输入/尺寸 / Docker ==================== */
  function ptyWrite(p) {
    const { serviceId, data } = p || {};
    const rec = running.get(serviceId);
    if (!rec || !rec.pty) return { ok: false };
    try { rec.procs[0].write(String(data)); return { ok: true }; } catch { return { ok: false }; }
  }
  function ptyResize(p) {
    const { serviceId, cols, rows } = p || {};
    const rec = running.get(serviceId);
    if (!rec || !rec.pty) return { ok: false };
    try { rec.procs[0].resize(cols, rows); } catch {}
    return { ok: true };
  }
  function stopDockerFollower(serviceId) {
    const child = dockerFollowers.get(serviceId);
    if (!child) return;
    dockerFollowers.delete(serviceId);
    try { child.kill(); } catch {}
    /* cmd 包装层需按进程树回收；killTree 对不存在/已退出 pid 内部 try/catch 安全 */
    if (child.pid && child.exitCode == null && child.signalCode == null) { try { killTree(child.pid); } catch {} }
  }
  async function dockerAction(p) {
    const db = getDb();
    const { serviceId, action } = p || {};
    const svc = db.services.find(s => s.id === serviceId);
    if (!svc) return { ok: false, error: t('err.svcNotFound') };
    const map = { up: 'docker compose up -d', down: 'docker compose down', restart: 'docker compose restart', logs: 'docker compose logs -f --tail=200' };
    const cmd = map[action];
    if (!cmd) return { ok: false, error: 'unknown action' };
    if (action === 'logs' || action === 'down' || action === 'restart') stopDockerFollower(serviceId);   /* [UC-070] 防重复点击无限增生 */
    pushLog(serviceId, 'system', t('log.docker', { cmd }));
    const file = platform === 'win32' ? 'cmd.exe' : 'bash';
    const args = platform === 'win32' ? ['/d', '/c', `chcp 65001>nul & ${cmd}`] : ['-lc', cmd];
    /* [N208-B4] 传 childEnv(svc) 注入服务环境变量；logs 为长期跟随流立即返回，其余等待退出码反馈真实成败 */
    const child = spawnFn(file, args, { cwd: svc.path, env: childEnv(svc), windowsHide: true });
    let errTail = '';
    if (child.stdout) child.stdout.on('data', d => pushLog(serviceId, 'stdout', d.toString('utf8')));
    if (child.stderr) child.stderr.on('data', d => { const s = d.toString('utf8'); errTail = (errTail + s).slice(-2000); pushLog(serviceId, 'stderr', s); });
    if (action === 'logs') {
      child.on('error', err => pushLog(serviceId, 'system', t('log.procError', { msg: err.message })));
      dockerFollowers.set(serviceId, child);
      const onGone = () => {
        if (dockerFollowers.get(serviceId) === child) dockerFollowers.delete(serviceId);   /* 仅当前句柄才删，防旧事件误删新句柄 */
        clearKillTimersForPids([child.pid]);
      };
      child.on('exit', onGone);
      child.on('error', onGone);
      return { ok: true };
    }
    return new Promise(resolve => {
      let settled = false;
      const done = r => { if (settled) return; settled = true; resolve(r); };
      child.on('error', err => {
        pushLog(serviceId, 'system', t('log.procError', { msg: err.message }));
        done({ ok: false, error: String((err && err.message) || err) });
      });
      const onExit = code => {
        if (code === 0) done({ ok: true });
        else done({ ok: false, error: `docker compose exit ${code ?? 'null'}${errTail.trim() ? ': ' + errTail.trim().slice(-500) : ''}` });
      };
      child.on('exit', onExit);
      child.on('close', onExit);
    });
  }

  /* [N209-A] 全部启动统一后端编排：目标子集拓扑序 + 顺序 await launchWithDeps + 目标自身健康就绪门控，失败/降级如实汇总 */
  async function startAllOrchestrated() {
    const db = getDb();
    const activeSvcs = (db.services || []).filter(s => s && !s.archived);
    const byId = new Map();
    for (const s of activeSvcs) if (!byId.has(s.id)) byId.set(s.id, s);
    const targets = activeSvcs.filter(s => !running.has(s.id) && (s.commands || []).some(c => c && c.cmd && c.enabled !== false));
    const { order } = topoSortServices(targets);
    const started = [], failed = [], degradedSet = new Set();
    for (const id of order) {
      const s = byId.get(id);
      if (!s || running.has(id)) continue;
      try {
        const r = await launchWithDeps(id);
        if (r && r.ok !== false) {
          started.push(id);
          if (Array.isArray(r.degradedDependencies)) for (const d of r.degradedDependencies) if (d) degradedSet.add(String(d));
          /* launchWithDeps 只等前置依赖就绪；此处再对本次拉起目标自身的健康探针做就绪门控，确保下游在真实上游健康后再拉起 */
          if (s.health && s.health.type !== 'none' && running.has(id) && typeof waitReady === 'function') {
            let okReady = false;
            try { okReady = await waitReady(id, Math.max(10, Number(s.health.timeout) || 120) * 1000); } catch { okReady = false; }
            if (!okReady) degradedSet.add(String(s.name || id));
          }
        } else {
          failed.push({ id, name: s.name || id, error: String((r && r.error) || 'launch failed') });
        }
      } catch (e) {
        failed.push({ id, name: s.name || id, error: String((e && e.message) || e || 'launch failed') });
      }
    }
    return { ok: failed.length === 0, partial: failed.length > 0 && started.length > 0, started, failed, degradedDependencies: [...degradedSet] };
  }
  /* [N209-A] 全部停止编排（同步）：与 stopAllRunning 同清理前奏，逆拓扑先停依赖方并返回汇总 */
  function stopAllOrchestrated() {
    const db = getDb();
    const activeSvcs = (db.services || []).filter(s => s && !s.archived);
    for (const s of activeSvcs) {
      try { cancelAutoRestart(s.id); } catch {}
      if (typeof cancelAgentRestart === 'function') { try { cancelAgentRestart(s.id); } catch {} }
      stopDockerFollower(s.id);
    }
    const { order } = topoSortServices(activeSvcs);
    const stopped = [];
    for (const id of order.slice().reverse()) {
      if (!running.has(id)) continue;
      stopped.push(id);
      stopServiceById(id);
    }
    return { ok: true, stopped };
  }
  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js */
    ipcHandle('service:launch', (e, payload) => {
      const p = sanitizeDeep(payload) || {};
      if (p && p.serviceId === '__all_services__') return startAllOrchestrated();
      if (p.withDeps) return launchWithDeps(p.serviceId);
      return launchServiceById(p.serviceId, p.mode, p.terminalId);
    });
    ipcHandle('service:stop', (e, serviceId) => serviceId === '__all_services__' ? stopAllOrchestrated() : stopServiceByIdAsync(String(serviceId)));
    ipcHandle('service:stopCascade', (e, p) => ({ ok: true, stopped: cascadeStop(String((p || {}).id)) }));
    ipcHandle('pty:write', (e, p) => ptyWrite(p));
    ipcHandle('pty:resize', (e, p) => ptyResize(p));
    ipcHandle('docker:action', (e, p) => dockerAction(p));
  }

  return {
    running, exiting, urlState, urlTail,
    broadcastStatus, childEnv, killTree, detectUrls,
    launchServiceById, stopServiceById, stopServiceByIdAsync, launchWithDeps, cascadeStop,
    startAllRunning, stopAllRunning, startAllOrchestrated, stopAllOrchestrated, stopAllEmbedded, stopAllEmbeddedAsync,
    ptyWrite, ptyResize, dockerAction, flushPtyIpc, flushAllPtyIpc, registerIpc,
    stopDockerFollower, _dockerFollowersSize: () => dockerFollowers.size, _killTimersSize: () => killTimers.size,
    _collectTreePids: defaultCollectTreePids,
  };
}

module.exports = { createProcessService, validateSshTarget, buildTreeCollectBody };
