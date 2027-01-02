/** [N208-B3] 更新链路修复回归：NSIS 下载已校验 .exe + 安装器闭环（不依赖未下载的 electron-updater 缓存）、
 *  arch 匹配、去双 toast（保留托盘单次反馈）、NSIS 启动 10s 独立检查移除、hub prefs initStorage 后重载、
 *  便携 helper verify-root / 回滚失败不拉起 / relaunch 异常不崩进程、last-update-result 读取消费与前端提示。
 *  全部使用临时目录与注入假实现，不访问外网、不启动真实安装器或更新助手进程。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const { EventEmitter } = require('node:events');
const { Readable } = require('stream');
const { pathToFileURL } = require('url');

const { createUpdateService } = require('../../scripts/update-service.js');
const { createLifecycleService } = require('../../scripts/lifecycle-service.js');
const { applyStagedTree, executeUpdatePlan, resolveStagedRoot } = require('../../scripts/portable-update-plan-lib.js');

const ROOT = path.join(__dirname, '..', '..');

function streamResponse(buf, status = 200) {
  return new globalThis.Response(Readable.from([Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf))]), {
    status,
    headers: { 'content-length': String(Buffer.byteLength(buf)) },
  });
}

function sha256Hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function makeZipBuffer(filesMap) {
  const crcTable = makeZipBuffer._t || (makeZipBuffer._t = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[i] = c >>> 0; }
    return t;
  })());
  const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const names = Object.keys(filesMap);
  const locals = [], centrals = [];
  let offset = 0;
  for (const name of names) {
    const nb = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(filesMap[name]) ? filesMap[name] : Buffer.from(String(filesMap[name]), 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nb.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, nb, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(0, 12); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nb.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nb);
    offset += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(names.length, 8); eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

function mkService(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n208b3-'));
  const dlDir = path.join(tmp, 'dl');
  fs.mkdirSync(dlDir, { recursive: true });
  const pkg = overrides.pkg || {
    name: 'opsdeck', lsmBuildTarget: 'nsis',
    build: { win: { target: ['nsis'] }, publish: [{ provider: 'github', owner: 'o', repo: 'r' }] },
  };
  const pkgPath = path.join(tmp, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify(pkg));
  const db = { settings: { update: Object.assign({ ghToken: 'TOK' }, overrides.dbUpdate || {}) } };
  const calls = { fetches: [], sent: [], quitsInstall: 0, appQuit: 0 };
  const app = {
    getVersion: () => overrides.version || '0.1.0',
    isPackaged: overrides.isPackaged !== undefined ? overrides.isPackaged : true,
    getPath: k => (k === 'downloads' ? dlDir : tmp),
    quit: () => { calls.appQuit++; },
  };
  const deps = {
    getDb: () => db,
    saveDb: () => {},
    send: (ch, payload) => { calls.sent.push({ ch, payload }); },
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    app,
    autoUpdater: overrides.autoUpdater || { quitAndInstall: () => { calls.quitsInstall++; } },
    resolveEnvValue: v => v,
    packageJsonPath: pkgPath,
    appDir: ROOT,
    downloadsDir: () => dlDir,
    updateDryRun: overrides.updateDryRun !== undefined ? overrides.updateDryRun : false,
    platform: 'win32',
    platformArch: overrides.platformArch,
    outboundOk: () => true,
    fetchFn: overrides.fetchFn || (async (url) => { throw new Error('unexpected fetch ' + url); }),
    launchInstallerFn: overrides.launchInstallerFn,
  };
  const svc = createUpdateService(deps);
  return { svc, db, tmp, dlDir, calls, app, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} } };
}

function releaseFetchHandler(rel, bodyMap) {
  return async (url) => {
    if (url.includes('/releases/latest')) return { ok: true, status: 200, json: async () => rel };
    if (Object.prototype.hasOwnProperty.call(bodyMap, url)) return streamResponse(bodyMap[url]);
    throw new Error('unexpected asset url: ' + url);
  };
}

/* ---------------- 1. NSIS 下载真实 .exe + SHA256SUMS + arch 匹配 ---------------- */

