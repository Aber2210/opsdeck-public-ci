/** N205-B 设置页自定义数据位置 UI、settings:save 数据目录分支、dataDirInfo、动作标签与文档/i18n 契约测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { createSettingsService } = require('../../scripts/settings-service.js');
const { createDataService } = require('../../scripts/data-service.js');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const mkTmp = (p = 'n205-ui-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rmTmp = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };

async function importWithStubs(rel, stubs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n205-esm-'));
  let src = read(rel);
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
    return { mod, cleanup: () => { rmTmp(tmp); } };
  } catch (e) { rmTmp(tmp); throw e; }
}

function mkSettingsHarness(dataDirDeps) {
  const tmp = mkTmp('n205-svc-');
  const userData = path.join(tmp, 'ud');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'data.json'), '{"version":9,"services":[]}');
  const db = { services: [], settings: { language: 'zh-CN', theme: 'dark' } };
  const audits = [];
  let saves = 0, relaunches = 0;
  const ptrFile = path.join(tmp, 'default-sys-ud', 'data-location.json');
  const resetDefault = path.join(tmp, 'reset-default');
  const deps = {
    getDb: () => db, saveDb: _imm => { saves++; return Promise.resolve(); }, t: k => k, auditLog: (...a) => audits.push(a),
    app: { getPath: p => (p === 'userData' ? userData : tmp) },
    dialog: {}, shell: { openPath() {}, openExternal() {} }, getAnyWin: () => null,
    iconsDir: () => path.join(userData, 'icons'), crashDir: () => path.join(userData, 'crash'),
    rebuildShortcuts: () => [], rebuildTray: () => {}, startMetricsServer: () => {}, startLanServer: () => {}, startApiServer: () => {},
  };
  if (dataDirDeps !== false) {
    deps.dataDir = Object.assign({
      pointerFile: ptrFile, resetDefaultDir: resetDefault,
      scheduleRelaunch: () => { relaunches++; },
    }, dataDirDeps || {});
  }
  const svc = createSettingsService(deps);
  return { svc, db, tmp, userData, ptrFile, resetDefault, audits, relaunchCount: () => relaunches, saveCount: () => saves, cleanup: () => rmTmp(tmp) };
}

test('N205-UI-1 settings-service dataDir 分支写指针/复制数据且不污染 db.settings；普通 saveSettings 保持同步；IPC 通道名集合零新增', async () => {
  const h = mkSettingsHarness();
  try {
    const dst = path.join(h.tmp, 'custom-target');
    const r = await h.svc.saveSettings({ dataDir: { action: 'set', path: dst, copyData: true, restart: true } });
    assert.equal(r && r.ok, true, JSON.stringify(r));
    assert.ok(r.dataDirChange && r.dataDirChange.ok === true, '响应须携带结构化 dataDirChange');
    assert.equal(r.dataDirChange.needRestart, true);
    assert.equal(r.dataDirChange.restarting, true);
    assert.equal('dataDir' in h.db.settings, false, 'dataDir 指令字段不得合并进 db.settings 持久化库');
    assert.equal(JSON.parse(fs.readFileSync(h.ptrFile, 'utf8')).dataDir, path.resolve(dst));
    assert.ok(fs.existsSync(path.join(dst, 'data.json')), '复制模式下 data.json 已复制到新目录');
    assert.equal(h.relaunchCount(), 1, 'restart:true 时调用一次注入的 scheduleRelaunch');
    assert.ok(h.saveCount() >= 1, '复制数据前触发过 saveDb 立即落盘');

    // restart:false 只写指针不调度重启
    const dst2 = path.join(h.tmp, 'custom-target-2');
    const r2 = await h.svc.saveSettings({ dataDir: { action: 'set', path: dst2, copyData: false, restart: false } });
    assert.equal(r2.dataDirChange.ok, true);
    assert.equal(r2.dataDirChange.needRestart, true);
    assert.equal(r2.dataDirChange.restarting, false);
    assert.equal(h.relaunchCount(), 1, 'restart:false 不再调度重启');

    // 非法目标 fail-closed
    const rBad = await h.svc.saveSettings({ dataDir: { action: 'set', path: 'relative-bad', copyData: true, restart: true } });
    assert.equal(rBad.ok, false);
    assert.ok(rBad.error);
    assert.equal(h.relaunchCount(), 1);

    // 普通设置保存仍是同步返回（非 Promise）
    const syncR = h.svc.saveSettings({ theme: 'light' });
    assert.equal(typeof syncR.then, 'undefined', '普通 saveSettings 返回值契约仍为同步对象');
    assert.equal(syncR.ok, true);
    assert.equal(h.db.settings.theme, 'light');

    // registerIpc 注册的通道名集合保持原 9 个不变（不新增 IPC 通道）
    const names = [];
    h.svc.registerIpc((ch, _fn) => { names.push(ch); });
    assert.deepEqual(names.slice().sort(), [
      'settings:save', 'system:openCrashes', 'system:openPath', 'system:openUrl',
      'system:openUserData', 'system:pickExecutable', 'system:pickIcon', 'system:saveFile', 'system:selectDirectory',
    ].sort(), 'settings-service IPC 通道集合应与原 9 个完全一致，不新增通道');
  } finally { h.cleanup(); }

  // 未注入 dataDir 环境时优雅拒绝、不碰文件系统
  const hNo = mkSettingsHarness(false);
  try {
    const rNo = await hNo.svc.saveSettings({ dataDir: { action: 'set', path: path.join(hNo.tmp, 'x'), restart: true } });
    assert.equal(rNo.ok, false);
    assert.equal(hNo.relaunchCount(), 0);
  } finally { hNo.cleanup(); }
});

test('N205-UI-2 getDataPayload 透传 dataDirInfo 注入信息，缺省给安全默认对象', () => {
  const mapKeys = ['running', 'logBuf', 'logWriteQ', 'logWriteDepth', 'errClusters', 'clusterDirty', 'llmSessions', 'healthState', 'healthTimers', 'healthTimeouts', 'healthGen', 'healthHistory', 'alertState', 'urlState', 'urlTail', 'lastMetrics', 'metricsHistory', 'exiting'];
  const mkD = extra => {
    const maps = {};
    for (const k of mapKeys) maps[k] = new Map();
    return createDataService(Object.assign({
      getDb: () => ({ services: [], settings: {}, terminals: [], profiles: [], workspaces: [] }),
      app: { getPath: () => os.tmpdir(), getVersion: () => '15.0.2' },
      getPlugins: () => [], BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '',
      fts: { ready: true, fatal: false }, vault: { blob: null, key: null, data: { secrets: {} } }, ptyMod: null,
    }, maps, extra || {}));
  };
  const info = { dir: path.join(os.tmpdir(), 'pd'), currentDir: path.join(os.tmpdir(), 'pd'), mode: 'portable-default', resetDefaultDir: path.join(os.tmpdir(), 'pd'), warning: '' };
  const p1 = mkD({ getDataDirInfo: () => info }).getDataPayload();
  assert.deepEqual(p1.dataDirInfo, info);
  assert.ok('userDataPath' in p1);
  const p2 = mkD().getDataPayload();
  assert.ok(p2.dataDirInfo && typeof p2.dataDirInfo.mode === 'string', '未注入时 dataDirInfo 仍为对象');
});

test('N205-UI-3 data-dir-modal 确认弹窗（ui.js showDataDirChoice）：显示目标路径与复制勾选，确定返回勾选值、取消返回 null', async () => {
  const layer = {
    innerHTML: '', classes: new Set(),
    classList: { add(c) { layer.classes.add(c); }, remove(c) { layer.classes.delete(c); } },
    onclick: null, querySelector: null,
  };
  const checkEl = { checked: true, addEventListener() {} };
  layer.querySelector = sel => (sel === '#ddCopyCheck' ? checkEl : null);
  const prevDoc = globalThis.document, prevWin = globalThis.window;
  globalThis.window = { api: {} };
  globalThis.document = { getElementById: id => (id === 'modalLayer' ? layer : null) };
  let imp = null;
  try {
    imp = await importWithStubs('src/js/ui.js', { './i18n.js': 'export const t = k => k;', './ansi-lib.js': 'export const stripAnsi = s => String(s); export const ansiToHtml = s => String(s); export const BASIC_FG = {}; export const BASIC_BG = {}; export const c256 = () => String(s);' });
    const { mod } = imp;
    assert.equal(typeof mod.showDataDirChoice, 'function', 'ui.js 须导出 showDataDirChoice');
    const targetDir = path.join(os.tmpdir(), 'modal-target-dir');
    const p1 = mod.showDataDirChoice({ title: 'TitleX', targetDir, message: 'MsgX', copyText: 'CopyOptX', okText: 'OKX', cancelText: 'CancelX', copyDefault: true });
    assert.ok(layer.innerHTML.includes(targetDir), '弹窗须显示目标目录');
    assert.ok(layer.innerHTML.includes('CopyOptX'));
    assert.ok(layer.innerHTML.includes('ddCopyCheck'));
    checkEl.checked = false;
    layer.onclick({ target: { closest: s => (s === '[data-act]' ? { dataset: { act: 'ok' } } : null) } });
    assert.deepEqual(await p1, { copyData: false });
    assert.equal(layer.innerHTML, '', '弹窗关闭后清空 modalLayer');
    assert.equal(layer.classes.has('open'), false);

    const p2 = mod.showDataDirChoice({ title: 'T2', targetDir: 'X' });
    layer.onclick({ target: { closest: s => (s === '[data-act]' ? { dataset: { act: 'cancel' } } : null) } });
    assert.equal(await p2, null, '取消返回 null');
  } finally {
    if (imp) imp.cleanup();
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  }
});

test('N205-UI-4 前端动作与视图/状态接线：change-data-dir / reset-data-dir 行为正确（含取消、失败、非 Electron 兼容回退）', async () => {
  const cfgSrc = read('src/js/app-actions-config.js');
  assert.ok(cfgSrc.includes("handlers['change-data-dir']") && cfgSrc.includes("handlers['reset-data-dir']"), '两个新 handler 必须注册');
  assert.doesNotMatch(cfgSrc, /switch\s*\(/);
  const stSrc = read('src/js/store.js');
  assert.ok(stSrc.includes('state.dataDirInfo = '), 'store reload 须同步 state.dataDirInfo');
  const vSrc = read('src/js/views/settings.js');
  assert.ok(vSrc.includes('data-action="change-data-dir"') && vSrc.includes('data-action="reset-data-dir"'), '设置页须渲染更改与恢复默认按钮');
  assert.ok(vSrc.includes('data-action="open-userdata"'), '保留原打开目录按钮');

  // 同步 app-split 的 ORIGINAL_ACTION_LABELS 含新标签且总数 107
  const splitSrc = read('test/unit/app-split.test.js');
  const m = /const ORIGINAL_ACTION_LABELS = (\[[\s\S]*?\]);/.exec(splitSrc);
  assert.ok(m, '读取 app-split ORIGINAL_ACTION_LABELS 数组');
  const labels = Function('return ' + m[1])();
  assert.equal(labels.length, 107, '新增 2 个数据目录动作后 handlers 标签总数应为 107');
  assert.ok(labels.includes('change-data-dir') && labels.includes('reset-data-dir'));

  // 用完整桩导入真实 app-actions-config.js 测 handler 逻辑
  const targetDir = path.join(os.tmpdir(), 'ui-action-target');
  globalThis.__n205Ui = { dir: targetDir, calls: [], toasts: [], choice: { copyData: false }, nextR: null };
  globalThis.__n205Store = { state: { userDataPath: path.join(os.tmpdir(), 'cur-ud'), dataDirInfo: { resetDefaultDir: path.join(os.tmpdir(), 'reset-ud') } } };
  globalThis.__n205Choice = { fn: async () => globalThis.__n205Ui.choice };
  const stubs = {
    './ui.js': `export const api = {
      selectDirectory: async () => { const d = globalThis.__n205Ui.dir; return d ? { ok: true, path: d } : { ok: false, canceled: true }; },
      saveSettings: async (p) => { globalThis.__n205Ui.calls.push(p); return globalThis.__n205Ui.nextR; },
      openPath: () => {}, openPluginsDir: () => {}, notifyTest: async () => ({ ok: true }),
      apiRegen: async () => ({ ok: true }), lanRegen: async () => ({ ok: true }), syncRetryNow: async () => ({ results: [] }),
      lanSetPin: async () => ({ ok: true }), lanGenerateRecoveryCodes: async () => ({ ok: true, codes: [] }), selfcheck: async () => ({}),
      vaultMigrateCredentials: async () => ({ ok: true, moved: 0 }), vaultUnlock: async () => ({ ok: true }), vaultLock: async () => ({ ok: true }),
      vaultSetSecret: async () => ({ ok: true }), vaultDeleteSecret: async () => ({ ok: true }),
    };
    export const toast = (msg, type) => { globalThis.__n205Ui.toasts.push({ msg, type }); };
    export const confirmDialog = async () => true;
    export const promptDialog = async () => null;
    export const esc = s => String(s);
    export const showDataDirChoice = (...a) => globalThis.__n205Choice.fn(...a);`,
    './i18n.js': "export const t = (k) => k;",
    './store.js': 'export const state = globalThis.__n205Store.state; export const reload = async () => {};',
    './app-lib.js': 'export const renderPreview = () => {};',
    './app-tools.js': 'export const installPluginFlow = async () => {};',
    './components/lanSecurityPanel.js': [
      'export const runGenerateRecoveryCodes = async () => {};',
      'export const clearShownRecoveryCodes = () => {};',
      'export const copyShownRecoveryCodes = async () => {};',
      'export const runRenameBioCred = async () => {};',
      'export const runDeleteBioCred = async () => {};',
    ].join('\n'),
  };
  // 补齐 app-actions-config.js 其余命名导入以免 ESM 链接失败
  const allSrc = read('src/js/app-actions-config.js');
  // 自动补齐未显式提供的命名导出桩为通用空函数（ui.js 中 api 对象内成员由 handlers 动态调用 globalThis 或空函数）
  const namedByMod = {};
  for (const m2 of allSrc.matchAll(/import \{([^}]+)\} from '([^']+)'/g)) {
    namedByMod[m2[2]] = namedByMod[m2[2]] || new Set();
    for (const nm of m2[1].split(',').map(s => s.trim()).filter(Boolean)) namedByMod[m2[2]].add(nm);
  }
  for (const [modPath, set] of Object.entries(namedByMod)) {
    if (!stubs[modPath]) stubs[modPath] = [...set].map(n => `export const ${n} = () => {};`).join('\n');
  }
  // 为 ui.js 中非特殊声明的命名导入补通用桩（保留 api/toast/confirmDialog/promptDialog/esc）
  const specialUi = new Set(['api', 'toast', 'confirmDialog', 'promptDialog', 'esc']);
  for (const n of (namedByMod['./ui.js'] || [])) {
    if (!specialUi.has(n) && !stubs['./ui.js'].includes('export const ' + n + ' ')) stubs['./ui.js'] += `\nexport const ${n} = () => {};`;
  }

  let imp = null;
  try {
    imp = await importWithStubs('src/js/app-actions-config.js', stubs);
    const handlers = imp.mod.createConfigActions({ doRender() {}, renderContent() {}, modals: {} });

    globalThis.__n205Ui.nextR = { ok: true, dataDirChange: { ok: true, needRestart: true, restarting: true, dir: targetDir, skipped: [] } };
    await handlers['change-data-dir']({});
    assert.equal(globalThis.__n205Ui.calls.length, 1, '确认后调用一次 saveSettings');
    assert.deepEqual(globalThis.__n205Ui.calls[0], { dataDir: { action: 'set', path: targetDir, copyData: false, restart: true } }, 'copyData:false 透传给 saveSettings.dataDir');
    assert.ok(globalThis.__n205Ui.toasts.some(t => t.type === 'ok'), 'restarting 时提示正在重启');

    // 取消弹窗不调用 saveSettings
    globalThis.__n205Ui.choice = null;
    await handlers['change-data-dir']({});
    assert.equal(globalThis.__n205Ui.calls.length, 1, '弹窗取消时不保存');
    globalThis.__n205Ui.choice = { copyData: true };

    // 服务端失败提示 err
    globalThis.__n205Ui.nextR = { ok: false, error: 'disk-not-writable', dataDirChange: { ok: false, error: 'disk-not-writable' } };
    await handlers['change-data-dir']({});
    assert.ok(globalThis.__n205Ui.toasts.some(t => t.type === 'err'));

    // 非 Electron（无 dataDirChange）返回时给出明确 warn 提示而不抛异常
    globalThis.__n205Ui.nextR = { ok: true, settings: {} };
    await handlers['change-data-dir']({});
    assert.ok(globalThis.__n205Ui.toasts.some(t => t.type === 'warn'), '无 dataDirChange 兼容响应须提示不支持');

    // reset-data-dir 透传 action: reset 与 resetDefaultDir
    globalThis.__n205Ui.nextR = { ok: true, dataDirChange: { ok: true, needRestart: false, restarting: false, unchanged: true, dir: targetDir } };
    await handlers['reset-data-dir']({});
    const lastCall = globalThis.__n205Ui.calls[globalThis.__n205Ui.calls.length - 1];
    assert.equal(lastCall.dataDir.action, 'reset');
    assert.equal(lastCall.dataDir.copyData, true);
  } finally {
    if (imp) imp.cleanup();
    delete globalThis.__n205Ui; delete globalThis.__n205Store; delete globalThis.__n205Choice;
  }
});

test('N205-UI-5 i18n zh-CN/en 成对完整与 README/docs/05/docs/39 口径同步', () => {
  const i = JSON.parse(read('src/js/i18n-strings.json'));
  assert.equal(Object.keys(i['zh-CN']).length, Object.keys(i.en).length, 'i18n 键数 zh-CN 与 en 必须相等');
  assert.deepEqual(Object.keys(i['zh-CN']).sort(), Object.keys(i.en).sort(), 'zh-CN 与 en 键集合完全一致');
  for (const k of ['st.ddChange', 'st.ddReset', 'st.ddCopyOpt', 'st.ddApplyRestart', 'st.ddModePortable', 'st.ddModeCustom', 'st.ddUnsupported', 'st.ddRestarting', 'st.ddSavedRestartLater', 'st.ddTarget']) {
    assert.ok(i['zh-CN'][k] && i.en[k], `缺少新 i18n 键 ${k}`);
  }

  const docs05 = read('docs/05-使用指南.md');
  assert.ok(docs05.includes('data-location.json'), 'docs/05 说明持久化指针文件');
  assert.ok(docs05.includes('<程序所在文件夹>/data'), 'docs/05 写明便携默认 <程序所在文件夹>/data');
  const rm = read('README.md');
  assert.ok(rm.includes('<程序所在文件夹>/data'), 'README 写明便携默认 <程序所在文件夹>/data');
  const d39 = read('docs/39-update-service-standard-contract.md');
  assert.ok(!d39.includes('本应用默认用户数据在系统 `userData` 目录，不在程序目录内'), 'docs/39 不再保留「默认不在程序目录内」旧绝对表述');
  assert.ok(!d39.includes('本应用用户数据默认在系统 `userData` 目录（不在便携程序目录内）'), 'docs/39 12.1 节旧默认表述同步更正');
  assert.ok(d39.includes('computePortableProtection') || d39.includes('系统临时目录'), 'docs/39 记录 staging/backup 位于系统临时目录及自动保护机制');
});

function buildFixStubs(saveImpl, uiState) {
  globalThis.__n205FixBox = { calls: [], selectCalls: 0, toasts: [], choice: { copyData: true } };
  const saveBody = saveImpl || '(async () => ({ ok: true, dataDirChange: { ok: true, needRestart: true, restarting: false, dir: "/tmp/x", skipped: [] } }))';
  const stubs = {
    './ui.js': [
      'export const api = {',
      '  selectDirectory: async () => { globalThis.__n205FixBox.selectCalls++; const d = globalThis.__n205FixBox.targetDir || "' + path.join(os.tmpdir(), 'fix-target').replace(/\\/g, '/') + '"; return d ? { ok: true, path: d } : { ok: false, canceled: true }; },',
      '  saveSettings: (...a) => globalThis.__n205FixBox.saveImpl(...a),',
      '  openPath: () => {}, openPluginsDir: () => {},',
      '};',
      'export const toast = (msg, type) => { globalThis.__n205FixBox.toasts.push({ msg, type }); };',
      'export const confirmDialog = async () => true;',
      'export const promptDialog = async () => null;',
      'export const esc = s => String(s ?? "");',
      'export const showDataDirChoice = async () => globalThis.__n205FixBox.choice;',
    ].join('\n'),
    './i18n.js': "export const t = (k, p) => (p ? k + ':' + JSON.stringify(p) : k);",
    './store.js': `export const state = globalThis.__n205FixBox.state; export const reload = async () => {};`,
    './app-lib.js': 'export const renderPreview = () => {};',
    './app-tools.js': 'export const installPluginFlow = async () => {};',
    './components/lanSecurityPanel.js': [
      'export const runGenerateRecoveryCodes = async () => {};',
      'export const clearShownRecoveryCodes = () => {};',
      'export const copyShownRecoveryCodes = async () => {};',
      'export const runRenameBioCred = async () => {};',
      'export const runDeleteBioCred = async () => {};',
    ].join('\n'),
  };
  // Auto-fill any extra named imports from domain file with harmless stubs
  const allSrc = read('src/js/app-actions-config.js');
  const namedByMod = {};
  for (const m2 of allSrc.matchAll(/import \{([^}]+)\} from '([^']+)'/g)) {
    namedByMod[m2[2]] = namedByMod[m2[2]] || new Set();
    for (const nm of m2[1].split(',').map(s => s.trim()).filter(Boolean)) namedByMod[m2[2]].add(nm);
  }
  for (const [mp, set] of Object.entries(namedByMod)) {
    for (const n of set) {
      const existing = stubs[mp] || '';
      if (new RegExp(`export\\s+(?:const|let|var|function|async\\s+function)\\s+${n}\\b`).test(existing)) continue;
      stubs[mp] = existing + `\nexport const ${n} = () => {};`;
    }
  }
  globalThis.__n205FixBox.saveImpl = eval(saveBody);
  globalThis.__n205FixBox.state = uiState || { userDataPath: path.join(os.tmpdir(), 'cur-ud'), dataDirInfo: { resetDefaultDir: path.join(os.tmpdir(), 'reset-ud') } };
  return stubs;
}

test('N205-FIX-D1a saveSettings IPC rejected Promise 时 handler 必须内部捕获并弹 err toast（不向调用方抛出、零未处理拒绝）', async t => {
  const stubs = buildFixStubs('(async () => { throw new Error("ipc-reject-boom"); })');
  globalThis.__n205FixBox.saveImpl = async () => { throw new Error('ipc-reject-boom'); };
  const prevWin = globalThis.window;
  delete globalThis.window;
  t.after(() => { if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin; delete globalThis.__n205FixBox; });
  let imp = null;
  try {
    imp = await importWithStubs('src/js/app-actions-config.js', stubs);
    const h1 = imp.mod.createConfigActions({ doRender() {} });
    let changeSettled = null;
    const p1 = h1['change-data-dir']({});
    p1.then(() => { changeSettled = 'resolved'; }, () => { changeSettled = 'rejected'; });
    const h2 = imp.mod.createConfigActions({ doRender() {} });
    let resetSettled = null;
    const p2 = h2['reset-data-dir']({});
    p2.then(() => { resetSettled = 'resolved'; }, () => { resetSettled = 'rejected'; });
    await new Promise(r => setTimeout(r, 80));
    assert.equal(changeSettled, 'resolved', 'change-data-dir 在 IPC reject 时不得 reject 给事件调用方');
    assert.equal(resetSettled, 'resolved', 'reset-data-dir 在 IPC reject 时不得 reject 给事件调用方');
    const errToasts = globalThis.__n205FixBox.toasts.filter(x => x.type === 'err');
    assert.ok(errToasts.length >= 2, `两次 IPC reject 均应弹出 err toast 提示用户（实际 err toast 数=${errToasts.length}）`);
  } finally {
    if (imp) imp.cleanup();
  }
});

test('N205-FIX-D1b 双击并发重入只发起一次 saveSettings（防重复重启调度），完成后锁释放可再次操作', async t => {
  const stubs = buildFixStubs();
  let resolveGate = null;
  const gatePromise = new Promise(r => { resolveGate = r; });
  let saves = 0;
  globalThis.__n205FixBox.saveImpl = () => { saves++; return gatePromise.then(() => ({ ok: true, dataDirChange: { ok: true, needRestart: true, restarting: false, skipped: [] } })); };
  const prevWin = globalThis.window;
  delete globalThis.window;
  t.after(() => { if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin; delete globalThis.__n205FixBox; });
  let imp = null;
  try {
    imp = await importWithStubs('src/js/app-actions-config.js', stubs);
    const h = imp.mod.createConfigActions({ doRender() {} });
    const p1 = h['change-data-dir']({});
    await new Promise(r => setTimeout(r, 10)); // 让第一个调用推进到 await saveSettings
    const p2 = h['change-data-dir']({});
    await new Promise(r => setTimeout(r, 10));
    assert.equal(saves, 1, `前一次保存未结束时第二次点击须被防重入拦截（实际 saveSettings 调用 ${saves} 次）`);
    resolveGate();
    await Promise.all([p1, p2]);
    // 锁已释放，可再次触发
    await h['reset-data-dir']({});
    assert.equal(saves, 2, '完成后锁释放，后续操作可正常执行');
  } finally {
    if (imp) imp.cleanup();
  }
});

test('N205-FIX-D1c Tauri 运行时前置拦截不调用 saveSettings（避免 Tauri settings_save merge 冗余 dataDir 键）', async t => {
  const stubs = buildFixStubs();
  const prevWin = globalThis.window;
  globalThis.window = { __TAURI__: { invoke: () => {} } };
  t.after(() => { if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin; delete globalThis.__n205FixBox; });
  globalThis.__n205FixBox.saveImpl = async () => { globalThis.__n205FixBox.tauriSaved = true; return { ok: true }; };
  let imp = null;
  try {
    imp = await importWithStubs('src/js/app-actions-config.js', stubs);
    const h = imp.mod.createConfigActions({ doRender() {} });
    await h['change-data-dir']({});
    await h['reset-data-dir']({});
    assert.equal(globalThis.__n205FixBox.selectCalls, 0, 'Tauri 下不应先弹目录选择对话框');
    assert.ok(!globalThis.__n205FixBox.tauriSaved, 'Tauri 下不得调用会 merge 冗余键的 saveSettings');
    assert.ok(globalThis.__n205FixBox.toasts.some(x => x.type === 'warn'), 'Tauri 下须明确 warn 提示不支持');
  } finally {
    if (imp) imp.cleanup();
  }
});

test('N205-FIX-D2 指针 JSON 中 dataDir 为非字符串值时给出 warning 回退（不静默忽略）', () => {
  const L = require('../../scripts/data-dir-lib.js');
  const r = L.resolveStartupUserData({
    headless: false, systemDefaultDir: path.join(os.tmpdir(), 'sys-default-fix'),
    pointerText: JSON.stringify({ version: 1, dataDir: 12345 }), env: {}, argv: [],
    isPackaged: false, buildConfig: {}, platform: process.platform,
  });
  assert.equal(r.mode, 'default');
  assert.ok(r.warning && r.warning.length > 0, '非字符串 dataDir 指针应产生可展示 warning');
});
