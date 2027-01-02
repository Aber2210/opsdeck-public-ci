/** [N210-A] IPC 统一返回信封契约（纯函数、零依赖，main.js 唯一 ipcMain.handle 注册点单点收口）。
 *  契约规范：
 *   - 所有 126 个 preload invoke 通道 resolve 值一律为非 null 普通对象且 typeof r.ok === 'boolean'：
 *     成功 { ok:true, ...原字段 }（数组负载统一放 items；路径负载放 path）；业务失败 { ok:false, error }；
 *     对话框/导入用户取消 { ok:false, canceled:true }（不带 error，避免前端误弹错误 toast）。
 *   - 只规范 resolve 值：main.js 通过 Promise.resolve(...).then(res => normalizeIpcEnvelope(ch, res)) 调用，
 *     不 catch 异常，未预期 reject 与不可信 sender 同步抛错原样保持 Promise reject 语义。
 *   - 不原地修改领域服务返回的原对象/原 snapshot/map（浅拷贝补 ok）。
 */

/* 25 个需要显式形状变换/标注的通道；其余 101 个通道（含 4 个外部 JSON 直通通道）走默认 ensureOkObject 兜底 */
const CHANNEL_RESULT_KIND = {
  'agent:proposals': 'list',
  'alerts:history': 'list',
  'audit:get': 'list',
  'service:getLogs': 'list',
  'sync:queueStatus': 'list',
  'fed:peers': 'list',
  'history:get': 'list',
  'logs:history': 'list',

  'slo:get': 'object',
  'cal:month': 'object',
  'i18n:get': 'object',
  'data:get': 'object',
  'system:selfcheck': 'object',
  'terminals:scan': 'object',
  'plugins:install': 'object',
  'update:centerGet': 'object',
  'update:centerCheck': 'object',

  'metrics:history': 'map',

  'data:export': 'path',
  'logs:saveFile': 'path',
  'system:saveFile': 'path',
  'system:pickIcon': 'path',
  'system:pickExecutable': 'path',
  'system:selectDirectory': 'path',

  'data:import': 'import',
};

function isPlainObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/* 普通对象保证布尔 ok：已有布尔 ok 原样返回；无布尔 ok 的浅拷贝补 ok（有非空 error 字符串视为失败） */
function ensureOkObject(v) {
  if (isPlainObj(v)) {
    if (typeof v.ok === 'boolean') return v;
    return Object.assign({}, v, { ok: !(typeof v.error === 'string' && v.error.length > 0) });
  }
  if (Array.isArray(v)) return { ok: true, items: v };
  return { ok: true, value: v === undefined ? null : v };
}

function toOkItems(v) {
  if (isPlainObj(v) && typeof v.ok === 'boolean' && Array.isArray(v.items)) return v;
  return { ok: true, items: Array.isArray(v) ? v : [] };
}

function toOkMapItems(v) {
  if (isPlainObj(v) && typeof v.ok === 'boolean' && v.items && typeof v.items === 'object' && !Array.isArray(v.items)) return v;
  return { ok: true, items: (isPlainObj(v) ? v : {}) };
}

function toOkPath(v) {
  if (typeof v === 'string' && v.length > 0) return { ok: true, path: v };
  if (isPlainObj(v) && typeof v.ok === 'boolean') return v;
  return { ok: false, canceled: true };
}

function toOkImport(v) {
  if (isPlainObj(v)) return ensureOkObject(v);
  return { ok: false, canceled: true };
}

function normalizeIpcEnvelope(ch, value) {
  try {
    switch (CHANNEL_RESULT_KIND[ch] || 'default') {
      case 'list': return toOkItems(value);
      case 'map': return toOkMapItems(value);
      case 'path': return toOkPath(value);
      case 'import': return toOkImport(value);
      case 'object':
      case 'default':
      default:
        return ensureOkObject(value);
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e || 'envelope normalize error') };
  }
}

module.exports = {
  CHANNEL_RESULT_KIND,
  ensureOkObject,
  normalizeIpcEnvelope,
};
