import { api, toast, confirmDialog, contextMenu, esc } from './ui.js';
import { t, initI18n } from './i18n.js';
import { state, setRender, refresh, reload, isRunning } from './store.js';
import { renderServicesTopbar, renderServicesContent } from './views/services.js';
import { renderArchive } from './views/archive.js';
import { renderTerminals } from './views/terminals.js';
import { renderSettings } from './views/settings.js';
import { hydrateSettingsPanels } from './views/settings-panels.js';
import { renderDepgraph } from './views/depgraph.js';
import { renderFed } from './views/fed.js';
import { renderDashboard } from './views/dashboard.js';
import { initEditor } from './components/editor.js';
import { initLogPanel, refreshLogTabs, openLogPanel, openAnalysis } from './components/logPanel.js';
import { initPalette } from './components/palette.js';
import { initUpdateCenter } from './components/updateCenter.js';   /* [N169] 左上 Update 中心 */
import { createModals } from './app-modals.js';
import { createActions } from './app-actions.js';
import { bindDomEvents } from './app-events.js';
import { subscribeEvents } from './app-subscriptions.js';
import { ensureA11yLabels } from './a11y.js';
import { topoOrderServiceIds, captureSettingsDraft, applySettingsDraft, isSecretLockedLaunchError } from './app-lib.js';
const VIEWS = [
  { id: 'services',  icon: '▦',   key: 'nav.services' },
  { id: 'dashboard', icon: '📈',  key: 'nav.dashboard' },
  { id: 'fed', icon: '🌐', key: 'nav.fed' },
  { id: 'depgraph',  icon: '🕸',  key: 'nav.depgraph' },
  { id: 'archive',   icon: '🗂️', key: 'nav.archive' },
  { id: 'terminals', icon: '⌨️',  key: 'nav.terminals' },
  { id: 'settings',  icon: '⚙️',  key: 'nav.settings' },
];
function renderNav() {
  const run = Object.keys(state.running).length;
  document.getElementById('nav').innerHTML = VIEWS.map(v => `
    <button class="nav-item ${state.view === v.id ? 'active' : ''}" data-view="${v.id}">
      <span class="ni">${v.icon}</span><span>${t(v.key)}</span>
      ${v.id === 'archive' && state.archived.length ? `<span class="nav-badge">${state.archived.length}</span>` : ''}
      ${v.id === 'services' && run ? `<span class="nav-badge run">${run}</span>` : ''}
    </button>`).join('');
}
function applyTheme() {
  const th = state.settings.theme || 'dark';
  document.documentElement.dataset.theme = th === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : th;
}
function applyDensity() { document.documentElement.dataset.density = state.settings.density || 'comfortable'; }
function switchView(v) { if (state.view !== v) { state.view = v; refresh(); } }
function buildTopbar() {
  const topbar = document.getElementById('topbar');
  topbar.dataset.view = state.view;
  if (state.view === 'services') return renderServicesTopbar(topbar, state);
  if (state.view === 'dashboard') topbar.innerHTML = `<h2 class="tb-title">${t('dash.title')}</h2><p class="tb-sub">${t('dash.sub')}</p>`;
  else if (state.view === 'fed') topbar.innerHTML = `<h2 class="tb-title">${t('fed.title')}</h2><p class="tb-sub">${t('fed.sub')}</p>`;
  else if (state.view === 'depgraph') topbar.innerHTML = `<h2 class="tb-title">${t('dg.title')}</h2><p class="tb-sub">${t('dg.sub')}</p>`;
  else if (state.view === 'archive') {
    topbar.innerHTML = `<h2 class="tb-title">${t('ar.title')} <span class="tb-count">${state.archived.length}</span></h2>
      <div class="spacer"></div>
      ${state.archived.length ? `<button class="btn danger-ghost" data-action="clear-archive">${t('ar.clear')}</button>` : ''}`;
  } else if (state.view === 'terminals') {
    topbar.innerHTML = `<h2 class="tb-title">${t('tm.title')}</h2><p class="tb-sub">${t('tm.sub')}</p>
      <div class="spacer"></div>
      <button class="btn ghost" data-action="scan-terminals">${t('tm.scan')}</button>
      <button class="btn primary" data-action="add-terminal">${t('tm.add')}</button>`;
  } else topbar.innerHTML = `<h2 class="tb-title">${t('nav.settings')}</h2>`;
}
function renderContent() {
  const content = document.getElementById('content');
  /* [v15.0.1] 单视图渲染异常兜底：不拖死全局导航 */
  try {
    if (state.view === 'settings') {
      const draft = captureSettingsDraft(content);
      renderSettings(content, state);
      applySettingsDraft(content, draft);
    } else ({ services: renderServicesContent, dashboard: renderDashboard, depgraph: renderDepgraph, fed: renderFed, archive: renderArchive, terminals: renderTerminals, settings: renderSettings })[state.view](content, state);
  } catch (err) {
    console.error('[LSM-UI] render failed:', state.view, err);
    content.innerHTML = `<div class="settings-page"><section class="settings-section"><h4>⚠️ ${esc(state.view)}</h4>
      <div class="settings-row"><div class="s-sub mono">${esc(String(err && err.message || err))}</div></div></section></div>`;
  }
}
function updateCounts() {
  const run = Object.keys(state.running).length, total = state.services.length;
  const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
  set('cAll', total); set('cRun', run); set('cStop', total - run);
  document.querySelectorAll('.chip[data-filter]').forEach(c => c.classList.toggle('active', c.dataset.filter === state.statusFilter));
  document.querySelectorAll('.seg-btn[data-layout]').forEach(b => b.classList.toggle('active', b.dataset.layout === state.layout));
  document.getElementById('sidebarStat').innerHTML = run
    ? `<span class="dot on"></span>${t('sidebar.runningN', { n: run })}`
    : (total ? t('sidebar.totalN', { n: total }) : t('sidebar.none'));
  renderNav();
}
function doRender() {
  const forceTopbar = arguments[0] === true;   /* [N208-B6A] 语言切换等场景强制重建顶栏；保留 doRender() 签名兼容现有源码契约测试 */
  const topbar = document.getElementById('topbar');
  if (forceTopbar || topbar.dataset.view !== state.view) buildTopbar();
  /* [N160 GUI E2E 抓真缺陷] 视图不变时不重建 topbar（保留搜索输入框焦点与 DOM），但必须同步随运行数变化的按钮 disabled 与计数，
     否则启动服务后 onStatus → doRender 只刷 content，顶部「全部停止/全部启动」按钮一直停留在进入视图时的 disabled 状态 */
  if (state.view === 'services') {
    const run = Object.keys(state.running || {}).length;
    const total = (state.services || []).length;
    const sb = topbar.querySelector('[data-action="stop-all"]');
    if (sb) sb.disabled = !run;
    const ab = topbar.querySelector('[data-action="start-all"]');
    if (ab) ab.disabled = !(total - run);
    const cr = topbar.querySelector('#cRun');
    if (cr) cr.textContent = String(run);
    const cs = topbar.querySelector('#cStop');
    if (cs) cs.textContent = String(total - run);
  }
  renderContent();
  if (state.view === 'settings') hydrateSettingsPanels({ refreshMirrorQBox: () => modals.refreshMirrorQBox() });
  ensureA11yLabels();

  updateCounts();
}
/* ---------- 运行控制 ---------- */
async function launch(id, mode, terminalId, withDeps) {
  /* [P-03] 防双跑守卫接线（原 main/preload/设置开关/文案俱全但零调用，开关形同虚设）：
     开启联邦守卫时启动前检查其他节点运行状态与租约，冲突则确认 */
  const svc0 = state.services.find(s => s.id === id);
  if (svc0) {
    try {
      const g = await api.fedGuardCheck(svc0.name);
      if (g && Array.isArray(g.conflicts) && g.conflicts.length) {
        const nodes = [...new Set(g.conflicts.map(c => c.node + (c.lease ? '（租约）' : '')))].join('、');
        const go = await confirmDialog({ title: t('fed.guardTitle'), message: t('fed.guardMsg', { name: svc0.name, nodes }),
          okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (!go) return;
      }
    } catch {}
  }
  const r = await api.launchService(id, mode, terminalId, withDeps);
  if (!r.ok) {
    if (isSecretLockedLaunchError(r)) {
      const go = await confirmDialog({
        title: t('va.title'), message: String(r.error || t('err.secretLocked', { name: '' })),
        okText: t('va.unlock'), cancelText: t('common.cancel'),
      });
      if (go) switchView('settings');
    } else toast(r.error, 'err');
  } else {
    openLogPanel(id); toast(t('toast.launchSent'), 'ok', 1400);
    if (Array.isArray(r.degradedDependencies) && r.degradedDependencies.length) toast(t('toast.depDegraded', { names: r.degradedDependencies.join('、') }), 'warn', 6000);   /* [N208-B4] 依赖健康超时降级提示 */
  }
}
async function stop(id) {
  const svc = state.services.find(s => s.id === id);
  const dependents = state.services.filter(s => (s.dependsOn || []).includes(id) && isRunning(s.id));
  if (dependents.length) {
    const go = await confirmDialog({
      title: t('svc.stopDepTitle'),
      message: t('svc.stopDepMsg', { name: svc?.name || '', n: dependents.length }) + dependents.map(s => s.name).join('、') + '。' + t('svc.stillStop') + t('svc.cascadeHint'),
      danger: true, okText: t('common.stop'), cancelText: t('common.cancel'),
    });
    if (!go) return;
  }
  const r = await api.stopService(id);
  if (!r.ok) toast(r.error, 'err');
}
async function startAll() {
  const targets = state.services.filter(s => !isRunning(s.id) && (s.commands || []).some(c => c.enabled !== false && c.cmd));
  if (!targets.length) return toast(t('toast.noStartable'), 'info');
  toast(t('toast.startingN', { n: targets.length }), 'ok');
  /* [N209-CR04] Tauri 桥把 serviceId 原样传 Rust service_launch（不识别 __all_services__ 哨兵），保留逐服务拓扑 + withDeps 路径 */
  const isTauriRt = (() => { try { return typeof window !== 'undefined' && !!(window.__TAURI__ || window.__TAURI_INTERNALS__); } catch { return false; } })();
  if (isTauriRt) {
    const byId = new Map(state.services.map(s => [s.id, s]));
    const failed = [];
    for (const id of topoOrderServiceIds(state.services, targets.map(s => s.id))) {
      const r = await Promise.resolve(api.launchService(id, undefined, undefined, true)).catch(e => ({ ok: false, error: String((e && e.message) || e) }));
      if (r && r.ok) {
        if (Array.isArray(r.degradedDependencies) && r.degradedDependencies.length) toast(t('toast.depDegraded', { names: r.degradedDependencies.map(String).join(', ') }), 'warn', 6000);
      } else failed.push(`${(byId.get(id) || {}).name || id}${r && r.error ? `: ${r.error}` : ''}`);
    }
    if (failed.length) toast(failed.join('; '), 'err', 6000);
    return;
  }
  /* [N209-A] 顶栏全部启动与托盘/快捷键统一走后端 __all_services__ 编排（拓扑 + 就绪/降级 + 失败汇总） */
  try {
    const r = await api.launchService('__all_services__', undefined, undefined, false);
    if (!r || typeof r !== 'object') { toast(t('toast.batchOpFailNoDetail'), 'err', 6000); return; }
    const failed = Array.isArray(r.failed) ? r.failed : [];
    const degraded = Array.isArray(r.degradedDependencies) ? r.degradedDependencies : [];
    if (failed.length) toast(failed.map(f => `${(f && (f.name || f.id)) || ''}${f && f.error ? `: ${f.error}` : ''}`).join('; '), 'err', 6000);
    else if (r.ok === false) toast(r.error ? t('toast.startFailMsg', { msg: String(r.error) }) : t('toast.batchOpFailNoDetail'), 'err', 6000);
    if (degraded.length) toast(t('toast.depDegraded', { names: degraded.map(String).join(', ') }), 'warn', 6000);
  } catch (e) { toast(e && e.message ? t('toast.startFailMsg', { msg: String(e.message) }) : t('toast.batchOpFailNoDetail'), 'err', 6000); }
}
async function stopAll() {
  if (!Object.keys(state.running).length) return;
  /* [N209-CR04] Tauri 运行时逐服务逆拓扑停止，不发后端专用哨兵 */
  const isTauriStopRt = (() => { try { return typeof window !== 'undefined' && !!(window.__TAURI__ || window.__TAURI_INTERNALS__); } catch { return false; } })();
  if (isTauriStopRt) {
    const ids = topoOrderServiceIds(state.services, Object.keys(state.running)).slice().reverse();
    for (const id of ids) await Promise.resolve(api.stopService(id)).catch(() => null);
    toast(t('toast.stoppedAll'), 'ok');
    return;
  }
  /* [N209-A] 顶栏全部停止与托盘/快捷键统一走后端 __all_services__ 逆拓扑停止编排 */
  try {
    const r = await api.stopService('__all_services__');
    if (r && r.ok !== false) toast(t('toast.stoppedAll'), 'ok');
    else toast(r && r.error ? t('toast.stopFailMsg', { msg: String(r.error) }) : t('toast.batchOpFailNoDetail'), 'err', 6000);
  } catch (e) { toast(e && e.message ? t('toast.stopFailMsg', { msg: String(e.message) }) : t('toast.batchOpFailNoDetail'), 'err', 6000); }
}
function launchMenu(id, anchor) {
  const svc = state.services.find(s => s.id === id);
  const r = anchor.getBoundingClientRect();
  const items = [];
  if (svc && (svc.dependsOn || []).length)
    items.push({ icon: '🧩', label: t('svc.launchWithDeps'), onClick: () => launch(id, undefined, undefined, true) });
  items.push({ icon: '🖥️', label: t('svc.launchEmbedded'), onClick: () => launch(id, 'embedded') });
  if (state.terminals.length) {
    items.push({ header: t('svc.launchExternal') });
    for (const tm of state.terminals) items.push({ icon: '⌨️', label: tm.name, onClick: () => launch(id, 'external', tm.id) });
  } else items.push({ header: t('svc.launchNoTerm') });
  contextMenu(r.left, r.bottom + 4, items);
}
function serviceMenu(id, anchor) {
  const svc = state.services.find(s => s.id === id);
  if (!svc) return;
  const r = anchor.getBoundingClientRect();
  const items = [];
  if (svc.type === 'docker') {
    items.push({ header: 'Docker Compose' });
    items.push({ icon: '🐳', label: t('dk.up'), onClick: () => api.dockerAction(id, 'up') });
    items.push({ icon: '🐳', label: t('dk.down'), onClick: () => api.dockerAction(id, 'down') });
    items.push({ icon: '🐳', label: t('dk.restart'), onClick: () => api.dockerAction(id, 'restart') });
    items.push({ icon: '📄', label: t('dk.logs'), onClick: () => { api.dockerAction(id, 'logs'); openLogPanel(id); } });
    items.push('-');
  }
  items.push({ icon: '🕘', label: t('hi.title'), onClick: () => modals.showHistory(id) });
  items.push({ icon: '🧠', label: t('an.title'), onClick: () => openAnalysis(id) });
  if (isRunning(id)) {
    const dependents = state.services.filter(s => (s.dependsOn || []).includes(svc.id) && isRunning(s.id));
    if (dependents.length)
      items.push({ icon: '⛔', label: t('svc.cascadeStop'), onClick: async () => {
        const rr = await api.stopCascade(id);
        toast(t('toast.stoppedN', { n: rr.stopped.length + 1 }), 'ok');
      } });
  }
  items.push(
    { icon: svc.pinned ? '📌' : '📍', label: svc.pinned ? t('menu.unpin') : t('menu.pin'),
      onClick: async () => { await api.saveService({ ...svc, pinned: !svc.pinned }); await reload(); } },
    { icon: '🗂️', label: t('menu.archive'), onClick: async () => {
      const rr = await api.setArchived(id, true);
      if (!rr.ok) toast(rr.error, 'err'); else { await reload(); toast(t('toast.archived'), 'ok'); } } },
    '-',
    { icon: '🗑', label: t('menu.delete'), danger: true, onClick: async () => {
      if (await confirmDialog({ title: t('svc.confirmDelTitle'), message: t('svc.confirmDelMsg', { name: svc.name }), danger: true, okText: t('common.delete'), cancelText: t('common.cancel') })) {
        const rr = await api.deleteService(id);
        if (rr.ok) { await reload(); toast(t('toast.deleted'), 'ok'); } else toast(t('toast.delFail'), 'err');
      } } },
  );
  contextMenu(r.left, r.bottom + 4, items);
}

const modals = createModals({ renderContent, applyTheme, applyDensity });
const actions = createActions({ launch, stop, startAll, stopAll, launchMenu, serviceMenu, switchView, doRender, renderContent, modals });
bindDomEvents({ doRender, renderContent, applyTheme, applyDensity, switchView, launch, handleAction: actions.handleAction });

async function init() {
  const i18 = await api.getI18n();
  initI18n(i18.dict, i18.lang);
  document.title = t('app.title');
  initLogPanel();
  initEditor();
  initPalette();
  initUpdateCenter({ tr: t });   /* [N169/RA3] 独立订阅 update:status hub 快照并随 i18n 语言渲染 */
  setRender(doRender);
  subscribeEvents({ doRender, renderContent, applyTheme });
  await reload();
  state.fedPeers = ((await api.fedPeers().catch(() => null)) || {}).items || [];
  applyTheme();
  applyDensity();
  const wsParam = new URLSearchParams(location.search).get('ws');
  if (wsParam) {
    state.wsSel = wsParam;
    const w = state.workspaces.find(x => x.id === wsParam);
    if (w) {
      state.query = w.query || ''; state.tagFilter = w.tagFilter || '';
      state.statusFilter = w.statusFilter || 'all'; state.layout = w.layout || state.layout;
      document.title = `${t('app.title')} · ${w.name}`;
    }
  }
  const ph = Number(state.settings.logPanelHeight);
  if (ph >= 140) document.getElementById('logpanel').style.height = ph + 'px';
  refreshLogTabs();
  if (!state.terminals.length) {
    const r = await api.scanTerminals();
    if (r && r.added && r.added.length) {
      await reload(); refreshLogTabs();
      toast(t('toast.scanFoundN', { n: r.added.length, list: r.added.map(x => x.name).join('、') }), 'ok', 4500);
    }
  }
  if (!state.settings.wizardDone && !state.services.length) modals.runWizard();
}
init();

/* [E-06] 渲染预算校准钩子（同源测试专用，非 IPC 面） */
window.__lsmRender = () => renderContent();
/* E2E 注入（e2e:seed）绕过了 UI 的保存路径，补一个与正常添加服务等价的刷新入口 */
window.__lsmReload = () => reload();
