/** [N169] 更新中心前端组件测试：纯视图模型契约 + DOM 四态按钮/悬停卡/详情/进度/ready 弹窗交互与防 XSS */
const { test } = require('node:test');
const assert = require('node:assert/strict');

/* ---------------- 最小浏览器全局桩（供 ../ui.js 顶层 import 安全执行） ---------------- */
globalThis.window = globalThis.window || { api: {}, addEventListener() {}, removeEventListener() {} };
globalThis.location = globalThis.location || { href: 'http://localhost/index.html' };
globalThis.localStorage = globalThis.localStorage || { getItem: () => null, setItem() {}, removeItem() {} };

/* ---------------- 轻量 DOM 桩（支持 textContent 覆盖语义、事件派发、data-action/class 选择器） ---------------- */
class FakeClassList {
  constructor(el) { this.el = el; }
  _sync() { return new Set(String(this.el.className || '').split(/\s+/).filter(Boolean)); }
  add(...cs) { const s = this._sync(); for (const c of cs) s.add(c); this.el.className = [...s].join(' '); }
  remove(...cs) { const s = this._sync(); for (const c of cs) s.delete(c); this.el.className = [...s].join(' '); }
  contains(c) { return this._sync().has(c); }
}
class FakeElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = []; this.parentNode = null;
    this._text = ''; this.className = ''; this.classList = new FakeClassList(this);
    this.style = {}; this.dataset = {}; this.attrs = {};
    this.listeners = {}; this.hidden = false; this.checked = false; this.disabled = false; this.value = '';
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
  dispatch(ev, extra = {}) {
    const e = Object.assign({ type: ev, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} }, extra);
    for (const fn of [...(this.listeners[ev] || [])]) fn(e);
  }
  click() { if (!this.disabled) this.dispatch('click'); }
  getBoundingClientRect() { return { left: 16, top: 24, right: 70, bottom: 52, width: 54, height: 28 }; }
  contains(node) {
    let cur = node;
    while (cur) { if (cur === this) return true; cur = cur.parentNode; }
    return false;
  }
  findAll(pred, out = []) {
    for (const c of this.children) {
      if (pred(c)) out.push(c);
      c.findAll(pred, out);
    }
    return out;
  }
}
function findByAction(root, action) {
  return root.findAll(el => el.attrs['data-action'] === action)[0] || null;
}
function allActions(root) {
  return root.findAll(el => !!el.attrs['data-action']).map(el => el.attrs['data-action']);
}
function makeDoc() {
  const body = new FakeElement('body');
  const slot = new FakeElement('div');
  slot.attrs.id = 'brandUpdate';
  body.appendChild(slot);
  return {
    body, slot,
    createElement: tag => new FakeElement(tag),
    getElementById: id => (id === 'brandUpdate' ? slot : null),
    addEventListener() {}, removeEventListener() {},
  };
}

function baseSnap(patch = {}) {
  return Object.assign({
    state: 'available', revision: 1, badgeVisible: true, currentVersion: '4.2.0', version: '4.2.1',
    publishedAt: '2026-12-14T08:00:00Z', dateText: 'December 14, 2026',
    notesTitle: 'Release Notes', notesSections: [{ title: 'New Features', items: ['Conversation actions now support undo and redo', 'A reminder card is shown'] }],
    htmlUrl: 'https://example.com/rel', repoUrl: 'https://example.com/repo',
    packagePath: null, sha256Verified: false, progress: null, error: null, lastNotice: null,
    autoDownload: false, mode: 'portable',
  }, patch);
}

