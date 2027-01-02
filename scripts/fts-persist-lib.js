/** [B07/SOL-065 + SOL-118] FTS 脏分片持久化纯函数：
 *  逐分片导出内存 Buffer → 原子写盘 → 直接对内存 Buffer 算 sha256（不重读磁盘文件）；
 *  写盘失败的分片记入 failedShards 且不更新 checkpoint 中的旧 hash（不污染恢复点），由调用方保留在 dirty 重试。 */
function persistShards(shards, deps = {}) {
  const { pathFor, exportBuf, writeAtomic, sha256Buf, cp } = deps;
  const prevFiles = (cp && cp.files && typeof cp.files === 'object') ? cp.files : {};
  const files = Object.assign({}, prevFiles);
  const okShards = [];
  const failedShards = [];
  const list = Array.isArray(shards) ? shards : [...(shards || [])];
  for (const sh of list) {
    const name = `fts-${sh}.db`;
    try {
      const raw = exportBuf(sh);
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      writeAtomic(pathFor(sh), buf);
      files[name] = sha256Buf(buf);
      okShards.push(sh);
    } catch (e) {
      void e;
      failedShards.push(sh);
    }
  }
  return { okShards, failedShards, files };
}

module.exports = { persistShards };
