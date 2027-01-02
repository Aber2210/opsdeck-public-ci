/** B09 更新链（302 受控跟随/NSIS zip 阻断/流中断清理）/指标字节单位与异步采样/parity 双引号扫描/资源释放注册/依赖闭包线性化/注释整洁 回归测试（N150） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const cp = require('child_process');
const { Readable } = require('stream');
const { createUpdateService, shouldUseElectronAutoUpdater } = require('../../scripts/update-service.js');
const { createMetricsService } = require('../../scripts/metrics-service.js');
const { createDataService } = require('../../scripts/data-service.js');
const { preloadMap, bridgeMap } = require('../../scripts/parity-report.js');
const { depClosure } = require('../../scripts/dep-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const readRoot = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
function startHttp(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, close: () => new Promise(r => { try { srv.closeAllConnections(); } catch {} srv.close(() => r()); }) }));
  });
}

test('B09 SOL-023（P1）：zip 便携模式不启用 NsisUpdater autoUpdater；手动 ghDownload 受控跟随资产 302 并跨域剥离 PAT、下载 zip 字节完整', async () => {
  // A. NSIS updater 仅对含 nsis target 的发布配置启用；当前 package.json 为 win target ['zip'] → 不实例化 autoUpdater
  assert.equal(typeof shouldUseElectronAutoUpdater, 'function', 'update-service 导出 shouldUseElectronAutoUpdater 纯函数');
  assert.equal(shouldUseElectronAutoUpdater({ win: { target: ['zip'] } }), false, '仅 zip target 不使用 NSIS autoUpdater');
  assert.equal(shouldUseElectronAutoUpdater({ win: { target: ['nsis'] } }), true, '含 nsis target 正常允许 autoUpdater');
  assert.equal(shouldUseElectronAutoUpdater({ win: { target: [{ target: 'nsis' }] } }), true);
  assert.equal(shouldUseElectronAutoUpdater({}), true, '未显式限制 target 时默认 nsis 语义');
  const pkgNow = JSON.parse(readRoot('package.json'));
  assert.equal(shouldUseElectronAutoUpdater(pkgNow.build || {}), false, '当前项目 zip-only 配置下 electron-updater 不应被实例化');
  const mainSrc = readRoot('main.js');
  assert.ok(mainSrc.includes('shouldUseElectronAutoUpdater'), 'main.js 通过 shouldUseElectronAutoUpdater 守卫 autoUpdater 初始化');
  assert.doesNotMatch(mainSrc, /if\s*\(app\.isPackaged\)\s*\{\s*autoUpdater\s*=/, 'main.js 不再无条件对打包版启用 autoUpdater');

  // B. 两个不同 origin 的本地 HTTP server 模拟 GitHub API 302 → 对象存储/CDN 资产 200（fetchFn 模拟 safeFetch 的 manual 不自动跟随 302）
  const zipBytes = crypto.randomBytes(8192);
  const seen = { assetAuth: null, cdnAuth: 'unset', loopCount: 0 };
  const sCdn = await startHttp((req, res) => {
    if (req.url === '/cdn/asset.zip') { seen.cdnAuth = req.headers.authorization || null; res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.end(zipBytes); return; }
    res.writeHead(404); res.end();
  });
  let loopUrl = '';
  const sApi = await startHttp((req, res) => {
    if (req.url === '/repos/o/r/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tag_name: 'v9.9.9', assets: [{ name: 'OpsDeck-9.9.9-win.zip', url: 'https://api.github.com/repos/o/r/releases/assets/99', size: zipBytes.length }, { name: 'SHA256SUMS', url: 'https://api.github.com/repos/o/r/releases/assets/100' }] }));
      return;
    }
    if (req.url === '/repos/o/r/releases/assets/100') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${crypto.createHash('sha256').update(zipBytes).digest('hex')}  OpsDeck-9.9.9-win.zip\n`);
      return;
    }
    if (req.url === '/repos/o/r/releases/assets/99') {
      seen.assetAuth = req.headers.authorization || null;
      res.writeHead(302, { Location: `http://127.0.0.1:${sCdn.port}/cdn/asset.zip` }); res.end(); return;
    }
    if (req.url === '/loop') { seen.loopCount++; res.writeHead(302, { Location: loopUrl }); res.end(); return; }
    if (req.url === '/badscheme') { res.writeHead(302, { Location: 'file:///C:/Windows/win.ini' }); res.end(); return; }
    res.writeHead(404); res.end();
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b09-upd-'));
  const dlDir = path.join(tmp, 'dl'); fs.mkdirSync(dlDir, { recursive: true });
  const pkgPath = path.join(tmp, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify({ build: { publish: [{ provider: 'github', owner: 'o', repo: 'r' }] } }));
  loopUrl = `http://127.0.0.1:${sApi.port}/loop`;
  // 模拟生产 safeFetch（不跟随 302）但将 api.github.com 重定向到本地 mock server
  const manualFetchFn = (url, opts = {}) => {
    const realUrl = String(url).replace('https://api.github.com', `http://127.0.0.1:${sApi.port}`);
    return fetch(realUrl, Object.assign({}, opts, { redirect: 'manual' }));
  };
  try {
    const svc = createUpdateService({
      getDb: () => ({ settings: { update: { ghToken: 'PAT_SECRET_123' } } }),
      t: k => k, app: { getVersion: () => '9.9.8' }, autoUpdater: null, auditLog() {},
      resolveEnvValue: v => v, packageJsonPath: pkgPath, downloadsDir: () => dlDir, fetchFn: manualFetchFn,
    });
    const r = await svc.updateGhDownload();
    assert.equal(r.ok, true, `资产 302 跟随下载应成功（实际 ${JSON.stringify(r)}）`);
    assert.ok(fs.existsSync(r.path), '下载目标 zip 文件存在');
    assert.ok(fs.readFileSync(r.path).equals(zipBytes), '下载 zip 字节完整无损');
    assert.equal(seen.assetAuth, 'Bearer PAT_SECRET_123', '首跳 GitHub API 携带 PAT');
    assert.equal(seen.cdnAuth, null, '跨 origin 重定向到 CDN 时必须剥离 Authorization PAT 头防泄露');

    // 302 循环超限拒绝且不产生残留文件
    const beforeFiles = fs.readdirSync(dlDir).slice();
    // 将 asset URL 指向 loop 验证循环重定向拒绝
    const loopSvc = createUpdateService({
      getDb: () => ({ settings: { update: { ghToken: 'PAT_SECRET_123' } } }), t: k => k, app: { getVersion: () => '9.9.8' },
      autoUpdater: null, auditLog() {}, resolveEnvValue: v => v, packageJsonPath: pkgPath, downloadsDir: () => dlDir,
      fetchFn: async (url, opts) => {
        if (String(url).includes('/releases/latest')) return new globalThis.Response(JSON.stringify({ assets: [{ name: 'loop-win.zip', url: loopUrl, size: 10 }, { name: 'SHA256SUMS', url: 'https://sums.example.test/loop-sums' }] }), { status: 200 });
        return manualFetchFn(url, opts);
      },
    });
    const rl = await loopSvc.updateGhDownload();
    assert.equal(rl.ok, false, '无限 302 循环重定向超过上限应返回 ok:false');
    assert.ok(seen.loopCount <= 12, '重定向跳数受上限约束不无限请求');
    const afterFiles = fs.readdirSync(dlDir);
    assert.ok(!afterFiles.includes('loop-win.zip'), '失败的下载不留下半截目标 zip');
    assert.ok(afterFiles.every(f => beforeFiles.includes(f) || (!f.endsWith('.zip') && !f.includes('.part'))), '失败下载不残留 .part 临时文件');

    // autoUpdater 为 null 时 updateInstall 不会触发任何 NSIS 执行器
    assert.deepEqual(svc.updateInstall(), { ok: false });
  } finally {
    await sApi.close(); await sCdn.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('B09 SOL-052：updateGhDownload 下载流中途 error 通过 pipeline 传播，Promise 快速 settle 返回 ok:false 且无半截 zip/.part 残留', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b09-52-'));
  const dlDir = path.join(tmp, 'dl'); fs.mkdirSync(dlDir, { recursive: true });
  const pkgPath = path.join(tmp, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify({ build: { publish: [{ provider: 'github', owner: 'o', repo: 'r' }] } }));
  try {
    const svc = createUpdateService({
      getDb: () => ({ settings: { update: {} } }), t: k => k, app: { getVersion: () => '1.0.0' }, autoUpdater: null,
      auditLog() {}, resolveEnvValue: v => v, packageJsonPath: pkgPath, downloadsDir: () => dlDir,
      fetchFn: async (url) => {
        if (String(url).includes('/releases/latest'))
          return { ok: true, status: 200, json: async () => ({ assets: [{ name: 'broken-win.zip', url: 'https://assets.example.test/broken.zip', size: 100 }, { name: 'SHA256SUMS', url: 'https://sums.example.test/s1' }] }) };
        const webBody = new globalThis.ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('PARTIAL'));
            setTimeout(() => { try { controller.error(new Error('MID_STREAM_BOOM')); } catch {} }, 20);
          },
        });
        return { ok: true, status: 200, headers: { get: () => null }, body: webBody };
      },
    });
    const r = await Promise.race([svc.updateGhDownload(), sleep(1500).then(() => 'HUNG_TIMEOUT')]);
    assert.notEqual(r, 'HUNG_TIMEOUT', '源流失效后 Promise 必须 settle，不能因 pipe 不转发错误而永久悬挂');
    assert.equal(r.ok, false, '流中途错误返回 ok:false');
    assert.ok(String(r.error || '').includes('MID_STREAM_BOOM'), `错误消息透传源流失效原因（实际 ${r.error}）`);
    const files = fs.readdirSync(dlDir);
    assert.ok(!files.some(f => f.endsWith('.zip')), `失败下载不得残留半截 zip（实际 ${files.join(',')}）`);
    assert.ok(!files.some(f => f.includes('.part')), `失败下载后临时 .part 文件已清理（实际 ${files.join(',')}）`);

    // 同时兼容 Node Readable body 的错误传播
    const nodeSvc = createUpdateService({
      getDb: () => ({ settings: { update: {} } }), t: k => k, app: { getVersion: () => '1.0.0' }, autoUpdater: null,
      auditLog() {}, resolveEnvValue: v => v, packageJsonPath: pkgPath, downloadsDir: () => dlDir,
      fetchFn: async (url) => {
        if (String(url).includes('/releases/latest'))
          return { ok: true, status: 200, json: async () => ({ assets: [{ name: 'node-win.zip', url: 'https://assets.example.test/n.zip', size: 100 }, { name: 'SHA256SUMS', url: 'https://sums.example.test/s2' }] }) };
        const rs = new Readable({ read() {} });
        rs.push('N');
        setTimeout(() => rs.destroy(new Error('NODE_STREAM_ERR')), 10);
        return { ok: true, status: 200, headers: { get: () => null }, body: rs };
      },
    });
    const r2 = await Promise.race([nodeSvc.updateGhDownload(), sleep(1500).then(() => 'HUNG_TIMEOUT')]);
    assert.notEqual(r2, 'HUNG_TIMEOUT', 'Node Readable 源 error 同样 settle');
    assert.equal(r2.ok, false);
    assert.ok(!fs.readdirSync(dlDir).some(f => f.endsWith('.zip')), '无残留损坏 zip');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('B09 SOL-055：parity-report preloadMap/bridgeMap 与主扫描同时识别单双引号；双引号改坏通道名时报缺失而非漏扫', async () => {
  const pm = preloadMap(`contextBridge.exposeInMainWorld("api", {
    getData: () => ipcRenderer.invoke("data:get"),
    onSt: (cb) => ipcRenderer.on("service:status", cb),
  });`);
  assert.deepEqual(pm.getData, { kind: 'invoke', channel: 'data:get' }, 'preloadMap 识别双引号 invoke');
  assert.deepEqual(pm.onSt, { kind: 'event', event: 'service:status' }, 'preloadMap 识别双引号 on 与 exposeInMainWorld');

  const bm = bridgeMap(`window.api = { getData: () => invoke("get_data") };\nA.otherFn = () => invoke("other_cmd");`);
  assert.deepEqual(bm.getData, { kind: 'invoke', command: 'get_data' }, 'bridgeMap 识别双引号 invoke');
  assert.deepEqual(bm.otherFn, { kind: 'invoke', command: 'other_cmd' }, 'bridgeMap A.x 双引号 invoke');

  // 临时隔离目录复制 parity-report.js 跑完整 main() CLI 扫描
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b09-par-'));
  const runParity = (preloadInvokeExpr, bridgeInvokeExpr) => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'src/js'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'src-tauri/src'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts/parity-report.js'), path.join(tmp, 'scripts/parity-report.js'));
    fs.writeFileSync(path.join(tmp, 'preload.js'), `contextBridge.exposeInMainWorld('api', {\n  getData: () => ${preloadInvokeExpr},\n});`);
    fs.writeFileSync(path.join(tmp, 'main.js'), `ipcMain.handle('data:get', () => 1);\n`);
    fs.writeFileSync(path.join(tmp, 'src/js/tauri-bridge.js'), `window.api = {\n  getData: () => ${bridgeInvokeExpr},\n};`);
    fs.writeFileSync(path.join(tmp, 'src-tauri/src/main.rs'), `fn main() { tauri::Builder::default().invoke_handler(tauri::generate_handler![commands::get_data]); }`);
    fs.writeFileSync(path.join(tmp, 'src-tauri/src/commands.rs'), `pub fn get_data() -> Value { json!({"ok": true}) }`);
    return cp.spawnSync(process.execPath, [path.join(tmp, 'scripts/parity-report.js')], { encoding: 'utf8', timeout: 15000 });
  };
  try {
    // 1. preload 双引号 invoke("data:get") 应被识别并匹配 handler → exit 0 且统计 invoke 1
    const r1 = runParity('ipcRenderer.invoke("data:get")', "invoke('get_data')");
    assert.equal(r1.status, 0, `双引号 invoke 应与 handler 匹配 exit 0（stdout=${r1.stdout} stderr=${r1.stderr}）`);
    assert.ok(/invoke\s+1\b/.test(r1.stdout), `扫描应识别到 1 个 invoke（实际 stdout: ${r1.stdout.trim()}）`);
    // 2. preload 双引号 invoke 改为坏通道名 → 必须检出 missing 并 exit 1
    const r2 = runParity('ipcRenderer.invoke("data:missing_bad")', "invoke('get_data')");
    assert.equal(r2.status, 1, `改坏双引号通道名必须报缺失 exit 1（实际 status=${r2.status}，不能漏扫放行）`);
    assert.ok((r2.stdout + r2.stderr).includes('data:missing_bad'), '错误输出中指出缺失通道 data:missing_bad');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('B09 SOL-092：data-service 支持 serviceCleanupHandlers 释放注册表——第 15 个外部领域容器无需改 data-service 硬编码列表即被释放', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b09-ds92-'));
  const logs = path.join(tmp, 'logs'), analysis = path.join(tmp, 'analysis');
  fs.mkdirSync(logs, { recursive: true }); fs.mkdirSync(analysis, { recursive: true });
  const id = 'abcdef12';
  const db = { services: [{ id, name: 'SvcA' }], profiles: [], workspaces: [], terminals: [], lastRunning: [], settings: { lan: {} } };
  const maps = {};
  for (const k of ['running', 'logBuf', 'logWriteQ', 'logWriteDepth', 'errClusters', 'clusterDirty', 'llmSessions',
    'healthState', 'healthTimers', 'healthTimeouts', 'healthGen', 'healthHistory', 'alertState', 'urlState',
    'urlTail', 'lastMetrics', 'metricsHistory', 'exiting', 'metricsPrev']) maps[k] = new Map();
  maps.running.set(id, { pid: 123, mode: 'embedded' });
  maps.logBuf.set(id, { toArray: () => [] });
  // 第 15 个新增领域服务的内部容器（data-service 源码中不知道它的存在）
  const svc15InternalCache = new Map([[id, { heavy: 'cache-data' }]]);
  const svc15Timers = new Map([[id, { t: 1 }]]);
  const callsOrder = [];
  const serviceCleanupHandlers = [
    idArg => { callsOrder.push('svc15'); svc15InternalCache.delete(idArg); svc15Timers.delete(idArg); },
    () => { throw new Error('one handler boom must be isolated'); },   // 单个 handler 异常不影响其他 handler 与主清理流程
  ];
  try {
    const ds = createDataService({
      getDb: () => db, saveDb() {}, hasCycle: () => false, t: k => k, auditLog() {},
      app: { getPath: () => tmp, getVersion: () => '1.0.0' }, getPlugins: () => [], BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '',
      healthState: maps.healthState, fts: { ready: false }, vault: { data: { secrets: {} } }, running: maps.running,
      urlState: maps.urlState, ptyMod: null, logBuf: maps.logBuf, logWriteQ: maps.logWriteQ, logWriteDepth: maps.logWriteDepth,
      logBatcher: { discard() {} }, errClusters: maps.errClusters, clusterDirty: maps.clusterDirty,
      llmSessions: maps.llmSessions, healthTimers: maps.healthTimers, healthTimeouts: maps.healthTimeouts,
      healthGen: maps.healthGen, healthHistory: maps.healthHistory, cancelAutoRestart() {},
      alertState: maps.alertState, urlTail: maps.urlTail, lastMetrics: maps.lastMetrics, metricsHistory: maps.metricsHistory,
      metrics: { prev: maps.metricsPrev }, exiting: maps.exiting,
      stopServiceById() {}, launchServiceById: () => ({ ok: true }), killTree() {}, broadcastStatus() {},
      whichSync: () => null, analysisDir: () => analysis, logsDir: () => logs,
      serviceCleanupHandlers,
    });
    const r = ds.deleteService({ id });
    assert.equal(r.ok, true);
    assert.equal(svc15InternalCache.has(id), false, '第 15 个外部服务的内部 Map 通过注册回调被清空（data-service 无需知道该容器）');
    assert.equal(svc15Timers.has(id), false, '第 15 个外部服务的定时器表也被清理');
    assert.ok(callsOrder.includes('svc15'), '已调用注册的清理回调');
    assert.equal(maps.logBuf.has(id), false, 'data-service 原有资源回收行为保持不变');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('B09 SOL-094：Prometheus lsm_service_mem_bytes 输出真实字节数（MB×1048576），内部/IPC lastMetrics 单位保持 MB 不变', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b09-m94-'));
  const port = await freePort();
  const running = new Map([['s1', { pid: 11, mode: 'embedded' }]]);
  const db = { settings: { metrics: { enabled: true, port, bind: '127.0.0.1' } }, services: [{ id: 's1', name: 'SvcOne' }] };
  const ms = createMetricsService({
    getDb: () => db, running, hasWindow: () => false, SMOKE: true, send() {}, evalThresholdAlerts() {},
    closeHttpServer: async srv => { try { srv.closeAllConnections(); } catch {} await new Promise(r => srv.close(() => r())); },
    listenHttp: (srv, p, h) => new Promise(res => { srv.listen(p, h, res); }),
  });
  ms.lastMetrics.set('s1', { cpu: 10, mem: 256, procs: 3 });
  await ms.startMetricsServer();
  try {
    const txt = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/metrics' }, res => {
        let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve(b));
      }).on('error', reject);
    });
    assert.ok(txt.includes('lsm_service_mem_bytes{name="SvcOne"} 268435456'), `Prometheus mem_bytes 应为 256MB=268435456 字节（实际片段 ${txt.split('\n').find(l => l.includes('mem_bytes'))}）`);
    assert.equal(ms.lastMetrics.get('s1').mem, 256, 'lastMetrics/IPC 内 mem 单位仍为 MB 不被改变');
  } finally {
    // 触发一次关闭：直接找 http server 关闭（startMetricsServer 内部持有引用，无公开 stop，重新禁用后重启即关旧 server）
    db.settings.metrics.enabled = false;
    await ms.startMetricsServer();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B09 SOL-096：Linux /proc 采样改异步受限并发池（无 readFileSync 主线程扫描、maxInFlight<=8、解析结果正确）', async () => {
  const src = readRoot('scripts/metrics-service.js');
  const fnStart = src.indexOf('function snapshotLinux');
  assert.ok(fnStart >= 0, '存在 snapshotLinux 函数');
  const fnBody = src.slice(fnStart, src.indexOf('\n  async function snapshotMac', fnStart));
  assert.ok(!fnBody.includes('readFileSync'), `snapshotLinux 不得使用同步 readFileSync 扫描 /proc（主线程阻塞源）`);
  assert.ok(/async\s+function\s+snapshotLinux/.test(src), 'snapshotLinux 应为 async 异步函数');

  // 运行时 mock fsp 验证并发受限与结果解析正确、并发度 >1（真并行而非串行慢循环）且 <=8
  let inFlight = 0, maxInFlight = 0;
  const mockFsp = {
    readdir: async dir => { assert.equal(dir, '/proc'); return Array.from({ length: 40 }, (_, i) => String(2000 + i)).concat(['self', 'meminfo']); },
    readFile: async (filePath) => {
      const pid = Number(path.basename(path.dirname(filePath)));
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(4);
      inFlight--;
      const rest = new Array(40).fill('0');
      rest[0] = 'S'; rest[1] = '2'; rest[11] = '150'; rest[12] = '50'; rest[21] = '32';
      return `${pid} (proc${pid}) ${rest.join(' ')}`;
    },
  };
  const running = new Map();
  const ms = createMetricsService({
    getDb: () => ({ services: [] }), running, hasWindow: () => true, SMOKE: true, send() {}, evalThresholdAlerts() {},
    platform: 'linux', fsp: mockFsp,
  });
  assert.equal(typeof ms.snapshotProcesses, 'function');
  const origReadFileSync = fs.readFileSync;
  let procSyncReads = 0;
  fs.readFileSync = function (p, ...a) { if (String(p).startsWith('/proc')) procSyncReads++; return origReadFileSync.call(this, p, ...a); };
  let snap;
  try { snap = await ms.snapshotProcesses(); } finally { fs.readFileSync = origReadFileSync; }
  assert.ok(snap instanceof Map, 'Linux 快照返回 Map');
  assert.equal(snap.size, 40, `40 个进程全部被采样（实际 ${snap && snap.size}）`);
  const one = snap.get(2005);
  assert.deepEqual(one, { ppid: 2, cpuSecs: 2, mem: 32 * 4096 }, `/proc stat 解析字段正确（实际 ${JSON.stringify(one)}）`);
  assert.ok(maxInFlight <= 8, `并发受限池在途 readFile 数 <= 8（实际峰值 ${maxInFlight}）`);
  assert.ok(maxInFlight > 1, `采样存在真实异步并发而非串行等待（实际峰值 ${maxInFlight}）`);
  assert.equal(procSyncReads, 0, '采样过程对 /proc 的同步 readFileSync 调用为 0');
});

test('B09 SOL-115：孤儿脚本 bench-merge.js 已删除（T1-09 推荐零接线直接删除），相邻 bench/perf 测试不受影响', () => {
  const p = path.join(ROOT, 'scripts', 'bench' + '-merge.js');
  assert.equal(fs.existsSync(p), false, 'scripts/bench-merge 孤儿脚本应已删除');
});

test('B09 SOL-121：depClosure 用 byId Map 索引线性时间完成万级链式依赖闭包；launchWithDeps/cascadeStop 去循环内 find/includes', () => {
  const N = 10000;
  const services = Array.from({ length: N }, (_, i) => ({
    id: 'n' + i, name: 'S' + i, archived: false,
    dependsOn: i < N - 1 ? ['n' + (i + 1)] : [],
  }));
  // 中途夹一个 archived 节点验证 archived 依赖不入闭包（语义与原一致）
  const closure = depClosure(services, 'n0');
  assert.equal(closure.length, N, '全链路未归档节点闭包包含全部 N 个节点');
  assert.equal(closure[0], services[0], '闭包元素为原数组对象引用');
  /* [N171] 复杂度回归防护：预热 JIT 后独立测量 5 次取最小值（消除并行 CI 下 GC/OS 抢占单次毛刺；若退化为 O(N²) 每次均需数百 ms 仍必超 80ms 阈值） */
  let minMs = Infinity;
  for (let run = 0; run < 5; run++) {
    const t0 = process.hrtime.bigint();
    depClosure(services, 'n0');
    const msRun = Number(process.hrtime.bigint() - t0) / 1e6;
    if (msRun < minMs) minMs = msRun;
  }
  assert.ok(minMs < 80, `depClosure 10000 节点闭包稳态最小耗时应在 <80ms 内完成（线性 Map 查找；min=${minMs.toFixed(2)}ms，旧 O(N²) 约数百 ms）`);

  // 语义对照：archived 节点被跳过（首节点依赖 archived 节点）
  const s2 = [
    { id: 'a', dependsOn: ['b'], archived: false },
    { id: 'b', dependsOn: ['c'], archived: true },
    { id: 'c', dependsOn: [], archived: false },
  ];
  assert.deepEqual(depClosure(s2, 'a').map(s => s.id), ['a'], 'archived 依赖不入闭包');

  const psSrc = readRoot('scripts/process-service.js');
  const lwStart = psSrc.indexOf('async function launchWithDeps(');
  const lwBody = psSrc.slice(lwStart, psSrc.indexOf('\n  function cascadeStop', lwStart));
  assert.ok(!lwBody.includes('db.services.find('), 'launchWithDeps 循环内不再每次 db.services.find 线性扫描');
  const csStart = psSrc.indexOf('function cascadeStop(');
  const csBody = psSrc.slice(csStart, psSrc.indexOf('\n  function startAllRunning', csStart));
  assert.ok(!csBody.includes('list.includes('), 'cascadeStop 内不再使用 list.includes 全数组扫描');
});

