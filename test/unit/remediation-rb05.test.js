/** RB05 聚焦修复回归测试（先 RED 后 GREEN）：
 *  UC-006 NSIS 自动更新双断链（autoUpdater 初始化 + extraMetadata 打包 target）
 *  UC-060 下载超时不误判为用户取消（ETIMEDOUT vs AbortError）
 *  UC-061 更新包 SHA256 异步流式计算（sha256FileStream）
 *  UC-062 更新资产默认正则收紧为 Windows zip（不误选 .blockmap/.yml）
 *  UC-063 便携更新 helper 启动确认窗（error/早退不 quit，存活才 quit）
 *  UC-064 聚类持久化 Promise 化与 before-quit 有界等待后再 quit
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const { EventEmitter } = require('node:events');
const { Readable } = require('stream');

const {
  createUpdateService,
  initElectronAutoUpdater,
  sha256FileStream,
} = require('../../scripts/update-service.js');
const { downloadPackageStream } = require('../../scripts/update-downloader-lib.js');
const { buildElectronBuilderConfig } = require('../../scripts/pack-config-lib.js');
const { resolveUpdateMode, createUpdateHub } = require('../../scripts/update-hub-lib.js');
const { createLogService } = require('../../scripts/log-service.js');
const { createLifecycleService } = require('../../scripts/lifecycle-service.js');
const { writeJsonAtomic } = require('../../scripts/util-lib.js');
const { configureRuntimeConfig, clearRuntimeConfigCache } = require('../../scripts/runtime-config-lib.js');

const { Response } = globalThis;
const ROOT = path.resolve(__dirname, '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
function mkTmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rmTmp(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }

function makeHubSvc(overrides = {}) {
  const tmp = mkTmp('lsm-rb05-hub-');
  const dlDir = path.join(tmp, 'dl');
  fs.mkdirSync(dlDir, { recursive: true });
  const pkgPath = path.join(tmp, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify(overrides.pkg || { name: 'opsdeck', build: { win: { target: ['zip'] }, publish: [] } }));
  const db = { settings: { update: Object.assign({ ghToken: '' }, overrides.dbUpdate || {}) } };
  const calls = { fetches: [], quit: 0, audits: [] };
  const app = {
    getVersion: () => '1.2.3',
    isPackaged: overrides.isPackaged !== undefined ? overrides.isPackaged : true,
    getPath: () => tmp,
    quit: () => { calls.quit++; },
  };
  const svc = createUpdateService({
    getDb: () => db,
    saveDb: () => {},
    send: () => {},
    t: k => k,
    app,
    autoUpdater: null,
    auditLog: (...a) => calls.audits.push(a),
    resolveEnvValue: v => v,
    packageJsonPath: pkgPath,
    appDir: overrides.appDir || ROOT,
    downloadsDir: () => dlDir,
    updateDryRun: overrides.updateDryRun !== undefined ? overrides.updateDryRun : false,
    platform: 'win32',
    outboundOk: () => true,
    fetchFn: async (url, opts) => {
      calls.fetches.push(String(url));
      if (overrides.fetch) return overrides.fetch(String(url), opts || {});
      throw new Error('unexpected fetch ' + url);
    },
    spawnFn: overrides.spawnFn,
    graceMs: overrides.graceMs,
  });
  return { svc, tmp, dlDir, calls, cleanup: () => rmTmp(tmp) };
}

test('RB05 UC-006A：initElectronAutoUpdater 在 NSIS 打包时加载真实实例，zip/未打包绝不加载', () => {
  assert.equal(typeof initElectronAutoUpdater, 'function');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('initElectronAutoUpdater'), 'main.js 调用可测试 helper initElectronAutoUpdater');

  const handlers = {};
  const fakeUpdater = { on: (ev, fn) => { handlers[ev] = fn; } };
  const sent = [];
  const reqCalls = [];
  const requireFn = (id) => { reqCalls.push(id); return { autoUpdater: fakeUpdater }; };
  const ok = initElectronAutoUpdater({ app: { isPackaged: true }, buildConfig: { win: { target: ['nsis'] } }, send: (...a) => sent.push(a), requireFn });
  assert.equal(ok.error, null);
  assert.equal(ok.autoUpdater, fakeUpdater, '返回 electron-updater 的真实 autoUpdater 实例');
  assert.equal(fakeUpdater.autoDownload, false);   /* [RA3] 配置默认 autoDownload:false，初始化不再硬编码 true 绕过 hub（AGENTS §3 同步） */
  assert.deepEqual(reqCalls, ['electron-updater']);
  handlers['update-downloaded']({ version: '9.9.9' });
  handlers['error'](new Error('dl failed'));
  assert.deepEqual(sent, [
    ['update:status', { event: 'downloaded', version: '9.9.9' }],
    ['update:status', { event: 'error', message: 'dl failed' }],
  ]);

  for (const cond of [
    { app: { isPackaged: true }, buildConfig: { win: { target: ['zip'] } } },
    { app: { isPackaged: false }, buildConfig: { win: { target: ['nsis'] } } },
  ]) {
    let called = 0;
    const r = initElectronAutoUpdater({ ...cond, send: () => {}, requireFn: () => { called++; return { autoUpdater: fakeUpdater }; } });
    assert.deepEqual(r, { autoUpdater: null, error: null });
    assert.equal(called, 0, 'zip 便携或未打包时绝不 require electron-updater');
  }
  const bad = initElectronAutoUpdater({ app: { isPackaged: true }, buildConfig: { win: { target: ['nsis'] } }, send: () => {}, requireFn: () => { throw new Error('module missing'); } });
  assert.equal(bad.autoUpdater, null);
  assert.equal(bad.error.message, 'module missing');
});