test('N208-B3 NSIS hub 下载选中 x64 .exe（排除 zip/blockmap/arm64）并通过真实 SHA256SUMS 校验进入 ready', async () => {
  const exeX64 = Buffer.from('MZ-NSIS-X64-INSTALLER-BYTES');
  const exeArm = Buffer.from('MZ-NSIS-ARM64-INSTALLER-BYTES');
  const zipBuf = Buffer.from('PK-ZIP-PORTABLE-BYTES');
  const sums = [
    `${sha256Hex(exeX64)}  OpsDeck-0.2.0-win-x64.exe`,
    `${sha256Hex(exeArm)}  OpsDeck-0.2.0-win-arm64.exe`,
    `${sha256Hex(zipBuf)}  OpsDeck-0.2.0-win-x64.zip`,
  ].join('\n') + '\n';
  const rel = {
    tag_name: 'v0.2.0', published_at: '2026-12-30T00:00:00Z', body: '- fix',
    assets: [
      { name: 'OpsDeck-0.2.0-win-x64.zip', url: 'https://gh.test/asset/zip' },
      { name: 'OpsDeck-0.2.0-win-x64.exe.blockmap', url: 'https://gh.test/asset/blockmap' },
      { name: 'OpsDeck-0.2.0-win-arm64.exe', url: 'https://gh.test/asset/arm64exe' },
      { name: 'OpsDeck-0.2.0-win-x64.exe', url: 'https://gh.test/asset/x64exe' },
      { name: 'SHA256SUMS', url: 'https://gh.test/asset/sums' },
    ],
  };
  const bodyMap = {
    'https://gh.test/asset/zip': zipBuf,
    'https://gh.test/asset/arm64exe': exeArm,
    'https://gh.test/asset/x64exe': exeX64,
    'https://gh.test/asset/sums': Buffer.from(sums),
  };
  const rawFetch = releaseFetchHandler(rel, bodyMap);
  const fetchedUrls = [];
  const h = mkService({
    platformArch: 'x64',
    fetchFn: async (u, opts) => { fetchedUrls.push(String(u)); return rawFetch(String(u), opts); },
  });
  try {
    assert.equal(h.svc.hub.getSnapshot().mode, 'nsis');
    const checked = await h.svc.hub.check({ manual: true });
    assert.equal(checked.state, 'available');
    await h.svc.hub.startDownload();
    const snap = h.svc.hub.getSnapshot();
    assert.equal(snap.state, 'ready', '下载完成应进入 ready：' + JSON.stringify(snap.error));
    assert.ok(snap.packagePath.endsWith('OpsDeck-0.2.0-win-x64.exe'), 'NSIS 模式 packagePath 必须是 .exe 安装器：' + snap.packagePath);
    assert.equal(snap.sha256Verified, true);
    assert.deepEqual(fs.readFileSync(snap.packagePath), exeX64);
    assert.ok(fetchedUrls.includes('https://gh.test/asset/x64exe'), '必须请求 x64 exe 资产');
    assert.ok(!fetchedUrls.includes('https://gh.test/asset/zip') && !fetchedUrls.includes('https://gh.test/asset/blockmap') && !fetchedUrls.includes('https://gh.test/asset/arm64exe'), '不得下载 zip/blockmap/arm64 包');
  } finally { h.cleanup(); }
});

test('N208-B3 NSIS/portable arch 选择：arm64 优先 arm64；仅 arm64 资产存在时 x64 明确失败不静默错发', async () => {
  const exeArm = Buffer.from('MZ-ARM64-ONLY');
  const zipX64 = Buffer.from('ZIP-X64');
  const zipArm = Buffer.from('ZIP-ARM64');
  const rel = {
    tag_name: 'v0.2.0',
    assets: [
      { name: 'OpsDeck-0.2.0-win-arm64.exe', url: 'https://gh.test/a/arm64exe' },
      { name: 'OpsDeck-0.2.0-win-x64.zip', url: 'https://gh.test/a/x64zip' },
      { name: 'OpsDeck-0.2.0-win-arm64.zip', url: 'https://gh.test/a/arm64zip' },
      { name: 'SHA256SUMS', url: 'https://gh.test/a/sums' },
    ],
  };
  const sums = `${sha256Hex(exeArm)}  OpsDeck-0.2.0-win-arm64.exe\n${sha256Hex(zipX64)}  OpsDeck-0.2.0-win-x64.zip\n${sha256Hex(zipArm)}  OpsDeck-0.2.0-win-arm64.zip\n`;
  const bodyMap = {
    'https://gh.test/a/arm64exe': exeArm,
    'https://gh.test/a/x64zip': zipX64,
    'https://gh.test/a/arm64zip': zipArm,
    'https://gh.test/a/sums': Buffer.from(sums),
  };
  const portableH = mkService({
    pkg: { name: 'opsdeck', build: { win: { target: ['zip'] }, publish: [{ provider: 'github', owner: 'o', repo: 'r' }] } },
    platformArch: 'arm64',
    fetchFn: releaseFetchHandler(rel, bodyMap),
  });
  try {
    await portableH.svc.hub.check({ manual: true });
    await portableH.svc.hub.startDownload();
    assert.ok(portableH.svc.hub.getSnapshot().packagePath.endsWith('arm64.zip'), 'arm64 便携应选 arm64 zip');
  } finally { portableH.cleanup(); }

  // x64 机器只有 arm64 exe（无任何通用或 x64 资产）时绝不把 arm64 安装器下发给 x64
  const relArmOnly = {
    tag_name: 'v0.2.0',
    assets: [
      { name: 'OpsDeck-0.2.0-win-arm64.exe', url: 'https://gh.test/a/arm64exe' },
      { name: 'SHA256SUMS', url: 'https://gh.test/a/sums' },
    ],
  };
  const x64H = mkService({ platformArch: 'x64', fetchFn: releaseFetchHandler(relArmOnly, bodyMap) });
  try {
    await x64H.svc.hub.check({ manual: true });
    await x64H.svc.hub.startDownload();
    const snap = x64H.svc.hub.getSnapshot();
    assert.notEqual(snap.state, 'ready', 'x64 机器不得成功下载 arm64 exe');
    assert.ok(snap.error && String(snap.error).length > 0, '应给出明确错误');
  } finally { x64H.cleanup(); }
});

