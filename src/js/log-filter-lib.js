/** [B07/SOL-103] 日志过滤共享纯函数：主线程 log-render-lib 与 ansi-worker 单源同序匹配。
 *  无 DOM/Worker 依赖；正则过滤固定 'i'（不带 g，避免 lastIndex 隔行漏配），非法正则安全降级为字面包含。 */
import { stripAnsi as defaultStripAnsi } from './ansi-lib.js';

const strippedCache = new WeakMap();
const lowCache = new WeakMap();

function rawOf(en) { return en && en.text != null ? String(en.text) : ''; }

export function entryStripped(en) {
  if (!en || typeof en !== 'object') return defaultStripAnsi(rawOf(en));
  let s = strippedCache.get(en);
  if (s === undefined) { s = defaultStripAnsi(rawOf(en)); strippedCache.set(en, s); }
  return s;
}
export function entryLow(en) {
  if (!en || typeof en !== 'object') return defaultStripAnsi(rawOf(en)).toLowerCase();
  let s = lowCache.get(en);
  if (s === undefined) { s = entryStripped(en).toLowerCase(); lowCache.set(en, s); }
  return s;
}

/** 编译过滤文本匹配器：(stripped, low) -> boolean；调用方应按批缓存复用避免逐行编译 */
export function compileFilterMatcher(q, regexMode) {
  const query = String(q || '');
  if (!query) return () => true;
  if (regexMode) {
    try {
      const re = new RegExp(query, 'i');   /* 不带 g：RegExp.prototype.test 不推进 lastIndex */
      return stripped => re.test(stripped);
    } catch { /* 非法正则降级为字面匹配 */ }
  }
  const needle = query.toLowerCase();
  return (_stripped, low) => low.includes(needle);
}

/** 构造单条过滤谓词：from → to → replay → stream → q 顺序在主线程与 worker 完全一致 */
export function createFilterPredicate(f = {}, opts = {}) {
  const src = f || {};
  const matcher = compileFilterMatcher(src.q || '', !!src.regex);
  const hasQ = !!src.q;
  const stream = src.stream || 'all';
  const from = src.from != null ? src.from : null;
  const to = src.to != null ? src.to : null;
  const replay = (opts.replay !== undefined && opts.replay !== null) ? opts.replay
    : (src.replay !== undefined && src.replay !== null ? src.replay : null);
  const strippedOf = opts.strippedOf || entryStripped;
  const lowOf = opts.lowOf || entryLow;
  return en => {
    if (!en) return false;
    if (from != null && en.ts < from) return false;
    if (to != null && en.ts > to) return false;
    if (replay != null && en.ts > replay) return false;
    if (stream !== 'all' && en.stream !== stream) return false;
    if (hasQ) return matcher(strippedOf(en), lowOf(en));
    return true;
  };
}

export function entryMatchesFilter(en, f = {}, opts = {}) {
  return createFilterPredicate(f, opts)(en);
}

export function filterIndices(entries, f = {}, opts = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const pred = createFilterPredicate(f, opts);
  const idxs = [];
  for (let i = 0; i < list.length; i++) if (pred(list[i])) idxs.push(i);
  return idxs;
}
