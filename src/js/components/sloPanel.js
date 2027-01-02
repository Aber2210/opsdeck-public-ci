/** SLO 可用性视图组件（SRP：只负责把 slo:get 快照映射为可用率视图模型与面板 HTML）。
 *  不持有独立定时器（复用宿主仪表盘刷新周期），并发请求在途去重防叠帧。 */
import { api, esc } from '../ui.js';
import { t } from '../i18n.js';
import { state } from '../store.js';

export function sloViewModel(snap, services = []) {
  const raw = (snap && typeof snap === 'object' && snap.slo && typeof snap.slo === 'object') ? snap.slo : (snap && typeof snap === 'object' ? snap : {});
  const names = new Map((Array.isArray(services) ? services : []).filter(Boolean).map(s => [s.id, s.name || s.id]));
  const items = Object.entries(raw)
    .filter(([, v]) => v && v.pct !== null && v.pct !== undefined && v.pct !== '' && Number.isFinite(Number(v.pct)))
    .map(([id, v]) => ({
      id,
      name: names.get(id) || id,
      pct: Math.max(0, Math.min(100, Number(v.pct))),
      windowMs: Number(v.windowMs) || 0,
      readyMs: Number(v.readyMs) || 0,
    }))
    .sort((a, b) => (a.pct - b.pct) || String(a.name).localeCompare(String(b.name)));
  const avgPct = items.length ? Math.round((items.reduce((acc, x) => acc + x.pct, 0) / items.length) * 10) / 10 : null;
  return { count: items.length, avgPct, items };
}

export function sloPanelHtml(model, tFn = t, escFn = esc) {
  const avg = model && model.avgPct != null ? ` · ${escFn(String(model.avgPct))}%` : '';
  const head = `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
      <h4 style="margin:0">${escFn(tFn('slo.title'))}${avg}</h4>
      <button class="btn ghost sm" data-action="slo-refresh">${escFn(tFn('slo.refresh'))}</button>
    </div>`;
  const items = (model && Array.isArray(model.items)) ? model.items : [];
  if (!items.length) return `${head}<div class="s-sub">${escFn(tFn('slo.none'))}</div>`;
  const rows = items.map(it => {
    const hours = (it.windowMs / 3600000).toFixed(1);
    return `<tr>
        <td>${escFn(it.name)}</td>
        <td style="width:42%"><div class="bar" style="width:${Math.max(2, Math.min(100, it.pct))}%"></div></td>
        <td class="mono">${it.pct.toFixed(1)}%</td>
        <td class="s-sub mono">${hours}h</td>
      </tr>`;
  }).join('');
  return `<div class="dash-card" style="margin-top:12px;text-align:left">${head}<table class="hist-table">${rows}</table></div>`;
}

let inFlight = false;

export async function loadSloPanel(box, opts = {}) {
  if (!box || inFlight) return null;
  const { apiFn = api, tFn = t, escFn = esc } = opts;
  const services = opts.services || state.services || [];
  inFlight = true;
  try {
    const snap = await apiFn.sloGet();
    box.innerHTML = sloPanelHtml(sloViewModel(snap, services), tFn, escFn);
    return snap;
  } catch (e) {
    box.innerHTML = `<div class="s-sub">⚠ ${escFn(String((e && e.message) || e))}</div>`;
    return null;
  } finally {
    inFlight = false;
  }
}

export async function refreshSloDom(opts = {}) {
  const docObj = opts.docObj || document;
  const box = docObj && docObj.getElementById('sloBox');
  return loadSloPanel(box, opts);
}