/* ---------------- 2. NSIS apply 启动已校验安装器且不碰 quitAndInstall ---------------- */

test('N208-B3 NSIS apply 启动已下载安装器 exe 且不调用 electron-updater.quitAndInstall、失败不退出应用', async () => {
  const launched = [];
  let quitsInstall = 0, appQuit = 0;
  const h = mkService({
    updateDryRun: false,
    autoUpdater: { quitAndInstall: () => { quitsInstall++; } },
    launchInstallerFn: async (p) => { launched.push(p); return { ok: true }; },
  });
  h.app.quit = () => { appQuit++; };
  try {
    const exePath = path.join(h.tmp, 'setup.exe');
    fs.writeFileSync(exePath, 'MZ-FAKE-NSIS');
    const okRes = await h.svc.applyUpdateAdapter({ packagePath: exePath, mode: 'nsis' });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.startedInstaller, true);
    assert.deepEqual(launched, [exePath]);
    assert.equal(quitsInstall, 0, 'hub 下载的安装器不得调用 electron-updater.quitAndInstall');
    assert.equal(appQuit, 0, 'NSIS 安装向导接管前主进程不盲退');

    const missingRes = await h.svc.applyUpdateAdapter({ packagePath: path.join(h.tmp, 'nope.exe'), mode: 'nsis' });
    assert.equal(missingRes.ok, false);
    const zipPath = path.join(h.tmp, 'pkg.zip');
    fs.writeFileSync(zipPath, 'PK');
    const zipRes = await h.svc.applyUpdateAdapter({ packagePath: zipPath, mode: 'nsis' });
    assert.equal(zipRes.ok, false);
    assert.deepEqual(launched, [exePath], '非法路径不得再启动安装器');
    assert.equal(quitsInstall, 0);

    const failH = mkService({
      updateDryRun: false,
      launchInstallerFn: async () => { throw new Error('spawn EPERM'); },
      autoUpdater: { quitAndInstall: () => { quitsInstall++; } },
    });
    try {
      const r = await failH.svc.applyUpdateAdapter({ packagePath: exePath, mode: 'nsis' });
      assert.equal(r.ok, false);
      assert.ok(String(r.error).includes('EPERM'));
      assert.equal(quitsInstall, 0);
    } finally { failH.cleanup(); }
  } finally { h.cleanup(); }
});

/* ---------------- 3. 去双 toast 与启动 10s NSIS 检查移除 ---------------- */

class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null;
    this._text = ''; this.className = ''; this.style = {}; this.dataset = {}; this.attrs = {};
    this.listeners = {}; this.hidden = false; this.checked = false; this.disabled = false;
  }
  set textContent(v) { this._text = String(v == null ? '' : v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  replaceChildren(...cs) { for (const c of [...this.children]) this.removeChild(c); for (const c of cs) this.appendChild(c); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); }
  getAttribute(k) { return this.attrs[k] != null ? this.attrs[k] : null; }
  addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
  removeEventListener(ev, fn) { this.listeners[ev] = (this.listeners[ev] || []).filter(x => x !== fn); }
  getBoundingClientRect() { return { left: 10, top: 10, right: 60, bottom: 36, width: 50, height: 26 }; }
}