test('RB05 UC-006B：真实 electron-builder validateConfiguration 通过且产物 lsmBuildTarget 驱动 nsis/portable 判定', async () => {
  const { validateConfiguration } = require('app-builder-lib/out/util/config/config.js');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  /* [N202 / AGENTS §3] 原断言锁定 extraMetadata.build.win.target，而 electron-builder 26 validateConfiguration 对 extraMetadata.build 直接抛 InvalidConfigurationError（pack-target 实测 0 产物 exit 1） */
  const nsisCfg = buildElectronBuilderConfig({ pkg, target: 'nsis' });
  await validateConfiguration(nsisCfg, { isEnabled: false, add() {} });
  assert.equal(nsisCfg.extraMetadata.build, undefined, '不得使用 electron-builder 26 禁用的 extraMetadata.build');
  assert.equal(nsisCfg.extraMetadata.lsmBuildTarget, 'nsis');
  assert.deepEqual(nsisCfg.win.target, ['nsis']);
  const packagedNsisPkg = Object.assign({}, pkg, nsisCfg.extraMetadata);   // 模拟 electron-builder 合并 extraMetadata 后的产物 package.json
  assert.equal(resolveUpdateMode({ platform: 'win32', isPackaged: true, buildConfig: packagedNsisPkg }), 'nsis');
  const upNsis = initElectronAutoUpdater({ app: { isPackaged: true }, buildConfig: packagedNsisPkg, requireFn: () => ({ autoUpdater: { on() {} } }) });
  assert.ok(upNsis.autoUpdater, '产物 lsmBuildTarget=nsis 时 initElectronAutoUpdater 加载 electron-updater');

  const zipCfg = buildElectronBuilderConfig({ pkg, target: 'zip' });
  await validateConfiguration(zipCfg, { isEnabled: false, add() {} });
  assert.equal(zipCfg.extraMetadata.build, undefined);
  assert.equal(zipCfg.extraMetadata.lsmBuildTarget, 'zip');
  const packagedZipPkg = Object.assign({}, pkg, zipCfg.extraMetadata);
  assert.equal(resolveUpdateMode({ platform: 'win32', isPackaged: true, buildConfig: packagedZipPkg }), 'portable');
  const upZip = initElectronAutoUpdater({ app: { isPackaged: true }, buildConfig: packagedZipPkg, requireFn: () => { throw new Error('zip 不应加载 electron-updater'); } });
  assert.equal(upZip.autoUpdater, null);
  assert.deepEqual(pkg.build.win.target, ['zip'], '不修改入参 pkg');
});

