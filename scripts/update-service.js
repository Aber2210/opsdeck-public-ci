/** [N47] 自动更新领域服务（自 main.js 迁出）：
 *  GitHub 发布通道（publishTarget/ghHeaders/updateGhCheck/updateGhDownload）与 electron-updater（updateCheck/updateInstall）。
 *  状态/主进程能力经 deps 注入：getDb()、t()、app、autoUpdater、auditLog()、resolveEnvValue()、
 *  packageJsonPath、downloadsDir()；可选 fetchFn 供单测。IPC 注册已迁入本文件 registerIpc（main.js 调用 updateSvc.registerIpc）。 */   /* [B09/SOL-122] */
const fs = require('fs');
const path = require('path');
const { computePortableProtection } = require('./data-dir-lib.js');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const crypto = require('crypto');

/** [B09/SOL-023] 仅当发布构建配置了 NSIS 安装包 target 时才允许实例化 electron-updater（NsisUpdater 只消费 NSIS exe 安装器，zip-only 下会把 zip 误交 NSIS 执行） */
function resolveUnpackedScriptPath(appDirBase, relScript) {
  /* [N168] ELECTRON_RUN_AS_NODE 外部 helper 必须在真实磁盘路径（非 asar 虚拟路径）执行：app.asar -> app.asar.unpacked */
  const pathMod = require('path');
  const base = String(appDirBase || '').replace(/app\.asar$/, 'app.asar.unpacked');
  return pathMod.join(base, ...String(relScript || '').split('/'));
}

function shouldUseElectronAutoUpdater(buildCfg = {}) {
  if (buildCfg && buildCfg.lsmBuildTarget != null && buildCfg.lsmBuildTarget !== '') return String(buildCfg.lsmBuildTarget).toLowerCase() === 'nsis';   /* [N202] 优先读产物内真实包格式标记 */
  const raw = (buildCfg && buildCfg.win && buildCfg.win.target);
  if (raw == null) return true;   // electron-builder Windows 未显式指定 target 时默认 nsis
  const list = Array.isArray(raw) ? raw : [raw];
  return list.some(x => String((x && typeof x === 'object') ? x.target : x || '').toLowerCase() === 'nsis');
}

/** [UC-006] 可测试的 electron-updater 初始化：仅 NSIS 打包版加载并解析真实 electron-updater.autoUpdater；异常收敛返回 { autoUpdater:null, error } 不抛出 */
function initElectronAutoUpdater({ app, buildConfig, send, requireFn = (id) => require(id) } = {}) {
  try {
    if (!(app && app.isPackaged && shouldUseElectronAutoUpdater(buildConfig || {}))) {
      return { autoUpdater: null, error: null };
    }
    const mod = requireFn('electron-updater');
    const autoUpdater = mod && mod.autoUpdater;
    if (!autoUpdater) throw new Error('electron-updater 未导出 autoUpdater 实例');
    autoUpdater.autoDownload = false;   /* [RA3] 不静默后台自动下载，避免绕过 hub 的 autoDownload 用户偏好 */
    autoUpdater.on('update-downloaded', info => {
      try { if (typeof send === 'function') send('update:status', { event: 'downloaded', version: info && info.version }); } catch (_) {}
    });
    autoUpdater.on('error', err => {
      try { if (typeof send === 'function') send('update:status', { event: 'error', message: String(err && err.message || err) }); } catch (_) {}
    });
    return { autoUpdater, error: null };
  } catch (err) {
    return { autoUpdater: null, error: err };
  }
}

/** [UC-061] 异步流式计算文件 SHA256，避免在主进程同步全量 readFileSync 大更新包阻塞事件循环 */
function sha256FileStream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', chunk => hash.update(chunk));
    rs.once('error', reject);
    rs.once('end', () => {
      try { resolve(hash.digest('hex')); } catch (e) { reject(e); }
    });
  });
}

/** [N208-B3] 候选资产按当前架构筛选（防 x64 静默下到 arm64 包）：优先匹配当前 arch 关键字，其次无架构标记的通用包，歧义明确抛错 */
function selectHubAssetByArch(candidates, arch) {
  const list = (candidates || []).filter(Boolean);
  if (!list.length) return null;
  const curArch = String(arch || process.arch || 'x64').toLowerCase();
  const keys = curArch === 'arm64' ? ['arm64', 'aarch64']
    : (curArch === 'ia32' || curArch === 'x32') ? ['ia32', 'x86'] : ['x64', 'amd64', 'win64'];
  const anyArchRe = /(arm64|aarch64|amd64|x64|ia32|win64)/i;
  const matching = list.filter(a => { const n = String(a.name || '').toLowerCase(); return keys.some(k => n.includes(k)); });
  const generic = list.filter(a => !anyArchRe.test(String(a.name || '')));
  const pickUnique = arr => {
    if (arr.length === 1) return arr[0];
    const winConv = arr.filter(a => /-win-/i.test(String(a.name || '')));
    return winConv.length === 1 ? winConv[0] : null;
  };
  if (matching.length) {
    const picked = pickUnique(matching);
    if (picked) return picked;
    throw new Error(`匹配当前架构 (${curArch}) 的更新资产不唯一，已拒绝随机选择：${matching.map(a => a.name).join(', ')}`);
  }
  if (generic.length === 1) return generic[0];
  if (generic.length > 1) {
    const gp = pickUnique(generic);
    if (gp) return gp;
    throw new Error(`通用更新资产不唯一，无法确定：${generic.map(a => a.name).join(', ')}`);
  }
  throw new Error(`未找到匹配当前架构 (${curArch}) 的更新资产（候选：${list.map(a => a.name).join(', ')}）`);
}

