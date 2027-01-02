/** [v13] 配置策略即代码：approve 时强制校验（ROOT/policy.json 优先，兼容回退 ROOT/config-policy.json，提案期同函数校验明文 env）
 *  { forbiddenEnvKeys: ['password','token'],     // env 值非 ${SECRET:} 引用即违规
 *    requiredHealthTags: ['production'],        // 打标服务必须配置健康检查
 *    allowTagsPerUser: { alice: ['web'], '*': [] } }  // [N127 R215] 服务级读掩码 ACL 策略校验
 */
const USER_RE = /^[A-Za-z0-9._@*-]{1,64}$/;
const MAX_USERS = 200;
const MAX_TAGS = 50;
const MAX_TAG_LEN = 40;
function validateAllowTagsPerUser(policy, violations) {
  const out = violations || [];
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return out;
  if (!Object.prototype.hasOwnProperty.call(policy, 'allowTagsPerUser')) return out;
  const m = policy.allowTagsPerUser;
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    out.push('allowTagsPerUser: 必须为用户到标签数组的对象');
    return out;
  }
  const keys = Object.keys(m);
  if (keys.length > MAX_USERS) out.push(`allowTagsPerUser: 用户数超过上限 ${MAX_USERS}`);
  for (const user of keys) {
    if (!USER_RE.test(user)) out.push(`allowTagsPerUser.${user}: 用户名不合法`);
    const tags = m[user];
    if (!Array.isArray(tags)) { out.push(`allowTagsPerUser.${user}: 必须为标签数组`); continue; }
    if (tags.length > MAX_TAGS) out.push(`allowTagsPerUser.${user}: 标签数超过上限 ${MAX_TAGS}`);
    for (const tag of tags) {
      if (typeof tag !== 'string' || !tag.trim() || tag.trim().length > MAX_TAG_LEN)
        out.push(`allowTagsPerUser.${user}: 标签须为非空字符串且 ≤${MAX_TAG_LEN} 字`);
    }
  }
  return out;
}
function validatePolicy(services, policy) {
  const violations = [];
  const p = policy || {};
  validateAllowTagsPerUser(p, violations);
  /* [B03/SOL-041] 策略键统一 trim+小写、过滤空键；SECRET 引用必须整值匹配 ${SECRET:name}（拒绝内嵌混明文） */
  const forbidden = (Array.isArray(p.forbiddenEnvKeys) ? p.forbiddenEnvKeys : []).map(k => String(k).trim().toLowerCase()).filter(Boolean);
  const reqTags = Array.isArray(p.requiredHealthTags) ? p.requiredHealthTags : [];
  const secretRefRe = /^\$\{SECRET:[\w.-]+\}$/;
  for (const s of (Array.isArray(services) ? services : [])) {
    if (!s || typeof s !== 'object') continue;
    for (const ev of (Array.isArray(s.env) ? s.env : [])) {
      if (!ev || typeof ev !== 'object') continue;
      if (forbidden.some(k => String(ev.key || '').toLowerCase().includes(k)) && !secretRefRe.test(String(ev.value || '').trim()))
        violations.push(`${s.name || s.id}.env.${ev.key}: 明文敏感键（应使用 \${SECRET:} 引用）`);
    }
    if (reqTags.some(tag => (s.tags || []).includes(tag)) && (!s.health || s.health.type === 'none'))
      violations.push(`${s.name || s.id}: 标签 [${reqTags.join('/')}] 要求配置健康检查`);
  }
  return { ok: violations.length === 0, violations };
}
module.exports = { validatePolicy, validateAllowTagsPerUser };
