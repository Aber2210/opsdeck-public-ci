/** [N210-A] 126 IPC 统一返回信封契约：纯函数映射、main.js 单点收口真实代码、UI/Tauri 桥消费行为、registerIpc 组合 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('path');
const vm = require('node:vm');
const { parsePreload } = require('../../scripts/gen-api-doc.js');

const ROOT = path.join(__dirname, '..', '..');
const readRel = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const dataUrl = code => 'data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64');

let contractLib = null;
try { contractLib = require('../../scripts/ipc-contract-lib.js'); } catch { contractLib = null; }

const EXPECTED_25 = {
  'agent:proposals': 'list', 'alerts:history': 'list', 'audit:get': 'list', 'service:getLogs': 'list',
  'sync:queueStatus': 'list', 'fed:peers': 'list', 'history:get': 'list', 'logs:history': 'list',
  'slo:get': 'object', 'cal:month': 'object', 'i18n:get': 'object', 'data:get': 'object',
  'system:selfcheck': 'object', 'terminals:scan': 'object', 'plugins:install': 'object',
  'update:centerGet': 'object', 'update:centerCheck': 'object',
  'metrics:history': 'map',
  'data:export': 'path', 'logs:saveFile': 'path', 'system:saveFile': 'path',
  'system:pickIcon': 'path', 'system:pickExecutable': 'path', 'system:selectDirectory': 'path',
  'data:import': 'import',
};

function extractBlock(src, startNeedle) {
  const start = src.indexOf(startNeedle);
  assert.ok(start >= 0, `未找到代码块 ${startNeedle}`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`代码块未闭合 ${startNeedle}`);
}

function hasExport(code, name) {
  // 对显式提供的桩代码，只要以词边界出现该标识符即视为已定义，避免重复 export 同名声明导致 SyntaxError
  return new RegExp('\\b' + name + '\\b').test(code);
}

async function loadEsmWithStubs(relPath, stubsBySpec) {
  const src = readRel(relPath);
  const specNames = new Map();
  for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*'([^']+)'/g)) {
    const spec = m[2];
    if (!specNames.has(spec)) specNames.set(spec, new Set());
    for (const part of m[1].split(',').map(s => s.trim()).filter(Boolean)) {
      const nm = part.includes(' as ') ? part.split(' as ')[0].trim() : part;
      specNames.get(spec).add(nm);
    }
  }
  let out = src;
  for (const [spec, names] of specNames) {
    let code = stubsBySpec[spec] || '';
    for (const n of names) {
      if (!hasExport(code, n)) code += `\nexport const ${n} = (..._a) => undefined;\n`;
    }
    const url = dataUrl(code);
    out = out.split(`from '${spec}'`).join(`from '${url}'`);
  }
  return import(dataUrl(out));
}

test('N210-A01 ipc-contract-lib 纯函数库导出齐全且覆盖全部 126 个 preload invoke 通道', () => {
  assert.ok(contractLib, 'scripts/ipc-contract-lib.js 模块应存在并可 require');
  assert.equal(typeof contractLib.normalizeIpcEnvelope, 'function');
  assert.ok(contractLib.CHANNEL_RESULT_KIND && typeof contractLib.CHANNEL_RESULT_KIND === 'object');
  assert.deepEqual(contractLib.CHANNEL_RESULT_KIND, EXPECTED_25);

  const pre = parsePreload(readRel('preload.js'));
  assert.equal(pre.rows.length, 126, 'preload invoke 数恒为 126');
  const samples = [null, undefined, ['x'], 'bare-string', 42, true, {}, { ok: 'yes' }, { ok: 'no' }, { error: 'denied' }, { state: 'idle' }, { dict: {}, lang: 'zh' }];
  for (const row of pre.rows) {
    for (const s of samples) {
      const out = contractLib.normalizeIpcEnvelope(row.ch, s);
      assert.ok(out && typeof out === 'object' && !Array.isArray(out), `${row.ch} 对 ${JSON.stringify(s)} 必须返回非数组对象`);
      assert.equal(typeof out.ok, 'boolean', `${row.ch} 对 ${JSON.stringify(s)} 必须含布尔 ok`);
    }
  }
});

test('N210-A02 五种特殊信封归一语义精确且不篡改底层原对象/原 map', () => {
  assert.ok(contractLib && contractLib.normalizeIpcEnvelope, '依赖 ipc-contract-lib');
  const n = (ch, v) => contractLib.normalizeIpcEnvelope(ch, v);

  // list
  const arr = [{ id: 'p1' }];
  const lOut = n('history:get', arr);
  assert.deepEqual(lOut, { ok: true, items: [{ id: 'p1' }] });
  assert.equal(lOut.items, arr, 'items 引用底层返回数组不重拷贝');
  assert.deepEqual(n('history:get', null), { ok: true, items: [] });

  // object（快照/普通对象平铺补 ok，不污染原对象）
  const snap = { state: 'available', version: '0.1.1' };
  const sOut = n('update:centerGet', snap);
  assert.deepEqual(sOut, { state: 'available', version: '0.1.1', ok: true });
  assert.equal('ok' in snap, false, '不得把 ok 写入原 snapshot 对象');
  const okFail = { ok: false, error: 'e1' };
  assert.strictEqual(n('update:centerGet', okFail), okFail, '已有布尔 ok 对象原样引用返回');

  // map（不污染 map 顶层 key）
  const mapObj = { svcA: [{ cpu: 1 }] };
  const mOut = n('metrics:history', mapObj);
  assert.deepEqual(mOut, { ok: true, items: { svcA: [{ cpu: 1 }] } });
  assert.equal('ok' in mapObj, false, 'map 顶层不得被塞入 ok 键');

  // path
  assert.deepEqual(n('system:selectDirectory', 'D:/chosen'), { ok: true, path: 'D:/chosen' });
  assert.deepEqual(n('system:selectDirectory', null), { ok: false, canceled: true });
  assert.deepEqual(n('data:export', ''), { ok: false, canceled: true });

  // import
  assert.deepEqual(n('data:import', null), { ok: false, canceled: true });
  assert.deepEqual(n('data:import', { ok: true, added: 2 }), { ok: true, added: 2 });
  assert.deepEqual(n('data:import', { ok: false, error: 'parse fail' }), { ok: false, error: 'parse fail' });
});

test('N210-A03 默认兜底信封兼容外部 JSON 直通（ownersSave/cfgsvc 评论等 r.json() 上游无 ok 字段）', () => {
  assert.ok(contractLib && contractLib.normalizeIpcEnvelope, '依赖 ipc-contract-lib');
  const n = (ch, v) => contractLib.normalizeIpcEnvelope(ch, v);
  assert.deepEqual(n('market:ownersSave', { error: 'denied by upstream' }), { error: 'denied by upstream', ok: false });
  assert.deepEqual(n('cfgsvc:comment', { id: 'c1', text: 'hi' }), { id: 'c1', text: 'hi', ok: true });
  const okObj = { ok: true, saved: true };
  assert.strictEqual(n('market:ownersSave', okObj), okObj, '已是布尔 ok 对象直接引用透传');
});

test('N210-A04 main.js 真实 ipcHandle 包装器：单点归一 resolve 且不吞 reject、不可信 sender 仍拒绝', async () => {
  assert.ok(contractLib && contractLib.normalizeIpcEnvelope, '依赖 ipc-contract-lib');
  const mainSrc = readRel('main.js');
  assert.ok(mainSrc.includes('normalizeIpcEnvelope'), 'main.js 须引入 normalizeIpcEnvelope 单点收口');
  const fnSrc = extractBlock(mainSrc, 'function ipcHandle(ch, fn)');
  const registered = new Map();
  const HANDLERS = new Map();
  const fakeIpcMain = { handle: (ch, fn) => registered.set(ch, fn) };
  const factory = new Function(
    'ipcMain', 'deprecChannels', 'wrapDeprecated', 'isTrustedSender', 'APP_PAGE_URL', 'otelTraceSpan', 'normalizeIpcEnvelope', 'HANDLERS',
    fnSrc + '\nreturn ipcHandle;'
  );
  const ipcHandle = factory(
    fakeIpcMain, {}, null,
    (ev) => ev && ev.__trusted === true, 'file://trusted',
    (_name, fn) => fn(), contractLib.normalizeIpcEnvelope, HANDLERS
  );
  const trusted = { __trusted: true };

  ipcHandle('audit:get', () => [{ action: 'x', detail: 'y' }]);
  const listRes = await registered.get('audit:get')(trusted);
  assert.deepEqual(listRes, { ok: true, items: [{ action: 'x', detail: 'y' }] }, 'main.js ipcHandle 必须把 audit:get 裸数组归一为 {ok:true, items}');

  ipcHandle('data:get', () => ({ services: [1], settings: {} }));
  const objRes = await registered.get('data:get')(trusted);
  assert.equal(objRes.ok, true);
  assert.deepEqual(objRes.services, [1]);

  ipcHandle('test:reject', async () => { throw new Error('unexpected-io-boom'); });
  await assert.rejects(registered.get('test:reject')(trusted), /unexpected-io-boom/, '未预期 reject 必须原样透传不被吞成 ok:false');

  ipcHandle('test:syncThrow', () => { throw new Error('sync-boom'); });
  await assert.rejects(async () => registered.get('test:syncThrow')(trusted), /sync-boom/, '同步 throw 经 Promise 包装后也以 reject 暴露');

  assert.throws(() => registered.get('audit:get')({ __trusted: false }), /ipc: untrusted sender/, '不可信 sender 保持同步抛错拦截');
  assert.equal(HANDLERS.size, registered.size, 'HANDLERS 与 ipcMain 注册集合保持一致');
});

test('N210-A05 UI 行为 history-modal：historyGet 返回 {ok:true,items} 时正确渲染条目行', async () => {
  const layer = { innerHTML: '', style: {}, classList: { add() {}, remove() {} }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} };
  const prevDoc = globalThis.document;
  globalThis.document = { getElementById: id => (id === 'modalLayer' ? layer : null) };
  try {
    const mod = await loadEsmWithStubs('src/js/modals/history-modal.js', {
      '../ui.js': `export const api = { historyGet: async () => ({ ok: true, items: [{ ts: 1, mode: 'embedded', exit: 0, duration: 12, script: 'N210_HISTORY_MARKER_88' }] }) };\nexport const esc = s => String(s ?? ''); export const fmtTime = x => 'T' + x;`,
      '../i18n.js': `export const t = k => k;`,
      '../store.js': `export const state = { services: [{ id: 's1', name: 'Svc1' }] };`,
    });
    await mod.showHistory('s1');
    assert.ok(layer.innerHTML.includes('N210_HISTORY_MARKER_88'), '应渲染 items 内的历史条目 script 文本，实际 HTML：' + layer.innerHTML.slice(0, 300));
  } finally { globalThis.document = prevDoc; }
});

test('N210-A06 UI 行为 export-data / import-data：path 信封提示真实路径、取消不弹错误 toast', async () => {
  const toasts = [];
  const apiMock = {
    exportData: async () => ({ ok: true, path: 'D:/backup/n210-path-exact.json' }),
    importData: async () => ({ ok: false, canceled: true }),
  };
  globalThis.__n210CoreApi = apiMock;
  globalThis.__n210CoreToasts = toasts;
  globalThis.__n210CoreReloads = { n: 0 };
  const mod = await loadEsmWithStubs('src/js/app-actions-core.js', {
    './ui.js': `export const api = globalThis.__n210CoreApi; export const toast = (m, type) => globalThis.__n210CoreToasts.push({ m: String(m), type }); export const confirmDialog = async () => true; export const promptDialog = async () => null; export const contextMenu = () => {}; export const esc = s => String(s ?? '');`,
    './i18n.js': `export const t = (k, p) => k + (p && p.p ? (' P=' + String(p.p)) : '');`,
    './store.js': `export const state = { settings: {}, services: [] }; export const reload = async () => { globalThis.__n210CoreReloads.n++; }; export const svcUrls = () => [];`,
  });
  try {
    const handlers = mod.createCoreActions({ modals: {} });
    await handlers['export-data']({});
    assert.ok(toasts.some(x => x.m.includes('D:/backup/n210-path-exact.json')), '导出成功 toast 必须包含真实路径字符串，实际 toasts=' + JSON.stringify(toasts));

    toasts.length = 0;
    await handlers['import-data']({});
    assert.equal(toasts.filter(x => x.type === 'err').length, 0, '用户取消导入（canceled:true）不得弹错误 toast，实际 toasts=' + JSON.stringify(toasts));

    apiMock.importData = async () => ({ ok: true, added: 2, updated: 1, terminals: 0 });
    await handlers['import-data']({});
    assert.equal(globalThis.__n210CoreReloads.n, 1, '导入成功仍执行一次 reload');
    assert.ok(toasts.some(x => x.type === 'ok'), '导入成功提示 ok toast');
  } finally {
    delete globalThis.__n210CoreApi;
    delete globalThis.__n210CoreToasts;
    delete globalThis.__n210CoreReloads;
  }
});

test('N210-A07 UI 行为 app-subscriptions：syncQueueStatus 返回 {ok:true,items} 时填充 state.syncQueue', async () => {
  const apiStub = new Proxy({
    syncQueueStatus: async () => ({ ok: true, items: [{ target: 'webdav', error: 'Q_ITEM_OK_1' }] }),
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  globalThis.__n210SubApi = apiStub;
  const stateObj = { view: 'settings', metrics: {}, health: {}, urls: {}, syncQueue: [], settings: {} };
  globalThis.__n210SubState = stateObj;
  const prevMm = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ addEventListener: () => {} });
  try {
    const mod = await loadEsmWithStubs('src/js/app-subscriptions.js', {
      './ui.js': `export const api = globalThis.__n210SubApi; export const toast = () => {}; export const esc = s => String(s ?? '');`,
      './i18n.js': `export const t = k => k;`,
      './store.js': `export const state = globalThis.__n210SubState;`,
      './components/logPanel.js': `export const refreshLogTabs=()=>{}, appendLogEntry=()=>{}, appendLogEntries=()=>{}, appendPtyData=()=>{}, invalidateLocalLogs=()=>{};`,
      './views/fed.js': `export const setFedResults=()=>{};`,
      './views/services.js': `export const runInfoHtml=()=>"";`,
    });
    mod.subscribeEvents({ doRender: () => {}, renderContent: () => {}, applyTheme: () => {} });
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(stateObj.syncQueue.map(x => x.error), ['Q_ITEM_OK_1'], '应从 {ok:true,items} 解包出同步队列数组');
  } finally {
    globalThis.matchMedia = prevMm;
    delete globalThis.__n210SubApi;
    delete globalThis.__n210SubState;
  }
});

test('N210-A08 registerIpc 原始回调 + normalizeIpcEnvelope 组合在真实服务实例上产出契约形状（原始服务方法不变）', async () => {
  assert.ok(contractLib && contractLib.normalizeIpcEnvelope, '依赖 ipc-contract-lib');
  const { createMetricsService } = require('../../scripts/metrics-service.js');
  const { createHistoryService } = require('../../scripts/history-service.js');
  const { createSettingsService } = require('../../scripts/settings-service.js');

  const collect = svc => { const m = new Map(); svc.registerIpc((ch, fn) => m.set(ch, fn)); return m; };

  const mMap = collect(createMetricsService({}));
  const rawMap = mMap.get('metrics:history')(null);
  assert.equal(typeof rawMap.ok, 'undefined', '原始 metrics:history registerIpc 回调保持不变（非 main.js 调用仍返回原 map）');
  const envMap = contractLib.normalizeIpcEnvelope('metrics:history', await rawMap);
  assert.equal(envMap.ok, true);
  assert.ok(envMap.items && typeof envMap.items === 'object');

  const db = { history: [{ serviceId: 's1', ts: 1, script: 'a' }, { serviceId: 's2', ts: 2, script: 'b' }] };
  const hMap = collect(createHistoryService({ getDb: () => db }));
  const rawH = await hMap.get('history:get')(null, 's1');
  assert.ok(Array.isArray(rawH), '原始 history:get 回调仍返回数组');
  const envH = contractLib.normalizeIpcEnvelope('history:get', rawH);
  assert.deepEqual(envH, { ok: true, items: rawH });

  // settings selectDirectory / pickExecutable / pickIcon 经对话框取消与选中真实复制路径
  const tmpIcons = fs.mkdtempSync(path.join(require('os').tmpdir(), 'lsm-n210-icons-'));
  try {
    const srcImg = path.join(tmpIcons, 'src.png');
    fs.writeFileSync(srcImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    let openResult = { canceled: false, filePaths: [tmpIcons] };
    const sDeps = {
      getDb: () => ({ settings: {} }), saveDb: () => {}, t: k => k,
      dialog: { showOpenDialog: async () => openResult, showSaveDialog: async () => ({ canceled: false, filePath: path.join(tmpIcons, 'saved.txt') }) },
      getAnyWin: () => ({}), app: { getPath: () => tmpIcons }, shell: { openPath: async () => '' }, auditLog: () => {},
      iconsDir: () => tmpIcons, crashDir: () => tmpIcons, uuid: () => 'n210iconuuid',
    };
    const sMap = collect(createSettingsService(sDeps));

    const envSel = contractLib.normalizeIpcEnvelope('system:selectDirectory', await sMap.get('system:selectDirectory')(null));
    assert.deepEqual(envSel, { ok: true, path: tmpIcons });

    openResult = { canceled: false, filePaths: ['D:/n210-exe/node.exe'] };
    assert.deepEqual(contractLib.normalizeIpcEnvelope('system:pickExecutable', await sMap.get('system:pickExecutable')(null)), { ok: true, path: 'D:/n210-exe/node.exe' });

    openResult = { canceled: false, filePaths: [srcImg] };
    const envIcon = contractLib.normalizeIpcEnvelope('system:pickIcon', await sMap.get('system:pickIcon')(null));
    assert.equal(envIcon.ok, true);
    assert.ok(typeof envIcon.path === 'string' && fs.existsSync(envIcon.path), 'pickIcon 复制后真实文件存在且 path 指向它');

    openResult = { canceled: true, filePaths: [] };
    for (const ch of ['system:selectDirectory', 'system:pickExecutable', 'system:pickIcon']) {
      const envCancel = contractLib.normalizeIpcEnvelope(ch, await sMap.get(ch)(null));
      assert.deepEqual(envCancel, { ok: false, canceled: true }, `${ch} 取消须为 canceled:true 信封`);
    }
  } finally {
    try { fs.rmSync(tmpIcons, { recursive: true, force: true }); } catch {}
  }
});

test('N210-A09 Tauri 桥 VM 实跑：window.__TAURI__ 环境下 25 个特殊通道方法同步返回统一信封', async () => {
  const src = readRel('src/js/tauri-bridge.js');
  const fakeInvokeResults = {
    agent_proposals: [{ id: 'p1' }],
    alerts_history: [{ ts: 1 }],
    audit_get: [{ id: 1 }],
    service_get_logs: [{ text: 'hi' }],
    sync_queue_status: [{ target: 'webdav' }],
    fed_peers: [{ id: 'n1' }],
    history_get: [{ ts: 9 }],
    logs_history: [{ text: 'log' }],
    slo_get: { score: 99 },
    cal_month: { month: '2027-01', days: [] },
    i18n_get: { dict: {}, lang: 'zh-CN' },
    data_get: { services: [], settings: {} },
    selfcheck: { ok: true, node: 'v24' },
    terminals_scan: { added: 1, total: 5 },
    plugins_install: { needsConsent: true, permissions: [] },
    update_center_get: { state: 'idle', currentVersion: '0.1.0' },
    update_center_check: { state: 'available', version: '0.1.1' },
    metrics_history: { svc1: [{ cpu: 3 }] },
    export_data: 'D:/out/backup.json',
    logs_save_file: null,
    system_save_file: 'D:/out/a.csv',
    pick_icon: 'D:/icons/a.png',
    pick_executable: null,
    select_directory: 'D:/dir',
    import_data: null,
  };
  const win = {
    __TAURI__: {
      core: { invoke: async (cmd) => (cmd in fakeInvokeResults ? fakeInvokeResults[cmd] : { ok: true }), convertFileSrc: p => p },
      event: { listen: async () => () => {} },
    },
    document: { addEventListener() {}, removeEventListener() {} },
  };
  const sandbox = { window: win, WeakMap, File: function File() {}, DataTransfer: function DataTransfer() {}, console, setTimeout, clearTimeout, Promise };
  vm.runInNewContext(src, sandbox, { filename: 'tauri-bridge.js' });
  assert.ok(win.api, 'Tauri 桥须设置 window.api');

  const pre = parsePreload(readRel('preload.js'));
  for (const row of pre.rows) {
    assert.equal(typeof win.api[row.fn], 'function', `Tauri 桥缺少方法 ${row.fn}`);
  }
  for (const [ch, kind] of Object.entries(EXPECTED_25)) {
    const fn = pre.rows.find(r => r.ch === ch).fn;
    const out = await win.api[fn](kind === 'path' || kind === 'import' || kind === 'list' || kind === 'object' || kind === 'map' ? undefined : undefined);
    assert.ok(out && typeof out === 'object' && !Array.isArray(out), `Tauri 桥 ${fn}(${ch}) 必须 resolve 非数组对象，实际 ${JSON.stringify(out)}`);
    assert.equal(typeof out.ok, 'boolean', `Tauri 桥 ${fn}(${ch}) 必须含布尔 ok`);
    if (kind === 'list') assert.ok(Array.isArray(out.items), `Tauri 桥 ${fn} 数组负载须在 items`);
    if (kind === 'map') assert.ok(out.items && typeof out.items === 'object' && !('svc1' in out && !out.items), `Tauri 桥 ${fn} map 负载须在 items`);
    const pathCmdMap = { 'data:export': 'export_data', 'logs:saveFile': 'logs_save_file', 'system:saveFile': 'system_save_file', 'system:pickIcon': 'pick_icon', 'system:pickExecutable': 'pick_executable', 'system:selectDirectory': 'select_directory' };
    if (kind === 'path' && pathCmdMap[ch] && fakeInvokeResults[pathCmdMap[ch]] !== null) {
      assert.equal(typeof out.path, 'string', `Tauri 桥 ${fn} 路径须在 path`);
    }
    if (ch === 'data:import') assert.equal(out.canceled, true, 'Tauri 桥 import_data 取消须标 canceled:true');
  }
});
