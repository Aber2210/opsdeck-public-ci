/** [F-07] 审批合并单源（config-server approve 接线）：四节段 CRDT 三方合并 + 策略即代码校验。
 *  resolveApproval(current, base, proposal, policy, aclScope)：四节按 id 转 Map（原型键安全）→ autoMergeProposal
 *  （merge-lib 单源）→ 可选 ACL 可见子集保护（非 admin 提案方不可见的现有服务保留不删）→ validatePolicy
 *  → { ok, merged } 或 { ok:false, violations }。
 *  零新增外部依赖；base 缺省（首次审批无 base.json）以 current 为参考系。 */
const { autoMergeProposal } = require('./merge-lib.js');
const { validatePolicy } = require('./policy-lib.js');
const { canAccessService } = require('./rbac-lib.js');
const { SUPPORTED_SCHEMA } = require('./config-schema-lib.js');

const SECTIONS = ['services', 'terminals', 'profiles', 'templates'];
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const validId = id => (typeof id === 'string' || typeof id === 'number') && String(id).length > 0 && String(id).length <= 128;

function setOwn(obj, k, v) {
  Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
}
function toMap(arr, map, noId) {
  for (const it of (Array.isArray(arr) ? arr : [])) {
    if (!it || typeof it !== 'object') continue;
    if (it.id != null && validId(it.id)) {
      const key = String(it.id);
      if (!map.has(key)) map.set(key, it);
    } else if (noId && !noId.some(x => JSON.stringify(x) === JSON.stringify(it))) noId.push(it);
  }
}
function mapToPlainObj(m) {
  const out = {};
  for (const [k, v] of m) setOwn(out, k, v);
  return out;
}
const ownGet = (o, k) => (hasOwn(o, k) ? o[k] : undefined);

/* 单节段三方合并 → 合并后数组；冲突明细追加进 violations（保留 current 侧值，不静默覆盖） */
function mergeSection(curArr, baseArr, propArr, violations, label) {
  const cur = Array.isArray(curArr) ? curArr : [];
  const propList = Array.isArray(propArr) ? propArr : [];
  const curMap = new Map(), baseMap = new Map(), propMap = new Map(), curNoId = [];
  toMap(cur, curMap, curNoId);
  toMap(baseArr, baseMap, null);
  toMap(propList, propMap, null);
  const r = autoMergeProposal(mapToPlainObj(curMap), mapToPlainObj(baseMap), mapToPlainObj(propMap));
  for (const c of r.conflicts) {
    const f = c.fields.includes('__deleted__') ? '提案删除 vs 本地改动' : '字段 [' + c.fields.join(', ') + '] 双侧改动';
    violations.push(`${label} ${c.id}: ${f}冲突（需人工裁决，不自动采纳）`);
  }
  const out = [];
  for (const it of cur) {
    if (it == null) continue;
    if (typeof it !== 'object' || it.id == null || !validId(it.id)) { out.push(it); continue; }
    const key = String(it.id);
    if (hasOwn(r.auto, key)) { out.push(r.auto[key]); continue; }      /* 本地未动/自动合并 → 采纳提案 */
    if (propMap.has(key)) { out.push(it); continue; }                  /* 冲突项 → 保留本地 */
    /* 提案删除：本地未动（相对 base 未变）→ 应用删除；本地改过或无 base 本地独有 → 保留本地 */
    if (!baseMap.has(key) || JSON.stringify(it) !== JSON.stringify(baseMap.get(key))) out.push(it);
  }
  const seenProp = new Set(), seenNoId = [];
  for (const it of propList) {                                         /* 新增项按提案顺序追加且不重复 */
    if (it == null) continue;
    if (typeof it !== 'object' || it.id == null || !validId(it.id)) {
      const sig = JSON.stringify(it);
      if (curNoId.every(x => JSON.stringify(x) !== sig) && !seenNoId.includes(sig)) { seenNoId.push(sig); out.push(it); }
      continue;
    }
    const key = String(it.id);
    if (seenProp.has(key)) continue;
    seenProp.add(key);
    if (!curMap.has(key) && hasOwn(r.auto, key)) out.push(ownGet(r.auto, key));
  }
  return out.filter(x => x !== undefined);
}

/* [note-1 回归收口] 形状防御：非数组（标量/对象）抛 malformed 由 resolveApproval 捕获回 400；null/标量项过滤。 */
function sectionOrThrow(v, label) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw Object.assign(new Error('malformed ' + label), { malformed: true });
  return v.filter(it => it && typeof it === 'object');
}

function resolveApproval(current, base, proposal, policy, aclScope) {
  try {
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return { ok: false, error: 'malformed proposal' };
    const cur = current || {}, prop = proposal;
    const b = base || cur;                       /* [F-07] 无 base 快照 → 以 current 为参考系 */
    const violations = [];
    const merged = { schemaVersion: prop.schemaVersion || cur.schemaVersion || SUPPORTED_SCHEMA };
    for (const sec of SECTIONS) merged[sec] = mergeSection(sectionOrThrow(cur[sec], 'state:' + sec), sectionOrThrow(b[sec], 'base:' + sec), sectionOrThrow(prop[sec], 'proposal:' + sec), violations, sec);
    /* [B03/SOL-015] ACL 读掩码受限提案：提案只覆盖提交者可见服务子集，绝不把其不可见的现有服务当「已删除」误删 */
    if (aclScope && typeof aclScope === 'object' && aclScope.user) {
      const present = new Set(merged.services.filter(Boolean).map(s => s.id));
      for (const s of (Array.isArray(cur.services) ? cur.services : [])) {
        if (!s || present.has(s.id)) continue;
        if (!canAccessService(aclScope.user, aclScope.role, s, policy)) { merged.services.push(s); present.add(s.id); }
      }
    }
    let policyRes;
    try { policyRes = validatePolicy(merged.services, policy); } catch { return { ok: false, error: 'malformed policy' }; }
    violations.push(...((policyRes && policyRes.violations) || []));
    if (violations.length) return { ok: false, violations };
    return { ok: true, merged };
  } catch (e) {
    if (e && e.malformed) return { ok: false, error: e.message };
    return { ok: false, error: 'internal: ' + (e && e.message || String(e)) };
  }
}

module.exports = { resolveApproval, mergeSection, SECTIONS };
