'use strict';
/** [N168] 流式进度下载 + AbortSignal 取消 + SHA256 强校验 + 原子落盘（零 Electron 依赖，纯 fetch 注入可复用） */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const { Transform, Readable } = require('stream');
const { pipeline } = require('stream/promises');
const zlib = require('zlib');

function makeAbortError(msg = '下载已取消') {
  const e = new Error(msg);
  e.name = 'AbortError';
  e.code = 'ABORT_ERR';
  return e;
}

/**
 * [N172] 安全关闭写流并清理 .part 临时文件（Windows 句柄异步释放竞态修复）：
 * 先 await 底层句柄 'close' 事件（带超时兜底防悬挂），再对 EBUSY/EPERM 有限重试删除，
 * 保证函数 resolve 时句柄已释放且 .part 已尽力移除，调用方收到 Promise reject 即可安全重试。
 */
async function closeStreamAndRemovePart(stream, partPath, fsMod = fs) {
  const w = stream;
  if (w) {
    try {
      if (!w.closed) {
        await new Promise(resolve => {
          let settled = false;
          let timer = null;
          const done = () => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(); };
          timer = setTimeout(done, 1200);
          if (typeof w.once === 'function') w.once('close', done);
          try { if (typeof w.destroy === 'function') w.destroy(); } catch (_) {}
          if (w.closed) done();
        });
      } else {
        try { if (typeof w.destroy === 'function') w.destroy(); } catch (_) {}
      }
    } catch (_) {}
  }
  for (let i = 0; i < 15; i++) {
    try {
      if (!fsMod.existsSync(partPath)) return;
      fsMod.unlinkSync(partPath);
      return;
    } catch (e) {
      const code = e && e.code;
      if (code === 'ENOENT') return;
      if (i < 14) await new Promise(r => setTimeout(r, 40));
    }
  }
  try { if (fsMod.existsSync(partPath)) fsMod.unlinkSync(partPath); } catch (_) {}
}

/** 从 SHA256SUMS 文本中解析指定文件名对应的 sha256（支持 `hash  name`、`hash *name` 或裸 64hex 行） */
function parseExpectedSha(sumsText, fileName) {
  const lines = String(sumsText || '').replace(/\r\n/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
  for (const ln of lines) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(.*)$/.exec(ln);
    if (m && m[2].trim() === fileName) return m[1].toLowerCase();
  }
  const bare = lines.find(l => /^[a-fA-F0-9]{64}$/.test(l));
  return bare ? bare.toLowerCase() : '';
}

function headerGet(headers, key) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(key) || '';
  return headers[key] || headers[key.toLowerCase()] || '';
}

async function readBodyText(res) {
  if (typeof res.text === 'function') return res.text();
  const chunks = [];
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; if (value) chunks.push(Buffer.from(value)); }
  } else if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    for await (const c of res.body) chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 流式下载到 <destPath>.part-<pid>，边下边回调进度与算 SHA256，通过清单哈希校验后才原子 rename 到 destPath。
 * 成功返回 { packagePath, size, sha256Verified }；哈希/网络错误抛 Error；超时抛 code==='ETIMEDOUT' 的 Error；取消抛 name==='AbortError' 的异常。
 */
