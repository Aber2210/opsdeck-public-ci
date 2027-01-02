#!/usr/bin/env node
/** [N167] 统一运行时外置配置加载器（纯 Node CJS，零外部依赖）：
 *  从根目录 runtime-config.json 加载外部 URL、更新契约参数、终端 shell 绝对路径候选与代码签名配置；
 *  支持 ${ENV} 环境变量占位、userData 本地覆盖文件（runtime-config.local.json）深合并与原型污染防护、schema 校验、前端公开白名单视图。
 *  设计目标：代码内不再散落可配置的外部网址与绝对路径字面量，改配置只改 JSON（或 userData 本地覆盖文件）。
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'runtime-config.json');
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function deepClone(v) {
  return JSON.parse(JSON.stringify(v));
}

/** 深合并纯对象（数组整体替换；忽略原型污染危险键） */
function deepMerge(base, override) {
  const out = isPlainObject(base) ? deepClone(base) : {};
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (isPlainObject(v)) out[k] = deepMerge(out[k], v);
    else out[k] = v === undefined ? out[k] : deepClone(v);
  }
  return out;
}

/** 递归替换字符串中的 ${ENV_NAME}（env 未提供该变量时保留原占位文本，避免把路径意外变空） */
function resolveEnvPlaceholders(value, env = process.env) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) =>
      env && env[name] !== undefined && env[name] !== null ? String(env[name]) : m);
  }
  if (Array.isArray(value)) return value.map(x => resolveEnvPlaceholders(x, env));
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!FORBIDDEN_KEYS.has(k)) out[k] = resolveEnvPlaceholders(v, env);
    }
    return out;
  }
  return value;
}

function isHttpUrlOrPlaceholder(s) {
  return typeof s === 'string' && (/^https?:\/\//i.test(s) || s.includes('${'));
}

function validateRuntimeConfig(cfg) {
  const issues = [];
  if (!isPlainObject(cfg)) return ['根节点必须为 JSON 对象'];
  for (const section of ['endpoints', 'update', 'signing', 'shells', 'uiExamples']) {
    if (!isPlainObject(cfg[section])) issues.push(`缺少配置节 ${section}`);
  }
  if (isPlainObject(cfg.endpoints)) {
    for (const k of ['githubApiBaseUrl', 'githubWebBaseUrl', 'ntfyDefaultBaseUrl', 'llmDefaultEndpoint', 'ollamaTagsUrl', 'ollamaOpenAiBaseUrl']) {
      if (!isHttpUrlOrPlaceholder(cfg.endpoints[k])) issues.push(`endpoints.${k} 必须是 http(s) URL 或含环境变量占位`);
    }
  }
  if (isPlainObject(cfg.update)) {
    const u = cfg.update;
    if (typeof u.owner !== 'string' || !u.owner.trim()) issues.push('update.owner 必须为非空字符串');
    if (typeof u.repo !== 'string' || !u.repo.trim()) issues.push('update.repo 必须为非空字符串');
    for (const k of ['apiTimeoutMs', 'downloadTimeoutMs', 'checksumTimeoutMs', 'maxRedirects']) {
      if (!Number.isFinite(Number(u[k])) || Number(u[k]) <= 0) issues.push(`update.${k} 必须为正数`);
    }
    if (typeof u.helperScriptRelativePath !== 'string' || !u.helperScriptRelativePath) issues.push('update.helperScriptRelativePath 必须为非空相对路径');
  }
  if (isPlainObject(cfg.signing)) {
    const s = cfg.signing;
    if (typeof s.certificateFile !== 'string') issues.push('signing.certificateFile 必须为字符串（路径）');
    if (typeof s.passwordEnv !== 'string') issues.push('signing.passwordEnv 必须为字符串（环境变量名）');
    if (s.passwordFile !== undefined && typeof s.passwordFile !== 'string') issues.push('signing.passwordFile 必须为字符串（路径）');
    if (s.enabled !== undefined && typeof s.enabled !== 'boolean') issues.push('signing.enabled 必须为布尔值');
    for (const k of ['digestAlgorithm', 'rfc3161TimestampServer']) {
      if (s[k] !== undefined && typeof s[k] !== 'string') issues.push(`signing.${k} 必须为字符串`);
    }
  }
  if (isPlainObject(cfg.shells)) {
    for (const k of ['windowsGitBash', 'windowsPowerShell', 'windowsPwsh', 'windowsCmd', 'posixBash', 'posixZsh', 'posixPwsh']) {
      const arr = cfg.shells[k];
      if (!Array.isArray(arr) || arr.some(x => typeof x !== 'string')) issues.push(`shells.${k} 必须为字符串数组`);
    }
  }
  return issues;
}

function loadRuntimeConfig({ configPath = DEFAULT_CONFIG_PATH, localOverridePath = null, env = process.env } = {}) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`无法读取运行时配置 JSON（${configPath}）：${e.message}`);
  }
  let merged = raw;
  if (localOverridePath && fs.existsSync(localOverridePath)) {
    try {
      const localRaw = JSON.parse(fs.readFileSync(localOverridePath, 'utf8'));
      if (!isPlainObject(localRaw)) throw new Error('本地覆盖配置根节点必须为 JSON 对象');
      const candidate = deepMerge(raw, localRaw);
      const localIssues = validateRuntimeConfig(resolveEnvPlaceholders(candidate, env));
      if (localIssues.length) throw new Error(localIssues.join('；'));
      merged = candidate;
    } catch (e) {
      /* [N208-B6B] 本地手滑改坏的 override 不卡死应用：改名保留 .corrupt-* 现场并告警，回退 base 配置继续启动（base 自身坏仍 fail-closed） */
      let backupPath = `${localOverridePath}.corrupt-${Date.now()}`;
      /* [N209-CR05] POSIX renameSync 会原子覆盖同名目标：同一毫秒内连续隔离坏 override 时必须递增后缀避让，绝不覆盖历史现场 */
      let collisionSeq = 0;
      while (fs.existsSync(backupPath) && collisionSeq < 10000) {
        collisionSeq += 1;
        backupPath = `${localOverridePath}.corrupt-${Date.now()}-${collisionSeq}`;
      }
      try { fs.renameSync(localOverridePath, backupPath); }
      catch {
        try { fs.copyFileSync(localOverridePath, backupPath); fs.unlinkSync(localOverridePath); } catch {}
      }
      try { console.warn(`[runtime-config] 本地覆盖配置无效已隔离为 ${backupPath}，回退主配置：${e.message}`); } catch {}
      merged = raw;
    }
  }
  const resolved = resolveEnvPlaceholders(merged, env);
  const issues = validateRuntimeConfig(resolved);
  if (issues.length) throw new Error('runtime-config 校验失败：' + issues.join('；'));
  return resolved;
}

