/** FTS worker（N210-C / M-P2-08 WAL 直写）：4 分片磁盘 SQLite FTS5(trigram)（node:sqlite 内置模块），
 *  journal_mode=WAL + 有界原生页缓存替代原 :memory: 内存库全量驻留与 120s 整库字节导出重写。
 *  实时 insert 行与 meta 行序水位在同一 SQLite 事务内写入：同连接 search 立即可见（read-your-writes），
 *  满批阈值或短窗口定时 COMMIT；强杀未提交事务由 SQLite WAL 回滚（行与水位同滚），重启 migrate 按已提交水位从 .log 精确补齐。 */
const { parentPort, workerData } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const readline = require('readline');
const { DatabaseSync } = require('node:sqlite');
const stripAnsi = require('./stripansi-lib.js').stripAnsi;   /* [Q-07] 单源 */
const SHARDS = 4, CAP_ROWS = 200000, CAP_TEXT = 4000;
const TX_BATCH_ROWS = 64;          /* 单分片事务内累计 64 行即提交，控制 WAL commit 次数与崩溃重放窗口 */
const TX_MAX_AGE_MS = 150;         /* 未满批最长 150ms 自动提交，避免低流量日志长期停留在未提交事务 */
const WAL_CACHE_KB = 16384;        /* 每分片原生页缓存约 16MB（4 分片合计约 64MB 固定预算），替代无限 WASM 内存堆 */

let dbs = new Array(SHARDS).fill(null);
let stmts = new Array(SHARDS).fill(null);
let txOpen = new Array(SHARDS).fill(false);
let txOps = new Array(SHARDS).fill(0);
let txTimers = new Array(SHARDS).fill(null);
const rows = new Array(SHARDS).fill(0);
const dirty = new Set();
const wmDone = new Map();   /* `${sh}:${id}` -> 已消费 .log 行序水位（同事务写 meta） */
const shardOf = id => [...String(id)].reduce((a, c) => a + c.charCodeAt(0), 0) % SHARDS;
const shardFile = sh => path.join(workerData.dir, `fts-${sh}.db`);

