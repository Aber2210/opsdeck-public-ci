/** [N31] 日志域状态服务（自 main.js 迁出）：环形缓冲 + 批量推送 + 文件落盘/轮转 + 错误聚类 + FTS worker。
 *  主进程状态经 deps 注入：send(ch,payload)、logsDir()、analysisDir()、isValidServiceId、t、
 *  proposeAction(source,id,action,args,reason)、onOtlp(id,entry)（可选）、isQuitting()。
 *  IPC 注册（logs:history / logs:saveFile / logs:search，含日志导出）已迁入本文件 registerIpc（main.js 调用 logSvc.registerIpc）。 */   /* [B09/SOL-122] */
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { RingBuffer, LogBatcher } = require('./log-ring.js');
const { writeJsonAtomic } = require('./util-lib.js');
const stripAnsiMain = require('./stripansi-lib.js').stripAnsi;   /* [Q-07] 单源（原内联副本 OSC 语义不一致） */

function createLogService(deps) {
  const { getDb, send, logsDir, analysisDir, isValidServiceId, sanitizeDeep, t, dialog, getAnyWin, getDownloadsDir,
    proposeAction, onOtlp, isQuitting } = deps;
  const fsp = deps.fsp || require('fs/promises');   /* [B07/SOL-117] 支持注入慢盘/故障 fs（默认原生 fs/promises） */
  const FILE_BATCH_MS = Number.isFinite(deps.fileBatchMs) && deps.fileBatchMs > 0 ? deps.fileBatchMs : 50;
  const FILE_BATCH_MAX_LINES = 200;
  const logBuf = new Map();
  const logWriteQ = new Map();
  const logWriteDepth = new Map();     /* [F-14] 单服务在途文件写深度 */
  const LOG_LIMIT = 3000;
  function logRingOf(id) { let r = logBuf.get(id); if (!r) { r = new RingBuffer(LOG_LIMIT); logBuf.set(id, r); } return r; }
  /* 批量推送渲染层：50ms 或 200 条合并一帧，替代逐条 IPC（service:logBatch） */
  const logBatcher = new LogBatcher({ flush: (serviceId, entries) => send('service:logBatch', { serviceId, entries }) });
  /* [v7] 聚类：跨会话持久化（analysis/<id>.json，Top200 LRU） */
  const errClusters = new Map();
  const clusterDirty = new Set();
  function ensureClusters(id) {
    if (errClusters.has(id)) return errClusters.get(id);
    const m = new Map();
    try {
      const j = JSON.parse(fs.readFileSync(path.join(analysisDir(), id + '.json'), 'utf8'));
      for (const [k, v] of Object.entries(j.clusters || {})) if (v && v.count) m.set(k, v);
    } catch {}
    errClusters.set(id, m);
    return m;
  }
  function clusterFeed(id, entry) {
    const raw = String(entry.text || '');
    if (entry.stream !== 'stderr' && !/\b(error|exception|fatal|traceback|failed)\b/i.test(raw)) return;
    const m = ensureClusters(id);
    if (m.size > 500) return;
    const clean = stripAnsiMain(raw);          /* [B07/SOL-124] 单条只剥离一次 ANSI 供归一化与样本共用 */
    const norm = clean
      .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g, 'TS')
      .replace(/\b\d+(\.\d+)?\b/g, 'N')
      .replace(/\b[0-9a-f]{8,}\b/gi, 'H')
      .replace(/(?:[A-Za-z]:)?[\\/][^\s'"`]+/g, 'P')
      .replace(/'[^']*'|"[^"]*"/g, 'Q')
      .replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!norm || norm.length < 4) return;
    const rec = m.get(norm) || { count: 0, first: entry.ts, last: entry.ts, sample: clean.slice(0, 300) };
    rec.count++; rec.last = entry.ts;
    m.set(norm, rec);
    if (rec.count === 1) {
      if (/EADDRINUSE/i.test(raw)) { const pm = /:(\d{4,5})/.exec(raw); if (pm) proposeAction('log', id, 'kill-port', { port: +pm[1] }, '端口占用').catch(() => {}); }
      if (/Cannot find module/i.test(raw)) proposeAction('log', id, 'npm-install', {}, '依赖缺失').catch(() => {});
    }
    clusterDirty.add(id);
  }
  function persistClusters() {
    /* [UC-064] 统一返回 Promise 且内部吞错不 reject；仅写成功才删对应 dirty id，写入期间新增 dirty 与其它 id 保留 */
    if (!clusterDirty.size) return Promise.resolve();
    const writeJson = deps.writeJsonAtomicFn || writeJsonAtomic;
    const ids = [...clusterDirty];
    const pending = ids.map(id => {
      const m = errClusters.get(id);
      if (!m) { clusterDirty.delete(id); return Promise.resolve(); }
      const clusters = {};
      [...m.entries()].sort((a, b) => b[1].last - a[1].last).slice(0, 200).forEach(([k, v]) => { clusters[k] = v; });
      return Promise.resolve()
        .then(() => writeJson(path.join(analysisDir(), id + '.json'), JSON.stringify({ clusters })))   /* [R3-B-05] 原子写单源 */
        .then(
          () => { clusterDirty.delete(id); },
          e => { console.warn('[LSM] 聚类缓存保存失败:', e && e.message || e); },
        );
    });
    return Promise.all(pending).then(() => {});
  }
  /* [B07/SOL-089 + SOL-117] 文件落盘 50ms/200 行批量合并 + 同服务单串行写链（append/clear/prune/restore 全部同链有序） */
  const fileBufs = new Map();
  const ioTails = new Map();
  const MAX_LOG_BYTES = Number(deps.maxLogBytes) > 0 ? Number(deps.maxLogBytes) : 2 * 1024 * 1024;   /* [N208-B4] 支持测试注入小阈值，生产默认 2MB */
  const fileByteSize = new Map();   /* [N208-B4] 各服务 .log 已知字节数缓存（外部清空经 writeLogFileSerial 自动重同步） */
  function enqueueIo(id, taskFn) {
    const prev = ioTails.get(id) || Promise.resolve();
    const job = prev.then(() => taskFn());
    const tail = job.catch(() => {});
    ioTails.set(id, tail);
    tail.then(() => { if (ioTails.get(id) === tail) ioTails.delete(id); });
    return job;
  }
  function flushFileBuf(id) {
    const b = fileBufs.get(id);
    if (!b) return null;
    fileBufs.delete(id);
    if (b.timer) { clearTimeout(b.timer); b.timer = null; }
    if (!b.lines.length) { b.resolveDone(); return b.doneP; }
    const text = b.lines.join('');
    b.lines = [];
    const file = path.join(logsDir(), String(id) + '.log');
    enqueueIo(id, async () => {
      try {
        await fsp.appendFile(file, text, 'utf8');
        const key = String(id);
        let sz = fileByteSize.get(key);
        if (sz == null) { try { sz = (await fsp.stat(file)).size; } catch { sz = Buffer.byteLength(text, 'utf8'); } }
        else sz += Buffer.byteLength(text, 'utf8');
        fileByteSize.set(key, sz);
        /* [N208-B4] 运行期超阈值直接在同一串行任务内轮转（绝不 await writeLogFileSerial 防自死锁） */
        if (sz >= MAX_LOG_BYTES) { const rotated = await rotateTailIfOverCap(key, file); if (rotated) requestFtsInvalidate(key, true); }
      }
      catch (e) { console.warn('[LSM] 日志批量落盘失败:', e && e.message); }
      finally { b.resolveDone(); }
    });
    return b.doneP;
  }
  function writeLogFileSerial(id, fn) {
    const key = String(id);
    flushFileBuf(key);   /* 先同步把尚在时间窗内的缓冲行刷入串行链，保证后续 fn 排在其后 */
    const job = enqueueIo(key, async () => {
      try { return await fn(); }
      finally {
        try {
          const st = await fsp.stat(path.join(logsDir(), key + '.log'));
          fileByteSize.set(key, st.size);   /* 外部截断/恢复后同步真实字节数 */
        } catch { fileByteSize.delete(key); }
      }
    });
    logWriteQ.set(key, job.catch(() => {}));
    return job;
  }
  function flushAllLogWrites() {
    for (const id of [...fileBufs.keys()]) flushFileBuf(id);
    return Promise.all([...ioTails.values()]).then(() => {});
  }
  function pushLog(serviceId, stream, text) {
    const entry = { ts: Date.now(), stream, text: String(text) };
    logRingOf(serviceId).push(entry);          /* 固定容量环：O(1) 写入，满环覆盖最旧（原数组 splice O(N)） */
    logBatcher.push(serviceId, entry);         /* 批量推渲染层（service:logBatch） */
    clusterFeed(serviceId, entry);
    if (typeof onOtlp === 'function') onOtlp(serviceId, entry);
    /* [B07/SOL-089] 合法 id 入 50ms/200 行批量缓冲，满阈值立即合并 flush，减少慢盘逐条 appendFile */
    if (isValidServiceId(serviceId)) {
      let b = fileBufs.get(serviceId);
      if (!b) {
        let resolveDone;
        const doneP = new Promise(r => { resolveDone = r; });
        b = { lines: [], timer: null, doneP, resolveDone };
        b.timer = setTimeout(() => { flushFileBuf(serviceId); }, FILE_BATCH_MS);
        fileBufs.set(serviceId, b);
      }
      b.lines.push(JSON.stringify(entry) + '\n');
      logWriteQ.set(serviceId, b.doneP);
      if (b.lines.length >= FILE_BATCH_MAX_LINES) flushFileBuf(serviceId);
    }
    if (fts.ready) fts.worker.postMessage({ cmd: 'insert', id: serviceId, entry });
    else if (fts.queue.length < 20000) fts.queue.push({ id: serviceId, entry });
  }

  /* [N208-B4] 仅读尾部窗口（上限 2*MAX_LOG_BYTES）避免 readFile 整个大文件；保留 ≤1500 行且受 MAX_LOG_BYTES 约束的最新完整行 */
  async function rotateTailIfOverCap(id, file) {
    const key = String(id);
    try {
      const st1 = await fsp.stat(file);
      if (st1.size < MAX_LOG_BYTES) { fileByteSize.set(key, st1.size); return false; }
      let text;
      const win = Math.min(st1.size, MAX_LOG_BYTES * 2);
      if (win < st1.size && typeof fsp.open === 'function') {
        const fh = await fsp.open(file, 'r');
        try {
          const buf = Buffer.alloc(win);
          const r = await fh.read(buf, 0, win, st1.size - win);
          text = buf.toString('utf8', 0, r.bytesRead);
          const nl = text.indexOf('\n');
          if (nl >= 0) text = text.slice(nl + 1);   /* 丢弃窗口起始半截行 */
        } finally { await fh.close(); }
      } else text = await fsp.readFile(file, 'utf8');
      const st2 = await fsp.stat(file);
      if (st2.size !== st1.size) return false;
      const allLines = text.split('\n').filter(Boolean);
      const keep = [];
      let keepBytes = 0;
      for (let i = allLines.length - 1; i >= 0 && keep.length < 1500; i--) {
        const lineBytes = Buffer.byteLength(allLines[i], 'utf8') + 1;
        if (keep.length > 0 && keepBytes + lineBytes > MAX_LOG_BYTES) break;
        keep.unshift(allLines[i]);
        keepBytes += lineBytes;
      }
      const outText = keep.length ? keep.join('\n') + '\n' : '';
      const tmp = `${file}.rotate-tmp-${process.pid}`;
      await fsp.writeFile(tmp, outText, 'utf8');
      await fsp.rename(tmp, file);
      fileByteSize.set(key, Buffer.byteLength(outText, 'utf8'));
      return true;
    } catch { return false; }
  }
  function rotateIfNeeded(id) {   /* [B07/SOL-117] 轮转也走同一文件串行链，先刷缓冲再 stat/rename 防覆盖并发追加 */
    const file = isValidServiceId(id) ? path.join(logsDir(), String(id) + '.log') : null;   /* [F-01] */
    if (!file) return Promise.resolve();
    return writeLogFileSerial(id, () => rotateTailIfOverCap(id, file)).then(rotated => { if (rotated) requestFtsInvalidate(id, true); }).catch(() => {});
  }
  /* ==================== [v7] FTS：worker 线程 + 分片增量落盘 ==================== */
  const fts = { worker: null, ready: false, fatal: false, fails: 0, seq: 0, pending: new Map(), queue: [], persistWaiters: new Set(), pendingInvalidations: new Set() };
  function requestFtsInvalidate(serviceId, withUiSend = true) {
    const sid = String(serviceId);
    if (!isValidServiceId || !isValidServiceId(sid)) return;
    if (withUiSend) { try { send('logs:invalidated', { serviceId: sid }); } catch {} }
    if (!fts.pendingInvalidations) fts.pendingInvalidations = new Set();
    if (fts.worker && fts.ready) {
      try { fts.worker.postMessage({ cmd: 'invalidate', id: sid }); fts.pendingInvalidations.delete(sid); }
      catch { try { fts.pendingInvalidations.add(sid); } catch {} }
    } else {
      try { fts.pendingInvalidations.add(sid); } catch {}
    }
  }
  function flushFtsInvalidations() {
    if (!fts.worker || !fts.ready || !fts.pendingInvalidations) return;
    for (const id of [...fts.pendingInvalidations]) {
      try { fts.worker.postMessage({ cmd: 'invalidate', id }); fts.pendingInvalidations.delete(id); } catch {}
    }
  }
  fts.invalidateService = sid => requestFtsInvalidate(sid, true);   /* 供 data-service 共享同一 fts 实例调用 */
  function settleFtsPersist(result) {
    const ws = [...fts.persistWaiters];
    fts.persistWaiters.clear();
    for (const w of ws) { try { w(result); } catch {} }
  }
  /* [N206/S5] 等待 worker 真实落盘后回执（[N210-C] WAL 模式：persisted/persistedPartial 在事务提交与分片 checkpoint 完成后发送） */
  function flushFtsPersist() {
    if (!fts.worker || !fts.ready) return Promise.resolve({ ok: false, notReady: true, acknowledged: false });
    return new Promise(resolve => {
      fts.persistWaiters.add(resolve);
      try { fts.worker.postMessage({ cmd: 'persist' }); }
      catch (e) { fts.persistWaiters.delete(resolve); resolve({ ok: false, error: String(e && e.message || e), acknowledged: false }); }
    });
  }
  function ftsStart() {
    try {
      fts.worker = new Worker(path.join(__dirname, 'fts-worker.js'), { workerData: { dir: logsDir() } });
      fts.worker.on('message', m => {
        if (m.cmd === 'ready') {
          fts.ready = true; fts.fatal = false;
          send('fts:status', { ready: true });
          /* [F-12] 循环排水直至队列空（每批 5000 分批 postMessage）——原仅排首批，积压 >5000
             时余项滞留 fts.queue（上限 20000），重启窗口后首批之外的日志永不入索引 */
          while (fts.queue.length) {
            const q = fts.queue.splice(0, 5000);
            for (const it of q) fts.worker.postMessage({ cmd: 'insert', id: it.id, entry: it.entry });
          }
          flushFtsInvalidations();   /* [N208-B5] ready 排空队列后补发清空/轮转期间积压的索引失效 */
          return;
        }
        if (m.cmd === 'persisted') { settleFtsPersist({ ok: true, acknowledged: true }); return; }
        if (m.cmd === 'persistedPartial') { settleFtsPersist({ ok: false, partial: true, dirty: m.dirty || 0, acknowledged: false }); return; }
        if (m.cmd === 'result' && fts.pending.has(m.ref)) {
          const p = fts.pending.get(m.ref); fts.pending.delete(m.ref); clearTimeout(p.to); p.resolve(m.payload);
        }
      });
      fts.worker.on('error', e => { settleFtsPersist({ ok: false, error: e.message, acknowledged: false }); console.warn('[LSM] fts worker error:', e.message); });
      fts.worker.on('exit', code => {
        fts.ready = false;
        settleFtsPersist({ ok: false, exited: true, code, acknowledged: false });
        send('fts:status', { ready: false });
        if (isQuitting && isQuitting()) return;
        if (code !== 0 && fts.fails < 2) { fts.fails++; setTimeout(ftsStart, 1200); }
        else if (fts.fails >= 2) { fts.fatal = true; send('fts:status', { ready: false, fatal: true }); }
      });
    } catch (e) { fts.fatal = true; console.warn('[LSM] fts worker:', e.message); }
  }
  function ftsSearch(p) {
    return new Promise(resolve => {
      if (!fts.worker || !fts.ready) return resolve({ ok: false, error: t('fts.notReady') });
      const ref = ++fts.seq;
      const to = setTimeout(() => { if (fts.pending.has(ref)) { fts.pending.delete(ref); resolve({ ok: false, error: t('llm.errTimeout') }); } }, 10000);
      fts.pending.set(ref, { resolve, to });
      fts.worker.postMessage({ cmd: 'search', ref, p });
    });
  }
  async function history(serviceId) {     /* [N57] 日志尾读（256KB 尾窗、后 400 行 JSON）IPC 迁出 main.js */
    const file = (isValidServiceId(serviceId) ? path.join(logsDir(), String(serviceId) + '.log') : null);
    try {
      const st = await fsp.stat(file);
      let text;
      const TAIL = 256 * 1024;
      if (st.size > TAIL) {
        const fh = await fsp.open(file, 'r');
        const buf = Buffer.alloc(TAIL);
        await fh.read(buf, 0, TAIL, st.size - TAIL);
        await fh.close();
        text = buf.toString('utf8');
        const nl = text.indexOf('\n');
        if (nl >= 0) text = text.slice(nl + 1);
      } else text = await fsp.readFile(file, 'utf8');
      return text.split('\n').filter(Boolean).slice(-400).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }
  async function saveLogFile(p) {          /* [N57] 日志导出保存对话框 IPC 迁出 main.js */
    const { serviceId, text } = p || {};
    const svc = getDb().services.find(s => s.id === serviceId);
    const r = await dialog.showSaveDialog(getAnyWin(), {
      title: t('log.export'),
      defaultPath: path.join(getDownloadsDir(), `opsdeck-logs-${(svc && svc.name) || 'service'}-${new Date().toISOString().slice(0, 10)}.log`),
      filters: [{ name: 'Log', extensions: ['log', 'txt'] }],
    });
    if (r.canceled || !r.filePath) return null;
    await fsp.writeFile(r.filePath, String(text), 'utf8');
    return r.filePath;
  }
  function registerIpc(ipcHandle) {        /* [N57] IPC 注册迁出 main.js */
    ipcHandle('logs:history', (e, serviceId) => history(serviceId));
    ipcHandle('logs:saveFile', (e, p) => saveLogFile(p));
    ipcHandle('logs:search', (e, p) => ftsSearch(sanitizeDeep(p) || {}));
  }

  return { logBuf, logWriteQ, logWriteDepth, LOG_LIMIT, logBatcher, errClusters, clusterDirty,
    ensureClusters, clusterFeed, persistClusters, pushLog, rotateIfNeeded, fts, ftsStart, ftsSearch,
    writeLogFileSerial, flushAllLogWrites, flushFtsPersist, flushFtsInvalidations, requestFtsInvalidate, history, saveLogFile, registerIpc };
}

module.exports = { createLogService };
