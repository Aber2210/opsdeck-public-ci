/** B07 日志写入链与背压/ANSI 正则与过滤/PTY 与虚拟滚动/FTS 健壮性/SIEM-OTLP/lsmctl 字段回归测试（N148） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const cp = require('child_process');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const { pathToFileURL } = require('url');
const { stripAnsi: stripNode } = require('../../scripts/stripansi-lib.js');
const { createProcessService } = require('../../scripts/process-service.js');
const { createLogService } = require('../../scripts/log-service.js');
const { createDataService } = require('../../scripts/data-service.js');
const { createAgentService } = require('../../scripts/agent-service.js');
const { createSiemForwarder, redactSiemDetail } = require('../../scripts/siem-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const ESC = '\x1b';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (pred()) return true; } catch {} await sleep(30); }
  try { return !!pred(); } catch { return false; }
}
const isValidId = id => /^[0-9a-fA-F-]{8,64}$/.test(String(id));

test('B07 SOL-027：OSC ANSI 剥离线性时间无 O(N²) 回溯，Node/ESM 一致且正常 OSC/CSI 语义不变', async () => {
  const { stripAnsi: stripEsm, ansiToHtml } = await import('../../src/js/ansi-lib.js');
  const corpus = [
    ESC + ']0;win title' + ESC + '\\text-after',
    ESC + ']0;bell title\x07after-bell',
    ESC + '[31mred' + ESC + '[0m',
    'plain\r\nwin\rmac',
    'a' + ESC + 'b',
  ];
  for (const s of corpus) assert.equal(stripEsm(s), stripNode(s), '两侧 stripAnsi 奇偶一致');
  assert.equal(stripNode(corpus[0]), 'text-after');
  assert.equal(stripNode(corpus[1]), 'after-bell');
  assert.equal(stripNode(corpus[2]), 'red');
  assert.equal(ansiToHtml(ESC + ']0;title' + ESC + '\\ok'), 'ok');
  assert.equal(ansiToHtml(ESC + ']0;bell\x07ok'), 'ok');

  let benchSink = 0;
  const tOf = n => {
    const inp = (ESC + ']0;' + 'a'.repeat(20)).repeat(n) + 'tail-text';   // 多段带正文未闭合 OSC：迫使旧 [^\x07]* 逐起点扫到串尾回溯 O(N²)
    const t0 = process.hrtime.bigint();
    benchSink += stripNode(inp).length;  // 消费返回值防 JIT 逃逸/死代码消除
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  const t1000 = tOf(1000), t2000 = tOf(2000), t4000 = tOf(4000), t8000 = tOf(8000), tUnclosed = tOf(6000);
  assert.ok(benchSink >= 0, '基准汇点有效');
  console.error(`[SOL-027 bench] t1000=${t1000.toFixed(2)}ms t2000=${t2000.toFixed(2)}ms t4000=${t4000.toFixed(2)}ms t8000=${t8000.toFixed(2)}ms`);
  assert.ok(t1000 < 15, `1000 段 OSC 剥离须 <15ms（实际 ${t1000.toFixed(2)}ms，旧 O(N²) 实测约 37ms）`);
  assert.ok(t2000 < 25, `2000 段 OSC 剥离须 <25ms（实际 ${t2000.toFixed(2)}ms，旧 O(N²) 实测约 150ms）`);
  assert.ok(t4000 < 40, `4000 段 OSC 剥离须 <40ms（实际 ${t4000.toFixed(2)}ms，旧 O(N²) 实测约 600ms）`);
  assert.ok(t8000 < 80, `8000 段 OSC 剥离须 <80ms（实际 ${t8000.toFixed(2)}ms，旧 O(N²) 实测约 2400ms）`);
  assert.ok(tUnclosed < 65, `未闭合 OSC 剥离须 <65ms（实际 ${tUnclosed.toFixed(2)}ms）`);
});

function mkRenderLib(createLogRenderLib, filterOver = {}, ansiToHtmlReal) {
  const filter = Object.assign({ q: '', regex: false, stream: 'all', from: null, to: null }, filterOver);
  const panes = [{ replay: null }, { replay: null }];
  const foldOpen = new WeakMap();
  let escapeReCalls = 0;
  const escapeRe = s => { escapeReCalls++; return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
  const lib = createLogRenderLib({
    stripAnsi: stripNode, escapeRe, fmtTime: ts => '@' + ts,
    ansiToHtml: ansiToHtmlReal || ((text, o) => { let s = String(text).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); if (o && o.highlight) { o.highlight.lastIndex = 0; s = s.replace(o.highlight, m => '<mark>' + m + '</mark>'); } return s; }),
    esc: s => String(s), t: (k, p) => k + (p ? ':' + p.n : ''), filter, foldOpen, panes, getFocusPane: () => 0,
  });
  return { lib, filter, panes, countEsc: () => escapeReCalls, resetEsc: () => { escapeReCalls = 0; } };
}

test('B07 SOL-035 + SOL-119：filterEntry 支持 f.regex 过滤与非法正则字面降级、高亮按批只编译一次', async () => {
  const { createLogRenderLib } = await import('../../src/js/components/log-render-lib.js');
  const { ansiToHtml } = await import('../../src/js/ansi-lib.js');
  const { lib, filter, resetEsc, countEsc } = mkRenderLib(createLogRenderLib, { q: 'err.*timeout', regex: true }, ansiToHtml);

  assert.equal(lib.filterEntry({ ts: 1, stream: 'stdout', text: 'prefix errXYZtimeout suffix' }), true, 'regex=true 时 err.*timeout 应匹配 errXYZtimeout');
  assert.equal(lib.filterEntry({ ts: 1, stream: 'stdout', text: 'err then plain text without match' }), false);

  filter.q = '['; filter.regex = true;
  assert.equal(lib.hlRegex(), null, '非法正则高亮仍返回 null（兼容 log-render-lib 测试契约）');
  assert.equal(lib.filterEntry({ ts: 1, stream: 'stdout', text: 'contains [ bracket' }), true, '非法正则过滤安全降级为字面匹配');
  assert.equal(lib.filterEntry({ ts: 1, stream: 'stdout', text: 'plain text' }), false);

  filter.q = 'abc'; filter.regex = false;
  const items = Array.from({ length: 50 }, (_, i) => ({ e: { ts: i, stream: 'stdout', text: 'abc line ' + i } }));
  resetEsc();
  const htmls = await lib.pageHtmls(items);
  assert.equal(htmls.length, 50);
  assert.ok(htmls[0].includes('<mark>abc</mark>'));
  assert.ok(countEsc() <= 2, `50 行批次高亮正则最多编译 1~2 次（escapeRe 实际调用 ${countEsc()} 次，旧每行编译为 50 次）`);
});

test('B07 SOL-103：执行真实 ansi-worker handler 与主线程过滤在 regex/字面/非法正则下索引完全一致', async () => {
  const ansiMod = await import('../../src/js/ansi-lib.js');
  const { createLogRenderLib } = await import('../../src/js/components/log-render-lib.js');
  const filterMod = await import('../../src/js/log-filter-lib.js');
  assert.ok(typeof filterMod.filterIndices === 'function' || typeof filterMod.entryMatchesFilter === 'function', 'log-filter-lib 须导出共享过滤纯函数');

  const srcRaw = fs.readFileSync(path.join(ROOT, 'src/js/workers/ansi-worker.js'), 'utf8');
  assert.ok(srcRaw.includes('log-filter-lib'), 'ansi-worker 必须 import 共享过滤模块而非内联第二份过滤逻辑');
  const outbox = [];
  const sandbox = {
    __ansiMod: ansiMod, __filterMod: filterMod,
    console, postMessage: m => { outbox.push(m); }, onmessage: null,
  };
  const src = srcRaw.replace(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"];?/g, (all, names, spec) => {
    const target = spec.includes('ansi-lib') ? '__ansiMod' : '__filterMod';
    return 'const {' + names.replace(/\s+as\s+/g, ': ') + '} = ' + target + ';';
  });
  vm.runInNewContext(src, sandbox, { filename: 'ansi-worker-under-test.js' });
  assert.equal(typeof sandbox.onmessage, 'function');

  const entries = Array.from({ length: 2000 }, (_, i) => ({
    ts: i * 5,
    stream: i % 3 === 0 ? 'stderr' : 'stdout',
    text: (i % 7 === 0 ? 'errXYZtimeout ' : 'normal line ') + (i % 11 === 0 ? 'alpha beta ' : '') + (i % 13 === 0 ? 'bracket [ here ' : '') + 'num' + i,
  }));
  const cases = [
    { q: 'err.*timeout', regex: true, stream: 'all', from: 100, to: 9000 },
    { q: 'alpha beta', regex: false, stream: 'stderr', from: null, to: null },
    { q: '[invalid', regex: true, stream: 'all', from: null, to: null },
  ];
  for (const f of cases) {
    outbox.length = 0;
    sandbox.onmessage({ data: { id: -77, cmd: 'filter', entries, f: Object.assign({}, f) } });
    const reply = outbox.at(-1);
    assert.ok(reply && Array.isArray(reply.idxs), 'worker 过滤须回 idxs 数组');
    const workerIdxs = Array.from(reply.idxs);
    const h = mkRenderLib(createLogRenderLib, f, ansiMod.ansiToHtml);
    h.panes[0].replay = null;
    const mainIdxs = [];
    for (let i = 0; i < entries.length; i++) if (h.lib.filterEntry(entries[i], 0)) mainIdxs.push(i);
    assert.ok(mainIdxs.length > 0 || f.q !== 'err.*timeout', '正则用例主线程应命中样本（非全空假相等）');
    assert.deepEqual(workerIdxs, mainIdxs, `worker 与主线程索引集合不一致（f=${JSON.stringify(f)}，worker=${workerIdxs.length} vs main=${mainIdxs.length}）`);
  }

  // worker 高亮渲染大批一次编译输出正确
  outbox.length = 0;
  sandbox.onmessage({ data: { id: 9, lines: Array.from({ length: 60 }, () => ({ text: 'err value', stream: 'stdout', q: 'err', regex: false })) } });
  const rHtml = outbox.at(-1);
  assert.equal(rHtml.htmls.length, 60);
  assert.ok(rHtml.htmls.every(s => s.includes('<mark>err</mark>')));
});

function makeFakeEl(tag) {
  const el = {
    tagName: (tag || 'div').toUpperCase(), children: [], style: { cssText: '', height: '', display: '' }, dataset: {},
    innerHTML: '', textContent: '', value: '', scrollTop: 0, clientHeight: 200, scrollHeight: 1000, offsetHeight: 3800,
    isConnected: true, onscroll: null, firstElementChild: null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    querySelector() { return makeFakeEl('div'); },
    querySelectorAll() { return []; },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute() { return null; },
  };
  return el;
}

async function importLogPanelWithStubs(fakeWorkerImpl) {
  const bodies = { 0: makeFakeEl('div'), 1: makeFakeEl('div') };
  for (const k of [0, 1]) {
    const b = bodies[k];
    let html = '';
    Object.defineProperty(b, 'innerHTML', {
      get() { return html; },
      set(v) { html = String(v); b.children = []; b.firstElementChild = makeFakeEl('div'); b.children.push(b.firstElementChild); },
    });
  }
  const byId = new Map();
  const doc = {
    querySelector(sel) {
      const m = /\.log-body\[data-pane="(\d)"\]/.exec(String(sel));
      if (m) return bodies[Number(m[1])];
      if (String(sel).startsWith('.log-pane')) return null;   // 使 renderPane 安静早退
      return null;
    },
    querySelectorAll() { return []; },
    getElementById(id) { if (!byId.has(id)) byId.set(id, makeFakeEl('div')); return byId.get(id); },
    createElement(tag) { return makeFakeEl(tag); },
    documentElement: makeFakeEl('html'), body: makeFakeEl('body'), addEventListener() {}, removeEventListener() {},
  };
  const apiProxy = new Proxy({}, { get: (t, k) => (typeof k === 'string' ? (async () => []) : undefined) });
  globalThis.document = doc;
  globalThis.window = { api: apiProxy };
  globalThis.location = { href: 'http://localhost/index.html' };
  globalThis.Worker = fakeWorkerImpl;
  const storeMod = await import('../../src/js/store.js');
  const panelMod = await import('../../src/js/components/logPanel.js?b07test=' + Date.now() + Math.random());
  return { panelMod, storeMod, bodies, cleanup: () => { delete globalThis.document; delete globalThis.window; delete globalThis.location; delete globalThis.Worker; } };
}

test('B07 SOL-132：createTrailingRunner 在在途期间合并多次触发且 trailing 用最新参数补跑一次、maxConcurrent=1', async () => {
  const { createTrailingRunner } = await import('../../src/js/components/log-render-lib.js');
  assert.equal(typeof createTrailingRunner, 'function', 'log-render-lib 须导出 createTrailingRunner');
  const seen = [], conc = { cur: 0, max: 0 };
  const run = createTrailingRunner(async v => {
    conc.cur++; conc.max = Math.max(conc.max, conc.cur);
    seen.push(v);
    if (seen.length === 1) await sleep(40);
    conc.cur--;
  });
  const p1 = run('first');
  setTimeout(() => run('mid'), 5);
  setTimeout(() => run('last'), 12);
  await p1;
  assert.deepEqual(seen, ['first', 'last'], '在途期间的 mid 被合并、last 作为 trailing 补跑（不能静默丢弃）');
  assert.equal(conc.max, 1, '布局执行不重叠（maxConcurrent=1）');
  assert.equal(run.isRunning(), false);
});

test('B07 SOL-044：renderLogBody 代次守卫拒绝迟到旧 worker 结果覆盖新渲染，快照不受中途 push 错位影响', async () => {
  const instances = [];
  class FakeW {
    constructor() { this.sent = []; this.onmessage = null; instances.push(this); }
    postMessage(m) { this.sent.push(m); }
  }
  const { panelMod, storeMod, bodies, cleanup } = await importLogPanelWithStubs(FakeW);
  try {
    assert.equal(typeof panelMod.renderLogBody, 'function', 'logPanel 须导出 renderLogBody 供独立验证');
    assert.equal(typeof panelMod.setPaneTab, 'function', 'logPanel 须导出 setPaneTab 供设置面板 tab');
    const tabId = 'svc-b07-seq';
    storeMod.state.logs[tabId] = Array.from({ length: 500 }, (_, k) => ({ ts: 1000 + k, stream: 'stdout', text: 'BASE-' + k }));
    panelMod.setPaneTab(0, tabId);
    await sleep(30);   // 等 setPaneTab 自动渲染完毕（小数据路径或 worker 路径）
    const w = instances.at(-1);
    assert.ok(w, '大数据过滤走 worker（fake Worker 被实例化）');

    // 显式开始两次手动 renderLogBody：第 1 次慢（挂起 worker），第 2 次快（先回包）
    w.sent.length = 0;
    const body = bodies[0];
    const p1 = panelMod.renderLogBody(0, { prevH: 1000, prevTop: 0 });
    assert.equal(w.sent.filter(x => x.cmd === 'filter').length >= 1, true, 'renderLogBody 向 worker 发起过滤');
    const m1 = w.sent.filter(x => x.cmd === 'filter')[0];

    // 在 await 期间往活数组中间插入数据（splice 改变下标），worker 索引相对旧快照
    storeMod.state.logs[tabId].splice(0, 20, ...Array.from({ length: 20 }, (_, k) => ({ ts: 50 + k, stream: 'stdout', text: 'INSERTED-' + k })));
    const p2 = panelMod.renderLogBody(0, { prevH: 1000, prevTop: 0 });
    const filters2 = w.sent.filter(x => x.cmd === 'filter');
    const m2 = filters2[filters2.length - 1];
    assert.notEqual(m1.id, m2.id, '两次渲染请求 id 不同');

    // 第 2 次先回包（选 BASE-10 所在索引 10 在 p2 快照中对应元素）
    const idx2 = [30, 31, 32];   // 映射后文本含预期标记
    w.onmessage({ data: { id: m2.id, idxs: idx2 } });
    await p2;
    await sleep(60);
    const htmlAfterSecond = body.firstElementChild.children.map(c => c.innerHTML).join('|');
    assert.ok(htmlAfterSecond.length > 0, '第 2 次渲染已写入虚拟列表内容');

    // 第 1 次迟到回包（索引指向文本 INSERTED / 旧不同位置）→ 不得覆盖第 2 次已完成的 DOM 与 onscroll
    const beforeLateHtml = body.firstElementChild.children.map(c => c.innerHTML).join('|');
    const onscrollBefore = body.onscroll;
    w.onmessage({ data: { id: m1.id, idxs: [0, 1, 2] } });
    await p1;
    await sleep(60);
    const afterLateHtml = body.firstElementChild.children.map(c => c.innerHTML).join('|');
    assert.equal(afterLateHtml, beforeLateHtml, '迟到旧渲染不得覆盖更新渲染的 DOM');
    assert.equal(body.onscroll, onscrollBefore, '迟到旧渲染不得覆盖新渲染的 onscroll');
    void idx2; void htmlAfterSecond;
  } finally { cleanup(); }
});

test('B07 SOL-132b：虚拟滚动 layout 保留未变化页 DOM 节点（差集更新而非 innerHTML 全清重建）', async () => {
  class FakeW {
    constructor() { this.onmessage = null; }
    postMessage(m) {
      if (m.cmd === 'filter') {
        setTimeout(() => { if (this.onmessage) this.onmessage({ data: { id: m.id, idxs: (m.entries || []).map((_, i) => i) } }); }, 1);
      } else {
        setTimeout(() => {
          if (!this.onmessage) return;
          const htmls = (m.lines || []).map(l => (l ? '<div class="log-line">' + String(l.text) + '</div>' : ''));
          this.onmessage({ data: { id: m.id, htmls } });
        }, 1);
      }
    }
  }
  const { panelMod, storeMod, bodies, cleanup } = await importLogPanelWithStubs(FakeW);
  try {
    assert.equal(typeof panelMod.renderLogBody, 'function');
    const tabId = 'svc-b07-vp';
    storeMod.state.logs[tabId] = Array.from({ length: 1200 }, (_, k) => ({ ts: 1000 + k, stream: 'stdout', text: 'ROW-' + k }));
    panelMod.setPaneTab(0, tabId);
    await sleep(60);
    const body = bodies[0];
    await panelMod.renderLogBody(0, { prevH: 1000, prevTop: 0 });
    await sleep(80);
    const vl = body.firstElementChild;
    const beforeNodes = vl.children.slice();
    assert.ok(beforeNodes.length > 0, '虚拟列表挂载了页面节点');

    // 触发滚动布局（位置不变），相同子页 DOM 节点应复用而非全部重建
    body.scrollTop = body.scrollTop;
    if (typeof body.onscroll === 'function') body.onscroll();
    await sleep(80);
    assert.equal(body.firstElementChild, vl, 'layout 不得重建虚拟列表容器');
    const afterNodes = vl.children.slice();
    const reused = beforeNodes.filter(n => afterNodes.includes(n)).length;
    assert.ok(reused >= beforeNodes.length, `未变化子页 DOM 节点应全部复用（复用 ${reused}/${beforeNodes.length}）`);
  } finally { cleanup(); }
});

test('B07 SOL-120：PTY onData 主进程合批减少 IPC 且保序、退出 flush 不丢尾批，渲染层 appendPtyData 高水位摊还裁剪', async () => {
  const sent = [];
  let procRef = null;
  const mkProc = () => {
    const p = new (require('events').EventEmitter)();
    p.pid = 9123; p.stdout = new (require('events').EventEmitter)(); p.stderr = new (require('events').EventEmitter)();
    p.kill = () => {}; p.write = () => {}; p.resize = () => {};
    p.onData = cb => { p._dataCb = cb; };
    p.onExit = cb => { p._exitCb = cb; };
    procRef = p;
    return p;
  };
  const ptyMod = { spawn: () => mkProc() };
  const ps = createProcessService({
    getDb: () => ({ services: [{ id: 'pty-s1', name: 'pty', path: os.tmpdir(), host: 'local', type: 'node', env: [], commands: [{ id: 'c', cmd: 'node', enabled: true }], health: { type: 'none' } }], terminals: [], settings: { launchMode: 'embedded' } }),
    send: (ch, p) => { if (ch === 'pty:data') sent.push(p.data); }, t: k => k, pushLog() {}, rotateIfNeeded() {}, sanitizeDeep: v => v,
    resolveEnvValue: v => v, whichSync: () => null, asQuote: s => s, ptyMod, vault: { key: null, data: { secrets: {} } },
    recordLaunch() {}, recordExit() {}, notifyEvent() {}, evalEventAlerts() {}, startHealth() {}, stopHealth() {}, waitReady: async () => true,
    cancelAutoRestart() {}, maybeAutoRestart() {}, startMetrics() {}, stopMetrics() {}, getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    platform: 'win32', ptyBatchMs: 25,
  });
  const r = ps.launchServiceById('pty-s1', 'embedded');
  assert.equal(r.ok, true, 'pty launch 成功: ' + JSON.stringify(r));
  for (let i = 0; i < 12; i++) procRef._dataCb('P' + i + '|');
  await sleep(80);
  assert.ok(sent.length < 12, `12 个连续 PTY chunk 应合批发送（实际 pty:data 次数 ${sent.length}）`);
  assert.equal(sent.join(''), Array.from({ length: 12 }, (_, i) => 'P' + i + '|').join(''), '合批后数据严格保序完整');

  // 停止/退出时 flush 尾批
  sent.length = 0;
  procRef._dataCb('TAIL-A|');
  procRef._dataCb('TAIL-B|');
  procRef._exitCb({ exitCode: 0 });
  await sleep(60);
  assert.ok(sent.join('').includes('TAIL-A') && sent.join('').includes('TAIL-B'), '退出时尾批 PTY 数据不丢失');
  assert.equal(ps.running.has('pty-s1'), false);

  // 渲染端高水位摊还裁剪（通过无 Worker 小状态环境导入 logPanel）
  const { panelMod, storeMod, cleanup } = await importLogPanelWithStubs(class { postMessage() {} });
  try {
    assert.equal(typeof panelMod.appendPtyData, 'function');
    const id = 'pty-amort-x';
    panelMod.appendPtyData(id, 'x'.repeat(450000));
    assert.equal(storeMod.state.raw[id].length, 450000, '未超 480KB 高水位不做 slice 全拷贝');
    panelMod.appendPtyData(id, 'y'.repeat(60000));
    assert.equal(storeMod.state.raw[id].length, 400000, '超过 480KB 高水位一次性裁回 400KB 尾部');
    assert.ok(storeMod.state.raw[id].endsWith('y'.repeat(100)), '裁剪后保留最新尾部');
  } finally { cleanup(); }
});

test('B07 SOL-117 + SOL-089：日志磁盘写按 50ms/200 条批量合并减少 appendFile 次数，慢盘下「追加→清空→追加」最终只含清空后新日志', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b07-logs-'));
  const logsDir = path.join(tmp, 'logs'), anDir = path.join(tmp, 'an');
  fs.mkdirSync(logsDir, { recursive: true }); fs.mkdirSync(anDir, { recursive: true });
  const svcId = 'abcdef12';
  const logFile = path.join(logsDir, svcId + '.log');
  fs.writeFileSync(logFile, '');
  let appendCalls = 0, inFlight = 0, maxInFlight = 0;
  const slowFsp = Object.assign({}, fsp, {
    appendFile: async (file, data, enc) => {
      appendCalls++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(12);
      try { return await fsp.appendFile(file, data, enc); } finally { inFlight--; }
    },
  });
  const logSvc = createLogService({
    getDb: () => ({ services: [{ id: svcId }] }), send() {}, logsDir: () => logsDir, analysisDir: () => anDir,
    isValidServiceId: isValidId, sanitizeDeep: v => v, t: k => k, dialog: {}, getAnyWin: () => null, getDownloadsDir: () => tmp,
    proposeAction: async () => ({}), onOtlp: () => {}, isQuitting: () => false,
    fsp: slowFsp, fileBatchMs: 25,
  });

  const dataSvc = createDataService({
    getDb: () => ({ services: [] }), saveDb() {}, hasCycle: () => false, t: k => k, auditLog() {},
    app: { getPath: () => tmp }, healthState: new Map(), fts: { ready: false }, vault: {}, running: new Map(),
    logBuf: new Map(), logWriteQ: logSvc.logWriteQ, logWriteDepth: logSvc.logWriteDepth, logBatcher: logSvc.logBatcher,
    errClusters: new Map(), clusterDirty: new Set(), analysisDir: () => anDir, logsDir: () => logsDir,
    isValidServiceId: isValidId, writeLogFileSerial: (id, fn) => logSvc.writeLogFileSerial(id, fn),
  });

  try {
    assert.equal(typeof logSvc.writeLogFileSerial, 'function', 'log-service 须导出 writeLogFileSerial');
    assert.equal(typeof logSvc.flushAllLogWrites, 'function', 'log-service 须导出 flushAllLogWrites');
    for (let i = 0; i < 100; i++) logSvc.pushLog(svcId, 'stdout', 'BATCH-' + i);
    await logSvc.flushAllLogWrites();
    await sleep(40);
    const t1 = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).text);
    assert.deepEqual(t1, Array.from({ length: 100 }, (_, i) => 'BATCH-' + i), '100 条批量落盘顺序与完整性');
    assert.ok(appendCalls <= 15, `100 条日志应合并为少量 appendFile 批次（实际 appendFile 调用 ${appendCalls} 次）`);
    assert.ok(maxInFlight <= 1, '同一服务文件写入不并发重叠');

    // 慢盘下：追加 40 → 立即 clearServiceLogs（不等在途写）→ 追加 20，最终只含清空后的 20 条且顺序完整
    appendCalls = 0;
    for (let i = 0; i < 40; i++) logSvc.pushLog(svcId, 'stdout', 'OLD-' + i);
    await sleep(5);   // 让部分 appendFile 已进入慢写中
    const clr = dataSvc.clearServiceLogs(svcId);
    assert.deepEqual(clr, { ok: true });
    for (let i = 0; i < 20; i++) logSvc.pushLog(svcId, 'stdout', 'NEW-' + i);
    await logSvc.flushAllLogWrites();
    await sleep(250);
    const after = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).text);
    assert.deepEqual(after, Array.from({ length: 20 }, (_, i) => 'NEW-' + i), `清空后最终文件只含清空后新追加的 20 条（无旧日志复活/丢行），实际行数 ${after.length}`);

    // agent-service prune-logs 与 restoreLogs 也走串行写接口（spy 验证接入）
    const serialCalls = [];
    const agSvc = createAgentService({
      getDb: () => ({ services: [], settings: {}, agentProposals: [] }), saveDb() {}, uuid: () => 'u', sanitizeDeep: v => v,
      isValidServiceId: isValidId, t: k => k, auditLog() {}, send() {}, pushLog() {}, running: new Map(),
      launchServiceById: () => ({ ok: true }), stopServiceById: () => ({ ok: true }), killTree() {},
      logBuf: new Map(), logBatcher: { discard() {} }, logLimit: 50, fts: { ready: false }, analysisDir: () => anDir, logsDir: () => logsDir,
      writeLogFileSerial: (id, fn) => { serialCalls.push(id); return logSvc.writeLogFileSerial(id, fn); },
    });
    const pr = await agSvc.AGENT_ACTIONS['prune-logs'].run({ serviceId: svcId });
    assert.equal(pr, 'pruned (backed up)');
    await logSvc.flushAllLogWrites();
    await sleep(80);
    const rRes = await agSvc.restoreLogs({ serviceId: svcId });
    assert.equal(rRes.ok, true, 'restoreLogs 成功: ' + JSON.stringify(rRes));
    assert.ok(serialCalls.length >= 2, `agent prune 与 restore 均使用串行写链（实际 serialCalls=${serialCalls.length}）`);
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('B07 SOL-124：clusterFeed 单条新错误样本只执行一次 ANSI 剥离', () => {
  const stripPath = require.resolve('../../scripts/stripansi-lib.js');
  const logPath = require.resolve('../../scripts/log-service.js');
  const origStripMod = require(stripPath);
  const origStripFn = origStripMod.stripAnsi;
  const origLogCache = require.cache[logPath];
  let calls = 0;
  try {
    origStripMod.stripAnsi = s => { calls++; return origStripFn(s); };
    delete require.cache[logPath];
    const { createLogService } = require('../../scripts/log-service.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b07-cl-'));
    const ls = createLogService({
      getDb: () => ({ services: [] }), send() {}, logsDir: () => tmp, analysisDir: () => tmp,
      isValidServiceId: isValidId, t: k => k, proposeAction: async () => ({}), isValidServiceIdIn: undefined,
    });
    calls = 0;
    ls.clusterFeed('abcdef12', { ts: 1, stream: 'stderr', text: ESC + '[31mError boom at /tmp/x.js\x1b[0m' });
    assert.equal(calls, 1, `新错误聚类样本 ANSI 剥离只应执行 1 次（实际 ${calls} 次）`);
    const rec = [...ls.errClusters.get('abcdef12').values()][0];
    assert.ok(rec && rec.sample.startsWith('Error boom'), '样本内容保持正确');
    fs.rmSync(tmp, { recursive: true, force: true });
  } finally {
    origStripMod.stripAnsi = origStripFn;
    delete require.cache[logPath];
    if (origLogCache) require.cache[logPath] = origLogCache;
  }
});

function startFtsSession(dir, timeoutMs = 20000) {
  const w = new Worker(new URL(pathToFileURL(path.join(ROOT, 'scripts/fts-worker.js')).href), { workerData: { dir } });
  const inbox = [];
  const state = { exited: false, exitCode: null, stderr: '' };
  w.on('message', m => inbox.push(m));
  w.on('exit', c => { state.exited = true; state.exitCode = c; });
  w.on('error', e => { state.stderr += '\nERR:' + e.message; });
  w.stderr && w.stderr.on('data', d => { state.stderr += String(d); });

  const waitMsg = pred => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const m = inbox.find(pred);
      if (m) { clearInterval(iv); resolve(m); return; }
      if (state.exited) { clearInterval(iv); reject(new Error('fts worker 提前退出 code=' + state.exitCode + ' stderr=' + state.stderr.slice(-300))); return; }
      if (Date.now() - t0 > timeoutMs) { clearInterval(iv); reject(new Error('fts worker 等待消息超时 stderr=' + state.stderr.slice(-300))); }
    }, 20);
  });
  return {
    w, state, inbox,
    ready: () => waitMsg(m => m.cmd === 'ready'),
    search: (ref, p) => { w.postMessage({ cmd: 'search', ref, p }); return waitMsg(m => m.cmd === 'result' && m.ref === ref).then(m => m.payload); },
    persist: async () => { w.postMessage({ cmd: 'persist' }); return waitMsg(m => m.cmd === 'persisted' || m.cmd === 'persistedPartial'); },
    close: async () => { try { await w.terminate(); } catch {} },
  };
}

test('B07 SOL-013：FTS search limit 负数/小数钳制正整数，异常 search 参数不崩 worker 且回结构化结果', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b07-fts13-'));
  const lines = Array.from({ length: 10 }, (_, i) => JSON.stringify({ text: 'beta line ' + i, ts: 100 + i, stream: 'stdout' }));
  fs.writeFileSync(path.join(dir, 'svc-a.log'), lines.join('\n') + '\n');
  const s = startFtsSession(dir);
  try {
    await s.ready();
    const rNeg = await s.search(1, { q: 'beta', limit: -5 });
    assert.equal(rNeg.ok, true);
    assert.equal(rNeg.results.length, 1, `limit=-5 钳制到下限 1 返回 1 条（实际 ${rNeg.results.length}）`);
    assert.equal(s.state.exited, false, 'limit=-5 后 worker 存活');

    const rFloat = await s.search(2, { q: 'beta', limit: 1.5 });
    assert.equal(rFloat.ok, true, 'limit=1.5 不抛 SQLite datatype mismatch');
    assert.equal(rFloat.results.length, 1, 'limit=1.5 取整为 1');
    assert.equal(s.state.exited, false, 'limit=1.5 后 worker 存活');

    const rBig = await s.search(3, { q: 'beta', limit: 99999 });
    assert.equal(rBig.results.length, 10, 'limit 超上限仍正常返回现有 10 行（≤500）');
  } finally { await s.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});

test('B07 SOL-065 + SOL-118：persist 分片部分失败保留失败分片于 dirty 且不谎报全部成功、重试成功后清 dirty；哈希用内存 Buffer 不重读磁盘', async () => {
  const libPath = path.join(ROOT, 'scripts/fts-persist-lib.js');
  assert.ok(fs.existsSync(libPath), '新增纯函数 scripts/fts-persist-lib.js');
  const { persistShards } = require(libPath);
  assert.equal(typeof persistShards, 'function');
  assert.ok(!fs.readFileSync(libPath, 'utf8').includes('readFileSync'), 'persistShards 内部不得 readFileSync 重读已写文件');

  const dirty = new Set([0, 1, 2]);
  const cp = { files: { 'fts-0.db': 'old0', 'fts-1.db': 'prev-hash-1', 'fts-2.db': 'old2' } };
  let failOnce = true;
  const r1 = persistShards([...dirty], {
    pathFor: sh => `ftsn:${sh}`,
    exportBuf: sh => Buffer.from('export-shard-' + sh),
    writeAtomic: (target, buf) => { if (target === 'ftsn:1' && failOnce) throw new Error('disk full'); void buf; },
    sha256Buf: b => crypto.createHash('sha256').update(b).digest('hex'),
    cp,
  });
  assert.deepEqual(r1.okShards.slice().sort(), [0, 2]);
  assert.equal(r1.failedShards.length, 1);
  assert.equal(r1.files['fts-1.db'], 'prev-hash-1', '失败分片 checkpoint hash 不被污染');
  for (const sh of r1.okShards) dirty.delete(sh);
  assert.deepEqual([...dirty], [1], '只有成功落盘的分片从 dirty 移除，失败分片保留待重试');

  failOnce = false;
  const r2 = persistShards([...dirty], { pathFor: sh => `ftsn:${sh}`, exportBuf: sh => Buffer.from('export-shard-' + sh), writeAtomic: () => {}, sha256Buf: b => crypto.createHash('sha256').update(b).digest('hex'), cp: { files: r1.files } });
  for (const sh of r2.okShards) dirty.delete(sh);
  assert.equal(dirty.size, 0, '重试成功后 dirty 清空');

  const workerSrc = fs.readFileSync(path.join(ROOT, 'scripts/fts-worker.js'), 'utf8');
  assert.ok(!workerSrc.includes('sha256File('), 'fts-worker 不再每次全量读盘计算 sha256File');
  const pStart = workerSrc.indexOf('function persist(');
  const pBody = workerSrc.slice(pStart, workerSrc.indexOf('\n}', pStart) + 2);
  assert.ok(pBody.includes("cmd: 'persisted'") && pBody.includes('dirty.size === 0'), 'persist 仅在 dirty 全部清空时发送干净 persisted 回执');
  assert.ok(!pBody.includes('readFileSync(cpFile'), 'persist 不每次同步重读 checkpoint JSON 文件');
});

test('B07 SOL-077：checkpoint 损坏/缺失且 fts 分片字节损坏时 worker 不 exit(1)，重建后检索恢复到全量行', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b07-fts77-'));
  const shardOf = id => [...String(id)].reduce((a, c) => a + c.charCodeAt(0), 0) % 4;
  const ids = [0, 1, 2, 3].map(sh => { let n = sh + 1; while (shardOf('svc-' + n) !== sh) n += 4; return 'svc-' + n; });
  for (const id of ids) {
    const lines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ text: 'hello canaryword ' + id + '-' + i, ts: 1000 + i, stream: 'stdout' }));
    fs.writeFileSync(path.join(tmp, id + '.log'), lines.join('\n') + '\n');
  }
  try {
    // 首启生成持久化分片与 checkpoint
    const s1 = startFtsSession(tmp, 25000);
    await s1.ready();
    await s1.persist();
    await s1.close();

    // 场景 A（SOL-118 保护未削弱）：篡改分片字节但保留 checkpoint → sha256 不匹配识别并重建
    const db0 = path.join(tmp, 'fts-0.db');
    fs.writeFileSync(db0, Buffer.alloc(fs.statSync(db0).size, 0x5A));
    const s2 = startFtsSession(tmp, 25000);
    try {
      await s2.ready();
      const r1 = await s2.search(11, { q: 'canaryword' });
      assert.equal(r1.results.length, 20, '场景 A 哈希篡改识别后从 .log 重建回 20 行');
      await s1.persist ? Promise.resolve() : Promise.resolve();
      await s2.persist();
    } finally { await s2.close(); }

    // 场景 B（SOL-077 核心）：再次写坏分片并删除 checkpoint → worker 不 exit(1)，重建 ready 且 20 行
    fs.writeFileSync(db0, Buffer.alloc(fs.statSync(db0).size, 0x5A));
    try { fs.unlinkSync(path.join(tmp, 'fts-checkpoint.json')); } catch {}
    const s3 = startFtsSession(tmp, 25000);
    try {
      await s3.ready();
      assert.equal(s3.state.exited, false, '坏分片且无 checkpoint 时 worker 不得退出');
      const r2 = await s3.search(12, { q: 'canaryword' });
      assert.equal(r2.results.length, 20, `坏分片+无 checkpoint 重建后搜索 canaryword 应为 20 行（实际 ${r2.results.length}）`);
    } finally { await s3.close(); }
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('B07 SOL-039 + SOL-106：SIEM OTLP 单批互斥+超时+自动重排排空剩余批次；JSON 形态凭据脱敏', async () => {
  let inFlight = 0, maxInFlight = 0;
  const reqBodies = [], optsSeen = [];
  const fwd = createSiemForwarder({
    getConfig: () => ({ observability: { siem: { enabled: true, mode: 'otlp', url: 'http://collector.local/v1/logs', service: 'svc', minSeverity: 'info' } } }),
    fetchFn: async (url, opts) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      optsSeen.push(opts);
      await sleep(15);
      inFlight--;
      reqBodies.push(JSON.parse(opts.body));
      return { ok: true, status: 200 };
    },
    schedule: (fn) => setTimeout(fn, 5),
    maxBatch: 50,
  });
  const detailOf = i => 'ID_' + String(i).padStart(3, '0') + '_END';
  for (let i = 0; i < 120; i++) fwd.forward({ action: 'service.save', detail: detailOf(i) });
  await sleep(8);   // 首批 fetch 在途期间继续入队
  for (let i = 120; i < 160; i++) fwd.forward({ action: 'service.save', detail: detailOf(i) });

  const drained = await waitFor(() => { const s = fwd.stats(); return s.queued === 0 && s.sent === 160; }, 4000);
  assert.equal(drained, true, `flush 停止触发后剩余 >50 条目也被自动排空（stats=${JSON.stringify(fwd.stats())}）`);
  assert.equal(maxInFlight, 1, `SIEM OTLP 最大同时在途请求数必须为 1（实际 ${maxInFlight}）`);
  assert.equal(fwd.stats().dropped, 0, '成功发送无丢批');
  assert.ok(optsSeen.length > 0 && optsSeen.every(o => o.signal && typeof o.signal.aborted === 'boolean'), '每批 OTLP fetch 均带超时 AbortSignal');

  // 校验 160 条不重复不丢失（按 detail 唯一 ID 统计）
  const seenIds = new Map();
  for (const b of reqBodies) {
    const recs = (b.resourceLogs[0].scopeLogs[0].logRecords || []).map(r => r.body.stringValue);
    for (const txt of recs) { const m = /ID_\d{3}_END/.exec(String(txt)); if (m) seenIds.set(m[0], (seenIds.get(m[0]) || 0) + 1); }
  }
  assert.equal(seenIds.size, 160, `160 条审计事件全部发送（去重后 ${seenIds.size}）`);
  assert.ok([...seenIds.values()].every(n => n === 1), '互斥调度不重复发送同一条目');

  // 显式并发 flush 同样互斥
  for (let i = 200; i < 210; i++) fwd.forward({ action: 'service.save', detail: detailOf(i) });
  await Promise.all([fwd.flush(), fwd.flush(), fwd.flush()]);
  assert.equal(maxInFlight, 1, '并发手动调用 flush 时仍互斥不并发在途');

  // SOL-106：JSON 引号键名与 object 输入脱敏
  const sJson = redactSiemDetail('{"password":"s3cr3t","token":"tok123"}', 500);
  assert.ok(!sJson.includes('s3cr3t') && !sJson.includes('tok123'), `JSON 键名凭据须脱敏: ${sJson}`);
  const sKv = redactSiemDetail('password=s3cr3t token=abc123', 500);
  assert.ok(!sKv.includes('s3cr3t') && !sKv.includes('abc123') && sKv.includes('token=***'), `key=value 仍脱敏且保留前缀: ${sKv}`);
  const sObj = redactSiemDetail({ password: 's3cr3t', token: 'tok123', nested: { apiKey: 'key999' } }, 500);
  assert.ok(!String(sObj).includes('s3cr3t') && !String(sObj).includes('tok123') && !String(sObj).includes('key999'), '结构化对象递归按键脱敏');
});

test('B07 SOL-071：lsmctl search 输出读取 worker 返回的 h.snip 字段（stdout 含摘要正文）', async () => {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/v1/search')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, results: [{ ts: 1, service: 'abcd1234', stream: 'stdout', snip: '⟦命中⟧B07_SNIP_TEXT' }] }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const r = await new Promise((resolve, reject) => {
      const c = cp.spawn(process.execPath, [path.join(ROOT, 'scripts/lsmctl.js'), 'search', '测试词'], {
        env: Object.assign({}, process.env, { LSM_API: `http://127.0.0.1:${port}`, LSM_TOKEN: 'tok-b07' }), stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      const to = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} reject(new Error('lsmctl timeout: ' + stdout + ' ' + stderr)); }, 12000);
      c.stdout.on('data', d => { stdout += String(d); });
      c.stderr.on('data', d => { stderr += String(d); });
      c.on('error', reject);
      c.on('exit', code => { clearTimeout(to); resolve({ status: code, stdout, stderr }); });
    });
    assert.equal(r.status, 0, 'lsmctl search exit 0: ' + r.stderr);
    assert.ok(r.stdout.includes('abcd1234'), 'stdout 含 service id');
    assert.ok(r.stdout.includes('B07_SNIP_TEXT') && r.stdout.includes('命中'), `stdout 含 snip 摘要内容（实际 stdout: ${JSON.stringify(r.stdout)}）`);
  } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); }
});
