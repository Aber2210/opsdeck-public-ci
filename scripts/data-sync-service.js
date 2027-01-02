/** [N44] 导入导出 / WebDAV 同步领域服务（自 main.js 迁出）：
 *  备份导入合并（脱敏/凭据保留/环检测/id 逃逸修复）、导出掩码与文件对话框、
 *  WebDAV 认证/URL/失败入队/推送/拉取与重试。
 *  主进程状态/依赖经 deps 注入：getDb()、saveDb()、uuid()、hasCycle()、t()、auditLog()、
 *  send()、resolveEnvValue()、outboundOk()、dialog、getAnyWin()、getDownloadsDir()、
 *  snapshotConfigBase()、configPushNow()、cfgsvcPushNow()；可选 fetchFn 供单测。
 *  IPC 注册已迁入本文件 registerIpc（main.js 调用 dataSyncSvc.registerIpc(ipcHandle)）。 */   /* [B11/SOL-127] */
const fsp = require('fs/promises');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitizeDeep, maskSettings, snapshotSecrets, restoreSecrets, mergeShallow, readBodyCappedBuffer, writeJsonAtomic } = require('./util-lib.js');
const { normalizeService, normalizeProfile, normalizeWorkspace, normalizeFedProfile, isValidServiceId } = require('./normalize-lib.js');

const ICON_EXTS = new Set(['.png', '.jpg', '.jpeg', '.svg', '.webp', '.ico', '.gif', '.bmp']);
const MAX_ICON_BYTES = 512 * 1024;
const MAX_BUNDLE_RAW_BYTES = 20 * 1024 * 1024;

/* [N209-A] 导入图标魔数/内容白名单校验（防任意字节伪装图片扩展名落盘） */
function isValidImageBuffer(ext, buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return false;
  switch (ext) {
    case '.png': return buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    case '.jpg': case '.jpeg': return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case '.gif': return buf.length >= 4 && buf.toString('ascii', 0, 4) === 'GIF8';
    case '.webp': return buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
    case '.bmp': return buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d;
    case '.ico': return buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00;
    case '.svg': {
      const head = buf.subarray(0, 1024).toString('utf8').toLowerCase();
      return head.includes('<svg') && !buf.toString('utf8').toLowerCase().includes('<script');
    }
    default: return false;
  }
}

