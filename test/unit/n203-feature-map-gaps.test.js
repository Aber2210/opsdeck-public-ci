/** N203 功能地图缺口项分批回归测试（B1 状态/事件同步、B2 回放/E2E 钩子、B3 联邦开关热生效、B4 矩阵口径） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const { createDataService } = require('../../scripts/data-service.js');

const ROOT = path.join(__dirname, '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function importWithStubs(rel, stubs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n203-fe-'));
  let src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  let idx = 0;
  for (const [spec, content] of Object.entries(stubs)) {
    const fileName = `stub-${idx++}.mjs`;
    src = src.split(`from '${spec}'`).join(`from './${fileName}'`);
    fs.writeFileSync(path.join(tmp, fileName), content, 'utf8');
  }
  const copyPath = path.join(tmp, path.basename(rel).replace(/\.js$/, '') + '-copy.mjs');
  fs.writeFileSync(copyPath, src, 'utf8');
  try {
    const mod = await import(pathToFileURL(copyPath).href);
    return { mod, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
  } catch (e) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} throw e; }
}

function mkMinimalDataPayload(db) {
  const mapKeys = ['running', 'logBuf', 'logWriteQ', 'logWriteDepth', 'errClusters', 'clusterDirty', 'llmSessions', 'healthState', 'healthTimers', 'healthTimeouts', 'healthGen', 'healthHistory', 'alertState', 'urlState', 'urlTail', 'lastMetrics', 'metricsHistory', 'exiting'];
  const maps = {};
  for (const k of mapKeys) maps[k] = new Map();
  const ds = createDataService(Object.assign({
    getDb: () => db, app: { getPath: () => os.tmpdir(), getVersion: () => '15.0.2' },
    getPlugins: () => [], BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '',
    fts: { ready: true, fatal: false }, vault: { blob: null, key: null, data: { secrets: {} } }, ptyMod: null,
  }, maps));
  return ds;
}

test('N203-B1-1 R301 凭据事件流进入 getDataPayload：白名单投影仅含安全字段且最多 20 条', () => {
  const credEvents = Array.from({ length: 30 }, (_, i) => ({
    ts: 1700000000000 + i, factor: i % 2 ? 'pin' : 'bio', ok: i % 3 === 0, fails: i, locked: i % 5 === 0,
    secretPin: '123456-super-secret', rawPassword: 'leak-me-not',
  }));
  const db = { services: [], profiles: [], workspaces: [], terminals: [], templates: [], settings: {}, credEvents };
  const ds = mkMinimalDataPayload(db);
  const p = ds.getDataPayload();
  assert.ok(Array.isArray(p.credEvents), 'getDataPayload 须携带 credEvents 数组');
  assert.equal(p.credEvents.length, 20, '最多投影最近 20 条');
  assert.deepEqual(Object.keys(p.credEvents[0]).sort(), ['factor', 'fails', 'locked', 'ok', 'ts'].sort(), '只允许白名单字段进入渲染层，剥离 secretPin/rawPassword 等额外键');
  assert.ok(!JSON.stringify(p.credEvents).includes('super-secret'), '不得含任何秘密字段值');
});

test('N203-B1-2 subscribeEvents 初始拉取 syncQueueStatus、同步队列推送刷新设置页，并订阅 onCredEvents 更新状态', async () => {
  const handlers = {};
  const credHandlers = [];
  const apiStub = new Proxy({
    onStatus: fn => { handlers.status = fn; },
    onSyncQueue: fn => { handlers.syncQueue = fn; },
    onCredEvents: fn => { credHandlers.push(fn); },
    syncQueueStatus: async () => ({ ok: true, items: [{ target: 'webdav', ts: 123, error: 'saved-in-db' }] }),
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  const stateObj = { view: 'settings', metrics: {}, health: {}, urls: {}, syncQueue: [], credEvents: [], settings: {} };
  let renders = 0;
  globalThis.__n203Api = apiStub;
  globalThis.__n203State = stateObj;
  const { mod, cleanup } = await importWithStubs('src/js/app-subscriptions.js', {
    './ui.js': `export const api = globalThis.__n203Api; export const toast = () => {}; export const esc = s => String(s);`,
    './i18n.js': `export const t = k => k;`,
    './store.js': `export const state = globalThis.__n203State;`,
    './components/logPanel.js': `export const refreshLogTabs=()=>{}, appendLogEntry=()=>{}, appendLogEntries=()=>{}, appendPtyData=()=>{}, invalidateLocalLogs=()=>{};`,
    './views/fed.js': `export const setFedResults=()=>{};`,
    './views/services.js': `export const runInfoHtml=()=>"";`,
  });
  const origMatchMedia = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ addEventListener: () => {} });
  try {
    mod.subscribeEvents({ doRender: () => { renders++; }, renderContent: () => { renders++; }, applyTheme: () => {} });
    await sleep(20);
    assert.deepEqual(stateObj.syncQueue.map(q => q.error), ['saved-in-db'], '初始化时须主动调用 syncQueueStatus 拉取 DB 已有队列');
    assert.ok(renders >= 1, '初始拉取填充 syncQueue 后设置页须刷新');
    const rBefore = renders;
    handlers.syncQueue([{ target: 'webdav', ts: 124, error: 'pushed' }]);
    assert.equal(stateObj.syncQueue[0].error, 'pushed');
    assert.ok(renders > rBefore, '收到 sync:queue 推送后设置页队列 UI 须立即重渲染');
    assert.equal(credHandlers.length, 1, '须订阅 onCredEvents 消费凭据事件流');
    credHandlers[0]([{ ts: 5, factor: 'pin', ok: false, fails: 1 }]);
    assert.equal(stateObj.credEvents.length, 1);
    assert.equal(stateObj.credEvents[0].factor, 'pin');
  } finally {
    globalThis.matchMedia = origMatchMedia;
    delete globalThis.__n203Api;
    delete globalThis.__n203State;
    cleanup();
  }
});

test('N203-B1-3 store.reload 同步 credEvents 且设置页保险库下渲染凭据事件并全转义', async () => {
  const credEvents = [{ ts: 1700000001000, factor: '<img src=x onerror=1>', ok: false, fails: 3 }];
  globalThis.__n203Cred = credEvents;
  const { mod: stMod, cleanup: c1 } = await importWithStubs('src/js/store.js', {
    './ui.js': `export const api = { getData: async () => ({ settings: {}, credEvents: globalThis.__n203Cred }) };`,
  });
  try {
    await stMod.reload();
    assert.deepEqual(stMod.state.credEvents, credEvents, 'reload() 必须把 payload 的 credEvents 同步进 state');
  } finally { delete globalThis.__n203Cred; c1(); }

  globalThis.__n203StateCred = credEvents;
  const { mod: setMod, cleanup: c2 } = await importWithStubs('src/js/views/settings.js', {
    '../ui.js': `export const roleAllows = () => true; export const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');`,
    '../store.js': `export const state = { credEvents: globalThis.__n203StateCred || [], services: [] };`,
    '../i18n.js': `export const t = k => k;`,
    '../components/lanSecurityPanel.js': `export function lanSecurityMarkup() { return ''; }`,
  });
  try {
    const content = { innerHTML: '' };
    setMod.renderSettings(content, { settings: { card: {}, market: {}, lan: {}, api: {}, metrics: {}, sync: {}, notify: {}, observability: {}, agent: { whitelist: [] }, hotkeys: {} }, plugins: [], workspaces: [], services: [], version: '15.0.2' });
    assert.ok(content.innerHTML.includes('data-cred-events'), '设置页须渲染凭据事件区块');
    assert.ok(content.innerHTML.includes('&lt;img src=x onerror=1&gt;'), 'factor 文本须 HTML 转义防 XSS');
    assert.ok(!content.innerHTML.includes('<img src=x onerror=1>'), '不得原样输出未转义标签');
  } finally { delete globalThis.__n203StateCred; c2(); }
});


function mkModalLayer() {
  const classes = new Set();
  return {
    innerHTML: '', _checked: [{ checked: true, dataset: { diff: 's:s1' } }], _ts: '1735689600000', _confirmMsgs: [],
    classList: { add(c) { classes.add(c); }, remove(c) { classes.delete(c); }, has(c) { return classes.has(c); } },
    querySelector: sel => (sel === '[data-replay-ts]' ? { value: layer._ts } : null),
    querySelectorAll: sel => (sel === '.cf-field' ? [] : (sel.includes('input[data-diff]') ? layer._checked : [])),
  };
}
var layer = null;

function mkPreviewObj(svcList) {
  return { ok: true, source: 'svc', schemaVersion: 7, services: svcList, profiles: [], templates: [], remote: { services: [] }, issues: [], impact: null };
}

async function setupPreviewModal(apiExtra, confirmNext) {
  const layerObj = mkModalLayer();
  layer = layerObj;
  const box = { layer: layerObj, confirmNext: confirmNext, confirmCalls: [], applyCalls: [], toastCalls: [], pullAtCalls: [] };
  globalThis.__n203Modal = box;
  box.api = Object.assign({
    cfgsvcPreview: async () => mkPreviewObj([{ id: 's1', name: 'RemoteS', op: 'modify' }]),
    configPreview: async () => mkPreviewObj([{ id: 's1', name: 'RemoteS', op: 'modify' }]),
    cfgsvcHistory: async () => ({ ok: true, history: [{ ts: 1735689600000 }] }),
    cfgsvcPullAt: async ts => { box.pullAtCalls.push(ts); return mkPreviewObj([{ id: 's1', name: 'SnapshotOld', op: 'modify' }]); },
    configApplySet: async p => { box.applyCalls.push(p); return { ok: true, counts: { services: 1, profiles: 0, templates: 0 } }; },
  }, apiExtra || {});
  const { mod, cleanup } = await importWithStubs('src/js/modals/config-preview-modal.js', {
    '../ui.js': `const box = globalThis.__n203Modal; export const api = box.api; export const toast = (...a) => box.toastCalls.push(a); export const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); export const confirmDialog = async opts => { box.confirmCalls.push(opts); return box.confirmNext; };`,
    '../i18n.js': `export const t = k => k;`,
    '../store.js': `export const reload = async () => {};`,
    './impact-html.js': `export const impactHtml = () => '';`,
  });
  globalThis.document = { getElementById: id => (id === 'modalLayer' ? layerObj : null) };
  return {
    box, layerObj, mod,
    click: async sel => {
      await layerObj.onclick({ target: { closest: s => (s === sel ? {} : null) } });
    },
    cleanup: () => { cleanup(); delete globalThis.document; delete globalThis.__n203Modal; },
  };
}

test('N203-B2-1 R275 普通预览 apply 必须二次确认（取消不调用 configApplySet，确认才应用且带 schemaVersion）', async () => {
  const env = await setupPreviewModal(null, false);
  try {
    await env.mod.showConfigPreview('svc');
    assert.ok(env.layerObj.classList.has('open'), '弹窗已打开');
    await env.click('[data-cact=apply]');
    assert.equal(env.box.confirmCalls.length, 1, 'apply 前必须调用 confirmDialog');
    assert.equal(env.box.applyCalls.length, 0, '用户取消确认时不得调用 configApplySet');

    env.box.confirmNext = true;
    await env.click('[data-cact=apply]');
    assert.equal(env.box.applyCalls.length, 1, '用户确认后执行一次 configApplySet');
    assert.equal(env.box.applyCalls[0].preview.schemaVersion, 7, 'preview 携带 schemaVersion 契约保持');
  } finally { env.cleanup(); }
});

test('N203-B2-2 R163 svc 历史回放下拉调 cfgsvcPullAt(精确 ts 字符串) 渲染只读回放且无 apply，可返回最新预览', async () => {
  const env = await setupPreviewModal(null, true);
  try {
    await env.mod.showConfigPreview('svc');
    assert.ok(env.layerObj.innerHTML.includes('data-replay-ts'), 'svc 预览弹窗须包含历史快照下拉');
    await env.click('[data-cact=replay-at]');
    assert.deepEqual(env.box.pullAtCalls, ['1735689600000'], '传给 cfgsvcPullAt 的 ts 必须是精确字符串（服务端按 String(h.ts)===at 匹配）');
    assert.ok(env.layerObj.innerHTML.includes('cf.replayReadOnly'), '回放预览须显示只读提示横幅');
    assert.ok(!env.layerObj.innerHTML.includes('data-cact="apply"'), '只读回放模式不得渲染可写 apply 按钮');

    await env.click('[data-cact=latest]');
    assert.ok(env.layerObj.innerHTML.includes('data-cact="apply"'), '返回最新预览后恢复可应用的最新预览');
  } finally { env.cleanup(); }
});

test('N203-B2-3 当前无差异（total=0）的 svc 配置仍允许打开弹窗进入历史回放', async () => {
  const env = await setupPreviewModal({ cfgsvcPreview: async () => mkPreviewObj([]) }, true);
  try {
    await env.mod.showConfigPreview('svc');
    assert.ok(env.layerObj.classList.has('open'), '当前无差异时仍须打开弹窗供历史回放');
    assert.ok(env.layerObj.innerHTML.includes('data-cact="replay-at"'), '回放预览按钮可达');
  } finally { env.cleanup(); }
});


test('N203-B3-1 设置页联邦分区渲染 discoverable 开关并与设置值一致', async () => {
  const { mod, cleanup } = await importWithStubs('src/js/views/settings.js', {
    '../ui.js': `export const roleAllows = () => true; export const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');`,
    '../store.js': `export const state = { credEvents: [], services: [] };`,
    '../i18n.js': `export const t = k => k;`,
    '../components/lanSecurityPanel.js': `export function lanSecurityMarkup() { return ''; }`,
  });
  const st = fed => ({ settings: { card: {}, market: {}, lan: {}, api: {}, metrics: {}, sync: {}, notify: {}, observability: {}, agent: { whitelist: [] }, hotkeys: {}, federation: fed }, plugins: [], workspaces: [], services: [], version: '15.0.2' });
  try {
    const c1 = { innerHTML: '' };
    mod.renderSettings(c1, st({ discoverable: true }));
    assert.ok(c1.innerHTML.includes('data-settings="federation.discoverable"'), '须渲染 federation.discoverable 开关');
    assert.match(c1.innerHTML, /data-settings="federation\.discoverable" checked/, 'discoverable=true 时勾选');

    const c2 = { innerHTML: '' };
    mod.renderSettings(c2, st({ discoverable: false }));
    assert.doesNotMatch(c2.innerHTML, /data-settings="federation\.discoverable" checked/, 'discoverable=false 时不勾选');
  } finally { cleanup(); }
});

test('N203-B3-2 settings-service.saveSettings 对 federation 变更触发 restartFed，非 federation 变更不触发', () => {
  const { createSettingsService } = require('../../scripts/settings-service.js');
  const db = { settings: { language: 'zh-CN', federation: { secret: 'S', manual: [{ url: 'https://m', token: 'T' }], discoverable: false }, lan: { port: 9928 }, metrics: { port: 9927 }, api: { port: 9929 }, market: { mirrors: [] } } };
  let restartCalls = 0;
  const svc = createSettingsService({
    getDb: () => db, saveDb: () => {}, t: k => k, auditLog: () => {}, app: { setLoginItemSettings() {} },
    dialog: {}, shell: {}, getAnyWin: () => null, iconsDir: () => os.tmpdir(), crashDir: () => os.tmpdir(),
    rebuildShortcuts: () => [], rebuildTray: () => {}, startMetricsServer: () => {}, startLanServer: () => {}, startApiServer: () => {},
    restartFed: () => { restartCalls++; },
  });
  const r = svc.saveSettings({ federation: { discoverable: true } });
  assert.equal(r.ok, true);
  assert.equal(db.settings.federation.discoverable, true);
  assert.equal(db.settings.federation.manual.length, 1, '部分补丁合并不冲掉 manual 列表');
  assert.equal(db.settings.federation.secret, 'S', '未传 secret 不被清空');
  assert.equal(restartCalls, 1, 'federation 保存后须调用一次 restartFed');

  svc.saveSettings({ theme: 'dark' });
  assert.equal(restartCalls, 1, '非 federation 保存不触发联邦重启');
});

test('N203-B3-3 fed-service stopFed/restartFed 幂等清理 socket 与定时器，默认关无 socket，手动节点增删触发启停', async () => {
  const { createFedService } = require('../../scripts/fed-service.js');
  const socks = [];
  const timers = [];
  const fakeDgram = {
    createSocket: () => {
      const s = { handlers: {}, closed: false, boundPort: null, on(ev, cb) { this.handlers[ev] = cb; }, bind(p) { this.boundPort = p; if (this.handlers.listening) this.handlers.listening(); }, setBroadcast() {}, send() {}, close() { this.closed = true; } };
      socks.push(s);
      return s;
    },
  };
  const origSetInterval = global.setInterval, origClearInterval = global.clearInterval, origSetTimeout = global.setTimeout, origClearTimeout = global.clearTimeout;
  global.setInterval = (fn, ms) => { const h = { fn, ms, kind: 'interval', cleared: false, unref() {} }; timers.push(h); return h; };
  global.clearInterval = h => { if (h) h.cleared = true; };
  global.setTimeout = (fn, ms) => { const h = { fn, ms, kind: 'timeout', cleared: false, unref() {} }; timers.push(h); return h; };
  global.clearTimeout = h => { if (h) h.cleared = true; };

  const db = { settings: { federation: { discoverable: false, manual: [], secret: '' } }, services: [] };
  const svc = createFedService({
    getDb: () => db, saveDb: () => {}, uuid: () => 'u', resolveEnvValue: v => v, outboundOk: () => true, t: k => k,
    send: () => {}, auditLog: () => {}, sendWebhook: () => {}, lanIp: () => '127.0.0.1', appVersion: () => '15.0.2',
    getUserData: () => os.tmpdir(), running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => ({ ok: true }),
    ftsSearch: async () => ({ ok: true }), writeJsonAtomicFn: () => Promise.resolve(), dgramMod: fakeDgram, nowFn: () => Date.now(),
  });
  const liveAnnounceTimers = () => timers.filter(x => x.ms === 10000 && !x.cleared).length;
  try {
    svc.startFed();
    assert.equal(socks.length, 0, '默认 discoverable=false 且无手动节点时不建 socket');
    assert.equal(typeof svc.stopFed, 'function');
    assert.equal(typeof svc.restartFed, 'function');

    db.settings.federation.discoverable = true;
    svc.startFed();
    assert.equal(socks.length, 1, '开启可被发现后建 1 个 UDP socket');
    assert.equal(liveAnnounceTimers(), 1, '建立 1 个 announce 定时器');

    svc.restartFed();
    assert.equal(socks.length, 2, 'restartFed 重建 socket');
    assert.equal(socks[0].closed, true, '旧 socket 必须关闭而非泄漏叠加');
    assert.equal(liveAnnounceTimers(), 1, '重入后仍只有 1 个 announce 定时器');
    assert.equal(svc.getFedSock(), socks[1]);

    db.settings.federation.discoverable = false;
    svc.restartFed();
    assert.equal(socks[1].closed, true, '关闭可被发现后原 socket 关闭');
    assert.equal(svc.getFedSock(), null, '关闭后可被发现时 getFedSock 返回 null');
    assert.equal(liveAnnounceTimers(), 0, '关闭后无遗留 announce 定时器');

    // 手动节点增删触发自动重启：添加 manual 时无 discoverable 也应起监听 socket，删除后停掉
    const addR = svc.fedAdd({ url: 'https://peer-one.example' });
    assert.equal(addR.ok, true);
    assert.equal(db.settings.federation.manual.length, 1);
    assert.ok(svc.getFedSock(), '添加手动节点后联邦运行时立即生效启动 socket');
    const sockBeforeRemove = svc.getFedSock();
    const rmR = svc.fedRemove('https://peer-one.example');
    assert.equal(rmR.ok, true);
    assert.equal(svc.getFedSock(), null, '删除最后手动节点且 discoverable=false 时 socket 停止');
    assert.equal(sockBeforeRemove.closed, true);
  } finally {
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
  }
});


test('N203-B4-1 summarizeMatrix 将纯 ✅ 与 ✅(beta) 分开统计，不折叠为纯 ✅', () => {
  const { summarizeMatrix, buildScope } = require('../../scripts/15.0-scope.js');
  const mat = [
    '| # | 需求 | 状态 | 实现位置 |',
    '|---|---|---|---|',
    '| R1 | 纯完成 | ✅ | scripts/a.js |',
    '| R2 | 实验项 | ✅(beta) | scripts/b.js |',
    '| R3 | 部分 | ⚠ | scripts/c.js |',
    '| R4 | 未做 | ❌ | — |',
  ].join('\n');
  const m = summarizeMatrix(mat);
  assert.equal(m.total, 4);
  assert.equal(m.ok, 1, 'm.ok 只计纯 ✅，不并入 beta');
  assert.equal(m.beta, 1, 'm.beta 单独报告 beta 数');
  assert.equal(m.warn, 1);
  assert.equal(m.no, 1);
  assert.equal(m.remaining.length, 2);
  const scope = buildScope({ matrixText: mat, tauri: {} });
  assert.ok(scope.markdown.includes('纯 ✅ 1'), 'markdown 须标明纯 ✅ 数量');
  assert.ok(scope.markdown.includes('✅(beta) 1'), 'markdown 须单列 ✅(beta) 数量');
  assert.ok(scope.markdown.includes('剩余 2 项'), '保留既有剩余项摘要格式');
});

test('N203-B4-2 docs/34 已按分离口径重生成且 --check 一致；docs/37 不再写折叠的裸 319 ✅', () => {
  const fsx = require('fs');
  const doc34 = fsx.readFileSync(path.join(ROOT, 'docs/34-15.0-scope.md'), 'utf8');
  assert.ok(doc34.includes('纯 ✅ 306') && doc34.includes('✅(beta) 13'), 'docs/34 须反映真实 306 纯 ✅ + 13 beta');
  assert.ok(!doc34.includes('✅ 319；'), 'docs/34 不得再把 319 全写成纯 ✅');
  const doc37 = fsx.readFileSync(path.join(ROOT, 'docs/37-remaining-roadmap.md'), 'utf8').split('\n').slice(0, 5).join('\n');
  assert.ok(!doc37.includes('✅ 319；'), 'docs/37 头部手写口径同步去掉折叠写法');
  const cp = require('child_process');
  const r = cp.spawnSync(process.execPath, ['scripts/15.0-scope.js', '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, `scope --check 须 exit 0: ${r.stdout} ${r.stderr}`);
});

test('N203-B4-3 R173/R306 边界注记、UC-088 计数修正与 preload SDK 面定位注释齐备且矩阵 strict 通过', () => {
  const fsx = require('fs');
  const doc01 = fsx.readFileSync(path.join(ROOT, 'docs/01-需求文档.md'), 'utf8');
  const r173 = doc01.split('\n').find(l => l.startsWith('| R173 |'));
  const r306 = doc01.split('\n').find(l => l.startsWith('| R306 |'));
  assert.ok(r173.includes('政策声明') && r173.includes('非代码'), 'R173 标明为政策声明记录行而非代码交付');
  assert.ok(r306.includes('未接线') && r306.includes('UC-086'), 'R306 标明生产未接线 UC-086 延期边界');
  const st = JSON.parse(fsx.readFileSync(path.join(ROOT, 'docs/remediation-state.json'), 'utf8'));
  const uc088 = ((st.verification && st.verification.deferred_explicit) || []).find(x => String(x).startsWith('UC-088:'));
  assert.ok(uc088 && uc088.includes('119') && !uc088.includes('121'), `UC-088 计数须与实际 119 sync 一致：${uc088}`);
  const pre = fsx.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  assert.match(pre, /\/\*[^\n]*SDK[^\n]*\n\s*installUpdate:/, 'installUpdate 上方须有 SDK 定位注释');
  assert.match(pre, /\/\*[^\n]*(?:SDK|自检|surface)[^\n]*\n\s*quorumReview:/i, 'quorumReview 上方须有自检/SDK 定位注释');

  const cp = require('child_process');
  const m = cp.spawnSync(process.execPath, ['scripts/check-capability-matrix.js', '--strict'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(m.status, 0, `matrix --strict 须仍 exit 0: ${m.stdout} ${m.stderr}`);
});


test('N203-FIX-1 旧 socket 迟到 listening 不得创建幽灵定时器、借用新 socket 发包或逃过 stopFed 清理', () => {
  const { createFedService } = require('../../scripts/fed-service.js');
  const origSetInterval = global.setInterval, origClearInterval = global.clearInterval;
  const timers = [];
  global.setInterval = (fn, ms) => { const h = { fn, ms, cleared: false }; timers.push(h); return h; };
  global.clearInterval = h => { if (h) h.cleared = true; };

  function mkSockEnv() {
    const socks = [];
    const dgramMod = {
      createSocket: () => {
        const s = {
          handlers: {}, closed: false, sends: 0,
          on(ev, cb) { this.handlers[ev] = cb; },
          bind() {},   // 模拟异步 bind：listening 不立即触发，由测试显式触发
          setBroadcast() {}, send() { this.sends++; }, close() { this.closed = true; },
        };
        socks.push(s);
        return s;
      },
    };
    const db = { settings: { federation: { discoverable: true, manual: [] } }, services: [] };
    const svc = createFedService({
      getDb: () => db, saveDb: () => {}, uuid: () => 'u', resolveEnvValue: v => v, outboundOk: () => true, t: k => k,
      send: () => {}, auditLog: () => {}, sendWebhook: () => {}, lanIp: () => '127.0.0.1', appVersion: () => '15.0.2',
      getUserData: () => os.tmpdir(), running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => ({ ok: true }),
      ftsSearch: async () => ({ ok: true }), writeJsonAtomicFn: () => Promise.resolve(), dgramMod, nowFn: () => Date.now(),
    });
    return { socks, db, svc, liveTimers: () => timers.filter(x => x.ms === 10000 && !x.cleared) };
  }

  try {
    // raceA：start 后未 listening 就关可发现 restartFed，旧 sock0 迟到 listening 不得造定时器
    {
      const e = mkSockEnv();
      e.svc.startFed();
      e.db.settings.federation.discoverable = false;
      e.svc.restartFed();
      assert.equal(e.liveTimers().length, 0);
      assert.equal(e.svc.getFedSock(), null);
      e.socks[0].handlers.listening();   // 迟到事件
      assert.equal(e.liveTimers().length, 0, 'raceA：已关闭旧 socket 的迟到 listening 不得创建任何 announce 定时器');
      assert.equal(e.socks[0].sends, 0, 'raceA：迟到 listening 不得向已关闭 socket 发包');
    }
    // raceB + raceA2：sock0 pending → restartFed 建 sock1 且 sock1 listening → sock0 迟到 listening
    {
      const e = mkSockEnv();
      e.svc.startFed();      // socks[0] pending
      e.svc.restartFed();    // stop socks[0]，建 socks[1] pending
      e.socks[1].handlers.listening();
      assert.equal(e.liveTimers().length, 1);
      const sock1Sends = e.socks[1].sends;
      e.socks[0].handlers.listening();   // 已关闭的旧 sock0 迟到 listening
      assert.equal(e.liveTimers().length, 1, 'raceB：旧 socket 迟到 listening 不得把活定时器变成 2 个');
      assert.equal(e.socks[1].sends, sock1Sends, 'raceA2：旧回调不得借用当前新 socket 多发一次广播');
      const live = e.liveTimers();
      e.svc.stopFed();
      assert.equal(live.filter(t => !t.cleared).length, 0, 'stopFed 后所有 10s announce 定时器全部清零');
    }
  } finally {
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
  }
});