async function loadFrontendMod(rel) {
  globalThis.window = globalThis.window || { api: {}, addEventListener() {}, removeEventListener() {} };
  globalThis.location = globalThis.location || { href: 'http://localhost/index.html' };
  globalThis.localStorage = globalThis.localStorage || { getItem: () => null, setItem() {}, removeItem() {} };
  return import(pathToFileURL(path.join(ROOT, rel)).href);
}

function baseHubSnap(patch = {}) {
  return Object.assign({
    state: 'idle', badgeVisible: false, currentVersion: '0.1.0', version: null, notesSections: [],
    packagePath: null, error: null, lastNotice: null, autoDownload: false, mode: 'nsis',
  }, patch);
}

test('N208-B3 设置页 IPC 手动结果不重复弹 toast（source:center-ipc）但更新弹窗；托盘手动结果仍单次提示', async () => {
  const m = await loadFrontendMod('src/js/components/updateCenter.js');
  assert.equal(typeof m.shouldToastOnUpdateEvent, 'function');
  assert.equal(m.shouldToastOnUpdateEvent({ event: 'hub-manual-result', source: 'center-ipc', snapshot: baseHubSnap() }), false);
  assert.equal(m.shouldToastOnUpdateEvent({ event: 'hub-manual-result', snapshot: baseHubSnap() }), true, '托盘手动结果仍需 toast');

  const body = new FakeEl('body');
  const slot = new FakeEl('div'); slot.attrs.id = 'brandUpdate'; body.appendChild(slot);
  const doc = { body, createElement: t => new FakeEl(t), getElementById: id => (id === 'brandUpdate' ? slot : null) };
  const win = { innerWidth: 1280, innerHeight: 800 };
  const listeners = new Set();
  const api = {
    centerGetUpdate: async () => baseHubSnap(),
    onUpdate: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    centerActionUpdate: async () => ({ ok: true }),
  };
  const toasts = [];
  const ctrl = m.initUpdateCenter({ doc, win, api, toastFn: (msg, type) => toasts.push({ msg, type }) });
  await ctrl.ready;
  try {
    const emit = d => { for (const fn of [...listeners]) fn(d); };
    emit({ event: 'hub-manual-result', source: 'center-ipc', snapshot: baseHubSnap({ state: 'idle', lastNotice: 'up-to-date' }) });
    assert.equal(toasts.length, 0, '设置页 check-update 已是最新：toast 由 app-actions-core 弹一次，updateCenter 不再重弹');
    assert.equal(ctrl.getSnapshot().lastNotice, 'up-to-date', '快照状态仍同步到组件');

    emit({ event: 'hub-manual-result', source: 'center-ipc', snapshot: baseHubSnap({ state: 'available', version: '0.2.0', badgeVisible: true }) });
    assert.equal(toasts.length, 0, '设置页发现新版本：不重复弹 toast');
    assert.equal(ctrl.getModalView(), 'details', '手动发现新版本仍打开详情弹窗');

    // 托盘手动检查（无 source:center-ipc）：组件弹 1 次 toast
    emit({ event: 'hub-manual-result', snapshot: baseHubSnap({ state: 'idle', lastNotice: 'up-to-date' }) });
    assert.equal(toasts.length, 1, '托盘手动检查仍恰好 1 次 toast');
  } finally { ctrl.dispose(); }
});

test('N208-B3 设置页 gh-check/gh-download 收进默认收起 details，ghToken 输入框保持在折叠区外', async () => {
  await loadFrontendMod('src/js/views/settings.js');
  const { renderSettings } = await import(pathToFileURL(path.join(ROOT, 'src/js/views/settings.js')).href);
  const content = { innerHTML: '' };
  renderSettings(content, {
    settings: { lan: {}, update: { ghToken: 'PAT' }, hotkeys: {} }, vault: {}, plugins: [], workspaces: [], version: '0.1.0',
  });
  const html = content.innerHTML;
  const iGh = html.indexOf('data-action="gh-check"');
  const iDl = html.indexOf('data-action="gh-download"');
  const iPat = html.indexOf('data-settings="update.ghToken"');
  assert.ok(iGh > 0 && iDl > iGh, '两个旧按钮保留在 DOM 中');
  const dOpen = html.lastIndexOf('<details', iGh);
  const dClose = html.indexOf('</details>', iGh);
  assert.ok(dOpen >= 0 && dClose > iDl, 'gh-check 与 gh-download 位于同一个 <details> 内');
  const openTag = html.slice(dOpen, html.indexOf('>', dOpen) + 1);
  assert.ok(!/\sopen[\s=>]/i.test(openTag + '>') && !/<details[^>]*\sopen/i.test(openTag), 'details 默认收起不带 open 属性：' + openTag);
  assert.ok(iPat > 0 && (iPat < dOpen || iPat > dClose), 'update.ghToken PAT 输入框必须在 details 折叠区之外显著位置');
});