async function downloadPackageStream(opts = {}) {
  const {
    url, destPath, checksumsUrl = null, fileName = path.basename(destPath || 'update.zip'),
    headers = {}, signal = null, onProgress = () => {}, fetchFn = (...a) => fetch(...a),
    timeoutMs = 300000, checksumTimeoutMs = 0, allowMissingChecksum = false, expectedSha256 = '',
  } = opts;
  if (!url || !destPath) throw new Error('downloadPackageStream 缺少 url 或 destPath');

  const internalAc = new AbortController();
  const onOuterAbort = () => internalAc.abort();
  if (signal) {
    if (signal.aborted) throw makeAbortError();
    signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  let timedOut = false;   /* [UC-060] 区分内部超时 abort 与外部用户取消 abort */
  const timer = setTimeout(() => { timedOut = true; internalAc.abort(); }, Math.max(1000, Number(timeoutMs) || 300000));

  const part = destPath + `.part-${process.pid}-${Date.now()}`;
  let ws = null;
  let received = 0;
  const hash = crypto.createHash('sha256');

  const cleanupPart = async () => {
    const cur = ws;
    ws = null;
    await closeStreamAndRemovePart(cur, part);
  };

  try {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch {}

    const res = await fetchFn(url, { headers, signal: internalAc.signal });
    if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'network'));
    const total = Number(headerGet(res.headers, 'content-length')) || 0;
    try { onProgress(0, total); } catch (_) {}

    const body = res.body;
    let src = null;
    if (body && typeof body.getReader === 'function') src = Readable.fromWeb(body);
    else if (body && (typeof body.pipe === 'function' || typeof body[Symbol.asyncIterator] === 'function')) src = body;
    if (!src) throw new Error('下载响应缺少可读 body 流');

    ws = fs.createWriteStream(part);
    /* [N172] 官方 pipeline + Transform 统一协调源/计数/写盘流取消销毁，杜绝手工循环 write-after-destroy uncaughtException 与句柄竞态 */
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        const buf = Buffer.from(chunk);
        hash.update(buf);
        received += buf.length;
        try { onProgress(received, total); } catch (_) {}
        cb(null, buf);
      },
    });
    await pipeline(src, counter, ws, { signal: internalAc.signal });
    ws = null;

    // 先拿期望 sha256 再比对，全部通过才 rename
    let expected = String(expectedSha256 || '').toLowerCase();
    if (!expected && checksumsUrl) {
      /* [UC-101] checksumTimeoutMs 独立控制清单拉取超时，与包体 downloadTimeoutMs 解耦 */
      const sumMs = Math.max(50, Number(checksumTimeoutMs) || Math.min(60000, Number(timeoutMs) || 300000));
      const sumAc = new AbortController();
      let sumTimedOut = false;
      const sumTimer = setTimeout(() => { sumTimedOut = true; sumAc.abort(); }, sumMs);
      const onDlAbort = () => sumAc.abort();
      if (internalAc.signal.aborted) sumAc.abort();
      else internalAc.signal.addEventListener('abort', onDlAbort, { once: true });
      try {
        const sres = await fetchFn(checksumsUrl, { headers, signal: sumAc.signal });
        if (!sres || !sres.ok) throw new Error('SHA256SUMS 清单拉取失败 HTTP ' + (sres ? sres.status : 'network'));
        const txt = await readBodyText(sres);
        expected = parseExpectedSha(txt, fileName);
      } catch (se) {
        if (sumTimedOut && !internalAc.signal.aborted) {
          throw Object.assign(new Error('SHA256SUMS 清单拉取超时（checksumTimeoutMs）'), { code: 'ETIMEDOUT' });
        }
        throw se;
      } finally {
        clearTimeout(sumTimer);
        internalAc.signal.removeEventListener('abort', onDlAbort);
      }
    }
    if (!expected) {
      if (!allowMissingChecksum) throw new Error('缺少 SHA256SUMS 哈希清单，已按安全默认拒绝下载（可显式开启兼容开关）');
      const actual = hash.digest('hex');
      if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
      fs.renameSync(part, destPath);
      return { packagePath: destPath, size: received, sha256Verified: false, actualSha256: actual };
    }

    const actual = hash.digest('hex');
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`SHA256 校验失败（哈希不匹配）：期望 ${expected.slice(0, 16)}… 实际 ${actual.slice(0, 16)}…`);
    }

    if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
    fs.renameSync(part, destPath);
    try { onProgress(received, total || received); } catch (_) {}
    return { packagePath: destPath, size: received, sha256Verified: true };
  } catch (err) {
    await cleanupPart();
    /* [UC-060] 内部超时优先于通用 abort 判定：抛非 AbortError 的 ETIMEDOUT，上层走失败分支而非用户取消 */
    if (timedOut && !(signal && signal.aborted)) {
      throw Object.assign(new Error('下载超时（超过 timeoutMs）'), { code: 'ETIMEDOUT' });
    }
    if (internalAc.signal.aborted || (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))) throw makeAbortError();
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}


