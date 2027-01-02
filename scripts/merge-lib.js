/** [v13] 三方自动合并：仅提案方相对 base 变化的字段自动生效；双改进冲突清单（进审批）。
 *  服务级操作语义：新增（base 无→自动）；删除（本地未改→自动，本地改过→冲突）。
 *  [B03/SOL-036] 原型键安全：读一律 ownGet（禁原型链读取），写一律 defineProperty（__proto__ 作为自有数据属性），
 *  合并拷贝用展开运算（CreateDataProperty）而非 Object.assign 触发原型 setter；返回普通对象形状不变。 */
function ownGet(obj, k) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined;
}
function setOwn(obj, k, v) {
  Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
}

function diffFields(cur, base, prop) {
  const auto = {}, conflicts = [];
  const keys = [...new Set([...Object.keys(cur || {}), ...Object.keys(base || {}), ...Object.keys(prop || {})])];
  for (const k of keys) {
    const c = JSON.stringify(ownGet(cur, k)), b = JSON.stringify(ownGet(base, k)), p = JSON.stringify(ownGet(prop, k));
    if (p === c) continue;
    if (c === b) setOwn(auto, k, ownGet(prop, k));                    /* 本地未动 → 采纳提案 */
    else if (p !== b) conflicts.push(k);                            /* 双方都改 → 冲突 */
  }
  return { auto, conflicts };
}
function autoMergeProposal(currentMap, baseMap, proposalMap) {
  const auto = {}, conflicts = [];
  for (const [id, prop] of Object.entries(proposalMap || {})) {
    const cur = ownGet(currentMap, id);
    const base = ownGet(baseMap, id);
    if (cur === undefined) { setOwn(auto, id, prop); continue; }     /* 新增：自动 */
    const r = diffFields(cur, base || {}, prop);
    if (r.conflicts.length) conflicts.push({ id, fields: r.conflicts });
    else setOwn(auto, id, { ...cur, ...r.auto });
  }
  for (const [id, cur] of Object.entries(currentMap || {})) {
    if (ownGet(proposalMap, id) !== undefined) continue;
    const base = ownGet(baseMap, id);
    if (JSON.stringify(cur) === JSON.stringify(base)) { /* 删除：本地未动 → 自动（不写入 auto 即删除） */ }
    else conflicts.push({ id, fields: ['__deleted__'] });
  }
  return { auto, conflicts, fullyAuto: conflicts.length === 0 };
}
module.exports = { autoMergeProposal, diffFields };