test('RB05 UC-060：下载内部超时抛 ETIMEDOUT（非 AbortError），外部取消仍抛 AbortError', async () => {
  const tmp = mkTmp('lsm-rb05-dl-');
  try {
    const hangFetch = async () => ({ ok: true, headers: {}, body: new Readable({ read() {} }) });
    await assert.rejects(
      downloadPackageStream({
        url: 'https://example.test/hang.zip',
        destPath: path.join(tmp, 'timeout.zip'),
        timeoutMs: 1000, // 最小允许超时窗（内部 Math.max(1000, ...)）
        allowMissingChecksum: true,
        fetchFn: hangFetch,
      }),
      err => {
        assert.equal(err.code, 'ETIMEDOUT', '超时应带 ETIMEDOUT 而非 ABORT_ERR');
        assert.notEqual(err.name, 'AbortError', '超时不得伪装成用户取消 AbortError');
        return true;
      },
    );
    assert.deepEqual(fs.readdirSync(tmp).filter(n => n.includes('.part')), [], '超时后不留 .part 残留');

    const ac = new AbortController();
    const outerP = downloadPackageStream({
      url: 'https://example.test/slow.zip',
      destPath: path.join(tmp, 'cancel.zip'),
      timeoutMs: 10000,
      allowMissingChecksum: true,
      signal: ac.signal,
      fetchFn: hangFetch,
    });
    setTimeout(() => ac.abort(), 80);
    await assert.rejects(outerP, err => {
      assert.equal(err.name, 'AbortError', '外部 signal 取消仍是 AbortError');
      assert.notEqual(err.code, 'ETIMEDOUT');
      return true;
    });
    assert.deepEqual(fs.readdirSync(tmp).filter(n => n.includes('.part')), []);

    // 上层 update-hub 对 ETIMEDOUT 应进入失败分支而非 DOWNLOAD_CANCELLED
    const hub = createUpdateHub({
      getCurrentVersion: () => '1.0.0',
      getMode: () => 'portable',
      fetchLatestRelease: async () => ({ tagName: 'v9.0.0', body: '', assets: [{ name: 'a-win.zip' }] }),
      downloadAsset: async () => { throw Object.assign(new Error('下载超时（超过 timeoutMs）'), { code: 'ETIMEDOUT' }); },
      applyUpdate: async () => ({ ok: true }),
    });
    await hub.check({ manual: true });
    const snap = await hub.startDownload();
    assert.equal(snap.lastNotice, 'download-error', 'ETIMEDOUT 走 download-error 而非 cancelled');
    assert.match(String(snap.error), /超时/);
  } finally { rmTmp(tmp); }
});

test('RB05 UC-061：sha256FileStream 异步流式哈希与大文件 crypto 结果一致', async () => {
  assert.equal(typeof sha256FileStream, 'function');
  const tmp = mkTmp('lsm-rb05-sha-');
  try {
    const buf = crypto.randomBytes(512 * 1024 + 37);
    const f = path.join(tmp, 'pkg.bin');
    fs.writeFileSync(f, buf);
    const expected = crypto.createHash('sha256').update(buf).digest('hex');
    assert.equal(await sha256FileStream(f), expected);
    await assert.rejects(sha256FileStream(path.join(tmp, 'missing.bin')));
    const svcSrc = fs.readFileSync(path.join(ROOT, 'scripts/update-service.js'), 'utf8');
    assert.ok(!svcSrc.includes("crypto.createHash('sha256').update(fs.readFileSync(part))"), 'updateGhDownload 不再同步全量 readFileSync 算哈希');
  } finally { rmTmp(tmp); }
});

