/** RB10 聚焦修复回归测试：UC-020/021/074/003/077/078/079/103 + RB08 UI 接线（configRollback / cfgsvc-push） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 将 src/js 模块复制到临时 .mjs 并改写 import 为桩模块（沿用 B08 测试模式） */
async function importWithStubs(rel, stubs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb10-fe-'));
  let src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  let idx = 0;
  const extraCompStubs = {
    './components/lanSecurityPanel.js': `export function lanSecurityMarkup(){ return ''; }\nexport function hydrateLanSecurity(){ return Promise.resolve(); }\nexport async function runGenerateRecoveryCodes(){ return {ok:false}; }\nexport function clearShownRecoveryCodes(){}\nexport async function copyShownRecoveryCodes(){ return {ok:false}; }\nexport async function runRenameBioCred(){ return {ok:false}; }\nexport async function runDeleteBioCred(){ return {ok:false}; }`,
    '../components/lanSecurityPanel.js': `export function lanSecurityMarkup(){ return ''; }\nexport function hydrateLanSecurity(){ return Promise.resolve(); }`,
    './components/sloPanel.js': `export async function loadSloPanel(){ return null; }\nexport async function refreshSloDom(){ return null; }`,
  };
  const extrasOnly = Object.fromEntries(Object.entries(extraCompStubs).filter(([spec]) => !(spec in stubs) && src.includes(`from '${spec}'`)));
  /* 原 stubs 键序保持在前，避免改变调用方按 stubsLoaded 下标取桩的顺序 */
  const mergedStubs = Object.assign({}, stubs, extrasOnly);
  for (const [spec, content] of Object.entries(mergedStubs)) {

    const fileName = `stub-${idx++}.mjs`;
    src = src.split(`from '${spec}'`).join(`from './${fileName}'`);
    fs.writeFileSync(path.join(tmp, fileName), content, 'utf8');
  }
  const copyPath = path.join(tmp, path.basename(rel).replace(/\.js$/, '') + '-copy.mjs');
  fs.writeFileSync(copyPath, src, 'utf8');
  const mod = await import(pathToFileURL(copyPath).href);
  return { mod, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

/* ================= 1. UC-020 preload analysisGet + analysis-service handler ================= */

test('UC-020: preload analysisGet 直传字符串 serviceId，configRollback 透传参数对象', async () => {
  const electronPath = require.resolve('electron');
  const prevElectronCache = require.cache[electronPath];
  const prevPreloadCache = require.cache[require.resolve('../../preload.js')];
  const calls = [];
  let exposed = null;
  require.cache[electronPath] = {
    id: electronPath, filename: electronPath, loaded: true,
    exports: {
      contextBridge: { exposeInMainWorld: (k, obj) => { if (k === 'api') exposed = obj; } },
      ipcRenderer: {
        invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); },
        on() {}, removeListener() {},
      },
      webUtils: { getPathForFile: f => String(f || '') },
    },
  };
  delete require.cache[require.resolve('../../preload.js')];
  try {
    require('../../preload.js');
    assert.ok(exposed, 'contextBridge 暴露 api');
    await exposed.analysisGet('svc-123');
    assert.deepEqual(calls.at(-1), ['analysis:get', 'svc-123'], 'analysisGet 第二参必须为字符串 id 而非对象');
    await exposed.configRollback({ force: true });
    assert.deepEqual(calls.at(-1), ['config:rollback', { force: true }], 'configRollback 须透传 { force: true }');
    await exposed.configRollback();
    assert.equal(calls.at(-1)[0], 'config:rollback');
    assert.equal(calls.at(-1)[1], undefined, 'configRollback 无参调用传 undefined');
  } finally {
    delete require.cache[require.resolve('../../preload.js')];
    if (prevPreloadCache) require.cache[require.resolve('../../preload.js')] = prevPreloadCache;
    if (prevElectronCache) require.cache[electronPath] = prevElectronCache;
    else delete require.cache[electronPath];
  }
});

