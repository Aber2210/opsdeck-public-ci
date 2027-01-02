/** N160 回归测试：services 视图下 topbar 不重建但须随运行状态同步「全部停止/启动」按钮 disabled 与计数（修复 GUI E2E 发现的真实缺陷） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const APP_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'js', 'app.js'), 'utf8');

function extractDoRender() {
  const start = APP_SRC.indexOf('function doRender()');
  assert.ok(start >= 0, 'app.js 须存在 doRender 函数');
  const open = APP_SRC.indexOf('{', start);
  let depth = 0, end = -1;
  for (let i = open; i < APP_SRC.length; i++) {
    if (APP_SRC[i] === '{') depth++;
    else if (APP_SRC[i] === '}') {
      depth--;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.ok(end > open);
  return APP_SRC.slice(start, end);
}

function runScenario() {
  const doRenderSrc = extractDoRender();
  const sb = { disabled: true, tag: 'stop-all' };
  const ab = { disabled: false, tag: 'start-all' };
  const cr = { textContent: '0' };
  const cs = { textContent: '2' };
  const searchInput = { value: 'keep-my-focus' };   // 代表 topbar 内已存在的搜索输入节点，重建 innerHTML 会被销毁替换
  let rebuildCount = 0;
  const topbar = {
    dataset: { view: 'services' },
    innerHTML: '',
    querySelector(sel) {
      if (sel === '[data-action="stop-all"]') return sb;
      if (sel === '[data-action="start-all"]') return ab;
      if (sel === '#cRun') return cr;
      if (sel === '#cStop') return cs;
      if (sel === 'input[data-bind="query"]') return searchInput;
      return null;
    },
  };
  const document = { getElementById: id => (id === 'topbar' ? topbar : null), querySelectorAll: () => [] };
  const state = { view: 'services', services: [{ id: 's1' }, { id: 's2' }], running: {} };
  function buildTopbar() { rebuildCount++; }
  function renderContent() {}
  const sandbox = {
    document, state, buildTopbar, renderContent,
    hydrateSettingsPanels: () => {}, modals: { refreshMirrorQBox: () => {} },
    ensureA11yLabels: () => {}, updateCounts: () => {},
    Object, String,
  };
  vm.runInNewContext(doRenderSrc + '\nthis.__run = doRender;', sandbox);
  return { run: sandbox.__run, state, sb, ab, cr, cs, rebuildCount: () => rebuildCount, searchInput, topbar };
}

test('N160 启动服务后 stop-all 启用、计数同步且 topbar DOM 不重建（保留输入框）', () => {
  const h = runScenario();
  h.run();
  assert.equal(h.sb.disabled, true, '初始无运行服务时 stop-all 应 disabled');
  assert.equal(h.ab.disabled, false);

  // 模拟后端广播 service:status 更新 state.running 后触发 doRender（视图不变）
  h.state.running = { s1: { pid: 1234 } };
  h.run();
  assert.equal(h.rebuildCount(), 0, '视图未切换时不得重建 topbar（防止搜索输入框丢焦点）');
  assert.equal(h.sb.disabled, false, '存在运行中服务时 stop-all 必须变为可用（修复前保持 disabled 卡灰）');
  assert.equal(h.ab.disabled, false, '仍有未运行服务时 start-all 保持可用');
  assert.equal(String(h.cr.textContent), '1', '运行中计数 cRun 同步为 1');
  assert.equal(String(h.cs.textContent), '1', '已停止计数 cStop 同步为 1');

  // 全部运行后 start-all 禁用；全部停止后 stop-all 禁用
  h.state.running = { s1: { pid: 1234 }, s2: { pid: 5678 } };
  h.run();
  assert.equal(h.ab.disabled, true, '全部服务运行时 start-all 禁用');
  assert.equal(h.sb.disabled, false);

  h.state.running = {};
  h.run();
  assert.equal(h.sb.disabled, true, '全部停止后 stop-all 恢复禁用');
  assert.equal(h.ab.disabled, false);
  assert.equal(String(h.cr.textContent), '0');
});