test('N208-B3 启动不再排程 10s autoUpdater 独立检查（消除后台 404 toast 源）', async () => {
  const timeouts = [];
  let updates = 0, restored = 0;
  const app = new EventEmitter();
  app.whenReady = () => Promise.resolve();
  app.requestSingleInstanceLock = () => true;
  app.quit = () => {};
  const noop = () => {};
  const svc = createLifecycleService({
    app, E2E: true, SMOKE: false, BENCH: false, appDir: ROOT, windows: new Set(), globalShortcut: { unregisterAll: noop },
    getQuitting: () => false, setQuitting: noop, sleep: async () => {}, writeCrash: noop,
    migrateLegacyUserData: noop, initStorage: async () => {}, vaultInit: async () => {}, normalizeBioCreds: noop, credStateLoad: noop,
    refreshPlugins: noop, ftsStart: noop, fts: {}, persistClusters: noop, getDb: () => ({}), saveDb: async () => {}, running: new Map(),
    createWindow: noop, buildTray: noop, resetTray: noop, rebuildShortcuts: noop, applyLoginItem: noop,
    restoreLastRunning: () => { restored++; }, startMetricsServer: noop, startLanServer: noop, startApiServer: noop, startFed: noop,
    surfaceCheck: noop, fedLeaseLoad: noop, fedLeaseSave: noop, fedLeases: new Map(), fedSelfName: () => 's',
    autoUpdater: { checkForUpdates: () => { updates++; return Promise.resolve(); } }, stopAllEmbedded: noop,
    platform: 'win32', setTimeoutFn: (fn, ms) => { timeouts.push({ fn, ms }); return { unref: noop }; }, setIntervalFn: () => ({ unref: noop }),
  });
  svc.boot();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(timeouts.map(t => t.ms), [1500]);
  for (const t of timeouts) t.fn();
  assert.equal(updates, 0);
  assert.equal(restored, 1);
});

/* ---------------- 4. reloadPrefs / reloadHubPrefs 持久化重载 ---------------- */

test('N208-B3 reloadHubPrefs 在 initStorage 后重新加载 skippedVersion/autoDownload 并作用于非手动检查', async () => {
  const rel = { tag_name: 'v9.9.9', published_at: '2026-12-30T00:00:00Z', body: '', assets: [] };
  const db = { settings: { update: { autoDownload: true, skippedVersion: '' } } };
  const h = mkService({ dbUpdate: db.settings.update, fetchFn: async () => ({ ok: true, status: 200, json: async () => rel }) });
  // 让 getDb 始终返回同一个可原地替换内容的 db.settings.update 引用
  try {
    h.db.settings.update.skippedVersion = '9.9.9';
    h.db.settings.update.autoDownload = false;
    assert.equal(typeof h.svc.hub.reloadPrefs, 'function', 'hub 必须提供 reloadPrefs');
    assert.equal(typeof h.svc.reloadHubPrefs, 'function', 'updateSvc 必须导出 reloadHubPrefs');
    h.svc.reloadHubPrefs();
    assert.equal(h.svc.hub.getSnapshot().autoDownload, false, 'autoDownload 偏好从存储重载为 false');
    const s = await h.svc.hub.check({ manual: false });
    assert.equal(s.state, 'idle');
    assert.equal(s.lastNotice, 'skipped', '重载后非手动检查跳过 skippedVersion 版本');
  } finally { h.cleanup(); }

  // 未重载前旧内存 prefs 不会跳过——对照验证持久化重载确实生效（而非碰巧跳过）
  const h2 = mkService({ dbUpdate: { autoDownload: false, skippedVersion: '' }, fetchFn: async () => ({ ok: true, status: 200, json: async () => rel }) });
  try {
    h2.db.settings.update.skippedVersion = '9.9.9';
    h2.db.settings.update.autoDownload = false;
    const before = await h2.svc.hub.check({ manual: false });
    assert.equal(before.state, 'available', '未重载前闭包内仍是旧 prefs（不跳过）');
    h2.svc.reloadHubPrefs();
    const after = await h2.svc.hub.check({ manual: false });
    assert.equal(after.lastNotice, 'skipped');
  } finally { h2.cleanup(); }
});

/* ---------------- 5. 便携 helper 状态机 ---------------- */

