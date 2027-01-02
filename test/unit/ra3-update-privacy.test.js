/** RA3 回归：更新 404 不假最新、autoDownload 不绕 hub、设置检查更新走统一 hub、托盘 i18n、默认关联邦广播 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ---- 最小 DOM 与浏览器全局桩（供真实 ui.js confirm/toast 与 ESM 组件加载） ----
function mkEl() {
  const el = { className: '', innerHTML: '', children: [], classList: { add() {}, remove() {} }, appendChild(c) { this.children.push(c); return c; }, remove() {} };
  return el;
}
const els = new Map();
globalThis.window = globalThis.window || { api: {}, addEventListener() {}, removeEventListener() {} };
globalThis.document = globalThis.document || {
  getElementById(id) { if (!els.has(id)) els.set(id, mkEl()); return els.get(id); },
  createElement(tag) {
    if (tag === 'template') {
      const t = { content: { firstElementChild: null } };
      Object.defineProperty(t, 'innerHTML', { set(v) { const c = mkEl(); c.textContent = String(v); c._raw = String(v); t.content = { firstElementChild: c }; }, get() { return ''; } });
      return t;
    }
    return mkEl();
  },
  addEventListener() {},
};
globalThis.localStorage = globalThis.localStorage || { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.location = globalThis.location || { href: 'http://localhost/index.html' };
globalThis.requestAnimationFrame = globalThis.requestAnimationFrame || (fn => setTimeout(fn, 0));

const fakeCoreApi = globalThis.window.api;


test('更新源 HTTP 404：hub 返回 state:error 且带 404 原因，绝不伪装成 up-to-date / 当前版本', async () => {
  const { createUpdateService } = require('../../scripts/update-service.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ra3-upd-'));
  const pkgPath = path.join(tmp, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify({ name: 'opsdeck', version: '15.0.2', build: { publish: [{ provider: 'github', owner: 'PrivateOwner', repo: 'private-repo' }], win: { target: ['zip'] } } }));
  try {
    const svc = createUpdateService({
      getDb: () => ({ settings: { update: {} } }), saveDb: () => {}, t: k => k,
      app: { isPackaged: true, getVersion: () => '15.0.2', getPath: () => tmp, quit() {} },
      autoUpdater: null, auditLog: () => {}, resolveEnvValue: v => v,
      packageJsonPath: pkgPath, downloadsDir: () => tmp,
      fetchFn: async () => new globalThis.Response('{"message":"Not Found"}', { status: 404 }),
      outboundOk: () => true, platform: 'win32',
    });
    const handlers = {};
    svc.registerIpc((ch, fn) => { handlers[ch] = fn; });
    const snap = await handlers['update:centerCheck'](null, { manual: true });
    assert.equal(snap.state, 'error', `私有仓/404 必须返回 error 状态，实际 ${snap.state}（lastNotice=${snap.lastNotice}）`);
    assert.notEqual(snap.lastNotice, 'up-to-date', '404 不得标记 up-to-date 假绿');
    assert.ok(String(snap.error || '').includes('404'), `错误信息应包含 404 原因: ${snap.error}`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('electron-updater 初始化 autoDownload=false，不绕过更新中心 hub 的自动下载偏好', () => {
  const { initElectronAutoUpdater } = require('../../scripts/update-service.js');
  const fakeUp = { on() {} };
  const res = initElectronAutoUpdater({
    app: { isPackaged: true }, buildConfig: { win: { target: ['nsis'] } }, send: () => {},
    requireFn: () => ({ autoUpdater: fakeUp }),
  });
  assert.equal(res.error, null);
  assert.equal(res.autoUpdater, fakeUp);
  assert.equal(fakeUp.autoDownload, false, 'autoUpdater.autoDownload 必须为 false（与配置默认 autoDownload:false 一致）');
});

test('设置页 check-update 动作统一调用 centerCheckUpdate 桥，404/error 时给错误提示而非「已是最新」', async () => {
  const toasts = [];
  globalThis.document.getElementById = id => {
    if (id === 'toasts') {
      return { appendChild(node) { toasts.push(node.textContent || node._raw || ''); return node; } };
    }
    return mkEl();
  };
  const hubCalls = [];
  let legacyCalls = 0;
  fakeCoreApi.checkUpdate = async () => { legacyCalls++; return { ok: false, devOnly: true }; };
  fakeCoreApi.centerCheckUpdate = async p => { hubCalls.push(p); return { state: 'error', error: 'HTTP 404 私有仓或无公开 Release' }; };

  const { createCoreActions } = await import('../../src/js/app-actions-core.js');
  const handlers = createCoreActions({});
  await handlers['check-update']({ btn: {} });
  assert.equal(hubCalls.length, 1, '设置页检查更新应调用一次 centerCheckUpdate hub 桥');
  assert.deepEqual(hubCalls[0], { manual: true });
  assert.equal(legacyCalls, 0, '不再调用 NSIS-only 旧 update:check 桥导致便携报开发模式');
  assert.ok(toasts.some(s => s.includes('toast err')), `错误快照必须走 err 错误提示分支，实际 toasts=${JSON.stringify(toasts)}`);
  assert.ok(!toasts.some(s => s.includes('toast ok')), '错误状态下不得弹 ok 成功「已是最新」假绿提示');

  // 正对照：up-to-date 快照走成功提示分支（带 currentVersion 参数，真实浏览器 i18n 已初始化后显示 v15.0.2）
  toasts.length = 0;
  fakeCoreApi.centerCheckUpdate = async () => ({ state: 'idle', currentVersion: '15.0.2', lastNotice: 'up-to-date' });
  await handlers['check-update']({ btn: {} });
  assert.ok(toasts.some(s => s.includes('toast ok')) && !toasts.some(s => s.includes('toast err')), '真实已最新时走 ok 成功提示分支');
});

test('托盘更新标签走 i18n 键且 zh/en 字典分别为中文/英文；默认 discoverable=false 不建 UDP 套接字', () => {
  const src = read('scripts/shell-service.js');
  assert.ok(src.includes("t('tray.checkUpdates')") && !src.includes("{ label: 'Check for updates'"), '托盘菜单标签使用 t(\'tray.checkUpdates\')');
  const i18n = JSON.parse(read('src/js/i18n-strings.json'));
  assert.equal(i18n['zh-CN']['tray.checkUpdates'], '检查更新');
  assert.equal(i18n.en['tray.checkUpdates'], 'Check for updates');

  const { DEFAULT_SETTINGS } = require('../../scripts/normalize-lib.js');
  assert.equal(DEFAULT_SETTINGS.federation.discoverable, false, '默认联邦可发现性关闭（防止首启 UDP 广播主机名/IP）');

  const { createFedService } = require('../../scripts/fed-service.js');
  let sockets = 0, binds = 0, sends = 0;
  const fakeSock = { on() {}, bind() { binds++; }, send() { sends++; }, setBroadcast() {}, close() {} };
  const deps = {
    getDb: () => ({ settings: { federation: Object.assign({}, DEFAULT_SETTINGS.federation, { id: 'u-default', name: 'me' }) } }),
    saveDb: () => {}, t: k => k, auditLog: () => {}, uuid: () => 'uuid-1',
    dgramMod: { createSocket() { sockets++; return fakeSock; } },
    lanIp: () => '192.168.1.10', appVersion: () => '15.0.2', resolveEnvValue: v => v,
    outboundOk: () => true, fetchFn: async () => ({ ok: false }), isSelfLease: () => true,
  };
  const svc = createFedService(deps);
  svc.startFed();
  assert.equal(sockets, 0, '默认 discoverable=false 且无手动节点时不创建 UDP 套接字');
  assert.equal(binds, 0, '默认不绑定 UDP 9930，避免首启触发防火墙弹窗');
  assert.equal(sends, 0, '默认不发送 UDP 广播');
  if (typeof svc.stopFed === 'function') svc.stopFed();

  // 正对照：用户显式开启 discoverable=true 仍可广播
  const deps2 = Object.assign({}, deps, {
    getDb: () => ({ settings: { federation: Object.assign({}, DEFAULT_SETTINGS.federation, { id: 'u-on', name: 'me', discoverable: true }) } }),
    dgramMod: { createSocket() { sockets++; return fakeSock; } },
  });
  fakeSock.listeners = {};
  fakeSock.on = (ev, fn) => { (fakeSock.listeners[ev] = fakeSock.listeners[ev] || []).push(fn); };
  fakeSock.emit = (ev) => { for (const f of (fakeSock.listeners[ev] || [])) f(); };
  const svc2 = createFedService(deps2);
  svc2.startFed();
  for (const f of (fakeSock.listeners['listening'] || [])) f();
  assert.ok(binds >= 1 && sends >= 1, '用户显式开启可发现后允许绑定并广播');
  if (typeof svc2.stopFed === 'function') svc2.stopFed();
});

test('隐私与默认网络外联文档披露存在', () => {
  const readme = read('README.md');
  assert.ok(/网络与隐私|默认网络行为/.test(readme) && readme.includes('discoverable') || readme.includes('联邦默认') || readme.includes('UDP 9930'),
    'README 说明默认网络监听/广播关闭行为与外联面');
});
