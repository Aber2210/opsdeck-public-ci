import { api, toast, esc } from './ui.js';
import { t } from './i18n.js';
import { state } from './store.js';
import { refreshLogTabs, appendLogEntry, appendLogEntries, appendPtyData, invalidateLocalLogs } from './components/logPanel.js';
import { setFedResults } from './views/fed.js';
import { runInfoHtml } from './views/services.js';

/* [N124] app-events 按变化原因拆出：主进程 IPC 事件订阅 → 状态同步/局部刷新 */

/* [UC-073] 健康 Map 浅比较：内容未变不重复整页渲染（healthState 值为字符串/原始类型） */
export function healthMapEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return a === b;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  return true;
}

export function subscribeEvents(ctx) {
  api.onStatus(info => {
    state.running = info || {};
    for (const id of Object.keys(state.metrics)) if (!state.running[id]) delete state.metrics[id];
    for (const id of Object.keys(state.health)) if (!state.running[id]) delete state.health[id];
    refreshLogTabs();
    ctx.doRender();
  });
  api.onLogBatch?.(({ serviceId, entries }) => appendLogEntries(serviceId, entries || []));
  api.onLog?.(({ serviceId, entry }) => appendLogEntry(serviceId, entry));   /* Tauri/兼容回退 */
  api.onUrl(({ serviceId, urls }) => { state.urls[serviceId] = urls || []; ctx.doRender(); });
  let healthRenderTimer = null;
  api.onHealth(h => {
    const next = h || {};
    const prev = state.health || {};
    state.health = next;
    /* [UC-073] 浅比较去重 + 50ms 合并节流：窗口内多次推送合并为一次延迟 render 并渲染最新 state.health */
    if (!healthMapEqual(prev, next) && ['services', 'depgraph'].includes(state.view) && healthRenderTimer === null) {
      healthRenderTimer = setTimeout(() => {
        healthRenderTimer = null;
        if (['services', 'depgraph'].includes(state.view)) ctx.renderContent();
      }, 50);
    }
  });
  api.onMetrics(info => {
    state.metrics = info || {};
    if (state.view !== 'services') return;
    /* [D-01] 增量 patch：只更新各卡片 .run-info 文本（原每 5s 全量重建 DOM——丢焦点/丢选择/万级服务卡顿） */
    const cards = document.querySelectorAll('#content .card[data-id]');
    if (!cards.length) { ctx.renderContent(); return; }
    const byId = new Map((state.services || []).map(s => [s.id, s]));   /* 原卡片循环内 find → O(N²) */
    const showM = (state.settings.card || {}).showMetrics !== false;
    let mismatch = false;
    for (const card of cards) {
      const s = byId.get(card.dataset.id);
      const el = card.querySelector('.run-info');
      if (!s || !el) { mismatch = true; break; }
      const html = showM ? esc(runInfoHtml(s, state.running[s.id])) : '';
      if (el.innerHTML !== html) el.innerHTML = html;
    }
    if (mismatch) ctx.renderContent();   /* 卡片集与状态不一致（增删/过滤刚变）→ 兜底全量 */
  });
  api.onPtyData(({ serviceId, data }) => appendPtyData(serviceId, data));
  api.onFtsStatus?.(d => { state.ftsReady = !!(d && d.ready); });
  api.onFedPeers?.(list => { state.fedPeers = list || []; if (state.view === 'fed') ctx.renderContent(); });
  api.onFedResult?.(rs => { setFedResults(rs); if (state.view === 'fed') ctx.renderContent(); });
  api.onLogsInvalidated?.(({ serviceId }) => invalidateLocalLogs(serviceId));
  api.onAgentProposals?.(list => { state.agentProposals = list || []; if (state.view === 'settings') ctx.renderContent(); });
  api.onSyncQueue?.(q => { state.syncQueue = q || []; if (state.view === 'settings' && typeof ctx.renderContent === 'function') ctx.renderContent(); });
  Promise.resolve(api.syncQueueStatus?.()).then(r => { const q = (r && Array.isArray(r.items)) ? r.items : null; if (q) { state.syncQueue = q; if (state.view === 'settings' && typeof ctx.renderContent === 'function') ctx.renderContent(); } }).catch(() => {});   /* [N203] 启动主动拉取 DB 已有同步队列 */
  api.onCredEvents?.(list => { state.credEvents = Array.isArray(list) ? list : []; if (state.view === 'settings' && typeof ctx.renderContent === 'function') ctx.renderContent(); });   /* [N203 R301] 消费凭据事件流推送 */
  api.onUpdate(d => {
    if (d.event === 'downloaded') toast(t('st.upDownloaded', { p: d.path || d.name || '' }), 'ok', 10000);
    if (d.event === 'error') toast(t('st.upErr', { msg: d.message }), 'err', 4200);
    if (d && d.event === 'last-update-result' && d.result && typeof d.result === 'object') {   /* [N208-B3] 便携外部 helper 上次更新结果只提示一次（主进程消费后删除文件） */
      const r = d.result;
      if (r.ok) toast(t('uc.lastUpdateOk', { version: r.version || '' }), 'ok', 6000);
      else toast(t('uc.lastUpdateFailed', { error: String(r.error || r.relaunchError || r.stage || '') }), 'err', 8000);
    }
  });
  matchMedia('(prefers-color-scheme: light)').addEventListener('change',
    () => { if ((state.settings.theme || 'dark') === 'system') ctx.applyTheme(); });
}
