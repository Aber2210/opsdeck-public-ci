/** [N51] 数据 / 服务管理 / 方案工作区 / 自检示例领域服务（自 main.js 迁出）：
 *  getDataPayload、service:save/archive/delete/getLogs/clearLogs、releaseServiceResources、
 *  profile:save/delete/apply（applyProfileById）、workspace:save/delete、system:selfcheck、examples:create
 *  （含 writeExampleProject/saveServiceDirect）。状态/主进程能力经 deps 注入；可选 fetchFn/platform/arch 供单测。
 *  IPC 注册由 registerIpc 承接（main.js P3 迁出；N60 补 audit/i18n/workspace:newWindow/migrate/e2e）。 */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { sanitizeDeep, maskSettings } = require('./util-lib.js');
const { normalizeService, normalizeProfile, normalizeWorkspace, isValidServiceId, uuid } = require('./normalize-lib.js');
const { topoSortServices } = require('./dep-lib.js');
const { RingBuffer } = require('./log-ring.js');

function createDataService(deps) {
  const {
    getDb, saveDb, hasCycle, t, auditLog,
    app, getPlugins, BUILTIN_TEMPLATES, lanHttpsFingerprint,
    healthState, fts, vault, running, urlState, ptyMod,
    logBuf, logWriteQ, logWriteDepth, logBatcher, errClusters, clusterDirty,
    llmSessions, healthTimers, healthTimeouts, healthGen, healthHistory,
    cancelAutoRestart, alertState, urlTail, lastMetrics, metricsHistory, metrics,
    exiting, stopServiceById, launchServiceById, killTree, broadcastStatus,
    whichSync, analysisDir, logsDir,
    writeLogFileSerial = null,   /* [B07/SOL-117] 可选注入：与追加写同一串行链清空日志 */
    send = null,                 /* [N208-B5] 可选：向渲染端广播 logs:invalidated（未传时走 fts.invalidateService） */
    serviceCleanupHandlers = null,   /* [B09/SOL-092] 可选注入：外部领域服务资源释放回调数组/Set */
    clearIntervalFn = (h) => clearInterval(h), clearTimeoutFn = (h) => clearTimeout(h),   /* [UC-026] 与领域定时器同源清理函数可注入 */
    loadI18n, resolvedLang, openNewWindow, e2e = false,
    fetchFn = (...a) => fetch(...a),
    platform = process.platform, arch = process.arch,
    getDataDirInfo = null,   /* [N205] 可选注入：当前数据目录模式/默认/便携默认/告警信息（不新增 IPC 通道） */
  } = deps;

  function getIconsDir() {
    try {
      return typeof deps.iconsDir === 'function' ? deps.iconsDir()
        : (typeof deps.iconsDir === 'string' && deps.iconsDir ? deps.iconsDir : path.join(path.dirname(logsDir()), 'icons'));
    } catch { return ''; }
  }

  /* [N209-A] 存储 basename、展示展开为当前 iconsDir 绝对路径；同时兼容 B6B 旧绝对路径失效回退同名文件 */
  function mapIconSvc(s) {
    if (!s || !s.icon || s.icon.type !== 'file' || typeof s.icon.value !== 'string' || !s.icon.value) return s;
    const iconDir = getIconsDir();
    if (!iconDir) return s;
    const val = s.icon.value;
    try {
      if (path.basename(val) === val) {
        const cand = path.join(iconDir, val);
        if (fs.existsSync(cand)) return Object.assign({}, s, { icon: Object.assign({}, s.icon, { value: cand }) });
        return s;
      }
      if (fs.existsSync(val)) return s;
      const cand = path.join(iconDir, path.basename(val));
      if (fs.existsSync(cand)) return Object.assign({}, s, { icon: Object.assign({}, s.icon, { value: cand }) });
    } catch {}
    return s;
  }

  function normalizeIconForStorage(icon) {
    if (!icon || icon.type !== 'file' || !icon.value) return icon;
    const val = String(icon.value);
    if (path.basename(val) === val) return icon;   /* 已是纯文件名 basename：幂等 */
    try {
      const srcAbs = path.resolve(val);
      if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) return icon;   /* 虚拟不存在路径保持原样兼容 */
      const iconDir = getIconsDir();
      if (!iconDir) return icon;
      fs.mkdirSync(iconDir, { recursive: true });
      const norm = p => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
      const baseName = path.basename(srcAbs);
      if (norm(path.dirname(srcAbs)) === norm(iconDir)) return Object.assign({}, icon, { value: baseName });
      const ext = path.extname(baseName), stem = baseName.slice(0, baseName.length - ext.length);
      const hashOf = fp => crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
      let destName = baseName, srcHash = null;
      while (fs.existsSync(path.join(iconDir, destName))) {
        try { if (!srcHash) srcHash = hashOf(srcAbs); if (hashOf(path.join(iconDir, destName)) === srcHash) return Object.assign({}, icon, { value: destName }); } catch {}
        destName = `${stem}-${crypto.randomBytes(4).toString('hex')}${ext}`;
      }
      fs.copyFileSync(srcAbs, path.join(iconDir, destName));
      return Object.assign({}, icon, { value: path.basename(destName) });
    } catch { return icon; }
  }

  function getDataPayload() {
    const db = getDb();
    const urls = {};
    for (const [id, s] of urlState) urls[id] = [...s];
    return {
      services: db.services.filter(s => !s.archived).map(mapIconSvc),
      archived: db.services.filter(s => s.archived).map(mapIconSvc),
      terminals: db.terminals, settings: maskSettings(db.settings), profiles: db.profiles,
      workspaces: db.workspaces,
      templates: [...BUILTIN_TEMPLATES, ...(db.templates || [])],
      plugins: getPlugins() || [],
      platform, userDataPath: app.getPath('userData'),
      dataDirInfo: (typeof getDataDirInfo === 'function' ? getDataDirInfo() : { dir: app.getPath('userData'), currentDir: app.getPath('userData'), mode: 'default', warning: '' }),
      lanHttpsFp: (db.settings.lan || {}).https ? lanHttpsFingerprint() : null,   /* [LAN HTTPS] */
      version: app.getVersion(), ptyAvailable: !!ptyMod, urls,
      health: Object.fromEntries(healthState),
      ftsReady: fts.ready, ftsFatal: fts.fatal,
      runtimePublic: require('./runtime-config-lib.js').publicRuntimeView(),
      vault: { initialized: !!vault.blob, unlocked: !!vault.key, names: vault.key ? Object.keys(vault.data.secrets) : [], ...(vault.corrupt ? { corrupt: true } : {}) },
      credEvents: (Array.isArray(db.credEvents) ? db.credEvents : []).slice(0, 20).map(e => ({ ts: Number(e && e.ts) || 0, factor: String((e && e.factor) || '').slice(0, 40), ok: !!(e && e.ok), ...(e && Number.isFinite(e.fails) ? { fails: e.fails } : {}), ...(e && e.locked ? { locked: true } : {}) })),   /* [N203 R301] 凭据事件白名单投影，绝不外发 extra 秘密字段 */
      running: Object.fromEntries([...running.entries()].map(([id, r]) =>
        [id, { mode: r.mode, startedAt: r.startedAt, pid: r.pid, terminalId: r.terminalId, pty: !!r.pty }])),
    };
  }

  function saveService(svcRaw) {
    const db = getDb();
    const svc = sanitizeDeep(svcRaw);
    if (!svc || typeof svc !== 'object') return { ok: false, error: t('ed.errName') };
    if (svc.id && !isValidServiceId(svc.id)) delete svc.id;
    if (!svc.name || !svc.path) return { ok: false, error: t('ed.errName') };
    const now = Date.now();
    if (svc.id && db.services.some(s => s.id === svc.id)) {
      const idx = db.services.findIndex(s => s.id === svc.id);
      const old = db.services[idx];
      const merged = normalizeService(Object.assign({}, old, svc, { updatedAt: now }));
      merged.icon = normalizeIconForStorage(merged.icon);
      db.services[idx] = merged;
      if (hasCycle()) { db.services[idx] = old; return { ok: false, error: t('err.cycle') }; }
      saveDb(); auditLog('service.save', svc.name);
      return { ok: true, service: mapIconSvc(db.services[idx]) };
    }
    const created = normalizeService(Object.assign({
      id: uuid(), icon: { type: 'letter', value: '' }, color: '', type: 'generic',
      commands: [], pinned: false, archived: false, note: '', tags: [], openUrl: '',
      dependsOn: [], health: { type: 'none', port: '', path: '/', interval: 5, timeout: 120, pluginName: '' },
      autoRestart: { enabled: false, maxRetries: 3, backoffSec: 5 },
      env: [], host: 'local', remote: { sshUser: '', sshHost: '', sshPort: 22, path: '' }, graph: null,
      createdAt: now, updatedAt: now,
    }, svc, { id: svc.id || uuid() }));
    created.icon = normalizeIconForStorage(created.icon);
    db.services.push(created);
    if (hasCycle()) { db.services.pop(); return { ok: false, error: t('err.cycle') }; }
    saveDb(); auditLog('service.create', svc.name);
    return { ok: true, service: mapIconSvc(created) };
  }

  function archiveService(p) {
    const db = getDb();
    const { id, archived } = p || {};
    const svc = db.services.find(s => s.id === id);
    if (!svc) return { ok: false, error: t('err.svcNotFound') };
    if (archived && running.has(id)) return { ok: false, error: t('err.running') };
    svc.archived = !!archived; svc.updatedAt = Date.now(); saveDb();
    auditLog('service.archive', `${svc.name} → ${archived}`);
    return { ok: true };
  }

  /* [Q-12] 服务级资源统一回收（原 service:delete 清理了 7 个 Map，漏掉 healthState/healthHistory/
     healthTimers/autoRestart/alertState/urlTail/lastMetrics/metrics.prev，反复增删服务缓慢累积泄漏） */
  function releaseServiceResources(id) {
    cancelAutoRestart(id);
    /* [B09/SOL-092] 先调用外部注册的领域资源释放回调（隐藏各域内部容器；单回调异常隔离不影响其余清理） */
    if (serviceCleanupHandlers && typeof serviceCleanupHandlers[Symbol.iterator] === 'function') {
      for (const fn of [...serviceCleanupHandlers]) {
        if (typeof fn !== 'function') continue;
        try { fn(id); } catch (e) { console.warn('[LSM] service cleanup handler error:', e && e.message); }
      }
    }
    const ht = healthTimers.get(id);
    if (ht != null) { try { clearIntervalFn(ht); } catch {} }
    healthTimers.delete(id);
    const hto = healthTimeouts.get(id);
    if (hto != null) { try { clearTimeoutFn(hto); } catch {} }
    healthTimeouts.delete(id);
    healthGen.set(id, (healthGen.get(id) || 0) + 1);   /* [UC-024] 代次单调递增不删除：防同 ID 重建 ABA 复用旧代次 */
    /* [UC-026] alertState 键为规则 id：清理 serviceId 等于本服务的专属规则状态，不误删其它服务/通配规则状态 */
    const alertsCfg = ((getDb() && getDb().settings) || {}).alerts || [];
    for (const al of alertsCfg) if (al && al.serviceId === id) alertState.delete(al.id);
    for (const m of [logBuf, logWriteQ, logWriteDepth, exiting, errClusters, clusterDirty, llmSessions, healthState, healthHistory, alertState, urlState, urlTail, lastMetrics, metricsHistory]) m.delete(id);
    logBatcher.discard(id);
    metrics.prev.delete(id);
  }

  function deleteService(p) {
    const db = getDb();
    const { id } = p || {};
    if (!isValidServiceId(id)) return { ok: false, error: 'invalid id' };
    const rec = running.get(id);
    if (rec) { rec.manual = true; cancelAutoRestart(id); killTree(rec.pid); running.delete(id); broadcastStatus(); }
    const before = db.services.length;
    const svc = db.services.find(s => s.id === id);
    db.services = db.services.filter(s => s.id !== id);
    for (const s of db.services) s.dependsOn = (s.dependsOn || []).filter(x => x !== id);
    for (const p2 of db.profiles) p2.serviceIds = p2.serviceIds.filter(x => x !== id);
    db.lastRunning = (db.lastRunning || []).filter(x => x !== id);
    releaseServiceResources(id);
    fsp.unlink(path.join(analysisDir(), id + '-chat.json')).catch(() => {});
    const logFile = isValidServiceId(id) ? path.join(logsDir(), id + '.log') : null;   /* [O-A2] 纵深防御（入口 :2886 已守卫，null 跳过照 :382 模式） */
    if (logFile) fsp.unlink(logFile).catch(() => {});
    fsp.unlink(path.join(analysisDir(), id + '.json')).catch(() => {});
    saveDb();
    if (svc) auditLog('service.delete', svc.name);
    return { ok: db.services.length < before };
  }

  function getServiceLogs(serviceId) {
    const r = logBuf.get(serviceId);
    return r ? r.toArray() : [];
  }

  function clearServiceLogs(serviceId) {
    logBuf.delete(serviceId);
    logBatcher.discard(serviceId);
    errClusters.delete(serviceId); clusterDirty.delete(serviceId);
    /* [R3-A-02] id 守卫（与下一行 .log sink 同规则）：analysis/<id>.json unlink 可 ..\ 逃逸删 */
    if (isValidServiceId(serviceId)) fsp.unlink(path.join(analysisDir(), String(serviceId) + '.json')).catch(() => {});
    let truncP = null;
    if (isValidServiceId(serviceId)) {
      const lf = path.join(logsDir(), String(serviceId) + '.log');
      try { truncP = (typeof writeLogFileSerial === 'function') ? writeLogFileSerial(serviceId, () => fsp.writeFile(lf, '', 'utf8')) : fsp.writeFile(lf, ''); } catch {}
      if (truncP && typeof truncP.catch === 'function') truncP.catch(() => {});
    }
    /* [N208-B5/M-P1-02] 同步清 FTS 待入队项并触发索引失效；返回保持同步精确 {ok:true} */
    if (fts && Array.isArray(fts.queue)) {
      for (let i = fts.queue.length - 1; i >= 0; i--) if (fts.queue[i] && fts.queue[i].id === serviceId) fts.queue.splice(i, 1);
    }
    if (isValidServiceId(serviceId)) {
      const sid = String(serviceId);
      const notifyUi = () => { if (typeof send === 'function') { try { send('logs:invalidated', { serviceId: sid }); } catch {} } };
      if (fts && typeof fts.invalidateService === 'function') {
        try { fts.invalidateService(sid); } catch {}
      } else if (fts) {
        if (fts.worker && fts.ready) { try { fts.worker.postMessage({ cmd: 'invalidate', id: sid }); } catch {} }
        else { try { fts.pendingInvalidations && fts.pendingInvalidations.add(sid); } catch {} }
        notifyUi();
      } else notifyUi();
      /* 串行链截断落盘后再做一次索引重建，消除首次 invalidate 早于截断读到旧行的竞态 */
      const followUp = () => {
        if (!fts) return;
        if (fts.worker && fts.ready) { try { fts.worker.postMessage({ cmd: 'invalidate', id: sid }); return; } catch {} }
        try { fts.pendingInvalidations && fts.pendingInvalidations.add(sid); } catch {}
      };
      if (truncP && typeof truncP.then === 'function') Promise.resolve(truncP).then(followUp, () => {});
    }
    return { ok: true };
  }

  /* ==================== 方案 / 工作区 ==================== */
  function saveProfile(pRaw) {
    const db = getDb();
    const p = sanitizeDeep(pRaw);
    if (!p || !p.name || !String(p.name).trim()) return { ok: false, error: t('pr.errName') };
    const np = normalizeProfile(p);
    if (p.id && db.profiles.some(x => x.id === p.id)) {
      const idx = db.profiles.findIndex(x => x.id === p.id);
      db.profiles[idx] = Object.assign({}, db.profiles[idx], np);
    } else db.profiles.push(np);
    saveDb(); auditLog('profile.save', np.name);
    return { ok: true, profile: np };
  }

  function deleteProfile(p) {
    const db = getDb();
    const { id } = p || {};
    const before = db.profiles.length;
    db.profiles = db.profiles.filter(x => x.id !== id);
    saveDb(); auditLog('profile.delete', '');
    return { ok: db.profiles.length < before };
  }

  /* [X-11] 抽出共享逻辑：IPC 与 REST /api/v1/profiles/apply 共用 */
  function applyProfileById(id, stopOthers) {
    const db = getDb();
    const p = db.profiles.find(x => x.id === id);
    if (!p) return { ok: false, error: t('err.profileNotFound') };
    const want = new Set(p.serviceIds.filter(sid => db.services.some(s => s.id === sid && !s.archived)));
    const stopped = [], started = [], failed = [];
    /* [R3-B-03] 先检环后停服（原序：先停方案外再检环——环存在时停光不启动，失败放大成半破坏态） */
    const members = [...want].map(sid => db.services.find(s => s.id === sid));
    const { order, cycle } = topoSortServices(members);
    if (cycle) return { ok: false, error: t('err.cycle') };
    if (stopOthers !== false) for (const rid of [...running.keys()]) if (!want.has(rid)) { stopServiceById(rid); stopped.push(rid); }
    for (const sid of order) {
      if (running.has(sid)) continue;
      const r = launchServiceById(sid);
      if (r && r.ok) started.push(sid);
      else { const sObj = db.services.find(s => s.id === sid); failed.push({ id: sid, name: (sObj && sObj.name) || sid, error: (r && r.error) || '' }); }   /* [N208-B4] 如实收集失败明细 */
    }
    auditLog('profile.apply', `${p.name} (+${started.length}/-${stopped.length})`);
    if (!failed.length) return { ok: true, started, stopped };
    const errText = failed.map(f => `${f.name}${f.error ? ` (${f.error})` : ''}`).join(', ');
    return { ok: false, partial: (started.length > 0 || stopped.length > 0), started, stopped, failed, error: errText };
  }

  /* [N210-B / M-P1-04] 方案切换异步有界停止版：先检环后停服；逆拓扑逐个 await 有界停止确认退出后再按拓扑启动。
     返回字段与同步 applyProfileById 完全一致；未注入 deps.stopServiceAsync 时回退同步 stopServiceById。 */
  async function applyProfileByIdAsync(id, stopOthers) {
    const db = getDb();
    const p = db.profiles.find(x => x.id === id);
    if (!p) return { ok: false, error: t('err.profileNotFound') };
    const want = new Set(p.serviceIds.filter(sid => db.services.some(s => s.id === sid && !s.archived)));
    const stopped = [], started = [], failed = [];
    const members = [...want].map(sid => db.services.find(s => s.id === sid));
    const { order, cycle } = topoSortServices(members);
    if (cycle) return { ok: false, error: t('err.cycle') };
    const runStopOne = sid => (typeof deps.stopServiceAsync === 'function' ? Promise.resolve(deps.stopServiceAsync(sid)) : Promise.resolve(stopServiceById(sid)));
    if (stopOthers !== false) {
      const toStopSet = new Set([...running.keys()].filter(sid => !want.has(sid)));
      const { order: fullOrder } = topoSortServices((db.services || []).filter(s => s && !s.archived));
      const seq = fullOrder.filter(sid => toStopSet.has(sid));
      for (const sid of [...running.keys()]) if (toStopSet.has(sid) && !seq.includes(sid)) seq.push(sid);
      const stopFailed = [];
      for (const sid of seq.slice().reverse()) {
        let sr = null;
        try { sr = await runStopOne(sid); }
        catch (e) { sr = { ok: false, error: String((e && e.message) || e), exited: false }; }
        /* [N210 R2-04] 与 alert-service 口径一致：已明确 exited:true 且未超时即视为已退出（含 !rec 自退分支 ok:false/notRunning），避免把自行退出误判失败 */
        const confirmed = sr && sr.timedOut !== true && (sr.exited === true || (sr.ok !== false && sr.exited !== false));
        if (confirmed) stopped.push(sid);
        else {
          const sObj = db.services.find(s => s.id === sid);
          stopFailed.push({
            id: sid, name: (sObj && sObj.name) || sid,
            error: String((sr && (sr.error || (sr.timedOut ? 'process exit timeout (not confirmed exited)' : 'process exit not confirmed'))) || 'process exit not confirmed'),
            stopTimeout: !!(sr && sr.timedOut),
          });
        }
      }
      if (stopFailed.length) {
        failed.push(...stopFailed);
        auditLog('profile.apply', `${p.name} (stop unconfirmed: ${stopFailed.length})`);
        const errText = stopFailed.map(f => `${f.name} (${f.error})`).join(', ');
        return { ok: false, partial: stopped.length > 0, started: [], stopped, failed, error: errText };
      }
    }
    for (const sid of order) {
      if (running.has(sid)) continue;
      const r = launchServiceById(sid);
      if (r && r.ok) started.push(sid);
      else { const sObj = db.services.find(s => s.id === sid); failed.push({ id: sid, name: (sObj && sObj.name) || sid, error: (r && r.error) || '' }); }
    }
    auditLog('profile.apply', `${p.name} (+${started.length}/-${stopped.length})`);
    if (!failed.length) return { ok: true, started, stopped };
    const errText = failed.map(f => `${f.name}${f.error ? ` (${f.error})` : ''}`).join(', ');
    return { ok: false, partial: (started.length > 0 || stopped.length > 0), started, stopped, failed, error: errText };
  }

  function saveWorkspace(wRaw) {
    const db = getDb();
    const w = sanitizeDeep(wRaw);
    if (!w || !w.name || !String(w.name).trim()) return { ok: false, error: t('ws.errName') };
    const nw = normalizeWorkspace(w);
    const idx = db.workspaces.findIndex(x => x.id === nw.id);
    if (idx >= 0) db.workspaces[idx] = Object.assign({}, db.workspaces[idx], nw);
    else db.workspaces.push(nw);
    saveDb(); auditLog('workspace.save', nw.name);
    return { ok: true, workspace: nw };
  }

  function deleteWorkspace(p) {
    const db = getDb();
    const { id } = p || {};
    const before = db.workspaces.length;
    db.workspaces = db.workspaces.filter(x => x.id !== id);
    saveDb(); auditLog('workspace.delete', '');
    return { ok: db.workspaces.length < before };
  }

  /* ==================== 自检 / 示例（v7 D1 实修）/ 向导 ==================== */
  function rtShellPwshCandidates() { return require('./runtime-config-lib.js').getRuntimeConfig().shells.windowsPwsh || []; }
  async function selfCheck() {
    const db = getDb();
    return {
      time: new Date().toISOString(), platform, arch, version: app.getVersion(),
      node: whichSync('node'), npm: whichSync('npm'), git: whichSync('git'), docker: whichSync('docker'),
      wsl: platform === 'win32' ? whichSync('wsl') : null,
      ssh: whichSync('ssh'), gh: whichSync('gh'),
      pwsh: whichSync('pwsh') || (rtShellPwshCandidates().find(p => fs.existsSync(p)) || null),
      python: whichSync('python') || whichSync('python3'),
      pty: !!ptyMod, fts: fts.ready, terminals: db.terminals.length, curl: whichSync('curl'),
      ollama: await (async () => {
        try { const c = new AbortController(); const tt = setTimeout(() => c.abort(), 800);
          const ep = require('./runtime-config-lib.js').getRuntimeConfig().endpoints;
          const r = await fetchFn(ep.ollamaTagsUrl, { signal: c.signal });
          clearTimeout(tt); return r.ok ? ep.ollamaOpenAiBaseUrl : null;
        } catch { return null; }
      })(),
    };
  }

  async function writeExampleProject(dir, files) {
    await fsp.mkdir(dir, { recursive: true });
    /* [N208-B6B] 排他创建 wx：绝不覆盖目录内已存在的同名用户文件 */
    for (const [name, content] of Object.entries(files)) {
      try { await fsp.writeFile(path.join(dir, name), content, { encoding: 'utf8', flag: 'wx' }); }
      catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
    }
  }

  function saveServiceDirect(svc, opts) {              /* [v7] D1：直接保存（向导/示例复用 service:save 语义） */
    const db = getDb();
    /* [N208-B6B] 可选规范化 path 去重（仅示例创建启用；migrateImport/seedE2E 允许同目录多命令服务不去重） */
    if (opts && opts.dedupePath === true && svc && svc.path && String(svc.path).trim()) {
      const normOf = p => { const r = path.resolve(String(p)); return platform === 'win32' ? r.toLowerCase() : r; };
      const targetPath = normOf(svc.path);
      const existing = db.services.find(x => x && x.path && normOf(x.path) === targetPath);
      if (existing) return { ok: true, service: existing };
    }
    const now = Date.now();
    const created = normalizeService(Object.assign({
      id: uuid(), icon: { type: 'letter', value: '' }, color: '', type: 'generic',
      commands: [], pinned: false, archived: false, note: '', tags: [], openUrl: '',
      dependsOn: [], health: { type: 'none', port: '', path: '/', interval: 5, timeout: 120, pluginName: '' },
      autoRestart: { enabled: false, maxRetries: 3, backoffSec: 5 },
      env: [], host: 'local', remote: { sshUser: '', sshHost: '', sshPort: 22, path: '' }, graph: null,
      createdAt: now, updatedAt: now,
    }, svc, { id: svc.id || uuid() }));
    created.icon = normalizeIconForStorage(created.icon);
    db.services.push(created);
    if (hasCycle()) { db.services.pop(); return { ok: false, error: t('err.cycle') }; }
    saveDb();
    return { ok: true, service: mapIconSvc(created) };
  }

  async function createExamples(parentDir) {
    if (!parentDir || typeof parentDir !== 'string') return { ok: false, error: t('ex.errDir') };
    let stat; try { stat = await fsp.stat(parentDir); } catch { return { ok: false, error: t('an.noAccess') }; }
    if (!stat.isDirectory()) return { ok: false, error: t('an.notDir') };
    const created = [];
    const pickFreshDir = baseName => {
      for (let i = 1; i < 10000; i++) {
        const label = i === 1 ? baseName : `${baseName}-${i}`;
        const cand = path.join(parentDir, label);
        if (!fs.existsSync(cand)) return cand;
      }
      return path.join(parentDir, `${baseName}-${Date.now()}`);
    };
    if (whichSync('node')) {
      const dir = pickFreshDir('hello-node');
      await writeExampleProject(dir, {
        'package.json': JSON.stringify({ name: 'hello-node', version: '1.0.0', scripts: { start: 'node index.js' } }, null, 2),
        'index.js': `const http = require('http');\nhttp.createServer((q, s) => { s.end('LSM example: hello from node\\n'); }).listen(3100, () => console.log('listening on http://localhost:3100'));\n`,
      });
      const r = saveServiceDirect({ name: 'LSM 示例 · hello-node', path: dir, type: 'node',
        commands: [{ id: uuid(), name: '启动', cmd: 'node index.js', cmdType: 'npm', terminalId: '', enabled: true, exec: 'and' }],
        health: { type: 'http', port: 3100, path: '/' }, note: 'v6 首启向导创建的示例服务' }, { dedupePath: true });
      if (r.ok) created.push(path.basename(dir));
    }
    const py = whichSync('python') || whichSync('python3');
    if (py) {
      const dir = pickFreshDir('hello-python');
      await writeExampleProject(dir, {
        'app.py': `from http.server import BaseHTTPRequestHandler, HTTPServer\n\nclass H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200); self.end_headers(); self.wfile.write(b'LSM example: hello from python\\n')\n\nHTTPServer(('127.0.0.1', 3200), H).serve_forever()\n`,
      });
      const cmd = whichSync('python') ? 'python app.py' : 'python3 app.py';
      const r = saveServiceDirect({ name: 'LSM 示例 · hello-python', path: dir, type: 'python',
        commands: [{ id: uuid(), name: '启动', cmd, cmdType: 'python', terminalId: '', enabled: true, exec: 'and' }],
        health: { type: 'http', port: 3200, path: '/' }, note: 'v6 首启向导创建的示例服务' }, { dedupePath: true });
      if (r.ok) created.push(path.basename(dir));
    }
    auditLog('examples.create', created.join(','));
    return { ok: true, created, dir: parentDir };
  }

  /* [N60] 主进程核心 IPC 迁入：审计、i18n、新窗口、migrate、e2e 钩子 */
  function getAudit() { const db = getDb(); return (db.audit || []).slice(0, 1000); }   /* [UC-083] 与 auditLog 1000 条 ring 上限及手册一致 */
  function clearAudit() { const db = getDb(); db.audit = []; saveDb(); return { ok: true }; }
  function getI18n() { return { dict: loadI18n(), lang: resolvedLang() }; }
  function newWindow(wsId) { return openNewWindow(wsId || ''); }
  function migrateScan(pRaw) {
    const p = sanitizeDeep(pRaw) || {};
    const kind = String(p.kind || '');
    const arg = String(p.path || '');
    const defaults = {
      'pm2-dump': path.join(os.homedir(), '.pm2', 'dump.pm2'),
      'systemd': process.platform === 'linux' ? '/etc/systemd/system' : null,
    };
    const target = arg || defaults[kind] || '';
    if (!kind || (['pm2-ecosystem', 'compose', 'supervisor'].includes(kind) && !target)) return { ok: false, error: t('mg.errPath') };
    return new Promise(resolve => {
      /* [N208-B6B] 迁移扫描超时与输出字节上限：settled 单次守卫 + clearTimeout 不驻留 */
      const timeoutMs = Number(deps.migrateTimeoutMs) > 0 ? Number(deps.migrateTimeoutMs) : 15000;
      const maxOutput = Number(deps.migrateMaxOutput) > 0 ? Number(deps.migrateMaxOutput) : 4 * 1024 * 1024;
      const spawnImpl = typeof deps.spawnFn === 'function' ? deps.spawnFn : spawn;
      let settled = false, timer = null;
      const finish = r => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(r); };
      let c;
      try {
        c = spawnImpl(process.execPath, [path.join(__dirname, 'migrate-parse.js'), kind, target],
          { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), windowsHide: true });
      } catch (e0) { return finish({ ok: false, error: String((e0 && e0.message) || e0) }); }
      const stopChild = () => { try { c.kill(); } catch {} };
      timer = setTimeout(() => { stopChild(); finish({ ok: false, error: 'migrate scan timeout' }); }, timeoutMs);
      if (timer.unref) timer.unref();
      let out = '', err = '';
      const onOut = d => {
        if (settled) return;
        out += d;
        if (out.length > maxOutput) { stopChild(); finish({ ok: false, error: '迁移扫描输出超限' }); }
      };
      c.stdout.on('data', onOut);
      c.stderr.on('data', d => {
        if (settled) return;
        err += d;
        if (err.length > maxOutput) { stopChild(); finish({ ok: false, error: '迁移扫描输出超限' }); }
      });
      c.on('error', e2 => finish({ ok: false, error: e2.message }));
      c.on('close', () => {
        if (settled) return;
        try { finish(JSON.parse(out)); } catch { finish({ ok: false, error: (err || out).slice(0, 300) }); }
      });
    });
  }
  function migrateImport(pRaw) {
    const items = (sanitizeDeep(pRaw) || {}).items || [];
    let n = 0;
    for (const it of items) {
      if (!it || !it.name || !it.cwd || !it.cmd) continue;
      const r = saveServiceDirect({ name: String(it.name).slice(0, 60), path: it.cwd, type: it.type || 'generic',
        commands: [{ id: uuid(), name: '启动', cmd: it.cmd, cmdType: 'generic', terminalId: '', enabled: true, exec: 'and' }],
        note: `导入自 ${it.source}`, health: it.port ? { type: 'tcp', port: it.port, path: '/' } : { type: 'none' } });
      if (r.ok) n++;
    }
    auditLog('migrate.import', `${n}/${items.length}`);
    return { ok: true, n };
  }
  function seedE2E(p) {
    return saveServiceDirect(Object.assign({ name: 'e2e-service', path: os.tmpdir(), commands: [{ id: uuid(), cmd: 'echo hi', cmdType: 'generic', enabled: true, exec: 'and' }] }, sanitizeDeep(p) || {}));
  }
  function seedE2EProposals(pRaw) {
    const db = getDb();
    const p = sanitizeDeep(pRaw) || {};
    const sid = (db.services.filter(s => !s.archived)[0] || {}).id || 'x';
    const action = p.action === 'prune-logs' ? 'prune-logs' : 'restart';   /* [N127 R272/R276] 可指定安全动作（prune-logs）供 PWA 批量审批 E2E，默认保持 restart */
    db.agentProposals = db.agentProposals || [];
    for (let i = 0; i < Math.min(10, +p.n || 2); i++)
      db.agentProposals.unshift({ id: `e2ep${i}-${Date.now()}`, action, serviceId: sid,
        reason: 'e2e batch', dryDesc: `e2e proposal ${i}`, status: 'pending', ts: Date.now() });
    saveDb(true);
    return { ok: true, n: Math.min(10, +p.n || 2) };
  }

  function seedE2EBenchLogs(pRaw) {     /* [N118 R296] E2E 双钩子：填充日志环（不落盘/不广播）供日志面板渲染与离线场景断言 */
    const p = sanitizeDeep(pRaw) || {};
    const n = Math.min(5000, Math.max(1, Number(p.n) || 100));
    const serviceId = String(p.serviceId || '').slice(0, 64) || ('e2e-bench-' + uuid().slice(0, 8));
    let ring = logBuf.get(serviceId);
    if (!ring) { ring = new RingBuffer(3000); logBuf.set(serviceId, ring); }
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      const color = i % 3 === 0 ? '\x1b[32m' : i % 3 === 1 ? '\x1b[33m' : '';
      ring.push({ ts: now, stream: i % 5 === 0 ? 'stderr' : 'stdout', text: `${color}[bench] line ${i} ok\x1b[0m` });
    }
    return { ok: true, serviceId, n };
  }

  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js（[N60] 主进程核心 IPC 收口） */
    ipcHandle('system:selfcheck', () => selfCheck());
    ipcHandle('examples:create', (e, parentDir) => createExamples(parentDir));
    ipcHandle('data:get', () => getDataPayload());
    ipcHandle('service:save', (e, svcRaw) => saveService(svcRaw));
    ipcHandle('service:archive', (e, p) => archiveService(p));
    ipcHandle('service:delete', (e, p) => deleteService(p));
    ipcHandle('service:getLogs', (e, serviceId) => getServiceLogs(serviceId));
    ipcHandle('service:clearLogs', (e, serviceId) => clearServiceLogs(serviceId));
    ipcHandle('profile:save', (e, pRaw) => saveProfile(pRaw));
    ipcHandle('profile:delete', (e, p) => deleteProfile(p));
    ipcHandle('profile:apply', (e, p) => applyProfileByIdAsync((p || {}).id, (p || {}).stopOthers));
    ipcHandle('workspace:save', (e, wRaw) => saveWorkspace(wRaw));
    ipcHandle('workspace:delete', (e, p) => deleteWorkspace(p));
    ipcHandle('audit:get', () => getAudit());
    ipcHandle('audit:clear', () => clearAudit());
    ipcHandle('i18n:get', () => getI18n());
    ipcHandle('workspace:newWindow', (e, wsId) => newWindow(wsId));
    ipcHandle('migrate:scan', (e, pRaw) => migrateScan(pRaw));
    ipcHandle('migrate:import', (e, pRaw) => migrateImport(pRaw));
    if (e2e) {
      ipcHandle('e2e:seed', (e, p) => seedE2E(p));
      ipcHandle('e2e:seedProposals', (e, pRaw) => seedE2EProposals(pRaw));
      ipcHandle('e2e:benchLogs', (e, pRaw) => seedE2EBenchLogs(pRaw));
    }
  }

  return {
    getDataPayload, saveService, archiveService, deleteService, getServiceLogs, clearServiceLogs,
    releaseServiceResources, saveProfile, deleteProfile, applyProfileById, applyProfileByIdAsync, saveWorkspace, deleteWorkspace,
    selfCheck, saveServiceDirect, createExamples, getAudit, clearAudit, getI18n, newWindow,
    migrateScan, migrateImport, seedE2E, seedE2EProposals, seedE2EBenchLogs, registerIpc,
  };
}

module.exports = { createDataService };
