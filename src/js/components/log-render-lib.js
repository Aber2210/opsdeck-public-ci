/** [N66] 日志渲染/过滤/worker offload 逻辑（自 logPanel.js 外移，行为等价）：
 *  依赖（stripAnsi/escapeRe/fmtTime/ansiToHtml/esc/t 与共享 filter/foldOpen/panes/focusPane）经工厂注入。 */
import { createFilterPredicate } from '../log-filter-lib.js';

/** [B07/SOL-132] 单飞合并调度器：在途期间多次触发只记脏与最新参数，当前轮结束后用最新参数补跑一次（trailing）。 */
export function createTrailingRunner(fn) {
  let running = false, dirty = false, lastArgs = null, activeTask = null;
  function run(...args) {
    if (running) { dirty = true; lastArgs = args; return activeTask; }
    running = true;
    dirty = false;
    lastArgs = args;
    activeTask = (async () => {
      try {
        do {
          const cur = lastArgs;
          dirty = false;
          await fn(...cur);
        } while (dirty);
      } finally { running = false; }
    })();
    return activeTask;
  }
  run.isRunning = () => running;
  return run;
}

/** [B07/SOL-132] 纯函数：计算虚拟滚动挂载窗口（视口 ±bufferPx） */
export const PAGE_H_CACHE_MAX = 1200;   /* [N206/S5] 实测页高缓存上限：过滤/切页生成新 key 前缀，无上限 Map 会随时间累积泄漏 */
export function setPageHeightCached(cache, key, height, maxEntries = PAGE_H_CACHE_MAX) {
  if (!cache || typeof cache.set !== 'function' || typeof cache.delete !== 'function') return;
  if (cache.has(key)) cache.delete(key);
  cache.set(key, height);
  const limit = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : PAGE_H_CACHE_MAX;
  while (cache.size > limit) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

export function computeVirtualWindow(pages, st, vh, hOf, bufferPx = 400) {
  let top = 0;
  const mount = [];
  for (let p = 0; p < pages; p++) {
    const h = hOf(p);
    if (top + h > st - bufferPx && top < st + vh + bufferPx) mount.push({ p, top, h });
    top += h;
  }
  return { mount, total: top };
}
export function createLogRenderLib({ stripAnsi, escapeRe, fmtTime, ansiToHtml, esc, t, filter, foldOpen, panes, getFocusPane }) {
  let ansiW = null, ansiTried = false, pageSeq = 0, filterSeq = 0;
  const pagePending = new Map();
  const filterPending = new Map();
  const logLowCache = new WeakMap();
  function getAnsiWorker() {
    if (ansiTried) return ansiW;
    ansiTried = true;
    try {
      ansiW = new Worker(new URL('js/workers/ansi-worker.js', location.href), { type: 'module' });   /* [Q-07] module worker：与主线程共用 ansi-lib 单源 */
      ansiW.onmessage = e => {
        const m = e.data || {};
        if (m.id < 0) { const fp = filterPending.get(m.id); if (fp) { filterPending.delete(m.id); clearTimeout(fp.to); fp.resolve(m.idxs || []); } return; }
        const p = pagePending.get(m.id);
        if (p) { pagePending.delete(m.id); clearTimeout(p.to); p.resolve(m.htmls || []); }
      };
    } catch { ansiW = null; }
    return ansiW;
  }
  function filterIdxsOffload(all, paneIdx = getFocusPane()) {   /* [v13.1/B07] 过滤下放：大集在 worker 匹配（携带 regex/replay 保持同语义） */
    const w = getAnsiWorker();
    if (!w || all.length < 400) return null;
    return new Promise(resolve => {
      const id = -(++filterSeq);
      const to = setTimeout(() => { filterPending.delete(id); resolve(null); }, 3000);
      filterPending.set(id, { resolve, to });
      const rp = (panes[paneIdx] || {}).replay;
      w.postMessage({ id, cmd: 'filter', entries: all.map(en => ({ ts: en.ts, stream: en.stream, text: en.text })),
        f: { q: filter.q, regex: !!filter.regex, stream: filter.stream, from: filter.from, to: filter.to, replay: rp || null } });
    });
  }
  function warmupWorker() { getAnsiWorker(); }   /* [B07] 切换服务 tab 时预热 worker 通道 */
  function logLow(en) {
    let v = logLowCache.get(en);
    if (v === undefined) { v = stripAnsi(en.text).toLowerCase(); logLowCache.set(en, v); }
    return v;
  }
  let predKey = '', predFn = null;
  function filterEntry(en, i = getFocusPane()) {   /* [B07/SOL-103] 委托共享过滤谓词（与 worker 完全一致） */
    const rp = (panes[i] || {}).replay;
    const key = JSON.stringify([i, filter.q || '', !!filter.regex, filter.from == null ? null : filter.from, filter.to == null ? null : filter.to, filter.stream || 'all', rp == null ? null : rp]);
    if (key !== predKey || !predFn) {
      predKey = key;
      predFn = createFilterPredicate(filter, { replay: rp, strippedOf: x => stripAnsi(x.text), lowOf: logLow });
    }
    return predFn(en);
  }
  function hlRegex() {
    if (!filter.q) return null;
    try { return new RegExp(filter.regex ? filter.q : escapeRe(filter.q), 'gi'); } catch { return null; }
  }
  function lineHtml(en, hlArg) {
    const cls = en.stream === 'stderr' ? 'err' : (en.stream === 'system' ? 'sys' : '');
    const hl = hlArg !== undefined ? hlArg : hlRegex();
    return `<div class="log-line ${cls}"><span class="log-ts">${fmtTime(en.ts)}</span><pre class="log-text">${ansiToHtml(en.text, { highlight: hl })}</pre></div>`;
  }
  function buildItems(entries, noFilter) {
    const items = [];
    let run = [];
    const flush = () => {
      if (!run.length) return;
      if (noFilter && run.length >= 4 && run[0].stream === 'stderr' && !foldOpen.get(run[0])) {
        items.push({ fold: run });
        run = [];
        return;
      }
      for (const en of run) items.push({ e: en });
      run = [];
    };
    for (const en of entries) {
      if (noFilter && en.stream === 'stderr') run.push(en);
      else { flush(); items.push({ e: en }); }
    }
    flush();
    return items;
  }
  function itemHtml(it, hlArg) {
    if (it.fold) return `<div class="fold-head" data-fold="${it.fold[0].ts}">⚠ ${esc(t('log.foldedN', { n: it.fold.length }))}</div>`;
    return lineHtml(it.e, hlArg);
  }
  function pageHtmls(items) {
    const sharedHl = hlRegex();   /* [B07/SOL-119] 每批只编译一次高亮正则 */
    const fallback = () => items.map(it => itemHtml(it, sharedHl));
    const w = getAnsiWorker();
    const lines = items.map(it => it.fold ? null : { text: it.e.text, stream: it.e.stream, q: filter.q || '', regex: !!filter.regex });
    if (w && items.length >= 40) {
      return new Promise(resolve => {
        const id = ++pageSeq;
        const to = setTimeout(() => { pagePending.delete(id); resolve(fallback()); }, 5000);
        pagePending.set(id, { resolve, to });
        w.postMessage({ id, lines });
      });
    }
    return Promise.resolve(fallback());
  }
  /* 虚拟滚动：按 VPAGE 分子页；仅挂载视口 ±400px 的子页；页高缓存（实测后回填，估算误差仅首次轻微跳动） */
  function pageKeyOf(i, tab, slice) {
    const a = slice[0];
    const anchor = a ? (a.e ? a.e.ts : (a.fold ? a.fold[0].ts : 0)) : 0;
    return `${i}|${tab}|${anchor}|`;
  }
  function noFilterNow(i) { return !filter.q && filter.stream === 'all' && filter.from == null && filter.to == null && !panes[i].replay; }
  return { filterIdxsOffload, warmupWorker, pageHtmls, logLow, filterEntry, hlRegex, lineHtml, buildItems, itemHtml, pageKeyOf, noFilterNow };
}
