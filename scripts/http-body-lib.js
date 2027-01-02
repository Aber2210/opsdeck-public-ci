/** [B03/SOL-069] HTTP 请求体读取共享单源：
 *  - 收集 Buffer 分块并在 end 一次性 Buffer.concat().toString('utf8')，杜绝多字节 UTF-8 跨 chunk 被字符串 += 截断成 U+FFFD；
 *  - 超 maxBytes 停止缓存并排空（drain）请求流至 end 后 reject 413，让调用方正常回 413 JSON（避免立即 destroy 导致客户端收 RST 看不到状态码）；
 *  - error / aborted / premature close / timeout 全部保证 Promise settle 一次且清理监听器与计时器。 */
'use strict';

function httpBodyError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function readRequestBody(req, maxBytes = 5 * 1024 * 1024, timeoutMs = 15000) {
  const limit = Number.isFinite(+maxBytes) && +maxBytes > 0 ? +maxBytes : 5 * 1024 * 1024;
  const tmo = Number.isFinite(+timeoutMs) && +timeoutMs > 0 ? +timeoutMs : 15000;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0, done = false, overflowed = false;

    const noop = () => {};
    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('data', noop);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };
    const settle = (fn, val) => {
      if (done) return;
      done = true;
      cleanup();
      fn(val);
    };

    function onData(d) {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d);
      total += b.length;
      if (total > limit) {
        overflowed = true;
        total = 0;
        chunks.length = 0;
        req.removeListener('data', onData);
        req.on('data', noop);   /* 排空剩余请求体，等待 end 后统一回 413 */
        try { req.resume(); } catch {}
      } else if (!overflowed) {
        chunks.push(b);
      }
    }
    function onEnd() {
      if (overflowed) settle(reject, httpBodyError(413, 'payload too large'));
      else settle(resolve, Buffer.concat(chunks, total));
    }
    function onError(e) { settle(reject, httpBodyError(400, 'request body read error: ' + (e && e.message || e))); }
    function onAborted() { settle(reject, httpBodyError(400, 'request aborted')); }
    function onClose() { if (!done) settle(reject, httpBodyError(400, 'request closed before body end')); }

    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      settle(reject, httpBodyError(408, 'request body timeout'));
    }, tmo);
    if (timer && typeof timer.unref === 'function') timer.unref();

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
    req.once('close', onClose);
  });
}

module.exports = { readRequestBody };
