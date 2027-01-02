/** [N35] 资源监控采样领域服务（自 main.js 迁出）：进程树快照（Win/Linux/mac）、CPU/内存采样与历史、
 *  自适应采样间隔、自调度定时器与代次守卫。
 *  主进程状态/回调经 deps 注入：getDb()、running(Map)、hasWindow()、SMOKE、send(ch,payload)、
 *  evalThresholdAlerts()；可选 now() 时钟注入（单测用，默认 Date.now）与 snapshotProcesses() 覆盖。
 *  Prometheus HTTP 服务（startMetricsServer，[N123] 自 main.js 归位）与 IPC 注册（metrics:history）。
 *  HTTP 服务依赖经 deps 注入：closeHttpServer/listenHttp（默认 scripts/http-lifecycle-lib.js）、
 *  coercePort/eqToken（默认 scripts/util-lib.js）、appVersion()（默认 ''）、healthState(Map，默认空表）。 */
const { spawn } = require('child_process');
const http = require('http');
const { closeHttpServer: defaultCloseHttp, listenHttp: defaultListenHttp } = require('./http-lifecycle-lib.js');
const { coercePort: defaultCoercePort, eqToken: defaultEqToken } = require('./util-lib.js');

/* [UC-072] 子进程输出采集共享实现（metrics capture 与 agent runCapture 共同委托，避免超时/上限/收尾逻辑漂移）。
 * overflowMode:
 *  - 'discard'（metrics 快照默认）：超过 maxBytes 立即 kill 并丢弃整段（返回 ''），绝不交付半截 JSON；
 *  - 'truncate'（agent 取证默认）：最多保留 maxBytes 字节前缀，进程 close/超时/error 时返回已采集部分。 */
