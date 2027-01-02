/* [N68 MNT005] app.js 拆分：DOM 渲染无关的纯函数（统计聚合/导出/模板预览），供渲染层与单元测试共用 */
export function hourlyAlertCounts(list, now = Date.now()) {
  const hours = new Array(24).fill(0);
  for (const x of list || []) if (now - x.ts < 86400000) hours[new Date(x.ts).getHours()]++;
  return hours;
}

export function cfgProposalStats(props) {
  const st = {};
  for (const p2 of props || []) {
    const u2 = p2.by || '?';
    st[u2] = st[u2] || { propose: 0, approve: 0, reject: 0, sumMin: 0, decided: 0 };
    st[u2].propose++;
    if (p2.status === 'approved') st[u2].approve++;
    if (p2.status === 'rejected') st[u2].reject++;
    if ((p2.status === 'approved' || p2.status === 'rejected') && p2.decidedAt && p2.ts) {
      st[u2].sumMin += Math.max(0, (+p2.decidedAt - +p2.ts) / 60000); st[u2].decided++;
    }
  }
  const out = {};
  for (const [u2, s] of Object.entries(st))
    out[u2] = { propose: s.propose, approve: s.approve, reject: s.reject,
      avgDecideMin: s.decided ? Math.round(s.sumMin / s.decided) : null };
  return out;
}

export function alertsCsv(list) {
  return 'ts,kind,name,services,cond\n' + (list || []).map(x =>
    [new Date(x.ts).toISOString(), x.kind, x.name, x.services, x.cond].map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\n');
}

/* [N208-B4] 前端纯拓扑排序：对 targetIds 集合内节点按 dependsOn 排正序（依赖在前），DFS 三态防环，无输入变异 */
export function topoOrderServiceIds(services, targetIds) {
  const byId = new Map();
  for (const s of (Array.isArray(services) ? services : [])) if (s && s.id && !byId.has(s.id)) byId.set(s.id, s);
  const targets = [...new Set((Array.isArray(targetIds) ? targetIds : []).map(String))];
  const targetSet = new Set(targets);
  const visitState = new Map();   /* 1=visiting 2=done */
  const out = [];
  const visit = id => {
    const st = visitState.get(id);
    if (st === 1 || st === 2) return;
    visitState.set(id, 1);
    const svc = byId.get(id);
    for (const dep of (svc && Array.isArray(svc.dependsOn) ? svc.dependsOn : [])) if (targetSet.has(dep)) visit(dep);
    visitState.set(id, 2);
    out.push(id);
  };
  for (const id of targets) visit(id);
  return out;
}

/* [N208-B6A] 设置页重绘草稿保护：按 data-settings 或 data-agentwl+value 复合键保存/恢复未提交输入与焦点，不派发 change */
function draftElKey(el) {
  if (!el) return null;
  const attr = name => {
    if (typeof el.getAttribute === 'function') return el.getAttribute(name);
    if (el.dataset) return el.dataset[name === 'data-settings' ? 'settings' : 'agentwl'] ?? null;
    return null;
  };
  const ds = attr('data-settings');
  if (ds != null && ds !== '') return 'ds:' + ds;
  const aw = attr('data-agentwl');
  if (aw != null && aw !== '') {
    const vAttr = typeof el.getAttribute === 'function' ? el.getAttribute('value') : null;
    return 'aw:' + aw + '|v:' + (vAttr != null ? vAttr : String(el.value ?? ''));
  }
  return null;
}
function draftElements(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  const list = root.querySelectorAll('[data-settings], [data-agentwl]');
  return list ? Array.from(list) : [];
}

export function captureSettingsDraft(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return null;
  const items = [];
  for (const el of draftElements(root)) {
    const key = draftElKey(el);
    if (!key) continue;
    const isCheck = el.type === 'checkbox' || el.type === 'radio';
    items.push({ key, isCheck, value: isCheck ? !!el.checked : el.value });
  }
  const doc = globalThis.document;
  const activeEl = doc ? doc.activeElement : null;
  let activeKey = null, selStart = null, selEnd = null;
  if (activeEl) {
    const inRoot = typeof root.contains === 'function' ? root.contains(activeEl) : draftElements(root).includes(activeEl);
    if (inRoot) {
      activeKey = draftElKey(activeEl);
      try { selStart = activeEl.selectionStart ?? null; selEnd = activeEl.selectionEnd ?? null; } catch { selStart = null; selEnd = null; }
    }
  }
  return { items, activeKey, selStart, selEnd };
}

export function applySettingsDraft(root, draft) {
  if (!root || typeof root.querySelectorAll !== 'function' || !draft || !Array.isArray(draft.items)) return;
  const byKey = new Map(draft.items.map(it => [it.key, it]));
  let activeTarget = null;
  for (const el of draftElements(root)) {
    const key = draftElKey(el);
    const saved = key ? byKey.get(key) : null;
    if (!saved) continue;
    if (saved.isCheck) el.checked = !!saved.value;
    else el.value = saved.value;
    if (draft.activeKey && key === draft.activeKey) activeTarget = el;
  }
  if (activeTarget && typeof activeTarget.focus === 'function') {
    try {
      activeTarget.focus({ preventScroll: true });
      if (draft.selStart != null && typeof activeTarget.setSelectionRange === 'function') activeTarget.setSelectionRange(draft.selStart, draft.selEnd ?? draft.selStart);
    } catch {}
  }
}

export function isSecretLockedLaunchError(r) {
  if (!r || r.ok) return false;
  if (r.secretLocked === true) return true;
  const msg = String(r.error || '');
  return msg.startsWith('err.secretLocked') || msg.includes('未解锁或不存在，已拒绝启动') || msg.includes('is not unlocked or missing; launch refused');
}

export const os_hostname_placeholder = '\u0000h';
export function renderPreview(tpl) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => ({ host: os_hostname_placeholder, service: 'api-server', name: 'api-server', cond: 'cpu > 80 for 30s', metric: 'cpu', value: '92', ts: new Date().toLocaleString(), message: '…' }[k] ?? m)).replaceAll(os_hostname_placeholder, 'my-host');
}