/* [N208-B7S][M-P2-05] zip 解压安全上限：非法/非正数覆盖参数一律回退生产安全默认大上限 */
function resolveZipLimits(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const posNum = (v, def) => (typeof v === 'number' && Number.isFinite(v) && v > 0) ? Math.floor(v) : def;
  return {
    maxTotalBytes: posNum(o.maxTotalBytes, 2 * 1024 * 1024 * 1024),
    maxEntryBytes: posNum(o.maxEntryBytes, 512 * 1024 * 1024),
    maxEntries: posNum(o.maxEntries, 20000),
  };
}
function locateZipEocd(buf) {
  if (!buf || buf.length < 22) return -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}
/* 不膨胀数据的中央目录预扫描：条目数、Zip Slip/绝对路径、symlink、声明单条与总字节上限预检 */
function scanZipCentralDir(buf, limits, destDir) {
  const eocd = locateZipEocd(buf);
  if (eocd < 0) throw new Error('非法 zip 文件（未找到 End of Central Directory）');
  const count = buf.readUInt16LE(eocd + 10);
  if (count > limits.maxEntries) throw new Error('zip 条目数超过上限（' + count + ' > ' + limits.maxEntries + '）');
  let pos = buf.readUInt32LE(eocd + 16);
  const root = path.resolve(destDir);
  const entries = [];
  let declaredTotal = 0;
  for (let idx = 0; idx < count; idx++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('zip central directory 损坏');
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttr = buf.readUInt32LE(pos + 38);
    const localOff = buf.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > buf.length) throw new Error('zip central directory 损坏');
    const rawName = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos = nextPos;
    const normName = rawName.replace(/\\/g, '/');
    if (!normName || normName.includes('\0')) throw new Error('zip 条目名非法');
    const target = path.resolve(root, normName);
    if ((target !== root && !target.startsWith(root + path.sep)) || normName.startsWith('/') || /^[A-Za-z]:/.test(normName)) {
      throw new Error('zip 包含路径穿越条目（Zip Slip 已安全拦截）: ' + normName);
    }
    if (((externalAttr >>> 16) & 0xF000) === 0xA000) {
      throw new Error('zip 包含符号链接条目（已拒绝）: ' + normName);
    }
    if (uncompSize > limits.maxEntryBytes) throw new Error('zip 单条目解压大小超过上限: ' + normName);
    declaredTotal += uncompSize;
    if (declaredTotal > limits.maxTotalBytes) throw new Error('zip 解压总字节数超过上限');
    entries.push({ normName, target, method, compSize, uncompSize, localOff });
  }
  return { count, entries };
}

/**
 * 纯 Node 内置同步 ZIP 解压兜底（支持 STORED method=0 与 DEFLATE method=8）：
 * 零外部 tar/unzip/python 命令、跨平台（Windows/Linux/macOS 一致）；带 Zip Slip 路径穿越防护与解压大小校验。
 */
function extractZipNodeSync(zipPath, destDir, opts = {}) {
  const limits = resolveZipLimits(opts);
  const buf = fs.readFileSync(zipPath);
  const { count, entries } = scanZipCentralDir(buf, limits, destDir);
  const root = path.resolve(destDir);
  fs.mkdirSync(root, { recursive: true });
  let written = 0;
  let actualTotal = 0;
  for (const ent of entries) {
    const { normName, target, method, compSize, uncompSize, localOff } = ent;
    if (normName.endsWith('/')) { fs.mkdirSync(target, { recursive: true }); continue; }
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('zip local file header 损坏: ' + normName);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    if (comp.length !== compSize) throw new Error('zip 压缩数据不完整: ' + normName);
    let data;
    if (method === 0) {
      if (comp.length > limits.maxEntryBytes) throw new Error('zip 单条目解压大小超过上限: ' + normName);
      data = Buffer.from(comp);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(comp, { maxOutputLength: limits.maxEntryBytes });
      } catch (e) {
        if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|too large|larger than/i.test(String(e.message || '')))) {
          throw new Error('zip 条目解压超过单文件大小上限: ' + normName);
        }
        throw e;
      }
    } else throw new Error('zip 不支持的压缩算法 method=' + method + ' (' + normName + ')');
    if (uncompSize && data.length !== uncompSize) throw new Error('zip 解压长度不匹配: ' + normName);
    actualTotal += data.length;
    if (actualTotal > limits.maxTotalBytes) throw new Error('zip 解压实际总字节数超过上限');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    written++;
  }
  return { count, written };
}

