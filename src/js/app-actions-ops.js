/* [N124] app-actions 按变化原因拆域：告警/审计/代理提案/联邦/配置服务审批/市场与镜像 动作处理器（按需依赖：renderContent/modals） */
import { api, toast, confirmDialog, promptDialog } from './ui.js';
import { t } from './i18n.js';
import { state, reload } from './store.js';
import { showMarketList, exportAlertsCsv, exportAlertsPng } from './app-tools.js';
import { refreshSloDom } from './components/sloPanel.js';

export function createOpsActions(ctx = {}) {
  const handlers = {};
  /* [B08/SOL-059] 写操作统一检查 IPC ok===false：失败提示错误，绝不弹假成功 toast 或执行成功后的刷新 */
  const runChecked = async fn => {
    let r = null;
    try { r = await fn(); } catch (e) { toast(String((e && e.message) || e), 'err', 2600); return null; }
    if (r && r.ok === false) { toast(r.error || 'error', 'err', 2600); return null; }
    return r || { ok: true };
  };
  handlers['alert-add'] = async () => { ctx.modals.alertEditor(null); return; };
  handlers['alert-edit'] = async ({ btn }) => { ctx.modals.alertEditor(state.settings.alerts?.find(a => a.id === btn.dataset.alert)); return; };
  handlers['alert-del'] = async ({ btn }) => {
    const target = (state.settings.alerts || []).find(a => a.id === btn.dataset.alert);
    const ok = await confirmDialog({
      title: t('al.delConfirmTitle'), message: t('al.delConfirmMsg', { name: (target && target.name) || btn.dataset.alert || '' }),
      okText: t('common.delete'), cancelText: t('common.cancel'), danger: true,
    });
    if (!ok) return;
    const alerts = (state.settings.alerts || []).filter(a => a.id !== btn.dataset.alert);
    const r = await api.saveSettings({ alerts });
    if (r.ok) { state.settings = r.settings; ctx.renderContent(); toast(t('toast.settingsSaved'), 'ok', 1200); }
  };
  handlers['alert-mute'] = async ({ btn }) => {  await api.alertsMute(btn.dataset.alert, 3600000); toast(t('al.muted'), 'ok', 1600); return;  };
  handlers['alert-unmute'] = async ({ btn }) => {  await api.alertsMute(btn.dataset.alert, 0); toast(t('al.unmuted'), 'ok', 1600); return;  };
  handlers['alerts-global-mute'] = async () => {  await api.alertsMute('*', 3600000); toast(t('al.globalMuted'), 'ok', 2000); return;  };
  handlers['alerts-global-unmute'] = async () => {  await api.alertsMute('*', 0); toast(t('al.unmuted'), 'ok', 1600); return;  };
  handlers['alerts-history-clear'] = async () => {  await api.alertsHistoryClear(); ctx.renderContent(); toast(t('al.histCleared'), 'ok', 1600); return;  };
  handlers['audit-clear'] = async () => {
    const ok = await confirmDialog({ title: t('au.clearConfirmTitle'), message: t('au.clearConfirmMsg'), okText: t('common.clear'), cancelText: t('common.cancel'), danger: true });
    if (!ok) return;
    await api.auditClear(); ctx.renderContent(); toast(t('al.histCleared'), 'ok', 1600);
  };
  handlers['agent-approve'] = async ({ btn }) => {
 
        const p = (state.agentProposals || []).find(x => x.id === btn.dataset.agent);
        if (p && p.dryDesc) {
          const go = await confirmDialog({ title: t('ag.confirmTitle'), message: `${p.dryDesc}\n\n${t('ag.confirmSub')}`, okText: t('common.confirm'), cancelText: t('common.cancel') });
          if (!go) return;
        }
        const r = await api.agentDecide({ id: btn.dataset.agent, approve: true });
        r.ok ? toast(t('ag.executed', { r: r.result || '' }), 'ok', 2600) : toast(r.error, 'err');
        return; 
  };
  handlers['agent-reject'] = async ({ btn }) => { const r = await runChecked(() => api.agentDecide({ id: btn.dataset.agent, approve: false })); if (r) toast(t('ag.rejected'), 'ok', 1400); return; };
  handlers['agent-rollback'] = async ({ btn }) => {  const r = await api.agentRollback({ id: btn.dataset.agent }); r.ok ? toast(t('ag.rollbackOk'), 'ok', 2400) : toast(r.error, 'err'); return;  };
  handlers['agent-restore'] = async ({ btn }) => {  const r = await api.agentRestoreLogs(btn.dataset.svc); r.ok ? toast(t('ag.restored'), 'ok', 2400) : toast(r.error, 'err', 2600); return;  };
  handlers['slo-refresh'] = async () => { await refreshSloDom(); return; };
  handlers['fed-profile-snapshot'] = async () => {
        const r = await api.fedProfileSnapshot();
        if (r.ok) { await reload(); toast(t('fed.profSnapOk', { n: r.profile.placement.length }), 'ok', 2400); }
        else toast(r.error, 'info', 2400);
        return; 
  };
  handlers['fed-profile-apply'] = async ({ btn }) => {
 
        const r = await api.fedApplyProfile({ id: btn.dataset.profile, op: btn.dataset.op || 'start' });
        if (!r.ok) return toast(r.error, 'err');
        const okN = (r.results || []).filter(x => x.ok).length;
        const bad = (r.results || []).filter(x => !x.ok);
        toast(t('fed.applyOk', { ok: okN, bad: bad.length }), bad.length ? 'info' : 'ok', 3200);
        if (bad.length) toast(bad.map(x => `${x.node}:${x.error || '?'}`).join('；').slice(0, 200), 'err', 5200);
        return; 
  };
  handlers['fed-profile-del'] = async ({ btn }) => { const r = await runChecked(() => api.fedDeleteProfile(btn.dataset.profile)); if (!r) return; await reload(); toast(t('toast.deleted'), 'ok', 1400); return; };
  handlers['cfgsvc-propose'] = async ({}) => {
 
        const tags = String(document.getElementById('propTags')?.value || '')   /* [v15] 逗号分隔，≤5 */
          .split(',').map(s => s.trim()).filter(Boolean).slice(0, 5);
        const r = await api.cfgsvcPropose({ tags });
        r.ok ? toast(t('cfgsv.proposed', { id: r.id }), 'ok', 3000) : toast(r.error, 'err', 4200);
        return; 
  };
  handlers['cfgsvc-detail'] = async ({ btn }) => { await ctx.modals.showProposalDetail(btn.dataset.prop); return; };
  handlers['cfgsvc-batch-approve'] = async ({}) => {
                        /* [v13.1][N101] 批量审批两段确认：确认框 + 逐条 POST */
        const ids = [...document.querySelectorAll('[data-action="cfgsvc-approve"][data-prop]')].map(b2 => b2.dataset.prop);
        if (!ids.length) { toast(t('al.none'), 'info'); return; }
        const go = await confirmDialog({ title: t('cfgsv.batch'), message: t('cfgsv.batchConfirm', { n: ids.length }), okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (!go) return;
        let okN = 0, badN = 0;
        for (const pid of ids) {
          const r = await api.cfgsvcDecide({ id: pid, approve: true });
          if (r && r.ok) okN++; else badN++;
        }
        ctx.renderContent();
        toast(badN ? t('cfgsv.batchPartial', { ok: okN, bad: badN }) : t('cfgsv.batchOk', { n: okN }), badN ? 'err' : 'ok', 2600);
        return; 
  };
  handlers['cfg-tag'] = async ({ btn }) => {  state.cfgTag = btn.dataset.tag || null; ctx.renderContent(); return;  };
  handlers['owners-save'] = async () => {
                                 /* [v14.2][R307] owners 管理 */
        const r = await api.marketOwnersSave({ namespace: String(document.getElementById('ownNs')?.value || ''),
          add: document.getElementById('ownAdd')?.value ? [document.getElementById('ownAdd').value] : [],
          remove: document.getElementById('ownDel')?.value ? [document.getElementById('ownDel').value] : [],
          quota: document.getElementById('ownQp')?.value ? { plugins: +document.getElementById('ownQp').value, mb: +document.getElementById('ownQm').value } : null });
        r.ok ? toast(t('mk.saved'), 'ok', 2000) : toast(r.error, 'err', 3600);
        return; 
  };
  const handleCfgSvcDecide = async ({ btn }, approve) => {   /* [B08/SOL-108] 合并逐字节重复的 approve/reject 函数体 */
    if (approve && !(await confirmDialog({ title: t('cfgsv.approve'), message: t('cfgsv.approveMsg'), okText: t('common.confirm'), cancelText: t('common.cancel') }))) return;
    const r = await api.cfgsvcDecide({ id: btn.dataset.prop, approve });
    r.ok ? toast(t('toast.settingsSaved'), 'ok', 1600) : toast(r.error, 'err');
    ctx.renderContent();
  };
  handlers['cfgsvc-approve'] = async ({ btn }) => { await handleCfgSvcDecide({ btn }, true); return; };
  handlers['cfgsvc-reject'] = async ({ btn }) => { await handleCfgSvcDecide({ btn }, false); return; };
  handlers['market-verify'] = async () => {
 
        const r = await api.marketVerifyChain();
        if (!r.ok) return toast(r.error, 'err');
        toast(r.valid ? t('mk.chainOk', { n: r.length }) : t('mk.badChain'), r.valid ? 'ok' : 'err', 3000);
        return; 
  };
  handlers['cfgsvc-test'] = async () => {
  const r = await api.cfgsvcTest(); if (r.ok) state.cfgRole = r.role || '';
        r.ok ? toast(t('cfgsv.ok', { u: r.user, ro: r.role }), 'ok', 2600) : toast(r.error, 'err', 3600); return; 
  };
  handlers['cfgsvc-preview'] = async () => { await ctx.modals.showConfigPreview('svc'); return; };
  handlers['cfgsvc-push'] = async () => {
    const r = await api.cfgsvcPush();
    if (r && r.ok) {
      if (r.pending) toast(t('cfgsv.proposed', { id: r.proposalId != null ? r.proposalId : '-' }), 'ok');
      else toast(t('cf.pushed'), 'ok');
    } else toast((r && r.error) || 'error', 'err', 4200);
    return;
  };
  handlers['fed-refresh'] = async () => {
 
        const r = await api.fedRefresh();
        const okN = (r.results || []).filter(x => x.ok).length;
        const bad = (r.results || []).length - okN;
        toast(bad && !okN ? t('fed.allFailed', { n: bad }) : t('fed.refreshedN', { ok: okN, bad }), bad && !okN ? 'err' : 'ok', 2000);
        return; 
  };
  handlers['fed-add'] = async () => {
 
        const url = await promptDialog({ title: t('fed.add'), placeholder: (((state.runtimePublic || {}).uiExamples || {}).fedPeerUrl || ''), okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (!url || !url.trim()) return;
        const token = await promptDialog({ title: t('rest.auth'), type: 'password', okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (token === null) return;
        const opsPin = await promptDialog({ title: 'PIN', placeholder: t('fed.opsPinPh'), okText: t('common.confirm'), cancelText: t('common.cancel') });   /* [B08/SOL-006] 可选对端执行 PIN */
        const payload = { url: url.trim(), token: token || '' };
        if (opsPin && String(opsPin).trim()) payload.opsPin = String(opsPin).trim();
        const rr = await api.fedAdd(payload);
        if (rr.ok) { await api.fedRefresh(); toast(t('fed.added'), 'ok', 1600); } else toast(rr.error, 'err');
        return; 
  };
  handlers['fed-remove'] = async ({ btn }) => { const r = await runChecked(() => api.fedRemove(btn.dataset.url)); if (!r) return; await api.fedRefresh(); toast(t('toast.deleted'), 'ok', 1400); return; };
  handlers['market-list'] = async () => { await showMarketList(); return; };
  handlers['market-check'] = async () => {
 
        const r = await api.marketCheck();
        if (!r.ok) return toast(r.error, 'err');
        if (r.unreachable) return toast(t('mk.unreachable'), 'err', 3600);
        if (!r.updates.length) return toast(r.failed?.length ? t('mk.partFailed', { n: r.failed.length }) : t('mk.noUpdates'), r.failed?.length ? 'info' : 'info', 2400);
        toast(t('mk.updates', { n: r.updates.length, list: r.updates.map(x => x.name).join('、') }), 'ok', 3800);
        return; 
  };
  handlers['market-mirror-check'] = async () => {
    /* [N63 R268/R280] 镜像巡检/单源自检 */
        const r = await api.marketMirrorCheck();
        if (!r.ok) { toast(r.error, 'err', 3600); return; }
        if (r.selfcheck) toast(r.drifted ? t('mk.driftAlert', { n: r.drifted }) : t('mk.selfcheckOk'), r.drifted ? 'info' : 'ok', 3800);
        else if (r.drifted) toast(t('mk.driftAlert', { n: r.drifted }) + ((r.newlyQuarantined || []).length ? ' · ' + t('mk.quarantine') : ''), 'info', 4800);
        else toast(t('mk.mirrorOk'), 'ok', 2400);
        await ctx.modals.refreshMirrorQBox();
        return; 
  };
  handlers['market-quarantine-refresh'] = async () => { await ctx.modals.refreshMirrorQBox(); return; };
  handlers['market-qclear'] = async ({ btn }) => {
 
        const url = btn.dataset.url || '';
        const r = await api.marketQuarantine({ clear: url || true });
        if (!r.ok) { toast(r.error || 'error', 'err'); return; }
        toast(t('mk.qCleared'), 'ok', 2200);
        await ctx.modals.refreshMirrorQBox();
        return; 
  };
  handlers['alert-csv'] = async () => { await exportAlertsCsv(); return; };
  handlers['alert-png'] = async () => { await exportAlertsPng(); return; };
  return handlers;
}
