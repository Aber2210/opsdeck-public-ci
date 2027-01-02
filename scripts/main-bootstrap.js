/** [N67] 主进程启动引导（自 main.js 外移，行为等价）：
 *  i18n 字典加载/语言解析/翻译、userData 路径、data.json 初始化（版本闸门/损坏隔离/归一）、
 *  旧品牌目录迁移、防抖原子保存与审计日志。状态经 getDb()/setDb() 注入，环境经 app/dialog/__dirname 注入；
 *  日志/定时器/原子写可注入供单测。 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { coercePort, writeJsonAtomic, sanitizeDeep } = require('./util-lib.js');
const { normalizeService, normalizeProfile, normalizeWorkspace, normalizeFedProfile, isValidServiceId, uuid, mergeSettingsDefaults } = require('./normalize-lib.js');
const { normalizeAlert } = require('./alert-lib.js');

const DATA_VERSION = 9;

function mergeDefaultSettings(rawSettings) {
  return mergeSettingsDefaults(rawSettings, { normalizeLists: true });   /* [B10/SOL-111] 委托 normalize-lib 共享纯函数 */
}

function isPlainObj(v) { return !!(v && typeof v === 'object' && !Array.isArray(v)); }

/* [N208-B1] 终端启动加载归一：剔除空 path/非普通对象，非法或重复 id 重生成，name 缺省取路径 basename */
function normalizeLoadedTerminals(list) {
  if (!Array.isArray(list)) return [];
  const out = [], seen = new Set();
  for (const raw of list) {
    if (!isPlainObj(raw) || typeof raw.path !== 'string' || !raw.path.trim()) continue;
    const t = sanitizeDeep(raw);
    let id = (isValidServiceId(t.id) && !seen.has(t.id)) ? t.id : '';
    if (!id) { do { id = uuid(); } while (seen.has(id)); }
    seen.add(id);
    const name = (t.name !== undefined && t.name !== null && String(t.name).trim()) ? String(t.name) : path.basename(t.path);
    out.push(Object.assign({}, t, { id, name }));
  }
  return out;
}

function normalizeLoadedFedLeaseStats(raw) {
  if (!isPlainObj(raw)) return null;
  const byDomain = {};
  if (isPlainObj(raw.byDomain)) {
    for (const k of Object.keys(raw.byDomain)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const n = Number(raw.byDomain[k]);
      if (Number.isFinite(n)) byDomain[k] = n;
    }
  }
  return { conflicts: Number(raw.conflicts) || 0, firstAt: Number(raw.firstAt) || 0, lastAt: Number(raw.lastAt) || 0, byDomain };
}

function makeDefaultDb() {
  return { version: DATA_VERSION, services: [], terminals: [], settings: mergeDefaultSettings({}), lastRunning: [], profiles: [], workspaces: [], templates: [], history: [], pluginPins: {}, alertHistory: [], audit: [], fedProfiles: [], syncQueue: [], agentProposals: [] };
}

