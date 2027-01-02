/** [N210-B/D 根因回归] Windows taskkill 树杀与壳 p.kill() 竞争导致孙进程孤儿残留端口：行为 RED→GREEN */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn } = require('child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const net = require('net');
const http = require('http');
const { createProcessService } = require('../../scripts/process-service.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function baseDeps(extra = {}) {
  const db = { services: [], terminals: [], settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true } };
  return {
    db,
    deps: Object.assign({
      getDb: () => db, send: () => {}, t: k => k, pushLog: () => {}, rotateIfNeeded: () => {},
      sanitizeDeep: v => v, resolveEnvValue: v => String(v == null ? '' : v), whichSync: () => null, asQuote: s => `"${s}"`,
      ptyMod: null, vault: { key: null, blob: null, data: { secrets: {} } },
      recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
      startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true,
      cancelAutoRestart: () => {}, cancelAgentRestart: () => {}, maybeAutoRestart: () => {},
      startMetrics: () => {}, stopMetrics: () => {}, getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
      platform: 'win32', existsSync: () => false, homedir: () => os.tmpdir(), isQuitting: () => false,
    }, extra),
  };
}

test('ORPHAN-U1 确定性模拟 Windows 竞争：壳不得先于 taskkill /T 被杀；stopServiceByIdAsync 须确认整树无残留', async () => {
  const procTable = { rootAlive: false, childAlive: false };
  let wrapperHandle = null;
  let exitEmitted = false;
  const emitWrapperExit = code => {
    if (exitEmitted) return;
    exitEmitted = true;
    wrapperHandle.exitCode = code;
    wrapperHandle.emit('exit', code);
  };

  const spawnFn = (cmd, _args) => {
    if (cmd === 'taskkill') {
      const tc = new EventEmitter();
      tc.unref = () => {};
      // 模拟真实 taskkill 进程启动延迟 40ms：只有父壳仍存活时 /T 才能枚举并杀掉子树；若父壳已被 p.kill 提前杀死则子进程成孤儿残留
      setTimeout(() => {
        if (procTable.rootAlive) {
          procTable.rootAlive = false;
          procTable.childAlive = false;
          emitWrapperExit(1);
          tc.emit('exit', 0);
        } else {
          tc.emit('exit', 128);   // ERROR_PROC_NOT_FOUND：父已死，无法按 /pid 枚举整棵树
        }
      }, 40);
      return tc;
    }
    // cmd.exe 壳进程 spawn
    procTable.rootAlive = true;
    procTable.childAlive = true;   // 壳派生的孙 node 进程
    const c = new EventEmitter();
    c.pid = 1001; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.exitCode = null; c.signalCode = null; c.unref = () => {};
    c.kill = () => {
      // Windows TerminateProcess 立即杀死壳，孙 node 未杀成孤儿
      procTable.rootAlive = false;
      setTimeout(() => emitWrapperExit(1), 0);
    };
    wrapperHandle = c;
    return c;
  };

  const { db, deps } = baseDeps({
    spawnFn,
    isPidAliveFn: pid => (pid === 1002 ? procTable.childAlive : procTable.rootAlive),
    collectTreePidsFn: async () => (procTable.childAlive || procTable.rootAlive ? [1002] : []),
  });
  db.services.push({ id: 'svc', name: 'svc', path: 'D:/svc', host: 'local', type: 'generic', commands: [{ id: 'c', cmd: 'node app.js', enabled: true, exec: 'and' }], health: { type: 'none' } });
  const svc = createProcessService(deps);
  const lr = svc.launchServiceById('svc');
  assert.equal(lr.ok, true);
  assert.equal(procTable.rootAlive && procTable.childAlive, true);

  const r = await svc.stopServiceByIdAsync('svc', { timeoutMs: 2000, pollMs: 20 });
  await sleep(80);
  assert.equal(r.ok, true);
  assert.equal(procTable.childAlive, false, `孙进程不得成为孤儿残留存活（当前 childAlive=${procTable.childAlive}，模拟父壳被 p.kill 提前杀后 taskkill 未能杀子树）`);
  assert.equal(r.exited, true, 'stopServiceByIdAsync 确认整树退出后返回 exited:true');
  assert.equal(svc.exiting.has('svc'), false, 'onProcExit 完成退出记账清理');
});

test('ORPHAN-U2 stopServiceByIdAsync 在壳已退但孙进程仍存活窗口不得提前 resolve exited:true（注入采集函数）', async () => {
  const t0 = Date.now();
  const { deps } = baseDeps({
    isPidAliveFn: pid => (pid === 555001 ? (Date.now() - t0 < 200) : false),
    collectTreePidsFn: async () => [555001],
  });
  const psvc = createProcessService(deps);
  // 壳进程直接子句柄在 20ms 后即退出（无 pid 匹配句柄 → isPidAliveFn(999001)=false 视为已退）
  psvc.running.set('s', { mode: 'embedded', pid: 999001, procs: [{ pid: 999001, kill() {} }], startedAt: 1, token: 3, manual: false });

  const st0 = Date.now();
  const r = await psvc.stopServiceByIdAsync('s', { timeoutMs: 2000, pollMs: 20 });
  const elapsed = Date.now() - st0;
  assert.equal(r.ok, true);
  assert.equal(r.timedOut, false);
  assert.equal(r.exited, true);
  assert.ok(elapsed >= 180, `孙进程在 200ms 内仍被 isPidAliveFn 判定存活，stopServiceByIdAsync 不得提前 resolve（实际仅等待 ${elapsed}ms 就返回 exited:true）`);
});

