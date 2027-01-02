/** [v13.1][N112][R312] 插件依赖解析（semver-lite 子集：^ ~ >= > 精确 *）+ bestWithin 选版本 + 闭包求解与候选报告 */
function parseVer(v) { const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v)); return m ? [+m[1], +m[2], +m[3]] : null; }
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const cmpVers = (x, y) => cmp(parseVer(x) || [0, 0, 0], parseVer(y) || [0, 0, 0]);
function satisfies(ver, range) {
  range = String(range || '').trim();
  if (!range || range === '*') return true;
  const v = parseVer(ver);
  if (!v) return false;
  if (range.startsWith('^')) { const w = parseVer(range.slice(1)); if (!w) return false;
    if (v[0] !== w[0]) return false;
    /* [UC-053] semver caret：^0.x.y 锁 0.minor，^0.0.x 精确锁 0.0.patch（非 minor 全放行） */
    if (w[0] === 0) {
      if (w[1] === 0) return v[1] === 0 && v[2] === w[2];
      return v[1] === w[1] && v[2] >= w[2];
    }
    return v[1] > w[1] || (v[1] === w[1] && v[2] >= w[2]); }
  if (range.startsWith('~')) { const w = parseVer(range.slice(1)); return !!w && v[0] === w[0] && v[1] === w[1] && v[2] >= w[2]; }
  if (range.startsWith('>=')) { const w = parseVer(range.slice(2)); return !!w && cmp(v, w) >= 0; }
  if (range.startsWith('>')) { const w = parseVer(range.slice(1)); return !!w && cmp(v, w) > 0; }
  const w = parseVer(range);
  return !!w && cmp(v, w) === 0;
}
function bestWithin(versions, range) {
  const list = (Array.isArray(versions) ? versions : []).filter(v => satisfies(v, range || '*'));
  if (!list.length) return null;
  return list.slice().sort(cmpVers).pop();
}
function resolveDeps(available, wants, depsOf) {
  /* [B02/COR-06/CA 674cea] 每个新到达约束都必须参与已选版本复核，不能 chosen 后直接 continue 跳过；
     已展开过的 (name, version) 不重复展开传递依赖，保证互依赖环不无限循环；report 按首次出现顺序并实时更新。 */
  const reqs = {}, chosen = {}, order = [], info = {}, expanded = new Set();
  const stack = (wants || []).map(w => ({ name: String((w || {}).name || ''), range: (w || {}).range || '*' }));
  let steps = 0;
  while (stack.length) {
    if (++steps > 20000) return { ok: false, error: '依赖约束步骤超限（疑似循环约束）', report: order.map(n => info[n]) };
    const { name, range } = stack.shift();
    if (!name) return { ok: false, error: '依赖名非法', report: order.map(n => info[n]) };
    const list = reqs[name] || (reqs[name] = []);
    if (!list.includes(range)) list.push(range);
    const ranges = list.slice();
    const vers = (available[name] || []).slice().sort(cmpVers).reverse();
    const candidates = vers.filter(x => ranges.every(r => satisfies(x, r)));
    if (!info[name]) { order.push(name); info[name] = { name, ranges, candidates, chosen: null }; }
    else { info[name].ranges = ranges; info[name].candidates = candidates; }
    const v = candidates[0] || null;
    info[name].chosen = v;
    if (!v) return { ok: false, error: `依赖冲突：${name} 需满足 ${ranges.join(' / ')}`, report: order.map(n => info[n]) };
    chosen[name] = v;
    const ek = name + '@' + v;
    if (!expanded.has(ek)) {
      expanded.add(ek);
      for (const d of (depsOf(name, v) || [])) stack.push(d);
    }
  }
  return { ok: true, plan: Object.entries(chosen).map(([name, version]) => ({ name, version })), report: order.map(n => info[n]) };
}
/* [N30] 服务依赖拓扑（自 main.js 迁出）：纯函数，入参为 services 数组 */
function topoSortServices(services) {
  const list = Array.isArray(services) ? services : [];
  const map = new Map(list.map(s => [s.id, s]));
  const state = new Map();
  const order = [];
  let cycle = false;
  const visit = id => {
    const st = state.get(id);
    if (st === 2) return;
    if (st === 1) { cycle = true; return; }
    state.set(id, 1);
    const svc = map.get(id);
    for (const dep of (svc && svc.dependsOn) || []) if (map.has(dep)) visit(dep);
    state.set(id, 2);
    order.push(id);
  };
  for (const s of list) visit(s.id);
  return { order, cycle };
}
function depClosure(services, id) {
  const list = Array.isArray(services) ? services : [];
  const byId = new Map();   /* [B09/SOL-121] 一次性建索引：闭包由 O(N²) 降为 O(N)；重复 id 取首个保持与原 list.find 一致 */
  for (const s of list) if (s && !byId.has(s.id)) byId.set(s.id, s);
  const set = new Set([id]);
  const stack = [id];
  while (stack.length) {
    const curId = stack.pop();   /* [N30] 原修复保持：pop 不放在 find 谓词内 */
    const cur = byId.get(curId);
    for (const d of (cur && cur.dependsOn) || []) {
      const ds = byId.get(d);
      if (!set.has(d) && ds && !ds.archived) { set.add(d); stack.push(d); }
    }
  }
  return [...set].map(x => byId.get(x));   /* 与原 list.find 对未知名 id 的兜底返回行为一致 */
}
module.exports = { parseVer, satisfies, bestWithin, resolveDeps, cmpVers, topoSortServices, depClosure };
