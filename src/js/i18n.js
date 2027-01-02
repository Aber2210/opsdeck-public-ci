/** 渲染侧 i18n：字典来自主进程（单一 JSON 源） */
let dict = {};
let lang = 'zh-CN';
function resolve(l) {
  if (l === 'system') return (navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
  return l === 'en' ? 'en' : 'zh-CN';
}
export function initI18n(d, l) {
  dict = d || {}; lang = resolve(l);
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    const nodes = document.querySelectorAll('[data-i18n]');
    for (const el of (nodes ? Array.from(nodes) : [])) {
      const key = el && (el.dataset?.i18n || (typeof el.getAttribute === 'function' ? el.getAttribute('data-i18n') : ''));
      if (!key) continue;
      const text = t(key);
      if (text !== key) el.textContent = text;
    }
  }
}
export function t(key, params) {
  let s = (dict[lang] && dict[lang][key]) ?? (dict['zh-CN'] && dict['zh-CN'][key]);
  if (s == null) s = key;
  if (params) for (const k in params) s = String(s).split('{' + k + '}').join(String(params[k]));
  return s;
}
