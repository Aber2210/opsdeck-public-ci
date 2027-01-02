/** N208-B5：FTS 水位/清理/轮转索引一致性 + 配置 apply 引用/模板/事务共锁 + 日志清屏与删除分离 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');
const { pathToFileURL } = require('node:url');
const { createConfigService, cleanupRemovedServiceRefs } = require('../../scripts/config-service.js');
const { createLogService } = require('../../scripts/log-service.js');
const { createDataService } = require('../../scripts/data-service.js');

const WURL = new URL(pathToFileURL(path.join(__dirname, '..', '..', 'scripts', 'fts-worker.js')).href);
const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const ID_B = 'aaaaaaaa-2222-4222-8222-222222222222';

function withTimeout(p, ms, label) {
  let t = null;
  return Promise.race([
    p,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout: ' + label)), ms); }),
  ]).finally(() => { if (t) clearTimeout(t); });
}

function startFtsWorker(dir) {
  const w = new Worker(WURL, { workerData: { dir } });
  return withTimeout(new Promise((resolve, reject) => {
    const onMsg = m => { if (m.cmd === 'ready') { w.off('error', reject); resolve(w); } };
    w.on('message', onMsg);
    w.once('error', reject);
  }), 30000, 'fts ready').then(w, e => { w.terminate().catch(() => {}); throw e; });
}

function ftsRpc(w, msg, waitCmd) {
  return withTimeout(new Promise(resolve => {
    const onMsg = m => {
      if (m.cmd !== waitCmd) return;
      if (waitCmd === 'result' && m.ref !== msg.ref) return;
      w.off('message', onMsg);
      resolve(m);
    };
    w.on('message', onMsg);
    w.postMessage(msg);
  }), 30000, waitCmd);
}

async function searchAll(w, q) {
  const r = await ftsRpc(w, { cmd: 'search', ref: 'r-' + Math.random(), p: { q, limit: 100 } }, 'result');
  assert.equal(r.payload.ok, true);
  return r.payload.results;
}

test('FTS live insert 落盘后水位同步：重启零重复 + 未投递 insert 的重启补齐', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n208b5-fts-'));
  const id = 'abcdef12-9999-4999-8999-999999999999';
  const log = path.join(dir, id + '.log');
  const workers = [];
  const openW = async () => { const w = await startFtsWorker(dir); workers.push(w); return w; };
  try {
    fs.writeFileSync(log, JSON.stringify({ ts: 1000, stream: 'stdout', text: 'seedterm alpha' }) + '\n');
    let w = await openW();
    await ftsRpc(w, { cmd: 'persist' }, 'persisted');
    /* 主进程真实并发形态：.log 追加 + postMessage insert 同时发生 */
    const liveLine = { ts: 1001, stream: 'stdout', text: 'unicornbeta live' };
    fs.appendFileSync(log, JSON.stringify(liveLine) + '\n', 'utf8');
    w.postMessage({ cmd: 'insert', id, entry: liveLine });
    await searchAll(w, 'unicornbeta');   /* 消息顺序屏障：确保 insert 已在 worker 内执行完 */
    await ftsRpc(w, { cmd: 'persist' }, 'persisted');
    await w.terminate();
    workers.length = 0;

    w = await openW();   /* 重启：磁盘分片已含 2 行，meta 水位也必须=2，不得重灌 */
    const r1 = await searchAll(w, 'unicornbeta');
    assert.equal(r1.length, 1, 'live insert 已落盘并持久化后重启不得重复：' + JSON.stringify(r1));
    assert.equal((await searchAll(w, 'seedterm')).length, 1);

    /* 对照：未投递 insert 的日志行仍由重启 migrate 补齐且仅 1 条 */
    fs.appendFileSync(log, JSON.stringify({ ts: 1002, stream: 'stdout', text: 'deltaword offline' }) + '\n', 'utf8');
    await w.terminate();
    workers.length = 0;
    w = await openW();
    assert.equal((await searchAll(w, 'deltaword')).length, 1, '未投递 insert 的行重启 migrate 后应恰好 1 条');
    assert.equal((await searchAll(w, 'unicornbeta')).length, 1, '既有 live 行重启后仍不重复');
  } finally {
    for (const w of workers) await w.terminate().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, { timeout: 90000 });

