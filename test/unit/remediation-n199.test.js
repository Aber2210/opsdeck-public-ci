/** N199 回归：三处用户可达链路补齐（R189 SLO 面板 / R249 恢复码生成 / R297 凭据管理 UI）与 SOLID 局部溢出拆分清理。
 *  测试通过真实 createActions 分发与真实 ui.js confirmDialog/toast，桥调用由可记录 window.api 桩承接。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const readRoot = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function makeClassList(el) {
  return {
    add: (...cs) => { const s = new Set(String(el.className || '').split(/\s+/).filter(Boolean)); cs.forEach(c => s.add(c)); el.className = [...s].join(' '); },
    remove: (...cs) => { const s = new Set(String(el.className || '').split(/\s+/).filter(Boolean)); cs.forEach(c => s.delete(c)); el.className = [...s].join(' '); },
    contains: c => String(el.className || '').split(/\s+/).includes(c),
  };
}
function makeNode(id) {
  const el = {
    id: id || '', tagName: 'DIV', innerHTML: '', className: '', value: '', dataset: {}, children: [], _handlers: {},
    classList: null, onclick: null, textContent: '',
    appendChild(c) { this.children.push(c); return c; },
    remove() {},
    closest() { return null; },
    querySelector() { return null; },
    addEventListener(ev, fn) { (this._handlers[ev] = this._handlers[ev] || []).push(fn); },
  };
  el.classList = makeClassList(el);
  if (id === 'modalLayer') {
    let _html = '';
    Object.defineProperty(el, 'innerHTML', {
      get() { return _html; },
      set(v) {
        _html = String(v);
        if (_html) {
          const answer = globalThis.__n199ConfirmAnswer !== false ? 'ok' : 'cancel';
          Promise.resolve().then(() => {
            if (typeof el.onclick === 'function') {
              el.onclick({ target: { closest: sel => sel === '[data-act]' ? { dataset: { act: answer } } : null } });
            }
          });
        }
      },
    });
  }
  return el;
}

const nodes = new Map();
const fakeDoc = {
  getElementById(id) { if (!nodes.has(id)) nodes.set(id, makeNode(id)); return nodes.get(id); },
  createElement(tag) {
    if (tag === 'template') {
      const t = { _html: '', content: { firstElementChild: null } };
      Object.defineProperty(t, 'innerHTML', {
        get() { return t._html; },
        set(v) { t._html = String(v); const child = makeNode(''); child.textContent = String(v); child._html = String(v); t.content = { firstElementChild: child }; },
      });
      return t;
    }
    return makeNode('');
  },
  querySelector() { return null; },
  addEventListener() {},
};

const calls = { genRecovery: 0, bioCreds: [], sloGet: 0 };
const fakeApi = {
  lanGenerateRecoveryCodes: async () => {
    calls.genRecovery++;
    return { ok: true, codes: ['aaaa1111-bbbb2222', 'cccc3333-dddd4444', 'eeee5555-ffff6666', '11112222-33334444', '55556666-77778888'] };
  },
  lanBioCreds: async (p) => {
    calls.bioCreds.push(p);
    if (p && p.del) fakeCreds = fakeCreds.filter(c => c.credentialId !== p.del);
    if (p && p.rename) fakeCreds = fakeCreds.map(c => c.credentialId === p.rename ? Object.assign({}, c, { name: p.name || c.name }) : c);
    return { ok: true, creds: fakeCreds.map(c => Object.assign({}, c)) };
  },
  sloGet: async () => {
    calls.sloGet++;
    return { svcB: { windowMs: 3600000, readyMs: 1800000, pct: 50 }, svcA: { windowMs: 3600000, readyMs: 3600000, pct: 100 } };
  },
};
let fakeCreds = [
  { credentialId: 'cred-1', name: '工作密钥', signCount: 3, createdAt: 1700000000000 },
  { credentialId: 'cred-2', name: '备用密钥', signCount: 1, createdAt: 1700000100000 },
];

globalThis.window = globalThis.window || { api: fakeApi, addEventListener() {}, removeEventListener() {} };
globalThis.window.api = fakeApi;
globalThis.document = globalThis.document || fakeDoc;
globalThis.localStorage = globalThis.localStorage || { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.location = globalThis.location || { href: 'http://localhost/index.html' };
globalThis.requestAnimationFrame = globalThis.requestAnimationFrame || (fn => setTimeout(fn, 0));

function resetFakes() {
  calls.genRecovery = 0; calls.bioCreds = []; calls.sloGet = 0;
  globalThis.__n199ConfirmAnswer = true;
  fakeCreds = [
    { credentialId: 'cred-1', name: '工作密钥', signCount: 3, createdAt: 1700000000000 },
    { credentialId: 'cred-2', name: '备用密钥', signCount: 1, createdAt: 1700000100000 },
  ];
  for (const id of ['lanRecoveryBox', 'bioCredBox', 'sloBox']) fakeDoc.getElementById(id).innerHTML = '';
}

function fakeBtn(action, extraDataset = {}, rowHtmlValue) {
  const b = makeNode('');
  b.dataset = Object.assign({ action }, extraDataset);
  if (rowHtmlValue !== undefined) {
    const row = { querySelector: sel => (sel.includes('data-bio-name') ? { value: rowHtmlValue } : null) };
    b.closest = sel => (sel === '[data-bio-row]' ? row : null);
  }
  return b;
}

test('R249: 设置页真实渲染包含恢复码生成按钮与展示容器，动作确认后真实调用桥并一次性展示 5 组码', async () => {
  resetFakes();
  const { renderSettings } = await import('../../src/js/views/settings.js');
  const content = { innerHTML: '' };
  renderSettings(content, { settings: { lan: {} }, vault: {}, plugins: [], workspaces: [], version: '15.0.2' });
  assert.ok(content.innerHTML.includes('data-action="lan-gen-recovery"'), '设置页 LAN 区有生成恢复码按钮');
  assert.ok(content.innerHTML.includes('id="lanRecoveryBox"'), '有恢复码展示容器');

  const { createActions } = await import('../../src/js/app-actions.js');
  const actions = createActions({});
  // 取消时不调用桥
  globalThis.__n199ConfirmAnswer = false;
  await actions.handleAction(fakeBtn('lan-gen-recovery'));
  assert.equal(calls.genRecovery, 0, '用户取消覆盖时不得生成/重置恢复码');
  // 确认后调用真实桥并渲染明文码
  globalThis.__n199ConfirmAnswer = true;
  await actions.handleAction(fakeBtn('lan-gen-recovery'));
  assert.equal(calls.genRecovery, 1, '确认后调用一次 lanGenerateRecoveryCodes 桥');
  const box = fakeDoc.getElementById('lanRecoveryBox');
  for (const c of ['aaaa1111-bbbb2222', '55556666-77778888']) {
    assert.ok(box.innerHTML.includes(c), `展示容器包含一次性明文码 ${c}`);
  }
  assert.ok(box.innerHTML.includes('lan-hide-recovery'), '提供隐藏明文的安全收起按钮');
  await actions.handleAction(fakeBtn('lan-hide-recovery'));
  assert.ok(!box.innerHTML.includes('aaaa1111-bbbb2222'), '收起后从 DOM 清除明文恢复码');

  const { runGenerateRecoveryCodes } = await import('../../src/js/components/lanSecurityPanel.js');
  const badShape = await runGenerateRecoveryCodes({
    apiFn: { lanGenerateRecoveryCodes: async () => ({ ok: true, codes: [] }) },
    confirmFn: async () => true, toastFn: () => {}, tFn: k => k,
  });
  assert.equal(badShape.ok, false, '畸形返回 {ok:true,codes:[]} 时动作返回 ok:false 不误导调用方');
});

test('R297: 设置页挂载生物凭据列表，改名与删除经真实动作调用 lanBioCreds 并刷新', async () => {
  resetFakes();
  const { renderSettings } = await import('../../src/js/views/settings.js');
  const content = { innerHTML: '' };
  renderSettings(content, { settings: { lan: {} }, vault: {}, plugins: [], workspaces: [], version: '15.0.2' });
  assert.ok(content.innerHTML.includes('id="bioCredBox"'), '设置页有 passkey 管理容器');

  const { hydrateLanSecurity } = await import('../../src/js/components/lanSecurityPanel.js');
  const { createActions } = await import('../../src/js/app-actions.js');
  await hydrateLanSecurity();
  const box = fakeDoc.getElementById('bioCredBox');
  assert.ok(box.innerHTML.includes('工作密钥') && box.innerHTML.includes('data-cid="cred-1"'), '列表渲染真实凭据元数据');

  const actions = createActions({});
  // 空名拒绝且不调后端
  await actions.handleAction(fakeBtn('bio-cred-rename', { cid: 'cred-1' }, '   '));
  assert.equal(calls.bioCreds.filter(x => x && x.rename).length, 0, '空名称前端拦截不调用桥');
  // 正常改名
  await actions.handleAction(fakeBtn('bio-cred-rename', { cid: 'cred-1' }, '主力密钥'));
  assert.ok(calls.bioCreds.some(x => x && x.rename === 'cred-1' && x.name === '主力密钥'), '调用 lanBioCreds rename');
  assert.ok(fakeDoc.getElementById('bioCredBox').innerHTML.includes('主力密钥'), '改名后刷新列表显示新名称');
  // XSS 名称必须被转义（先直接赋恶意名测渲染层转义）
  fakeCreds = [{ credentialId: 'xss-1', name: '<img src=x onerror=alert(1)>', signCount: 0 }];
  await hydrateLanSecurity();
  assert.ok(!fakeDoc.getElementById('bioCredBox').innerHTML.includes('<img src=x'), '凭据名 HTML 转义防 XSS');
  resetFakes();
  const r = await actions.handleAction(fakeBtn('bio-cred-del', { cid: 'cred-2' }));
  void r;
  assert.ok(calls.bioCreds.some(x => x && x.del === 'cred-2'), '删除经确认后调用 lanBioCreds del');
  assert.ok(!fakeDoc.getElementById('bioCredBox').innerHTML.includes('data-cid="cred-2"'), '删除后列表不再含被删凭据');
});

test('R189: SLO 视图模型排序/均值正确，仪表盘挂载 sloBox 且 slo-refresh 动作消费 sloGet', async () => {
  resetFakes();
  const mod = await import('../../src/js/components/sloPanel.js');
  const vm = mod.sloViewModel({ b: { pct: 40.04, windowMs: 3600000, readyMs: 1440000 }, a: { pct: 100, windowMs: 3600000, readyMs: 3600000 } },
    [{ id: 'a', name: 'Alpha<svc>' }, { id: 'b', name: 'Beta' }]);
  assert.equal(vm.items.length, 2);
  assert.equal(vm.items[0].id, 'b', '可用率最低的服务排最前');
  assert.equal(vm.avgPct, 70, '均值四舍五入到 0.1');
  const html = mod.sloPanelHtml(vm, k => k, s => String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  assert.ok(html.includes('Alpha&lt;svc&gt;'), 'SLO 服务名经 esc 转义防 XSS');
  const vmNull = mod.sloViewModel({ x: { pct: null }, y: { pct: '' }, z: { pct: 60 } }, []);
  assert.equal(vmNull.items.length, 1, 'pct 为 null 或空字符串不应被 Number 转成 0% 计入有效样本');

  const dashSrc = readRoot('src/js/views/dashboard.js');
  assert.ok(dashSrc.includes('id="sloBox"'), '仪表盘包含 SLO 面板挂载点');
  assert.ok(/loadSloPanel/.test(dashSrc), '仪表盘 refresh 接入 loadSloPanel');

  const { createActions } = await import('../../src/js/app-actions.js');
  const actions = createActions({});
  await actions.handleAction(fakeBtn('slo-refresh'));
  assert.ok(calls.sloGet >= 1, 'slo-refresh 动作真实调用 api.sloGet');
  assert.ok(fakeDoc.getElementById('sloBox').innerHTML.length > 50, 'sloBox 渲染出 SLO 内容');
});

test('SOLID 拆分：原生便携更新执行器归入独立内聚模块 portable_update.rs，消除未桥接 config_pull', () => {
  const puPath = path.join(ROOT, 'src-tauri/src/portable_update.rs');
  assert.ok(fs.existsSync(puPath), '存在独立内聚模块 src-tauri/src/portable_update.rs');
  const pu = fs.existsSync(puPath) ? fs.readFileSync(puPath, 'utf8') : '';
  assert.ok(pu.includes('pub fn execute_portable_plan(') && pu.includes('pub fn run_portable_helper_cli('), '原生便携计划执行与 CLI 入口位于 portable_update.rs');

  const ex = readRoot('src-tauri/src/extra.rs');
  assert.ok(!ex.includes('pub fn execute_portable_plan(') && !ex.includes('pub fn run_portable_helper_cli('), 'extra.rs 不再承载便携更新文件执行器（保持更新中心编排单一职责）');
  const main = readRoot('src-tauri/src/main.rs');
  assert.ok(main.includes('mod portable_update;'), 'main.rs 声明 mod portable_update');
  assert.ok(main.includes('portable_update::run_portable_helper_cli()'), 'CLI 分流调用新内聚模块入口');

  const cmd = readRoot('src-tauri/src/commands.rs');
  assert.ok(!cmd.includes('pub fn config_pull('), '删除未桥接且直接 append 不去重的遗留 config_pull 命令');
  assert.ok(!main.includes('commands::config_pull'), 'generate_handler! 不再注册 config_pull（Tauri 126 注册对应 126 桥接）');
  const instIdx = cmd.indexOf('pub fn install_update(');
  const instBody = cmd.slice(instIdx, instIdx + 260);
  assert.ok(instBody.includes('update_center_action_inner') && !instBody.includes('json!({"ok": false})'), 'install_update 委托真实更新中心 apply 而非裸 {ok:false} 假桩');
});

test('docs/01 矩阵三行回填真实 UI 实现文件引用并通过严格矩阵门禁', () => {
  const d1 = readRoot('docs/01-需求文档.md');
  const row = id => d1.split('\n').find(l => l.startsWith('| ' + id + ' |'));
  assert.ok(row('R189').includes('sloPanel.js'), 'R189 引用真实 SLO 面板组件');
  assert.ok(row('R249').includes('lanSecurityPanel.js'), 'R249 引用恢复码 UI 组件');
  assert.ok(row('R297').includes('lanSecurityPanel.js'), 'R297 引用凭据管理 UI 组件');
});