function mkEnv(initialSnap = baseSnap()) {
  const doc = makeDoc();
  const calls = { api: [], toasts: [] };
  let curSnap = initialSnap;
  const listeners = new Set();
  const api = {
    centerGetUpdate: async () => { calls.api.push(['get']); return curSnap; },
    centerCheckUpdate: async p => { calls.api.push(['check', p]); return curSnap; },
    centerDownloadUpdate: async () => { calls.api.push(['download']); return { ok: true, started: true }; },
    centerCancelUpdate: async () => { calls.api.push(['cancel']); return { ok: true }; },
    centerActionUpdate: async p => { calls.api.push(['action', p]); return { ok: true, snapshot: curSnap }; },
    openUrl: async u => { calls.api.push(['openUrl', u]); return { ok: true }; },
    onUpdate: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const win = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  const emit = (payload, setCur = true) => { if (setCur && payload && payload.snapshot) curSnap = payload.snapshot; for (const fn of [...listeners]) fn(payload); };
  return { doc, win, api, calls, emit, toastFn: (m, t, ms) => calls.toasts.push({ m, t, ms }) };
}

async function loadMod() {
  return import('../../src/js/components/updateCenter.js');
}

/* ---------------- 纯模型测试 ---------------- */
test('N169 badgeDescriptor：仅检测到更新/下载中/就绪显示，正常状态一律隐藏；下载完成恢复 Update 胶囊', async () => {
  const m = await loadMod();
  assert.deepEqual(m.badgeDescriptor(baseSnap({ state: 'idle', badgeVisible: false })), { kind: 'none', label: '' });
  assert.deepEqual(m.badgeDescriptor(baseSnap({ state: 'checking', badgeVisible: false })), { kind: 'none', label: '' });
  assert.deepEqual(m.badgeDescriptor(baseSnap({ state: 'available', badgeVisible: true })), { kind: 'pill', label: 'Update' });
  assert.deepEqual(m.badgeDescriptor(baseSnap({ state: 'downloading', badgeVisible: true })), { kind: 'spinner', label: '' });
  assert.deepEqual(m.badgeDescriptor(baseSnap({ state: 'ready', badgeVisible: true })), { kind: 'pill', label: 'Update' });
  assert.deepEqual(m.badgeDescriptor(baseSnap({ state: 'available', badgeVisible: false })), { kind: 'none', label: '' });
});

test('N169 视图模型：悬停 notes 卡片与三种弹窗的标题/日期/复选框/按钮英文文案精确匹配参考图', async () => {
  const m = await loadMod();
  const s = baseSnap();
  const hov = m.hoverCardModel(s);
  assert.equal(hov.title, 'v4.2.1 Release Notes');
  assert.equal(hov.dateText, 'December 14, 2026');
  assert.equal(hov.sections[0].title, 'New Features');
  assert.equal(hov.sections[0].items.length, 2);

  const det = m.dialogModel(s, 'details');
  assert.equal(det.headingLabel, 'New version');
  assert.equal(det.versionText, 'v4.2.1');
  assert.equal(det.autoLabel, 'Automatically download and install updates next time');
  assert.equal(det.showCheckbox, true);
  assert.deepEqual(det.leftButtons.map(b => b.label), ['GitHub', 'Skip this version']);
  assert.deepEqual(det.rightButtons.map(b => b.label), ['Later', 'Download update']);
  assert.equal(det.rightButtons[1].primary, true);

  const prog = m.dialogModel(baseSnap({ state: 'downloading', progress: { label: '45.0MB / 227.8MB', percent: 20, receivedBytes: 1, totalBytes: 5 } }), 'progress');
  assert.equal(prog.headingLabel, 'Downloading');
  assert.equal(prog.versionText, 'v4.2.1');
  assert.equal(prog.progressTitle, 'Download progress');
  assert.equal(prog.progressLabel, '45.0MB / 227.8MB');
  assert.equal(prog.percent, 20);
  assert.deepEqual(prog.rightButtons.map(b => b.label), ['Download in background', 'Cancel download']);

  const rdy = m.dialogModel(baseSnap({ state: 'ready' }), 'ready');
  assert.equal(rdy.plainTitle, 'v4.2.1 is ready');
  assert.deepEqual(rdy.rightButtons.map(b => b.label), ['Later', 'Restart to update']);
  assert.equal(rdy.rightButtons[1].primary, true);
});

test('N169 弹窗流转纯规则：下载完成自动弹 ready、取消回详情、Skip/idle 关闭、后台下载不强行弹进度', async () => {
  const m = await loadMod();
  assert.equal(m.nextModalView('progress', 'downloading', baseSnap({ state: 'ready' }), 'state'), 'ready');
  assert.equal(m.nextModalView('progress', 'downloading', baseSnap({ state: 'available' }), 'state'), 'details');
  assert.equal(m.nextModalView('details', 'available', baseSnap({ state: 'idle', badgeVisible: false }), 'state'), null);
  assert.equal(m.nextModalView(null, 'available', baseSnap({ state: 'downloading' }), 'state'), null, '后台下载新进度不得强行弹出进度窗');
  assert.equal(m.nextModalView(null, 'idle', baseSnap({ state: 'available' }), 'manual'), 'details');
  assert.equal(m.nextModalView('ready', 'ready', baseSnap({ state: 'ready' }), 'state'), 'ready');
});

/* ---------------- DOM 交互链路测试 ---------------- */
test('N169 DOM 全链路：胶囊→悬停防 XSS 卡片→详情弹窗（GitHub/openUrl/勾选自动下载）→下载进度→后台/恢复→ready→Restart', async () => {
  const m = await loadMod();
  const env = mkEnv(baseSnap({ state: 'idle', badgeVisible: false }));
  const ctrl = m.initUpdateCenter({ doc: env.doc, win: env.win, api: env.api, toastFn: env.toastFn });
  await ctrl.ready;
  try {
    const slot = env.doc.slot;
    assert.equal(ctrl.getSnapshot().state, 'idle');
    assert.equal(slot.children.length, 0, '正常无更新时左上不显示按钮');

    // 推送 available -> 显示 Update 胶囊
    env.emit({ event: 'hub-state', snapshot: baseSnap() });
    const pill = slot.findAll(e => e.getAttribute('data-role') === 'update-pill')[0];
    assert.ok(pill, '检测到更新后必须出现胶囊');
    assert.equal(pill.textContent, 'Update');

    // 悬停卡：正常展示 notes，且恶意 HTML 仅以文本呈现不生成 IMG 元素
    pill.dispatch('mouseenter');
    const hoverRoot = env.doc.body.findAll(e => (e.className || '').includes('uc-hover-card'))[0];
    assert.ok(hoverRoot, '悬停出现 Release Notes 卡片');
    assert.ok(hoverRoot.textContent.includes('v4.2.1 Release Notes'));
    assert.ok(hoverRoot.textContent.includes('New Features'));

    const xssText = '<img src=x onerror="window.__xss=1">';
    env.emit({ event: 'hub-state', snapshot: baseSnap({ notesSections: [{ title: 'Security', items: [xssText] }] }) });
    const hoverRoot2 = env.doc.body.findAll(e => (e.className || '').includes('uc-hover-card'))[0];
    assert.equal(hoverRoot2.findAll(e => e.tagName === 'IMG').length, 0, '禁止生成 HTML 标签（防 XSS）');
    assert.ok(hoverRoot2.textContent.includes(xssText), '恶意文本必须原样按 textContent 展示');

    // 点击胶囊打开详情弹窗（悬停卡关闭）
    env.emit({ event: 'hub-state', snapshot: baseSnap() });
    pill.click();
    const dialog = env.doc.body.findAll(e => e.attrs.role === 'dialog' && !e.parentNode.hidden)[0];
    assert.ok(dialog, '点击胶囊打开详情弹窗');
    assert.equal(dialog.getAttribute('data-mode'), 'details');
    assert.ok(dialog.textContent.includes('New version'));
    assert.ok(dialog.textContent.includes('Automatically download and install updates next time'));
    assert.deepEqual(allActions(dialog).filter(a => !['minimize', 'close'].includes(a)), ['github', 'skip', 'later', 'download']);
    const brandTile = dialog.findAll(e => (e.className || '').includes('uc-brand-tile'))[0];
    const brandImg = brandTile && brandTile.findAll(e => e.tagName === 'IMG')[0];
    assert.ok(brandImg && brandImg.attrs.src === './assets/brand/logo-mark.svg', '弹窗品牌方块与左上角一致使用 logo-mark.svg');

    findByAction(dialog, 'github').click();
    assert.ok(env.calls.api.some(c => c[0] === 'openUrl' && c[1] === 'https://example.com/repo'), 'GitHub 按钮经 openUrl 打开配置仓库 URL');

    const cb = dialog.findAll(e => e.tagName === 'INPUT' && e.attrs.type === 'checkbox')[0];
    cb.checked = true;
    cb.dispatch('change');
    assert.ok(env.calls.api.some(c => c[0] === 'action' && c[1] && c[1].action === 'setAuto' && c[1].value === true));

    findByAction(dialog, 'download').click();
    assert.ok(env.calls.api.some(c => c[0] === 'download'), 'Download update 触发 centerDownloadUpdate');

    // 下载进度状态
    const pSnap = baseSnap({ state: 'downloading', progress: { label: '45.0MB / 227.8MB', percent: 20, receivedBytes: 45, totalBytes: 228, indeterminate: false } });
    env.emit({ event: 'hub-state', snapshot: pSnap });
    assert.equal(slot.findAll(e => e.getAttribute('data-role') === 'update-spinner').length, 1, '下载中左上变为圆形 spinner 徽章');
    assert.equal(slot.findAll(e => e.getAttribute('data-role') === 'update-pill').length, 0);
    const progDialog = env.doc.body.findAll(e => e.attrs.role === 'dialog' && !e.parentNode.hidden)[0];
    assert.equal(progDialog.getAttribute('data-mode'), 'progress');
    assert.ok(progDialog.textContent.includes('45.0MB / 227.8MB'));
    const fill = progDialog.findAll(e => (e.className || '').includes('uc-progress-fill'))[0];
    assert.equal(fill.style.width, '20%');

    // Download in background：弹窗关闭，后续进度推送不自动重弹；点左上 spinner 可重新打开
    findByAction(progDialog, 'bg').click();
    const layer = env.doc.body.findAll(e => (e.className || '').includes('uc-modal-layer'))[0];
    assert.equal(layer.hidden, true);
    env.emit({ event: 'hub-state', snapshot: Object.assign({}, pSnap, { progress: Object.assign({}, pSnap.progress, { percent: 55, label: '125.0MB / 227.8MB' }) }) });
    assert.equal(layer.hidden, true, '后台下载进度推送不应重开弹窗');
    const spinnerBtn = slot.findAll(e => e.getAttribute('data-role') === 'update-spinner')[0];
    spinnerBtn.click();
    assert.equal(layer.hidden, false);
    assert.ok(layer.textContent.includes('125.0MB / 227.8MB'));

    // Cancel download：调用取消接口，状态回 available 后左上恢复胶囊、弹窗回详情
    findByAction(layer, 'cancel').click();
    assert.ok(env.calls.api.some(c => c[0] === 'cancel'));
    env.emit({ event: 'hub-state', snapshot: baseSnap({ lastNotice: 'cancelled' }) });
    assert.equal(slot.findAll(e => e.getAttribute('data-role') === 'update-pill').length, 1);

    // 关闭弹窗后重新下载完成 -> ready 自动弹窗 + 左上恢复 Update
    findByAction(env.doc.body, 'later').click();
    assert.equal(layer.hidden, true);
    env.emit({ event: 'hub-state', snapshot: baseSnap({ state: 'downloading' }) });
    env.emit({ event: 'hub-state', snapshot: baseSnap({ state: 'ready', packagePath: 'C:/dl/a.zip', sha256Verified: true }) });
    assert.equal(slot.findAll(e => e.getAttribute('data-role') === 'update-pill')[0].textContent, 'Update');
    assert.equal(layer.hidden, false);
    const readyDialog = layer.findAll(e => e.attrs.role === 'dialog')[0];
    assert.equal(readyDialog.getAttribute('data-mode'), 'ready');
    assert.ok(readyDialog.textContent.includes('v4.2.1 is ready'));
    assert.deepEqual(allActions(readyDialog).filter(a => !['minimize', 'close'].includes(a)), ['later', 'restart']);

    findByAction(readyDialog, 'restart').click();
    assert.ok(env.calls.api.some(c => c[0] === 'action' && c[1] && c[1].action === 'apply'), 'Restart to update 触发 apply 动作');
  } finally { ctrl.dispose(); }
});

test('N169 托盘手动检查联动：up-to-date 仅 toast 不弹窗；manual 有更新自动弹详情；Skip 后徽章隐藏且弹窗关闭', async () => {
  const m = await loadMod();
  const env = mkEnv(baseSnap({ state: 'idle', badgeVisible: false }));
  const ctrl = m.initUpdateCenter({ doc: env.doc, win: env.win, api: env.api, toastFn: env.toastFn });
  await ctrl.ready;
  try {
    const layer = env.doc.body.findAll(e => (e.className || '').includes('uc-modal-layer'))[0];
    env.emit({ event: 'hub-manual-result', snapshot: baseSnap({ state: 'idle', badgeVisible: false, lastNotice: 'up-to-date' }) }, false);
    assert.equal(layer.hidden, true, '已是最新不弹更新详情窗');
    assert.ok(env.calls.toasts.length >= 1, '手动检查已是最新应给 toast 反馈');

    env.emit({ event: 'hub-manual-result', snapshot: baseSnap() }, true);
    assert.equal(layer.hidden, false, '托盘手动检查发现新版本自动弹详情');
    findByAction(layer, 'skip').click();
    assert.ok(env.calls.api.some(c => c[0] === 'action' && c[1] && c[1].action === 'skip'));
    env.emit({ event: 'hub-state', snapshot: baseSnap({ state: 'idle', badgeVisible: false, lastNotice: 'skipped' }) });
    assert.equal(env.doc.slot.children.length, 0, 'Skip 后左上不显示更新按钮');
    assert.equal(layer.hidden, true, 'Skip 后弹窗关闭');
  } finally { ctrl.dispose(); }
});
