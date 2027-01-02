/** LAN 安全凭据组件（SRP：只负责恢复码生成展示与 passkey 凭据列表/改名/删除）。
 *  与设置页大表单解耦：纯同步 HTML 片段 + 异步动作逻辑，副作用依赖均可注入（默认 window.api/ui 桥）。 */
import { api, esc, toast, confirmDialog } from '../ui.js';
import { t } from '../i18n.js';

let lastRecoveryCodes = [];

export function lanSecurityMarkup(tFn = t, escFn = esc) {
  return `
      <div class="settings-row" style="flex-wrap:wrap"><div style="flex:1;min-width:180px"><div class="s-title">${escFn(tFn('sec.recTitle'))}</div><div class="s-sub">${escFn(tFn('sec.recSub'))}</div></div>
        <button class="btn ghost" data-action="lan-gen-recovery">🔑 ${escFn(tFn('sec.recGen'))}</button>
        <div id="lanRecoveryBox" style="width:100%;margin-top:6px"></div></div>
      <div class="settings-row"><div><div class="s-title">${escFn(tFn('sec.bioTitle'))}</div><div class="s-sub">${escFn(tFn('sec.bioSub'))}</div></div></div>
      <div class="settings-row"><div id="bioCredBox" class="s-sub" style="width:100%">…</div></div>`;
}

export function renderRecoveryHtml(codes, tFn = t, escFn = esc) {
  const list = Array.isArray(codes) ? codes.filter(c => typeof c === 'string' && c) : [];
  if (!list.length) return '';
  return `<div class="s-sub" style="border:1px solid var(--border,#2a3342);border-radius:6px;padding:8px">
      <div style="color:var(--warn)">⚠ ${escFn(tFn('sec.recOnceHint'))}</div>
      <pre class="mono" style="white-space:pre-wrap;user-select:all;margin:6px 0">${list.map(c => escFn(c)).join('\n')}</pre>
      <div class="btn-group">
        <button class="btn ghost sm" data-action="lan-copy-recovery">📋 ${escFn(tFn('common.copy'))}</button>
        <button class="btn ghost sm" data-action="lan-hide-recovery">${escFn(tFn('common.close'))}</button>
      </div>
    </div>`;
}

export function renderRecoveryBox(docObj = document, tFn = t, escFn = esc) {
  const box = docObj && docObj.getElementById('lanRecoveryBox');
  if (box) box.innerHTML = renderRecoveryHtml(lastRecoveryCodes, tFn, escFn);
}

export function clearShownRecoveryCodes(docObj = document) {
  lastRecoveryCodes = [];
  renderRecoveryBox(docObj);
}

