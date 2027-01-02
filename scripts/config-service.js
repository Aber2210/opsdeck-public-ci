/** [N45] Git 配置变更流 / 配置服务客户端领域服务（自 main.js 迁出）：
 *  Git 远端/预览/应用/回滚/推送/PR 列表、PR 摘要、schema 版本、冲突检测、配置服务 HTTP 客户端与提案/评论转发。
 *  状态与主进程能力经 deps 注入：getDb()、saveDb()、uuid()、hasCycle()、t()、auditLog()、
 *  outboundOk()、resolveEnvValue()、maskedDb()、gitDir()、rollbackFile()、runCapture()、whichSync()、vault；
 *  IPC 注册已迁入本文件 registerIpc（main.js 调用 configSvc.registerIpc(ipcHandle)）。 */   /* [B11/SOL-127] */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { sanitizeDeep, readBodyCapped, writeJsonAtomic } = require('./util-lib.js');
const { normalizeService, normalizeProfile, isValidServiceId } = require('./normalize-lib.js');
const { serviceDiff, detectConflicts: detectConflictsLib, pathSet, pathGet, normalizeBaseArray } = require('./config-diff-lib.js');
const { validateRemoteServices: validateRemoteServicesLib, secretWarnings: secretWarningsLib, buildPushSummary } = require('./config-service-lib.js');   /* [N65] 纯函数单源 */
const { SUPPORTED_SCHEMA, schemaNoteKey } = require('./config-schema-lib.js');   /* [N112 R116] 独立 schema 文件单一来源 */
const { computeImpact } = require('./impact-lib.js');   /* [N113 R274] 提案影响提示（dependents/健康缺失） */
const { isDeepStrictEqual } = require('node:util');
const crypto = require('node:crypto');

/* [N25] 配置服务响应体上限（2MB；服务端均为小 JSON，/api/config 可能较大） */
const CFG_SVC_MAX_BYTES = 2 * 1024 * 1024;
const MAX_GIT_OUT = 1024 * 1024;   /* [UC-038] git stdout/stderr 单路上限 1MiB，超限截断防远端大输出撑爆内存 */
const GIT_TRUNC_MARK = '\n...[truncated]';

/* [UC-002] git 分支/远端 URL 白名单校验：纯函数，合法返回规范化字符串，非法返回 null */
function validateGitBranch(b) {
  if (b == null || b === '') return 'main';
  if (typeof b !== 'string') return null;
  const s = b.trim();
  if (!s) return 'main';
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(s)) return null;
  if (s.includes('..') || s.includes('@{') || s.includes('//')) return null;
  if (s.endsWith('/') || s.endsWith('.') || s.endsWith('.lock')) return null;
  if (s.split('/').some(seg => !seg || seg.startsWith('.') || seg.endsWith('.lock'))) return null;
  return s;
}
function validateGitRemoteUrl(u) {
  if (typeof u !== 'string' || !u || u.startsWith('-')) return null;
  if (/\s/.test(u) || /[\x00-\x1f\x7f]/.test(u)) return null;
  if (/^(https?|ssh|git|file):\/\/[^/]+.*/i.test(u)) return u;
  if (/^file:\/\/\/.+/i.test(u)) return u;
  if (/^[^@\s/:]+@[^:\s/]+:.+/.test(u)) return u;   /* scp 风格 user@host:path */
  if (u.startsWith('/') || /^[A-Za-z]:[\\/]/.test(u)) return u;   /* 本地 bare 仓库绝对路径（不以 - 开头、无空白） */
  return null;
}

/* [UC-037] 非交互 noop askpass：凭据询问立即 exit 1，绝不指向 Electron GUI 可执行文件 */
let askpassPathCache = null;
function ensureNoopAskpass() {
  if (askpassPathCache && fs.existsSync(askpassPathCache)) return askpassPathCache;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-askpass-'));
  const p = path.join(dir, process.platform === 'win32' ? 'askpass.cmd' : 'askpass.sh');
  if (process.platform === 'win32') fs.writeFileSync(p, '@echo off\r\nexit /b 1\r\n', 'utf8');
  else { fs.writeFileSync(p, '#!/bin/sh\nexit 1\n', 'utf8'); fs.chmodSync(p, 0o755); }
  askpassPathCache = p;
  return p;
}

/* [N208-B5/M-P1-10] 删除服务后清理悬挂引用；返回修改前引用快照供 rollback 对称恢复 */
function cleanupRemovedServiceRefs(db, removedId) {
  const out = { services: {}, profiles: {}, lastRunning: undefined };
  if (!db || removedId == null) return out;
  for (const s of (Array.isArray(db.services) ? db.services : [])) {
    if (s && Array.isArray(s.dependsOn) && s.dependsOn.includes(removedId)) {
      if (!Object.prototype.hasOwnProperty.call(out.services, s.id)) out.services[s.id] = s.dependsOn.slice();
      s.dependsOn = s.dependsOn.filter(x => x !== removedId);
    }
  }
  for (const p of (Array.isArray(db.profiles) ? db.profiles : [])) {
    if (p && Array.isArray(p.serviceIds) && p.serviceIds.includes(removedId)) {
      if (!Object.prototype.hasOwnProperty.call(out.profiles, p.id)) out.profiles[p.id] = p.serviceIds.slice();
      p.serviceIds = p.serviceIds.filter(x => x !== removedId);
    }
  }
  if (Array.isArray(db.lastRunning) && db.lastRunning.includes(removedId)) {
    out.lastRunning = db.lastRunning.slice();
    db.lastRunning = db.lastRunning.filter(x => x !== removedId);
  }
  return out;
}
function mergeRefBackup(snap, part) {
  if (!part) return;
  const hasS = Object.keys(part.services || {}).length > 0, hasP = Object.keys(part.profiles || {}).length > 0, hasL = Array.isArray(part.lastRunning);
  if (!hasS && !hasP && !hasL) return;
  if (!snap.refBefore) snap.refBefore = { services: {}, profiles: {} };
  for (const [id, arr] of Object.entries(part.services || {})) if (!Object.prototype.hasOwnProperty.call(snap.refBefore.services, id)) snap.refBefore.services[id] = arr.slice();
  for (const [id, arr] of Object.entries(part.profiles || {})) if (!Object.prototype.hasOwnProperty.call(snap.refBefore.profiles, id)) snap.refBefore.profiles[id] = arr.slice();
  if (hasL && !Array.isArray(snap.refBefore.lastRunning)) snap.refBefore.lastRunning = part.lastRunning.slice();
}
function restoreRefBackup(db, refBefore) {
  if (!refBefore || typeof refBefore !== 'object') return;
  for (const [id, arr] of Object.entries(refBefore.services || {})) {
    const s = (db.services || []).find(x => x && x.id === id);
    if (s && Array.isArray(arr)) s.dependsOn = arr.slice();
  }
  for (const [id, arr] of Object.entries(refBefore.profiles || {})) {
    const p = (db.profiles || []).find(x => x && x.id === id);
    if (p && Array.isArray(arr)) p.serviceIds = arr.slice();
  }
  if (Array.isArray(refBefore.lastRunning)) db.lastRunning = refBefore.lastRunning.slice();
}