/* [N209-CR02] 便携更新外部 helper 运行时：打包态若直接用 <installDir>/OpsDeck.exe 作 process.execPath 启动 helper，
   helper 进程自身映像会锁死待覆盖的 OpsDeck.exe，导致 copyFile EBUSY 且回滚同样 EBUSY（干净 Windows VM 实测暴露）。
   故打包态把真实 Electron exe 与最小 ICU/V8 数据文件物理复制到 os.tmpdir() 下独立目录（installDir 之外），
   从该独立副本以 ELECTRON_RUN_AS_NODE=1 运行纯 Node helper（已实测 exe + 这 3 个数据文件即可独立启动 Node，无需拷 DLL）。 */
const HELPER_RUNTIME_DATA_FILES = Object.freeze(['icudtl.dat', 'snapshot_blob.bin', 'v8_context_snapshot.bin']);
const helperRunnerPrepInflight = new Map();

function isSubpathOfDir(childAbs, parentAbs) {
  const rel = path.relative(path.resolve(String(parentAbs)), path.resolve(String(childAbs)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/* [N209-CR02] 异步 + 稳定缓存外部 helper 运行时：
   - 固定缓存在 os.tmpdir()/opsdeck-update-runtime/<exe指纹key>/，exe 大小+mtime 指纹命中则零复制直接复用；
   - 未命中时通过 fs.promises 异步复制（不卡死 Electron 主线程事件循环，杜绝同步拷 250MB 引发 30s+ IPC 积压与重复触发）；
   - workDir 级共享 in-flight Promise，同进程并发请求合并为一次复制；workDir 严格在被替换 installDir 之外。 */
async function preparePortableHelperRunner({ execPath, installDir, tmpDir, fsMod = fs, nowMs = Date.now() } = {}) {
  const baseTmp = path.resolve(String(tmpDir || require('os').tmpdir()));
  const targetInstallAbs = installDir ? path.resolve(String(installDir)) : '';
  const srcExe = String(execPath || '');
  const srcDir = path.dirname(srcExe);
  if (!srcExe) throw new Error('便携 helper execPath 为空');
  if (targetInstallAbs && isSubpathOfDir(baseTmp, targetInstallAbs)) {
    throw new Error('便携 helper 临时目录不能位于被替换 installDir 内：' + baseTmp);
  }
  const fsp = fsMod.promises || fs.promises;
  const srcStat = fsMod.statSync(srcExe);
  const key = crypto.createHash('sha256')
    .update(path.resolve(srcExe).toLowerCase() + '|' + srcStat.size + '|' + Math.floor(srcStat.mtimeMs))
    .digest('hex').slice(0, 12);
  const runtimeRoot = path.join(baseTmp, 'opsdeck-update-runtime');
  const workDir = path.join(runtimeRoot, key);
  if (targetInstallAbs && isSubpathOfDir(workDir, targetInstallAbs)) {
    throw new Error('便携 helper runner 目录必须位于被替换 installDir 外：' + workDir);
  }

  // 顺手有界清理历史遗留：旧版一次性 runner 目录（>30min）与其他指纹缓存目录（>60min），绝不动当前 key 与近期目录
  try {
    for (const name of fsMod.readdirSync(baseTmp)) {
      const n = String(name);
      if (!n.startsWith('opsdeck-update-runner-')) continue;
      const full = path.join(baseTmp, n);
      try { const st = fsMod.statSync(full); if (st.isDirectory() && nowMs - st.mtimeMs > 30 * 60 * 1000) fsMod.rmSync(full, { recursive: true, force: true }); } catch {}
    }
  } catch {}
  try {
    if (fsMod.existsSync(runtimeRoot)) {
      for (const name of fsMod.readdirSync(runtimeRoot)) {
        const n = String(name);
        if (n === key || !n) continue;
        const full = path.join(runtimeRoot, n);
        try { const st = fsMod.statSync(full); if (st.isDirectory() && nowMs - st.mtimeMs > 60 * 60 * 1000) fsMod.rmSync(full, { recursive: true, force: true }); } catch {}
      }
    }
  } catch {}

  const destExe = path.join(workDir, path.basename(srcExe));
  const dataFilesPresent = [];
  try {
    for (const df of HELPER_RUNTIME_DATA_FILES) {
      const s = path.join(srcDir, df);
      if (fsMod.existsSync(s) && fsMod.statSync(s).isFile()) dataFilesPresent.push({ src: s, name: df, size: fsMod.statSync(s).size });
    }
  } catch {}

  let cacheReady = false;
  try {
    cacheReady = fsMod.existsSync(destExe) && fsMod.statSync(destExe).size === srcStat.size
      && dataFilesPresent.every(d => fsMod.existsSync(path.join(workDir, d.name)) && fsMod.statSync(path.join(workDir, d.name)).size === d.size);
  } catch { cacheReady = false; }
  if (cacheReady) return { command: destExe, cwd: workDir, reused: true };

  if (helperRunnerPrepInflight.has(workDir)) return helperRunnerPrepInflight.get(workDir);
  const prepP = (async () => {
    await fsp.mkdir(workDir, { recursive: true });
    await fsp.copyFile(srcExe, destExe);
    for (const d of dataFilesPresent) await fsp.copyFile(d.src, path.join(workDir, d.name));
    return { command: destExe, cwd: workDir, reused: false };
  })();
  helperRunnerPrepInflight.set(workDir, prepP);
  try { return await prepP; } finally { helperRunnerPrepInflight.delete(workDir); }
}

async function resolvePortableHelperLaunch({ app, processExecPath, installDir, deps = {}, tmpDir, fsMod = fs } = {}) {
  if (typeof deps.prepareHelperRunnerFn === 'function') {
    return deps.prepareHelperRunnerFn({ execPath: processExecPath, installDir, tmpDir });
  }
  const baseTmp = String(tmpDir || require('os').tmpdir());
  let realExe = '';
  try { realExe = (app && typeof app.getPath === 'function') ? String(app.getPath('exe') || '') : ''; } catch { realExe = ''; }
  let exeFileExists = false;
  try { exeFileExists = !!(realExe && fsMod.existsSync(realExe) && fsMod.statSync(realExe).isFile()); } catch { exeFileExists = false; }
  if (app && app.isPackaged && exeFileExists) {
    return preparePortableHelperRunner({ execPath: realExe, installDir, tmpDir: baseTmp, fsMod });
  }
  return { command: processExecPath, cwd: baseTmp };
}

function createUpdateService(deps) {
  const {
    getDb, t, app, autoUpdater, auditLog, resolveEnvValue,
    packageJsonPath, downloadsDir,
    fetchFn = (...a) => fetch(...a),
  } = deps;

  /* [更新通道] 免安装版（zip）+ 私有仓库：GitHub API + 设置中存储的 PAT（最小权限：Contents:read）。
     与 electron-updater（devOnly）并存：打包版走此通道（检查/下载 zip，手动替换免安装目录完成更新）。 */
  function publishTarget() {
    const p = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const pub = [].concat((p.build || {}).publish || [])[0] || {};
    return { provider: pub.provider || '', owner: pub.owner || '', repo: pub.repo || '' };
  }
  function ghHeaders(token) {
    const h = { 'User-Agent': 'OpsDeck', Accept: 'application/vnd.github+json' };
    if (token) h.Authorization = 'Bearer ' + token;
    return h;
  }
  async function updateGhCheck() {
    const { owner, repo } = publishTarget();
    if (!owner || !repo) return { ok: false, error: t('st.upErrNoCfg') };
    const token = resolveEnvValue((getDb().settings.update || {}).ghToken || '');   /* [S-11 深化] */
    try {
      const r = await fetchFn(`${String(require('./runtime-config-lib.js').getRuntimeConfig().endpoints.githubApiBaseUrl).replace(/\/+$/, '')}/repos/${owner}/${repo}/releases/latest`,
        { headers: ghHeaders(token), signal: AbortSignal.timeout(12000) });
      if (r.status === 404) return { ok: false, error: `HTTP 404：更新发布源 ${owner}/${repo} 不存在、为私有仓未授权访问或尚无公开 Release（非「已是最新」，请检查发布源或配置只读令牌）` };   /* [N200 RA5] 与 hub 404 同口径，不假报已是最新 */
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status + (r.status === 401 || r.status === 403 ? '（检查 PAT 权限/有效期）' : '') };
      const j = await r.json();
      const latest = String(j.tag_name || '').replace(/^v/, '');
      const cur = app.getVersion().split('.').map(Number), lat = latest.split('.').map(Number);
      const newer = lat[0] > cur[0] || (lat[0] === cur[0] && (lat[1] > cur[1] || (lat[1] === cur[1] && lat[2] > cur[2])));
      return { ok: true, latest, current: app.getVersion(), newer, url: j.html_url, notes: String(j.body || '').slice(0, 600) };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  /* [B09/SOL-023] 受控跟随资产 302 重定向（GitHub API asset → 对象存储正常流程）：最多 4 跳、仅 http/https 协议、跨 origin 剥离 PAT；每跳经 fetchFn（生产为 safeFetch，自带每跳过 SSRF/私网校验）重新校验 */
  async function fetchAssetFollowing(startUrl, baseHeaders, signal, maxHopsOverride, okFn) {
    const maxHops = Number.isInteger(maxHopsOverride) ? maxHopsOverride : 4;
    let cur = String(startUrl);
    let curHeaders = Object.assign({}, baseHeaders);
    for (let hop = 0; hop <= maxHops; hop++) {
      const r = await fetchFn(cur, { headers: curHeaders, signal });
      const st = Number(r && r.status) || 0;
      if (st >= 300 && st < 400 && st !== 304) {
        if (r.body) {
          try {
            if (typeof r.body.cancel === 'function') Promise.resolve(r.body.cancel()).catch(() => {});
            else if (typeof r.body.destroy === 'function') r.body.destroy();
          } catch {}
        }
        const loc = (r.headers && typeof r.headers.get === 'function') ? r.headers.get('location')
          : ((r.headers || {}).location || (r.headers || {}).Location);
        if (!loc) throw new Error(`重定向响应缺少 Location（HTTP ${st}）`);
        const nextUrl = new URL(String(loc), cur);   // 非法 URL 抛错进入外层失败分支
        if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') throw new Error('重定向目标协议不允许：' + nextUrl.protocol);
        const checkOut = okFn || deps.outboundOk;
        if (typeof checkOut === 'function' && !checkOut(nextUrl.href)) throw new Error('重定向目标未通过出站安全校验');
        const nextHeaders = Object.assign({}, curHeaders);
        if (nextUrl.origin !== new URL(cur).origin) {
          for (const k of Object.keys(nextHeaders)) if (k.toLowerCase() === 'authorization') delete nextHeaders[k];   /* 跨域绝不外泄 PAT */
        }
        cur = nextUrl.href;
        curHeaders = nextHeaders;
        continue;
      }
      return r;
    }
    throw new Error('资产下载重定向次数超过上限');
  }
  /* [N157] 查找 Release 中的 SHA256 清单资产（SHA256SUMS / checksums.txt / <zip>.sha256） */
  function findChecksumAsset(assets, zipName) {
    return (assets || []).find(a => {
      const n = String((a && a.name) || '').toLowerCase();
      return n === 'sha256sums' || n === 'sha256sums.txt' || n === 'checksums.txt' || n === (String(zipName).toLowerCase() + '.sha256');
    });
  }
  function expectedShaFromSums(text, zipName) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
    for (const ln of lines) {
      const m = ln.match(/^([a-fA-F0-9]{64})\s+\*?(.*)$/);
      if (m && m[2].trim() === zipName) return m[1].toLowerCase();
    }
    // 单文件 <zip>.sha256 兼容裸 64 hex 行
    const bare = lines.find(l => /^[a-fA-F0-9]{64}$/.test(l));
    return bare ? bare.toLowerCase() : '';
  }
  async function updateGhDownload(opts = {}) {
    const { owner, repo } = publishTarget();
    const token = resolveEnvValue((getDb().settings.update || {}).ghToken || '');   /* [S-11 深化] */
    /* [N157] 安全默认：更新包下载必须通过 SHA256 清单校验后才原子落盘；无清单默认拒绝（显式 allowMissingChecksum 或设置 update.allowUnverified 才兼容降级） */
    const allowMissing = !!(opts && opts.allowMissingChecksum) || !!(getDb().settings && getDb().settings.update || {}).allowUnverified;
    try {
      const meta = await fetchFn(`${String(require('./runtime-config-lib.js').getRuntimeConfig().endpoints.githubApiBaseUrl).replace(/\/+$/, '')}/repos/${owner}/${repo}/releases/latest`,
        { headers: ghHeaders(token), signal: AbortSignal.timeout(12000) });
      if (!meta.ok) return { ok: false, error: 'HTTP ' + meta.status };
      const rel = await meta.json();
      const asset = (rel.assets || []).find(a => /-win[^/]*\.zip$|portable.*\.zip$/i.test(a.name));
      if (!asset) return { ok: false, error: t('st.upErrNoAsset') };
      const sumAsset = findChecksumAsset(rel.assets, asset.name);
      if (!sumAsset && !allowMissing) {
        auditLog('update.downloadRejected', asset.name + ' missing SHA256SUMS');
        return { ok: false, error: '更新包缺少 SHA256SUMS 哈希清单，已按安全默认拒绝下载（如确认源可信可显式开启兼容开关）' };
      }
      const dl = await fetchAssetFollowing(asset.url, Object.assign(ghHeaders(token), { Accept: 'application/octet-stream' }), AbortSignal.timeout(300000));
      if (!dl.ok) return { ok: false, error: 'HTTP ' + dl.status };
      if (!dl.body) return { ok: false, error: '下载响应缺少 body 流' };
      const dest = path.join(downloadsDir(), asset.name);
      const part = dest + `.part-${process.pid}-${Date.now()}`;   /* 先写临时 .part，SHA256 校验通过后再原子 rename 为目标 zip */
      let verified = false;
      try {
        const srcStream = (typeof dl.body.getReader === 'function') ? Readable.fromWeb(dl.body) : dl.body;
        /* [B09/SOL-052] pipeline 正确传播源/目标 error 并销毁双方句柄，Promise 必定 settle 不悬挂 */
        await pipeline(srcStream, fs.createWriteStream(part));
        if (sumAsset) {
          const sres = await fetchAssetFollowing(sumAsset.url, Object.assign(ghHeaders(token), { Accept: 'application/octet-stream' }), AbortSignal.timeout(60000));
          if (!sres.ok) throw new Error('SHA256SUMS 清单拉取失败 HTTP ' + sres.status);
          const sumsText = Buffer.from(await sres.arrayBuffer()).toString('utf8');
          const expected = expectedShaFromSums(sumsText, asset.name);
          const actual = await sha256FileStream(part);   /* [UC-061] 流式哈希不阻塞主进程 */
          if (!expected || actual !== expected) {
            try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch {}
            auditLog('update.downloadRejected', asset.name + ' sha256 mismatch');
            return { ok: false, error: `更新包 SHA256 校验失败（哈希不匹配或清单缺少该文件条目）：${asset.name}` };
          }
          verified = true;
        }
        fs.renameSync(part, dest);
      } catch (err) {
        try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch {}   /* 清理残留临时文件，不留半截 zip 或未过校验包 */
        throw err;
      }
      auditLog('update.download', asset.name);
      return { ok: true, path: dest, name: asset.name, size: asset.size, sha256Verified: verified };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function updateCheck() {
    if (!autoUpdater) return { ok: false, devOnly: true };
    try {
      const r = await autoUpdater.checkForUpdates();
      const v = r && r.updateInfo && r.updateInfo.version;
      return { ok: true, current: app.getVersion(), version: v, hasUpdate: !!v && v !== app.getVersion() };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  function updateInstall() { if (autoUpdater) autoUpdater.quitAndInstall(); return { ok: !!autoUpdater }; }

  /* ================= [N168] 更新中心标准契约适配器（createUpdateHub 零耦合内核 + 主进程平台适配） ================= */
  const os = require('os');
  const cp = require('child_process');
  const { getRuntimeConfig } = require('./runtime-config-lib.js');
  const { createUpdateHub, resolveUpdateMode } = require('./update-hub-lib.js');
  const { downloadPackageStream } = require('./update-downloader-lib.js');
  const { createUpdatePlan } = require('./portable-update-plan-lib.js');

  function rtCfg() { try { return getRuntimeConfig() || {}; } catch (_) { return {}; } }
  function rtUpd() { return rtCfg().update || {}; }
  function rtEnd() { return rtCfg().endpoints || {}; }
  let lastRawRelease = null;
  let portableApplyBusy = false;   /* [N209] 便携替换启动幂等守卫：同一进程内防并发重复拉起外部 helper */
  let autoCheckTimer = null;

  function isMockReleaseActive() {
    const envName = rtUpd().mockReleaseEnvVar || 'LSM_UPDATE_MOCK_RELEASE';
    const f = process.env[envName];
    return !!(f && fs.existsSync(f));
  }
  function repoTarget() {
    let pt = { owner: '', repo: '' };
    if (packageJsonPath) { try { pt = publishTarget() || pt; } catch (_) {} }
    const u = rtUpd();
    return { owner: pt.owner || u.owner || '', repo: pt.repo || u.repo || '' };
  }
  function repoWebUrl() {
    const t = repoTarget();
    if (!t.owner || !t.repo) return null;
    const base = String(rtEnd().githubWebBaseUrl || '').replace(/\/+$/, '');
    return base ? `${base}/${t.owner}/${t.repo}` : null;
  }
  function hubMode() {
    let buildConfig = {};
    try {
      if (packageJsonPath) {
        const pj = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
        buildConfig = Object.assign({}, pj.build || {}, pj.lsmBuildTarget ? { lsmBuildTarget: pj.lsmBuildTarget } : {});
      }
    } catch (_) {}
    return resolveUpdateMode({ platform: deps.platform || process.platform, isPackaged: !!(app && app.isPackaged), buildConfig });   /* [N171] platform 可注入供跨 OS 单测模拟 win32 */
  }
  function hubStateDir() {
    try { if (app && typeof app.getPath === 'function') return path.join(app.getPath('userData'), 'update-center'); } catch (_) {}
    return path.join(os.tmpdir(), 'lsm-update-center');
  }
  function hubOutboundOk(u) {
    try {
      if (isMockReleaseActive()) {
        const p = new URL(String(u));
        if (p.hostname === '127.0.0.1' || p.hostname === 'localhost' || p.hostname === '::1') return true;
      }
    } catch (_) {}
    return typeof deps.outboundOk === 'function' ? deps.outboundOk(u) : true;
  }
  function tokenValue() {
    try { return resolveEnvValue((((getDb && typeof getDb === 'function' && getDb()) || {}).settings || {}).update?.ghToken || ''); } catch (_) { return ''; }
  }
  async function hubFetchLatestRelease({ signal } = {}) {
    if (isMockReleaseActive()) {
      const envName = rtUpd().mockReleaseEnvVar || 'LSM_UPDATE_MOCK_RELEASE';
      const j = JSON.parse(fs.readFileSync(process.env[envName], 'utf8'));
      const rel = (j && j.release && typeof j.release === 'object') ? j.release : j;
      lastRawRelease = rel;
      return {
        tagName: rel.tag_name || rel.tagName || rel.version || '',
        publishedAt: rel.published_at || rel.publishedAt || null,
        body: rel.body || rel.notes || '',
        htmlUrl: rel.html_url || rel.htmlUrl || null,
      };
    }
    const t = repoTarget();
    if (!t.owner || !t.repo) throw new Error('未配置更新发布仓库 owner/repo');
    const timeoutMs = Number(rtUpd().apiTimeoutMs) || 12000;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const onAbort = () => ac.abort();
    if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    try {
      const apiBase = String(rtEnd().githubApiBaseUrl || '').replace(/\/+$/, '');
      const r = await fetchFn(`${apiBase}/repos/${t.owner}/${t.repo}/releases/latest`, { headers: ghHeaders(tokenValue()), signal: ac.signal });
      if (r.status === 404) throw new Error(`HTTP 404：更新发布源 ${t.owner}/${t.repo} 不存在、为私有仓未授权访问或尚无公开 Release（非「已是最新」，请检查发布源或配置只读令牌）`);   /* [RA3] 去 404 假最新 */
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      lastRawRelease = j;
      return { tagName: j.tag_name || '', publishedAt: j.published_at || null, body: j.body || '', htmlUrl: j.html_url || null };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
  function findHubChecksumAsset(assets, zipName) {
    const legacy = findChecksumAsset(assets, zipName);
    if (legacy) return legacy;
    const names = (rtUpd().checksumAssetNames || []).map(s => String(s).toLowerCase());
    return (assets || []).find(a => names.includes(String((a && a.name) || '').toLowerCase()));
  }
  async function hubDownloadAsset({ signal, onProgress }) {
    const u = rtUpd();
    let rel = lastRawRelease;
    if (!rel || !Array.isArray(rel.assets)) {
      const t = repoTarget();
      const apiBase = String(rtEnd().githubApiBaseUrl || '').replace(/\/+$/, '');
      const mr = await fetchFn(`${apiBase}/repos/${t.owner}/${t.repo}/releases/latest`, { headers: ghHeaders(tokenValue()) });
      if (!mr.ok) throw new Error('HTTP ' + mr.status);
      rel = await mr.json();
      lastRawRelease = rel;
    }
    const assets = rel.assets || [];
    const mode = hubMode();
    let candidates = [];
    if (mode === 'nsis') {
      /* [N208-B3/M-P0-1] NSIS 包下载 Release 真实 NSIS 安装器 .exe（.exe$ 自然排除 .exe.blockmap；排除 uninstall），
         不再用 zip releaseAssetPattern 选 zip 后误交 electron-updater.quitAndInstall */
      let nsisRe = /\.exe$/i;
      if (u.nsisReleaseAssetPattern) {
        try { nsisRe = new RegExp(u.nsisReleaseAssetPattern, 'i'); } catch (_) { nsisRe = /\.exe$/i; }
      }
      candidates = assets.filter(a => {
        const name = String((a && a.name) || '');
        return /\.exe$/i.test(name) && !/uninstall/i.test(name) && nsisRe.test(name);
      });
    } else {
      let re;
      try { re = new RegExp(u.releaseAssetPattern || '-win[^/]*\\.zip$|portable.*\\.zip$', 'i'); } catch (_) { re = /-win[^/]*\.zip$|portable.*\.zip$/i; }
      candidates = assets.filter(a => re.test(String((a && a.name) || '')));
    }
    const asset = selectHubAssetByArch(candidates, deps.platformArch || process.arch);
    if (!asset) throw new Error(t('st.upErrNoAsset'));
    const sumAsset = findHubChecksumAsset(assets, asset.name);
    const updSettings = ((getDb && typeof getDb === 'function' && getDb() && getDb().settings && getDb().settings.update) || {});
    const allowMissing = !!updSettings.allowUnverified;
    if (!sumAsset && !allowMissing) {
      if (typeof auditLog === 'function') auditLog('update.downloadRejected', asset.name + ' missing SHA256SUMS');
      throw new Error('更新包缺少 SHA256SUMS 哈希清单，已按安全默认拒绝下载');
    }
    const dlHeaders = Object.assign(ghHeaders(tokenValue()), { Accept: 'application/octet-stream' });
    const maxRedirects = Number.isInteger(u.maxRedirects) ? u.maxRedirects : 4;
    const fetchViaRedirect = (targetUrl, init) => fetchAssetFollowing(
      targetUrl,
      (init && init.headers && Object.keys(init.headers).length) ? init.headers : dlHeaders,
      (init && init.signal) || signal,
      maxRedirects,
      hubOutboundOk,
    );
    const dest = path.join(downloadsDir(), path.basename(String(asset.name)));
    const res = await downloadPackageStream({
      url: asset.url || asset.browser_download_url,
      destPath: dest,
      checksumsUrl: sumAsset ? (sumAsset.url || sumAsset.browser_download_url) : null,
      fileName: asset.name,
      headers: dlHeaders,
      signal,
      onProgress,
      fetchFn: fetchViaRedirect,
      timeoutMs: Number(u.downloadTimeoutMs) || 300000,
      checksumTimeoutMs: Number(u.checksumTimeoutMs) || 60000,
      allowMissingChecksum: allowMissing,
    });
    if (typeof auditLog === 'function') auditLog('update.download', asset.name);
    const pkgPath = (res && (res.packagePath || res.path)) || dest;
    return Object.assign({}, res, { packagePath: pkgPath });
  }
  function buildPortablePlan(packagePath) {
    const u = rtUpd();
    const base = hubStateDir();
    const ts = Date.now();
    const args = (process.defaultApp && process.argv[1]) ? [process.argv[1]] : [];
    const installDir = path.dirname(process.execPath);
    /* [N205] 便携默认数据位于程序目录/data（或用户自定义在程序目录内）：自动把 userData 相对路径加入保护清单，
       且 staging/backup 放系统临时目录（程序目录与数据目录之外），杜绝替换覆盖数据与自拷贝递归。 */
    let userDataDir = '';
    try { userDataDir = app && typeof app.getPath === 'function' ? app.getPath('userData') : ''; } catch (_) {}
    const prot = computePortableProtection({
      installDir, userDataDir,
      configuredPreserve: Array.isArray(u.preserveRelativePaths) ? u.preserveRelativePaths : [],
      tmpDir: os.tmpdir(), ts,
    });
    return createUpdatePlan({
      zipPath: packagePath,
      installDir,
      parentPid: process.pid,
      stagingDir: prot.stagingDir,
      backupDir: prot.backupDir,
      preservePaths: prot.preservePaths,
      relaunch: { command: process.execPath, args },
      resultFile: path.join(base, 'last-update-result.json'),
      timeoutMs: 60000,
    });
  }
  function defaultLaunchInstaller(installerPath) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        /* 交互式 NSIS 覆盖安装向导（不加 /S 静默让用户可见进度）；windowsHide:false 保证安装窗口可见 */
        child = cp.spawn(installerPath, [], { detached: true, stdio: 'ignore', windowsHide: false });
      } catch (e) { reject(e); return; }
      const cleanup = () => { child.removeListener('error', onError); child.removeListener('spawn', onSpawn); };
      const onError = err => { cleanup(); reject(err); };
      const onSpawn = () => { cleanup(); try { child.unref(); } catch (_) {} resolve({ ok: true, pid: child.pid || 0 }); };
      child.once('error', onError);
      child.once('spawn', onSpawn);
    });
  }
  async function applyUpdateAdapter({ packagePath, mode }) {
    if (mode === 'nsis') {
      /* [N208-B3/M-P0-1] hub 下载并校验的是真实 NSIS .exe 安装器（非 electron-updater 缓存包），
         直接启动该已校验 exe 覆盖安装，绝不调 autoUpdater.quitAndInstall（其内部无已下载缓存必断链）；
         不盲调 app.quit()：由 NSIS 安装向导接管关闭/替换运行中应用。 */
      const isDryRun = deps.updateDryRun === true || process.env.LSM_UPDATE_DRY_RUN === '1';
      const pkg = String(packagePath || '');
      if (!pkg || !/\.exe$/i.test(pkg)) return { ok: false, mode: 'nsis', error: 'NSIS 安装包路径无效（须为 .exe 安装器）：' + pkg };
      if (!fs.existsSync(pkg)) return { ok: false, mode: 'nsis', error: 'NSIS 安装器文件不存在：' + pkg };
      if (isDryRun && typeof deps.launchInstallerFn !== 'function') return { ok: true, dryRun: true, mode: 'nsis', startedInstaller: true, installerPath: pkg, packagePath: pkg, message: 'dry run：已验证安装包未真实启动' };   /* [N208-B3] dryRun 默认绝不真启动安装器 */
      const launch = typeof deps.launchInstallerFn === 'function' ? deps.launchInstallerFn : defaultLaunchInstaller;
      try {
        const lr = await Promise.resolve(launch(pkg));
        if (lr === false || (lr && lr.ok === false)) {
          return { ok: false, mode: 'nsis', error: 'NSIS 安装器启动失败：' + String((lr && lr.error) || 'launch failed') };
        }
      } catch (err) {
        if (typeof auditLog === 'function') auditLog('update.installerStartFailed', String(err && err.message || err));
        return { ok: false, mode: 'nsis', error: 'NSIS 安装器启动失败：' + String(err && err.message || err) };
      }
      if (isDryRun) return { ok: true, dryRun: true, mode: 'nsis', startedInstaller: true, installerPath: pkg, packagePath: pkg, message: 'dry run：已模拟启动 NSIS 安装向导' };
      return { ok: true, mode: 'nsis', startedInstaller: true, packagePath: pkg, message: '已启动 NSIS 安装向导，请在安装向导中完成覆盖升级' };
    }
    const isDryRun = deps.updateDryRun === true || process.env.LSM_UPDATE_DRY_RUN === '1';
    if (!isDryRun && mode === 'dev') return { ok: false, error: '当前为未打包开发模式，不执行程序目录替换；请使用便携打包版验证 Restart to update' };
    if (!isDryRun && mode !== 'portable') return { ok: false, error: '当前平台不支持便携自动替换更新' };   /* dryRun 只落盘计划 JSON 不触碰目录，跨平台 E2E 均可安全验证 */
    if (isDryRun) {
      const dryBase = hubStateDir();
      fs.mkdirSync(dryBase, { recursive: true });
      const dryPlan = buildPortablePlan(packagePath);
      const dryPlanPath = path.join(dryBase, `update-plan-${Date.now()}.json`);
      fs.writeFileSync(dryPlanPath, JSON.stringify(dryPlan, null, 2), 'utf8');
      return { ok: true, dryRun: true, mode: 'portable', planPath: dryPlanPath };
    }
    if (portableApplyBusy) return { ok: true, mode: 'portable', alreadyInProgress: true, note: '便携更新已进入替换启动流程，忽略重复触发' };
    portableApplyBusy = true;
    try {
    const base = hubStateDir();
    fs.mkdirSync(base, { recursive: true });
    const plan = buildPortablePlan(packagePath);
    const planPath = path.join(base, `update-plan-${Date.now()}.json`);
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8');
    const appDirBase = deps.appDir || (packageJsonPath ? path.dirname(packageJsonPath) : process.cwd());
    const helperPath = resolveUnpackedScriptPath(appDirBase, rtUpd().helperScriptRelativePath || 'scripts/portable-updater.js');
    if (!fs.existsSync(helperPath)) { portableApplyBusy = false; return { ok: false, error: '未找到便携更新助手脚本：' + helperPath }; }
    const doSpawn = typeof deps.spawnFn === 'function' ? deps.spawnFn : ((...a) => cp.spawn(...a));
    const graceMs = Number.isFinite(deps.graceMs) && deps.graceMs >= 0 ? deps.graceMs : 350;
    /* [UC-063] 先订阅 error/exit 防 uncaughtException；宽限窗内收到 error 或任何提前 exit 均判启动失败绝不 quit */
    let child;
    let helperLogFd = null;
    const helperLogPath = path.join(base, 'portable-helper-stdio.log');
    try {
      const launchSpec = await resolvePortableHelperLaunch({
        app, processExecPath: process.execPath, installDir: (plan && plan.installDir) || path.dirname(process.execPath),
        deps, tmpDir: os.tmpdir(), fsMod: fs,
      });
      try { helperLogFd = fs.openSync(helperLogPath, 'w'); } catch { helperLogFd = null; }
      child = doSpawn(launchSpec.command, [helperPath, planPath], {
        cwd: launchSpec.cwd,
        env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
        detached: true, stdio: helperLogFd !== null ? ['ignore', helperLogFd, helperLogFd] : 'ignore', windowsHide: true,
      });
    } catch (err) {
      if (helperLogFd !== null) { try { fs.closeSync(helperLogFd); } catch {} helperLogFd = null; }
      if (typeof auditLog === 'function') auditLog('update.helperStartFailed', String(err && err.message || err));
      portableApplyBusy = false;
      return { ok: false, mode: 'portable', error: '便携更新助手启动失败：spawn 抛错 ' + String(err && err.message || err) };
    }
    if (helperLogFd !== null) { try { fs.closeSync(helperLogFd); } catch {} helperLogFd = null; }
    const launched = await new Promise(resolve => {
      let settled = false;
      let timer = null;
      const cleanupListeners = () => {
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
      };
      const onError = err => {
        finish(false, 'error: ' + String(err && err.message || err));
      };
      const onExit = (code, sig) => {
        finish(false, `宽限窗内提前退出 exit code=${code} signal=${sig || ''}`);
      };
      const finish = (ok, reason) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        cleanupListeners();
        if (ok) child.on('error', err => { try { console.warn('[LSM] 便携更新助手运行期错误:', err && err.message || err); } catch (_) {} });
        resolve({ ok, reason });
      };
      child.once('error', onError);
      child.once('exit', onExit);
      timer = setTimeout(() => finish(true), graceMs);   /* 不 unref：必须真实触发宽限窗确认后才 quit */
      try { child.unref(); } catch (_) {}
    });
    if (!launched.ok) {
      console.warn('[LSM] 便携更新助手启动失败，已阻止应用退出：', launched.reason);
      if (typeof auditLog === 'function') auditLog('update.helperStartFailed', String(launched.reason || ''));
      portableApplyBusy = false;
      return { ok: false, mode: 'portable', error: '便携更新助手启动失败：' + launched.reason };
    }
    if (app && typeof app.quit === 'function') app.quit();
    return { ok: true, mode: 'portable', planPath };
    } catch (err) {
      portableApplyBusy = false;
      throw err;
    }
  }

  const hub = createUpdateHub({
    getCurrentVersion: () => (app && typeof app.getVersion === 'function' ? app.getVersion() : ''),
    getRepoUrl: () => repoWebUrl(),
    getMode: hubMode,
    fetchLatestRelease: hubFetchLatestRelease,
    downloadAsset: hubDownloadAsset,
    applyUpdate: applyUpdateAdapter,
    prefsStore: {
      load: () => {
        try {
          const s = ((typeof getDb === 'function' && getDb()) || {}).settings?.update || {};
          return { autoDownload: s.autoDownload != null ? !!s.autoDownload : !!rtUpd().autoDownload, skippedVersion: s.skippedVersion || '' };
        } catch (_) { return {}; }
      },
      save: (patch) => {
        try {
          if (typeof getDb !== 'function') return;
          const d = getDb();
          if (!d || !d.settings) return;
          d.settings.update = d.settings.update || {};
          Object.assign(d.settings.update, patch);
          if (typeof deps.saveDb === 'function') deps.saveDb();
        } catch (_) {}
      },
    },
  });
  hub.subscribe(snap => {
    if (typeof deps.send === 'function') { try { deps.send('update:status', { event: 'hub-state', snapshot: snap }); } catch (_) {} }
  });
  async function checkForUpdates(manual = true, opts = {}) {
    const s = await hub.check({ manual: !!manual });
    /* [N208-B3] source:'center-ipc' 标识设置页 IPC 手动检查：前端 updateCenter 据此只更新弹窗/胶囊不弹 toast，
       由 app-actions-core 对 centerCheckUpdate 返回值弹唯一一次 toast；托盘直接调用无 source 仍由 updateCenter 弹一次 */
    if (manual && typeof deps.send === 'function') {
      try {
        deps.send('update:status', Object.assign({ event: 'hub-manual-result', snapshot: s }, (opts && opts.source) ? { source: opts.source } : {}));
      } catch (_) {}
    }
    return s;
  }
  /** [N208-B3] 启动读取并消费便携更新外部 helper 结果文件（只读一次后删除，坏文件也清理防无限残留） */
  function consumePortableUpdateResult() {
    const file = path.join(hubStateDir(), 'last-update-result.json');
    try { if (!fs.existsSync(file)) return null; } catch (_) { return null; }
    let data = null;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { data = null; }
    try { fs.unlinkSync(file); } catch (_) {}
    if (!data || typeof data !== 'object') return null;
    if (typeof deps.send === 'function') {
      try { deps.send('update:status', { event: 'last-update-result', result: data }); } catch (_) {}
    }
    return data;
  }
  function startAutoCheck() {
    const cfg = rtUpd();
    if (cfg.autoCheckOnStart === false || autoCheckTimer) return autoCheckTimer;
    autoCheckTimer = setTimeout(() => {
      autoCheckTimer = null;
      hub.check({ manual: false }).catch(() => {});
    }, Math.max(1000, Number(cfg.autoCheckDelayMs) || 15000));
    if (typeof autoCheckTimer.unref === 'function') autoCheckTimer.unref();
    return autoCheckTimer;
  }
       
  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('update:ghCheck', () => updateGhCheck());
    ipcHandle('update:ghDownload', () => updateGhDownload());
    ipcHandle('update:check', () => updateCheck());
    ipcHandle('update:install', () => updateInstall());
    ipcHandle('update:centerGet', () => hub.getSnapshot());   /* [N168] 标准契约更新中心 */
    ipcHandle('update:centerCheck', (_ev, p) => checkForUpdates(!p || p.manual !== false, { source: 'center-ipc' }));
    ipcHandle('update:centerDownload', () => {
      const s = hub.getSnapshot();
      if (s.state !== 'available' && s.state !== 'error') return { ok: false, started: false, state: s.state };
      hub.startDownload();
      return { ok: true, started: true, snapshot: hub.getSnapshot() };
    });
    ipcHandle('update:centerCancel', () => ({ ok: hub.cancelDownload() }));
    ipcHandle('update:centerAction', async (_ev, p) => {
      const a = (p && p.action) || '';
      if (a === 'skip') return { ok: true, snapshot: await hub.skipVersion() };
      if (a === 'setAuto') return { ok: true, snapshot: hub.setAutoDownload(!!(p && p.value)) };
      if (a === 'apply' || a === 'restart') {
        const r = await hub.restartToUpdate();
        if (!r.ok && typeof deps.send === 'function') deps.send('update:status', { event: 'hub-action-error', message: r.error || 'apply failed' });
        return r;
      }
      return { ok: false, error: 'unknown update action: ' + a };
    });
  }

  return {
    publishTarget, ghHeaders, updateGhCheck, updateGhDownload, updateCheck, updateInstall, hub, checkForUpdates, startAutoCheck,
    applyUpdateAdapter, hubDownloadAsset, registerIpc,
    reloadHubPrefs: () => hub.reloadPrefs(),
    consumePortableUpdateResult,
  };
}
       
module.exports = { createUpdateService, shouldUseElectronAutoUpdater, initElectronAutoUpdater, sha256FileStream, resolveUnpackedScriptPath, selectHubAssetByArch, preparePortableHelperRunner, resolvePortableHelperLaunch };