export async function runGenerateRecoveryCodes(opts = {}) {
  const { apiFn = api, tFn = t, toastFn = toast, confirmFn = confirmDialog, docObj = document } = opts;
  const okGo = await confirmFn({
    title: tFn('sec.recGenTitle'), message: tFn('sec.recGenMsg'),
    okText: tFn('common.confirm'), cancelText: tFn('common.cancel'), danger: true,
  });
  if (!okGo) return { ok: false, cancelled: true };
  try {
    const r = await apiFn.lanGenerateRecoveryCodes();
    if (!r || !r.ok || !Array.isArray(r.codes) || !r.codes.length) {
      toastFn((r && r.error) || tFn('sec.recFail'), 'err', 4200);
      return Object.assign({}, r || {}, { ok: false, error: (r && r.error) || tFn('sec.recFail') });
    }
    lastRecoveryCodes = r.codes.slice();
    renderRecoveryBox(docObj, tFn);
    toastFn(tFn('sec.recGenOk'), 'ok', 3200);
    return r;
  } catch (e) {
    toastFn(String((e && e.message) || e), 'err', 4200);
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export async function copyShownRecoveryCodes(opts = {}) {
  const { toastFn = toast, tFn = t, clipboard } = opts;
  if (!lastRecoveryCodes.length) return { ok: false };
  const cb = clipboard || (typeof navigator !== 'undefined' ? navigator.clipboard : null);
  try {
    if (!cb || typeof cb.writeText !== 'function') throw new Error('clipboard unavailable');
    await cb.writeText(lastRecoveryCodes.join('\n'));
    toastFn(tFn('sec.copied'), 'ok', 1800);
    return { ok: true };
  } catch (e) {
    toastFn(String((e && e.message) || e), 'err', 2600);
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export function bioCredsHtml(creds, tFn = t, escFn = esc) {
  const list = Array.isArray(creds) ? creds : [];
  if (!list.length) return `<div class="s-sub">${escFn(tFn('sec.bioEmpty'))}</div>`;
  return `<div>${list.map(c => {
    const cid = String((c && c.credentialId) || '');
    const shortId = cid.length > 18 ? cid.slice(0, 18) + '…' : cid;
    return `<div class="settings-row" data-bio-row="${escFn(cid)}" style="flex-wrap:wrap;gap:6px;margin-bottom:4px">
        <div style="flex:1;min-width:160px">
          <div class="s-sub mono">${escFn(shortId)} · ${escFn(tFn('sec.signCount'))} ${Number(c.signCount) || 0}</div>
        </div>
        <input class="input sm" data-bio-name="${escFn(cid)}" value="${escFn(c.name || '')}" maxlength="30" style="width:140px" />
        <button class="btn ghost sm" data-action="bio-cred-rename" data-cid="${escFn(cid)}">${escFn(tFn('common.save'))}</button>
        <button class="btn danger-ghost sm" data-action="bio-cred-del" data-cid="${escFn(cid)}">${escFn(tFn('common.delete'))}</button>
      </div>`;
  }).join('')}</div>`;
}

export async function refreshBioCredList(opts = {}) {
  const { apiFn = api, tFn = t, escFn = esc, docObj = document } = opts;
  const box = docObj && docObj.getElementById('bioCredBox');
  if (!box) return null;
  try {
    const r = await apiFn.lanBioCreds({});
    if (r && r.ok) box.innerHTML = bioCredsHtml(r.creds || [], tFn, escFn);
    else box.innerHTML = `<div class="s-sub">⚠ ${escFn((r && r.error) || '')}</div>`;
    return r;
  } catch (e) {
    box.innerHTML = `<div class="s-sub">⚠ ${escFn(String((e && e.message) || e))}</div>`;
    return null;
  }
}

export async function hydrateLanSecurity(opts = {}) {
  renderRecoveryBox(opts.docObj || document);
  await refreshBioCredList(opts);
}

export async function runRenameBioCred(id, rawName, opts = {}) {
  const { apiFn = api, tFn = t, toastFn = toast } = opts;
  const name = String(rawName || '').trim();
  if (!id || !name) {
    toastFn(tFn('sec.nameEmpty'), 'err');
    return { ok: false };
  }
  try {
    const r = await apiFn.lanBioCreds({ rename: String(id), name: name.slice(0, 30) });
    if (r && r.ok) {
      toastFn(tFn('common.save'), 'ok', 1400);
      await refreshBioCredList(opts);
    } else toastFn((r && r.error) || 'error', 'err');
    return r;
  } catch (e) {
    toastFn(String((e && e.message) || e), 'err');
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export async function runDeleteBioCred(id, opts = {}) {
  const { apiFn = api, tFn = t, toastFn = toast, confirmFn = confirmDialog } = opts;
  if (!id) return { ok: false };
  const okGo = await confirmFn({
    title: tFn('sec.bioDelTitle'), message: tFn('sec.bioDelMsg'),
    okText: tFn('common.delete'), cancelText: tFn('common.cancel'), danger: true,
  });
  if (!okGo) return { ok: false, cancelled: true };
  try {
    const r = await apiFn.lanBioCreds({ del: String(id) });
    if (r && r.ok) await refreshBioCredList(opts);
    else toastFn((r && r.error) || 'error', 'err');
    return r;
  } catch (e) {
    toastFn(String((e && e.message) || e), 'err');
    return { ok: false, error: String((e && e.message) || e) };
  }
}