function createConfigService(deps) {
  const {
    getDb, saveDb, uuid, hasCycle, t, auditLog, outboundOk, resolveEnvValue,
    maskedDb, gitDir, rollbackFile, runCapture, whichSync, vault,
    fetchFn = (...a) => fetch(...a),
    spawnFn = spawn,
    homedir = () => os.homedir(),
    gitTimeoutMs = 60000,
    enqueueSync = null,   /* [UC-039] 可选注入：推送网络/5xx 失败入同步重试队列 */
    stopServiceById = null, running = null,   /* [N208-B5/M-P1-10] 可选：remove 服务时停止运行实例 */
  } = deps;

  /* [B03/SOL-034/088] git 子进程边界：stdin ignore、GIT_TERMINAL_PROMPT=0、禁用交互 credential.helper、
     PAT 经 GIT_CONFIG_* 环境注入 http.<origin>/.extraHeader（不进 argv、不落 .git/config、每次执行取最新 token），
     超时 kill、同目录 Promise 链互斥、stdout/stderr 回显强制脱敏。 */
  let lastPreviewSchemaVersion = null;
  let applyBusy = false;   /* [UC-030] configApplySet / configRollback 互斥锁（try/finally 释放） */
  let pushBusy = false;    /* [N208-B5] configPushNow 互斥锁：不与 apply 抢 applyBusy，保持 UC-036 apply 经 withGitQueue 串行 */
  const gitQueues = new Map();
  const redactGit = (s, secrets) => {
    let out = String(s ?? '');
    for (const sec of secrets) {
      if (typeof sec === 'string' && sec.length >= 3) out = out.split(sec).join('***');
    }
    return out;
  };
  function runGitNow(args, cwd) {
    return new Promise(resolve => {
      let out = '', err = '', outCut = false, errCut = false, done = false, c = null, timedOut = false;
      const secrets = [];
      const timeoutMs = Number(gitTimeoutMs) > 0 ? Number(gitTimeoutMs) : (Number(process.env.LSM_GIT_TIMEOUT_MS) > 0 ? Number(process.env.LSM_GIT_TIMEOUT_MS) : 60000);
      const finish = (obj) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(killGrace);
        resolve({ code: obj.code, out: redactGit(obj.out, secrets), err: redactGit(obj.err, secrets), ...(obj.timeout ? { timeout: true } : {}) });
      };
      let killGrace = null;
      const timer = setTimeout(() => {
        timedOut = true;
        try { if (c && typeof c.kill === 'function') c.kill('SIGKILL'); } catch {}
        /* 等子进程实际退出(close)后再释放同目录互斥锁，避免 dying git 与下一任务抢 .git/*.lock；2s 兜底防僵死 */
        killGrace = setTimeout(() => finish({ code: -1, out, err: (err + `\ngit timeout after ${timeoutMs}ms`).trim(), timeout: true }), 2000);
        if (killGrace && typeof killGrace.unref === 'function') killGrace.unref();
      }, timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();

      try {
        const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
        try { env.GIT_ASKPASS = ensureNoopAskpass(); } catch { delete env.GIT_ASKPASS; }
        delete env.SSH_ASKPASS;
        delete env.GIT_CONFIG_PARAMETERS;
        const cfgEntries = [['credential.helper', '']];   /* 空值重置 credential.helper，防 GCM 弹窗挂起 */
        const cr = (getDb().settings || {}).configRepo || {};
        const cleanUrl = gitRemoteUrl();
        const tok = cr.token ? String(resolveEnvValue(cr.token) || '') : '';
        if (tok && cleanUrl && /^https?:/.test(cleanUrl)) {
          try {
            const origin = new URL(cleanUrl).origin;
            const basic = Buffer.from('x-access-token:' + tok).toString('base64');
            cfgEntries.push([`http.${origin}/.extraHeader`, 'Authorization: Basic ' + basic]);
            secrets.push(tok, basic, encodeURIComponent(tok), 'x-access-token:' + tok);
          } catch {}
        }
        const baseIdx = /^\d+$/.test(String(process.env.GIT_CONFIG_COUNT || '')) ? Number(process.env.GIT_CONFIG_COUNT) : 0;
        cfgEntries.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${baseIdx + i}`] = k; env[`GIT_CONFIG_VALUE_${baseIdx + i}`] = v; });
        env.GIT_CONFIG_COUNT = String(baseIdx + cfgEntries.length);

        c = spawnFn('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
        if (c.stdin && typeof c.stdin.end === 'function') { try { c.stdin.end(); } catch {} }
        if (c.stdout && typeof c.stdout.on === 'function') c.stdout.on('data', d => {
          if (outCut) return;
          out += d.toString('utf8');
          if (out.length > MAX_GIT_OUT) { out = out.slice(0, MAX_GIT_OUT) + GIT_TRUNC_MARK; outCut = true; }
        });
        if (c.stderr && typeof c.stderr.on === 'function') c.stderr.on('data', d => {
          if (errCut) return;
          err += d.toString('utf8');
          if (err.length > MAX_GIT_OUT) { err = err.slice(0, MAX_GIT_OUT) + GIT_TRUNC_MARK; errCut = true; }
        });
        if (typeof c.once === 'function') {
          c.once('error', e => { if (timedOut) return; finish({ code: -1, out, err: err + String(e && e.message || e) }); });
          c.once('close', code => {
            if (timedOut) return finish({ code: -1, out, err: (err + `\ngit timeout after ${timeoutMs}ms`).trim(), timeout: true });
            finish({ code: code == null ? -1 : code, out, err });
          });
        }
      } catch (e) { finish({ code: -1, out, err: String(e.message || e) }); }
    });
  }
  /* [UC-036] 同目录 Promise 队列统一入口：工作区多步写删+git 事务可整体入队；块内只能调 runGitNow 防自死锁 */
  function withGitQueue(cwd, taskFn) {
    const key = path.resolve(String(cwd || '.'));
    const prev = gitQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => taskFn());
    gitQueues.set(key, next.catch(() => {}));
    return next;
  }
  function runGit(args, cwd) {
    return withGitQueue(cwd, () => runGitNow(args, cwd));
  }
  function gitRemoteUrl() {
    const db = getDb();
    const c = db.settings.configRepo || {};
    const url = String(c.url || '').trim();
    if (!url) return null;
    return url;   /* [B03/SOL-034] 不拼 PAT；凭据走每次执行的临时 env header，.git/config 保持干净 */
  }
  async function scrubStoredRemoteUrl(dir, cleanUrl) {
    /* 升级前旧 clone 的 .git/config 可能已写入带旧 token 的 URL：检测到有内嵌凭据时改回干净 URL */
    try {
      const cfgPath = path.join(dir, '.git', 'config');
      if (!fs.existsSync(cfgPath)) return;
      const txt = fs.readFileSync(cfgPath, 'utf8');
      if (/x-access-token:/.test(txt) || txt.split('://').slice(1).some(seg => seg.split('/')[0].includes('@'))) await runGit(['remote', 'set-url', 'origin', cleanUrl], dir);
    } catch {}
  }
  async function gitEnsureRemote() {
    const db = getDb();
    const url = gitRemoteUrl();
    if (!url) return { ok: false, error: t('cf.errUrl') };
    const cleanUrl = validateGitRemoteUrl(url);
    if (!cleanUrl) return { ok: false, error: t('cf.errUrl') };
    const branch = validateGitBranch(db.settings.configRepo && db.settings.configRepo.branch);
    if (!branch) return { ok: false, error: 'invalid git branch' };
    const dir = gitDir();
    if (!fs.existsSync(path.join(dir, '.git'))) {
      fs.rmSync(dir, { recursive: true, force: true });
      const r = await runGit([ '-c', 'protocol.ext.allow=never', 'clone', '--depth', '1', '-b', branch, '--', cleanUrl, dir], homedir());
      if (r.code !== 0) return { ok: false, error: (r.err || r.out).trim().slice(0, 300) };
      await scrubStoredRemoteUrl(dir, cleanUrl);
    } else {
      await scrubStoredRemoteUrl(dir, cleanUrl);
      const r = await runGit(['fetch', 'origin', branch], dir);
      if (r.code !== 0) return { ok: false, error: (r.err || r.out).trim().slice(0, 300) };
    }
    return { ok: true, branch, dir };
  }
  async function gitShowFile(dir, branch, file) {
    const b = validateGitBranch(branch);
    if (!b) return null;
    const r = await runGit(['show', `origin/${b}:${file}`], dir);
    if (r.code !== 0) return null;
    try { return JSON.parse(r.out); } catch { return null; }
  }
  async function gitListTemplates(dir, branch) {
    const b = validateGitBranch(branch);
    if (!b) return [];
    const r = await runGit(['ls-tree', '--name-only', `origin/${b}`, 'templates/'], dir);
    if (r.code !== 0) return [];
    const out = [];
    for (const f of r.out.split('\n').map(s => s.trim()).filter(x => x.endsWith('.json'))) {
      const c = await runGit(['show', `origin/${b}:${f}`], dir);
      if (c.code === 0) { try { out.push(JSON.parse(c.out)); } catch {} }
    }
    return out;
  }
  function validateRemoteServices(remotes) { return validateRemoteServicesLib(remotes, t); }
  function secretWarnings(remotes) { return secretWarningsLib(remotes, vault, t); }
  function detectConflicts(local, remote, extBase) {
    const db = getDb();
    return detectConflictsLib(local, remote, extBase, db.configBase && db.configBase.services);
  }
  function buildPreview(remoteData, extBase) {
    const db = getDb();
    const remotes = (remoteData.services || []).map(s => normalizeService(Object.assign({}, s)));
    const rProf = (remoteData.profiles || []).map(normalizeProfile);
    const rt = remoteData.templates || [];
    const byId = new Map(db.services.map(s => [s.id, s]));
    const services = [];
    for (const r of remotes) {
      const l = byId.get(r.id);
      if (!l) services.push({ op: 'add', id: r.id, name: r.name, fields: [] });
      else {
        const fields = [];
        serviceDiff(l, r, fields);
        const conflict = detectConflicts(l, r, extBase);
        if (fields.length) services.push({ op: 'modify', id: r.id, name: r.name, fields, conflict });
      }
    }
    for (const [id, l] of byId) if (!remotes.some(r => r.id === id)) services.push({ op: 'remove', id, name: l.name, fields: [] });
    const profiles = [];
    const rpm = new Map(rProf.map(p => [p.id, p]));
    for (const p of rProf) {
      const localP = db.profiles.find(x => x.id === p.id);
      if (!localP) { profiles.push({ op: 'add', id: p.id, name: p.name }); continue; }
      /* [UC-030] profile 内容变化纳入 modify 预览，使回滚冲突守卫对 profile 变更同样生效（双侧归一比较避免默认字段误判） */
      const nl = normalizeProfile(localP), np = normalizeProfile(p);
      const pFields = Object.keys(np).filter(k => !isDeepStrictEqual(nl[k], np[k]));
      if (pFields.length) profiles.push({ op: 'modify', id: p.id, name: p.name, fields: pFields });
    }
    for (const p of db.profiles) if (!rpm.has(p.id)) profiles.push({ op: 'remove', id: p.id, name: p.name });
    const templates = [];
    const localTpls = Array.isArray(db.templates) ? db.templates : [];
    const stripTid = o => { const c = {}; for (const k of Object.keys(o || {})) if (k !== 'id') c[k] = o[k]; return c; };
    const matchedLocal = new Set();
    for (const tp of rt) {
      if (!tp || !tp.name) continue;
      const tid = tp.id || tp.name;
      const localT = localTpls.find(x => x && x.id === tid) || localTpls.find(x => x && x.name === tp.name);
      if (!localT) { templates.push({ op: 'add', id: tid, name: tp.name }); continue; }
      matchedLocal.add(localT);
      const nl = stripTid(localT), nr = stripTid(tp);
      const tFields = [...new Set([...Object.keys(nl), ...Object.keys(nr)])].filter(k => !isDeepStrictEqual(nl[k], nr[k]));
      if (tFields.length) templates.push({ op: 'modify', id: localT.id || tid, name: tp.name, fields: tFields });
    }
    for (const tpl of localTpls) {
      if (!tpl || matchedLocal.has(tpl)) continue;
      const foundInRt = rt.some(tp => tp && tp.name && ((tpl.id && (tp.id || tp.name) === tpl.id) || tp.name === tpl.name));
      if (!foundInRt) templates.push({ op: 'remove', id: tpl.id || tpl.name, name: tpl.name });
    }
    const sv = Number(remoteData.schemaVersion) || 1;
    lastPreviewSchemaVersion = sv;   /* [B03/SOL-010] 记录最近一次预览远端 schemaVersion 供 apply 兜底拦截 */
    const note = schemaNoteKey(sv, SUPPORTED_SCHEMA);
    return { ok: true, services, profiles, templates, schemaVersion: sv,
      schemaNote: note ? t(note.key, note.params) : null,
      issues: validateRemoteServices(remotes), secretWarnings: secretWarnings(remotes),
      impact: computeImpact(db.services, remotes),
      remote: { services: remotes, profiles: rProf, templates: rt } };
  }
  async function configPreview() {
    const g = await gitEnsureRemote();
    if (!g.ok) return g;
    const rs = await gitShowFile(g.dir, g.branch, 'services.json');
    const rp = await gitShowFile(g.dir, g.branch, 'profiles.json');
    const rt = await gitListTemplates(g.dir, g.branch);
    const schema = await gitShowFile(g.dir, g.branch, 'lsm-schema.json');
    const out = buildPreview({
      services: (rs && Array.isArray(rs.services) ? rs.services : (Array.isArray(rs) ? rs : [])),
      profiles: (Array.isArray(rp) ? rp : (rs && Array.isArray(rs.profiles) ? rs.profiles : [])),
      templates: rt,
      schemaVersion: schema && schema.version,
    });
    return out;
  }
  function cfgSvcBase() { const db = getDb(); return String((db.settings.configService || {}).url || '').trim().replace(/\/+$/, ''); }
  function cfgSvcHeaders() { const db = getDb(); const tk = resolveEnvValue((db.settings.configService || {}).token || ''); return tk ? { Authorization: 'Bearer ' + tk } : {}; }   /* [S-11 深化] */
  /* 配置服务请求统一出口：与其余外呼一致先过 outboundOk；禁止自动跟随重定向（每跳不校验）；
     统一超时/调用方合并 Authorization 头。注意 outboundOk 走 assertSafeUrl 默认拦截私网/回环（受 ssrf.allowPrivate 控制），但仍需配合 safeFetch 连接期 DNS 锁定，不可单独用 outboundOk 后直接调全局 fetch。 */
  async function cfgSvcFetch(pathname, opts = {}) {
    const base = cfgSvcBase();
    if (!base || !outboundOk(base)) throw new Error(t('cfgsv.errUrl'));
    const { timeout = 10000, headers, ...init } = opts;
    const res = await fetchFn(base + pathname, Object.assign({ redirect: 'error', signal: AbortSignal.timeout(timeout) }, init,
      { headers: Object.assign({}, cfgSvcHeaders(), headers || {}) }));
    let text;
    try { text = await readBodyCapped(res, CFG_SVC_MAX_BYTES); }
    catch (e) { if (e && e.code === 'BODY_TOO_LARGE') throw new Error(t('cfgsv.errLarge')); throw e; }
    const h = new globalThis.Headers(res.headers); h.delete('content-encoding'); h.delete('content-length'); h.delete('transfer-encoding');
    return new globalThis.Response([204, 205, 304].includes(res.status) ? null : text, { status: res.status, statusText: res.statusText, headers: h });
  }
  async function cfgSvcTest() {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch('/api/me', { timeout: 8000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      return { ok: true, user: j.user, role: j.role };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function cfgSvcPreview() {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    let j;
    try {
      const r = await cfgSvcFetch('/api/config', { timeout: 10000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      j = await r.json();
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
    if (!j || !j.config) return { ok: false, error: t('cf.vNoPath') };
    let extBase = null;
    try {
      const br = await cfgSvcFetch('/api/base', { timeout: 6000 });
      if (br.ok) {
        const bj = await br.json();
        extBase = bj.base ? normalizeBaseArray(bj.base.services) : null;   /* 【D4】数组→map，否则 detectConflicts 恒取不到 */
      }
    } catch (e2) { console.warn('[LSM] cfgsvc base 拉取失败:', (e2 && e2.message) || e2); }
    const out = buildPreview(j.config, extBase);
    out.source = 'svc';
    return out;
  }
  async function cfgsvcPushNow(arg) {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    const mutationId = (typeof arg === 'string' && arg.trim()) ? arg.trim()
      : (arg && typeof arg.mutationId === 'string' && arg.mutationId.trim()) ? arg.mutationId.trim()
      : crypto.randomUUID();   /* [UC-016/UC-039] 每次逻辑推送一个幂等键，重试沿用同一 mutationId */
    const masked = maskedDb();
    const body = JSON.stringify({ schemaVersion: SUPPORTED_SCHEMA, services: masked.services, terminals: masked.terminals, profiles: masked.profiles, templates: masked.templates, clientMutationId: mutationId });
    try {
      const r = await cfgSvcFetch('/api/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, timeout: 15000 });
      const text = await r.text();
      let j = null; try { j = JSON.parse(text); } catch {}
      if (!r.ok) {
        if (r.status >= 500 && typeof enqueueSync === 'function') enqueueSync('cfgsvc', 'HTTP ' + r.status, 'push', { mutationId });   /* 4xx 业务拒绝不入队 */
        return { ok: false, error: 'HTTP ' + r.status };
      }
      const isApplied = !!(j && (j.applied === true || j.status === 'applied'));
      if (isApplied) {
        auditLog('cfgsvc.push', `services=${masked.services.length} applied`);
        snapshotConfigBase();
        return { ok: true, applied: true };
      }
      /* 配置中心 PUT /api/config 默认仅创建待审批提案（含旧服务端仅回 {ok,id}），绝不误推本地 configBase */
      const proposalId = (j && (j.id || (j.proposal && j.proposal.id))) || null;
      auditLog('cfgsvc.propose', `#${proposalId || ''} services=${masked.services.length} pending`);
      return { ok: true, pending: true, proposalId };
    } catch (e) {
      const msg = String(e.message || e);
      if (typeof enqueueSync === 'function') enqueueSync('cfgsvc', msg, 'push', { mutationId });
      return { ok: false, error: msg };
    }
  }
  async function cfgSvcPropose(pRaw) {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    const pt = sanitizeDeep(pRaw) || {};
    const tags = (Array.isArray(pt.tags) ? pt.tags : String(pt.tags || '').split(',')).map(x => String(x).trim()).filter(Boolean).slice(0, 5);
    const masked = maskedDb();
    const body = JSON.stringify(Object.assign({ schemaVersion: SUPPORTED_SCHEMA, services: masked.services, terminals: masked.terminals, profiles: masked.profiles, templates: masked.templates }, tags.length ? { tags } : {}));
    try {
      const r = await cfgSvcFetch('/api/proposal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, timeout: 15000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      auditLog('cfgsvc.propose', `#${j.id}`);
      return { ok: true, id: j.id };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function cfgSvcProposals() {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch('/api/proposals', { timeout: 8000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      return { ok: true, proposals: (await r.json()).proposals || [] };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function cfgSvcDecide(pRaw) {
    const p = sanitizeDeep(pRaw) || {};
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(String(p.id || ''))}/${p.approve ? 'approve' : 'reject'}`, { method: 'POST', timeout: 10000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      auditLog('cfgsvc.decide', `#${p.id} ${p.approve ? 'approve' : 'reject'}`);
      return { ok: true };
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcHistory() {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch('/api/history', { timeout: 8000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      return { ok: true, history: (await r.json()).history || [] };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function cfgSvcProposalDetail(pRaw) {
    const id = String((sanitizeDeep(pRaw) || {}).id || '');
    if (!cfgSvcBase() || !id) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(id)}`, { timeout: 8000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      return { ok: true, proposal: (j && j.proposal) ? j.proposal : j };   /* [N113] 解包服务端 {ok,proposal}，兼容裸对象 */
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcComment(pRaw) {
    const p = sanitizeDeep(pRaw) || {};
    const id = String(p.id || '');
    if (!cfgSvcBase() || !id) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(id)}/comment`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: String(p.text || '').slice(0, 500), replyTo: p.replyTo == null ? null : +p.replyTo }), timeout: 8000 });
      return await r.json();
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcCommentEdit(pRaw) {     /* [v14.3] 评论编辑（own-only 由服务端裁决） */
    const p = sanitizeDeep(pRaw) || {};
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(String(p.id || ''))}/comment/${+p.idx}/edit`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: String(p.text || '').slice(0, 500) }), timeout: 8000 });
      return await r.json();
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcCommentDelete(pRaw) {   /* [v14.3] 评论删除 */
    const p = sanitizeDeep(pRaw) || {};
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(String(p.id || ''))}/comment/${+p.idx}`,
        { method: 'DELETE', timeout: 8000 });
      return await r.json();
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcPullAt(pRaw) {    /* 历史回放：拉取某时点配置做预览 */
    const ts = (sanitizeDeep(pRaw) || {}).ts;
    if (!cfgSvcBase() || !ts) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/config?at=${encodeURIComponent(ts)}`, { timeout: 10000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      if (!j || !j.config) return { ok: false, error: t('cf.vNoPath') };
      let extBase = null;
      try {
        const br = await cfgSvcFetch('/api/base', { timeout: 6000 });
        if (br.ok) { const bj = await br.json(); extBase = normalizeBaseArray(bj && bj.base && bj.base.services); }
      } catch (e3) { console.warn('[LSM] cfgsvc base 拉取失败:', (e3 && e3.message) || e3); }
      const out = buildPreview(j.config, extBase);
      out.source = 'svc';
      return out;
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  function snapshotConfigBase() {
    const db = getDb();
    db.configBase = {
      ts: Date.now(),
      services: Object.fromEntries(db.services.map(s => [s.id, JSON.parse(JSON.stringify(s))])),
      profiles: Object.fromEntries(db.profiles.map(x => [x.id, JSON.parse(JSON.stringify(x))])),
    };
    saveDb();
  }
  async function configApplySet(p) {
    if (applyBusy) return { ok: false, error: 'config apply already in progress' };   /* [UC-030] 互斥防并发重复 id/交错落盘 */
    applyBusy = true;
    try { return await configApplySetInner(p); }
    finally { applyBusy = false; }
  }
  async function configApplySetInner(p) {
    const db = getDb();
    const cloneJson = v => JSON.parse(JSON.stringify(v));
    const preview = (p || {}).preview || {};
    /* [B03/SOL-010] 远端 schema 高于支持版本硬阻断（在 git fetch / 写库 / 改版本标记之前），防 TOCTOU 重放旧预览 */
    const rawSv = preview.schemaVersion != null ? Number(preview.schemaVersion) : (lastPreviewSchemaVersion != null ? Number(lastPreviewSchemaVersion) : 1);
    const effSv = Number.isFinite(rawSv) && rawSv > 0 ? rawSv : 1;
    if (effSv > SUPPORTED_SCHEMA) return { ok: false, error: t('cf.schemaNewer', { v: effSv }) };
    const source = (p || {}).source || 'git';
    let g = null;
    /* [UC-031] 预览后重新读取最新远端快照构建变更集；远端确无可解析快照时回退 preview 以兼容离线/历史调用 */
    let freshChanges = null;
    if (source !== 'svc') {
      g = await gitEnsureRemote();
      if (!g.ok) return g;
      const rsF = await gitShowFile(g.dir, g.branch, 'services.json');
      const rpF = await gitShowFile(g.dir, g.branch, 'profiles.json');
      if (rsF !== null || rpF !== null) {
        const rtF = await gitListTemplates(g.dir, g.branch);
        const schemaF = await gitShowFile(g.dir, g.branch, 'lsm-schema.json');
        const raw = {
          services: (rsF && Array.isArray(rsF.services) ? rsF.services : (Array.isArray(rsF) ? rsF : [])),
          profiles: (Array.isArray(rpF) ? rpF : (rsF && Array.isArray(rsF.profiles) ? rsF.profiles : [])),
          templates: rtF,
          schemaVersion: schemaF && schemaF.version,
        };
        const svF = Number(raw.schemaVersion) || 1;
        if (svF > SUPPORTED_SCHEMA) return { ok: false, error: t('cf.schemaNewer', { v: svF }) };
        freshChanges = buildPreview(raw, null);
      }
    } else if (cfgSvcBase()) {
      try {
        const r = await cfgSvcFetch('/api/config', { timeout: 10000 });
        if (r.ok) {
          const j = await r.json();
          if (j && j.config) {
            const svF = Number(j.config.schemaVersion) || 1;
            if (svF > SUPPORTED_SCHEMA) return { ok: false, error: t('cf.schemaNewer', { v: svF }) };
            freshChanges = buildPreview(j.config, null);
          }
        }
      } catch (e) { console.warn('[LSM] apply 拉取最新 svc 配置失败，回退预览快照:', (e && e.message) || e); }
    }
    const selRaw = (p || {}).selected;
    const sel = new Set(Array.isArray(selRaw) ? selRaw : []);
    const hasSel = Array.isArray(selRaw);
    const rs = freshChanges ? freshChanges.remote.services : ((preview.remote && preview.remote.services) || []);
    const rp = freshChanges ? freshChanges.remote.profiles : ((preview.remote && preview.remote.profiles) || []);
    const rt = freshChanges ? freshChanges.remote.templates : ((preview.remote && preview.remote.templates) || []);
    const chServices = freshChanges ? freshChanges.services : (preview.services || []);
    const chProfiles = freshChanges ? freshChanges.profiles : (preview.profiles || []);
    const chTemplates = freshChanges ? freshChanges.templates : (preview.templates || []);
    const blocked = new Set(rs.filter(s => s && s.id != null && validateRemoteServices([s]).some(x => x.blocking)).map(s => s.id));
    const skipped = [];
    const snap = {
      ts: Date.now(),
      services: { added: [], modified: {}, removed: [] },
      profiles: { added: [], modified: {}, removed: [] },
      templates: { added: [], modified: {}, removed: [] },
      prevConfigBase: db.configBase !== undefined ? cloneJson(db.configBase) : null,
      prevSchemaVersion: db.settings.configSchemaVersion,
      appliedAfter: { services: {}, profiles: {}, templates: {} },   /* [UC-032] 记录应用后内容供回滚冲突守卫比对 */
    };
    const applyOp = (kind, ch) => {
      if (hasSel && !sel.has(kind + ':' + ch.id)) return;
      if ((ch.op === 'add' || ch.op === 'modify') && blocked.has(ch.id)) { skipped.push(ch.id); return; }   /* [B03/SOL-081] */
      const sKey = kind === 's' ? 'services' : 'profiles';
      const bucket = snap[sKey];
      const afterMap = snap.appliedAfter[sKey];
      if (ch.op === 'add') {
        const rSrc = rs.find(x => x.id === ch.id) || rp.find(x => x.id === ch.id);
        if (rSrc) {
          const r = cloneJson(rSrc);
          /* [O-A1] 远端服务 add 入库前 id 规整 */
          if (kind === 's' && (!r.id || !isValidServiceId(r.id))) r.id = uuid();
          const arr = kind === 's' ? db.services : db.profiles;
          const nextVal = kind === 's' ? r : normalizeProfile(r);
          const existIdx = arr.findIndex(x => x.id === nextVal.id);
          if (existIdx >= 0) {
            /* [UC-030] add 查重：目标 id 已存在则更新原下标而非 push 重复记录 */
            if (!bucket.added.includes(nextVal.id) && !Object.prototype.hasOwnProperty.call(bucket.modified, nextVal.id)) {
              bucket.modified[nextVal.id] = cloneJson(arr[existIdx]);
            }
            arr[existIdx] = nextVal;
          } else {
            arr.push(nextVal);
            if (!bucket.added.includes(nextVal.id)) bucket.added.push(nextVal.id);   /* [O-A1] 记入库后实际 id（不重复记） */
          }
          afterMap[nextVal.id] = cloneJson(nextVal);
        }
      }
      else if (ch.op === 'modify') {
        const arr = kind === 's' ? db.services : db.profiles;
        const i = arr.findIndex(s => s.id === ch.id);
        const r = (kind === 's' ? rs : rp).find(x => x.id === ch.id);
        if (i >= 0 && r) {
          const o = arr[i];
          const res = ((p || {}).resolutions || {})[ch.id] || {};
          const baseMap = kind === 's' ? (db.configBase && db.configBase.services) : (db.configBase && db.configBase.profiles);
          const bObj = (baseMap && Object.prototype.hasOwnProperty.call(baseMap, ch.id)) ? baseMap[ch.id] : null;
          let final;
          if (bObj && typeof bObj === 'object') {
            /* [B03/SOL-022] 字段级三方合并（基准 db.configBase）：仅远端相对 base 变化的字段覆盖本地，本地独改字段保留 */
            final = JSON.parse(JSON.stringify(o));
            const keys = new Set([...Object.keys(o || {}), ...Object.keys(r || {}), ...Object.keys(bObj || {})]);
            for (const k of keys) {
              if (k === 'id') continue;
              const ov = o[k], rv = r[k], bv = bObj[k];
              let chosen;
              if (isDeepStrictEqual(ov, bv)) chosen = rv;
              else if (isDeepStrictEqual(rv, bv) || isDeepStrictEqual(ov, rv)) chosen = ov;
              else chosen = rv;
              if (chosen === undefined) delete final[k]; else final[k] = chosen;
            }
            final.id = o.id;
          } else {
            final = JSON.parse(JSON.stringify(r));   /* 无 base 快照时保守回退原语义（远端值 + 显式 resolutions） */
          }
          if (kind !== 's') final = normalizeProfile(final);
          if (res && Object.keys(res).length) {
            for (const [f, side] of Object.entries(res))
              if (side === 'local') pathSet(final, f, pathGet(o, f));
          }
          arr[i] = final;
          if (!Object.prototype.hasOwnProperty.call(bucket.modified, ch.id)) bucket.modified[ch.id] = cloneJson(o);
          afterMap[ch.id] = cloneJson(final);
        }
      }
      else if (ch.op === 'remove') {
        const arr = kind === 's' ? db.services : db.profiles;
        const i = arr.findIndex(s => s.id === ch.id);
        if (i >= 0) {
          const o = arr[i];
          arr.splice(i, 1);
          bucket.removed.push(o);
          if (kind === 's') {
            mergeRefBackup(snap, cleanupRemovedServiceRefs(db, ch.id));   /* [N208-B5] 清理 dependsOn/serviceIds/lastRunning 悬挂引用 */
            if (typeof stopServiceById === 'function' && (running instanceof Map ? running.has(ch.id) : true)) {
              try { const sr = stopServiceById(ch.id); if (sr && typeof sr.catch === 'function') sr.catch(() => {}); } catch {}
            }
          }
        }
      }
    };
    for (const ch of chServices) applyOp('s', ch);
    for (const ch of chProfiles) applyOp('p', ch);
    if (!Array.isArray(db.templates)) db.templates = [];
    for (const ch of chTemplates) {
      if (hasSel && !sel.has('t:' + ch.id)) continue;
      const r = rt.find(x => x && (x.id || x.name) === ch.id) || (ch.name ? rt.find(x => x && x.name === ch.name) : null);
      if (ch.op === 'add') {
        if (r && !db.templates.some(x => x.id === (r.id || r.name) || (r.name && x.name === r.name))) {
          const tid = (r.id && isValidServiceId(r.id)) ? r.id : uuid();
          db.templates.push(Object.assign({}, cloneJson(r), { id: tid }));
          snap.templates.added.push(tid);   /* [B03/SOL-063] 记录实际入库 tid */
          snap.appliedAfter.templates[tid] = cloneJson(db.templates[db.templates.length - 1]);
        }
      } else if (ch.op === 'modify' && r) {
        let ti = db.templates.findIndex(x => x && x.id === ch.id);
        if (ti < 0) ti = db.templates.findIndex(x => x && x.name === r.name);
        if (ti >= 0) {
          const old = db.templates[ti];
          const next = Object.assign({}, cloneJson(r), { id: old.id });
          if (!Object.prototype.hasOwnProperty.call(snap.templates.modified, old.id)) snap.templates.modified[old.id] = cloneJson(old);
          db.templates[ti] = next;
          snap.appliedAfter.templates[old.id] = cloneJson(next);
        }
      } else if (ch.op === 'remove') {
        let ti = db.templates.findIndex(x => x && x.id === ch.id);
        if (ti < 0 && r) ti = db.templates.findIndex(x => x && x.name === (r.name || ch.name));
        if (ti >= 0) {
          const old = db.templates[ti];
          db.templates.splice(ti, 1);
          snap.templates.removed.push(cloneJson(old));
        }
      }
    }
    if (hasCycle()) {
      for (const id of snap.services.added) db.services = db.services.filter(s => s.id !== id);
      for (const [id, old] of Object.entries(snap.services.modified)) { const i = db.services.findIndex(s => s.id === id); if (i >= 0) db.services[i] = old; }
      for (const old of snap.services.removed) if (!db.services.some(s => s.id === old.id)) db.services.push(old);
      for (const id of snap.profiles.added) db.profiles = db.profiles.filter(s => s.id !== id);
      for (const [id, old] of Object.entries(snap.profiles.modified)) { const i = db.profiles.findIndex(s => s.id === id); if (i >= 0) db.profiles[i] = old; }
      for (const old of snap.profiles.removed) if (!db.profiles.some(s => s.id === old.id)) db.profiles.push(old);
      for (const id of snap.templates.added) db.templates = (db.templates || []).filter(s => s.id !== id);
      for (const [tid, old] of Object.entries(snap.templates.modified)) { const i = db.templates.findIndex(s => s.id === tid); if (i >= 0) db.templates[i] = old; }
      for (const old of snap.templates.removed) if (!db.templates.some(s => s.id === old.id)) db.templates.push(old);
      restoreRefBackup(db, snap.refBefore);
      return { ok: false, error: t('err.cycle') };
    }
    await writeJsonAtomic(rollbackFile(), JSON.stringify(snap));
    db.settings.configSchemaVersion = SUPPORTED_SCHEMA;   /* 先写内存版本标记再 saveDb，保证落盘一致 */
    saveDb(true);
    if (g) await runGit(['reset', '--hard', `origin/${g.branch}`], g.dir);
    /* 成功后写合并 base（方向3）： */
    snapshotConfigBase();
    auditLog('config.apply', `svc=${snap.services.added.length + Object.keys(snap.services.modified).length + snap.services.removed.length}`);
    return { ok: true,
      counts: { services: snap.services.added.length + Object.keys(snap.services.modified).length + snap.services.removed.length, profiles: snap.profiles.added.length + Object.keys(snap.profiles.modified).length + snap.profiles.removed.length, templates: snap.templates.added.length + Object.keys(snap.templates.modified).length + snap.templates.removed.length },
      skipped };
  }
  async function configRollback(p) {
    if (applyBusy || pushBusy) return { ok: false, error: 'config apply already in progress' };   /* [N208-B5/M-P1-10] 与 apply/push 共锁 */
    applyBusy = true;
    try { return await configRollbackInner(p); }
    finally { applyBusy = false; }
  }
  async function configRollbackInner(p) {
    const db = getDb();
    let snap;
    try { snap = JSON.parse(await fsp.readFile(rollbackFile(), 'utf8')); } catch { return { ok: false, error: t('cf.noRollback') }; }
    /* [UC-032/UC-030] 冲突守卫：应用后本地又改动的 modified 与 added 项（含 profile/template added）默认拒绝覆盖/删除 */
    if (snap.appliedAfter && typeof snap.appliedAfter === 'object' && !(p && p.force === true)) {
      const conflicts = [];
      for (const sKey of ['services', 'profiles', 'templates']) {
        const modMap = (snap[sKey] && snap[sKey].modified) || {};
        const afterMap = snap.appliedAfter[sKey] || {};
        for (const id of Object.keys(modMap)) {
          const expected = afterMap[id];
          const cur = (db[sKey] || []).find(x => x && x.id === id);
          if (expected === undefined || !cur || !isDeepStrictEqual(cur, expected)) conflicts.push(`${sKey}:${id}`);
        }
        const addedIds = (snap[sKey] && Array.isArray(snap[sKey].added)) ? snap[sKey].added : [];
        for (const id of addedIds) {
          if (Object.prototype.hasOwnProperty.call(modMap, id)) continue;
          const expected = afterMap[id];
          const cur = (db[sKey] || []).find(x => x && x.id === id);
          if (expected !== undefined && (!cur || !isDeepStrictEqual(cur, expected))) conflicts.push(`${sKey}:${id}`);
        }
      }
      if (conflicts.length) return { ok: false, needsConfirm: true, conflicts };
    }
    for (const id of snap.services.added) db.services = db.services.filter(s => s.id !== id);
    for (const [id, old] of Object.entries(snap.services.modified)) { const i = db.services.findIndex(s => s.id === id); if (i >= 0) db.services[i] = old; }
    for (const old of snap.services.removed) if (!db.services.some(s => s.id === old.id)) db.services.push(old);
    for (const id of snap.profiles.added) db.profiles = db.profiles.filter(s => s.id !== id);
    for (const [id, old] of Object.entries(snap.profiles.modified)) { const i = db.profiles.findIndex(s => s.id === id); if (i >= 0) db.profiles[i] = old; }
    for (const old of snap.profiles.removed) if (!db.profiles.some(s => s.id === old.id)) db.profiles.push(old);
    const tSnap = snap.templates || { added: [] };
    for (const id of (Array.isArray(tSnap.added) ? tSnap.added : [])) db.templates = (db.templates || []).filter(s => s.id !== id);
    const tMod = tSnap.modified || {}, tRem = Array.isArray(tSnap.removed) ? tSnap.removed : [];
    if (Object.keys(tMod).length || tRem.length) {
      if (!Array.isArray(db.templates)) db.templates = [];
      for (const [tid, old] of Object.entries(tMod)) { const i = db.templates.findIndex(s => s && s.id === tid); if (i >= 0) db.templates[i] = old; }
      for (const old of tRem) if (old && !db.templates.some(s => s && s.id === old.id)) db.templates.push(old);
    }
    restoreRefBackup(db, snap.refBefore);
    if (Object.prototype.hasOwnProperty.call(snap, 'prevConfigBase') && snap.prevConfigBase !== undefined) db.configBase = snap.prevConfigBase;
    if (snap.prevSchemaVersion != null) db.settings.configSchemaVersion = snap.prevSchemaVersion;
    else delete db.settings.configSchemaVersion;
    saveDb(true);
    await fsp.unlink(rollbackFile()).catch(() => {});
    auditLog('config.rollback', '');
    return { ok: true };
  }
  async function configPushNow(wantPR) {
    if (applyBusy || pushBusy) return { ok: false, error: 'config apply already in progress' };   /* [N208-B5/M-P1-10] 与 apply/rollback/push 互斥 */
    pushBusy = true;
    try { return await configPushInner(wantPR); }
    finally { pushBusy = false; }
  }
  async function configPushInner(wantPR) {
    const db = getDb();
    const url = gitRemoteUrl();
    if (!url) return { ok: false, error: t('cf.errUrl') };
    const cleanUrl = validateGitRemoteUrl(url);
    if (!cleanUrl) return { ok: false, error: t('cf.errUrl') };
    const branch = validateGitBranch(db.settings.configRepo.branch);
    if (!branch) return { ok: false, error: 'invalid git branch' };
    const dir = gitDir();
    if (!fs.existsSync(path.join(dir, '.git'))) return { ok: false, error: t('cf.needClone') };
    await scrubStoredRemoteUrl(dir, cleanUrl);
    const masked = maskedDb();
    /* [UC-036] 工作区写删到 commit/push 整段进同一 gitQueues 队列块；块内必须用 runGitNow 防自死锁 */
    const inner = await withGitQueue(dir, async () => {
      try {
        await fsp.mkdir(path.join(dir, 'templates'), { recursive: true });
        let oldServices = null;
        try { oldServices = JSON.parse(await fsp.readFile(path.join(dir, 'services.json'), 'utf8')); } catch {}
        await fsp.writeFile(path.join(dir, 'services.json'), JSON.stringify({ services: masked.services, terminals: masked.terminals, profiles: masked.profiles }, null, 2), 'utf8');
        await fsp.writeFile(path.join(dir, 'profiles.json'), JSON.stringify(masked.profiles || [], null, 2), 'utf8');
        await fsp.writeFile(path.join(dir, 'lsm-schema.json'), JSON.stringify({ version: SUPPORTED_SCHEMA }, null, 2), 'utf8');
        for (const f of fs.readdirSync(path.join(dir, 'templates')).filter(x => x.endsWith('.json'))) fs.rmSync(path.join(dir, 'templates', f));
        for (const tp of (db.templates || [])) await fsp.writeFile(path.join(dir, 'templates', `tpl-${tp.id && isValidServiceId(tp.id) ? tp.id : uuid()}.json`), JSON.stringify(tp, null, 2), 'utf8');   /* [FC-1] sink 纵深防御：非法 id 不入文件名 */
        await fsp.writeFile(path.join(dir, 'lsm-change-summary.md'),
          buildPushSummary(oldServices && oldServices.services, masked.services, masked.profiles || [], db.templates || []), 'utf8');
        await runGitNow(['config', 'protocol.ext.allow', 'never'], dir);
        let r = await runGitNow(['add', '-A'], dir);
        if (r.code !== 0) return { ok: false, error: t('sy.err', { msg: r.err.slice(0, 300) }) };
        r = await runGitNow(['commit', '-m', `LSM config sync ${new Date().toISOString()}`], dir);
        if (r.code !== 0 && !/nothing to commit|no changes added/i.test(r.out + r.err))
          return { ok: false, error: t('sy.err', { msg: (r.err || r.out).slice(0, 300) }) };
        if (/nothing to commit|no changes added/i.test(r.out + r.err)) return { ok: true, upToDate: true };
        const pushBranch = wantPR ? `lsm-sync-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)}` : branch;
        r = await runGitNow(['push', 'origin', `HEAD:${pushBranch}`], dir);
        if (r.code !== 0) {
          const rawErr = (r.err || r.out).slice(0, 300);
          /* [UC-039] git 推送网络/远端非鉴权失败入 push 重试队列（鉴权失败重试无意义） */
          if (typeof enqueueSync === 'function' && !/authentication failed|permission denied|access denied/i.test(rawErr)) {
            enqueueSync('git', rawErr || 'git push failed', 'push');
          }
          return { ok: false, error: t('sy.err', { msg: rawErr }) };
        }
        return { ok: true, pushBranch };
      } catch (e) { return { ok: false, error: t('sy.err', { msg: String(e.message || e).slice(0, 300) }) }; }
    });
    if (!inner.ok || inner.upToDate) return inner;
    const pushBranch = inner.pushBranch;
    let prUrl = null;
    if (wantPR) {
      const gh = whichSync('gh');
      if (gh) {
        const gr = await runCapture(gh, ['pr', 'create', '--title', `LSM config sync ${new Date().toISOString().slice(0, 16)}`,
          '--body-file', path.join(dir, 'lsm-change-summary.md'), '--base', branch, '--head', pushBranch], dir);
        const m = /https:\/\/\S+\/pull\/\d+/.exec(String(gr || ''));
        if (m) prUrl = m[0];
      }
      if (!prUrl) {
        const m = /^https:\/\/[^\/]+\/([^\/]+)\/([^\/]+?)(?:\.git)?$/.exec(String(db.settings.configRepo.url || '').trim());
        if (m) prUrl = `${require('./runtime-config-lib.js').getRuntimeConfig().endpoints.githubWebBaseUrl.replace(/\/+$/, '')}/${m[1]}/${m[2]}/compare/${branch}...${pushBranch}`;
      }
    }
    auditLog('config.push', `${pushBranch}${prUrl ? ' +PR' : ''}`);
    snapshotConfigBase();
    return { ok: true, prUrl, branch: pushBranch };
  }
  async function configPrList() {
    const dir = gitDir();
    if (!fs.existsSync(path.join(dir, '.git'))) return { ok: false, error: t('cf.needClone') };
    const gh = whichSync('gh');
    if (!gh) return { ok: false, gh: false };
    const out = await runCapture(gh, ['pr', 'list', '--json', 'number,title,url', '--state', 'open', '--limit', '20'], dir);
    try { return { ok: true, prs: JSON.parse(String(out || '[]')) }; }
    catch { return { ok: false, error: 'gh parse' }; }
  }

  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js */
    ipcHandle('config:preview', () => configPreview());
    ipcHandle('cfgsvc:test', () => cfgSvcTest());
    ipcHandle('cfgsvc:preview', () => cfgSvcPreview());
    ipcHandle('cfgsvc:push', () => cfgsvcPushNow());
    ipcHandle('cfgsvc:propose', (e, pRaw) => cfgSvcPropose(pRaw));
    ipcHandle('cfgsvc:proposals', () => cfgSvcProposals());
    ipcHandle('cfgsvc:decide', (e, pRaw) => cfgSvcDecide(pRaw));
    ipcHandle('cfgsvc:history', () => cfgSvcHistory());
    ipcHandle('cfgsvc:proposalDetail', (e, pRaw) => cfgSvcProposalDetail(pRaw));
    ipcHandle('cfgsvc:comment', (e, pRaw) => cfgSvcComment(pRaw));
    ipcHandle('cfgsvc:commentEdit', (e, pRaw) => cfgSvcCommentEdit(pRaw));     /* [v14.3] 评论编辑（own-only 由服务端裁决） */
    ipcHandle('cfgsvc:commentDelete', (e, pRaw) => cfgSvcCommentDelete(pRaw));   /* [v14.3] 评论删除 */
    ipcHandle('cfgsvc:pullAt', (e, pRaw) => cfgSvcPullAt(pRaw));    /* 历史回放：拉取某时点配置做预览 */
    ipcHandle('config:applySet', (e, p) => configApplySet(p));
    ipcHandle('config:rollback', (e, p) => configRollback(p));
    ipcHandle('config:push', (e, p) => configPushNow(!!(p && p.pr)));
    ipcHandle('config:prlist', () => configPrList());
  }

  return {
    SUPPORTED_SCHEMA, runGit, gitRemoteUrl, gitEnsureRemote, gitShowFile, gitListTemplates,
    validateRemoteServices, secretWarnings, detectConflicts, buildPreview, configPreview,
    cfgSvcBase, cfgSvcHeaders, cfgSvcFetch, cfgSvcTest, cfgSvcPreview, cfgsvcPushNow,
    cfgSvcPropose, cfgSvcProposals, cfgSvcDecide, cfgSvcHistory, cfgSvcProposalDetail,
    cfgSvcComment, cfgSvcCommentEdit, cfgSvcCommentDelete, cfgSvcPullAt,
    snapshotConfigBase, configApplySet, configRollback, buildPushSummary, configPushNow, configPrList,
    validateGitBranch, validateGitRemoteUrl, withGitQueue, cleanupRemovedServiceRefs,
    registerIpc,
  };
}

module.exports = { createConfigService, SUPPORTED_SCHEMA, validateGitBranch, validateGitRemoteUrl, cleanupRemovedServiceRefs };
