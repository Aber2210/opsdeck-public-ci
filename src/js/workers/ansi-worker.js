/** [v8→v15.0.1] ANSI→HTML 解析与过滤 worker：[Q-07] 渲染单源 src/js/ansi-lib.js；
 *  [B07/SOL-103] 过滤单源 src/js/log-filter-lib.js（与主线程同序同语义）；[B07/SOL-119] 单批高亮正则缓存一次编译。 */
import { ansiToHtml as toHtml } from '../ansi-lib.js';
import { filterIndices } from '../log-filter-lib.js';

function escapeReLocal(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

onmessage = e => {
  const m = e.data || {};
  if (m.cmd === 'filter') {
    const idxs = filterIndices(m.entries || [], m.f || {});
    postMessage({ id: m.id, idxs });
    return;
  }
  const hlCache = new Map();
  const getHl = (q, regexMode) => {
    const key = (regexMode ? '1:' : '0:') + String(q || '');
    if (hlCache.has(key)) return hlCache.get(key);
    let hl = null;
    if (q) { try { hl = new RegExp(regexMode ? String(q) : escapeReLocal(String(q)), 'gi'); } catch { hl = null; } }
    hlCache.set(key, hl);
    return hl;
  };
  const htmls = (m.lines || []).map(l => {
    if (!l) return '';
    const hl = getHl(l.q, l.regex);
    if (hl) hl.lastIndex = 0;
    return toHtml(l.text, { highlight: hl });
  });
  postMessage({ id: m.id, htmls });
};