function mkClearDataService({ fts, send, writeLogFileSerial } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n208b5-clr-'));
  fs.writeFileSync(path.join(tmp, 'svc.log'), 'x\n');
  const logBuf = new Map(), errClusters = new Map(), clusterDirty = new Set();
  const svc = createDataService({
    getDb: () => ({ services: [] }), saveDb() {}, hasCycle: () => false, t: k => k, auditLog() {},
    app: { getPath: () => tmp }, healthState: new Map(), fts: fts || { ready: false }, vault: {}, running: new Map(),
    urlState: new Map(), ptyMod: null, logBuf, logWriteQ: new Map(), logWriteDepth: new Map(),
    logBatcher: { discard() {} }, errClusters, clusterDirty, analysisDir: () => tmp, logsDir: () => tmp,
    isValidServiceId: s => /^[a-zA-Z0-9-]+$/.test(String(s)) && !String(s).includes('..'),
    stopServiceById: () => ({ ok: true }), launchServiceById: () => ({}), killTree() {}, broadcastStatus() {},
    whichSync: () => null,
    send,
    writeLogFileSerial: writeLogFileSerial || ((id, fn) => Promise.resolve(fn()).catch(() => {})),
  });
  return { svc, tmp, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('clearServiceLogs 同步清理 FTS 队列、投递 invalidate 并广播 logs:invalidated（未 ready 也不丢）', () => {
  const posted = [], sent = [];
  const q = [{ id: ID_A, entry: { text: 'a' } }, { id: ID_B, entry: { text: 'b' } }, { id: ID_A, entry: { text: 'a2' } }];
  const fts = { ready: true, worker: { postMessage: m => posted.push(m) }, queue: q };
  const h = mkClearDataService({ fts, send: (ch, p) => sent.push([ch, p]) });
  try {
    const r = h.svc.clearServiceLogs(ID_A);   /* 必须同步返回精确 {ok:true} */
    assert.deepEqual(r, { ok: true });
    assert.equal(r instanceof Promise, false);
    assert.equal(fts.queue, q, 'queue 必须就地 splice 保持原引用');
    assert.deepEqual(q.map(x => x.id), [ID_B], '被清服务的待入队项全部移除，其它服务保留');
    assert.ok(posted.some(m => m.cmd === 'invalidate' && m.id === ID_A), 'ready 时立即投递 invalidate');
    assert.ok(sent.some(([ch, p]) => ch === 'logs:invalidated' && p && p.serviceId === ID_A), '广播 logs:invalidated');
  } finally { h.cleanup(); }

  /* worker 未 ready：不抛错，记入 pendingInvalidations */
  const fts2 = { ready: false, worker: null, queue: [{ id: ID_A, entry: {} }], pendingInvalidations: new Set() };
  const h2 = mkClearDataService({ fts: fts2 });
  try {
    assert.deepEqual(h2.svc.clearServiceLogs(ID_A), { ok: true });
    assert.equal(fts2.queue.length, 0);
    assert.ok(fts2.pendingInvalidations.has(ID_A), '未 ready 时记入 pendingInvalidations 待补发');
  } finally { h2.cleanup(); }

  /* fts 极简 mock（无 pendingInvalidations/worker/queue 完整结构）也不崩 */
  const h3 = mkClearDataService({ fts: { ready: false, queue: [] } });
  try { assert.deepEqual(h3.svc.clearServiceLogs(ID_A), { ok: true }); } finally { h3.cleanup(); }
});

test('log-service：未 ready 清空登记 pendingInvalidations 后 flush 补发 + 真实超阈值轮转触发 FTS invalidate', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n208b5-logsvc-'));
  const logsDir = path.join(tmp, 'logs'), anDir = path.join(tmp, 'an');
  fs.mkdirSync(logsDir, { recursive: true }); fs.mkdirSync(anDir, { recursive: true });
  const sent = [], posted = [];
  const id = 'abcdef12';
  const svc = createLogService({
    getDb: () => ({ services: [] }), send: (ch, payload) => sent.push({ ch, payload }),
    logsDir: () => logsDir, analysisDir: () => anDir,
    isValidServiceId: s => /^[a-f0-9]{8}$/.test(String(s)), sanitizeDeep: v => v, t: k => k,
    proposeAction: async () => ({}), isQuitting: () => true,
    maxLogBytes: 400, fileBatchMs: 10,
  });
  try {
    /* 1) 未 ready 时 clearServiceLogs 通过共享 fts 挂接记录待失效 id，ready 后 flush 投递 */
    svc.fts.ready = false; svc.fts.worker = null;
    const h = mkClearDataService({ fts: svc.fts });
    try { assert.deepEqual(h.svc.clearServiceLogs(id), { ok: true }); } finally { h.cleanup(); }
    svc.fts.worker = { postMessage: m => posted.push(m) };
    svc.fts.ready = true;
    if (typeof svc.flushFtsInvalidations === 'function') svc.flushFtsInvalidations();
    assert.ok(posted.some(m => m.cmd === 'invalidate' && m.id === id), 'ready 后应补发 pending invalidate');
    assert.equal(svc.fts.pendingInvalidations.size, 0, 'flush 后集合清空');

    /* 2) 正常小批量日志不触发 invalidate */
    await new Promise(r => setTimeout(r, 20));   /* 等步骤 1 clear 的截断后补发 invalidate 收尾 */
    posted.length = 0; sent.length = 0;
    svc.pushLog(id, 'stdout', 'tiny');
    svc.logBatcher.flush();
    await svc.flushAllLogWrites();
    assert.equal(posted.filter(m => m.cmd === 'invalidate').length, 0, '普通 pushLog 不应触发 invalidate');

    /* 3) 超阈值轮转真正截断文件后触发 invalidate + logs:invalidated */
    for (let i = 0; i < 30; i++) svc.pushLog(id, 'stdout', 'row-' + i + '-' + 'x'.repeat(50));
    svc.logBatcher.flush();
    await svc.flushAllLogWrites();
    assert.ok(posted.some(m => m.cmd === 'invalidate' && m.id === id), '轮转后须向 worker 发 invalidate：' + JSON.stringify(posted.map(m => m.cmd)));
    assert.ok(sent.some(x => x.ch === 'logs:invalidated' && x.payload && x.payload.serviceId === id), '轮转后须广播 logs:invalidated');

    /* 4) rotateIfNeeded 显式轮转同样触发 */
    fs.appendFileSync(path.join(logsDir, id + '.log'), ('z'.repeat(600) + '\n').repeat(2));
    posted.length = 0;
    await svc.rotateIfNeeded(id);
    assert.ok(posted.some(m => m.cmd === 'invalidate' && m.id === id), 'rotateIfNeeded 轮转后须 invalidate');
  } finally {
    svc.fts.worker = null; svc.fts.ready = false;
    await svc.flushAllLogWrites().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ---------- logPanel：清屏与删除历史分离（真实点击 handler + 最小 DOM stub） ---------- */
function fakeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(), children: [], style: {}, dataset: {},
    value: '', textContent: '', scrollTop: 0, clientHeight: 200, scrollHeight: 100, offsetHeight: 300,
    isConnected: true, firstElementChild: null, parentNode: null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild(c) { this.children.push(c); if (c) c.parentNode = this; return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
    remove() {}, setAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {}, focus() {},
    querySelector() { return fakeEl('div'); }, querySelectorAll() { return []; },
  };
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get() { return html; },
    set(v) { html = String(v); el.children = []; el.firstElementChild = fakeEl('div'); el.children.push(el.firstElementChild); },
  });
  if (el.tagName === 'TEMPLATE') el.content = { firstElementChild: fakeEl('div') };
  return el;
}

test('logPanel：clear 仅清屏不调 api.clearLogs；purgeLogs 连点两次才删除且跨服务不串确认', async () => {
  const clearCalls = [];
  const byId = new Map();
  const win = {
    api: new Proxy({
      clearLogs: async id => { clearCalls.push(id); return { ok: true }; },
      loadLogHistory: async () => ({ ok: true, items: [] }),
      saveSettings: async () => ({ ok: true }),
    }, { get: (t, k) => (k in t ? t[k] : async () => ({})) }),
  };
  const oldDoc = globalThis.document, oldWin = globalThis.window, oldRo = globalThis.ResizeObserver, oldRaf = globalThis.requestAnimationFrame;
  globalThis.window = win;
  globalThis.document = {
    getElementById(id) { if (!byId.has(id)) byId.set(id, fakeEl('div')); return byId.get(id); },
    querySelector(sel) {
      const s = String(sel);
      if (s.startsWith('.log-pane') || s.startsWith('.log-body')) return null;   /* 使 renderPane/renderLogBody 早退 */
      return fakeEl('div');
    },
    querySelectorAll() { return []; },
    createElement(t) { return fakeEl(t); },
    documentElement: fakeEl('html'), body: fakeEl('body'), addEventListener() {}, removeEventListener() {},
  };
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.requestAnimationFrame = fn => { setTimeout(fn, 0); return 0; };

  try {
    const { initLogPanel, setPaneTab } = await import('../../src/js/components/logPanel.js?n208b5=' + Date.now() + Math.random());
    const { state } = await import('../../src/js/store.js');
    const panel = document.getElementById('logpanel');
    let clickHandler = null;
    panel.addEventListener = (ev, fn) => { if (ev === 'click') clickHandler = fn; };
    initLogPanel();
    assert.ok(clickHandler, 'logPanel 注册 click handler');
    assert.ok(String(panel.innerHTML).includes('data-lact="purgeLogs"'), '工具栏须提供删除磁盘历史的独立按钮');

    const clickAct = (act, extra = {}) => {
      const btn = Object.assign({ dataset: Object.assign({ lact: act }, extra) }, { style: {} });
      clickHandler({ target: { closest: sel => (sel === '[data-lact]' ? btn : null) } });
      return btn;
    };
    const id1 = 'svc-one', id2 = 'svc-two';
    setPaneTab(0, id1);
    state.logs[id1] = [{ ts: 1, stream: 'stdout', text: 'l1' }]; state.raw[id1] = 'l1';
    clickAct('clear');
    assert.equal(clearCalls.length, 0, '普通清空按钮只清屏，绝不删磁盘历史');
    assert.deepEqual(state.logs[id1], []);

    state.logs[id1] = [{ ts: 2, stream: 'stdout', text: 'l2' }];
    clickAct('purgeLogs');
    assert.equal(clearCalls.length, 0, '删除历史第一次点击仅进入确认态');
    clickAct('purgeLogs');
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(clearCalls, [id1], '4 秒内第二次点击才调用一次 api.clearLogs');

    /* 不同服务之间不串确认 */
    setPaneTab(0, id1);
    state.logs[id1] = [{ ts: 3, stream: 'stdout', text: 'l3' }];
    clickAct('purgeLogs');
    setPaneTab(0, id2);
    clickAct('purgeLogs');
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(clearCalls, [id1], '切换 tab/服务后第一次点击不得触发另一服务的删除');
  } finally {
    globalThis.document = oldDoc;
    if (oldWin === undefined) delete globalThis.window; else globalThis.window = oldWin;
    if (oldRo === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = oldRo;
    if (oldRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = oldRaf;
  }
});

/* ---------- 配置服务：fixture ---------- */
function mkCfg(opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n208b5-cfg-'));
  const db = Object.assign({
    settings: { configRepo: { url: 'https://github.com/o/r.git', branch: 'main' }, configService: {} },
    services: [], profiles: [], templates: [], lastRunning: [], configBase: null,
  }, opts.db || {});
  const gitCalls = [];
  const delays = opts.delays || {};
  const spawnFn = (cmd, args) => {
    gitCalls.push(args);
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    const key = args[0];
    const d = delays[key] || 0;
    setTimeout(() => {
      const r = (opts.gitResult && opts.gitResult(args)) || { code: 0, out: '', err: '' };
      if (r.out) c.stdout.emit('data', Buffer.from(r.out));
      if (r.err) c.stderr.emit('data', Buffer.from(r.err));
      c.emit('close', r.code);
    }, d);
    return c;
  };
  const seqBox = { n: 0 };
  const deps = Object.assign({
    getDb: () => db, saveDb() {}, uuid: () => crypto.randomUUID(), hasCycle: () => false,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k), auditLog() {}, outboundOk: () => true,
    resolveEnvValue: v => v,
    maskedDb: () => JSON.parse(JSON.stringify({ services: db.services, terminals: [], profiles: db.profiles, templates: db.templates })),
    gitDir: () => path.join(tmp, 'git'), rollbackFile: () => path.join(tmp, 'rollback.json'),
    runCapture: async () => '', whichSync: () => null, vault: { key: null, data: { secrets: {} } },
    spawnFn, uuidSeq: seqBox,
  }, opts.deps || {});
  const svc = createConfigService(deps);
  return { svc, db, tmp, gitCalls, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('配置 apply remove service：清理 dependsOn/serviceIds/lastRunning、停止运行实例、rollback 恢复对称', async () => {
  const stopCalls = [];
  const running = new Map([[ID_A, { pid: 12345 }]]);
  const h = mkCfg({
    db: {
      services: [{ id: ID_A, name: 'A', path: '/a' }, { id: ID_B, name: 'B', path: '/b', dependsOn: [ID_A] }],
      profiles: [{ id: 'pf1', name: 'P', serviceIds: [ID_A, ID_B] }],
      lastRunning: [ID_A], templates: [], configBase: null,
      settings: { configRepo: {}, configService: {} },
    },
    deps: {
      running, stopServiceById: id => { stopCalls.push(id); running.delete(id); return { ok: true }; },
    },
  });
  try {
    const preview = {
      schemaVersion: 2,
      remote: { services: [{ id: ID_B, name: 'B', path: '/b' }], profiles: [], templates: [] },
      services: [{ op: 'remove', id: ID_A }], profiles: [], templates: [],
    };
    const r = await h.svc.configApplySet({ source: 'svc', preview });
    assert.equal(r.ok, true);
    assert.equal(h.db.services.some(s => s.id === ID_A), false, 'A 已移除');
    assert.deepEqual(h.db.services.find(s => s.id === ID_B).dependsOn, [], 'B.dependsOn 不残留悬空引用');
    assert.deepEqual(h.db.profiles[0].serviceIds, [ID_B], 'profile.serviceIds 清除已删服务');
    assert.deepEqual(h.db.lastRunning, [], 'lastRunning 清除已删服务');
    assert.deepEqual(stopCalls, [ID_A], '运行中的被删服务必须停止一次');
    assert.equal(running.has(ID_A), false, 'running Map 同步移除');

    const rb = await h.svc.configRollback();
    assert.equal(rb.ok, true);
    assert.ok(h.db.services.some(s => s.id === ID_A), 'rollback 恢复被删服务 A');
    assert.deepEqual(h.db.services.find(s => s.id === ID_B).dependsOn, [ID_A], 'rollback 对称恢复引用字段');
    assert.deepEqual(h.db.profiles[0].serviceIds, [ID_A, ID_B]);

    /* 纯函数导出直接验证 */
    if (typeof cleanupRemovedServiceRefs === 'function') {
      const pure = { services: [{ id: 'x', dependsOn: ['y'] }], profiles: [{ id: 'p', serviceIds: ['y'] }], lastRunning: ['y'] };
      cleanupRemovedServiceRefs(pure, 'y');
      assert.deepEqual(pure.services[0].dependsOn, []);
      assert.deepEqual(pure.profiles[0].serviceIds, []);
      assert.deepEqual(pure.lastRunning, []);
    }
  } finally { h.cleanup(); }
});

test('模板 buildPreview 与 apply/rollback 完整支持 add/modify/remove 对称', async () => {
  const h = mkCfg({
    db: {
      services: [], profiles: [], configBase: null,
      settings: { configRepo: {}, configService: {} },
      templates: [{ id: 't1', name: 'T1', cmds: ['old'] }, { id: 't3', name: 'T3', cmds: ['gone'] }],
    },
  });
  try {
    const before = JSON.parse(JSON.stringify(h.db.templates));
    const remote = {
      schemaVersion: 2, services: [], profiles: [],
      templates: [{ id: 't1', name: 'T1', cmds: ['new'] }, { id: 't2', name: 'T2', cmds: ['add'] }],
    };
    const pv = h.svc.buildPreview(remote, null);
    const tMod = pv.templates.find(x => x.op === 'modify' && x.id === 't1');
    const tAdd = pv.templates.find(x => x.op === 'add' && x.id === 't2');
    const tRem = pv.templates.find(x => x.op === 'remove' && x.id === 't3');
    assert.ok(tMod, '远端 T1 内容变化须产生 modify 预览：' + JSON.stringify(pv.templates));
    assert.ok(Array.isArray(tMod.fields) && tMod.fields.includes('cmds'), 'modify fields 含差异字段 cmds');
    assert.ok(tAdd, 'T2 远端新增产生 add');
    assert.ok(tRem, 'T3 远端已删除产生 remove 预览');

    const ra = await h.svc.configApplySet({
      source: 'svc',
      preview: { schemaVersion: 2, services: pv.services, profiles: pv.profiles, templates: pv.templates, remote: pv.remote },
    });
    assert.equal(ra.ok, true);
    assert.deepEqual(h.db.templates.find(x => x.id === 't1').cmds, ['new'], 'T1 已更新为新内容');
    assert.ok(h.db.templates.some(x => x.name === 'T2'), 'T2 已新增');
    assert.equal(h.db.templates.some(x => x.id === 't3'), false, 'T3 已删除');

    const rb = await h.svc.configRollback();
    assert.equal(rb.ok, true);
    assert.equal(h.db.templates.find(x => x.id === 't1').cmds[0], 'old', 'rollback 恢复 T1 旧内容');
    assert.equal(h.db.templates.some(x => x.name === 'T2'), false, 'rollback 移除新增 T2');
    assert.ok(h.db.templates.some(x => x.id === 't3' && x.name === 'T3' && x.cmds[0] === 'gone'), 'rollback 恢复被删 T3');
    assert.deepEqual(h.db.templates, before, '模板集合完全回到 apply 前快照');
  } finally { h.cleanup(); }
});

test('配置事务共锁：apply 与 rollback/push 双向互斥 fail-fast，结束后锁释放', async () => {
  const holder = {};
  holder.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n208b5-lock-'));
  fs.mkdirSync(path.join(holder.tmp, 'git', '.git'), { recursive: true });
  const db = { settings: { configRepo: { url: 'https://github.com/o/r.git', branch: 'main' }, configService: {} }, services: [], profiles: [], templates: [], configBase: null };
  const gitCalls = [];
  let gitDelayKey = 'fetch';
  const spawnFn = (cmd, args) => {
    gitCalls.push(args);
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    setTimeout(() => { c.emit('close', 0); }, args[0] === gitDelayKey ? 100 : 0);
    return c;
  };
  const svc = createConfigService({
    getDb: () => db, saveDb() {}, uuid: () => crypto.randomUUID(), hasCycle: () => false,
    t: k => k, auditLog() {}, outboundOk: () => true, resolveEnvValue: v => v,
    maskedDb: () => ({ services: [], terminals: [], profiles: [], templates: [] }),
    gitDir: () => path.join(holder.tmp, 'git'), rollbackFile: () => path.join(holder.tmp, 'rollback.json'),
    runCapture: async () => '', whichSync: () => null, vault: { key: null, data: { secrets: {} } }, spawnFn,
  });
  const BUSY = { ok: false, error: 'config apply already in progress' };
  const pv = { schemaVersion: 1, services: [], profiles: [], templates: [], remote: { services: [], profiles: [], templates: [] } };
  let inFlight = null;
  try {
    /* 正向：apply 在途（git fetch 100ms）→ rollback / push / apply 全部被锁拒绝 */
    const pApply = svc.configApplySet({ source: 'git', preview: pv });
    inFlight = pApply;
    const rRb = await svc.configRollback();
    const rPush = await svc.configPushNow(false);
    const rApply2 = await svc.configApplySet({ source: 'git', preview: pv });
    assert.deepEqual(rRb, BUSY, 'apply 在途时 rollback 必须互斥拒绝');
    assert.deepEqual(rPush, BUSY, 'apply 在途时 push 必须互斥拒绝');
    assert.deepEqual(rApply2, BUSY, '并发重复 apply 仍拒绝且错误串一致（UC-030）');
    assert.equal(gitCalls.some(a => a[0] === 'push'), false, '被锁拒绝的 push 不得执行 git push');
    assert.equal((await pApply).ok, true);

    /* 反向：push 在途（git push 100ms）→ rollback / 并发 push 被锁拒绝（apply 按 UC-036 走 withGitQueue 串行） */
    gitDelayKey = 'push';
    const pPush = svc.configPushNow(false);
    inFlight = pPush;
    await new Promise(r => setTimeout(r, 10));   /* 让 push 进入 withGitQueue 后的 push 阶段 */
    const rRb2 = await svc.configRollback();
    const rPush2 = await svc.configPushNow(false);
    assert.deepEqual(rRb2, BUSY, 'push 在途时 rollback 必须互斥拒绝');
    assert.deepEqual(rPush2, BUSY, 'push 在途时并发第二个 push 必须互斥拒绝');
    const rp = await pPush;
    assert.equal(rp.ok, true, 'push 自身正常完成：' + JSON.stringify(rp));

    /* 锁已释放：rollback 正常执行（有刚才 apply 的快照） */
    const rRb3 = await svc.configRollback();
    assert.equal(rRb3.ok, true, '锁释放后 rollback 可执行');
  } finally {
    if (inFlight) await Promise.resolve(inFlight).catch(() => {});
    fs.rmSync(holder.tmp, { recursive: true, force: true });
  }
});