function createMainBootstrap(deps) {
  const {
    app, dialog, __dirname: appDir,
    getDb, setDb,
    onAudit,                                               /* [N126 R214] 审计旁路钩子（SIEM 转发，默认关闭） */
    logger = console,
    writeJsonAtomicFn = writeJsonAtomic,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = deps;
  let i18nCache = null;
  function loadI18n() {
    if (!i18nCache) { try { i18nCache = JSON.parse(fs.readFileSync(path.join(appDir, 'src', 'js', 'i18n-strings.json'), 'utf8')); } catch { i18nCache = {}; } }
    return i18nCache;
  }
  function resolvedLang() {
    const db = getDb();
    const l = (db.settings && db.settings.language) || 'system';
    if (l === 'system') return String(app.getLocale()).toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    return l === 'en' ? 'en' : 'zh-CN';
  }
  function t(key, params) {
    const d = loadI18n(), lang = resolvedLang();
    let s = (d[lang] && d[lang][key]) ?? (d['zh-CN'] && d['zh-CN'][key]);
    if (s == null) s = key;
    if (params) for (const k in params) s = String(s).split('{' + k + '}').join(String(params[k]));
    return s;
  }

  const dbFile = () => path.join(app.getPath('userData'), 'data.json');
  const iconsDir = () => path.join(app.getPath('userData'), 'icons');
  const logsDir = () => path.join(app.getPath('userData'), 'logs');
  const crashDir = () => path.join(app.getPath('userData'), 'crash-reports');
  const pluginsDir = () => path.join(app.getPath('userData'), 'plugins');
  const gitDir = () => path.join(app.getPath('userData'), 'git-config');
  const analysisDir = () => path.join(app.getPath('userData'), 'analysis');
  const rollbackFile = () => path.join(app.getPath('userData'), 'config-rollback.json');

  async function initStorage() {
    for (const d of [iconsDir(), logsDir(), crashDir(), pluginsDir(), analysisDir()]) await fsp.mkdir(d, { recursive: true }).catch(() => {});
    try {
      const parsed = JSON.parse(await fsp.readFile(dbFile(), 'utf-8'));
      /* [O-1/B-06] 版本闸门：高于当前版本的 data.json 含本版未知字段，静默归一化会丢弃未知字段并按 v9 覆写——
         备份隔离（与损坏隔离同语义）后以空库启动并显式告警，提示升级应用 */
      if (Number(parsed.version) > DATA_VERSION) {
        const bak = dbFile() + '.future-' + Date.now();
        await fsp.rename(dbFile(), bak).catch(() => {});
        logger.error('[LSM] data.json 版本', parsed.version, '高于当前支持', DATA_VERSION, '，已保留为', bak, '——请升级应用后再启动');
        try { dialog.showErrorBox('数据版本过高', `数据文件版本（v${parsed.version}）高于当前应用（v${DATA_VERSION}），已备份为 ${path.basename(bak)}，请升级应用。`); } catch {}
        { const cur = getDb && getDb(); if (cur && typeof cur === 'object') cur.settings = mergeDefaultSettings(cur.settings); }   /* [B04/SOL-018] 高版本回退默认 settings */
        return;
      }
      applyLoadedData(parsed);
      /* [N200 RA4] 成功读取合法 data.json 后滚动刷新 .bak（内容为上一份完整快照），供后续崩溃损坏恢复 */
      await fsp.copyFile(dbFile(), dbFile() + '.bak').catch(() => {});
    } catch (e) {
      /* [C-06/RA4] 损坏隔离与恢复：解析失败先把损坏文件改名保留供抢救，再优先尝试上一份滚动 .bak 恢复；
         有 .bak 则恢复数据并弹窗告知 .corrupt 与 .bak 来源，无有效 .bak 才回落默认 settings 且同样显式弹窗（不再静默空库）。
         首次运行 ENOENT（原文件不存在）属正常，不隔离不告警。 */
      if (!(e && e.code === 'ENOENT') && fs.existsSync(dbFile())) {
        let corruptBak = '';
        try {
          corruptBak = dbFile() + '.corrupt-' + Date.now();
          await fsp.rename(dbFile(), corruptBak).catch(() => {});
          logger.error('[LSM] data.json 解析失败，已保留为', corruptBak, '：', e.message);
        } catch {}
        let restored = false;
        try {
          const backupParsed = JSON.parse(await fsp.readFile(dbFile() + '.bak', 'utf-8'));
          if (backupParsed && typeof backupParsed === 'object' && !Array.isArray(backupParsed) && !(Number(backupParsed.version) > DATA_VERSION)) {
            applyLoadedData(backupParsed);
            restored = true;
          }
        } catch {}
        if (restored) {
          try { dialog.showErrorBox('数据文件已恢复备份', `data.json 损坏已保留为 ${path.basename(corruptBak)}，已自动从 data.json.bak 备份恢复数据，请核对最近修改。`); } catch {}
        } else {
          try { dialog.showErrorBox('数据文件损坏', `data.json 解析失败且无可恢复的 data.json.bak，损坏文件已保留为 ${path.basename(corruptBak) || 'data.json.corrupt-*'}，将以空数据启动；可尝试手动修复该备份。`); } catch {}
          { const cur = getDb && getDb(); if (cur && typeof cur === 'object') cur.settings = mergeDefaultSettings(cur.settings); }   /* [B04/SOL-018] 损坏回退默认 settings */
        }
      } else {
        { const cur = getDb && getDb(); if (cur && typeof cur === 'object') cur.settings = mergeDefaultSettings(cur.settings); }
      }
    }
  }

  function applyLoadedData(parsed) {
    const fls = normalizeLoadedFedLeaseStats(parsed.fedLeaseStats);
    setDb({
      version: DATA_VERSION,
      services: (Array.isArray(parsed.services) ? parsed.services : []).map(s => normalizeService(Object.assign({}, s))),
      terminals: normalizeLoadedTerminals(parsed.terminals),
      settings: mergeDefaultSettings(parsed.settings),
      lastRunning: Array.isArray(parsed.lastRunning) ? parsed.lastRunning : [],
      profiles: (Array.isArray(parsed.profiles) ? parsed.profiles : []).map(normalizeProfile),
      workspaces: (Array.isArray(parsed.workspaces) ? parsed.workspaces : []).map(normalizeWorkspace),
      templates: Array.isArray(parsed.templates) ? parsed.templates.filter(x => x && x.name) : [],
      history: Array.isArray(parsed.history) ? parsed.history.slice(-500) : [],
      pluginPins: (parsed.pluginPins && typeof parsed.pluginPins === 'object') ? parsed.pluginPins : {},
      alertHistory: Array.isArray(parsed.alertHistory) ? parsed.alertHistory.slice(0, 500) : [],
      audit: Array.isArray(parsed.audit) ? parsed.audit.slice(0, 1000) : [],
      fedProfiles: (Array.isArray(parsed.fedProfiles) ? parsed.fedProfiles : []).map(normalizeFedProfile),
      syncQueue: Array.isArray(parsed.syncQueue) ? parsed.syncQueue.slice(0, 4) : [],
      agentProposals: Array.isArray(parsed.agentProposals) ? parsed.agentProposals.slice(0, 20) : [],
      credEvents: Array.isArray(parsed.credEvents) ? parsed.credEvents.filter(x => isPlainObj(x)).map(x => sanitizeDeep(x)).slice(0, 50) : [],   /* [N208-B1] 凭据事件跨重启恢复（上限 50） */
      ...(fls ? { fedLeaseStats: fls } : {}),   /* [N208-B1] 联邦租约冲突统计恢复，绝不重置 firstAt */
      ...(parsed.configBase && typeof parsed.configBase === 'object' ? { configBase: parsed.configBase } : {}),   /* [N199] 三方合并基准跨重启保留 */
    });
    const db = getDb();
    db.settings.alerts = (Array.isArray(db.settings.alerts) ? db.settings.alerts : []).map(normalizeAlert);
    for (const k of Object.keys(db.pluginPins))                     /* v6 字符串钉扎 → v7 对象 */
      if (typeof db.pluginPins[k] === 'string') db.pluginPins[k] = { hash: db.pluginPins[k], pub: null };
    db.settings.metrics.port = coercePort(db.settings.metrics.port, 9927);
    db.settings.lan.port = coercePort(db.settings.lan.port, 9928);
    db.settings.api.port = coercePort(db.settings.api.port, 9929);
  }

  let saveTimer = null;
  /* [C-06] 原子写（tmp+rename）单源迁 util-lib（[F-13] 单飞链+唯一 tmp 名）；main.js 经 [E-07] 头部解构引入 */
  /* [品牌] OpsDeck 改名一次性迁移：新 userData 目录缺 data.json 时，从旧目录无损搬迁（改名不丢数据） */
  function migrateLegacyUserData() {
    try {
      const cur = app.getPath('userData');
      fs.mkdirSync(cur, { recursive: true });
      if (fs.existsSync(path.join(cur, 'data.json'))) return;
      const appData = app.getPath('appData');
      for (const legacy of ['local-service-manager', 'Local Service Manager']) {
        const dir = path.join(appData, legacy);
        if (!fs.existsSync(path.join(dir, 'data.json'))) continue;
        for (const f of ['data.json', 'vault.lsm', 'cred-state.json'])
          if (fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(cur, f));
        /* [O-9] 补齐迁移清单：plugins/（已装插件）、crash-reports/（崩溃报告）、market-cache/（离线安装缓存）
           原缺失导致更名迁移后插件与 PIN 锁定状态、崩溃历史、离线安装能力全部丢失 */
        for (const d of ['logs', 'icons', 'analysis', 'plugins', 'crash-reports', 'market-cache'])
          if (fs.existsSync(path.join(dir, d))) fs.cpSync(path.join(dir, d), path.join(cur, d), { recursive: true });
        logger.warn('[LSM] 已从旧目录迁移用户数据：', legacy, '→', cur);
        break;
      }
    } catch (e) { logger.warn('[LSM] 旧数据迁移失败（不影响启动）：', e.message); }
  }

  /* [N208-B1] 写失败不再吞错：saveDb(true) 返回的 Promise 会 reject 供调用方 fail-closed 捕获；
     同时预先挂 p.catch 日志处理——即使调用方裸调 saveDb(true) 不接管返回值也不会触发 Node unhandledRejection */
  const logSaveError = e => { try { logger.error('[LSM] 保存失败:', e); } catch {} };
  function saveDb(immediate = false) {
    clearTimeoutFn(saveTimer);
    const write = () => fsp.copyFile(dbFile(), dbFile() + '.bak').catch(() => {})   /* [N200 RA4] 覆盖前先快照上一份完整 data.json（原子写保证主文件始终完整） */
      .then(() => writeJsonAtomicFn(dbFile(), JSON.stringify(getDb(), null, 2)));
    if (immediate) {
      const p = write();
      p.catch(logSaveError);
      return p;   /* [F-23] immediate 返回 promise（含写盘失败拒绝） */
    }
    saveTimer = setTimeoutFn(() => { const p = write(); p.catch(logSaveError); return p; }, 150);
  }
  /* [N208-B1] 供数据目录切换等场景把当前内存库原子写入目标目录：失败 reject、不碰源目录 .bak、不改内存 */
  function writeDbToDir(targetDir) {
    if (!targetDir || typeof targetDir !== 'string') return Promise.reject(new Error('invalid targetDir'));
    const file = path.join(targetDir, 'data.json');
    const p = fsp.mkdir(targetDir, { recursive: true }).then(() => writeJsonAtomicFn(file, JSON.stringify(getDb(), null, 2)));
    p.catch(logSaveError);
    return p;
  }
  saveDb.userDataDir = () => app.getPath('userData');   /* 供 data-sync-service 定位 userData（main.js 传入同一 saveDb 引用） */
  /* ==================== 审计日志（v7） ==================== */
  function auditLog(action, detail) {
    const db = getDb();
    db.audit = db.audit || [];
    const entry = { ts: Date.now(), actor: 'local', action: String(action).slice(0, 40), detail: String(detail ?? '').slice(0, 200) };
    db.audit.unshift(entry);
    if (db.audit.length > 1000) db.audit.length = 1000;
    saveDb();
    if (typeof onAudit === 'function') { try { onAudit({ ...entry }); } catch {} }   /* [N126 R214] SIEM 旁路（失败不影响审计落盘） */
  }

  return {
    DATA_VERSION, defaultDb: makeDefaultDb(),
    loadI18n, resolvedLang, t,
    iconsDir, logsDir, crashDir, pluginsDir, gitDir, analysisDir, rollbackFile,
    initStorage, migrateLegacyUserData, applyLoadedData, saveDb, writeDbToDir, auditLog,
  };
}

module.exports = { createMainBootstrap, DATA_VERSION };
