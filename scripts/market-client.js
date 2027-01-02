/** [N38/N63] 市场客户端领域服务（自 main.js 迁出）：市场源解析（主源 + 镜像，受出站校验约束）、
 *  鉴权头、带镜像回退的 JSON/文本获取、绝对 dist URL 镜像候选、二进制包获取（2MB 上限）与缓存目录；
 *  [N63 R268] 镜像隔离：漂移>10 的源隔离 30 分钟，隔离期内 fetchAny/mirrorOfUrl/fetchBufAny 跳过该源。
 *  主进程状态/回调经 deps 注入：getDb()、outboundOk(url)、getUserData()；可选 now/quarantineMs 供单测。
 *  IPC 处理器（market:* / plugins:install 等）见 [N59] scripts/market-service.js。 */
const path = require('path');
const { readBodyCappedBuffer } = require('./util-lib.js');

/* [UC-012] origin 精确相等判定（非 startsWith 前缀），防 https://market.example.com.evil.com 伪造同源 */
function isOriginInList(u, originList) {
  let origin;
  try { origin = new URL(String(u)).origin; } catch { return false; }
  if (!origin || origin === 'null') return false;
  for (const base of originList || []) {
    try { if (new URL(String(base)).origin === origin) return true; } catch {}
  }
  return false;
}

function createMarketClient(deps) {
  const { getDb, outboundOk, getUserData, now = () => Date.now(), quarantineMs = 30 * 60 * 1000,
    fetchFn = (...a) => fetch(...a), resolveEnvValue } = deps;
  const quarantined = new Map();   /* mirror origin -> until ts（[N63] 运行时隔离，过期自动恢复） */

  function marketOrigins() {                   /* [v13.1] 主源 + mirrors 回退（同路径换源）；[R309] 出站 URL 约束 */
    const mk = (getDb().settings || {}).market || {};
    return [String(mk.url || '')].concat((Array.isArray(mk.mirrors) ? mk.mirrors : []).filter(u => /^https?:\/\//.test(u))).filter(Boolean)
      .filter(u => outboundOk(u))
      .map(u => u.replace(/\/+$/, ''));
  }
  function marketHeaders() {
    const raw = String(((getDb().settings || {}).market || {}).token || '');
    if (!raw) return {};
    /* ${SECRET:...} 引用经注入的 vault resolveEnvValue 解析；未注入时不把占位符字面量外发 */
    const tk = typeof resolveEnvValue === 'function' ? String(resolveEnvValue(raw) || '')
      : (raw.includes('${SECRET:') ? '' : raw);
    return tk ? { Authorization: 'Bearer ' + tk } : {};
  }
  function isQuarantined(origin) {
    const until = quarantined.get(origin);
    if (!until) return false;
    if (until <= now()) { quarantined.delete(origin); return false; }
    return true;
  }
  function quarantineOrigin(origin) {
    const u = String(origin || '').replace(/\/+$/, '');
    if (!u) return 0;
    const until = now() + quarantineMs;
    quarantined.set(u, until);
    return until;
  }
  function quarantineList() {
    const out = [];
    for (const [url, until] of [...quarantined]) {
      if (until <= now()) quarantined.delete(url);
      else out.push({ url, until });
    }
    return out;
  }
  function clearQuarantine(origin) {
    if (origin === true || origin === '*' || origin == null) { const n = quarantined.size; quarantined.clear(); return n; }
    const u = String(origin || '').replace(/\/+$/, '');
    return u && quarantined.delete(u) ? 1 : 0;
  }
  function activeOrigins() { return marketOrigins().filter(u => !isQuarantined(u)); }
  async function fetchAny(pathname, asText) {  /* 镜像回退：同路径换源（跳过隔离源 [N63]） */
    let lastErr = null;
    for (const base of activeOrigins()) {
      try {
        const r = await fetchFn(base + pathname, { headers: marketHeaders(), signal: AbortSignal.timeout(8000) });
        if (r.ok) return asText ? await r.text() : await r.json();
        lastErr = new Error('HTTP ' + r.status);
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('no market origin');
  }
  function mirrorOfUrl(u) {                    /* 绝对 dist URL → 镜像候选（同 pathname，跳过隔离源 [N63]） */
    const out = [u];
    try { const pu = new URL(u).pathname; for (const base of activeOrigins()) out.push(base + pu); } catch {}
    return out;
  }
  /* [UC-012] 仅当前活跃市场源 origin 精确相等才视为可信源（可携带 Bearer） */
  function isTrustedMarketOriginUrl(u) { return isOriginInList(u, activeOrigins()); }
  async function fetchBufAny(u) {
    for (const cand of mirrorOfUrl(String(u))) {
      if (!outboundOk(cand)) continue;   /* [R309] */
      const headers = isTrustedMarketOriginUrl(cand) ? marketHeaders() : {};   /* [UC-012] 跨源 dist 不带市场 token */
      try { const r = await fetchFn(cand, { headers, signal: AbortSignal.timeout(60000) });
        if (r.ok) { try { return await readBodyCappedBuffer(r, 2 * 1024 * 1024); } catch {} } } catch {}   /* [B05/SOL-038] 流式 2MB 前置上限超限即取消流 */
    }
    return null;
  }
  const marketCacheDir = () => path.join(getUserData(), 'market-cache');

  return { marketOrigins, activeOrigins, isQuarantined, quarantineOrigin, quarantineList, clearQuarantine, marketHeaders, isTrustedMarketOriginUrl, fetchAny, mirrorOfUrl, fetchBufAny, marketCacheDir };
}

module.exports = { createMarketClient, isTrustedMarketOriginUrl: isOriginInList };