test('ORPHAN-REAL 本机 Windows 真实 cmd→node HTTP 孙进程：异步停止后孙进程不残留且端口立即可重绑', { skip: process.platform !== 'win32', timeout: 45000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-tree-kill-'));
  const marker = 'n210-grand-marker-' + process.pid + '-' + Date.now() + '.js';
  const childFile = path.join(tmp, marker);
  fs.writeFileSync(childFile, [
    "const http = require('http');",
    'const port = Number(process.argv[2]);',
    "http.createServer((q, r) => { r.writeHead(200); r.end('ok'); }).listen(port, '127.0.0.1');",
    'setInterval(()=>{}, 1000);',
  ].join('\n'), 'utf8');

  const freePort = await new Promise((res, rej) => {
    const s = net.createServer(); s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });

  const db = {
    services: [{ id: 'real-tree', name: 'real-tree', path: tmp, host: 'local', type: 'generic', commands: [{ id: 'c', cmd: `node ${childFile} ${freePort}`, enabled: true, exec: 'and' }], health: { type: 'none' }, env: [] }],
    terminals: [], settings: { launchMode: 'embedded', stopEmbeddedOnQuit: true },
  };
  const svc = createProcessService({
    getDb: () => db, send: () => {}, t: k => k, pushLog: () => {}, rotateIfNeeded: () => {}, sanitizeDeep: v => v,
    resolveEnvValue: v => String(v == null ? '' : v), whichSync: () => null, asQuote: s => `"${s}"`, ptyMod: null,
    vault: { key: null, data: { secrets: {} } }, recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true, cancelAutoRestart: () => {},
    maybeAutoRestart: () => {}, startMetrics: () => {}, stopMetrics: () => {}, getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    spawnFn: (cmd, args, o) => spawn(cmd, args, o), platform: process.platform, existsSync: fs.existsSync, homedir: () => os.homedir(),
  });

  const querySurvivors = () => new Promise(resolve => {
    const ps = `$items = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${marker}') -and $_.ProcessId -ne $PID } | Select-Object -ExpandProperty ProcessId); $s = ConvertTo-Json -Compress -InputObject @($items); [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)))`;
    const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    c.stdout.on('data', d => { out += d.toString('utf8'); });
    c.on('error', () => resolve([]));
    c.on('close', () => {
      try { const j = JSON.parse(Buffer.from(out.trim(), 'base64').toString('utf8')); resolve((Array.isArray(j) ? j : [j]).map(Number).filter(Boolean)); }
      catch { resolve([]); }
    });
  });

  try {
    const lr = svc.launchServiceById('real-tree');
    assert.equal(lr.ok, true);
    // 等待 HTTP 200 证明孙进程真实监听端口
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      await sleep(100);
      up = await new Promise(res => {
        const q = http.get({ host: '127.0.0.1', port: freePort, timeout: 500, agent: false }, r => { r.resume(); res(r.statusCode === 200); });
        q.on('error', () => res(false)); q.on('timeout', () => { q.destroy(); res(false); });
      });
    }
    assert.equal(up, true, '孙 node 服务已监听端口');
    const beforePids = await querySurvivors();
    assert.ok(beforePids.length >= 1, '停止前确认存在孙 node 进程');

    const r = await svc.stopServiceByIdAsync('real-tree', { timeoutMs: 6000, pollMs: 50 });
    assert.equal(r.ok, true);
    assert.equal(r.timedOut, false);
    assert.equal(r.exited, true);

    await sleep(100);
    const afterPids = await querySurvivors();
    assert.equal(afterPids.length, 0, `停止后不得残留孤儿孙 node 进程，实际仍存活 PID=${JSON.stringify(afterPids)}（旧代码 p.kill 提前杀 cmd 壳导致 taskkill /T 漏杀孙进程）`);
    // 端口立即可 bind（无任何重试直接一次 bind）
    const canBind = await new Promise(res => {
      const s = net.createServer();
      s.once('error', () => res(false));
      s.listen(freePort, '127.0.0.1', () => s.close(() => res(true)));
    });
    assert.equal(canBind, true, `停止返回后端口 ${freePort} 必须立即可以重新绑定`);
  } finally {
    try {
      const left = await querySurvivors();
      for (const pid of left) spawn('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
      await sleep(500);
      for (const pid of left) { try { process.kill(pid); } catch {} }
    } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});
