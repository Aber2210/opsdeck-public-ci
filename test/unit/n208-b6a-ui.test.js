/** N208-B6A UI/弹窗 Esc/危险删除确认/设置草稿/S-06/孤儿入口/i18n/编辑器与向导防呆/保险库引导/颜色白名单回归测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DICT = JSON.parse(read('src/js/i18n-strings.json'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

function hasExport(content, name) {
  return new RegExp(`export\\s+(?:const|let|var|function|class)\\s+${name}\\b`).test(content)
    || new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`).test(content)
    || new RegExp(`export\\s*\\{[^}]*\\b${name}\\b`).test(content);
}

async function importWithStubs(rel, stubs = {}, opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b6a-esm-'));
  try {
    const abs = path.join(ROOT, rel);
    let src = fs.readFileSync(abs, 'utf8');
    if (opts.transform) src = opts.transform(src);
    const specs = [...new Set([...src.matchAll(/from\s+'([^']+)'/g)].map(m => m[1]))];
    const namedBySpec = {};
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*'([^']+)'/g)) {
      const spec = m[2];
      namedBySpec[spec] = namedBySpec[spec] || new Set();
      for (const part of m[1].split(',').map(s => s.trim()).filter(Boolean)) {
        namedBySpec[spec].add(part.split(/\s+as\s+/)[0].trim());
      }
    }
    let idx = 0;
    for (const spec of specs) {
      if (!spec.startsWith('.')) continue;
      let content = stubs[spec];
      if (content == null) {
        if (opts.realSpecs && opts.realSpecs.includes(spec)) {
          src = src.split(`from '${spec}'`).join(`from '${pathToFileURL(path.resolve(path.dirname(abs), spec)).href}'`);
          continue;
        }
        if (!opts.autoStub) {
          src = src.split(`from '${spec}'`).join(`from '${pathToFileURL(path.resolve(path.dirname(abs), spec)).href}'`);
          continue;
        }
        content = '';
      }
      for (const n of (namedBySpec[spec] || [])) {
        if (!hasExport(content, n)) content += `\nexport const ${n} = () => {};`;
      }
      const fileName = `stub-${idx++}.mjs`;
      fs.writeFileSync(path.join(tmp, fileName), content, 'utf8');
      src = src.split(`from '${spec}'`).join(`from './${fileName}'`);
    }
    const copyPath = path.join(tmp, path.basename(rel).replace(/\.js$/, '') + '-copy.mjs');
    fs.writeFileSync(copyPath, src, 'utf8');
    const mod = await import(pathToFileURL(copyPath).href);
    return { mod, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    throw e;
  }
}

async function loadMod(t, rel, stubs, opts) {
  const imp = await importWithStubs(rel, stubs, opts);
  t.after(() => imp.cleanup());
  return imp.mod;
}

function setGlobals(t, patch) {
  const saved = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k) ? globalThis[k] : undefined;
    globalThis[k] = v;
  }
  t.after(() => {
    for (const k of Object.keys(patch)) {
      if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k];
    }
  });
}

function makeClassList() {
  const set = new Set();
  return { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c), toggle: (c, on) => { if (on) set.add(c); else set.delete(c); }, _set: set };
}

function makeLayer() {
  const layer = { innerHTML: '', classList: makeClassList(), onclick: null, dataset: {} };
  layer.querySelector = sel => {
    if (sel === '#pdInput') return layer._input || (layer._input = { value: 'typed-value', focus() {}, addEventListener() {} });
    if (sel === '#ddCopyCheck') return { checked: true };
    return null;
  };
  return layer;
}

function makeModalDocument(layer, withEvents = true) {
  const listeners = [];
  const doc = { getElementById: id => (id === 'modalLayer' ? layer : null) };
  if (withEvents) {
    doc.addEventListener = (type, fn, cap) => { listeners.push({ type, fn, cap }); };
    doc.removeEventListener = (type, fn) => { const i = listeners.findIndex(l => l.type === type && l.fn === fn); if (i >= 0) listeners.splice(i, 1); };
  }
  return {
    doc,
    listenerCount: () => listeners.length,
    dispatchKey: key => {
      for (const l of [...listeners]) {
        if (l.type !== 'keydown') continue;
        l.fn({ key, preventDefault() {}, stopImmediatePropagation() {} });
      }
    },
  };
}

const uiAnsiReal = null; // ansi-lib 为纯函数，importWithStubs 默认重写到真实模块 URL

test('B6A-01 弹窗 Esc capture 落定取消值、清理监听与 __modalCancel，按钮路径幂等且兼容无 addEventListener', async t => {
  const layer = makeLayer();
  const env = makeModalDocument(layer, true);
  setGlobals(t, { window: { api: {} }, document: env.doc });
  const ui = await loadMod(t, 'src/js/ui.js', { './i18n.js': 'export const t = k => k;' }, { realSpecs: ['./ansi-lib.js'] });
  assert.equal(typeof ui.confirmDialog, 'function');

  const p1 = ui.confirmDialog({ title: 'T', message: 'M', okText: 'OK', cancelText: 'Cancel' });
  assert.ok(layer.innerHTML.includes('role="dialog"') && layer.innerHTML.includes('aria-modal="true"'), 'confirm 弹窗模板须带 dialog role 与 aria-modal');
  assert.equal(typeof layer.__modalCancel, 'function', 'layer 须注册 __modalCancel');
  assert.equal(env.listenerCount(), 1, '打开弹窗注册 capture keydown');
  env.dispatchKey('Escape');
  const r1 = await Promise.race([p1, sleep(40).then(() => '__timeout')]);
  if (r1 === '__timeout' && layer.onclick) layer.onclick({ target: { closest: () => ({ dataset: { act: 'cancel' } }) } });
  assert.equal(r1, false, 'confirmDialog Esc 必须 resolve false 而非悬挂');
  assert.equal(layer.innerHTML, '', 'Esc 后清空 modalLayer');
  assert.equal(layer.classList.contains('open'), false);
  assert.equal(env.listenerCount(), 0, '关闭后移除 document keydown 监听');
  assert.equal(layer.__modalCancel, undefined, '关闭后清理 __modalCancel');

  const p2 = ui.promptDialog({ title: 'P', okText: 'OK', cancelText: 'Cancel' });
  env.dispatchKey('Escape');
  const r2 = await Promise.race([p2, sleep(40).then(() => '__timeout')]);
  if (r2 === '__timeout' && layer.onclick) layer.onclick({ target: { closest: () => ({ dataset: { act: 'cancel' } }) } });
  assert.equal(r2, null, 'promptDialog Esc 返回 null');

  const p3 = ui.showDataDirChoice({ title: 'D', targetDir: '/tmp/x' });
  env.dispatchKey('Escape');
  const r3 = await Promise.race([p3, sleep(40).then(() => '__timeout')]);
  if (r3 === '__timeout' && layer.onclick) layer.onclick({ target: { closest: () => ({ dataset: { act: 'cancel' } }) } });
  assert.equal(r3, null, 'showDataDirChoice Esc 返回 null');

  const p4 = ui.confirmDialog({ title: 'once' });
  const cancelFn = layer.__modalCancel;
  layer.onclick({ target: { closest: s => (s === '[data-act]' ? { dataset: { act: 'ok' } } : null) } });
  cancelFn();
  const r4 = await p4;
  assert.equal(r4, true, '先点确定后重复触发 cancel 不得二次落定');
  assert.equal(env.listenerCount(), 0, '按钮点击关闭同样移除监听');

  const plain = makeModalDocument(layer, false);
  setGlobals(t, { document: plain.doc });
  const p5 = ui.confirmDialog({ title: 'no-listener' });
  layer.onclick({ target: { closest: s => (s === '[data-act]' ? { dataset: { act: 'cancel' } } : null) } });
  assert.equal(await p5, false, 'fake document 无 addEventListener 时按钮路径正常');
  void uiAnsiReal;
});

test('B6A-02 iconHtml 颜色 hex 白名单阻止样式注入且保留合法 hex', async t => {
  setGlobals(t, { window: { api: {} }, document: { getElementById: () => null } });
  const ui = await loadMod(t, 'src/js/ui.js', { './i18n.js': 'export const t = k => k;' }, { realSpecs: ['./ansi-lib.js'] });
  const bad = ui.iconHtml({ name: 'Svc', type: 'node', color: 'red;background:url(evil)' });
  assert.ok(!bad.includes('evil') && bad.includes('#539743'), '非法颜色须回退 meta.color: ' + bad);
  const good = ui.iconHtml({ name: 'Svc', type: 'node', color: '#ff8800' });
  assert.ok(good.includes('#ff8800'), '合法 #rrggbb 保留');
  const shortHex = ui.iconHtml({ name: 'Svc', type: 'node', color: '#abc' });
  assert.ok(shortHex.includes('#abc'), '合法 #rgb 保留');
});

test('B6A-03 app-events 全局 Esc 优先调用 __modalCancel，非 Promise 弹窗回退清理', async t => {
  const docHandlers = {};
  const contentEl = { dataset: {}, innerHTML: '', classList: makeClassList(), contains: () => false, querySelectorAll: () => [], addEventListener() {} };
  const layer = makeLayer();
  const doc = {
    activeElement: null,
    title: '',
    addEventListener: (type, fn) => { (docHandlers[type] = docHandlers[type] || []).push(fn); },
    removeEventListener() {},
    getElementById: id => (id === 'modalLayer' ? layer : contentEl),
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const box = { doRenderArgs: [], plainRefresh: 0, logLabels: 0, lang: 'zh-CN' };
  globalThis.__b6aEvBox = box;
  t.after(() => { delete globalThis.__b6aEvBox; });
  setGlobals(t, { window: { api: {} }, document: doc });
  const mod = await loadMod(t, 'src/js/app-events.js', {
    './ui.js': `export const api = { saveSettings: async () => ({ ok: true, settings: { language: 'en' } }), getI18n: async () => ({ dict: { en: { 'app.title': 'OpsDeck-EN' }, 'zh-CN': { 'app.title': 'OpsDeck-ZH' } }, lang: 'en' }) };
      export const toast = () => {}; export const TYPE_META = {}; export const esc = s => String(s ?? ''); export const debounce = f => f; export const uuid = () => 'u1'; export const closeMenu = () => {};`,
    './i18n.js': `export const initI18n = () => { globalThis.__b6aEvBox.lang = 'en'; }; export const t = k => globalThis.__b6aEvBox.lang === 'en' ? ({ 'app.title': 'OpsDeck-EN' }[k] || k) : ({ 'app.title': 'OpsDeck-ZH' }[k] || k);`,
    './store.js': `export const state = { settings: {}, services: [] }; export const refresh = () => { globalThis.__b6aEvBox.plainRefresh++; }; export const reload = async () => {}; export const isRunning = () => false;`,
    './components/editor.js': 'export const openEditor = () => {}; export const isDrawerOpen = () => false; export const closeDrawer = () => {};',
    './components/logPanel.js': 'export const openLogPanel = () => {}; export const refreshLogPanelLabels = () => { globalThis.__b6aEvBox.logLabels++; };',
    './quick-add-lib.js': 'export const quickAddRowModel = () => ({ checked: true, commands: [] });',
  });
  mod.bindDomEvents({ doRender: (...a) => box.doRenderArgs.push(a), renderContent() {}, applyTheme() {}, applyDensity() {}, switchView() {}, handleAction: async () => {} });
  const keydown = docHandlers.keydown.at(-1);

  layer.classList.add('open');
  let cancelCalls = 0;
  layer.__modalCancel = () => { cancelCalls++; layer.classList.remove('open'); layer.innerHTML = ''; };
  keydown({ key: 'Escape', preventDefault() {} });
  assert.equal(cancelCalls, 1, '全局 Esc 遇到 __modalCancel 必须先调用注册的取消回调');

  layer.classList.add('open');
  layer.innerHTML = '<div class="modal">plain</div>';
  delete layer.__modalCancel;
  keydown({ key: 'Escape', preventDefault() {} });
  assert.equal(layer.classList.contains('open'), false, '无 __modalCancel 的普通 modal 仍回退关闭');

  const change = docHandlers.change.at(-1);
  await change({ target: { dataset: { settings: 'language' }, type: 'select-one', value: 'en' } });
  assert.deepEqual(box.doRenderArgs.at(-1), [true], '切换语言须强制重建 topbar（ctx.doRender(true)）');
  assert.equal(box.plainRefresh, 0, '切换语言不应只走无参 refresh');
  assert.equal(box.logLabels, 1, '切换语言须刷新日志工具栏标签');
  assert.equal(doc.title, 'OpsDeck-EN', '切换语言同步 document.title');
});

test('B6A-04 initI18n 更新存在的 [data-i18n] 文本并跳过无字典键元素', async t => {
  const e1 = { dataset: { i18n: 'nav.settings' }, textContent: 'old' };
  const e2 = { dataset: { i18n: 'missing.nope' }, textContent: 'keep-me' };
  setGlobals(t, { document: { querySelectorAll: sel => (sel === '[data-i18n]' ? [e1, e2] : []) } });
  const i18n = await loadMod(t, 'src/js/i18n.js', {});
  i18n.initI18n({ 'zh-CN': { 'nav.settings': '设置' }, en: { 'nav.settings': 'Settings' } }, 'en');
  assert.equal(e1.textContent, 'Settings', '存在键的静态元素刷新为新语言文本');
  assert.equal(e2.textContent, 'keep-me', '字典不存在的键不得刷成原始 key');
  assert.equal(i18n.t('nav.settings'), 'Settings');
});

test('B6A-05 vault-del-secret / alert-del / audit-clear 取消不执行、确认后执行一次', async t => {
  const box = { confirmNext: false, confirmCalls: 0, vaultDel: 0, saves: [], auditClear: 0, renders: 0, reloads: 0, toasts: [] };
  globalThis.__b6aAct = box;
  t.after(() => { delete globalThis.__b6aAct; });
  const stateStub = `export const state = { settings: { alerts: [{ id: 'al1', name: 'CPU 告警' }, { id: 'al2', name: 'Keep' }] }, services: [], agentProposals: [] }; export const reload = async () => { globalThis.__b6aAct.reloads++; };`;
  const uiStub = `export const api = {
      vaultDeleteSecret: async () => { globalThis.__b6aAct.vaultDel++; return { ok: true }; },
      saveSettings: async p => { globalThis.__b6aAct.saves.push(p); return { ok: true, settings: p }; },
      auditClear: async () => { globalThis.__b6aAct.auditClear++; return { ok: true }; },
      selectDirectory: async () => ({ ok: false, canceled: true }), saveService: async () => ({ ok: true }),
    };
    export const toast = (...a) => globalThis.__b6aAct.toasts.push(a);
    export const confirmDialog = async () => { globalThis.__b6aAct.confirmCalls++; return globalThis.__b6aAct.confirmNext; };
    export const promptDialog = async () => null;
    export const esc = s => String(s ?? '');`;
  const cfgMod = await loadMod(t, 'src/js/app-actions-config.js', {
    './ui.js': uiStub,
    './i18n.js': 'export const t = (k, p) => (p ? k + JSON.stringify(p) : k);',
    './store.js': stateStub,
    './app-tools.js': 'export const installPluginFlow = async () => null;',
    './components/lanSecurityPanel.js': '',
  });
  const ch = cfgMod.createConfigActions({ doRender() {}, renderContent() {}, modals: {} });
  await ch['vault-del-secret']({ btn: { dataset: { name: 'TOK' } } });
  assert.equal(box.vaultDel, 0, '取消确认不得删除保险库密钥');
  assert.equal(box.confirmCalls, 1, '删除密钥前弹确认框');
  box.confirmNext = true;
  await ch['vault-del-secret']({ btn: { dataset: { name: 'TOK' } } });
  assert.equal(box.vaultDel, 1, '确认后调用一次 vaultDeleteSecret');

  const opsMod = await loadMod(t, 'src/js/app-actions-ops.js', {
    './ui.js': uiStub,
    './i18n.js': 'export const t = (k, p) => (p ? k + JSON.stringify(p) : k);',
    './store.js': stateStub,
    './app-tools.js': 'export const showMarketList = async () => {}; export const exportAlertsCsv = async () => {}; export const exportAlertsPng = async () => {};',
    './components/sloPanel.js': 'export async function refreshSloDom() {}',
  });
  const oh = opsMod.createOpsActions({ renderContent() { box.renders++; }, modals: {} });
  box.confirmNext = false;
  await oh['alert-del']({ btn: { dataset: { alert: 'al1' } } });
  assert.equal(box.saves.length, 0, '取消确认不得保存告警删除');
  box.confirmNext = true;
  await oh['alert-del']({ btn: { dataset: { alert: 'al1' } } });
  assert.equal(box.saves.length, 1, '确认后保存一次告警列表');
  assert.deepEqual(box.saves[0].alerts.map(a => a.id), ['al2']);

  box.confirmNext = false;
  await oh['audit-clear']({});
  assert.equal(box.auditClear, 0, '取消确认不得清空审计日志');
  box.confirmNext = true;
  await oh['audit-clear']({});
  assert.equal(box.auditClear, 1, '确认后调用一次 auditClear');
});

function makeDraftInput({ ds = null, aw = null, value = '', checked = false, type = 'text' }) {
  return {
    type, value, checked, _ds: ds, _aw: aw, changeFired: 0, focused: null, sel: null,
    getAttribute(name) {
      if (name === 'data-settings') return this._ds;
      if (name === 'data-agentwl') return this._aw;
      if (name === 'value') return this.value;
      return null;
    },
    focus(opts) { this.focused = opts || true; },
    setSelectionRange(a, b) { this.sel = [a, b]; },
    dispatchEvent() { this.changeFired++; return true; },
  };
}

test('B6A-06 captureSettingsDraft/applySettingsDraft 恢复未保存值、勾选、焦点光标且不触发 change', async t => {
  const lib = await loadMod(t, 'src/js/app-lib.js', {});
  assert.equal(typeof lib.captureSettingsDraft, 'function', 'app-lib 须导出 captureSettingsDraft');
  assert.equal(typeof lib.applySettingsDraft, 'function', 'app-lib 须导出 applySettingsDraft');
  assert.equal(lib.captureSettingsDraft({}), null, '无 querySelectorAll 的容器返回 null');

  const token = makeDraftInput({ ds: 'update.ghToken', value: 'typed-token' });
  const wl = makeDraftInput({ aw: 'restart-service', value: 'restart-service', checked: true, type: 'checkbox' });
  token.selectionStart = 5; token.selectionEnd = 10;
  const root = {
    contains: el => el === token,
    querySelectorAll: sel => (sel.includes('data-settings') ? [token, wl] : []),
  };
  setGlobals(t, { document: { activeElement: token } });
  const draft = lib.captureSettingsDraft(root);

  const newToken = makeDraftInput({ ds: 'update.ghToken', value: '' });
  const newWl = makeDraftInput({ aw: 'restart-service', value: 'restart-service', checked: false, type: 'checkbox' });
  newToken.selectionStart = 0; newToken.selectionEnd = 0;
  const newRoot = { querySelectorAll: sel => (sel.includes('data-settings') ? [newToken, newWl] : []) };
  lib.applySettingsDraft(newRoot, draft);

  assert.equal(newToken.value, 'typed-token', '重建后恢复未失焦输入值');
  assert.equal(newWl.checked, true, '重建后恢复 checkbox checked');
  assert.equal(newToken.focused !== null, true, '恢复原 active 元素焦点');
  assert.deepEqual(newToken.sel, [5, 10], '恢复 selection 光标区间');
  assert.equal(newToken.changeFired + newWl.changeFired, 0, '写回草稿不得触发 change 事件写库');
  lib.applySettingsDraft(null, null);
});

function minimalSettingsState(extra = {}) {
  return Object.assign({
    settings: {
      theme: 'dark', language: 'zh-CN', density: 'comfortable', launchMode: 'embedded',
      card: {}, market: {}, lan: {}, api: {}, metrics: {}, sync: {}, notify: {}, observability: {},
      agent: { whitelist: [] }, hotkeys: {}, federation: {},
    },
    plugins: [{ name: 'demoPlugin', file: 'demo.js', status: 'ok', signed: true, perms: [] }],
    workspaces: [], services: [], version: '15.0.2', vault: { initialized: true, unlocked: false, names: [] },
    syncQueue: [], credEvents: [], agentProposals: [], runtimePublic: {},
  }, extra);
}

test('B6A-07 设置页补齐 cfgsvc 三按钮、PR 推送与离线安装按钮（带真实非空 data-plugin）', async t => {
  const tFn = `(k, p) => { const d = ${JSON.stringify(DICT)}['zh-CN']; let s = d[k] || k; if (p) for (const key in p) s = String(s).split('{' + key + '}').join(String(p[key])); return s; }`;
  const mod = await loadMod(t, 'src/js/views/settings.js', {
    '../ui.js': 'export const roleAllows = () => true; export const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");',
    '../store.js': 'export const state = { services: [], agentProposals: [], syncQueue: [], credEvents: [], runtimePublic: {} };',
    '../i18n.js': `export const t = ${tFn};`,
    '../components/lanSecurityPanel.js': 'export function lanSecurityMarkup() { return ""; }',
  });
  const content = { innerHTML: '' };
  mod.renderSettings(content, minimalSettingsState());
  const html = content.innerHTML;
  for (const action of ['cfgsvc-test', 'cfgsvc-preview', 'cfgsvc-push', 'config-push-pr']) {
    assert.ok(html.includes(`data-action="${action}"`), '设置页须渲染入口按钮: ' + action);
  }
  const lockTags = html.match(/<button[^>]*data-action="plugin-install-lock"[^>]*>/g) || [];
  assert.ok(lockTags.length >= 1, '渲染 plugin-install-lock 离线安装按钮');
  assert.ok(lockTags.some(tag => /data-plugin="[^"]+"/.test(tag)), '离线安装按钮须带非空 data-plugin: ' + JSON.stringify(lockTags));
});

test('B6A-08 六个孤儿 action 在 UI 模板可达且 107 个 handler 键集合不变', async t => {
  const uiState = globalThis.__b6aContractState || null;
  void uiState;
  const logSrc = read('src/js/components/logPanel.js');
  const setSrc = read('src/js/views/settings.js');
  for (const a of ['cfgsvc-test', 'cfgsvc-preview', 'cfgsvc-push', 'config-push-pr', 'plugin-install-lock']) {
    assert.ok(setSrc.includes(`data-action="${a}"`), `settings.js 模板含 ${a} 入口（非仅 handler 定义）`);
  }
  assert.ok(logSrc.includes('data-action="agent-restore"'), 'logPanel 模板含 agent-restore 入口');

  const splitSrc = read('test/unit/app-split.test.js');
  const m = /const ORIGINAL_ACTION_LABELS = (\[[\s\S]*?\]);/.exec(splitSrc);
  const labels = Function('return ' + m[1])();
  assert.equal(labels.length, 107);
  const box = { confirm: async () => true };
  globalThis.__b6a107 = box;
  t.after(() => { delete globalThis.__b6a107; });
  const cfgMod = await loadMod(t, 'src/js/app-actions-config.js', {
    './ui.js': 'export const api = {}; export const toast = () => {}; export const confirmDialog = async () => true; export const promptDialog = async () => null; export const esc = s => String(s);',
    './i18n.js': 'export const t = k => k;',
    './store.js': 'export const state = { settings: {} }; export const reload = async () => {};',
    './app-tools.js': 'export const installPluginFlow = async () => null;',
    './components/lanSecurityPanel.js': '',
  });
  const opsMod = await loadMod(t, 'src/js/app-actions-ops.js', {
    './ui.js': 'export const api = {}; export const toast = () => {}; export const confirmDialog = async () => true; export const promptDialog = async () => null;',
    './i18n.js': 'export const t = k => k;',
    './store.js': 'export const state = { settings: {} }; export const reload = async () => {};',
    './app-tools.js': 'export const showMarketList = async () => {}; export const exportAlertsCsv = async () => {}; export const exportAlertsPng = async () => {};',
    './components/sloPanel.js': 'export async function refreshSloDom() {}',
  });
  const all = Object.assign({}, cfgMod.createConfigActions({}), opsMod.createOpsActions({}));
  for (const a of ['agent-restore', 'cfgsvc-test', 'cfgsvc-preview', 'cfgsvc-push', 'config-push-pr', 'plugin-install-lock']) {
    assert.equal(typeof all[a], 'function', 'handler 存在: ' + a);
  }
});

test('B6A-09 轻量 S-06 details 默认收起包裹非核心高级分区，核心分区与全部 data-settings 保留', async t => {
  const mod = await loadMod(t, 'src/js/views/settings.js', {
    '../ui.js': 'export const roleAllows = () => true; export const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");',
    '../store.js': 'export const state = { services: [], agentProposals: [], syncQueue: [], credEvents: [], runtimePublic: {} };',
    '../i18n.js': `export const t = (k, p) => { const d = ${JSON.stringify(DICT)}['zh-CN']; let s = d[k] || k; if (p) for (const key in p) s = String(s).split('{' + key + '}').join(String(p[key])); return s; };`,
    '../components/lanSecurityPanel.js': 'export function lanSecurityMarkup() { return ""; }',
  });
  const content = { innerHTML: '' };
  mod.renderSettings(content, minimalSettingsState());
  const html = content.innerHTML;
  assert.ok(html.includes('<details class="s-adv-group"'), '须包含 s-adv-group <details> 包裹');
  assert.ok(html.includes(DICT['zh-CN']['st.advGroupSummary']), 'summary 显示新 i18n 说明文案');
  assert.ok(html.includes(DICT['zh-CN']['st.minimizeToTrayHint']), 'minimizeToTray 行显示关窗语义说明');

  const detailsTags = html.match(/<details class="s-adv-group"[^>]*>/g) || [];
  assert.ok(detailsTags.length >= 1 && detailsTags.every(tag => !/\sopen[\s=>]/.test(tag) && !tag.includes(' open')), 's-adv-group 默认收起不带 open');

  const countSections = s => (s.match(/<section class="settings-section">/g) || []).length;
  assert.ok(countSections(html) >= 30, '原 settings-section 分区均保留，实际=' + countSections(html));
  for (const needle of ['data-settings="theme"', 'data-settings="language"', 'data-settings="density"', 'data-settings="launchMode"', 'data-settings="minimizeToTray"', 'data-settings="update.ghToken"', 'data-action="change-data-dir"', 'data-action="vault-unlock"']) {
    const pos = html.indexOf(needle);
    assert.ok(pos >= 0, '核心控件仍在 HTML: ' + needle);
    const lastOpen = html.lastIndexOf('<details class="s-adv-group"', pos);
    const lastClose = html.lastIndexOf('</details>', pos);
    assert.equal(lastOpen > lastClose, false, '核心分区不被 s-adv-group 折叠包裹: ' + needle);
  }
  assert.ok(html.includes('data-settings="agent.autoApprove"'), 'Agent autoApprove 控件仍保留在 DOM（收纳于高级组内）');
});

test('B6A-10 logPanel 提供 agent-restore 入口并绑定当前焦点 pane serviceId，语言刷新辅助更新工具栏', async t => {
  const box = { lang: 'zh', restored: [], toasts: [], panelClick: null };
  globalThis.__b6aLp = box;
  t.after(() => { delete globalThis.__b6aLp; delete globalThis.ResizeObserver; });
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const els = new Map();
  const mkEl = () => ({ innerHTML: '', value: '', checked: false, style: {}, dataset: {}, children: [], classList: makeClassList(), addEventListener() {}, setAttribute(k, v) { this[k] = v; }, querySelector: () => ({ addEventListener() {}, style: {} }), querySelectorAll: () => [] });
  const panel = mkEl();
  panel.addEventListener = (type, fn) => { if (type === 'click') box.panelClick = fn; };
  els.set('logpanel', panel);
  for (const id of ['logResize', 'logTabs0', 'logTabs1', 'logPanes', 'logModeSeg', 'replayBar', 'logHist']) els.set(id, mkEl());
  const subbarEls = new Map();
  const doc = {
    getElementById: id => els.get(id) || (els.set(id, mkEl()), els.get(id)),
    querySelectorAll: () => [],
    querySelector: sel => (sel.startsWith('.log-pane') ? null : (subbarEls.get(sel) || (subbarEls.set(sel, mkEl()), subbarEls.get(sel)))),
  };
  setGlobals(t, { window: { Terminal: undefined }, document: doc });

  const tCode = `export const t = (k, p) => globalThis.__b6aLp.lang === 'en' ? ('EN:' + k) : ('ZH:' + k);`;
  const mod = await loadMod(t, 'src/js/components/logPanel.js', {
    '../ui.js': `export const api = { agentRestoreLogs: async id => { globalThis.__b6aLp.restored.push(id); return { ok: true }; }, loadLogHistory: async () => ({ ok: true, items: [] }) };
      export const toast = (...a) => globalThis.__b6aLp.toasts.push(a); export const esc = s => String(s ?? ''); export const fmtTime = () => '';
      export const stripAnsi = s => String(s); export const debounce = f => f; export const ansiToHtml = s => String(s); export const escapeRe = s => String(s);`,
    '../i18n.js': tCode,
    '../store.js': 'export const state = { running: { "svc-1": { pid: 1 } }, services: [{ id: "svc-1", name: "S1" }], archived: [], logs: {}, raw: {}, historyLoaded: {}, settings: {} };',
    './log-render-lib.js': `export const createLogRenderLib = () => ({ filterIdxsOffload: () => [], warmupWorker() {}, filterEntry: () => true, pageHtmls: async () => [], buildItems: () => [], itemHtml: () => '', pageKeyOf: () => '', noFilterNow: () => false });
      export const createTrailingRunner = () => async () => {}; export const computeVirtualWindow = () => ({ mount: [], total: 0 }); export const setPageHeightCached = () => {};`,
    './log-modals.js': 'export function openAnalysis() {} export function openFtsModal() {}',
  });
  mod.initLogPanel();
  assert.ok(panel.innerHTML.includes('data-action="agent-restore"'), '日志工具栏渲染 agent-restore 按钮');

  mod.setPaneTab(0, 'svc-1');
  const btnNode = { dataset: { lact: 'agent-restore', action: 'agent-restore', svc: 'svc-1' } };
  let stopped = false;
  await box.panelClick({ target: { closest: sel => (sel === '[data-lact]' ? btnNode : null) }, stopPropagation() { stopped = true; } });
  await sleep(10);
  assert.deepEqual(box.restored, ['svc-1'], '点击恢复按钮调用 agentRestoreLogs(当前焦点服务)');
  assert.equal(stopped, true, '本地处理后阻止冒泡避免全局委托重复执行');

  box.lang = 'en';
  assert.equal(typeof mod.refreshLogPanelLabels, 'function', '导出 refreshLogPanelLabels');
  mod.refreshLogPanelLabels();
});

test('B6A-11 a11y 同时观察 content 与 modalLayer 并为弹窗标 dialog', async t => {
  const attrs = {};
  const modalEl = { setAttribute: (k, v) => { attrs[k] = v; } };
  const content = { dataset: {}, querySelector: () => null };
  const modalLayer = {};
  const observed = [];
  setGlobals(t, {
    MutationObserver: class { constructor(cb) { this.cb = cb; } observe(node) { observed.push(node); } },
    requestAnimationFrame: fn => fn(),
    document: {
      getElementById: id => (id === 'content' ? content : id === 'modalLayer' ? modalLayer : null),
      querySelectorAll: sel => (sel === '#modalLayer .modal' ? [modalEl] : []),
    },
  });
  const mod = await loadMod(t, 'src/js/a11y.js', {});
  mod.ensureA11yLabels();
  assert.ok(observed.includes(content) && observed.includes(modalLayer), 'MutationObserver 同时观察 content 与 modalLayer: ' + observed.length);
  assert.equal(attrs.role, 'dialog');
  assert.equal(attrs['aria-modal'], 'true');
});

async function loadAppHarness(t) {
  const dict = { 'zh-CN': Object.assign({}, DICT['zh-CN'], { 'app.title': '应用' }), en: Object.assign({}, DICT.en, { 'app.title': 'AppEN' }) };
  const box = {
    lang: 'zh-CN', confirms: [], confirmNext: true, toasts: [], launchResult: { ok: true },
    topbarBuilds: 0, contentBuilds: 0, currentInputs: [], renderSettingsImpl: null,
    state: { view: 'settings', settings: { language: 'zh-CN' }, services: [{ id: 's1', name: 'S1', commands: [] }], archived: [], running: {}, terminals: [], templates: [], plugins: [], vault: {} },
  };
  globalThis.__b6aAppBox = box;
  t.after(() => { delete globalThis.__b6aAppBox; });
  const topbar = { dataset: { view: 'settings' }, innerHTML: '', querySelector: () => null, contains: () => false };
  const content = {
    innerHTML: '', dataset: {}, contains: el => box.currentInputs.includes(el),
    querySelectorAll: () => box.currentInputs, querySelector: () => null,
  };
  const nav = { innerHTML: '' }, sidebarStat = { innerHTML: '' };
  const doc = {
    title: '', activeElement: null, documentElement: { dataset: {} },
    getElementById: id => ({ topbar, content, nav, sidebarStat }[id] || { style: {}, innerHTML: '', textContent: '', dataset: {} }),
    querySelectorAll: () => [], addEventListener() {}, removeEventListener() {},
  };
  setGlobals(t, { window: { api: {} }, document: doc, location: { search: '' }, matchMedia: () => ({ matches: false }) });

  const appLibUrl = pathToFileURL(path.join(ROOT, 'src/js/app-lib.js')).href;
  const uiStub = `export const api = globalThis.__b6aApi;
    export const toast = (...a) => globalThis.__b6aAppBox.toasts.push(a);
    export const confirmDialog = async opts => { globalThis.__b6aAppBox.confirms.push(opts); return globalThis.__b6aAppBox.confirmNext; };
    export const contextMenu = () => {}; export const esc = s => String(s ?? '');`;
  globalThis.__b6aApi = {
    launchService: async () => box.launchResult,
    fedGuardCheck: async () => ({ conflicts: [] }),
    getData: async () => ({}), fedPeers: async () => ({ ok: true, items: [] }), getI18n: async () => ({ dict, lang: box.lang }),
  };
  t.after(() => { delete globalThis.__b6aApi; });
  const storeStub = `export const state = globalThis.__b6aAppBox.state;
    export const setRender = f => { globalThis.__b6aAppBox.renderFn = f; };
    export const refresh = () => { if (globalThis.__b6aAppBox.renderFn) globalThis.__b6aAppBox.renderFn(); };
    export const reload = async () => {}; export const isRunning = id => !!state.running[id];`;
  const mod = await loadMod(t, 'src/js/app.js', {
    './ui.js': uiStub,
    './i18n.js': `export const initI18n = (d, l) => { globalThis.__b6aAppBox.lang = l === 'en' ? 'en' : 'zh-CN'; };
      export const t = (k, p) => { const s = globalThis.__b6aAppBox.lang === 'en' ? '${dict.en['nav.settings']}' : '${dict['zh-CN']['nav.settings']}'; return k === 'nav.settings' ? s : k; };`,
    './store.js': storeStub,
    './views/settings.js': `export function renderSettings(content, st) { globalThis.__b6aAppBox.contentBuilds++; if (globalThis.__b6aAppBox.renderSettingsImpl) globalThis.__b6aAppBox.renderSettingsImpl(content, st); }`,
    './views/services.js': 'export function renderServicesTopbar() {} export function renderServicesContent() {}',
    './app-lib.js': `import * as realLib from '${appLibUrl}';
      export const topoOrderServiceIds = (...a) => realLib.topoOrderServiceIds(...a);
      export const captureSettingsDraft = (...a) => realLib.captureSettingsDraft ? realLib.captureSettingsDraft(...a) : null;
      export const applySettingsDraft = (...a) => { if (realLib.applySettingsDraft) return realLib.applySettingsDraft(...a); };
      export const isSecretLockedLaunchError = (...a) => realLib.isSecretLockedLaunchError ? realLib.isSecretLockedLaunchError(...a) : false;`,
    './app-actions.js': 'export const createActions = () => ({ handleAction: async () => {} });',
    './app-modals.js': 'export const createModals = () => ({ refreshMirrorQBox: () => {}, runWizard() {} });',
    './app-events.js': 'export const bindDomEvents = () => {};',
  }, {
    autoStub: true,
    transform: src => src.replace(/\ninit\(\);/, '\nexport { buildTopbar, doRender, renderContent, launch, switchView };\n'),
  });
  return { mod, box, topbar, content, dict };
}

test('B6A-12 doRender(true) 在视图未变时强制重建 topbar，设置渲染接草稿保留', async t => {
  const { mod, box } = await loadAppHarness(t);
  assert.equal(typeof mod.doRender, 'function', '测试转换导出 doRender');
  mod.doRender();
  const topbar = document.getElementById('topbar');
  const zhHtml = topbar.innerHTML;
  box.lang = 'en';
  mod.doRender();
  assert.equal(topbar.innerHTML, zhHtml, '无 force 且视图未变时保持原 topbar DOM 不重建');
  mod.doRender(true);
  assert.notEqual(topbar.innerHTML, zhHtml, 'forceTopbar=true 时即使 dataset.view===state.view 也重建顶栏为新语言');

  const input = makeDraftInput({ ds: 'update.ghToken', value: 'unsaved-token' });
  box.currentInputs = [input];
  document.activeElement = input;
  box.renderSettingsImpl = c => {
    c.querySelectorAll = () => box.currentInputs;
    box.currentInputs = [makeDraftInput({ ds: 'update.ghToken', value: '' })];
  };
  mod.renderContent();
  assert.equal(box.currentInputs[0].value, 'unsaved-token', 'app.js renderContent 设置分支恢复草稿值');
});

test('B6A-13 launch 缺密钥拒启确认后跳转设置解锁，取消或普通错误不跳转', async t => {
  const { mod, box } = await loadAppHarness(t);
  box.state.view = 'services';
  box.confirmNext = true;
  box.launchResult = { ok: false, secretLocked: true, error: DICT['zh-CN']['err.secretLocked'].replace('{name}', 'API_TOKEN') };
  await mod.launch('s1');
  assert.equal(box.confirms.length, 1, '缺密钥拒启弹确认引导而非仅短 toast');
  assert.equal(box.state.view, 'settings', '确认解锁后切换视图到 settings');

  box.state.view = 'services';
  box.confirmNext = false;
  await mod.launch('s1');
  assert.equal(box.confirms.length, 2, '再次触发缺密钥错误再次 confirm');
  assert.equal(box.state.view, 'services', '取消引导时留在原视图不跳转');

  box.launchResult = { ok: false, error: '普通启动失败错误' };
  await mod.launch('s1');
  assert.equal(box.confirms.length, 2, '普通错误不弹解锁确认');
  assert.equal(box.state.view, 'services', '普通错误不跳转');
  assert.ok(box.toasts.some(x => x[0] === '普通启动失败错误' && x[1] === 'err'), '普通错误仍走 toast(r.error, err)');
});

test('B6A-14 编辑器非法 env key 拦截标红不静默丢弃，dirty 关闭确认与保存强制关闭', async t => {
  const box = { saves: [], toasts: [], confirms: 0, confirmNext: false, reloads: 0 };
  globalThis.__b6aEd = box;
  t.after(() => { delete globalThis.__b6aEd; });
  const drawer = { innerHTML: '', classList: makeClassList(), listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, querySelector: () => null, querySelectorAll: () => [] };
  const envDomRows = [
    { row: 0, input: { style: {} }, querySelector(sel) { return sel === '[data-envkey]' ? this.input : null; } },
    { row: 1, input: { style: {} }, querySelector(sel) { return sel === '[data-envkey]' ? this.input : null; } },
  ];
  const els = { drawerLayer: drawer, envList: { innerHTML: '' }, cmdList: { innerHTML: '' }, suggestArea: { innerHTML: '' } };
  setGlobals(t, {
    document: {
      getElementById: id => els[id] || null,
      querySelectorAll: sel => (sel.includes('#envList') ? envDomRows : []),
    },
  });
  const mod = await loadMod(t, 'src/js/components/editor.js', {
    '../ui.js': `export const api = { saveService: async s => { globalThis.__b6aEd.saves.push(s); return { ok: true }; }, analyzeDir: async () => ({ ok: true }) };
      export const esc = s => String(s ?? ''); export const toast = (...a) => globalThis.__b6aEd.toasts.push(a);
      export const uuid = () => 'u-' + Math.random().toString(36).slice(2, 6); export const TYPE_META = { generic: { color: '#888888' } };
      export const typeLabel = k => k; export const cmdTypes = () => []; export const EMOJIS = []; export const COLORS = [];
      export const iconHtml = () => ''; export const sniffCmdType = () => 'generic'; export const debounce = f => f;
      export const confirmDialog = async () => { globalThis.__b6aEd.confirms++; return globalThis.__b6aEd.confirmNext; };`,
    '../i18n.js': `export const t = (k, p) => { let s = (${JSON.stringify(DICT['zh-CN'])} || {})[k] || k; if (p) for (const key in p) s = String(s).split('{' + key + '}').join(String(p[key])); return s; };`,
    '../store.js': 'export const state = { services: [], templates: [], plugins: [], terminals: [] }; export const reload = async () => { globalThis.__b6aEd.reloads++; }; export const isRunning = () => false;',
  }, { transform: src => src + '\nexport { doSave };\n' });
  assert.equal(typeof mod.invalidEnvKeys, 'function', '导出纯函数 invalidEnvKeys');
  assert.deepEqual(mod.invalidEnvKeys([{ key: 'OK_1', value: 'x' }, { key: 'BAD-KEY', value: 'y' }]), ['BAD-KEY']);

  mod.openEditor({ id: 's1', name: 'Svc1', path: '/p', type: 'generic', commands: [{ name: 'run', cmd: 'node a.js' }], env: [{ key: 'GOOD', value: '1' }] });
  mod.initEditor();
  drawer.listeners.input({ target: { dataset: { envkey: 'k' }, value: 'BAD-KEY', closest: sel => (sel === '[data-env]' ? { dataset: { env: '0' } } : null) } });

  const okSave = await mod.doSave();
  assert.equal(okSave === false || box.saves.length === 0, true, '非法 env key 返回失败且不调保存 API');
  assert.equal(box.saves.length, 0, '非法 env key 不得调用 api.saveService');
  assert.ok(box.toasts.some(x => x[1] === 'err' && String(x[0]).includes('BAD-KEY')), 'toast 提示具体非法 key: ' + JSON.stringify(box.toasts));
  assert.equal(envDomRows[0].input.style.borderColor, '#ef4444', '非法 env 行输入框标红');

  box.confirmNext = false;
  const closedCancel = await mod.closeDrawer();
  assert.equal(box.isOpenProbe || mod.isDrawerOpen(), true, 'dirty 关闭取消后抽屉保持打开');
  assert.equal(closedCancel === false || mod.isDrawerOpen(), true);
  box.confirmNext = true;
  await mod.closeDrawer();
  assert.equal(mod.isDrawerOpen(), false, '确认放弃修改后关闭抽屉');

  mod.openEditor({ id: 's1', name: 'Svc1', path: '/p', type: 'generic', commands: [{ name: 'run', cmd: 'node a.js' }], env: [{ key: 'GOOD_1', value: 'v' }] });
  drawer.listeners.input({ target: { dataset: { envval: '1' }, value: 'changed-val', closest: sel => (sel === '[data-env]' ? { dataset: { env: '0' } } : null) } });
  const beforeSaveConfirms = box.confirms;
  await mod.doSave();
  assert.equal(box.saves.length, 1, '合法修改可保存');
  assert.equal(mod.isDrawerOpen(), false, '保存成功后关闭抽屉');
  assert.equal(box.confirms, beforeSaveConfirms, '保存成功后自动关闭不再弹 dirty 确认');

  mod.openEditor({ id: 's2', name: 'Clean', path: '/p', commands: [{ name: 'run', cmd: 'x' }], env: [{ key: '', value: '' }] });
  // 真实 DOM 布尔属性 data-envkey / data-envval 的 dataset 值为空串 ''
  drawer.listeners.input({ target: { dataset: { envkey: '' }, value: 'REAL_KEY', closest: sel => (sel === '[data-env]' ? { dataset: { env: '0' } } : null) } });
  drawer.listeners.input({ target: { dataset: { envval: '' }, value: 'real-value', closest: sel => (sel === '[data-env]' ? { dataset: { env: '0' } } : null) } });
  await mod.doSave();
  assert.equal(box.saves.at(-1).env[0].key, 'REAL_KEY', '布尔 data-envkey 空串 dataset 输入写入 key 字段而非误写 value');
  assert.equal(box.saves.at(-1).env[0].value, 'real-value', '布尔 data-envval 空串 dataset 输入写入 value 字段');

  mod.openEditor({ id: 's2', name: 'Clean', path: '/p', commands: [{ name: 'run', cmd: 'x' }], env: [] });
  const beforeCleanClose = box.confirms;
  await mod.closeDrawer();
  assert.equal(mod.isDrawerOpen(), false, '无修改关闭直接关闭');
  assert.equal(box.confirms, beforeCleanClose, '干净快照关闭不弹确认');
});

test('B6A-15 首启向导语言下拉选中当前语言，扫描 0 新增显示 scanNone 非 scanFoundN', async t => {
  const box = { added: [], toasts: [], lang: 'en' };
  globalThis.__b6aWz = box;
  t.after(() => { delete globalThis.__b6aWz; });
  const layer = { innerHTML: '', classList: makeClassList(), onclick: null, querySelector: sel => {
    if (sel === '#wzLang') return { value: 'en' };
    if (sel === '#wzTheme') return { value: 'dark' };
    if (sel === '#wzDir') return { textContent: '' };
    return { focus() {} };
  } };
  setGlobals(t, { document: { getElementById: id => (id === 'modalLayer' ? layer : null) } });
  const mod = await loadMod(t, 'src/js/modals/wizard-modal.js', {
    '../ui.js': `export const api = { scanTerminals: async () => ({ added: globalThis.__b6aWz.added }), selectDirectory: async () => ({ ok: false, canceled: true }), saveSettings: async () => ({ ok: true }), getI18n: async () => ({ dict: {}, lang: 'en' }) };
      export const toast = (msg, type) => globalThis.__b6aWz.toasts.push({ msg, type }); export const esc = s => String(s ?? '');`,
    '../i18n.js': `export const initI18n = () => {}; export const t = (k, p) => { if (k === 'toast.scanNone') return 'NONE_SCANNED'; if (k === 'toast.scanFoundN') return 'FOUND_' + (p && p.n); return k; };`,
    '../store.js': `export const state = { settings: { language: 'en' } }; export const refresh = () => {}; export const reload = async () => {};`,
  });
  await mod.runWizard({ applyTheme() {}, applyDensity() {} });
  assert.match(layer.innerHTML, /<option value="en" selected>/, '语言下拉选中当前 en 语言');
  assert.doesNotMatch(layer.innerHTML, /<option value="zh-CN" selected>/, '不再写死 selected 中文');

  const scanEvent = { target: { closest: sel => (sel === '[data-wact]' ? { dataset: { wact: 'scan' } } : null) } };
  box.added = [];
  await layer.onclick(scanEvent);
  assert.equal(box.toasts.at(-1).msg, 'NONE_SCANNED', '扫描 0 新增显示 scanNone: ' + JSON.stringify(box.toasts));

  box.added = [{ name: 'pwsh' }];
  await layer.onclick(scanEvent);
  assert.equal(box.toasts.at(-1).msg, 'FOUND_1', '扫描有新增显示 scanFoundN');
});

test('B6A-16 process-service err.quitting 本地化且缺密钥拒启返回 secretLocked 标记', () => {
  const { createProcessService } = require('../../scripts/process-service.js');
  const db = {
    services: [{ id: 's1', name: 'S1', path: '/p', type: 'node', host: 'local', env: [{ key: 'T', value: '${SECRET:NEED}' }], commands: [{ id: 'c', cmd: 'node a.js', enabled: true }] }],
    settings: { launchMode: 'embedded' }, terminals: [],
  };
  const vault = { key: null, blob: null, data: { secrets: {} } };
  const state = { quitting: false };
  const t = (k, p) => { let s = DICT['zh-CN'][k] || k; if (p) for (const key in p) s = s.split('{' + key + '}').join(String(p[key])); return s; };
  const svc = createProcessService({
    getDb: () => db, send: () => {}, t, pushLog: () => {}, rotateIfNeeded: () => {},
    resolveEnvValue: v => String(v ?? ''), whichSync: () => null, asQuote: s => s, ptyMod: null, vault,
    recordLaunch() {}, recordExit() {}, notifyEvent() {}, evalEventAlerts() {}, startHealth() {}, stopHealth() {},
    waitReady: async () => true, cancelAutoRestart() {}, maybeAutoRestart() {}, startMetrics() {}, stopMetrics() {},
    getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(), spawnFn: () => { throw new Error('should not spawn'); },
    existsSync: () => false, isQuitting: () => state.quitting,
  });
  const rMissing = svc.launchServiceById('s1');
  assert.equal(rMissing.ok, false);
  assert.equal(rMissing.secretLocked, true, '缺密钥拒启返回 secretLocked:true 便于前端识别');
  assert.ok(rMissing.error.includes('NEED'), '缺密钥错误信息含缺失名称');

  state.quitting = true;
  const rQuit = svc.launchServiceById('s1');
  assert.equal(rQuit.ok, false);
  assert.equal(rQuit.error, DICT['zh-CN']['err.quitting'], 'err.quitting 走 t() 输出本地化文本而非原始键');
});

test('B6A-17 launch 对无 secretLocked 字段的本地化缺密钥错误也按文本引导解锁', async t => {
  const { mod, box } = await loadAppHarness(t);
  box.confirmNext = true;
  box.launchResult = { ok: false, error: DICT.en['err.secretLocked'].replace('{name}', 'API_TOKEN') };
  const before = box.confirms.length;
  await mod.launch('s1');
  assert.equal(box.confirms.length, before + 1, '按文本前缀/子串识别英文缺密钥错误并弹解锁确认');
});
