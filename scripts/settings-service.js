/** [N49] 设置 / 系统 IPC 领域服务（自 main.js 迁出）：
 *  settings:save（深合并、掩码凭据不覆盖、联邦手动节点归并、端口钳制、热键/托盘/服务重载触发）与
 *  系统对话框/图标拷贝/受限 openPath/openUrl/openUserData/openCrashes。
 *  状态/主进程能力经 deps 注入：getDb()、saveDb()、t()、auditLog()、app、dialog、shell、getAnyWin()、
 *  iconsDir()、crashDir()、rebuildShortcuts()、rebuildTray()、startMetricsServer()、startLanServer()、startApiServer()。
 *  IPC 注册已迁入本文件 registerIpc（main.js 调用 settingsSvc.registerIpc(ipcHandle)）。 */   /* [B11/SOL-127] */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { sanitizeDeep, mergeShallow, SECRET_PATHS, SECRET_MASK, maskSettings, coercePort, normalizeFederationManual, normalizeMarketMirrors } = require('./util-lib.js');
const { DEFAULT_HOTKEYS, uuid, normalizeCard } = require('./normalize-lib.js');
const { normalizeAlert } = require('./alert-lib.js');
const { normalizeSiemConfig } = require('./siem-lib.js');   /* [N126 R214] SIEM 配置归一（缺省关闭/端口钳制/minSeverity 白名单） */
const { applyDataDirChange } = require('./data-dir-lib.js');   /* [N205] 自定义数据存储位置切换核心（写指针/复制白名单/重启调度） */

