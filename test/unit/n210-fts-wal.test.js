/** [N210-C / M-P2-08] FTS node:sqlite 磁盘 WAL 直写与水位同事务：WAL 模式、存量兼容、强杀恢复、同事务水位零重复、有界批吞吐 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..', '..');
const WORKER_PATH = path.join(ROOT, 'scripts', 'fts-worker.js');
const shardOf = id => [...String(id)].reduce((a, c) => a + c.charCodeAt(0), 0) % 4;

function startFts(dir, timeoutMs = 45000) {
  const w = new Worker(pathToFileURL(WORKER_PATH), { workerData: { dir } });
  let seq = 0;
  const pending = new Map();
  const inbox = [];
  let exited = false, terminated = false;
  const timers = new Set();
  const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };
  const clearTracked = t => { if (t) { clearTimeout(t); clearInterval(t); timers.delete(t); } };

  const readyP = new Promise((res, rej) => {
    const to = later(() => { w.off('message', onMsg); rej(new Error('fts ready timeout')); }, timeoutMs);
    const onMsg = m => {
      if (m.cmd === 'ready') { clearTracked(to); w.off('message', onMsg); res(m); }
    };
    w.on('message', onMsg);
  });
  // 防止 ready 在后续断言失败未 await 时产生 unhandled rejection
  readyP.catch(() => {});

  w.on('message', m => {
    if (m.cmd === 'result') {
      const p = pending.get(m.ref);
      if (p) { pending.delete(m.ref); clearTracked(p.to); p.resolve(m.payload); }
      return;
    }
    inbox.push(m);
  });
  w.on('exit', () => {
    exited = true;
    for (const [ref, p] of pending) { clearTracked(p.to); p.reject(new Error('worker exited ref=' + ref)); }
    pending.clear();
  });

  const waitCmd = (cmds) => new Promise((res, rej) => {
    const foundIdx = inbox.findIndex(m => cmds.includes(m.cmd));
    if (foundIdx >= 0) { res(inbox.splice(foundIdx, 1)[0]); return; }
    const to = later(() => { clearTracked(iv); rej(new Error('wait timeout ' + cmds.join('/'))); }, timeoutMs);
    const iv = setInterval(() => {
      timers.add(iv);
      const idx = inbox.findIndex(m => cmds.includes(m.cmd));
      if (idx >= 0) { const m = inbox.splice(idx, 1)[0]; clearTracked(to); clearTracked(iv); res(m); }
      else if (exited) { clearTracked(to); clearTracked(iv); rej(new Error('worker exited before ' + cmds.join('/'))); }
    }, 20);
    timers.add(iv);
  });

  return {
    w,
    readyInfo: () => readyP,
    search: (p) => new Promise((res, rej) => {
      const ref = ++seq;
      const to = later(() => { pending.delete(ref); rej(new Error('search timeout')); }, timeoutMs);
      pending.set(ref, { resolve: res, to });
      w.postMessage({ cmd: 'search', ref, p });
    }),
    persist: () => {
      const pr = waitCmd(['persisted', 'persistedPartial']);
      w.postMessage({ cmd: 'persist' });
      return pr;
    },
    terminate: async () => {
      if (terminated) return;
      terminated = true;
      for (const t of [...timers]) clearTracked(t);
      try { await w.terminate(); } catch {}
    },
  };
}

function readJournalMode(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const r = db.prepare('PRAGMA journal_mode').get();
    return (r && (r.journal_mode || Object.values(r)[0])) || null;
  } finally { db.close(); }
}

function countInShard(dbPath, whereSql, params = []) {
  const db = new DatabaseSync(dbPath);
  try { return Number(db.prepare(`SELECT COUNT(*) AS c FROM logidx${whereSql ? ' WHERE ' + whereSql : ''}`).get(...params).c); }
  finally { db.close(); }
}

test('N210-WAL-01 分片持久化为原生 SQLite WAL（fts-i.db journal_mode=wal）且实时 insert 落盘后非内存重灌', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n210-wal1-'));
  const id = 'svc-wal-one';
  let s1 = null;
  try {
    const lines = Array.from({ length: 60 }, (_, i) => JSON.stringify({ text: 'walbase needleword ' + i, ts: 100 + i, stream: 'stdout' }));
    fs.writeFileSync(path.join(dir, id + '.log'), lines.join('\n') + '\n');
    s1 = startFts(dir);
    await s1.readyInfo();
    for (let i = 0; i < 20; i++) s1.w.postMessage({ cmd: 'insert', id, entry: { text: 'walbase liveonly ' + i, ts: 5000 + i, stream: 'stdout' } });
    const r = await s1.search({ q: 'walbase', limit: 500 });
    assert.equal(r.ok, true);
    assert.equal(r.results.length, 80, '60 迁移行 + 20 实时行同连接立即可见');
    const pres = await s1.persist();
    assert.equal(pres.cmd, 'persisted');
    await s1.terminate();
    s1 = null;

    const sh = shardOf(id);
    const f = path.join(dir, `fts-${sh}.db`);
    assert.ok(fs.existsSync(f), '分片文件存在于磁盘');
    assert.equal(readJournalMode(f), 'wal', '持久化分片 journal_mode 必须为 wal（旧内存库 export 为 delete）');
    assert.equal(countInShard(f, 'service = ?', [id]), 80, '80 行均真实落盘在磁盘 SQLite 中');
  } finally {
    if (s1) await s1.terminate();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('N210-WAL-02 存量 sqlite-wasm 导出的 fts-i.db 原地兼容打开：直接转 WAL、水位续传 .log 尾部不重复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n210-wal2-'));
  let id = 'svc-legacy-1';
  for (let i = 1; shardOf(id) !== 0; i++) id = 'svc-legacy-' + i;
  let s1 = null;
  try {
    const legacyRows = Array.from({ length: 300 }, (_, i) => ({ text: 'legacyseed canaryold ' + i, ts: 1000 + i, stream: 'stdout' }));
    const tailRows = Array.from({ length: 20 }, (_, i) => ({ text: 'legacyseed tailnew ' + i, ts: 5000 + i, stream: 'stdout' }));
    const sqlite3 = await require('@sqlite.org/sqlite-wasm').default({ print: () => {}, printErr: () => {} });
    const d = new sqlite3.oo1.DB(':memory:');
    d.exec("CREATE VIRTUAL TABLE logidx USING fts5(text, ts UNINDEXED, service UNINDEXED, stream UNINDEXED, tokenize='trigram')");
    d.exec('CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT)');
    for (const r of legacyRows) d.exec('INSERT INTO logidx(text, ts, service, stream) VALUES (?, ?, ?, ?)', { bind: [r.text, r.ts, id, r.stream] });
    d.exec('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)', { bind: ['idx:' + id, String(legacyRows.length)] });
    const bytes = Buffer.from(sqlite3.capi.sqlite3_js_db_export(d));
    d.close();
    const f0 = path.join(dir, 'fts-0.db');
    fs.writeFileSync(f0, bytes);
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(dir, 'fts-checkpoint.json'), JSON.stringify({ files: { 'fts-0.db': sha } }));
    const allLog = [...legacyRows, ...tailRows].map(x => JSON.stringify(x)).join('\n') + '\n';
    fs.writeFileSync(path.join(dir, id + '.log'), allLog);

    assert.equal(readJournalMode(f0), 'delete', '前置夹具确认为旧 delete 日志模式分片');
    s1 = startFts(dir);
    const info = await s1.readyInfo();
    assert.equal(info.loaded, 300, '启动 migrate 前已从磁盘分片加载 300 行（loaded=300）');
    const r1 = await s1.search({ q: 'legacyseed', limit: 500, serviceId: id });
    assert.equal(r1.results.length, 320, '水位续传后总结果恰为 320（300 存量 + 20 新增），不重复旧 300 行');
    await s1.persist();
    await s1.terminate();
    s1 = null;

    assert.equal(readJournalMode(f0), 'wal', '存量 delete 分片被原地打开并升级持久化为 WAL');
    assert.equal(countInShard(f0, 'service = ?', [id]), 320, '磁盘分片持久化后总行数恰为 320');
  } finally {
    if (s1) await s1.terminate();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('N210-WAL-03 不调用 persist 直接 terminate 硬杀：WAL 已提交实时批次在重启 migrate 前已落盘（loaded≥128）且最终精确 130 行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n210-wal3-'));
  const id = 'svc-crash-live-batch';
  let s1 = null, s2 = null;
  try {
    // 与真实生产一致：启动后每条实时行先追加进 .log 再投递 insert（1:1 .log 行序水位）
    fs.writeFileSync(path.join(dir, id + '.log'), '');

    s1 = startFts(dir);
    await s1.readyInfo();
    const N = 130;
    const newLines = Array.from({ length: N }, (_, i) => JSON.stringify({ text: 'liveonly uniquehardtok ' + i, ts: 7000 + i, stream: 'stdout' }));
    fs.appendFileSync(path.join(dir, id + '.log'), newLines.join('\n') + '\n');
    for (let i = 0; i < N; i++) s1.w.postMessage({ cmd: 'insert', id, entry: JSON.parse(newLines[i]) });
    const before = await s1.search({ q: 'uniquehardtok', limit: 500, serviceId: id });
    assert.equal(before.results.length, N, '崩溃前实时 130 行已可检索（read-your-writes）');
    // 关键：不发送 persist，直接强杀 worker
    await s1.terminate();
    s1 = null;

    s2 = startFts(dir);
    const info2 = await s2.readyInfo();   /* loaded = 本次 migrate 前从磁盘分片直接加载的行数 */
    const after = await s2.search({ q: 'uniquehardtok', limit: 500, serviceId: id });
    await s2.terminate();
    s2 = null;

    assert.ok(info2.loaded >= 128 && info2.loaded <= N, `重启 migrate 前磁盘 WAL 须已含已提交批次 128~130 行，实际 loaded=${info2.loaded}（旧内存库不 persist 时为 0）`);
    assert.equal(after.results.length, N, `重启后精确恢复为 ${N} 行（水位与行同事务提交，.log 只补未提交尾巴，绝不重复），实际 ${after.results.length}`);
  } finally {
    if (s1) await s1.terminate();
    if (s2) await s2.terminate();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('N210-WAL-04 硬杀恢复精确一次：WAL 已提交行与 meta 水位同事务回滚/恢复，.log 重放不制造重复行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n210-wal4-'));
  const id = 'svc-crash-watermark';
  let s1 = null, s2 = null;
  try {
    const initLines = Array.from({ length: 80 }, (_, i) => JSON.stringify({ text: 'onceword init ' + i, ts: 1000 + i, stream: 'stdout' }));
    fs.writeFileSync(path.join(dir, id + '.log'), initLines.join('\n') + '\n');
    s1 = startFts(dir);
    await s1.readyInfo();

    const newEntries = Array.from({ length: 200 }, (_, i) => ({ text: 'onceword live ' + i, ts: 2000 + i, stream: 'stdout' }));
    fs.appendFileSync(path.join(dir, id + '.log'), newEntries.map(x => JSON.stringify(x)).join('\n') + '\n');
    for (const e of newEntries) s1.w.postMessage({ cmd: 'insert', id, entry: e });
    const before = await s1.search({ q: 'onceword', limit: 500, serviceId: id });
    assert.equal(before.results.length, 280, '崩溃前内存/事务中恰有 280 行');
    await s1.terminate();
    s1 = null;

    s2 = startFts(dir);
    const info2 = await s2.readyInfo();
    const after = await s2.search({ q: 'onceword', limit: 500, serviceId: id });
    await s2.terminate();
    s2 = null;

    assert.ok(info2.loaded >= 208 && info2.loaded <= 280, `重启 migrate 前磁盘 WAL 已提交行须 ≥208（初始 80 + 实时前 2 批 128），实际 loaded=${info2.loaded}`);
    assert.equal(after.results.length, 280, `重启后总行数须精确为 280（既不丢行也不因水位未同步而重复灌行），实际 ${after.results.length}`);
  } finally {
    if (s1) await s1.terminate();
    if (s2) await s2.terminate();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('N210-WAL-05 存储引擎架构契约：不再使用 :memory: 分片或 sqlite3_js_db_export 整库导出；保留 20 万上限与 persist 回执', () => {
  const src = fs.readFileSync(WORKER_PATH, 'utf8');
  assert.ok(!src.includes('sqlite3_js_db_export'), 'WAL 直写后不得再调用 sqlite3_js_db_export 整库导出字节');
  assert.ok(!src.includes("':memory:'") && !src.includes('":memory:"'), 'WAL 直写后分片直接落盘文件，不得再以 :memory: 作为分片存储');
  assert.match(src, /CAP_ROWS\s*=\s*200000\b/, '保留 CAP_ROWS=200000 分片容量上限契约');
  const pStart = src.indexOf('function persist(');
  assert.ok(pStart >= 0, '保留 function persist() 入口');
  const pBody = src.slice(pStart, src.indexOf('\n}', pStart) + 2);
  assert.ok(pBody.includes("cmd: 'persisted'") && pBody.includes('dirty.size === 0'), 'persist 保持 SOL-065 干净/部分回执协议字面');
});

test('N210-WAL-06 持久化后活写连接可读一致性、批量吞吐上界、<3 字 LIKE 与 serviceId 过滤不回归', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n210-wal6-'));
  const id = 'svc-wal-perf';
  let s1 = null;
  try {
    fs.writeFileSync(path.join(dir, id + '.log'), '');
    s1 = startFts(dir);
    await s1.readyInfo();

    const t0 = Date.now();
    for (let i = 0; i < 6000; i++) s1.w.postMessage({ cmd: 'insert', id, entry: { text: '吞吐性能测试 perfmarker ' + i, ts: 100000 + i, stream: 'stdout' } });
    const rHot = await s1.search({ q: 'perfmarker', limit: 500 });
    assert.equal(rHot.ok, true);
    assert.equal(rHot.results.length, 500, 'limit=500 上限钳制生效且实时行立即可搜');
    const rLt = await s1.search({ q: '吞吐', serviceId: id });
    assert.equal(rLt.ok, true);
    assert.ok(rLt.results.length >= 1, '<3 字中文走 LIKE 降级模糊命中不回归');
    const pres = await s1.persist();
    assert.equal(pres.cmd, 'persisted', '全部批次成功落盘时回 persisted');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 30000, `6000 行批写+检索+persist 应在 30s 内完成（实测 ${elapsed}ms）`);

    const shardFile = path.join(dir, `fts-${shardOf(id)}.db`);
    assert.equal(readJournalMode(shardFile), 'wal', '活连接下分片处于 WAL 模式');
    assert.ok(countInShard(shardFile, 'service = ?', [id]) >= 6000, '另一连接无需等待 worker 退出即可读到已提交 6000 行');
  } finally {
    if (s1) await s1.terminate();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