test('B09 SOL-122：过时「IPC 仍留 main.js」头注释/行号引用/重复错位节标题/双分号/tauri-bridge 写死计数注释已修正', () => {
  const headLines = (rel, n) => readRoot(rel).split(/\r?\n/).slice(0, n).join('\n');
  assert.ok(!headLines('scripts/analysis-service.js', 10).includes('仍留 main.js'), 'analysis-service 头注释不再写 IPC 仍留 main.js');
  assert.ok(!headLines('scripts/log-service.js', 8).includes('仍留在 main.js'), 'log-service 头注释不再写过时 IPC 说明');
  assert.ok(!headLines('scripts/update-service.js', 8).includes('IPC 注册仍留 main.js'), 'update-service 头注释不再写过时 IPC 说明');
  assert.ok(!headLines('scripts/alert-service.js', 10).includes('仍留 main.js'), 'alert-service 头注释不再写过时 IPC 说明');

  assert.ok(!headLines('src/js/tauri-bridge.js', 5).includes('120 个 API'), 'tauri-bridge 注释不写死错误的 120 计数');
  assert.ok(headLines('src/js/tauri-bridge.js', 5).includes('preload API 集合对齐'), 'tauri-bridge 注释改为与 preload API 集合对齐表述');

  assert.ok(!readRoot('src/js/components/logPanel.js').includes('main.js:405'), 'logPanel 注释不再引用已失效的 main.js:405');
  assert.ok(!readRoot('main.js').includes('自检 / 示例（v7 D1 实修）/ 向导（whichSync 已归位 scripts/which-lib.js） ==================== */'), 'main.js 空节标题已删除');
  const marketHeaders = readRoot('main.js').match(/==================== 市场客户端 ====================/g) || [];
  assert.equal(marketHeaders.length, 0, 'main.js:169 错位「市场客户端」大标题已删除（保留紧邻 createMarketClient 的小节说明）');

  const msLine = readRoot('scripts/market-server.js').split(/\r?\n/).find(l => l.includes("error: 'invalid version' })"));
  assert.ok(msLine && !msLine.includes(';;'), `market-server invalid version 行多余分号已去掉（实际 ${msLine}）`);
});