function captureProcess(file, args, opts = {}) {
  const {
    timeoutMs = 15000,
    maxBytes = 16 * 1024 * 1024,
    spawnFn = (...a) => spawn(...a),
    overflowMode = 'discard',
  } = opts;
  return new Promise(resolve => {
    const chunks = [];
    let totalBytes = 0, truncated = false, done = false, timer = null, child;
    const fin = () => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      if (truncated && overflowMode === 'discard') {
        console.warn(`[LSM] metrics: ${file} 输出超过 ${maxBytes} 字节上限，丢弃本次不完整快照`);
        resolve('');
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    try { child = spawnFn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return resolve(''); }
    timer = setTimeout(() => { try { child.kill(); } catch {} fin(); }, timeoutMs);
    if (child.stdout) child.stdout.on('data', d => {
      if (done || truncated) return;
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8');
      /* [UC-029] Buffer 分块累计避免跨 chunk UTF-8 截成替换字符 */
      if (overflowMode === 'truncate') {
        const remain = maxBytes - totalBytes;
        if (remain <= 0) return;
        const slice = buf.length > remain ? buf.subarray(0, remain) : buf;
        chunks.push(slice); totalBytes += slice.length;
        return;
      }
      if (totalBytes + buf.length > maxBytes) {
        truncated = true;
        try { child.kill(); } catch {}
        fin();
        return;
      }
      chunks.push(buf); totalBytes += buf.length;
    });
    child.on('error', fin);
    child.on('close', fin);
  });
}

function createMetricsService(deps) {
  const { getDb, running, hasWindow, SMOKE, send, evalThresholdAlerts } = deps;
  const nowMs = typeof deps.now === 'function' ? deps.now : Date.now;
  const closeHttpServer = typeof deps.closeHttpServer === 'function' ? deps.closeHttpServer : defaultCloseHttp;
  const listenHttp = typeof deps.listenHttp === 'function' ? deps.listenHttp : defaultListenHttp;
  const coercePort = typeof deps.coercePort === 'function' ? deps.coercePort : defaultCoercePort;
  const eqToken = typeof deps.eqToken === 'function' ? deps.eqToken : defaultEqToken;
  const appVersion = typeof deps.appVersion === 'function' ? deps.appVersion : () => '';
  const healthState = deps.healthState || new Map();
  const resolveEnvValue = typeof deps.resolveEnvValue === 'function' ? deps.resolveEnvValue : (v => v);

  const metrics = { timer: null, prev: new Map(), lastTs: 0, gen: 0 };
  const lastMetrics = new Map();
  const metricsHistory = new Map();

  /* [UC-072] 委托共享 captureProcess；保留 15s 默认超时与 16MB 上限及超限丢弃不完整 JSON 语义 */
  function capture(file, args, timeoutMs = 15000, maxBytes = 16 * 1024 * 1024) {
    return captureProcess(file, args, {
      timeoutMs, maxBytes, overflowMode: 'discard',
      spawnFn: deps.spawnFn || ((...a) => spawn(...a)),
    });
  }

  function metricsInterval() {          /* [D-02] 采样频率与规模解耦（PowerShell 采样有进程冷启动成本） */
    const n = running.size;
    return n >= 20 ? 15000 : n >= 5 ? 10000 : 5000;
  }
  function parsePsJson(s) { if (!s) return []; try { const j = JSON.parse(s); return Array.isArray(j) ? j : [j]; } catch { return []; } }
  async function snapshotWin() {
    /* [D-02] 合并为单条 CIM 查询（原每 5s 拉起 2 个 PowerShell 进程）：UserMode+KernelTime（100ns）直接折算 CPU 秒，
       语义与 Get-Process CPU 等价且免去第二次完整进程枚举 */
    const cim = await capture('powershell.exe', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,UserModeTime,KernelModeTime | ConvertTo-Json -Compress']);
    if (!cim) return null;
    let rows;
    try { const j = JSON.parse(cim); rows = Array.isArray(j) ? j : [j]; }
    catch { console.warn('[LSM] metrics: CIM JSON 解析失败，跳过本次采样（保留既有指标）'); return null; }   /* [UC-029] 损坏 JSON 告警并跳过，不当作空进程静默 */
    const map = new Map();
    for (const p of rows) {
      const pid = Number(p.ProcessId); if (!pid) continue;
      const cpuSecs = (Number(p.UserModeTime) || 0) / 1e7 + (Number(p.KernelModeTime) || 0) / 1e7;
      map.set(pid, { ppid: Number(p.ParentProcessId) || 0, mem: Number(p.WorkingSetSize) || 0, cpuSecs });
    }
    return map.size ? map : null;
  }
  async function snapshotLinux() {   /* [B09/SOL-096] 异步受限并发池读取 /proc/<pid>/stat + 总预算超时，不再在主线程同步逐进程读文件阻塞 */
    const map = new Map();
    const procFs = deps.fsp || require('fs/promises');
    let dirs;
    try { dirs = await procFs.readdir('/proc'); } catch { return map; }
    const pids = (Array.isArray(dirs) ? dirs : []).filter(d => /^\d+$/.test(d)).map(Number);
    const CONCURRENCY = 8;
    const budgetMs = Number.isFinite(deps.procSampleTimeoutMs) && deps.procSampleTimeoutMs > 0 ? deps.procSampleTimeoutMs : 1500;
    const deadline = Date.now() + budgetMs;
    let idx = 0;
    const worker = async () => {
      while (idx < pids.length) {
        if (Date.now() > deadline) return;   /* 超时预算耗尽即返回已收集部分，不拖慢下一轮 */
        const pid = pids[idx++];
        let st;
        try { st = await procFs.readFile(`/proc/${pid}/stat`, 'utf8'); } catch { continue; }
        const close = st.lastIndexOf(')');
        if (close < 0) continue;
        const rest = st.slice(close + 2).split(' ');
        map.set(pid, { ppid: Number(rest[1]) || 0, cpuSecs: ((Number(rest[11]) || 0) + (Number(rest[12]) || 0)) / 100, mem: (Number(rest[21]) || 0) * 4096 });
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(CONCURRENCY, pids.length)) }, () => worker()));
    return map;
  }
  async function snapshotMac() {
    const out = await capture('ps', ['-axo', 'pid=,ppid=,pcpu=,rss=']);
    if (!out) return null;
    const map = new Map();
    for (const line of String(out).split('\n')) {
      const m = line.trim().split(/\s+/);
      if (m.length < 4 || !Number(m[0])) continue;
      map.set(Number(m[0]), { ppid: Number(m[1]) || 0, cpuPct: Number(m[2]) || 0, mem: (Number(m[3]) || 0) * 1024 });
    }
    return map;
  }
  const snapshotProcesses = typeof deps.snapshotProcesses === 'function' ? deps.snapshotProcesses : async function snapshotProcesses() {
    const plat = deps.platform || process.platform;   /* [B09/SOL-096] 支持 platform 注入便于跨平台测试 */
    if (plat === 'win32') return snapshotWin();
    if (plat === 'darwin') return snapshotMac();
    return snapshotLinux();
  };
  async function sampleMetrics() {
    try {
      if (!running.size || (!hasWindow() && !SMOKE)) return;
      const db = getDb();
      const byId = new Map();   /* [UC-104] 每次采样构建一次索引，循环内 O(1) 查询（保留 find 首个匹配语义） */
      for (const s of (db.services || [])) if (s && !byId.has(s.id)) byId.set(s.id, s);
      const targets = [];
      for (const [id, rec] of running) {
        if (!rec.pid) continue;
        const svc = byId.get(id);
        if (svc && svc.host && svc.host !== 'local') continue;
        targets.push({ id, pid: rec.pid });
      }
      if (!targets.length) return;
      const snap = await snapshotProcesses();
      if (!snap || !snap.size) return;
      const now = nowMs();
      const dt = metrics.lastTs ? Math.max(0.5, (now - metrics.lastTs) / 1000) : 0;
      const children = new Map();
      for (const [pid, info] of snap) { if (!children.has(info.ppid)) children.set(info.ppid, []); children.get(info.ppid).push(pid); }
      const out = {};
      for (const tg of targets) {
        const stack = [tg.pid], seen = new Set(), pids = [];
        while (stack.length) {
          const p = stack.pop();
          if (seen.has(p) || !snap.has(p)) continue;
          seen.add(p); pids.push(p);
          const kids = children.get(p);
          if (kids) for (const k of kids) stack.push(k);
        }
        let mem = 0, cpuSecs = 0, cpuPct = null;
        for (const p of pids) {
          const i = snap.get(p);
          mem += i.mem || 0;
          if (i.cpuSecs != null) cpuSecs += i.cpuSecs;
          else if (i.cpuPct != null) cpuPct = (cpuPct || 0) + i.cpuPct;
        }
        let cpu = null;
        if (cpuPct != null) cpu = cpuPct;
        else if (dt > 0 && metrics.prev.has(tg.id)) cpu = ((cpuSecs - metrics.prev.get(tg.id)) / dt) * 100;
        metrics.prev.set(tg.id, cpuSecs);
        out[tg.id] = { cpu: cpu == null ? null : Math.max(0, Math.round(cpu * 10) / 10), mem: Math.round(mem / 1048576), procs: pids.length };
        lastMetrics.set(tg.id, out[tg.id]);
        const arr = metricsHistory.get(tg.id) || [];
        arr.push({ t: now, cpu: out[tg.id].cpu, mem: out[tg.id].mem, procs: out[tg.id].procs });   /* [UC-027] 保留 procs 供 procs 阈值规则求值 */
        if (arr.length > 720) arr.splice(0, arr.length - 720);
        metricsHistory.set(tg.id, arr);
      }
      metrics.lastTs = now;
      send('service:metrics', out);
      evalThresholdAlerts();
    } catch {}
  }
  function startMetrics() {
    if (metrics.timer) return;
    const gen = ++metrics.gen;
    const tick = async () => {
      if (gen !== metrics.gen) return;
      try { await sampleMetrics(); } catch (e) { console.warn('[LSM] metrics:', e.message); }
      if (gen !== metrics.gen) return;   /* stop 后采样返回：不再续调度 */
      metrics.timer = setTimeout(tick, metricsInterval());   /* 自调度：interval 随规模自适应 */
    };
    metrics.timer = setTimeout(tick, metricsInterval());
  }
  function stopMetrics() { metrics.gen++; clearTimeout(metrics.timer); metrics.timer = null; metrics.lastTs = 0; }

  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js */
    ipcHandle('metrics:history', () => Object.fromEntries(metricsHistory));
  }

  /* [N123] Prometheus /metrics HTTP 服务（自 main.js 归位）：串行重启链 + Bearer 鉴权 + 指标文本生成 */
  let metricsSrv = null;
  let metricsSrvChain = Promise.resolve();
  function startMetricsServer() {
    metricsSrvChain = metricsSrvChain.then(startMetricsServerNow, startMetricsServerNow)
      .catch(e => console.warn('[LSM] metrics 重启失败:', e.message));
    return metricsSrvChain;
  }
  async function startMetricsServerNow() {
    if (metricsSrv) { const old = metricsSrv; metricsSrv = null; await closeHttpServer(old); }
    const db = getDb();
    const cfg = (db && db.settings && db.settings.metrics) || {};
    if (!cfg.enabled) return;
    const host = cfg.bind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
    const port = coercePort(cfg.port, 9927);
    if (host === '0.0.0.0' && !cfg.token) console.warn('[LSM] /metrics 绑定 0.0.0.0 且未设 metrics.token——服务清单/健康对所有网段可见（docs/07）');
    const srv = http.createServer((req, res) => {
      if (req.url.split('?')[0] !== '/metrics') { res.writeHead(404); return res.end(); }
      /* [S-08] 可选 Bearer 鉴权：配置 settings.metrics.token 后启用（Prometheus scrape_config 原生支持 bearer_token） */
      if (cfg.token) {
        const expected = resolveEnvValue(cfg.token);   /* [UC-013] 保险库 ${SECRET:} 引用先解析为真实 secret */
        const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!expected || !eqToken(got, expected)) {   /* 引用解析为空（如保险库锁定）fail-closed 拒绝；[O-6] 常时比较 */
          res.writeHead(403); return res.end('forbidden');
        }
      }
      const escL = s => String(s).replace(/([\\"]|\n)/g, c => c === '\n' ? '\\n' : '\\' + c);
      const L = ['# HELP lsm_info OpsDeck build info', '# TYPE lsm_info gauge',
        `lsm_info{version="${appVersion()}",platform="${process.platform}"} 1`];
      const byId = new Map();   /* [UC-104] /metrics 抓取同样避免循环内 find O(N²) */
      for (const s of (db.services || [])) if (s && !byId.has(s.id)) byId.set(s.id, s);
      for (const [id] of running) {
        const svc = byId.get(id);
        if (!svc) continue;
        const n = escL(svc.name), m = lastMetrics.get(id) || {}, hs = healthState.get(id);
        L.push(`lsm_service_up{name="${n}"} 1`,
          `lsm_service_health_ready{name="${n}"} ${hs === 'ready' ? 1 : 0}`,
          `lsm_service_health_state{name="${n}",state="${hs || 'off'}"} 1`,
          `lsm_service_cpu_percent{name="${n}"} ${m.cpu ?? 'NaN'}`,
          `lsm_service_mem_bytes{name="${n}"} ${Math.round((Number(m.mem) || 0) * 1048576)}`   /* [B09/SOL-094] 内部 mem 为 MB，Prometheus _bytes 指标换算为真实字节 */,
          `lsm_service_processes{name="${n}"} ${m.procs ?? 0}`);
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(L.join('\n') + '\n');
    });
    srv.on('error', e => console.warn('[LSM] metrics:', e.message));
    metricsSrv = srv;
    try {
      await listenHttp(srv, port, host);   /* [UC-068] EADDRINUSE 等失败由 listenHttp reject */
    } catch (e) {
      if (metricsSrv === srv) metricsSrv = null;
      try { await closeHttpServer(srv); } catch {}
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }

  return { metrics, lastMetrics, metricsHistory, metricsInterval, parsePsJson, snapshotProcesses, sampleMetrics, startMetrics, stopMetrics, registerIpc, startMetricsServer };
}

module.exports = { createMetricsService, captureProcess };