/* [N208-B8 ACC-B8-01] 外部 tar/unzip 不服从声明 uncompSize（按流末尾解压），仅比对声明值会被伪造小头绕过。
   在外部工具前逐条在内存做受 maxOutputLength 约束的真实预膨胀并核对实际字节数（单条 <=maxEntryBytes、累计 <=maxTotalBytes、实长===声明长），不落盘。 */
function verifyInflateMatchesHeaders(buf, entries, limits) {
  let totalActual = 0;
  for (const ent of entries) {
    const { normName, method, compSize, uncompSize, localOff } = ent;
    if (normName.endsWith('/')) continue;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error('zip local file header 损坏: ' + normName);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    if (comp.length !== compSize) throw new Error('zip 压缩数据不完整: ' + normName);
    let actual = 0;
    if (method === 0) {
      if (comp.length > limits.maxEntryBytes) throw new Error('zip 条目实际字节超过单文件上限: ' + normName);
      actual = comp.length;
    } else if (method === 8) {
      let data = null;
      try {
        data = zlib.inflateRawSync(comp, { maxOutputLength: limits.maxEntryBytes });
      } catch (e) {
        if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|too large|larger than/i.test(String(e.message || '')))) {
          throw new Error('zip 条目实际解压超过单文件上限（外部 tar 前预检拦截）: ' + normName);
        }
        throw e;
      }
      actual = data.length;
      data = null;
    } else throw new Error('zip 不支持的压缩算法 method=' + method + ' (' + normName + ')');
    if (actual !== uncompSize) throw new Error('zip 条目实际解压长度与声明不一致（伪造头预检拦截）: ' + normName);
    totalActual += actual;
    if (totalActual > limits.maxTotalBytes) throw new Error('zip 实际解压总字节数超过上限（外部 tar 前预检拦截）');
  }
  return { totalActualBytes: totalActual };
}

/* [N208-B8 ACC-B8-01 纵深] 外部工具落盘后实测目录审计：不跟随符号链接，拒 symlink/特殊文件与超单条/总量/条目数/超深目录 */
function verifyExtractedTreeLimits(dirAbs, limitsInput) {
  const limits = resolveZipLimits(limitsInput || {});
  const errors = [];
  let totalBytes = 0, entryCount = 0;
  const root = path.resolve(dirAbs);
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length && !errors.length) {
    const { dir, depth } = stack.pop();
    let names = [];
    try { names = fs.readdirSync(dir); } catch { errors.push('目录读取失败：' + dir); break; }
    for (const name of names) {
      const fp = path.join(dir, name);
      entryCount++;
      if (entryCount > limits.maxEntries) { errors.push('落盘条目数超过上限'); break; }
      let st;
      try { st = fs.lstatSync(fp); } catch { errors.push('lstat 失败：' + name); break; }
      if (st.isSymbolicLink()) { errors.push('解压产物含符号链接（已拒绝）：' + name); break; }
      if (st.isDirectory()) {
        if (depth + 1 > 128) { errors.push('解压目录层级过深（疑似恶意深目录）'); break; }
        stack.push({ dir: fp, depth: depth + 1 });
      } else if (st.isFile()) {
        if (st.size > limits.maxEntryBytes) { errors.push('落盘单文件超过大小上限：' + name); break; }
        totalBytes += st.size;
        if (totalBytes > limits.maxTotalBytes) { errors.push('落盘文件总字节数超过上限'); break; }
      } else {
        errors.push('解压产物含非普通文件/非目录条目（FIFO/设备等）：' + name);
        break;
      }
    }
  }
  return { ok: errors.length === 0, errors, totalBytes, entryCount };
}

