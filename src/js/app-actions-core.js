/* [N124] app-actions 按变化原因拆域：服务/终端/数据/工作区/方案/更新 动作处理器（按需依赖：launch/stop/startAll/stopAll/launchMenu/serviceMenu/switchView） */
import { api, toast, confirmDialog, promptDialog, contextMenu, esc } from './ui.js';
import { t } from './i18n.js';
import { state, reload, svcUrls } from './store.js';
import { openEditor } from './components/editor.js';
import { openTerminalEditor } from './views/terminals.js';
import { openAnalysis } from './components/logPanel.js';
import { showMigrateWizard } from './app-tools.js';

export function createCoreActions(ctx = {}) {
  const handlers = {};
  handlers['add-service'] = async () => { openEditor(null); return; };
  handlers['launch'] = async ({ id }) => { await ctx.launch(id); return; };
  handlers['launch-menu'] = async ({ btn, id }) => { ctx.launchMenu(id, btn); return; };
  handlers['stop'] = async ({ id }) => { await ctx.stop(id); return; };
  handlers['edit'] = async ({ id }) => { openEditor(state.services.find(s => s.id === id)); return; };
  handlers['open-dir'] = async ({ id }) => { api.openPath(state.services.find(s => s.id === id)?.path); return; };
  handlers['open-url'] = async ({ btn, id }) => {
 
        const s = state.services.find(x => x.id === id); if (!s) return;
        const urls = svcUrls(s); if (!urls.length) return;
        if (urls.length === 1) api.openUrl(urls[0]);
        else {
          const r = btn.getBoundingClientRect();
          contextMenu(r.left, r.bottom + 4, urls.map(u => ({ icon: '🌐', label: u, onClick: () => api.openUrl(u) })));
        }
        return; 
  };
  handlers['more'] = async ({ btn, id }) => { ctx.serviceMenu(id, btn); return; };
  handlers['start-all'] = async () => { await ctx.startAll(); return; };
  handlers['stop-all'] = async () => { await ctx.stopAll(); return; };
  handlers['goto-terminals'] = async () => { ctx.switchView('terminals'); return; };
  handlers['restore'] = async ({ id }) => {
 
        const r = await api.setArchived(id, false);
        if (r.ok) { await reload(); toast(t('toast.restored'), 'ok'); } else toast(r.error, 'err'); return; 
  };
  handlers['delete-forever'] = async ({ id }) => {
 
        const s = state.archived.find(x => x.id === id);
        if (await confirmDialog({ title: t('ar.confirmDelTitle'), message: t('ar.confirmDelMsg', { name: s?.name || '' }), danger: true, okText: t('ar.deleteForever'), cancelText: t('common.cancel') })) {
          await api.deleteService(id); await reload(); toast(t('toast.deleted'), 'ok');
        } return; 
  };
  handlers['clear-archive'] = async ({}) => {
 
        if (await confirmDialog({ title: t('ar.confirmClearTitle'), message: t('ar.confirmClearMsg', { n: state.archived.length }), danger: true, okText: t('ar.clear'), cancelText: t('common.cancel') })) {
          for (const s of state.archived) await api.deleteService(s.id);
          await reload(); toast(t('toast.deleted'), 'ok');
        } return; 
  };
  handlers['scan-terminals'] = async () => {
 
        const r = await api.scanTerminals(); await reload();
        if (r.added.length) toast(t('toast.scanFoundN', { n: r.added.length, list: r.added.map(x => x.name).join('、') }), 'ok', 4000);
        else toast(t('toast.scanNone'), 'info'); return; 
  };
  handlers['add-terminal'] = async () => { openTerminalEditor(null); return; };
  handlers['term-test'] = async ({ tid }) => {  const r = await api.testTerminal(tid); if (!r.ok) toast(r.error || 'Test failed', 'err'); return;  };
  handlers['term-edit'] = async ({ tid }) => { openTerminalEditor(state.terminals.find(x => x.id === tid)); return; };
  handlers['term-delete'] = async ({ tid }) => {
 
        const tm = state.terminals.find(x => x.id === tid);
        if (await confirmDialog({ title: t('tm.confirmDelTitle'), message: t('tm.confirmDelMsg', { name: tm?.name || '' }), danger: true, okText: t('common.delete'), cancelText: t('common.cancel') })) {
          await api.deleteTerminal(tid); await reload(); toast(t('toast.terminalDeleted'), 'ok');
        } return; 
  };
  handlers['export-data'] = async () => {
 
        const p = await api.exportData().then(r => (r && r.ok && r.path) || null);
        /* [P-10] 诚实提示：导出已脱敏（webhook/ntfy/各 token/历史/钉扎不随备份走），换机恢复后这些需重配 */
        if (p) toast(t('toast.exported', { p }) + ' · ' + t('st.exportMasked'), 'ok', 6500);
        return; 
  };
  handlers['import-data'] = async ({}) => {
        const prevLang = state.settings && state.settings.language;
        const r = await api.importData();
        if (r) {
          if (r.ok) {
            await reload();
            /* [N200 RA4] 导入改变了界面语言时整页重载以应用新 i18n 字典（运行态设置已在主进程同步重挂） */
            if (state.settings && state.settings.language !== prevLang && typeof globalThis.location !== 'undefined' && globalThis.location && typeof globalThis.location.reload === 'function') { globalThis.location.reload(); return; }
            toast(t('toast.imported', { a: r.added, u: r.updated, t: r.terminals }), 'ok', 4200);
          }
          else if (!r.canceled && r.error) toast(r.error, 'err');   /* [N210-A] 用户取消不弹错误 toast */
        } return;
  };
  handlers['open-userdata'] = async () => { api.openUserData(); return; };
  handlers['open-crashes'] = async () => { api.openCrashes(); return; };
  handlers['gh-check'] = async ({}) => {
 
        /* [更新通道] 免安装版检查（GitHub API + PAT） */
        const box = document.getElementById('ghUpdateBox');
        if (box) box.innerHTML = '…';
        const r = await api.ghCheckUpdate();
        const btn = document.querySelector('[data-action="gh-download"]');
        if (!r.ok) { if (box) box.innerHTML = '✗ ' + esc(r.error || ''); toast(r.error || '', 'err', 4200); return; }
        if (!btn) return;
        if (r.none || !r.newer) { if (box) box.innerHTML = esc(t('st.upLatest', { n: r.latest || r.current || '' })); btn.disabled = true; return; }
        if (box) box.innerHTML = esc(t('st.upNew', { v: r.latest, c: r.current })) + (r.notes ? '<div class="s-sub mono">' + esc(r.notes) + '</div>' : '');
        btn.disabled = false;
        return; 
  };
  handlers['gh-download'] = async () => {
 
        const r = await api.ghDownloadUpdate();
        if (r.ok) toast(t('st.upDone', { p: r.path }), 'ok', 10000); else toast(r.error || '', 'err', 5000);
        return; 
  };
  handlers['check-update'] = async () => {
        /* [RA3] 设置页「检查更新」统一走更新中心 hub（兼容便携 zip 与 NSIS），不再走 NSIS-only 旧 devOnly 通道 */
        if (typeof api.centerCheckUpdate === 'function') {
          try {
            const r = await api.centerCheckUpdate({ manual: true });
            if (!r || r.state === 'error' || r.ok === false) toast(t('st.upErr', { msg: (r && r.error) || '' }), 'err', 4800);
            else if (r.state === 'available' || r.state === 'ready') toast(t('uc.manualFound', { n: r.version || '' }), 'ok', 3800);
            else toast(t('st.upLatest', { n: r.currentVersion || '' }), 'ok', 2600);
          } catch (e) {
            toast(t('st.upErr', { msg: String((e && e.message) || e) }), 'err', 4800);
          }
          return;
        }
        const r = await api.checkUpdate();
        if (r.devOnly) toast(t('st.upDev'), 'info', 3600);
        else if (!r.ok) toast(t('st.upErr', { msg: r.error || '' }), 'err', 4200);
        else if (r.hasUpdate) toast(t('st.upFound', { n: r.version }), 'ok', 3600);
        else toast(t('st.upLatest', { n: r.current }), 'ok', 2600);
        return;
  };
  handlers['ws-save'] = async ({}) => {
 
        const name = await promptDialog({ title: t('ws.nameTitle'), message: t('ws.nameMsg'), placeholder: t('ws.namePh'), okText: t('common.save'), cancelText: t('common.cancel') });
        if (!name || !name.trim()) return;
        const r = await api.saveWorkspace({ name: name.trim(), query: state.query, tagFilter: state.tagFilter, statusFilter: state.statusFilter, layout: state.layout });
        if (r.ok) { state.wsSel = r.workspace.id; await reload(); toast(t('ws.saved'), 'ok'); }
        else toast(r.error, 'err');
        return; 
  };
  handlers['ws-newwindow'] = async () => { await api.newWindow(state.wsSel); return; };
  handlers['ws-delete'] = async ({ btn }) => {
 
        const w = state.workspaces.find(x => x.id === btn.dataset.ws);
        if (!w) return;
        if (await confirmDialog({ title: t('ws.confirmDelTitle'), message: t('ws.confirmDelMsg', { name: w.name }), danger: true, okText: t('common.delete'), cancelText: t('common.cancel') })) {
          await api.deleteWorkspace(w.id); await reload(); toast(t('ws.deleted'), 'ok', 1600);
        } return; 
  };
  handlers['profile-snapshot'] = async ({}) => {
 
        const ids = Object.keys(state.running);
        if (!ids.length) return toast(t('pr.errEmpty'), 'info');
        const name = await promptDialog({ title: t('pr.nameTitle'), message: t('pr.nameMsg'), placeholder: t('pr.namePh'), okText: t('common.save'), cancelText: t('common.cancel') });
        if (!name || !name.trim()) return;
        const r = await api.saveProfile({ name: name.trim(), serviceIds: ids });
        if (r.ok) { state.profileSel = r.profile.id; await reload(); toast(t('pr.created'), 'ok'); }
        else toast(r.error, 'err');
        return; 
  };
  handlers['profile-apply'] = async () => {
 
        const r = await api.applyProfile(state.profileSel, true);
        if (!r.ok) {
          const detail = Array.isArray(r.failed) && r.failed.length
            ? t('pr.applyPartial', { names: r.failed.map(f => `${f.name || f.id}${f.error ? ` (${f.error})` : ''}`).join('、') })
            : r.error;
          toast(detail, 'err', 6000);   /* [N208-B4] 部分失败展示失败服务与原因，不再假绿 */
        }
        else toast(t('pr.applied', { x: r.started.length, y: r.stopped.length }), 'ok', 3600);
        return; 
  };
  handlers['profile-delete'] = async ({}) => {
 
        const p = state.profiles.find(x => x.id === state.profileSel);
        if (!p) return;
        if (await confirmDialog({ title: t('pr.confirmDelTitle'), message: t('pr.confirmDelMsg', { name: p.name }), danger: true, okText: t('common.delete'), cancelText: t('common.cancel') })) {
          await api.deleteProfile(p.id); state.profileSel = ''; await reload(); toast(t('pr.deleted'), 'ok');
        } return; 
  };
  handlers['analysis'] = async ({ id }) => { openAnalysis(id); return; };
  handlers['mg-scan'] = async () => {
 await showMigrateWizard(); return;
      /* 统一安装流（权限同意）——新函数： */
  };
  return handlers;
}