let cachedDefault = null;
let cachedDefaultKey = null;
let configuredLocalOverridePath = null;

/** [UC-014] 配置默认本地覆盖文件路径（纯 Node，不依赖 electron；调用方传入最终 userData 目录）。调用即清缓存。 */
function configureRuntimeConfig({ userDataDir, localOverridePath } = {}) {
  configuredLocalOverridePath = localOverridePath || (userDataDir ? path.join(userDataDir, 'runtime-config.local.json') : null);
  clearRuntimeConfigCache();
  return configuredLocalOverridePath;
}

function getRuntimeConfig(opts = {}) {
  /* 显式传非空 localOverridePath：维持原按显式文件直接加载、不写默认缓存的行为 */
  if (opts.localOverridePath) return loadRuntimeConfig(opts);
  const effLocal = opts.localOverridePath !== undefined ? opts.localOverridePath : configuredLocalOverridePath;
  const key = JSON.stringify([opts.configPath || DEFAULT_CONFIG_PATH, effLocal || null]);
  if (cachedDefault && !opts.forceReload && cachedDefaultKey === key) return cachedDefault;
  const cfg = loadRuntimeConfig(Object.assign({}, opts, { localOverridePath: effLocal || null }));
  cachedDefault = cfg;
  cachedDefaultKey = key;
  return cfg;
}
function clearRuntimeConfigCache() { cachedDefault = null; cachedDefaultKey = null; }

/** 渲染进程可见的公开配置白名单（绝不包含 signing 证书路径或密码文件信息） */
function publicRuntimeView(cfg) {
  const c = cfg || getRuntimeConfig();
  const ghWeb = String(c.endpoints.githubWebBaseUrl || '').replace(/\/+$/, '');
  const uiExamples = deepClone(c.uiExamples || {});
  uiExamples.llmEndpoint = uiExamples.llmEndpoint || c.endpoints.llmDefaultEndpoint;
  uiExamples.ntfyUrl = uiExamples.ntfyUrl || c.endpoints.ntfyDefaultBaseUrl;
  return {
    endpoints: {
      llmDefaultEndpoint: c.endpoints.llmDefaultEndpoint,
      ntfyDefaultBaseUrl: c.endpoints.ntfyDefaultBaseUrl,
      githubWebBaseUrl: c.endpoints.githubWebBaseUrl,
    },
    updateRepoUrl: `${ghWeb}/${c.update.owner}/${c.update.repo}`,
    uiExamples,
    shellExamples: {
      windowsGitBash: Array.isArray(c.shells.windowsGitBash) ? c.shells.windowsGitBash.slice() : [],
    },
  };
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  deepMerge,
  deepClone,
  resolveEnvPlaceholders,
  validateRuntimeConfig,
  loadRuntimeConfig,
  getRuntimeConfig,
  configureRuntimeConfig,
  clearRuntimeConfigCache,
  publicRuntimeView,
};
