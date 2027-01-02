/** [N54] 应用生命周期编排领域服务（自 main.js 迁出）：
 *  单实例锁与 `main()` 装配（second-instance / whenReady 启动序列 / SMOKE·BENCH 分流 / activate /
 *  window-all-closed / before-quit 两段式落盘退出 / will-quit）、`uncaughtException` 崩溃落盘接线，
 *  以及冒烟/基准上下文装配 `buildSuiteCtx` 与运行入口 `runSmoke`/`runBench`。
 *  状态/能力经 deps 注入（getDb/getQuitting/setQuitting 等）；本服务不单独注册 IPC（由各域服务 registerIpc 承担）。 */   /* [B11/SOL-127] */
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { runSmoke: runSmokeSuite, runBench: runBenchSuite } = require('./smoke-suite.js');

function createLifecycleService(deps) {
  const {
    app, E2E, SMOKE, BENCH, appDir,
    windows, globalShortcut,
    getQuitting, setQuitting,
    sleep, writeCrash,
    migrateLegacyUserData, initStorage, vaultInit, normalizeBioCreds, credStateLoad,
    refreshPlugins, ftsStart, fts, persistClusters, getDb, saveDb, running,
    createWindow, buildTray, resetTray, rebuildShortcuts, applyLoginItem, restoreLastRunning,
    startMetricsServer, startLanServer, startApiServer, startFed, fedHubLoop, fedGossipLoop = () => {}, setupOpenTelemetry = () => {},
    syncMirrorWatch = () => {},
    surfaceCheck, fedLeaseLoad, fedLeaseSave, fedLeases, fedSelfName, isSelfLease = null,
    stopAllEmbedded, stopAllEmbeddedAsync = null,   /* [N208-B4] 可选注入：有界异步树杀完成后再 app.quit */
    flushAllLogWrites = null, flushFtsPersist = null,   /* [N206/S5] 可选注入：真实刷日志缓冲并等 FTS persist ack（未注入走旧路径兼容） */
    suiteDeps = {},
    platform = process.platform,
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    runSmokeFn = runSmokeSuite,
    runBenchFn = runBenchSuite,
  } = deps;

  function buildSuiteCtx() {
    return Object.assign({ db: getDb(), os, crypto, fs, path, __dirname: appDir, app }, suiteDeps);
  }
  async function runSmoke() { return runSmokeFn(buildSuiteCtx()); }
  async function runBench() { return runBenchFn(buildSuiteCtx()); }

  function main() {
    app.on('second-instance', () => { for (const w of windows) { if (!w.isVisible()) w.show(); w.focus(); } });
    app.whenReady().then(async () => {
      migrateLegacyUserData();
      await initStorage();
      await vaultInit();
      normalizeBioCreds();                          /* [v14.1 P7] 单凭据迁移 */
      credStateLoad();                              /* [v14.1 P8] 锁定状态跨重启保持 */
      refreshPlugins();
      ftsStart();                                   /* worker 异步就绪 */
      setIntervalFn(persistClusters, 10000).unref?.();
      if (SMOKE) { surfaceCheck(); await sleep(1500); return runSmoke(); }   /* [N113 R291] 冒烟前先写 surface 副作用文件 */
      if (BENCH) { await sleep(1500); try { return await runBench(); } catch (e) { console.error('[LSM-BENCH] 失败：', e.message); app.exit(1); } }   /* [缺陷 #12] 接住异步失败并落退出码（原静默拒绝→挂起） */
      createWindow('');
      try { buildTray(); } catch (e) { resetTray(); console.warn('[LSM] 托盘不可用：', e.message); }
      rebuildShortcuts();
      applyLoginItem();
      startMetricsServer();
      startLanServer();
      startApiServer();
      try { startFed(); } catch (e) { console.warn('[LSM] startFed 非致命初始化失败（已隔离）：', e && e.message || e); }   /* [B04/SOL-018] */
      syncMirrorWatch();                           /* [N63] market.watch → 15min 镜像巡检定时器 */
      setIntervalFn(fedHubLoop, 30000).unref?.();
      setIntervalFn(fedGossipLoop, 5000).unref?.();   /* [N130 R230] gossip v2 5s 定向增量 + 失联检测 */
      setupOpenTelemetry();                       /* [N117 R263] OTLP 主开关：日志/trace 15s 与 metrics 30s 统一编排 */
      surfaceCheck();                               /* [v14] 注册完整性自检（缺失即显式失败） */
      fedLeaseLoad();
      setIntervalFn(() => { fedLeaseSave(); for (const [k, v] of [...fedLeases]) if (v.expiresAt < Date.now() && (isSelfLease ? isSelfLease(v) : v.holder === fedSelfName()) && running.has(k.includes('|') ? k.slice(k.indexOf('|') + 1) : k)) { v.expiresAt = Date.now() + 60000; } }, 20000).unref?.();
      /* [N208-B3] 移除启动 10s 独立 autoUpdater.checkForUpdates：更新统一走 hub 15s 只读自动检查，消除绕过偏好的 NSIS 后台 404 error toast */
      setTimeoutFn(() => restoreLastRunning(), 1500);
      app.on('activate', () => { if (windows.size === 0) createWindow(''); });
    });
    app.on('window-all-closed', () => { if (platform !== 'darwin') app.quit(); });
    let quitFlushed = false;   /* [F-23] 二段式防重入：flush 只做一次，再入即放行 quit */
    app.on('before-quit', e => {
      if (!getQuitting()) {                          /* 两段式退出：先等 worker 落盘 */
        e.preventDefault();
        setQuitting(true);
        (async () => {
          /* [N206/S5] 有注入时等真实 FTS persisted ack（700ms 兜底 race）并并发刷日志缓冲与聚类；整体仍受 sleep(1500) 有界上界保护 */
          const ftsP = (async () => {
            try {
              if (fts.worker && fts.ready) {
                if (typeof flushFtsPersist === 'function') {
                  await Promise.race([Promise.resolve().then(() => flushFtsPersist()).catch(() => {}), sleep(700)]);
                } else {
                  fts.worker.postMessage({ cmd: 'persist' });
                  await sleep(700);
                }
              }
            } catch {}
          })();
          const clusterP = Promise.resolve().then(() => persistClusters()).catch(() => {});
          const logP = typeof flushAllLogWrites === 'function' ? Promise.resolve().then(() => flushAllLogWrites()).catch(() => {}) : Promise.resolve();
          try { await Promise.race([Promise.all([ftsP, clusterP, logP]), sleep(1500)]); } catch {}
          try { fts.worker && fts.worker.terminate(); } catch {}
          app.quit();
        })();
        return;
      }
      if (!quitFlushed) {
        /* [F-23] preventDefault + 有界等待（≤2s race）await saveDb(true) 后 app.quit()——原直接
           saveDb(true) 即放行退出，单飞链异步写与进程退出竞争，lastRunning/审计可能未刷盘 */
        const db = getDb();
        db.lastRunning = [...running.keys()];
        e.preventDefault();
        quitFlushed = true;
        let saveP;
        try { saveP = Promise.resolve(saveDb(true)).catch(e => { console.warn('[LSM] quit save failed:', e && e.message || e); }); }
        catch (e) { console.warn('[LSM] quit save failed:', e && e.message || e); saveP = Promise.resolve(); }
        /* [B04/SOL-062] 同步发起 saveDb 保持调用时序，挂 catch 防 reject 阻断 app.quit */
        if (typeof stopAllEmbeddedAsync === 'function') {
          /* [N208-B4] 生产路径：save race(≤2s) + stopAllEmbeddedAsync 内部硬上界(≤1.7s) 有界串行，最坏 ≤3.8s 退出不悬挂 */
          Promise.race([saveP, sleep(2000)])
            .then(() => Promise.resolve(stopAllEmbeddedAsync()).catch(() => {}))
            .then(() => { try { app.quit(); } catch {} })
            .catch(() => { try { app.quit(); } catch {} });
        } else {
          Promise.race([saveP, sleep(2000)]).then(() => { try { stopAllEmbedded(); } catch {} app.quit(); }).catch(() => { try { app.quit(); } catch {} });
        }
        return;
      }
      stopAllEmbedded();
    });
    app.on('will-quit', () => globalShortcut.unregisterAll());
  }

  function boot() {
    if (!E2E && !BENCH && !app.requestSingleInstanceLock()) app.quit();
    else main();
  }

  function installCrashHandler() {
    const fatalExitFn = deps.fatalExitFn;
    let fatalHandling = false;
    const finishFatalExit = () => {
      try { if (typeof setQuitting === 'function') setQuitting(true); } catch {}
      if (typeof fatalExitFn === 'function') { try { fatalExitFn(1); } catch {} return; }
      try { if (app && typeof app.exit === 'function') { app.exit(1); return; } } catch {}
      try { process.exit(1); } catch {}
    };
    const onUncaught = err => {
      if (fatalHandling) return;   /* 幂等守卫：崩溃风暴只落盘并退出一次 */
      fatalHandling = true;
      let crashP;
      try {
        crashP = Promise.resolve(writeCrash('uncaughtException', {
          message: (err && err.message) || String(err || ''),
          stack: (err && err.stack) || '',
        })).catch(() => {});
      } catch { crashP = Promise.resolve(); }
      /* 同步先调 writeCrash；异步等待其落盘完成或 1500ms 有界超时（finally 式清理 timer 防驻留）后安全退出 */
      let timer = null;
      const clearCap = () => { if (timer) { clearTimeout(timer); timer = null; } };
      const capP = new Promise(resolve => { timer = setTimeout(resolve, 1500); });
      const done = () => { clearCap(); finishFatalExit(); };
      Promise.race([crashP, capP]).then(done, done);
    };
    process.on('uncaughtException', onUncaught);
    return onUncaught;
  }

  return { main, boot, installCrashHandler, buildSuiteCtx, runSmoke, runBench };
}

module.exports = { createLifecycleService };