test('N208-B3 resolveStagedRoot：仅有普通文件的子目录不冒充应用根目录；含 package.json 或 exe 才认内目录', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n208b3-root-'));
  try {
    const staging = path.join(tmp, 'staging');
    const inner = path.join(staging, 'wrapper');
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(inner, 'readme.txt'), 'not an app');
    assert.equal(resolveStagedRoot(staging), staging);
    fs.writeFileSync(path.join(inner, 'package.json'), '{}');
    assert.equal(resolveStagedRoot(staging), inner);
    fs.rmSync(path.join(inner, 'package.json'));
    fs.writeFileSync(path.join(inner, 'MyApp.exe'), 'MZ');
    assert.equal(resolveStagedRoot(staging, 'OpsDeck.exe'), inner, '含非卸载 .exe 可执行文件即识别内目录');
    fs.rmSync(path.join(inner, 'MyApp.exe'));
    fs.writeFileSync(path.join(inner, 'Uninstall.exe'), 'MZ');
    assert.equal(resolveStagedRoot(staging, 'OpsDeck.exe'), staging, '仅卸载程序不算应用主可执行文件');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N208-B3 executeUpdatePlan verify-root：非安装 zip 返回 verify-root 失败且不覆盖 installDir 原文件', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n208b3-vroot-'));
  try {
    const inst = path.join(tmp, 'install'), staging = path.join(tmp, 'staging');
    fs.mkdirSync(inst, { recursive: true });
    fs.writeFileSync(path.join(inst, 'OpsDeck.exe'), 'OLD-APP-EXE');
    fs.writeFileSync(path.join(inst, 'marker.txt'), 'ORIGINAL-MARKER');
    const zipPath = path.join(tmp, 'wrong.zip');
    fs.writeFileSync(zipPath, makeZipBuffer({ 'random-folder/readme.txt': 'WRONG DOC', 'random-folder/data.txt': 'JUNK' }));
    const resultFile = path.join(tmp, 'result.json');
    const plan = {
      zipPath, installDir: inst, parentPid: 0, stagingDir: staging, backupDir: path.join(tmp, 'backup'),
      preservePaths: [], relaunch: null, resultFile, timeoutMs: 10000,
    };
    const out = executeUpdatePlan(plan);
    assert.equal(out.ok, false);
    assert.equal(out.stage, 'verify-root');
    assert.equal(fs.readFileSync(path.join(inst, 'OpsDeck.exe'), 'utf8'), 'OLD-APP-EXE');
    assert.equal(fs.readFileSync(path.join(inst, 'marker.txt'), 'utf8'), 'ORIGINAL-MARKER');
    assert.deepEqual(fs.readdirSync(inst).sort(), ['OpsDeck.exe', 'marker.txt'], 'installDir 不被塞入 random-folder');
    const saved = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(saved.ok, false);
    assert.equal(saved.stage, 'verify-root');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N208-B3 回滚失败 rolledBack:false 且绝不自动拉起半新半旧目录', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n208b3-rbfail-'));
  try {
    const inst = path.join(tmp, 'install'), staged = path.join(tmp, 'staged'), backup = path.join(tmp, 'backup');
    fs.mkdirSync(inst, { recursive: true });
    fs.writeFileSync(path.join(inst, 'OpsDeck.exe'), 'OLD-EXE');
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(staged, 'OpsDeck.exe'), 'NEW-EXE');
    fs.writeFileSync(path.join(staged, 'z-boom.txt'), 'BOOM');

    const realFs = fs;
    const fsMod = Object.create(realFs, {
      copyFileSync: {
        value: (src, dst) => {
          if (path.resolve(src).startsWith(path.resolve(backup) + path.sep)) throw new Error('RESTORE_COPY_FAIL');
          if (path.basename(String(dst)) === 'z-boom.txt') throw new Error('APPLY_DISK_FULL');
          return realFs.copyFileSync(src, dst);
        },
      },
    });
    const r = applyStagedTree(staged, inst, backup, { preservePaths: [], fsMod });
    assert.equal(r.ok, false);
    assert.equal(r.rolledBack, false, '回滚 copy 失败时必须返回 rolledBack:false');

    // executeUpdatePlan 级：失败阶段为 apply 且 rolledBack=false，relaunch 注入不存在路径也绝不被尝试拉起
    const zipPath = path.join(tmp, 'valid.zip');
    fs.writeFileSync(zipPath, makeZipBuffer({ 'OpsDeck.exe': 'NEW-EXE', 'z-boom.txt': 'BOOM' }));
    const plan = {
      zipPath, installDir: inst, parentPid: 0, stagingDir: path.join(tmp, 'st2'), backupDir: path.join(tmp, 'backup2'),
      preservePaths: [],
      relaunch: { command: path.join(tmp, 'no-such-relaunch.exe'), args: [] },
      resultFile: path.join(tmp, 'rb-result.json'), timeoutMs: 10000,
    };
    const planFs = Object.create(realFs, {
      copyFileSync: {
        value: (src, dst) => {
          if (path.resolve(src).startsWith(path.resolve(plan.backupDir) + path.sep)) throw new Error('RESTORE_FAIL_IN_PLAN');
          if (path.basename(String(dst)) === 'z-boom.txt') throw new Error('APPLY_FAIL_IN_PLAN');
          return realFs.copyFileSync(src, dst);
        },
      },
    });
    const out = executeUpdatePlan(plan, { fsMod: planFs });
    assert.equal(out.ok, false);
    assert.equal(out.stage, 'apply');
    assert.equal(out.rolledBack, false);
    assert.ok(!out.relaunchPid && !out.relaunchError, '回滚失败不得尝试自动拉起 relaunch');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N208-B3 relaunch 命令路径不存在时 executeUpdatePlan 同步返回 ok:false 写 resultFile 且不调用 cp.spawn', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n208b3-rel-'));
  const realSpawn = cp.spawn;
  const spawnCalls = [];
  try {
    const inst = path.join(tmp, 'install');
    fs.mkdirSync(inst, { recursive: true });
    fs.writeFileSync(path.join(inst, 'OpsDeck.exe'), 'OLD');
    const zipPath = path.join(tmp, 'ok.zip');
    fs.writeFileSync(zipPath, makeZipBuffer({ 'OpsDeck.exe': 'NEW-EXE' }));
    const resultFile = path.join(tmp, 'result.json');
    const missing = path.join(tmp, 'missing-dir', 'ghost.exe');
    cp.spawn = (...a) => { spawnCalls.push(a); const e = new EventEmitter(); e.unref = () => {}; e.pid = 999; return e; };
    let out;
    try {
      out = executeUpdatePlan({
        zipPath, installDir: inst, parentPid: 0, stagingDir: path.join(tmp, 'st'), backupDir: path.join(tmp, 'bk'),
        preservePaths: [], relaunch: { command: missing, args: [] }, resultFile, timeoutMs: 10000,
      });
    } finally { cp.spawn = realSpawn; }
    assert.equal(out.ok, false);
    assert.equal(out.stage, 'relaunch');
    assert.equal(spawnCalls.length, 0, '路径不存在时不得先 spawn');
    const saved = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(saved.ok, false);
    assert.equal(saved.stage, 'relaunch');
  } finally {
    cp.spawn = realSpawn;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('N208-B3 relaunch 子进程异步 error 事件有监听防崩溃并写入 resultFile 失败状态', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n208b3-relasync-'));
  const realSpawn = cp.spawn;
  let unhandledError = false;
  try {
    const inst = path.join(tmp, 'install');
    fs.mkdirSync(inst, { recursive: true });
    fs.writeFileSync(path.join(inst, 'OpsDeck.exe'), 'OLD');
    const zipPath = path.join(tmp, 'ok.zip');
    fs.writeFileSync(zipPath, makeZipBuffer({ 'OpsDeck.exe': 'NEW-EXE' }));
    const resultFile = path.join(tmp, 'result.json');
    let fakeChild = null;
    cp.spawn = () => {
      const e = new EventEmitter();
      e.unref = () => {};
      e.pid = 4321;
      fakeChild = e;
      return e;
    };
    try {
      executeUpdatePlan({
        zipPath, installDir: inst, parentPid: 0, stagingDir: path.join(tmp, 'st'), backupDir: path.join(tmp, 'bk'),
        preservePaths: [], relaunch: { command: process.execPath, args: ['-e', '0'] }, resultFile, timeoutMs: 10000,
      });
    } finally { cp.spawn = realSpawn; }
    assert.ok(fakeChild, 'relaunch 已调用 spawn 创建子进程');
    assert.ok(fakeChild.listenerCount('error') > 0, 'spawn 后立即挂 error 监听');
    setTimeout(() => {
      if (fakeChild.listenerCount('error') > 0) fakeChild.emit('error', new Error('simulated async uv_spawn ENOENT'));
      else unhandledError = true;
    }, 0);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(unhandledError, false, '不得存在无监听器的 error 事件（否则真实进程 uncaughtException 崩溃）');
    const saved = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(saved.ok, false);
    assert.equal(saved.stage, 'relaunch');
    assert.ok(String(saved.relaunchError || '').includes('simulated async'), JSON.stringify(saved));
  } finally {
    cp.spawn = realSpawn;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ---------------- 6. last-update-result 消费与前端 toast 模型 ---------------- */

test('N208-B3 consumePortableUpdateResult 读取一次后删除不重复、透传发送渲染端事件', () => {
  const h = mkService();
  try {
    const dir = path.join(h.tmp, 'update-center');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'last-update-result.json');
    const payload = { ok: false, stage: 'apply', error: 'boom' };
    fs.writeFileSync(file, JSON.stringify(payload));
    assert.equal(typeof h.svc.consumePortableUpdateResult, 'function');
    const got = h.svc.consumePortableUpdateResult();
    assert.deepEqual(got, payload);
    assert.equal(fs.existsSync(file), false, '消费后删除 result 文件防重复弹窗');
    assert.deepEqual(h.calls.sent.filter(s => s.payload && s.payload.event === 'last-update-result'), [
      { ch: 'update:status', payload: { event: 'last-update-result', result: payload } },
    ]);
    assert.equal(h.svc.consumePortableUpdateResult(), null, '第二次调用返回 null');
    assert.equal(h.calls.sent.filter(s => s.payload && s.payload.event === 'last-update-result').length, 1);

    // 损坏 JSON 也清理且不抛错
    fs.writeFileSync(file, '{broken json');
    assert.equal(h.svc.consumePortableUpdateResult(), null);
    assert.equal(fs.existsSync(file), false);
  } finally { h.cleanup(); }
});

test('N208-B3 app-subscriptions 订阅收到 last-update-result 事件弹出成功/失败 toast（双语 i18n 键匹配）', async () => {
  const i18n = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/js/i18n-strings.json'), 'utf8'));
  const tZh = (k, params) => {
    let s = (i18n['zh-CN'] || {})[k] || k;
    if (params) for (const [pk, pv] of Object.entries(params)) s = s.split('{' + pk + '}').join(String(pv));
    return s;
  };
  let onUpdateFn = null;
  const toasts = [];
  globalThis.__b3SubApi = new Proxy({
    onUpdate: fn => { onUpdateFn = fn; },
    syncQueueStatus: async () => ({ ok: true, items: [] }),
  }, { get: (obj, k) => (k in obj ? obj[k] : () => {}) });
  globalThis.__b3SubToast = (m, type, ms) => toasts.push({ m, type, ms });
  globalThis.__b3SubT = tZh;
  globalThis.__b3SubState = { view: 'services', metrics: {}, health: {}, urls: {}, settings: {} };
  const dataUrl = code => 'data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64');
  const stubs = {
    './ui.js': `export const api = globalThis.__b3SubApi; export const toast = globalThis.__b3SubToast; export const esc = s => String(s ?? '');`,
    './i18n.js': `export const t = (k, p) => globalThis.__b3SubT(k, p);`,
    './store.js': `export const state = globalThis.__b3SubState;`,
    './components/logPanel.js': `export const refreshLogTabs=()=>{}, appendLogEntry=()=>{}, appendLogEntries=()=>{}, appendPtyData=()=>{}, invalidateLocalLogs=()=>{};`,
    './views/fed.js': `export const setFedResults=()=>{};`,
    './views/services.js': `export const runInfoHtml=()=>"";`,
  };
  let src = fs.readFileSync(path.join(ROOT, 'src/js/app-subscriptions.js'), 'utf8');
  for (const [spec, code] of Object.entries(stubs)) src = src.split(`'${spec}'`).join(`'${dataUrl(code)}'`);
  const origMatchMedia = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ addEventListener() {} });
  try {
    const mod = await import(dataUrl(src));
    mod.subscribeEvents({ doRender() {}, renderContent() {}, applyTheme() {} });
    assert.equal(typeof onUpdateFn, 'function');
    onUpdateFn({ event: 'last-update-result', result: { ok: false, stage: 'apply', error: 'boom-fail' } });
    onUpdateFn({ event: 'last-update-result', result: { ok: true, version: '0.2.0' } });
    assert.equal(toasts.length, 2);
    assert.equal(toasts[0].type, 'err');
    assert.ok(toasts[0].m.includes('boom-fail') && !toasts[0].m.includes('{error}'), toasts[0].m);
    assert.equal(toasts[1].type, 'ok');
    assert.ok(toasts[1].m.includes('0.2.0') && !toasts[1].m.includes('{version}'), toasts[1].m);
  } finally {
    globalThis.matchMedia = origMatchMedia;
    delete globalThis.__b3SubApi; delete globalThis.__b3SubToast; delete globalThis.__b3SubT; delete globalThis.__b3SubState;
  }
});
