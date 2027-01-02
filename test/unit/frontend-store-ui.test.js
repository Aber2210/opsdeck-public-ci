/** N158 前端 store.js 与 ui.js 纯函数/查询逻辑行为补测（Node 环境最小 DOM 桩，真实断言过滤/排序/URL/权限/命令嗅探/URL 编码契约） */
const { test } = require('node:test');
const assert = require('node:assert/strict');

// 在加载 ESM 前准备好最小浏览器全局桩（ui.js 顶层读取 window.api，i18n 初始化读取 location/localStorage）
const memStore = new Map();
globalThis.window = {
  api: new Proxy({}, { get: () => async () => ({ ok: true, services: [] }) }),
  addEventListener() {}, removeEventListener() {},
};
globalThis.document = {
  createElement: () => ({ innerHTML: '', content: { firstElementChild: null }, style: {}, classList: { add() {}, remove() {} }, appendChild() {}, remove() {} }),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {}, removeEventListener() {},
  documentElement: { style: {} }, body: { appendChild() {} },
};
globalThis.location = { href: 'http://localhost/index.html' };
globalThis.localStorage = { getItem: k => (memStore.has(k) ? memStore.get(k) : null), setItem: (k, v) => memStore.set(k, String(v)), removeItem: k => memStore.delete(k) };

let storeMod, uiMod;
async function load() {
  if (!storeMod) {
    storeMod = await import('../../src/js/store.js');
    uiMod = await import('../../src/js/ui.js');
  }
  return { store: storeMod, ui: uiMod };
}

function resetState(store, patch = {}) {
  Object.assign(store.state, {
    view: 'services', services: [], archived: [], terminals: [], settings: {}, profiles: [],
    running: {}, urls: {}, metrics: {}, health: {}, query: '', statusFilter: 'all', sort: 'default',
    layout: 'grid', tagFilter: '',
  }, patch);
}

test('N158 store.visibleServices：全文检索名称/路径/备注/标签/命令字段且大小写不敏感', async () => {
  const { store } = await load();
  resetState(store, {
    services: [
      { id: 's1', name: 'Alpha API', path: '/srv/alpha', note: 'primary', tags: ['prod'], commands: [{ cmd: 'npm run start' }], createdAt: 10 },
      { id: 's2', name: 'Beta Worker', path: '/opt/worker', note: 'background', tags: ['dev'], commands: [{ cmd: 'python worker.py' }], createdAt: 20 },
      { id: 's3', name: 'Gamma CLI', path: '/bin/gamma', note: '', tags: ['prod'], commands: [{ cmd: 'go run main.go' }], createdAt: 30 },
    ],
  });
  store.state.query = '  ALPHA  ';
  assert.deepEqual(store.visibleServices().map(s => s.id), ['s1'], '名称匹配忽略大小写与首尾空格');
  store.state.query = 'worker.py';
  assert.deepEqual(store.visibleServices().map(s => s.id), ['s2'], '命令行文本参与搜索');
  store.state.query = 'PROD';
  assert.deepEqual(store.visibleServices().map(s => s.id).sort(), ['s1', 's3'], '标签大小写不敏感匹配');
  store.state.query = '/opt/worker';
  assert.deepEqual(store.visibleServices().map(s => s.id), ['s2'], '路径匹配');
  store.state.query = 'background';
  assert.deepEqual(store.visibleServices().map(s => s.id), ['s2'], '备注匹配');
  store.state.query = 'no-such-keyword';
  assert.deepEqual(store.visibleServices(), [], '无匹配返回空数组而非全部');
});

test('N158 store.visibleServices：运行状态/标签筛选与四种排序语义', async () => {
  const { store } = await load();
  resetState(store, {
    services: [
      { id: 'a', name: 'Bravo', pinned: false, createdAt: 10, tags: ['x'] },
      { id: 'b', name: 'Alpha', pinned: true, createdAt: 5, tags: ['y'] },
      { id: 'c', name: 'Charlie', pinned: false, createdAt: 30, tags: ['x'] },
    ],
    running: { a: { pid: 1 } },
  });
  assert.equal(store.isRunning('a'), true);
  assert.equal(store.isRunning('b'), false);
  assert.deepEqual(store.visibleServices().map(s => s.id), ['b', 'c', 'a'], '默认排序 pinned 优先再按 createdAt 倒序（c:30 先于 a:10）');

  store.state.statusFilter = 'running';
  assert.deepEqual(store.visibleServices().map(s => s.id), ['a'], 'running 筛选只留运行中');
  store.state.statusFilter = 'stopped';
  assert.deepEqual(store.visibleServices().map(s => s.id).sort(), ['b', 'c'], 'stopped 筛选排除运行中');

  store.state.statusFilter = 'all';
  store.state.tagFilter = 'x';
  assert.deepEqual(store.visibleServices().map(s => s.id), ['c', 'a'], '标签精确匹配 tagFilter（默认排序按 createdAt 倒序 c:30 先于 a:10）');

  store.state.tagFilter = '';
  store.state.sort = 'name';
  assert.deepEqual(store.visibleServices().map(s => s.name), ['Alpha', 'Bravo', 'Charlie'], 'name 排序按字母序');
  store.state.sort = 'running';
  assert.equal(store.visibleServices()[0].id, 'a', 'running 排序把运行中排最前');
});