function configurePragmas(d) {
  d.exec('PRAGMA journal_mode=WAL');
  d.exec('PRAGMA synchronous=NORMAL');
  d.exec(`PRAGMA cache_size=-${WAL_CACHE_KB}`);
  d.exec('PRAGMA temp_store=FILE');
  d.exec('PRAGMA wal_autocheckpoint=2000');
}
function ensureSchema(d) {
  d.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS logidx USING fts5(text, ts UNINDEXED, service UNINDEXED, stream UNINDEXED, tokenize='trigram')`);
  d.exec('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)');
}
function prepareStmts(sh) {
  const d = dbs[sh];
  stmts[sh] = {
    ins: d.prepare('INSERT INTO logidx(text, ts, service, stream) VALUES (?, ?, ?, ?)'),
    metaGet: d.prepare('SELECT v FROM meta WHERE k = ?'),
    metaSet: d.prepare('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)'),
    delSvc: d.prepare('DELETE FROM logidx WHERE service = ?'),
    shrinkDel: d.prepare('DELETE FROM logidx WHERE service = ? AND rowid NOT IN (SELECT rowid FROM logidx WHERE service = ? ORDER BY rowid DESC LIMIT ?)'),
    delCap: d.prepare('DELETE FROM logidx WHERE rowid IN (SELECT rowid FROM logidx ORDER BY rowid ASC LIMIT ?)'),
    cnt: d.prepare('SELECT COUNT(*) AS c FROM logidx'),
    begin: d.prepare('BEGIN IMMEDIATE'),
    commit: d.prepare('COMMIT'),
  };
}
function openShardHealthy(sh) {
  const f = shardFile(sh);
  let cand = null;
  try {
    cand = new DatabaseSync(f);
    configurePragmas(cand);
    ensureSchema(cand);
    const qc = cand.prepare('PRAGMA quick_check(1)').all();
    const firstVal = qc.length ? Object.values(qc[0])[0] : '';
    if (String(firstVal).toLowerCase() !== 'ok') throw new Error(`quick_check=${firstVal}`);
    return cand;
  } catch (e) {
    try { if (cand) cand.close(); } catch {}
    throw e;
  }
}
function clearTxTimer(sh) {
  if (txTimers[sh]) { clearTimeout(txTimers[sh]); txTimers[sh] = null; }
}
/* 事务回滚并把内存 wmDone 与该分片已提交 meta 水位重新对齐（杜绝内存水位高于回滚后 DB 状态导致重启漏行） */
function resyncWmFromMeta(sh) {
  const prefix = sh + ':';
  for (const k of [...wmDone.keys()]) {
    if (!k.startsWith(prefix)) continue;
    const id = k.slice(prefix.length);
    const v = metaGet(sh, 'idx:' + id);
    if (v === undefined || v === null || v === '') wmDone.delete(k);
    else wmDone.set(k, Number(v));
  }
}
function rollbackTx(sh) {
  clearTxTimer(sh);
  if (txOpen[sh] && dbs[sh]) {
    try { dbs[sh].exec('ROLLBACK'); } catch (e) { try { console.warn('[fts-worker] rollback err:', (e && e.message) || e); } catch {} }
  }
  txOpen[sh] = false;
  txOps[sh] = 0;
  try { if (stmts[sh]) resyncWmFromMeta(sh); } catch (e) { try { console.warn('[fts-worker] wm resync err:', (e && e.message) || e); } catch {} }
}
const liveFaultShards = new Set(workerData && workerData.faultFailLiveBatchShard != null ? [Number(workerData.faultFailLiveBatchShard)] : []);
const txServiceIds = Array.from({ length: SHARDS }, () => new Set());
const haltLiveInserts = new Set();   /* 持续故障致队列触上限时暂停该分片 live 入队（内存有界，meta 停在最后已提交水位，重启 migrate 从 .log 精确恢复） */
/* [N210 R2-01 治本] 显式未提交实时项队列：每项 {id,entry} 只有在其事务 COMMIT 成功后才从 pendingIns 移除；
 *  回滚时行与 meta 一起回退且项原样留在队首可安全重试——绝不在队列中途读磁盘 .log 追赶（.log 有 50ms 缓冲滞后，且追赶会越过尚未处理的在途 insert 消息造成重复+meta 超前）。
 *  同连接未提交事务内行可被 search 立即可见（保留 read-your-writes）。 */
const pendingIns = Array.from({ length: SHARDS }, () => []);
const inTxItems = new Array(SHARDS).fill(0);   /* pendingIns[sh] 前多少项已写入当前打开事务 */
const retryTimers = new Array(SHARDS).fill(null);
const failStreak = new Array(SHARDS).fill(0);
const MAX_PENDING_LIVE = 20000;

function clearRetryTimer(sh) {
  if (retryTimers[sh]) { clearTimeout(retryTimers[sh]); retryTimers[sh] = null; }
}

function metaGet(sh, k) {
  const r = stmts[sh].metaGet.get(k);
  return r ? r.v : undefined;
}
function metaSet(sh, k, v) {
  stmts[sh].metaSet.run(k, String(v));
}
/* 纯行插入 + 分片容量上限淘汰（不碰水位；水位由 migrate / insertLive / reindexOne 同事务显式维护） */
function insertRow(sh, id, entry, tsOverride) {
  const text = stripAnsi(entry && entry.text != null ? String(entry.text) : '').slice(0, CAP_TEXT);
  const ts = tsOverride != null ? tsOverride : (entry && entry.ts);
  stmts[sh].ins.run(text, ts, id, entry && entry.stream);
  dirty.add(sh);
  if (++rows[sh] > CAP_ROWS + 1000) {
    stmts[sh].delCap.run(rows[sh] - CAP_ROWS);
    rows[sh] = CAP_ROWS;
  }
}

function ensureTx(sh) {
  if (txOpen[sh]) return;
  stmts[sh].begin.run();
  txOpen[sh] = true;
  txOps[sh] = 0;
  clearTxTimer(sh);
  txTimers[sh] = setTimeout(() => {
    txTimers[sh] = null;
    if (!ready) { commitTx(sh); return; }
    if (!txOpen[sh] || !dbs[sh]) return;
    const ok = commitLiveOnce(sh, true);
    if (ok) {
      onBatchCommitted(sh);
      if (pendingIns[sh].length > 0 && !haltLiveInserts.has(sh)) pumpLiveShard(sh, 1, true);
    } else {
      inTxItems[sh] = 0;   /* commitLiveOnce 内部已 rollback，项仍留在 pendingIns 队首 */
      if (pendingIns[sh].length > 0 && !haltLiveInserts.has(sh)) pumpLiveShard(sh, 2, true);
    }
  }, TX_MAX_AGE_MS);
}

function commitTx(sh) {
  if (!txOpen[sh] || !dbs[sh]) return true;
  clearTxTimer(sh);
  try {
    stmts[sh].commit.run();
    txOpen[sh] = false;
    txOps[sh] = 0;
    txServiceIds[sh].clear();
    return true;
  } catch (e) {
    rollbackTx(sh);
    try { console.warn('[fts-worker] shard tx commit failed (rolled back & wm resynced):', sh, (e && e.message) || e); } catch {}
    return false;
  }
}

function onBatchCommitted(sh) {
  const n = inTxItems[sh];
  if (n > 0) pendingIns[sh].splice(0, n);
  inTxItems[sh] = 0;
  failStreak[sh] = 0;
  clearRetryTimer(sh);
}

function commitLiveOnce(sh, allowFault = true) {
  if (allowFault && liveFaultShards.has(sh)) {
    liveFaultShards.delete(sh);
    rollbackTx(sh);
    try { parentPort.postMessage({ cmd: 'faultCommitSimulated', shard: sh }); } catch {}
    return false;
  }
  return commitTx(sh);
}

function scheduleLiveRetry(sh) {
  clearRetryTimer(sh);
  if (haltLiveInserts.has(sh)) return;
  if (pendingIns[sh].length >= MAX_PENDING_LIVE) {
    try { rollbackTx(sh); } catch {}
    haltLiveInserts.add(sh);
    pendingIns[sh].length = 0;
    inTxItems[sh] = 0;
    try { console.warn('[fts-worker] live pending queue reached cap; halting live inserts for shard until restart heal', sh); } catch {}
    return;
  }
  failStreak[sh]++;
  const delay = Math.min(2000, 200 * Math.pow(2, Math.min(4, failStreak[sh] - 1)));
  retryTimers[sh] = setTimeout(() => {
    retryTimers[sh] = null;
    if (ready && !haltLiveInserts.has(sh)) pumpLiveShard(sh, 2, true);
  }, delay);
}

function insertPendingBatchToTx(sh) {
  while (inTxItems[sh] < pendingIns[sh].length) {
    ensureTx(sh);
    const it = pendingIns[sh][inTxItems[sh]];
    insertRow(sh, it.id, it.entry);
    const k = sh + ':' + it.id;
    const cur = wmDone.has(k) ? wmDone.get(k) : Number(metaGet(sh, 'idx:' + it.id) || 0);
    const next = cur + 1;
    metaSet(sh, 'idx:' + it.id, String(next));
    wmDone.set(k, next);
    inTxItems[sh]++;
    txOps[sh] = inTxItems[sh];
  }
}

function pumpLiveShard(sh, maxAttempts = 1, allowFault = true) {
  if (!dbs[sh] || haltLiveInserts.has(sh)) return;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      insertPendingBatchToTx(sh);
    } catch (e) {
      rollbackTx(sh);
      inTxItems[sh] = 0;
      try { console.warn('[fts-worker] insertLive row/tx error rolled back (kept in pending queue):', sh, (e && e.message) || e); } catch {}
      continue;
    }
    if (!txOpen[sh]) return;
    if (inTxItems[sh] >= TX_BATCH_ROWS) {
      if (commitLiveOnce(sh, allowFault)) {
        onBatchCommitted(sh);
        if (pendingIns[sh].length === 0) return;
        continue;
      }
      inTxItems[sh] = 0;
      continue;   /* 立即重试同一批未移除队列项（一次性故障在此即恢复） */
    }
    return;   /* 未满批：留在打开事务供 read-your-writes，由 150ms 定时器或 persist 提交 */
  }
  if (pendingIns[sh].length > 0) scheduleLiveRetry(sh);
}

function insertLive(id, entry, sh) {
  if (haltLiveInserts.has(sh)) return;
  pendingIns[sh].push({ id, entry });
  pumpLiveShard(sh, 2, true);
}

function search(p) {
  p = p || {};
  const q = String(p.q || '').trim();
  if (!q) return { ok: true, results: [] };
  const conds = [], params = [];
  if (p.serviceId) { conds.push('service = ?'); params.push(p.serviceId); }
  if (p.stream && p.stream !== 'all') { conds.push('stream = ?'); params.push(p.stream); }
  if (p.from) { conds.push('ts >= ?'); params.push(+p.from); }
  if (p.to) { conds.push('ts <= ?'); params.push(+p.to); }
  let sql, bind;
  if (q.length >= 3) {
    sql = `SELECT ts, service, stream, snippet(logidx, 0, '⟦', '⟧', '…', 14) AS snip FROM logidx WHERE logidx MATCH ?`;
    bind = ['"' + q.replace(/"/g, '""') + '"'];
  } else {
    sql = `SELECT ts, service, stream, text AS snip FROM logidx WHERE text LIKE ? ESCAPE '\\'`;
    bind = ['%' + q.replace(/[\\%_]/g, c => '\\' + c) + '%'];
  }
  if (conds.length) sql += ' AND ' + conds.join(' AND ');
  sql += ' ORDER BY ts DESC LIMIT ?';
  const rawLimit = Number(p.limit);   /* [B07/SOL-013] 负数/小数/非数钳制为 [1,500] 正整数防 datatype mismatch */
  const limit = (p.limit != null && p.limit !== '' && Number.isFinite(rawLimit)) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 200;
  const results = [];
  for (let sh = 0; sh < SHARDS; sh++) {
    const rowsOut = dbs[sh].prepare(sql).all(...bind, ...params, limit);
    for (const r of rowsOut) results.push(r);
  }
  results.sort((a, b) => b.ts - a.ts);
  return { ok: true, results: results.slice(0, limit) };
}

/* persist：先提交全部未提交事务使数据与水位真正进入 SQLite WAL，再对各脏分片做有界 checkpoint 压缩；
 *  仅在 dirty.size === 0（所有脏分片均提交+checkpoint 成功）时发送干净回执 cmd: 'persisted'。 */
/* persist：先把在途实时队列全部写入事务并提交，再对各脏分片做有界 checkpoint 压缩；
 *  仅在 dirty.size === 0（全部提交+checkpoint 成功）且无未提交队列项时发送干净回执 cmd: 'persisted'，否则如实 persistedPartial。 */
function persist() {
  const failed = [];
  const failedSet = new Set();
  for (let sh = 0; sh < SHARDS; sh++) {
    if (!haltLiveInserts.has(sh) && pendingIns[sh].length > inTxItems[sh]) {
      try {
        insertPendingBatchToTx(sh);
      } catch (e) {
        rollbackTx(sh);
        inTxItems[sh] = 0;
        failedSet.add(sh);
        try { console.warn('[fts-worker] persist flush pending failed:', sh, (e && e.message) || e); } catch {}
      }
    }
  }
  const targets = new Set([...dirty, ...failedSet]);
  for (let sh = 0; sh < SHARDS; sh++) if (inTxItems[sh] > 0 || pendingIns[sh].length > 0 || txOpen[sh]) targets.add(sh);
  for (const sh of targets) {
    if (!dbs[sh]) { failedSet.add(sh); continue; }
    const okCommit = txOpen[sh] ? commitTx(sh) : true;
    if (okCommit && inTxItems[sh] > 0) pendingIns[sh].splice(0, inTxItems[sh]);
    inTxItems[sh] = 0;   /* 若 !okCommit 已 rollback，项仍保留在 pendingIns 中等待重试，且 dirty 不清除 */
    let okCp = true;
    if (okCommit && pendingIns[sh].length === 0) {
      try {
        dbs[sh].exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch (e) {
        okCp = false;
        try { console.warn('[fts-worker] checkpoint failed:', sh, (e && e.message) || e); } catch {}
      }
    }
    if (okCommit && okCp && pendingIns[sh].length === 0) dirty.delete(sh);
    else failedSet.add(sh);
  }
  for (const sh of failedSet) if (!failed.includes(sh)) failed.push(sh);
  const pendingLeft = pendingIns.some(q => q.length > 0);
  if (dirty.size === 0 && failed.length === 0 && !pendingLeft) {
    parentPort.postMessage({ cmd: 'persisted' });
  } else {
    parentPort.postMessage({ cmd: 'persistedPartial', dirty: dirty.size, failed });
  }
}

async function migrate() {
  let files = [];
  try { files = fs.readdirSync(workerData.dir).filter(f => f.endsWith('.log')).sort(); } catch { return; }
  for (const f of files) {
    const id = f.slice(0, -4);
    const sh = shardOf(id);
    const done = Number(metaGet(sh, 'idx:' + id) || 0);
    let n = 0;
    ensureTx(sh);
    const rl = readline.createInterface({ input: fs.createReadStream(path.join(workerData.dir, f), { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      n++;
      if (n <= done) continue;
      try { insertRow(sh, id, JSON.parse(line)); } catch {}
      /* 超大历史日志单文件分批提交点：每 20000 行落盘一次，避免单事务过大（同事务内 meta 水位同步对齐本段） */
      if (n % 20000 === 0) {
        metaSet(sh, 'idx:' + id, String(n));
        if (!commitTx(sh)) throw new Error('migrate batch commit failed on shard ' + sh);
        wmDone.set(sh + ':' + id, n);
        dirty.add(sh);
        ensureTx(sh);
      }
    }
    if (n < done) {
      /* [F-11] 轮转收缩：按 rowid 删除该服务新水位之上的旧行（保留最近 n 行=当前日志尾部），再以新水位续传 */
      const lim = Math.max(0, Math.floor(n));
      stmts[sh].shrinkDel.run(id, id, lim);
      rows[sh] = Number(stmts[sh].cnt.get().c || 0);
      dirty.add(sh);
    }
    if (n !== done) {
      metaSet(sh, 'idx:' + id, String(n));
      dirty.add(sh);
    }
    wmDone.set(sh + ':' + id, n);
    if (!commitTx(sh)) throw new Error('migrate final commit failed on shard ' + sh);
  }
}

async function reindexOne(id) {
  const sh = shardOf(id);
  const committedBefore = commitTx(sh);   /* 先落盘此前在途实时事务，再做该服务的整段重建 */
  if (committedBefore && inTxItems[sh] > 0) pendingIns[sh].splice(0, inTxItems[sh]);
  if (!committedBefore) rollbackTx(sh);
  inTxItems[sh] = 0;
  /* invalidate 由主进程同 FIFO 通道在已投递 insert 之后发出：以当前 .log 全量重建为准，剔除该服务尚未提交的队列项防与重建重复 */
  pendingIns[sh] = pendingIns[sh].filter(x => x.id !== id);
  let lines = [];
  try { lines = fs.readFileSync(path.join(workerData.dir, id + '.log'), 'utf8').split('\n').filter(Boolean); } catch {}
  ensureTx(sh);
  stmts[sh].delSvc.run(id);
  for (const line of lines) { try { insertRow(sh, id, JSON.parse(line)); } catch {} }
  rows[sh] = Number(stmts[sh].cnt.get().c || 0);   /* DELETE 后行数计数失真 → 重算 */
  metaSet(sh, 'idx:' + id, String(lines.length));  /* 水位与新行数严格一致（同事务） */
  wmDone.set(sh + ':' + id, lines.length);
  if (!commitTx(sh)) throw new Error('reindex commit failed for ' + id);
  return lines.length;
}

async function init() {
  try { fs.mkdirSync(workerData.dir, { recursive: true }); } catch {}
  let loadedFromDisk = 0;
  for (let i = 0; i < SHARDS; i++) {
    let d = null;
    try {
      d = openShardHealthy(i);
    } catch (e) {
      console.warn(`[fts-worker] 分片 ${i} 磁盘文件损坏/不可读（${e && e.message}）→ 隔离重建`);
      const f = shardFile(i);
      try { fs.unlinkSync(f + '-wal'); } catch {}
      try { fs.unlinkSync(f + '-shm'); } catch {}
      try { fs.renameSync(f, `${f}.corrupt-${Date.now()}-${i}`); } catch { try { fs.unlinkSync(f); } catch {} }
      d = openShardHealthy(i);   /* 新建空分片（meta 无水位 → migrate 对该分片服务从 .log 全量重建） */
      rows[i] = 0;
      dirty.add(i);
      dbs[i] = d;
      prepareStmts(i);
      continue;
    }
    dbs[i] = d;
    prepareStmts(i);
    rows[i] = Number(stmts[i].cnt.get().c || 0);
    loadedFromDisk += rows[i];
  }
  try { fs.unlinkSync(path.join(workerData.dir, 'logs.db')); } catch {}
  await migrate();
  ready = true;
  parentPort.postMessage({ cmd: 'ready', loaded: loadedFromDisk });
}

let ready = false;
parentPort.on('message', m => {
  if (m.cmd === 'insert' && ready) {
    try { insertLive(m.id, m.entry, shardOf(m.id)); } catch (e) { rollbackTx(shardOf(m.id)); inTxItems[shardOf(m.id)] = 0; scheduleLiveRetry(shardOf(m.id)); try { console.warn('[fts-worker] insertLive err:', (e && e.message) || e); } catch {} }
  } else if (m.cmd === 'search' && ready) {
    let payload;
    try { payload = search(m.p); } catch (e) { payload = { ok: false, error: String((e && e.message) || e) }; }
    parentPort.postMessage({ cmd: 'result', ref: m.ref, payload });
  } else if (m.cmd === 'search' && !ready) {
    parentPort.postMessage({ cmd: 'result', ref: m.ref, payload: { ok: false, error: 'not ready' } });
  } else if (m.cmd === 'persist') {
    persist();
  } else if (m.cmd === 'invalidate' && ready) {
    reindexOne(String(m.id)).then(n => parentPort.postMessage({ cmd: 'invalidated', id: String(m.id), rows: n })).catch(e => { parentPort.postMessage({ cmd: 'invalidated', id: String(m.id), rows: 0, error: String((e && e.message) || e) }); });
  }
});

init().catch(e => { console.error('[fts-worker] init:', e && e.message); process.exit(1); });