test('RB05 UC-062：默认资产 pattern 选中真正的 win .zip 而不选 .blockmap/.yml', async () => {
  const runtimeCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime-config.json'), 'utf8'));
  assert.ok(runtimeCfg.update.releaseAssetPattern, 'runtime-config 配置了 releaseAssetPattern');
  const payload = Buffer.from('PK fake zip payload rb05');
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const names = [
    'OpsDeck-portable.blockmap',
    'OpsDeck-portable.yml',
    'OpsDeck-win.zip.blockmap',
    'OpsDeck-15.0.2-win.zip',
  ];

  for (const mode of ['config-pattern', 'code-fallback']) {
    const overrideDir = mkTmp('lsm-rb05-cfg-');
    try {
      if (mode === 'code-fallback') {
        const ovPath = path.join(overrideDir, 'runtime-config.local.json');
        fs.writeFileSync(ovPath, JSON.stringify({ update: { releaseAssetPattern: '' } }));
        configureRuntimeConfig({ localOverridePath: ovPath });
      } else {
        configureRuntimeConfig({});
      }
      clearRuntimeConfigCache();

      const wanted = names[3];
      const h = makeHubSvc({
        fetch: async (url) => {
          if (url.endsWith('/releases/latest')) {
            return new Response(JSON.stringify({
              tag_name: 'v15.0.2',
              assets: names.map((name, i) => ({ name, url: `https://dl.example.test/asset/${i}`, size: payload.length })).concat([{ name: 'SHA256SUMS', url: 'https://dl.example.test/sums' }]),
            }), { status: 200 });
          }
          if (url.endsWith('/asset/3')) return new Response(Readable.from([payload]), { status: 200 });
          if (url.endsWith('/sums')) {
            // 为任意被误选资产也提供匹配清单，以精确检验资产选择本身（而非靠哈希失败兜底）
            return new Response(Readable.from([Buffer.from(`${sha}  ${wanted}\n${sha}  OpsDeck-portable.blockmap\n${sha}  OpsDeck-win.zip.blockmap\n${sha}  OpsDeck-portable.yml\n`)]), { status: 200 });
          }
          throw new Error('不应下载非目标资产或非清单 URL: ' + url);
        },
      });
      try {
        await h.svc.hub.check({ manual: true });
        const snap = await h.svc.hub.startDownload();
        assert.equal(snap.state, 'ready', `${mode} 下载应成功进入 ready，实际 ${JSON.stringify(snap)}`);
        assert.equal(path.basename(String(snap.packagePath)), wanted, `${mode} 应选中 ${wanted}`);
        assert.ok(!h.calls.fetches.some(u => u.endsWith('/asset/0') || u.endsWith('/asset/1') || u.endsWith('/asset/2')), `${mode} 不得请求 blockmap/yml 资产`);
      } finally { h.cleanup(); }
    } finally {
      configureRuntimeConfig({});
      clearRuntimeConfigCache();
      rmTmp(overrideDir);
    }
  }
});