function createDataSyncService(deps) {
  const {
    getDb, saveDb, uuid, hasCycle, t, auditLog, send, resolveEnvValue, outboundOk,
    dialog, getAnyWin, getDownloadsDir, snapshotConfigBase, configPushNow, cfgsvcPushNow,
    fetchFn = (...a) => fetch(...a),
  } = deps;

  const MACHINE_SETTINGS_KEYS = ['openAtLogin', 'lan', 'metrics', 'api'];   /* [N200 RA4] 监听绑定/端口/登录自启属本机运行态配置 */
  function applyImportedData(imported, opts = {}) {
    const db = getDb();
    /* [S-03] 入口消毒：data:import / sync:pull 的远端内容直达此处，必须剥离 __proto__/constructor/prototype，
       否则 Object.assign 合并 settings 时可实现原型污染（→ agent autoApprove RCE 链） */
    if (!imported || typeof imported !== 'object') return { ok: false, error: 'invalid backup' };
    /* [N209-A] iconsBundle 的 base64 常超过 sanitizeDeep 单字符串 20 万字符截断阈值：先从原对象引用取出，导入合并完成后逐图标严格校验 */
    let rawIconsBundle = null;
    try { rawIconsBundle = imported.iconsBundle && typeof imported.iconsBundle === 'object' && !Array.isArray(imported.iconsBundle) ? imported.iconsBundle : null; } catch { rawIconsBundle = null; }
    imported = sanitizeDeep(imported);
    if (!Array.isArray(imported.services) && !Array.isArray(imported.terminals)) return { ok: false, error: 'invalid backup' };
    const keepLocalSettings = !!(opts && opts.keepLocalSettings === true);
    const deferSave = !!(opts && opts.deferSave === true);
    const prevSettingsSnapshot = JSON.parse(JSON.stringify(db.settings || {}));
    let addS = 0, updS = 0, addT = 0;
    /* [R3-B-03] 依赖环防护：先在副本上合并服务，hasCycle() 不过则整体回滚（对齐 service:save 的拒环语义）；
       原实现直写 db.services 且无环检，含环备份导入后 topoSort 拒绝启动，实例陷入"有服务起不来" */
    const servicesBackup = db.services;
    db.services = [...db.services];
    const touchedServices = [];
    const svcIdMap = new Map();   /* [N208-B1] 导入原服务 id → 实际入库 id（含重生成 uuid 与按原 id 更新） */
    for (const s of (imported.services || [])) {
      if (!s || !s.path) continue;
      /* [F-01] id 路径逃逸防护：缺失/非法 id（如 ..\..\pwn）在 normalizeService 前一律重生成 uuid，
         否则日志 sink（pushLog/rotateIfNeeded/restoreLogs）按 id 裸拼路径会越出 logsDir 读写任意文件 */
      const origId = typeof s.id === 'string' ? s.id : '';
      if (!s.id || !isValidServiceId(s.id)) s.id = uuid();
      const sv = normalizeService(Object.assign({}, s));
      if (origId) svcIdMap.set(origId, sv.id);
      svcIdMap.set(sv.id, sv.id);
      const idx = db.services.findIndex(x => x.id === sv.id);
      if (idx >= 0) { db.services[idx] = Object.assign({}, db.services[idx], sv); updS++; touchedServices.push(db.services[idx]); }
      else { db.services.push(sv); addS++; touchedServices.push(sv); }
    }
    for (const sv of touchedServices) {   /* [N208-B1] dependsOn 同步重映射并剔除悬空/自引用 */
      if (!Array.isArray(sv.dependsOn)) continue;
      const mapped = sv.dependsOn.map(dep => (svcIdMap.has(dep) ? svcIdMap.get(dep) : (db.services.some(x => x.id === dep) ? dep : null)));
      sv.dependsOn = [...new Set(mapped.filter(Boolean))].filter(dep => dep !== sv.id);
    }
    if (hasCycle()) { db.services = servicesBackup; return { ok: false, error: t('err.cycle') }; }
    /* [N200 RA4] 终端按 path 归并；同 id 不同 path 重生成新 id；建立 oldId → resolvedLocalId 映射并回写所有被合并服务的
       commands[].terminalId，消除原实现「终端被去重或 id 重生成后命令仍引用旧远端 id」的悬空引用 */
    const termIdMap = new Map();
    for (const tm of (imported.terminals || [])) {
      if (!tm || !tm.path) continue;
      const origId = typeof tm.id === 'string' ? tm.id : '';
      const byPath = db.terminals.find(x => x.path === tm.path);
      if (byPath) {
        if (origId) termIdMap.set(origId, byPath.id);
        continue;
      }
      if (!tm.id || !isValidServiceId(tm.id) || db.terminals.some(x => x.id === tm.id)) tm.id = uuid();
      if (origId) termIdMap.set(origId, tm.id);
      db.terminals.push(tm); addT++;
    }
    for (const sv of touchedServices) {
      for (const c of (sv.commands || [])) {
        const tid = c && c.terminalId ? String(c.terminalId) : '';
        if (!tid) continue;
        if (termIdMap.has(tid)) c.terminalId = termIdMap.get(tid) || '';
        else if (!db.terminals.some(x => x.id === tid)) c.terminalId = '';
      }
    }
    /* [N208-B1] profiles/workspaces/templates/fedProfiles 合并：同 id 更新、新 id 添加，serviceIds 按 svcIdMap 重映射并剔除悬空引用 */
    if (!Array.isArray(db.profiles)) db.profiles = [];
    if (!Array.isArray(db.workspaces)) db.workspaces = [];
    if (!Array.isArray(db.templates)) db.templates = [];
    const localSvcIds = new Set(db.services.map(x => x.id));
    const remapServiceRefs = ids => [...new Set((Array.isArray(ids) ? ids : [])
      .map(id => (svcIdMap.has(id) ? svcIdMap.get(id) : (localSvcIds.has(id) ? id : null)))
      .filter(Boolean))];
    for (const p of (Array.isArray(imported.profiles) ? imported.profiles : [])) {
      if (!p || typeof p !== 'object' || !p.id || !p.name) continue;
      const idx = db.profiles.findIndex(x => x.id === p.id);
      if (idx >= 0) {
        const localId = db.profiles[idx].id;
        const np = normalizeProfile(Object.assign({}, db.profiles[idx], p, { id: localId }));
        np.serviceIds = remapServiceRefs(p.serviceIds !== undefined ? p.serviceIds : db.profiles[idx].serviceIds);
        db.profiles[idx] = Object.assign({}, db.profiles[idx], np, { id: localId, serviceIds: np.serviceIds });
      } else {
        const np = normalizeProfile(Object.assign({}, p));
        np.serviceIds = remapServiceRefs(p.serviceIds);
        db.profiles.push(np);
      }
    }
    for (const w of (Array.isArray(imported.workspaces) ? imported.workspaces : [])) {
      if (!w || typeof w !== 'object') continue;
      const nw = normalizeWorkspace(w);
      const idx = w.id ? db.workspaces.findIndex(x => x.id === w.id || x.id === nw.id) : -1;
      if (idx >= 0) db.workspaces[idx] = Object.assign({}, db.workspaces[idx], nw, { id: db.workspaces[idx].id });
      else db.workspaces.push(nw);
    }
    for (const tpl of (Array.isArray(imported.templates) ? imported.templates : [])) {
      if (!tpl || typeof tpl !== 'object' || !String(tpl.name || '').trim()) continue;
      const idx = db.templates.findIndex(x => (tpl.id && x.id && x.id === tpl.id) || (x.name && x.name === tpl.name));
      if (idx >= 0) db.templates[idx] = Object.assign({}, db.templates[idx], tpl, { name: String(tpl.name) });
      else db.templates.push(Object.assign({}, tpl));
    }
    if (Array.isArray(imported.fedProfiles)) {
      if (!Array.isArray(db.fedProfiles)) db.fedProfiles = [];
      for (const fp of imported.fedProfiles) {
        if (!fp || typeof fp !== 'object' || !fp.id) continue;
        const nf = normalizeFedProfile(fp);
        const idx = db.fedProfiles.findIndex(x => x.id === fp.id || x.id === nf.id);
        if (idx >= 0) db.fedProfiles[idx] = Object.assign({}, db.fedProfiles[idx], nf, { id: db.fedProfiles[idx].id });
        else db.fedProfiles.push(nf);
      }
    }
    if (imported.settings) {
      /* [S-03/Q-05] 统一一层深合并（原为整体替换）；[F-06] 本机凭据保留：merge 前按 SECRET_PATHS 逐路径
         取样、merge 后逐路径回写——原 keep 列表在 merge 后取样（值已被掩码空值覆盖，恒无操作），
         官方导出→导入往返即静默清空全部凭据字段，且仅手抄 4 项 */
      const saved = snapshotSecrets(db.settings);
      const hadLocalCrash = !!(db.settings && Object.prototype.hasOwnProperty.call(db.settings, 'crash'));
      const localCrash = hadLocalCrash ? JSON.parse(JSON.stringify(db.settings.crash)) : undefined;
      const localMachine = {};
      for (const k of MACHINE_SETTINGS_KEYS) if (Object.prototype.hasOwnProperty.call(db.settings || {}, k)) localMachine[k] = JSON.parse(JSON.stringify(db.settings[k]));
      db.settings = mergeShallow(db.settings, imported.settings);
      restoreSecrets(db.settings, saved);
      /* [B06/SOL-058] settings.crash 为本机专有出站上报设置：导入/拉取合并时不被远端掩码空 crash 覆盖 */
      if (hadLocalCrash) db.settings.crash = localCrash; else delete db.settings.crash;
      if (keepLocalSettings) for (const k of MACHINE_SETTINGS_KEYS) if (Object.prototype.hasOwnProperty.call(localMachine, k)) db.settings[k] = localMachine[k];
    }
    /* [N209-A] 在 hasCycle 与合并完成之后恢复图标（失败回滚语义不冲突）；只绑定本次导入新增/更新服务的映射后真实 id */
    try { restoreImportedIcons(rawIconsBundle, svcIdMap, touchedServices); }
    catch (e) { try { console.warn('[LSM] iconsBundle restore failed:', (e && e.message) || e); } catch {} }
    /* [N208-B1] deferSave:true 由异步入口负责落盘与 audit（避免 150ms 防抖 audit 写覆盖 .bak，且写失败可整体回滚） */
    if (!deferSave) {
      try { Promise.resolve(saveDb(true)).catch(() => {}); } catch (e) { try { console.warn('[LSM] import save failed:', e && e.message || e); } catch {} }
      notifySettingsImported(imported, prevSettingsSnapshot);
      auditLog('data.import', `+${addS}/~${updS}`);
    }
    return { ok: true, added: addS, updated: updS, terminals: addT };
  }

  function getIconsDir() {
    try {
      const raw = typeof deps.iconsDirFn === 'function' ? deps.iconsDirFn()
        : (typeof deps.iconsDir === 'function' ? deps.iconsDir() : (typeof deps.iconsDir === 'string' && deps.iconsDir ? deps.iconsDir : ''));
      if (raw) return path.resolve(String(raw));
      if (deps.app && typeof deps.app.getPath === 'function') return path.join(deps.app.getPath('userData'), 'icons');
      const ud = userDataDirOf();
      if (ud) return path.join(ud, 'icons');
    } catch {}
    return '';
  }

  function buildIconsBundle() {
    const bundle = {};
    const iconDir = getIconsDir();
    const db = getDb();
    let totalRaw = 0;
    for (const s of ((db && db.services) || [])) {
      try {
        if (!s || !s.icon || s.icon.type !== 'file' || !s.icon.value) continue;
        const val = String(s.icon.value);
        const cands = [];
        if (path.basename(val) === val) { if (iconDir) cands.push(path.join(iconDir, val)); }
        else { cands.push(val); if (iconDir) cands.push(path.join(iconDir, path.basename(val))); }
        let fp = '';
        for (const c of cands) {
          try { if (fs.existsSync(c) && fs.statSync(c).isFile()) { fp = c; break; } } catch {}
        }
        if (!fp) continue;
        const ext = path.extname(fp).toLowerCase();
        if (!ICON_EXTS.has(ext)) continue;
        const size = fs.statSync(fp).size;
        if (size <= 0 || size > MAX_ICON_BYTES) continue;
        if (totalRaw + size > MAX_BUNDLE_RAW_BYTES) continue;   /* 累计原始字节预算上限 20MB，防爆 JSON */
        const buf = fs.readFileSync(fp);
        totalRaw += buf.length;
        bundle[String(s.id)] = { name: path.basename(fp).replace(/[^\w.-]/g, '_'), data: buf.toString('base64') };
      } catch (e) { try { console.warn('[LSM] export icon skipped:', (e && e.message) || e); } catch {} }
    }
    return bundle;
  }

  function restoreImportedIcons(rawIconsBundle, svcIdMap, touchedServices) {
    if (!rawIconsBundle || typeof rawIconsBundle !== 'object' || Array.isArray(rawIconsBundle)) return;
    const iconDir = getIconsDir();
    if (!iconDir) return;
    const touchedById = new Map();
    for (const s of (touchedServices || [])) if (s && s.id) touchedById.set(s.id, s);
    const warnSkip = (key, reason) => { try { console.warn(`[LSM] iconsBundle skip (${key}): ${reason}`); } catch {} };
    for (const [srcKey, entry] of Object.entries(rawIconsBundle)) {
      try {
        const mappedId = svcIdMap && svcIdMap.has(srcKey) ? svcIdMap.get(srcKey) : null;
        if (!mappedId || !touchedById.has(mappedId)) { warnSkip(srcKey, 'not imported in this batch'); continue; }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.data !== 'string') { warnSkip(srcKey, 'invalid entry'); continue; }
        if (!entry.data.length || entry.data.length > 800 * 1024) { warnSkip(srcKey, 'base64 length out of range'); continue; }
        const ext = path.extname(String(entry.name || '')).toLowerCase();
        if (!ICON_EXTS.has(ext)) { warnSkip(srcKey, 'extension not allowed'); continue; }
        const buf = Buffer.from(entry.data, 'base64');
        if (!buf.length || buf.length > MAX_ICON_BYTES) { warnSkip(srcKey, 'decoded size out of range'); continue; }
        if (!isValidImageBuffer(ext, buf)) { warnSkip(srcKey, 'magic/content check failed'); continue; }
        fs.mkdirSync(iconDir, { recursive: true });
        /* 绝不使用 entry.name 拼路径：纯随机 uuid 文件名 + 白名单扩展名，彻底防路径穿越 */
        const destName = crypto.randomUUID() + ext;
        fs.writeFileSync(path.join(iconDir, destName), buf);
        touchedById.get(mappedId).icon = { type: 'file', value: path.basename(destName) };
      } catch (e) { warnSkip(srcKey, (e && e.message) || String(e)); }
    }
  }

  function notifySettingsImported(imported, prevSettingsSnapshot) {
    const db = getDb();
    /* [N200 RA4] 设置实际变化时通知主进程重挂运行态副作用（开机自启/LAN/API/metrics 监听/热键/托盘/OTel 等），杜绝 DB 显示开而运行时未开 */
    if (imported && imported.settings && typeof deps.onSettingsImported === 'function' && JSON.stringify(prevSettingsSnapshot) !== JSON.stringify(db.settings)) {
      try { deps.onSettingsImported(prevSettingsSnapshot, db.settings); } catch (e) { try { console.warn('[LSM] import runtime settings apply failed:', e && e.message || e); } catch {} }
    }
  }
  function restoreDbSnapshotInPlace(beforeSnap) {
    const db = getDb();
    if (!db || typeof db !== 'object' || !beforeSnap) return;
    for (const k of Object.keys(db)) delete db[k];
    Object.assign(db, JSON.parse(JSON.stringify(beforeSnap)));   /* 原地回滚同一对象引用，外部 getDb() 引用不失效 */
  }
  function userDataDirOf() {
    try {
      if (typeof deps.userDataDir === 'string' && deps.userDataDir) return deps.userDataDir;
      if (typeof deps.getUserDataDir === 'function') { const d = deps.getUserDataDir(); if (d) return d; }
      if (deps.app && typeof deps.app.getPath === 'function') { const d = deps.app.getPath('userData'); if (d) return d; }
      if (saveDb && typeof saveDb.userDataDir === 'function') return saveDb.userDataDir();
    } catch {}
    return '';
  }
  let preImportSeq = 0;
  async function writePreImportSnapshot(beforeSnap) {
    const dir = userDataDirOf();
    if (!dir) return null;
    try {
      await fsp.mkdir(dir, { recursive: true });
      const target = path.join(dir, `data.json.pre-import-${Date.now()}-${++preImportSeq}`);
      try { await fsp.copyFile(path.join(dir, 'data.json'), target); }
      catch { await writeJsonAtomic(target, JSON.stringify(beforeSnap, null, 2)); }   /* 磁盘尚无 data.json 时用内存导入前快照 */
      return target;
    } catch (e) {
      try { console.warn('[LSM] pre-import 备份写入失败:', (e && e.message) || e); } catch {}
      return null;
    }
  }
  async function persistImportedAsync(imported, r, beforeSnap, errWrap) {
    try { await saveDb(true); }
    catch (e) {
      restoreDbSnapshotInPlace(beforeSnap);
      const msg = String((e && e.message) || e);
      return { ok: false, error: typeof errWrap === 'function' ? errWrap(msg) : '保存失败：' + msg };
    }
    notifySettingsImported(imported, (beforeSnap && beforeSnap.settings) || {});
    auditLog('data.import', `+${r.added}/~${r.updated}`);
    return r;
  }
  function maskedDb() {
    const clone = JSON.parse(JSON.stringify(getDb()));
    /* [F-02] 掩码单源：maskSettings 按 util-lib SECRET_PATHS 全量置空——原手工清单漏
       update.ghToken/metrics.token（PAT 明文进导出与 WebDAV 上行）与 federation.manual[].token 漂移；
       '' 形掩码保持导出/上行格式不变。 [F-24] 原 notify.webhook.ntfyToken 死字段行随手工清单一并删除 */
    clone.settings = maskSettings(clone.settings, '');
    /* crash 端点非凭据但属出站面（渲染态需可见），仅导出/上行路径整体清空，不进 SECRET_PATHS */
    if (clone.settings && clone.settings.crash) clone.settings.crash = { endpoint: '', enabled: false };
    clone.history = [];
    clone.pluginPins = {};
    return clone;
  }
  async function exportData() {
    const r = await dialog.showSaveDialog(getAnyWin(), {
      title: t('st.export'),
      defaultPath: path.join(getDownloadsDir() || '', `opsdeck-backup-${new Date().toISOString().slice(0, 10)}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return null;
    /* [N208-B6B] 明文敏感 env（未用 ${SECRET:...} 保险库引用）导出前显式确认；mock dialog 无 showMessageBox 时能力守卫跳过 */
    let plainCount = 0;
    for (const s of (getDb().services || [])) {
      for (const row of (s && Array.isArray(s.env) ? s.env : [])) {
        if (row && /(PASSWORD|TOKEN|SECRET|KEY)/i.test(String(row.key || '')) && String(row.value || '') && !String(row.value).includes('${SECRET:')) plainCount++;
      }
    }
    if (plainCount > 0 && dialog && typeof dialog.showMessageBox === 'function') {
      const mb = await dialog.showMessageBox(getAnyWin(), {
        type: 'warning',
        buttons: ['继续导出', '取消导出'],
        defaultId: 0, cancelId: 1,
        title: '明文敏感环境变量导出确认',
        message: `本次备份包含 ${plainCount} 条明文敏感环境变量（密码/Token/密钥）。明文落盘后可能被他人读取，建议改用保险库引用。是否继续导出？`,
      });
      if (mb && mb.response === 1) return null;
    }
    const out = maskedDb();
    const iconsBundle = buildIconsBundle();   /* [N209-A] 跨机 file 图标随备份打包；为空不加键、maskedDb() 保持原顶层形状 */
    if (Object.keys(iconsBundle).length > 0) out.iconsBundle = iconsBundle;
    await fsp.writeFile(r.filePath, JSON.stringify(out, null, 2), 'utf-8');
    auditLog('data.export', r.filePath);
    return r.filePath;
  }
  async function importData(opts = {}) {
    const keepLocalSettings = !opts || opts.keepLocalSettings !== false;   /* [N200 RA4] 本机备份恢复默认保护监听端口/自启等机器项 */
    const r = await dialog.showOpenDialog(getAnyWin(), { title: t('st.import'), filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return null;
    let imported;
    try { imported = JSON.parse(await fsp.readFile(r.filePaths[0], 'utf-8')); }
    catch (e) { return { ok: false, error: e.message }; }
    const beforeSnap = JSON.parse(JSON.stringify(getDb()));
    await writePreImportSnapshot(beforeSnap);   /* 合并前写独立快照（不在滚动 .bak 链内，不会被后续 audit 写覆盖） */
    const ir = applyImportedData(imported, { keepLocalSettings, deferSave: true });
    if (!ir || !ir.ok) { restoreDbSnapshotInPlace(beforeSnap); return ir || { ok: false, error: 'import failed' }; }
    return persistImportedAsync(imported, ir, beforeSnap);
  }
  function syncAuthHeader() {
    const db = getDb();
    const s = db.settings.sync || {};
    if (s.username) return { Authorization: 'Basic ' + Buffer.from(`${s.username}:${resolveEnvValue(s.password)}`).toString('base64') };   /* [S-11 深化] */
    return {};
  }
  function syncUrl() {
    const u = String((getDb().settings.sync || {}).url || '').trim().replace(/\/+$/, '');
    return u ? u + '/data.json' : '';
  }
  function enqueueSync(target, error, dir, extra) {
    const db = getDb();
    db.syncQueue = (db.syncQueue || []).filter(q => q.target !== target);
    /* [B06/SOL-008] 队列项记录方向 dir（'push' | 'pull'），retrySyncNow 严格按方向分发 */
    const item = { target, ts: Date.now(), error: String(error || '').slice(0, 200) };
    if (dir === 'push' || dir === 'pull') item.dir = dir;
    if (extra && typeof extra === 'object' && typeof extra.mutationId === 'string' && extra.mutationId && extra.mutationId.length <= 128) item.mutationId = extra.mutationId;   /* [UC-039] 重试沿用幂等键 */
    db.syncQueue.push(item);
    if (db.syncQueue.length > 4) db.syncQueue.splice(0, db.syncQueue.length - 4);
    saveDb();
    send('sync:queue', db.syncQueue);
  }
  /* [CA-12/UC-040] WebDAV 超时上限：优先 settings.sync.timeoutMs，其次注入 webdavTimeoutMs，默认 15s，钳制 1s~120s */
  function syncTimeoutMs() {
    const s = (getDb().settings || {}).sync || {};
    const raw = Number(s.timeoutMs) || Number(deps.webdavTimeoutMs) || 15000;
    return Math.min(120000, Math.max(1000, raw));
  }
  function fetchErrMsg(e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return 'sync timeout or aborted';
    return String((e && e.message) || e);
  }
  async function webdavPushNow() {
    const url = syncUrl();
    if (!url) return { ok: false, error: t('sy.err', { msg: 'URL' }) };
    if (!outboundOk(url)) return { ok: false, error: t('sy.err', { msg: 'URL 不允许（协议须 http/https 且不含凭据）' }) };   /* [R309] */
    try {
      const res = await fetchFn(url, { method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, syncAuthHeader()), body: JSON.stringify(maskedDb(), null, 2), signal: AbortSignal.timeout(syncTimeoutMs()) });
      if (!res.ok) { enqueueSync('webdav', 'HTTP ' + res.status, 'push'); return { ok: false, error: t('sy.err', { msg: 'HTTP ' + res.status }) }; }   /* [B06/SOL-008] 推送失败入 push 队列 */
      auditLog('sync.push', '');
      return { ok: true };
    } catch (e) { const msg = fetchErrMsg(e); enqueueSync('webdav', msg, 'push'); return { ok: false, error: t('sy.err', { msg }) }; }
  }
  let retryInFlight = false;
  async function retrySyncNow(opts = {}) {
    if (retryInFlight) return { ok: true, skipped: 'inflight' };   /* [N208-B1] 单飞守卫：并发手动/定时触发直接跳过，不重复发请求 */
    const includePull = !opts || opts.includePull !== false;
    const db = getDb();
    if (!Array.isArray(db.syncQueue) || !db.syncQueue.length) return { ok: true, results: [] };   /* [N202] 空队列早退，避免 5 分钟定时器空写 data.json 与 .bak */
    retryInFlight = true;
    try {
      const out = [];
      const succeededItems = new Set();   /* 只移除本次实际执行且成功的原队列项，保留失败项与跳过的 pull 项 */
      for (const q of (db.syncQueue || [])) {
        if (!includePull && q && q.target === 'webdav' && q.dir === 'pull') continue;
        let r;
        try {
          if (q.target === 'git' || q.target === 'cfgsvc' || q.target === 'svc') {
            const handlers = (typeof deps.getSyncRetryHandlers === 'function') ? deps.getSyncRetryHandlers() : (deps.syncRetryHandlers || null);
            const key = q.target === 'git' ? 'git' : 'cfgsvc';
            if (handlers && typeof handlers[key] === 'function') r = await handlers[key](q);
            else r = q.target === 'git' ? await configPushNow(false) : await cfgsvcPushNow(q.mutationId);
          } else {
            r = (q.dir === 'pull' ? await syncPull() : await webdavPushNow());   /* [B06/SOL-008] dir=pull 重试走拉取(GET)，绝不改发 PUT 覆盖远端 */
          }
        } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
        out.push({ target: q.target, ok: !!(r && r.ok) });
        if (r && r.ok) succeededItems.add(q);
      }
      db.syncQueue = (db.syncQueue || []).filter(q => !succeededItems.has(q));
      saveDb();
      send('sync:queue', db.syncQueue);
      return { ok: true, results: out };
    } finally {
      retryInFlight = false;
    }
  }
  function queueStatus() { return getDb().syncQueue || []; }
  async function syncPull() {
    const url = syncUrl();
    if (!url) return { ok: false, error: t('sy.err', { msg: 'URL' }) };
    if (!outboundOk(url)) return { ok: false, error: t('sy.err', { msg: 'URL 不允许（协议须 http/https 且不含凭据）' }) };   /* [R309] */
    const beforeSnap = JSON.parse(JSON.stringify(getDb()));
    /* [CA-13/UC-041] 只有响应限额读取、JSON 解析、导入与落盘全部成功后才推进 configBase；失败原地回滚恢复内存快照 */
    try {
      const res = await fetchFn(url, { headers: syncAuthHeader(), signal: AbortSignal.timeout(syncTimeoutMs()) });
      if (!res.ok) return { ok: false, error: t('sy.err', { msg: 'HTTP ' + res.status }) };
      auditLog('sync.pull', '');
      let rawBuf;
      try { rawBuf = await readBodyCappedBuffer(res, 8 * 1024 * 1024); }   /* [B05/SOL-038] WebDAV 同步拉取 8MB 流式上限超限即中止 */
      catch (e3) { return { ok: false, error: t('sy.err', { msg: (e3 && e3.code === 'BODY_TOO_LARGE') ? 'response body too large' : String(e3 && e3.message || e3) }) }; }
      const parsed = JSON.parse(rawBuf.toString('utf8') || '{}');
      await writePreImportSnapshot(beforeSnap);
      /* [N208-B1] 拉取强制保留本机 openAtLogin/lan/metrics/api，且 deferSave 由下方落盘成功后再审计/通知 */
      const r = applyImportedData(parsed, { keepLocalSettings: true, deferSave: true });
      if (!r || !r.ok) { restoreDbSnapshotInPlace(beforeSnap); return r || { ok: false, error: t('sy.err', { msg: 'import failed' }) }; }
      const pr = await persistImportedAsync(parsed, r, beforeSnap, msg => t('sy.err', { msg }));
      if (!pr || !pr.ok) return pr;
      snapshotConfigBase();
      return r;
    } catch (e) { restoreDbSnapshotInPlace(beforeSnap); const msg = fetchErrMsg(e); enqueueSync('webdav', msg, 'pull'); return { ok: false, error: t('sy.err', { msg }) }; }   /* [B06/SOL-008] 拉取失败入 pull 队列 */
  }

  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('data:export', () => exportData());
    ipcHandle('data:import', () => importData());
    ipcHandle('sync:push', () => webdavPushNow());
    ipcHandle('sync:retryNow', () => retrySyncNow());
    ipcHandle('sync:queueStatus', () => queueStatus());
    ipcHandle('sync:pull', () => syncPull());
  }

  /* [UC-039] docs/05 承诺：失败推送每 5 分钟自动重试（unref 不阻塞退出，支持注入 setIntervalFn 单测） */
  const setIntervalFn = (typeof deps.setIntervalFn === 'function') ? deps.setIntervalFn : ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = (typeof deps.clearIntervalFn === 'function') ? deps.clearIntervalFn : (h => clearInterval(h));
  const autoRetryTimer = setIntervalFn(() => { Promise.resolve(retrySyncNow({ includePull: false })).catch(() => {}); }, 5 * 60 * 1000);   /* [N208-B1] 后台只自动重放 push/git/cfgsvc，绝不后台自动拉取改本机 */
  if (autoRetryTimer && typeof autoRetryTimer.unref === 'function') autoRetryTimer.unref();
  function stopAutoRetry() { if (autoRetryTimer) { try { clearIntervalFn(autoRetryTimer); } catch {} } }

  return { applyImportedData, maskedDb, exportData, importData, syncAuthHeader, syncUrl, enqueueSync, webdavPushNow, retrySyncNow, queueStatus, syncPull, stopAutoRetry, registerIpc };
}

module.exports = { createDataSyncService };