function createSettingsService(deps) {
  const {
    getDb, saveDb, t, auditLog, app, dialog, shell, getAnyWin, iconsDir, crashDir,
    rebuildShortcuts, rebuildTray, startMetricsServer, startLanServer, startApiServer,
    syncMarketWatch, setupOpenTelemetry = () => {}, restartFed = null,
    dataDir = null,   /* [N205] 可选注入 { pointerFile, resetDefaultDir, scheduleRelaunch }：仅 settings:save 携带 dataDir 分支时使用 */
  } = deps;

  async function saveDataDirSetting(specRaw) {
    const spec = (specRaw && typeof specRaw === 'object') ? specRaw : {};
    if (!dataDir || !dataDir.pointerFile) {
      const msg = '当前环境不支持自定义数据目录';
      return { ok: false, error: msg, dataDirChange: { ok: false, error: msg } };
    }
    const r = await applyDataDirChange({
      spec,
      currentDir: app.getPath('userData'),
      resetDefaultDir: dataDir.resetDefaultDir,
      pointerFile: dataDir.pointerFile,
      saveDb,
      scheduleRelaunch: dataDir.scheduleRelaunch || null,
      writeDbToDir: dataDir.writeDbToDir,
      getRunningIds: dataDir.getRunningIds,
      /* [N208-B2] 审计须在最终 writeDbToDir 之前写入内存库，使其落入新目录 data.json 而非只写旧目录 150ms 延迟写 */
      beforeFinalFlush: (targetDir) => {
        try { auditLog('settings.dataDir', (spec.action === 'reset' ? 'reset:' : 'set:') + String(targetDir || '')); } catch {}
      },
    });
    /* needRestart=false 早退分支或 copyData:false（不写目标库）不触发目标 beforeFinalFlush 持久化，在此补记一次到当前库；失败不写审计 */
    if (r.ok && (r.needRestart === false || spec.copyData === false)) { try { auditLog('settings.dataDir', (spec.action === 'reset' ? 'reset:' : 'set:') + String(r.dir || '')); } catch {} }
    return { ok: r.ok, ...(r.ok ? {} : { error: r.error }), settings: maskSettings(getDb().settings), dataDirChange: r };
  }

  function saveSettings(patchRaw) {
    /* [N205] dataDir 为一次性切换指令（写指针 + 可选复制应用数据 + 重启生效），绝不合并进 db.settings；复用 settings:save IPC 不新增通道 */
    if (patchRaw && typeof patchRaw === 'object' && Object.prototype.hasOwnProperty.call(patchRaw, 'dataDir')) {
      return saveDataDirSetting(patchRaw.dataDir);
    }
    const db = getDb();
    const patch = sanitizeDeep(patchRaw);
    const prevLang = db.settings.language;
    if (patch && typeof patch === 'object') {
      if (patch.federation && Array.isArray(patch.federation.manual))
        patch.federation.manual = normalizeFederationManual(patch.federation.manual);
      if (patch.market !== undefined && (typeof patch.market !== 'object' || patch.market === null || Array.isArray(patch.market))) delete patch.market;
      else if (patch.market) {                              /* [N63] 镜像源归一 + 开关布尔化 */
        if ('mirrors' in patch.market) patch.market.mirrors = normalizeMarketMirrors(patch.market.mirrors);
        if ('watch' in patch.market) patch.market.watch = !!patch.market.watch;
      }
      if (patch.ssrf !== undefined && (typeof patch.ssrf !== 'object' || patch.ssrf === null || Array.isArray(patch.ssrf))) delete patch.ssrf;
      else if (patch.ssrf) {                               /* [N71] SSRF 内网放行开关严格布尔 */
        patch.ssrf.allowPrivate = !!patch.ssrf.allowPrivate;
      }
      for (const k of ['metrics', 'lan', 'api']) {   /* [B05/SOL-047] 与 market/ssrf 同规格的非 plain-object 补丁剔除守卫 */
        if (patch[k] !== undefined && (typeof patch[k] !== 'object' || patch[k] === null || Array.isArray(patch[k]))) delete patch[k];
      }
      if (Array.isArray(patch.alerts)) patch.alerts = patch.alerts.map(normalizeAlert);
      /* [S-11] 渲染层回传的掩码值不覆盖真实凭据 */
      for (const p of SECRET_PATHS) {
        let o = patch;
        for (let i = 0; i < p.length - 1 && o; i++) o = o[p[i]];
        if (o && o[p[p.length - 1]] === SECRET_MASK) delete o[p[p.length - 1]];
      }
      if (patch.federation && Array.isArray(patch.federation.manual)) {
        const prevList = (db.settings.federation || {}).manual || [];
        patch.federation.manual = patch.federation.manual.map(m => {
          const prev = prevList.find(x => x.url === m.url);
          const o = { ...m };
          if (o.token === SECRET_MASK) o.token = prev ? prev.token : '';
          if (o.opsPin === SECRET_MASK) {   /* [UC-008] opsPin 掩码回传同样不覆盖真实 opsPin */
            if (prev && prev.opsPin !== undefined) o.opsPin = prev.opsPin;
            else delete o.opsPin;
          }
          return o;
        });
      }
      /* [B06/SOL-026] notify 下的 webhook/ntfy/templates/events 二级子对象在删掩码后仍可能只含部分键（如只有 tplAlert 或 provider），
         若直接 mergeShallow 一层 Object.assign 会整体替换掉 url/topic/未传 token 等原有字段 → 在 mergeShallow 前先对这些子对象做一层合并 */
      if (patch.notify && typeof patch.notify === 'object' && !Array.isArray(patch.notify) && db.settings.notify && typeof db.settings.notify === 'object') {
        const mn = Object.assign({}, db.settings.notify, patch.notify);
        for (const sub of ['webhook', 'ntfy', 'templates', 'events']) {
          const pv = db.settings.notify[sub], nv = patch.notify[sub];
          if (pv && nv && typeof pv === 'object' && typeof nv === 'object' && !Array.isArray(pv) && !Array.isArray(nv)) mn[sub] = Object.assign({}, pv, nv);
        }
        patch.notify = mn;
      }
      /* [Q-05] 统一一层深合并（原：白名单键浅合并 + 其余整体覆盖，agent.whitelist 保存会冲掉 autoApprove） */
      db.settings = mergeShallow(db.settings, patch);
      if (patch.card && typeof patch.card === 'object') db.settings.card = normalizeCard(db.settings.card || {});
    } else if (patch) {
      for (const k of Object.keys(patch)) db.settings[k] = patch[k];
    }
    /* [v15.0.1] webhook 通知模板映射：tplAlert 存于 notify.webhook，生效读 notify.templates.alert */
    if (patch && patch.notify && typeof patch.notify.webhook === 'object' && patch.notify.webhook.tplAlert !== undefined) {
      db.settings.notify.templates = Object.assign({}, (db.settings.notify || {}).templates, { alert: String(patch.notify.webhook.tplAlert) });
    }
    if (patch && 'hotkeys' in patch) db.settings.hotkeys = Object.assign({}, DEFAULT_HOTKEYS, patch.hotkeys);
    if (patch && patch.metrics) { if (!db.settings.metrics || typeof db.settings.metrics !== 'object' || Array.isArray(db.settings.metrics)) db.settings.metrics = {}; db.settings.metrics.port = coercePort(db.settings.metrics.port, 9927); }
    if (patch && patch.lan) { if (!db.settings.lan || typeof db.settings.lan !== 'object' || Array.isArray(db.settings.lan)) db.settings.lan = {}; db.settings.lan.port = coercePort(db.settings.lan.port, 9928); }
    if (patch && patch.api) { if (!db.settings.api || typeof db.settings.api !== 'object' || Array.isArray(db.settings.api)) db.settings.api = {}; db.settings.api.port = coercePort(db.settings.api.port, 9929); }
    if (patch && patch.market) {                          /* [N63] 合并后统一归一（兼容旧存储/部分补丁） */
      const m = Object.assign({}, db.settings.market || {});
      m.mirrors = normalizeMarketMirrors(m.mirrors);
      m.watch = !!m.watch;
      db.settings.market = m;
    }
    if (patch && patch.observability && patch.observability.otlp && typeof patch.observability.otlp === 'object') {   /* [N117 R263] 主开关/子信号严格布尔 */
      const ot = db.settings.observability.otlp;
      for (const k of ['enabled', 'logs', 'metrics', 'traces']) if (k in ot) ot[k] = !!ot[k];
    }
    if (patch && patch.observability && patch.observability.siem && typeof patch.observability.siem === 'object') {   /* [N126 R214] SIEM 归一（默认关闭/fail-safe） */
      db.settings.observability = db.settings.observability || {};
      db.settings.observability.siem = normalizeSiemConfig({ observability: db.settings.observability });
    }
    saveDb();
    const resp = { ok: true, settings: maskSettings(db.settings), shortcutErrors: [] };   /* [B05/SOL-099] 响应与 getDataPayload 一致走掩码副本，真实凭据留在主进程 */
    if (patch && 'openAtLogin' in patch) { try { app.setLoginItemSettings({ openAtLogin: !!db.settings.openAtLogin }); } catch {} }
    if (patch && ('hotkeys' in patch || prevLang !== db.settings.language)) resp.shortcutErrors = rebuildShortcuts();
    if (patch && 'language' in patch && prevLang !== db.settings.language) rebuildTray();
    if (patch && ('metrics' in patch)) startMetricsServer();
    if (patch && ('lan' in patch)) startLanServer();
    if (patch && ('api' in patch)) { startApiServer(); auditLog('settings.api', `enabled=${!!db.settings.api.enabled}`); }
    if (patch && ('observability' in patch)) { setupOpenTelemetry(); auditLog('settings.observability', `enabled=${!!((db.settings.observability || {}).otlp || {}).enabled}`); }
    if (patch && ('market' in patch) && typeof syncMarketWatch === 'function') syncMarketWatch();   /* [N63] 开关触达定时器 */
    if (patch && ('federation' in patch) && typeof restartFed === 'function') { try { restartFed(); } catch {} }   /* [N203] 联邦设置热生效 */
    return resp;
  }
  async function selectDirectory() {
    const r = await dialog.showOpenDialog(getAnyWin(), { title: t('ed.path'), properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  }
  async function pickExecutable() {
    const r = await dialog.showOpenDialog(getAnyWin(), { title: t('tm.path'), filters: [{ name: 'exe', extensions: ['exe', 'cmd', 'bat', 'sh'] }], properties: ['openFile'] });
    return r.canceled ? null : r.filePaths[0];
  }
  async function pickIcon() {
    const r = await dialog.showOpenDialog(getAnyWin(), {
      title: t('ed.icon'),
      filters: [{ name: 'img', extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp', 'ico', 'gif', 'bmp'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const ext = (path.extname(r.filePaths[0]) || '.png').toLowerCase();
    const dest = path.join(iconsDir(), `${uuid()}${ext}`);
    try { await fsp.copyFile(r.filePaths[0], dest); return dest; } catch { return null; }
  }
  function openPath(p) {
    /* [S-04] 白名单收口：仅允许打开服务路径/图标/日志/插件/崩溃目录树，且拒绝可执行扩展名（渲染层被注入时防任意可执行拉起） */
    try {
      const db = getDb();
      if (typeof p !== 'string' || p.length >= 4096) return { ok: false, error: 'bad path' };
      const abs = path.resolve(p);
      const roots = [app.getPath('userData'), ...db.services.map(s => s.path).filter(x => typeof x === 'string' && x.length > 2)];
      let within = false;
      for (const r of roots) {
        try {
          const pr = path.resolve(r);
          if (abs !== pr && !abs.startsWith(pr + path.sep)) continue;
          /* [B05/SOL-046] 逐级 lstat（不跟随目标，junction 即便被拦 stat 也能识别 isSymbolicLink）检测链接组件 */
          let hasLink = false, cur = pr;
          const rel = path.relative(pr, abs);
          if (rel) {
            for (const seg of rel.split(path.sep)) {
              cur = path.join(cur, seg);
              let st = null;
              try { st = fs.lstatSync(cur); } catch { st = null; }
              if (st && st.isSymbolicLink()) { hasLink = true; break; }
            }
          }
          if (!hasLink) { within = true; break; }
          const realAbs = fs.realpathSync(abs), rr = fs.realpathSync(pr);
          if (realAbs === rr || realAbs.startsWith(rr + path.sep)) { within = true; break; }
        } catch { continue; }   /* 链接存在但 realpath 失败（沙箱/损坏链接）一律 fail-closed */
      }
      /* [B05/SOL-046] 扩充 Windows 可执行/快捷方式/脚本载体黑名单，并对 realpath 与原始路径双检 */
      const BAN_RE = /\.(exe|bat|cmd|com|ps1|sh|scr|msi|vbs|js|jar|lnk|url|hta|wsf|wsc|cpl|msc|pif|mst|msp|reg|dll|desktop|gadget|website|sct|application|appref-ms)$/i;
      if (!within || BAN_RE.test(abs)) return { ok: false, error: 'not allowed' };
      shell.openPath(abs);
      return { ok: true };
    } catch (err) { return { ok: false, error: String(err.message || err) }; }
  }
  function openUrl(u) {
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) shell.openExternal(u);
    return { ok: true };
  }
  function openUserData() { shell.openPath(app.getPath('userData')); return { ok: true }; }
  function openCrashes() { shell.openPath(crashDir()); return { ok: true }; }
  async function saveFile(pRaw) {                        /* [N60] 迁移自 main.js（system:saveFile） */
    const p = sanitizeDeep(pRaw) || {};
    const r = await dialog.showSaveDialog(getAnyWin(), {
      title: t('log.export'),
      defaultPath: path.join(app.getPath('downloads') || os.homedir(), String(p.name || 'export')),
      filters: [{ name: 'File', extensions: [String(p.ext || 'txt').replace('.', '')] }],
    });
    if (r.canceled || !r.filePath) return null;
    if (p.base64) await fsp.writeFile(r.filePath, Buffer.from(String(p.base64), 'base64'));
    else await fsp.writeFile(r.filePath, String(p.text || ''), 'utf8');
    return r.filePath;
  }

  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('settings:save', (e, patchRaw) => saveSettings(patchRaw));
    ipcHandle('system:selectDirectory', () => selectDirectory());
    ipcHandle('system:pickExecutable', () => pickExecutable());
    ipcHandle('system:pickIcon', () => pickIcon());
    ipcHandle('system:openPath', (e, p) => openPath(p));
    ipcHandle('system:openUrl', (e, u) => openUrl(u));
    ipcHandle('system:openUserData', () => openUserData());
    ipcHandle('system:openCrashes', () => openCrashes());
    ipcHandle('system:saveFile', (e, pRaw) => saveFile(pRaw));   /* [N60] */
  }

  return { saveSettings, selectDirectory, pickExecutable, pickIcon, openPath, openUrl, openUserData, openCrashes, saveFile, registerIpc };
}

module.exports = { createSettingsService };