test('RB05 UC-063：便携 helper error / 宽限内早退绝不 quit，存活过宽限才 quit', async () => {
  const origSpawn = cp.spawn;
  const makeFakeChild = () => {
    const child = new EventEmitter();
    child.unref = () => { child.unrefCalled = true; };
    return child;
  };
  const origQuit = makeHubSvc;

  // A. spawn 立即触发 error：ok:false 且不 quit、无 uncaughtException
  let childA = makeFakeChild();
  let hA = origQuit({ spawnFn: () => childA, graceMs: 120 });
  cp.spawn = () => { throw new Error('test 禁止调用未 mock 的真实 spawnFn 路径'); };
  try {
    setTimeout(() => childA.emit('error', new Error('ENOENT helper')), 0);
    const rA = await hA.svc.applyUpdateAdapter({ packagePath: path.join(hA.tmp, 'p.zip'), mode: 'portable' });
    assert.equal(rA.ok, false, 'error 启动失败应返回 ok:false');
    assert.equal(hA.calls.quit, 0, '启动失败绝不 app.quit');
    await sleep(150);
    assert.equal(hA.calls.quit, 0);
  } finally { cp.spawn = origSpawn; hA.cleanup(); }

  // B. spawn 50ms 后 exit code 1（早于宽限窗）：ok:false 且不 quit
  const childB = makeFakeChild();
  const hB = makeHubSvc({ spawnFn: () => childB, graceMs: 200 });
  cp.spawn = () => { throw new Error('test 禁止调用未 mock 的真实 spawnFn 路径'); };
  try {
    setTimeout(() => childB.emit('exit', 1, null), 50);
    const rB = await hB.svc.applyUpdateAdapter({ packagePath: path.join(hB.tmp, 'p.zip'), mode: 'portable' });
    assert.equal(rB.ok, false, '宽限内提前退出应返回 ok:false');
    assert.equal(hB.calls.quit, 0);
  } finally { cp.spawn = origSpawn; hB.cleanup(); }

  // C. 子进程存活过宽限窗：ok:true 且 app.quit 恰好调用 1 次
  const childC = makeFakeChild();
  const hC = makeHubSvc({ spawnFn: () => childC, graceMs: 80 });
  cp.spawn = () => { throw new Error('test 禁止调用未 mock 的真实 spawnFn 路径'); };
  try {
    const t0 = Date.now();
    const rC = await hC.svc.applyUpdateAdapter({ packagePath: path.join(hC.tmp, 'p.zip'), mode: 'portable' });
    assert.equal(rC.ok, true);
    assert.ok(Date.now() - t0 >= 60, '必须等宽限窗确认存活后才返回并退出');
    assert.equal(hC.calls.quit, 1);
    assert.equal(childC.unrefCalled, true);
  } finally { cp.spawn = origSpawn; hC.cleanup(); }
});

test('RB05 UC-064：persistClusters 返回可 await Promise、成功才清 dirty 且失败保留 dirty', async () => {
  const tmp = mkTmp('lsm-rb05-log-');
  const analysis = path.join(tmp, 'analysis');
  fs.mkdirSync(analysis, { recursive: true });
  try {
    let delayMs = 100;
    let failNext = false;
    const svc = createLogService({
      send: () => {},
      logsDir: () => tmp,
      analysisDir: () => analysis,
      isValidServiceId: () => true,
      t: k => k,
      proposeAction: async () => ({}),
      writeJsonAtomicFn: (file, text) => new Promise((resolve, reject) => {
        setTimeout(() => {
          if (failNext) { failNext = false; reject(new Error('disk full')); return; }
          try { writeJsonAtomic(file, text).then(resolve, reject); } catch (e) { reject(e); }
        }, delayMs);
      }),
    });
    svc.clusterFeed('abcdef12', { ts: Date.now(), stream: 'stderr', text: 'Error: RB05 cluster persist slow write' });

    // 先验证失败保留 dirty（且整体 resolve 不 reject）
    failNext = true;
    const pFail = svc.persistClusters();
    assert.ok(pFail && typeof pFail.then === 'function', 'persistClusters 必须返回 Promise');
    await pFail;
    assert.equal(svc.clusterDirty.has('abcdef12'), true, '写失败应保留 dirty 供重试');

    // 再验证延迟 100ms 写成功后文件已落盘且 dirty 已清
    const p = svc.persistClusters();
    assert.ok(p && typeof p.then === 'function');
    await p;
    assert.equal(svc.clusterDirty.size, 0);
    const f = path.join(analysis, 'abcdef12.json');
    assert.ok(fs.existsSync(f), 'await persistClusters 后聚类文件必须已写好');
    assert.ok(Object.keys(JSON.parse(fs.readFileSync(f, 'utf8')).clusters).length >= 1);

    // 空 dirty 也统一返回 Promise
    delayMs = 1;
    const emptyP = svc.persistClusters();
    assert.ok(emptyP && typeof emptyP.then === 'function');
    await emptyP;
  } finally { rmTmp(tmp); }
});