test('UC-020: analysis-service registerIpc analysis:get 同时兼容字符串与 { serviceId } 入参', () => {
  const { createAnalysisService } = require('../../scripts/analysis-service.js');
  const clusters = new Map([['k1', { count: 3, sample: 'boom' }]]);
  const svc = createAnalysisService({
    getDb: () => ({ services: [], settings: {} }),
    ensureClusters: id => (id === 'svc-1' ? clusters : new Map()),
    logBuf: new Map(), stripAnsi: s => String(s), redactText: s => String(s), sanitizeDeep: x => x,
    isValidServiceId: id => typeof id === 'string' && id === 'svc-1',
    t: k => k, resolveEnvValue: v => v, outboundOk: () => false, extractLsmAction: () => null,
    proposeAction: async () => ({}), send() {}, writeJsonAtomic: async () => {}, analysisDir: () => os.tmpdir(),
  });
  const handlers = {};
  svc.registerIpc((ch, fn) => { handlers[ch] = fn; });
  const r1 = handlers['analysis:get'](null, 'svc-1');
  assert.equal(r1.ok, true);
  assert.equal(r1.clusters.length, 1, '字符串 serviceId 查到聚类');
  const r2 = handlers['analysis:get'](null, { serviceId: 'svc-1' });
  assert.equal(r2.ok, true);
  assert.equal(r2.clusters.length, 1, '旧缓存页面 {serviceId} 对象入参也须查到聚类');
});

/* ================= 2. UC-021 / UC-074 logPanel 代次隔离与增量复用 ================= */