/**
 * 解压 zip 到目标目录：依次尝试系统原生 tar（Windows 优先 System32 的 bsdtar 以避开 GNU tar 不支持 zip）、unzip、PATH tar。
 * 返回 { ok: true, tool } 或 { ok: false, error }。
 */
function extractZipArchive(zipPath, destDir, opts = {}) {
  const isWin = process.platform === 'win32';
  fs.mkdirSync(destDir, { recursive: true });
  const limits = resolveZipLimits(opts);
  /* [M-P2-05 + ACC-B8-01] 外部 tar/unzip 之前先做中央目录声明预检 + 逐条真实预膨胀核对（防伪造小 uncompSize 头绕过）；
     非标准 zip（无 EOCD）跳过预检走原候选与兜底流程兼容 */
  let zipBuf = null;
  try { zipBuf = fs.readFileSync(zipPath); } catch {}
  if (zipBuf && locateZipEocd(zipBuf) >= 0) {
    try {
      const scan = scanZipCentralDir(zipBuf, limits, destDir);
      verifyInflateMatchesHeaders(zipBuf, scan.entries, limits);
    } catch (e) {
      return { ok: false, error: '解压更新 zip 预检拒绝：' + ((e && e.message) || e) };
    }
  }
  const candidates = [];
  if (isWin && process.env.SystemRoot) candidates.push({ cmd: path.join(process.env.SystemRoot, 'System32', 'tar.exe'), args: ['-xf', zipPath, '-C', destDir] });
  if (opts.tarCommand) candidates.push({ cmd: opts.tarCommand, args: ['-xf', zipPath, '-C', destDir] });
  candidates.push({ cmd: 'tar', args: ['-xf', zipPath, '-C', destDir] });
  candidates.push({ cmd: opts.unzipCommand || 'unzip', args: ['-q', '-o', zipPath, '-d', destDir] });

  const errors = [];
  for (const c of candidates) {
    try {
      const r = cp.spawnSync(c.cmd, c.args, { encoding: 'utf8', timeout: 120000, windowsHide: true });
      if (r.status === 0 && fs.existsSync(destDir) && fs.readdirSync(destDir).length > 0) {
        const post = verifyExtractedTreeLimits(destDir, limits);
        if (post.ok) return { ok: true, tool: c.cmd };
        /* 落盘实测超限或含危险条目：立即清理超限产物并直接失败，不换工具重复解炸弹 */
        try { fs.rmSync(destDir, { recursive: true, force: true }); fs.mkdirSync(destDir, { recursive: true }); } catch {}
        return { ok: false, error: '外部解压落盘审计未通过（已清理危险/超限产物）：' + post.errors.join('；') };
      }
      errors.push(`${path.basename(c.cmd)} rc=${r.status} ${String(r.stderr || '').slice(0, 160)}`);
    } catch (e) {
      errors.push(`${path.basename(c.cmd)} err=${e.message}`);
    }
  }
  /* [N170] 外部 tar/unzip 均失败（如 Linux GNU tar 不支持 zip 且无 unzip）时，使用纯 Node 内置同步 ZIP 解压兜底 */
  try {
    const r = extractZipNodeSync(zipPath, destDir, opts);
    if (r.written > 0 && fs.readdirSync(destDir).length > 0) return { ok: true, tool: 'node-builtin-zip' };
    errors.push('node-builtin-zip 解压结果为空');
  } catch (e) {
    errors.push('node-builtin-zip err=' + (e && e.message));
  }
  return { ok: false, error: '解压更新 zip 失败：' + errors.join(' | ') };
}

module.exports = { downloadPackageStream, extractZipArchive, extractZipNodeSync, closeStreamAndRemovePart, parseExpectedSha, verifyExtractedTreeLimits };