test('RB05 UC-064B：before-quit 第一阶段等慢速 persistClusters 完成（且有 1.5s 上界）后才 app.quit', async () => {
  const app = new EventEmitter();
  let quitResolve;
  let quitAt = 0;
  const quitDone = new Promise(r => { quitResolve = r; });
  app.quit = () => { quitAt = Date.now(); quitResolve(); };
  app.whenReady = () => new Promise(() => {});
  app.on = app.on.bind(app);

  let clusterFinished = false;
  const svc = createLifecycleService({
    app,
    E2E: true, SMOKE: false, BENCH: false, appDir: ROOT,
    windows: new Set(), globalShortcut: { unregisterAll() {} },
    getQuitting: () => false, setQuitting: () => {},
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    writeCrash: () => {},
    migrateLegacyUserData: () => {}, initStorage: async () => {}, vaultInit: async () => {},
    normalizeBioCreds: () => {}, credStateLoad: () => {}, refreshPlugins: () => {}, ftsStart: () => {},
    fts: { ready: false, worker: null },
    persistClusters: () => sleep(300).then(() => { clusterFinished = true; }),
    getDb: () => ({ lastRunning: [] }), saveDb: () => Promise.resolve(), running: new Map(),
    createWindow: () => {}, buildTray: () => {}, resetTray: () => {}, rebuildShortcuts: () => {},
    applyLoginItem: () => {}, restoreLastRunning: () => {}, startMetricsServer: () => {},
    startLanServer: () => {}, startApiServer: () => {}, startFed: () => {},
    surfaceCheck: () => {}, fedLeaseLoad: () => {}, fedLeaseSave: () => {}, fedLeases: new Map(), fedSelfName: () => 's',
    autoUpdater: null, stopAllEmbedded: () => {},
  });
  svc.main();
  const t0 = Date.now();
  app.emit('before-quit', { preventDefault() {} });
  await quitDone;
  assert.equal(clusterFinished, true, 'app.quit 必须发生在 persistClusters 完成之后');
  assert.ok(quitAt - t0 >= 270, `quit 耗时异常偏短（${quitAt - t0}ms），疑似未等待聚类落盘`);

  // 超时上界分支：persistClusters 永不 resolve 时最多约 1.5s 兜底放行
  let hungQuitAt = 0;
  const app2 = new EventEmitter();
  app2.quit = () => { hungQuitAt = Date.now(); };
  app2.whenReady = () => new Promise(() => {});
  const svc2 = createLifecycleService({
    app: app2, E2E: true, SMOKE: false, BENCH: false, appDir: ROOT,
    windows: new Set(), globalShortcut: { unregisterAll() {} },
    getQuitting: () => false, setQuitting: () => {},
    sleep: ms => new Promise(r => setTimeout(r, ms)), writeCrash: () => {},
    migrateLegacyUserData: () => {}, initStorage: async () => {}, vaultInit: async () => {},
    normalizeBioCreds: () => {}, credStateLoad: () => {}, refreshPlugins: () => {}, ftsStart: () => {},
    fts: { ready: false, worker: null }, persistClusters: () => new Promise(() => {}),
    getDb: () => ({ lastRunning: [] }), saveDb: () => Promise.resolve(), running: new Map(),
    createWindow: () => {}, buildTray: () => {}, resetTray: () => {}, rebuildShortcuts: () => {},
    applyLoginItem: () => {}, restoreLastRunning: () => {}, startMetricsServer: () => {},
    startLanServer: () => {}, startApiServer: () => {}, startFed: () => {},
    surfaceCheck: () => {}, fedLeaseLoad: () => {}, fedLeaseSave: () => {}, fedLeases: new Map(), fedSelfName: () => 's',
    autoUpdater: null, stopAllEmbedded: () => {},
  });
  svc2.main();
  const t1 = Date.now();
  app2.emit('before-quit', { preventDefault() {} });
  while (!hungQuitAt) { await sleep(20); }
  assert.ok(hungQuitAt - t1 >= 1400 && hungQuitAt - t1 < 2100, `悬挂兜底上界应约 1500ms，实际 ${hungQuitAt - t1}ms`);
});