function makeFakeEl(tag) {
  let html = '';
  const el = {
    tagName: (tag || 'div').toUpperCase(), children: [],
    style: { cssText: '', height: '', display: '' }, dataset: {},
    textContent: '', value: '', scrollTop: 0, clientHeight: 200, scrollHeight: 1000, offsetHeight: 3800,
    isConnected: true, onscroll: null, firstElementChild: null, parentNode: null,
    _htmlWrites: 0, _adjWrites: 0, _adjAppendedChars: 0,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild(c) { if (c.parentNode && c.parentNode !== this) c.parentNode.removeChild(c); this.children.push(c); c.parentNode = this; return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    insertAdjacentHTML(pos, h) { el._adjWrites++; el._adjAppendedChars += String(h).length; html += String(h); },
    querySelector() { return makeFakeEl('div'); },
    querySelectorAll() { return []; },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute() { return null; },
  };
  Object.defineProperty(el, 'innerHTML', {
    configurable: true,
    get() { return html; },
    set(v) { html = String(v); el._htmlWrites++; },
  });
  return el;
}

function makeLogBodies() {
  const bodies = { 0: makeFakeEl('div'), 1: makeFakeEl('div') };
  for (const k of [0, 1]) {
    const b = bodies[k];
    let html = '';
    Object.defineProperty(b, 'innerHTML', {
      get() { return html; },
      set(v) { html = String(v); b._bodyHtmlWrites = (b._bodyHtmlWrites || 0) + 1; b.children = []; const vl = makeFakeEl('div'); vl.parentNode = b; b.firstElementChild = vl; b.children.push(vl); },
    });
    b.clientHeight = 20000;
  }
  return bodies;
}

function installFakeDom(bodies, fakeWorkerImpl) {
  const byId = new Map();
  const doc = {
    querySelector(sel) {
      const m = /\.log-body\[data-pane="(\d)"\]/.exec(String(sel));
      if (m) return bodies[Number(m[1])];
      return null;
    },
    querySelectorAll() { return []; },
    getElementById(id) { if (!byId.has(id)) byId.set(id, makeFakeEl('div')); return byId.get(id); },
    createElement(tag) { return makeFakeEl(tag); },
    documentElement: makeFakeEl('html'), body: makeFakeEl('body'), addEventListener() {}, removeEventListener() {},
  };
  const apiProxy = new Proxy({}, { get: () => (async () => []) });
  globalThis.document = doc;
  globalThis.window = { api: apiProxy };
  globalThis.location = { href: 'http://localhost/index.html' };
  globalThis.Worker = fakeWorkerImpl;
  return () => { delete globalThis.document; delete globalThis.window; delete globalThis.location; delete globalThis.Worker; };
}

const readVlText = body => (body.firstElementChild ? body.firstElementChild.children.map(c => c.innerHTML).join('|') : '');

test('UC-021: 分屏 pane0/pane1 各自独立 renderSeq，pane1 先回包不丢弃后回包的 pane0；同面板旧请求仍丢弃', async () => {
  const instances = [];
  class ControlledW {
    constructor() { this.sent = []; this.onmessage = null; instances.push(this); }
    postMessage(m) { this.sent.push(m); }
  }
  const bodies = makeLogBodies();
  const cleanup = installFakeDom(bodies, ControlledW);
  try {
    const storeMod = await import('../../src/js/store.js');
    const panelMod = await import('../../src/js/components/logPanel.js?rb10uc021=' + Date.now() + Math.random());
    const idA = 'svc-rb10-paneA', idB = 'svc-rb10-paneB';
    storeMod.state.logs[idA] = Array.from({ length: 500 }, (_, k) => ({ ts: 1000 + k, stream: 'stdout', text: 'ALOG-' + k }));
    storeMod.state.logs[idB] = Array.from({ length: 500 }, (_, k) => ({ ts: 5000 + k, stream: 'stdout', text: 'BLOG-' + k }));
    panelMod.setPaneTab(0, idA);
    panelMod.setPaneTab(1, idB);
    const w = instances[0];
    assert.ok(w, '大数据量走 worker 过滤通道');
    w.sent.length = 0;

    // pane0 与 pane1 并发进入 renderLogBody；pane1 先回包，pane0 后回包
    const p0 = panelMod.renderLogBody(0);
    const p1 = panelMod.renderLogBody(1);
    const filters = w.sent.filter(m => m.cmd === 'filter');
    assert.ok(filters.length >= 2, '两个面板都发起了异步过滤');
    const m0 = filters[0], m1 = filters[1];
    w.onmessage({ data: { id: m1.id, idxs: [10, 11] } });
    await p1;
    await sleep(20);
    w.onmessage({ data: { id: m0.id, idxs: [20, 21] } });
    await p0;
    await sleep(20);

    const text0 = readVlText(bodies[0]), text1 = readVlText(bodies[1]);
    assert.ok(text0.includes('ALOG-20'), 'pane0 晚于 pane1 完成也必须正常渲染（不被全局 seq 丢弃）：' + text0.slice(0, 120));
    assert.ok(text1.includes('BLOG-10'), 'pane1 正常渲染 BLOG 内容');

    // 同一面板乱序：旧请求后回包仍须被新请求丢弃
    w.sent.length = 0;
    const pa = panelMod.renderLogBody(0);
    const pb = panelMod.renderLogBody(0);
    const f2 = w.sent.filter(m => m.cmd === 'filter');
    const ma = f2[0], mb = f2[f2.length - 1];
    assert.notEqual(ma.id, mb.id);
    w.onmessage({ data: { id: mb.id, idxs: [30] } });
    await pb;
    await sleep(20);
    const afterNew = readVlText(bodies[0]);
    w.onmessage({ data: { id: ma.id, idxs: [40] } });
    await pa;
    await sleep(20);
    assert.equal(readVlText(bodies[0]), afterNew, '同面板迟到旧请求不得覆盖新渲染');
    assert.ok(afterNew.includes('ALOG-30') && !afterNew.includes('ALOG-40'));
  } finally { cleanup(); }
});

test('UC-074: 实时追加不整批重写容器 innerHTML，未变化页复用 DOM 且尾页增量追加新行', async () => {
  class AutoW {
    constructor() { this.onmessage = null; }
    postMessage(m) {
      setTimeout(() => {
        if (!this.onmessage) return;
        if (m.cmd === 'filter') this.onmessage({ data: { id: m.id, idxs: (m.entries || []).map((_, i) => i) } });
        else {
          const htmls = (m.lines || []).map(l => (l ? '<div class="log-line">' + String(l.text) + '</div>' : ''));
          this.onmessage({ data: { id: m.id, htmls } });
        }
      }, 2);
    }
  }
  const bodies = makeLogBodies();
  const cleanup = installFakeDom(bodies, AutoW);
  try {
    const storeMod = await import('../../src/js/store.js');
    const panelMod = await import('../../src/js/components/logPanel.js?rb10uc074=' + Date.now() + Math.random());
    const tabId = 'svc-rb10-append';
    storeMod.state.logs[tabId] = Array.from({ length: 450 }, (_, k) => ({ ts: 10000 + k, stream: 'stdout', text: 'INITROW-' + k }));
    panelMod.setPaneTab(0, tabId);
    await panelMod.renderLogBody(0);
    await sleep(30);

    const body = bodies[0];
    const vlBefore = body.firstElementChild;
    assert.ok(vlBefore && vlBefore.children.length >= 2, '初始挂载多个虚拟子页（实际 ' + (vlBefore && vlBefore.children.length) + '）');
    const page0El = vlBefore.children[0];
    const bodyHtmlWritesBefore = body._bodyHtmlWrites || 0;
    const page0HtmlWritesBefore = page0El._htmlWrites;

    // 通过真实实时追加入口 appendLogEntries 触发 250ms 防抖刷新
    panelMod.appendLogEntries(tabId, Array.from({ length: 20 }, (_, k) => ({ ts: 20000 + k, stream: 'stdout', text: 'APPENDNEW-' + k })));
    await sleep(360);

    assert.equal(body.firstElementChild, vlBefore, '实时追加不得重建 vlist 容器（body.innerHTML 被重写）');
    assert.equal(body._bodyHtmlWrites || 0, bodyHtmlWritesBefore, '实时追加不应再写 body.innerHTML');
    const page0After = Array.from(vlBefore.children).find(el => el.children.length === 0 || el === page0El);
    assert.ok(vlBefore.children.includes(page0El), '未变化的首个子页 DOM 节点须保留复用');
    assert.equal(page0El._htmlWrites, page0HtmlWritesBefore, '未变化子页不得重新写 innerHTML');
    void page0After;
    const allHtml = vlBefore.children.map(c => c.innerHTML).join('|');
    assert.ok(allHtml.includes('APPENDNEW-0') && allHtml.includes('APPENDNEW-19'), '追加的新日志必须出现在 DOM 中');
  } finally { cleanup(); }
});

/* ================= 3. RB08 UI 接线：configRollback 与 cfgsvc-push ================= */

test('RB08 UI: config-rollback 检测 needsConfirm 走确认弹窗并 force 重试，失败兜底文案非 undefined', async () => {
  const gkey = '__rb10CfgBox';
  const stubs2 = {
    './ui.js': `export const box = globalThis.${gkey};
export const api = new Proxy({}, { get: (_, k) => (...a) => box.api[k](...a) });
export const toast = (...a) => { box.toasts.push(a); };
export const confirmDialog = async (opts) => { box.confirmCalls.push(opts); return box.confirms.length ? box.confirms.shift() : true; };
export const promptDialog = async () => null;
export const esc = s => String(s ?? '');`,
    './i18n.js': `export const t = (k, p) => p ? k + ':' + JSON.stringify(p) : k;`,
    './store.js': `export const reload = async () => { globalThis.${gkey}.reloaded = (globalThis.${gkey}.reloaded || 0) + 1; };`,
    './app-lib.js': `export const renderPreview = () => '';`,
    './app-tools.js': `export const installPluginFlow = async () => {};`,
  };
  globalThis[gkey] = { api: {}, toasts: [], confirms: [], confirmCalls: [] };
  const { mod: mod2, cleanup: cleanup2 } = await importWithStubs('src/js/app-actions-config.js', stubs2);
  try {
    const box = globalThis[gkey];
    const h = mod2.createConfigActions({ modals: {} });
    const calls = [];
    // A: needsConfirm -> 确认 -> force 成功
    box.toasts.length = 0; box.confirmCalls.length = 0; box.confirms = [true, true];
    box.api.configRollback = async (p) => { calls.push(p); return calls.length === 1 ? { ok: false, needsConfirm: true, conflicts: ['services:a', 'services:b'] } : { ok: true }; };
    await h['config-rollback']({});
    assert.equal(calls.length, 2, 'needsConfirm 后须二次调用 configRollback');
    assert.deepEqual(calls[1], { force: true }, '二次调用须传 { force: true }');
    assert.ok(box.confirmCalls.length >= 2, '须再次调用 confirmDialog 提示冲突覆盖');
    assert.ok(box.toasts.some(x => x[1] === 'ok'), 'force 成功提示成功');

    // B: needsConfirm -> 用户取消 -> 不 force
    calls.length = 0; box.toasts.length = 0; box.confirmCalls.length = 0; box.confirms = [true, false];
    await h['config-rollback']({});
    assert.equal(calls.length, 1, '用户在冲突确认弹窗取消时不得 force 回滚');

    // C: force 后仍失败且 error 为空 -> toast 文案不得 undefined
    calls.length = 0; box.toasts.length = 0; box.confirms = [true, true];
    box.api.configRollback = async (p) => { calls.push(p); return { ok: false, needsConfirm: calls.length === 1 }; };
    await h['config-rollback']({});
    const lastErr = box.toasts.at(-1);
    assert.ok(lastErr && lastErr[1] === 'err', '失败须弹 err toast');
    assert.equal(typeof lastErr[0], 'string', 'toast 首参必须是字符串而非 undefined');
    assert.ok(lastErr[0].length > 0 && !lastErr[0].includes('undefined'), '兜底错误文案非空且非 undefined 拼接');

    // D: r.error 非空直接展示 r.error
    box.toasts.length = 0; box.confirms = [true];
    box.api.configRollback = async () => ({ ok: false, error: 'cf.noRollback' });
    await h['config-rollback']({});
    assert.ok(box.toasts.some(x => x[0] === 'cf.noRollback' && x[1] === 'err'));
  } finally { cleanup2(); delete globalThis[gkey]; }
});

test('RB08 UI: cfgsvc-push 在 r.pending 时提示提案待审批，applied/普通成功提示 cf.pushed', async () => {
  const gkey = '__rb10OpsBox';
  const stubs = {
    './ui.js': `export const box = globalThis.${gkey};
export const api = new Proxy({}, { get: (_, k) => (...a) => box.api[k](...a) });
export const toast = (...a) => { box.toasts.push(a); };
export const confirmDialog = async () => true;
export const promptDialog = async () => null;`,
    './i18n.js': `export const t = (k, p) => p ? k + ':' + JSON.stringify(p) : k;`,
    './store.js': `export const state = { settings: {} }; export const reload = async () => {};`,
    './app-tools.js': `export const showMarketList = async () => {}; export const exportAlertsCsv = async () => {}; export const exportAlertsPng = async () => {};`,
  };
  globalThis[gkey] = { api: {}, toasts: [] };
  const { mod, cleanup } = await importWithStubs('src/js/app-actions-ops.js', stubs);
  try {
    const box = globalThis[gkey];
    const h = mod.createOpsActions({ renderContent() {}, modals: {} });

    box.toasts.length = 0;
    box.api.cfgsvcPush = async () => ({ ok: true, pending: true, proposalId: 42 });
    await h['cfgsvc-push']({});
    assert.equal(box.toasts.length, 1);
    assert.equal(box.toasts[0][1], 'ok');
    assert.notEqual(box.toasts[0][0], 'cf.pushed', 'pending 提案不得提示为已直接推送生效');
    assert.ok(box.toasts[0][0].startsWith('cfgsv.proposed'), 'pending 提示复用提案已提交待审批文案');

    box.toasts.length = 0;
    box.api.cfgsvcPush = async () => ({ ok: true, applied: true });
    await h['cfgsvc-push']({});
    assert.equal(box.toasts[0][0], 'cf.pushed');

    box.toasts.length = 0;
    box.api.cfgsvcPush = async () => ({ ok: false, error: 'HTTP 403' });
    await h['cfgsvc-push']({});
    assert.equal(box.toasts[0][0], 'HTTP 403');
    assert.equal(box.toasts[0][1], 'err');
  } finally { cleanup(); delete globalThis[gkey]; }
});

/* ================= 4. UC-003 export-release 祖先目录删除防护 ================= */

test('UC-003: exportRelease / writeReleaseTree 拒绝仓库祖先目录（不删哨兵），正常外部目录导出成功', () => {
  const { exportRelease, writeReleaseTree } = require('../../scripts/export-release.js');
  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb10-expA-'));
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb10-expB-'));
  try {
    // 自建隔离沙箱：tmpB/outer/sentinel.txt 与 tmpB/outer/fake-repo/inner.txt
    const outer = path.join(tmpB, 'outer');
    const fakeRepo = path.join(outer, 'fake-repo');
    fs.mkdirSync(fakeRepo, { recursive: true });
    fs.writeFileSync(path.join(outer, 'sentinel.txt'), 'SENTINEL-KEEP');
    fs.writeFileSync(path.join(fakeRepo, 'inner.txt'), 'REPO-INNER-KEEP');

    // 祖先目录：outer 是 fakeRepo 的父目录，绝不能被 rmSync
    assert.throws(() => exportRelease({ repoRoot: fakeRepo, outDir: outer }), /仓库根目录/);
    assert.equal(fs.readFileSync(path.join(outer, 'sentinel.txt'), 'utf8'), 'SENTINEL-KEEP');
    assert.equal(fs.readFileSync(path.join(fakeRepo, 'inner.txt'), 'utf8'), 'REPO-INNER-KEEP');

    // 更上层祖先（含临时根）：tmpB 包含 outer
    assert.throws(() => exportRelease({ repoRoot: fakeRepo, outDir: tmpB }), /仓库根目录/);
    assert.ok(fs.existsSync(path.join(outer, 'sentinel.txt')));

    // 相等目录
    assert.throws(() => exportRelease({ repoRoot: fakeRepo, outDir: fakeRepo }), /仓库根目录/);

    // 直接调用 writeReleaseTree（第三参传仓库根）也不得绕过祖先防护
    assert.throws(() => writeReleaseTree(new Map([['x.txt', Buffer.from('x')]]), outer, fakeRepo), /仓库根目录/);
    assert.ok(fs.existsSync(path.join(outer, 'sentinel.txt')), 'writeReleaseTree 也不得删除祖先目录哨兵');

    // outDir 位于仓库内部子目录：拒绝以免污染源码仓库（所有既有测试均在 os.tmpdir() 仓库外）
    assert.throws(() => exportRelease({ repoRoot: fakeRepo, outDir: path.join(fakeRepo, 'dist-out') }), /仓库根目录/);

    // 正常仓库外独立目录导出仍成功（真实仓库做源、全新外部临时 outDir）
    const realOut = path.join(tmpA, 'release-out');
    const r = exportRelease({ repoRoot: ROOT, outDir: realOut });
    assert.ok(r.count > 0 && fs.existsSync(path.join(realOut, 'package.json')));
    assert.deepEqual(Object.keys(r.manifest).sort(), [...r.files].sort());
  } finally {
    try { fs.rmSync(tmpA, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpB, { recursive: true, force: true }); } catch {}
  }
});

/* ================= 5. UC-077 / UC-078 迁移导入 win-service 与 compose ================= */

test('UC-077: win-service 导入项 cwd 非空（os.homedir()），经子进程模拟 sc 输出验证且不触发真实 sc.exe', () => {
  const script = path.join(ROOT, 'scripts', 'migrate-parse.js');
  const driver = `
    const cp = require('child_process');
    let realSpawn = 0;
    cp.spawnSync = function(cmd, args) {
      if (String(cmd).toLowerCase().startsWith('sc')) return { status: 0, stdout: 'SERVICE_NAME: ' + args[1] + '\\n        BINARY_PATH_NAME   : C:\\\\demo\\\\agent.exe --run\\n' };
      realSpawn++; return { status: 1, stdout: '' };
    };
    process.argv = [process.execPath, ${JSON.stringify(script)}, 'win-service', 'svcOne,svcTwo'];
    require(${JSON.stringify(script)});
  `;
  const r = cp.spawnSync(process.execPath, ['-e', driver], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(r.status, 0, '子进程正常退出：' + r.stderr);
  const parsed = JSON.parse(r.stdout.trim());
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.items.length, 2, '两个 Windows 服务都进入输出（未被 cwd null 提前过滤）');
  for (const it of parsed.items) {
    assert.equal(typeof it.cwd, 'string', 'win-service cwd 必须为非空字符串');
    assert.ok(it.cwd.length > 0);
    assert.ok(it.cmd.includes('agent.exe'));
  }
});

test('UC-078: compose 解析保留服务 key、宿主机 cwd 与宿主机端口，docker compose 命令针对服务 key', () => {
  const { parseComposeText } = require('../../scripts/migrate-lib.js');
  const yaml = [
    'services:',
    '  web:',
    '    container_name: my-custom-container',
    '    working_dir: /app',
    '    ports:',
    '      - "127.0.0.1:8080:80"',
    '  api:',
    '    ports:',
    '      - "9000:90"',
    '  metrics:',
    '    ports:',
    '      - "9100"',
  ].join('\n');
  const hostDir = path.join(os.tmpdir(), 'compose-proj');
  const items = parseComposeText(yaml, hostDir);
  const web = items.find(i => i.composeService === 'web' || i.name === 'web');
  assert.ok(web, '找到 web 服务项');
  assert.equal(web.composeService || web.name, 'web', 'composeService 保留 YAML 顶层服务 key');
  assert.equal(web.cwd, hostDir, '宿主机 cwd 必须是宿主机 compose 项目目录 dir，不能是容器内 /app');
  assert.notEqual(web.cwd, '/app');
  assert.equal(web.port, 8080, '"127.0.0.1:8080:80" 须识别宿主机端口 8080');
  assert.equal(items.find(i => (i.composeService || i.name) === 'api').port, 9000, '"9000:90" 识别 9000');
  assert.equal(items.find(i => (i.composeService || i.name) === 'metrics').port, 9100, '"9100" 识别 9100');

  // 跑真实 migrate-parse.js compose 分支（无 sc 调用）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb10-compose-'));
  try {
    const yml = path.join(tmp, 'docker-compose.yml');
    fs.writeFileSync(yml, yaml, 'utf8');
    const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'migrate-parse.js'), 'compose', yml], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.equal(out.ok, true);
    const w = out.items.find(i => i.cwd === tmp);
    assert.ok(w && w.name && w.cmd.includes('docker compose up -d web'), '命令目标必须是 compose 服务 key web：' + JSON.stringify(out.items));
    assert.ok(!out.items.some(i => /up -d\s+my-custom-container/.test(i.cmd)), '命令目标不得误用 container_name');
    assert.equal(w.port, 8080);
    assert.ok(out.items.every(i => i.cwd === tmp), '所有 compose 导入项 cwd 都是宿主机 compose 项目目录');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

/* ================= 6. UC-079 tauri-migrate 目标目录与 vault.lsm ================= */

test('UC-079: tauri-migrate 写入显式 --dest-dir 与 Rust app_data_dir 规则目录，复制 vault.lsm 且如实报告', () => {
  const script = path.join(ROOT, 'scripts', 'tauri-migrate.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb10-tmig-'));
  try {
    const srcDir = path.join(tmp, 'src-data');
    fs.mkdirSync(path.join(srcDir, 'icons'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'data.json'), JSON.stringify({ services: [{ id: 's1' }], terminals: [], profiles: [], workspaces: [] }));
    fs.writeFileSync(path.join(srcDir, 'vault.lsm'), Buffer.from('VAULT-Lsm-Bytes-01'));
    fs.writeFileSync(path.join(srcDir, 'icons', 'a.png'), Buffer.from([137, 80, 78]));

    const targetDir = path.join(tmp, 'tauri-proj');
    fs.mkdirSync(path.join(targetDir, 'src-tauri'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'src-tauri', 'tauri.conf.json'), JSON.stringify({ identifier: 'com.rb10.testapp' }));

    // 1) 显式 --dest-dir 优先
    const explicitDest = path.join(tmp, 'explicit-dest');
    const r1 = cp.spawnSync(process.execPath, [script, targetDir, '--data', path.join(srcDir, 'data.json'), '--dest-dir', explicitDest], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.equal(r1.status, 0, '脚本退出码 0：' + r1.stderr + '\n' + r1.stdout);
    assert.ok(fs.existsSync(path.join(explicitDest, 'data.json')), 'data.json 写入显式 dest-dir');
    assert.ok(fs.existsSync(path.join(explicitDest, 'vault.lsm')), 'vault.lsm 被一并复制');
    assert.equal(fs.readFileSync(path.join(explicitDest, 'vault.lsm'), 'utf8'), 'VAULT-Lsm-Bytes-01');
    assert.ok(fs.existsSync(path.join(explicitDest, 'icons', 'a.png')));
    assert.ok(!fs.existsSync(path.join(targetDir, 'app-data', 'data.json')), '不再硬编码写 <target>/app-data');
    assert.ok(!r1.stdout.includes('数据无需再迁移'), '输出不得笼统宣称无需再迁移');

    // 2) 未传 --dest-dir：按 Rust app.path().app_data_dir()（OS data 目录 + tauri.conf.json identifier）计算
    let env2 = Object.assign({}, process.env), expectedBase;
    if (process.platform === 'win32') {
      env2.APPDATA = path.join(tmp, 'fake-roaming-appdata');
      expectedBase = env2.APPDATA;
    } else if (process.platform === 'darwin') {
      env2.HOME = path.join(tmp, 'fake-home');
      expectedBase = path.join(env2.HOME, 'Library', 'Application Support');
    } else {
      env2.XDG_DATA_HOME = path.join(tmp, 'fake-xdg-data');
      expectedBase = env2.XDG_DATA_HOME;
    }
    const r2 = cp.spawnSync(process.execPath, [script, targetDir, '--data', path.join(srcDir, 'data.json')], { encoding: 'utf8', env: env2, windowsHide: true, timeout: 20000 });
    assert.equal(r2.status, 0, r2.stderr + '\n' + r2.stdout);
    const expectedDir = path.join(expectedBase, 'com.rb10.testapp');
    assert.ok(fs.existsSync(path.join(expectedDir, 'data.json')), 'data.json 写入 identifier 对应系统数据目录：' + expectedDir);
    assert.ok(fs.existsSync(path.join(expectedDir, 'vault.lsm')), 'vault.lsm 也写入该真实数据目录');
    const reportFile = path.join(expectedDir, 'MIGRATION-REPORT.md');
    assert.ok(fs.existsSync(reportFile), '报告生成在目标数据目录');
    const repText = fs.readFileSync(reportFile, 'utf8');
    assert.ok(repText.includes('vault.lsm') && repText.includes(expectedDir), '报告如实列出复制清单与目标目录');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

/* ================= 7. UC-103 depgraph layout Map 复用 ================= */

test('UC-103: depgraph layout 用 Map 索引替代重复线性 find 且布局输出与原算法一致', async () => {
  const stubs = {
    '../store.js': `export const state = {}; export const isRunning = () => false; export const reload = async () => {};`,
    '../ui.js': `export const api = {}; export const esc = s => String(s); export const toast = () => {}; export const confirmDialog = async () => false; export const TYPE_META = {}; export const typeLabel = k => k;`,
    '../i18n.js': `export const t = k => k;`,
    '../components/logPanel.js': `export const openLogPanel = () => {};`,
  };
  const { mod, cleanup } = await importWithStubs('src/js/views/depgraph.js', stubs);
  try {
    assert.equal(typeof mod.layout, 'function', 'depgraph 须导出 layout 供纯函数验证');
    const services = [];
    for (let i = 0; i < 40; i++) {
      services.push({ id: 'n' + i, name: 'svc' + i, dependsOn: i === 0 ? [] : ['n' + Math.max(0, i - 3), 'n' + Math.floor(i / 2)].filter((v, j, a) => a.indexOf(v) === j && v !== 'n' + i), ...(i % 7 === 0 ? { graph: { x: 123 + i, y: 456 + i } } : {}) });
    }
    // 原参考算法（线性 find）
    const refOrder = [];
    {
      const seen = new Map();
      const visit = id => { if (seen.get(id) === 2) return; seen.set(id, 1); const s = services.find(x => x.id === id); for (const d of (s && s.dependsOn) || []) if (services.some(x => x.id === d)) visit(d); seen.set(id, 2); refOrder.push(id); };
      for (const s of services) visit(s.id);
    }
    const refLevel = new Map();
    for (const id of refOrder) { const s = services.find(x => x.id === id); let lv = 0; for (const d of (s.dependsOn || [])) if (refLevel.has(d)) lv = Math.max(lv, refLevel.get(d) + 1); refLevel.set(id, lv); }
    const refPer = new Map();
    for (const id of refOrder) { const lv = refLevel.get(id); if (!refPer.has(lv)) refPer.set(lv, []); refPer.get(lv).push(id); }
    const expected = [];
    for (const [lv, ids] of [...refPer.entries()].sort((a, b) => a[0] - b[0])) ids.forEach((id, i) => { const svc = services.find(s => s.id === id); expected.push({ svc, x: svc.graph ? svc.graph.x : 60 + lv * 240, y: svc.graph ? svc.graph.y : 60 + i * 108 }); });

    // 禁止线性 .find：重写数组实例的 find 抛错
    const guarded = services.slice();
    guarded.find = () => { throw new Error('layout 不得对 services 使用线性 find'); };
    const got = mod.layout(guarded);
    assert.deepEqual(got, expected, '布局坐标/层级与参考实现完全一致');
  } finally { cleanup(); }
});
