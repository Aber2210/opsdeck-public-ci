/* [N125] Git 配置变更预览/应用弹窗（自 app-modals.js 按弹窗职责归位）；[N203 R163/R275] 历史时点只读回放预览与二次确认 */
import { api, toast, esc, confirmDialog } from '../ui.js';
import { t } from '../i18n.js';
import { reload } from '../store.js';
import { impactHtml } from './impact-html.js';
/* ---------- [v5] Git 变更预览 / LAN 二维码 弹窗 ---------- */
export async function showConfigPreview(source) {
  const initial = source === 'svc' ? await api.cfgsvcPreview() : await api.configPreview();
  if (!initial.ok) return toast(initial.error, 'err', 4600);
  if (!initial.services.length && !initial.profiles.length && !initial.templates.length && source !== 'svc') return toast(t('cf.noChanges'), 'ok', 2600);

  let history = [];
  if (source === 'svc' && typeof api.cfgsvcHistory === 'function') {
    try { const h = await api.cfgsvcHistory(); if (h && h.ok && Array.isArray(h.history)) history = h.history; } catch {}
  }
  const layer = document.getElementById('modalLayer');

  function renderModal(r, replayLabel = '') {
    const isReplay = !!replayLabel;
    const total = r.services.length + r.profiles.length + r.templates.length;
    const item = (kind, ch) => {
      const conflict = (!isReplay && ch.conflict) ? `<span class="diff-op modify">${esc(t('cf.conflict'))}</span>` : '';
      const resRadios = (!isReplay && ch.conflict?.fields || []).map(f => `
        <div class="cf-field"><span class="mono">${esc(f)}</span>
          <label><input type="radio" name="res|${esc(ch.id)}|${esc(f)}" value="remote" checked /> ${esc(t('cf.useRemote'))}</label>
          <label><input type="radio" name="res|${esc(ch.id)}|${esc(f)}" value="local" /> ${esc(t('cf.useLocal'))}</label>
        </div>`).join('');
      return `
      <label class="diff-item" style="cursor:${isReplay ? 'default' : 'pointer'}">
        ${isReplay ? '' : `<input type="checkbox" checked data-diff="${kind}:${esc(ch.id)}" style="margin-right:8px" />`}
        <span class="diff-op ${esc(ch.op)}">${esc(t('cf.' + ch.op))}</span> <b>${esc(ch.name)}</b> ${conflict}
        ${ch.fields?.length ? `<div class="diff-fields">${ch.fields.map(f =>
          `<div>${esc(f.path)}: <span class="diff-from">${esc(f.from)}</span> → <span class="diff-to">${esc(f.to)}</span></div>`).join('')}</div>` : ''}
        ${resRadios ? `<div class="cf-fields">${resRadios}</div>` : ''}
      </label>`;
    };
    const issuesHtml = (r.issues && r.issues.length) || (r.secretWarnings && r.secretWarnings.length) ? `
      ${r.issues?.length ? `<p class="hint" style="color:var(--warn)">⚠ ${esc(t('cf.issues'))}：${r.issues.map(x => `${esc(x.service)}.${esc(x.field)}（${x.blocking ? t('cf.blocking') : t('cf.warnOnly')}）`).join('；')}</p>` : ''}
      ${r.secretWarnings?.length ? `<p class="hint" style="color:var(--warn)">🔑 ${esc(t('cf.secrets'))}：${r.secretWarnings.map(w => `${esc(w.service)} → ${esc(w.name)}（${esc(w.msg)}）`).join('；')}</p>` : ''}` : '';
    const impactBlock = impactHtml(r.impact);
    const replayBar = (!isReplay && source === 'svc' && history.length) ? `
      <div class="settings-row" style="gap:8px;align-items:center">
        <span class="s-sub">${esc(t('cf.replayBarLabel'))}</span>
        <select class="input sm" data-replay-ts style="max-width:320px">${history.map(h => {
          const v = String(h.ts);
          const d = new Date(Number(h.ts) || 0).toLocaleString();
          return `<option value="${esc(v)}">${esc(d)}</option>`;
        }).join('')}</select>
        <button class="btn ghost sm" type="button" data-cact="replay-at">${esc(t('cf.replayPreview'))}</button>
      </div>` : '';
    const replayBanner = isReplay ? `<p class="hint" style="color:var(--warn);font-weight:600">🔒 ${esc(t('cf.replayReadOnly'))} · ${esc(replayLabel)}</p>` : '';
    const emptyHint = !total ? `<p class="hint">${esc(t('cf.noChanges'))}</p>` : '';

    layer.innerHTML = `
      <div class="modal">
        <div class="modal-head"><h3>${esc(isReplay ? t('cf.replayPreview') : t('cf.preview'))}</h3></div>
        <div class="modal-body">
          ${replayBar}
          ${replayBanner}
          ${isReplay ? '' : `<p class="hint">${esc(t('cf.diffHint'))}</p>`}
          ${r.schemaNote ? `<p class="hint" style="color:var(--warn)">⚠ ${esc(r.schemaNote)}</p>` : ''}
          ${impactBlock}
          <div style="max-height:48vh;overflow-y:auto">
            ${r.services.map(ch => item('s', ch)).join('')}
            ${r.profiles.map(ch => item('p', ch)).join('')}
            ${r.templates.map(ch => item('t', ch)).join('')}
            ${emptyHint}
            ${issuesHtml}
          </div>
        </div>
        <div class="modal-foot">
          ${isReplay
            ? `<button class="btn ghost" type="button" data-cact="latest">${esc(t('cf.backToLatest'))}</button><button class="btn primary" type="button" data-cact="cancel">${esc(t('common.close'))}</button>`
            : `<button class="btn ghost" type="button" data-cact="cancel">${esc(t('common.cancel'))}</button>${total ? `<button class="btn primary" type="button" data-cact="apply">${esc(t('cf.applySel'))}</button>` : ''}`}
        </div>
      </div>`;
    layer.classList.add('open');
    setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
    layer.onclick = async e => {
      if (e.target === layer || e.target.closest('[data-cact=cancel]')) { layer.classList.remove('open'); layer.innerHTML = ''; return; }
      if (!isReplay && e.target.closest('[data-cact=replay-at]')) {
        const ts = layer.querySelector('[data-replay-ts]')?.value;
        if (!ts) return;
        const out = await api.cfgsvcPullAt(String(ts));
        if (!out || !out.ok) return toast((out && out.error) || '', 'err', 4200);
        renderModal(out, `${new Date(Number(ts) || 0).toLocaleString()} · ${ts}`);
        return;
      }
      if (isReplay && e.target.closest('[data-cact=latest]')) {
        const fresh = await api.cfgsvcPreview();
        if (!fresh || !fresh.ok) return toast((fresh && fresh.error) || '', 'err', 4200);
        renderModal(fresh, '');
        return;
      }
      if (!e.target.closest('[data-cact=apply]') || isReplay) return;
      if (![...layer.querySelectorAll('input[data-diff]')].some(i => i.checked)) return;   // 空选择不应用
      /* [N203 R275] 应用前二次确认（用户取消不写入） */
      const confirmed = await confirmDialog({ title: t('cf.applyConfirmTitle'), message: t('cf.applyConfirmMsg'), okText: t('common.confirm'), cancelText: t('common.cancel') });
      if (!confirmed) return;
      const selected = [...layer.querySelectorAll('input[data-diff]:checked')].map(i => i.dataset.diff);
      const resolutions = {};
      layer.querySelectorAll('.cf-field').forEach(div => {
        const radio = div.querySelector('input[type=radio]');
        if (!radio) return;
        const parts = radio.name.split('|');                /* res|<id>|<field> */
        if (parts.length !== 3) return;
        const svcId = parts[1], field = parts[2];
        const side = div.querySelector('input:checked')?.value || 'remote';
        resolutions[svcId] = resolutions[svcId] || {};
        resolutions[svcId][field] = side;
      });
      const rr = await api.configApplySet({ selected, preview: { schemaVersion: r.schemaVersion, services: r.services, profiles: r.profiles, templates: r.templates, remote: r.remote }, resolutions, source: source || 'git' });
      layer.classList.remove('open'); layer.innerHTML = '';
      if (!rr.ok) return toast(rr.error, 'err', 4200);
      await reload();
      toast(t('cf.applied', { s: rr.counts?.services ?? 0, p: rr.counts?.profiles ?? 0, tp: rr.counts?.templates ?? 0 }), 'ok', 3800);
      if (rr.skipped && rr.skipped.length) toast(t('cf.skipped', { n: rr.skipped.length }), 'info', 3600);
    };
  }

  renderModal(initial, '');
}