test('N158 store.svcUrls：手动 openUrl 优先且与自动发现去重', async () => {
  const { store } = await load();
  resetState(store, { urls: { s1: ['http://127.0.0.1:3000', 'http://localhost:4000'] } });
  assert.deepEqual(store.svcUrls({ id: 's1', openUrl: 'http://my.example.com' }), ['http://my.example.com', 'http://127.0.0.1:3000', 'http://localhost:4000']);
  assert.deepEqual(store.svcUrls({ id: 's1', openUrl: 'http://127.0.0.1:3000' }), ['http://127.0.0.1:3000', 'http://localhost:4000'], '手动 openUrl 与自动相同项去重');
  assert.deepEqual(store.svcUrls({ id: 's2', openUrl: '' }), [], '无配置无自动发现返回空数组');
});

test('N158 ui.esc/escapeRe/fileUrl：HTML 转义防注入、正则转义与跨平台 file:// 编码', async () => {
  const { ui } = await load();
  assert.equal(ui.esc('<script>alert("x"&\'y\')</script>'), '&lt;script&gt;alert(&quot;x&quot;&amp;&#39;y&#39;)&lt;/script&gt;');
  assert.equal(ui.esc(null), ''); assert.equal(ui.esc(undefined), ''); assert.equal(ui.esc(0), '0');
  assert.equal(ui.escapeRe('a.b*c+[d]?^$()|\\'), 'a\\.b\\*c\\+\\[d\\]\\?\\^\\$\\(\\)\\|\\\\');
  assert.equal(ui.fileUrl('D:\\my files\\日志.txt'), 'file:///D:/my%20files/%E6%97%A5%E5%BF%97.txt', 'Windows 盘符与中文/空格路径转合法 file URI');
  assert.equal(ui.fileUrl('/usr/local/my app'), 'file:///usr/local/my%20app', 'POSIX 绝对路径前缀不重复加斜杠');
});

test('N158 ui.sniffCmdType 与 roleAllows：命令类型识别边界与 RBAC 默认拒绝未知项', async () => {
  const { ui } = await load();
  assert.equal(ui.sniffCmdType('npm run dev'), 'npm');
  assert.equal(ui.sniffCmdType('python3 app.py'), 'python');
  assert.equal(ui.sniffCmdType('pwsh -File a.ps1'), 'pwsh');
  assert.equal(ui.sniffCmdType('powershell -Command Get-Date'), 'powershell');
  assert.equal(ui.sniffCmdType('git status'), 'bash');
  assert.equal(ui.sniffCmdType('docker compose up'), 'docker');
  assert.equal(ui.sniffCmdType('kubectl get pods'), 'docker');
  assert.equal(ui.sniffCmdType('npmish not-a-tool'), 'generic', '词边界匹配不把 npmish 误判为 npm');
  assert.equal(ui.sniffCmdType('  node server.js '), 'npm', '前导空白 trim 后识别');
  assert.equal(ui.sniffCmdType(''), 'generic');

  // 角色矩阵：viewer=0, operator=1, approver=2, admin=3 对应 read=0, propose=1, approve=2, admin=3
  assert.equal(ui.roleAllows('', 'admin'), true, '未配置角色保持开放兼容');
  assert.equal(ui.roleAllows('unknown-role', 'read'), false, '未知角色一律拒绝（deny-by-default）');
  assert.equal(ui.roleAllows('viewer', 'read'), true);
  assert.equal(ui.roleAllows('viewer', 'propose'), false);
  assert.equal(ui.roleAllows('operator', 'propose'), true);
  assert.equal(ui.roleAllows('operator', 'approve'), false);
  assert.equal(ui.roleAllows('approver', 'approve'), true);
  assert.equal(ui.roleAllows('approver', 'admin'), false);
  assert.equal(ui.roleAllows('admin', 'admin'), true);
  assert.equal(ui.roleAllows('admin', 'nonexistent-action'), false, '未知动作按最高级 99 默认拒绝');
});
