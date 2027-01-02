/** [N59/N63] 插件安装 + 市场查询/镜像巡检领域服务（自 main.js 迁出）：
 *  plugins:install（清单 → 哈希 → ed25519 → TOFU 钉扎 → 依赖解析/lock/缓存）、
 *  plugins:installFromLock（离线缓存全命中即零网络 + 旧 lock 迁移写盘）、
 *  market:list / market:check / market:verifyChain（市场索引/更新检测/透明日志与见证核对）、
 *  [N63 R268] market:mirrorCheck（主索引 vs 镜像 diffIndexes，漂移审计 + webhook + >10 自动隔离 30min）
 *  与 syncWatch（定时巡检 15min，settings.market.watch 开关驱动）。
 *  状态/主进程能力经 deps 注入：getDb()、saveDb()、t()、auditLog()、outboundOk()、sanitizeDeep()、
 *  fetchAny()、fetchBufAny()、marketHeaders()、marketCacheDir()、pluginsDir()、pluginSandbox、refreshPlugins()、
 *  marketOrigins()、isQuarantined()、quarantineOrigin()、sendWebhook()；可选 fetchFn/now/setIntervalFn/clearIntervalFn/watchMs 供单测。
 *  IPC 注册由 registerIpc 承接（main.js P3 迁出）。 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { stableStringify } = require('./canon-lib.js');
const { verifyChain, rotationAllowed } = require('./trust-lib.js');
const { resolveDeps, bestWithin } = require('./dep-lib.js');
const { migrateLock } = require('./lock-migrate.js');
const { packageHashOf, readBodyCappedBuffer } = require('./util-lib.js');
const { diffIndexes } = require('./mirror-watch-lib.js');
const { normalizePluginMeta, PLUGIN_PERMS } = require('./plugin-manifest-lib.js');

/* [C-04] canonical 单源化：签名/验签共用 scripts/canon-lib.js */
function rawPubToKey(rawB64) {
  const raw = Buffer.from(rawB64, 'base64');
  if (raw.length !== 32) return null;
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

function createMarketService(deps) {
  const {
    getDb, saveDb, t, auditLog, outboundOk, sanitizeDeep,
    fetchAny, fetchBufAny, marketHeaders, marketCacheDir, pluginsDir,
    pluginSandbox, refreshPlugins,
    marketOrigins = () => [],
    isQuarantined = () => false,
    quarantineOrigin = () => 0,
    quarantineList = () => [],
    clearQuarantine = () => 0,
    sendWebhook = () => {},
    fetchFn = (...a) => fetch(...a),
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    clearIntervalFn = (id) => clearInterval(id),
    watchMs = 15 * 60 * 1000,
  } = deps;

  /* [UC-012] 与 market-client 同源口径一致：仅配置的市场源/镜像 origin 精确相等才携带 marketHeaders */
  function isTrustedMarketOriginUrl(u) {
    let origin;
    try { origin = new URL(String(u)).origin; } catch { return false; }
    if (!origin || origin === 'null') return false;
    const bases = [];
    try { if (typeof marketOrigins === 'function') bases.push(...marketOrigins()); } catch {}
    try {
      const mk = (getDb().settings || {}).market || {};
      if (mk.url) bases.push(mk.url);
      if (Array.isArray(mk.mirrors)) bases.push(...mk.mirrors);
    } catch {}
    for (const b of bases) { try { if (new URL(String(b)).origin === origin) return true; } catch {} }
    return false;
  }
  const headersForMarketUrl = u => (isTrustedMarketOriginUrl(u) ? marketHeaders() : {});

  async function installPlugin(payload) {                  /* [v7] 市场安装：清单 → 哈希 → ed25519 → TOFU 钉扎 */
    const db = getDb();
    const { url, consent } = payload || {};
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) return { ok: false, error: t('pm.errUrl') };
    if (!outboundOk(u)) return { ok: false, error: t('pm.errUrl') };   /* [R309] */
    let man;
    try {
      const r = await fetchFn(u, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      man = await r.json();
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
    const name = man && man.name;
    if (!name || !/^[a-zA-Z0-9_-]{1,40}$/.test(name)) return { ok: false, error: t('pm.errManifest') };
    if (!man.main && !man.probeCmd) return { ok: false, error: t('pm.errManifest') };
    /* [N123 R172/R251/R252] 供应链元数据：缺失放行；出现即严格校验（非法 URL/超长/未知字段拒绝） */
    const metaChk = normalizePluginMeta(man, { outboundOk });
    if (!metaChk.ok) return { ok: false, error: t('pm.errManifest') };
    const metaFields = {};
    if (metaChk.audit) metaFields.audit = metaChk.audit;
    if (metaChk.sbom) metaFields.sbom = metaChk.sbom;
    if (metaChk.provenance) metaFields.provenance = metaChk.provenance;
    const hasMeta = Object.keys(metaFields).length > 0;
    const metaSummary = { audit: metaChk.audit, sbom: metaChk.sbomSummary, provenance: metaChk.provenance };
    /* [v12] 二段式授权：清单声明权限、probeCmd 宿主 shell 能力或未签名 → 先回 needsConsent（渲染端确认后带 consent 重调） */
    const perms = Array.isArray(man.permissions) ? man.permissions.filter(x => typeof x === 'string' && PLUGIN_PERMS.includes(x)).slice(0, 10) : [];   /* [B02/R1-C-05] 白名单单源保留 ctx:env/fs:logs */
    const hasProbeCmd = typeof man.probeCmd === 'string' && man.probeCmd.trim().length > 0;   /* [B01/R1-A-02] */
    if ((perms.length || hasProbeCmd) && !consent) return { needsConsent: true, permissions: perms, ...(hasProbeCmd ? { probeCmd: true } : {}) };
    /* [B01/R1-A-03] 吊销检查（市场配置时）：网络异常或 404/405 以外的 HTTP 失败一律 fail-closed；
       仅 404/405（端点不存在，如静态 HTTP 目录托管）降级为 TOFU pin 校验并留审计。 */
    const mkt = String((db.settings.market || {}).url || '').replace(/\/+$/, '');
    let cachedRevoked = null;
    async function fetchMarketRevoked() {
      if (cachedRevoked) return cachedRevoked;
      const kr = await fetchFn(mkt + '/keys', { signal: AbortSignal.timeout(6000) });
      if (!kr.ok) {
        if (kr.status === 404 || kr.status === 405) { cachedRevoked = { absent: true, list: [] }; return cachedRevoked; }
        auditLog('plugin.revocationHttpFail', String(kr.status || 0));
        return null;
      }
      const keys = await kr.json();
      cachedRevoked = { absent: false, list: Array.isArray((keys || {}).revoked) ? keys.revoked : [] };
      return cachedRevoked;
    }
    if (mkt && man.signature && man.signature.pubkey) {
      let keysInfo = null;
      try { keysInfo = await fetchMarketRevoked(); } catch (e) { auditLog('plugin.revocationFetchFail', String(e && e.message || e)); }
      if (!keysInfo) return { ok: false, error: t('pm.marketTrustDown') };
      if (keysInfo.list.includes(man.signature.pubkey)) return { ok: false, error: t('pm.revoked') };
    }
    let logChain = null;   /* [B02/R1-C-07] 已验链日志用于客户端 /rotate 连续性验证 */
    if (mkt) {
      let j = null;
      try {
        const lr = await fetchFn(mkt + '/log', { signal: AbortSignal.timeout(6000) });
        if (lr.ok) j = await lr.json();
        else if (lr.status !== 404 && lr.status !== 405) { auditLog('plugin.logHttpFail', String(lr.status || 0)); return { ok: false, error: t('pm.marketTrustDown') }; }
      } catch (e) { auditLog('plugin.logFetchFail', String(e && e.message || e)); return { ok: false, error: t('pm.marketTrustDown') }; }
      if (j) {
        if (!verifyChain(j.log || [])) return { ok: false, error: t('mk.badChain') };
        logChain = Array.isArray(j.log) ? j.log : [];
        /* [S-02] 信任锚强制：市场透明日志非空时，签名公钥须归属该市场透明日志 */
        const sigPub = (man.signature || {}).pubkey || null;
        const onChain = (j.log || []).some(e => e.name === name && (!sigPub || e.pubkey === sigPub));
        if (!onChain && (j.log || []).length) {
          if (sigPub) return { ok: false, error: t('mk.offChain') };
          auditLog('plugin.offChain', name);
        }
      }
    }
    let verified = false, pubB64 = null;
    if (man.signature && man.signature.algo === 'ed25519' && man.signature.pubkey && man.signature.sig) {
      try {
        const key = rawPubToKey(man.signature.pubkey);
        verified = !!(key && crypto.verify(null, Buffer.from(stableStringify(man), 'utf8'), key, Buffer.from(man.signature.sig, 'base64')));
        if (verified) pubB64 = String(man.signature.pubkey);
      } catch {}
      if (!verified) return { ok: false, error: t('pm.errSig') };
    }
    /* [F-10/F-21] 未签名插件显式高危确认：签名可选（用户已批准承诺措辞变更），未签名 = 完整性与
       来源不可验证——首装/安装一律 needsConsent 二段式（渲染端文案注明风险），不再静默放行 */
    if (!pubB64 && !consent) return { needsConsent: true, unsigned: true, permissions: perms };
    const multi = Array.isArray(man.files) && man.files.length;
    if (!multi && (!man.dist || !/^https?:\/\//i.test(String(man.dist.url || '')) || !/^[0-9a-f]{64}$/.test(String(man.dist.sha256 || ''))))
      return { ok: false, error: t('pm.errManifest') };
    const resolveUrl = rel => rel.startsWith('http') ? rel : new URL(rel, u).href;
    /* [B01/R1-A-01] 依赖闭包预检与暂存：先完成全部下载、哈希、ed25519 验签、吊销与既有 pin 保护校验，
       任何一项失败在任何文件写盘之前返回；通过后才与主包一并落盘，杜绝覆盖已钉扎插件与半装状态。 */
    const stagedDeps = [];
    const depClosureItems = [];
    let depsReport = [];
    if (Array.isArray(man.deps) && man.deps.length) {
      /* [UC-052] 同名不同 range 全部累计：按 (name, range) 组合去重队列、按 name 缓存完整版本列表、
         按 name@version 精确缓存已拉 manifest；最后把所有累计 range 一并交给 resolveDeps 复核交集。 */
      const available = {}, versionListOf = {}, manifestByKey = new Map();
      const fetchedVersions = new Set();       /* 每个包只拉一次 /versions */
      const seenPairs = new Set();             /* name\0range 队列项去重 */
      const namesSeen = new Set();             /* 不同包数容量上限 60 */
      let capExceeded = false;
      const queue = [];
      const pushReq = (nm, rg) => {
        const range = rg || '*';
        if (!/^[a-zA-Z0-9_-]{1,40}$/.test(String(nm || ''))) return;
        const pk = nm + '\u0000' + range;
        if (seenPairs.has(pk)) return;
        if (!namesSeen.has(nm) && namesSeen.size >= 60) { capExceeded = true; return; }
        seenPairs.add(pk);
        namesSeen.add(nm);
        queue.push({ name: nm, range });
      };
      for (const d of man.deps) if (d) pushReq(d.name, d.range || '*');

      const fetchManifestFor = async (nm, ver) => {
        const key = nm + '@' + ver;
        if (manifestByKey.has(key)) return manifestByKey.get(key);
        const idx = (versionListOf[nm] || []).find(x => x && x.version === ver) || {};
        if (!idx.manifestUrl || !outboundOk(idx.manifestUrl)) return null;
        try {
          const mr = await fetchFn(idx.manifestUrl, { headers: headersForMarketUrl(idx.manifestUrl), signal: AbortSignal.timeout(8000) });
          if (!mr || mr.ok === false) return null;
          const dm = await mr.json();
          if (!dm || String(dm.name || nm) !== nm || !dm.dist || !/^[0-9a-f]{64}$/.test(String(dm.dist.sha256 || ''))) return null;
          manifestByKey.set(key, dm);
          return dm;
        } catch { return null; }
      };

      let qi = 0;
      while (qi < queue.length) {
        const d = queue[qi++];
        if (!fetchedVersions.has(d.name)) {
          fetchedVersions.add(d.name);
          try {
            const vr = await fetchAny(`/plugins/${encodeURIComponent(d.name)}/versions`);
            const list = ((vr && vr.versions) || []).filter(x => x && x.version);
            const vers = list.map(x => x.version);
            if (!vers.length) return { ok: false, error: t('mk.depMissing', { n: d.name }) };
            available[d.name] = vers;            /* 完整版本列表，不再截断成单版本 */
            versionListOf[d.name] = list;
          } catch { return { ok: false, error: t('mk.depMissing', { n: d.name }) }; }
        }
        const vers = available[d.name] || [];
        const best = bestWithin(vers, d.range || '*');
        if (!best) return { ok: false, error: t('mk.depMissing', { n: d.name }) };
        const dm = await fetchManifestFor(d.name, best);
        if (!dm) return { ok: false, error: t('mk.depMissing', { n: d.name }) };
        for (const sub of (Array.isArray(dm.deps) ? dm.deps : [])) if (sub && sub.name) pushReq(sub.name, sub.range || '*');
      }
      if (capExceeded) return { ok: false, error: t('mk.depMissing', { n: '>60' }) };

      const allWants = man.deps.map(d => ({ name: d.name, range: (d && d.range) || '*' }));
      /* resolveDeps 为纯同步函数且 depsOf(name, version) 按选定版本展开传递依赖；
         先迭代补齐所选版本对应的 manifest，直至 depsOf 不再缺缓存（上限防恶意版本环） */
      let plan = null, missingLeft = 0;
      for (let pass = 0; pass < 40; pass++) {
        const missing = new Map();
        plan = resolveDeps(available, allWants, (nm, ver) => {
          const dm = manifestByKey.get(nm + '@' + ver);
          if (dm) return (dm && dm.deps) || [];
          missing.set(nm + '@' + ver, { nm, ver });
          return [];
        });
        missingLeft = missing.size;
        if (!missingLeft) break;
        for (const m of missing.values()) {
          const dm = await fetchManifestFor(m.nm, m.ver);
          if (!dm) return { ok: false, error: t('mk.depMissing', { n: m.nm }) };
        }
      }
      if (missingLeft || !plan || !plan.ok) return { ok: false, error: (plan && plan.error) || t('mk.depMissing', { n: 'deps' }) };
      depsReport = plan.report || [];
      for (const item of plan.plan) {
        if (!/^[a-zA-Z0-9_-]{1,40}$/.test(String(item.name || ''))) return { ok: false, error: t('pm.errManifest') };
        const dm = manifestByKey.get(item.name + '@' + item.version);
        if (!dm || String(dm.name || item.name) !== item.name) return { ok: false, error: t('pm.errManifest') };
        const vIdx = (versionListOf[item.name] || []).find(x => x && x.version === item.version) || {};
        const manifestUrlOf = vIdx.manifestUrl || (dm.dist && dm.dist.url) || '';
        const depUrl = resolveUrl(String(dm.dist && dm.dist.url || ''));
        if (!outboundOk(depUrl)) return { ok: false, error: t('pm.errUrl') };
        let buf2 = null;
        try { buf2 = await fetchBufAny(depUrl); } catch {}
        if (!buf2 || crypto.createHash('sha256').update(buf2).digest('hex') !== dm.dist.sha256) return { ok: false, error: t('pm.errHash') + ' (dep ' + item.name + ')' };
        const depHash = crypto.createHash('sha256').update(buf2).digest('hex');
        let depVerified = false, depPub = null;
        if (dm.signature) {
          if (dm.signature.algo !== 'ed25519' || !dm.signature.pubkey || !dm.signature.sig) return { ok: false, error: t('pm.errSig') + ' (dep ' + item.name + ')' };
          try {
            const key = rawPubToKey(dm.signature.pubkey);
            depVerified = !!(key && crypto.verify(null, Buffer.from(stableStringify(dm), 'utf8'), key, Buffer.from(dm.signature.sig, 'base64')));
          } catch {}
          if (!depVerified) return { ok: false, error: t('pm.errSig') + ' (dep ' + item.name + ')' };
          depPub = String(dm.signature.pubkey);
        }
        if (depPub && mkt) {
          let depKeys = null;
          try { depKeys = await fetchMarketRevoked(); } catch {}
          if (!depKeys) return { ok: false, error: t('pm.marketTrustDown') };
          if (depKeys.list.includes(depPub)) return { ok: false, error: t('pm.revoked') };
        }
        const pin = db.pluginPins[item.name];
        if (pin && pin.pub) {
          /* 已有签名钉扎的插件：只允许同一发布者有效签名更新（或链上连续轮换）；绝不以未签代码覆盖 */
          const depRotOk = logChain && verifyChain(logChain) && rotationAllowed(logChain, pin.pub, depPub);
          if (!depVerified || (depPub !== pin.pub && !depRotOk)) return { ok: false, error: t('pm.errKeyChange') + ' (dep ' + item.name + ')' };
        } else if (pin && !pin.pub) {
          /* [G3/F-01 SOL-001 补全] 已存在 TOFU 未签名钉扎（pin.pub=null）：与主包路径同构保护——未签→签首升须显式 consent 确认、hash 变更拒绝防篡改 */
          if (depVerified && !consent) return { needsConsent: true, keyChange: true, permissions: perms, unsignedDep: item.name };
          if (pin.hash && pin.hash !== depHash) return { ok: false, error: t('pm.tampered') + ' (dep ' + item.name + ')' };
        } else if (!depVerified) {
          /* 无既有钉扎的未签名依赖首装：必须显式 consent；pin.pub 恒为 null，绝不伪造 signed:true */
          if (!consent) return { needsConsent: true, permissions: perms, unsignedDep: item.name };
        }
        stagedDeps.push({ name: item.name, version: item.version || dm.version || '1.0.0', buf: buf2, hash: depHash, pub: depVerified ? depPub : null });
        const rep = depsReport.find(x => x.name === item.name);
        const range = rep && rep.ranges && rep.ranges.length ? rep.ranges.join(' ') : '*';
        depClosureItems.push({ name: item.name, version: item.version || dm.version || '1.0.0', sha256: dm.dist.sha256, manifestUrl: manifestUrlOf || (dm.dist && dm.dist.url) || '', range });
      }
    }
    let pkgHash, singleBuf = null, singleHash = null, mainPin = null, multiWritten = null, multiFiles = null;
    if (multi) {
      /* [B02/SOL-033] 预检阶段只下载与校验到内存，不触碰磁盘与 pin；统一在下方提交阶段原子落盘 */
      multiWritten = [];
      for (const f of man.files) {
        if (!f || !f.path || !/^[0-9a-f]{64}$/.test(String(f.sha256 || '')) || f.path.includes('..') || path.isAbsolute(f.path) || f.path === 'manifest.json') return { ok: false, error: t('pm.errManifest') };
        let buf;
        try {
          const fu = resolveUrl(f.url || f.path);
          if (!outboundOk(fu)) return { ok: false, error: t('pm.errUrl') };   /* [R309] */
          const r = await fetchFn(fu, { signal: AbortSignal.timeout(60000) });
          if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
          try { buf = await readBodyCappedBuffer(r, 2 * 1024 * 1024); }
          catch (e3) { if (e3 && e3.code === 'BODY_TOO_LARGE') return { ok: false, error: t('pm.errTooLarge') }; throw e3; }
        } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
        if (crypto.createHash('sha256').update(buf).digest('hex') !== f.sha256) return { ok: false, error: t('pm.errHash') };
        multiWritten.push({ path: f.path, buf });
      }
      multiFiles = multiWritten.map(w => ({ path: w.path, sha256: crypto.createHash('sha256').update(w.buf).digest('hex') }));
      pkgHash = packageHashOf(multiFiles);
      const pin = db.pluginPins[name];
      /* [UC-010] 已钉扎签名公钥绝不以未签名包覆盖/抹成 null（即使 consent:true） */
      if (pin && pin.pub && !pubB64) return { ok: false, error: t('pm.errKeyChange') };
      /* [S-02] 未签名首装（pin.pub=null）后的首次签名升级：公钥锚定从无到有，须用户显式确认 */
      if (pin && !pin.pub && pubB64 && !consent) return { needsConsent: true, keyChange: true, permissions: perms };
      if (pin && !pin.pub && pin.hash && pin.hash !== pkgHash) return { ok: false, error: t('pm.tampered') };
      if (pin && pin.pub && pubB64 && pin.pub !== pubB64) {
        if (!(logChain && verifyChain(logChain) && rotationAllowed(logChain, pin.pub, pubB64))) return { ok: false, error: t('pm.errKeyChange') };
        auditLog('plugin.keyRotated', name);
      }
      mainPin = { hash: pkgHash, pub: pubB64, ...(perms.length ? { perms } : {}) };
    } else {
      /* v7 单文件路径：dist.url 下载 → sha256 校验 → pin 兼容 {hash:fileHash, pub} */
      let buf = null;
      try { buf = await fetchBufAny(resolveUrl(String(man.dist.url))); } catch {}
      if (!buf) return { ok: false, error: 'HTTP fetch failed: ' + String(man.dist.url) };
      singleBuf = buf;
      singleHash = crypto.createHash('sha256').update(buf).digest('hex');
      if (singleHash !== String(man.dist.sha256)) return { ok: false, error: t('pm.errHash') };
      const pin = db.pluginPins[name];
      if (pin && pin.pub && !pubB64) return { ok: false, error: t('pm.errKeyChange') };   /* [UC-010] */
      if (pin && pin.pub && pubB64 && pin.pub !== pubB64) {
        if (!(logChain && verifyChain(logChain) && rotationAllowed(logChain, pin.pub, pubB64))) return { ok: false, error: t('pm.errKeyChange') };
        auditLog('plugin.keyRotated', name);
      }
      if (pin && !pin.pub && pubB64 && !consent) return { needsConsent: true, keyChange: true, permissions: perms };   /* [S-02] 未签→签首升确认 */
      if (pin && !pin.pub && pin.hash && pin.hash !== singleHash) return { ok: false, error: t('pm.tampered') };
      mainPin = Object.assign({ hash: singleHash, pub: pubB64, ...(perms.length ? { perms } : {}) }, hasMeta ? { meta: metaFields } : {});
    }
    /* [UC-055] man.main 不允许绝对路径 / .. 段 / NUL（安装侧同步收口入口路径） */
    if (man.main !== undefined && man.main !== null && man.main !== '') {
      const mm = String(man.main);
      if (!mm || mm.includes('\0') || mm.split(/[\\/]+/).includes('..') || path.isAbsolute(mm) || /^[a-zA-Z]:/.test(mm)) return { ok: false, error: t('pm.errManifest') };
    }
    /* ——[B01/B02] 主包 + 全部依赖 + lock 统一原子落盘：任一写盘失败回滚已写文件与 pin，杜绝半装状态（SOL-033）—— */
    const rootEntry = { name, version: man.version || '1.0.0', sha256: multi ? pkgHash : singleHash, manifestUrl: u, range: '*' };
    let multiManifest = null;
    if (multi) {
      rootEntry.multi = true;
      rootEntry.files = multiFiles.map(f => ({ path: f.path, sha256: f.sha256 }));
      multiManifest = { name, version: man.version || '1.0.0', main: man.main, probeCmd: man.probeCmd, permissions: perms, files: multiFiles, ...metaFields };
    }
    const closure = [rootEntry, ...depClosureItems];
    const planMap = new Map();
    const addW = (dest, data) => planMap.set(path.resolve(dest), { dest: path.resolve(dest), data: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8') });
    if (multi) {
      const baseDir = path.resolve(pluginsDir(), name);
      for (const w of multiWritten) addW(path.join(baseDir, path.normalize(w.path)), w.buf);
      addW(path.join(baseDir, 'manifest.json'), JSON.stringify(multiManifest, null, 2));
    } else if (man.main) {
      addW(path.join(pluginsDir(), `${name}.js`), singleBuf);
    } else {
      addW(path.join(pluginsDir(), name, 'manifest.json'), JSON.stringify({ name, probeCmd: man.probeCmd, version: man.version || '1.0.0', permissions: perms, ...metaFields }, null, 2));
    }
    for (const sd of stagedDeps) addW(path.join(pluginsDir(), `${sd.name}.js`), sd.buf);
    addW(path.join(pluginsDir(), `${name}-lock.json`), JSON.stringify({ schema: 2, ts: Date.now(), entries: closure }, null, 2));
    const writePlan = [...planMap.values()];
    const backup = new Map(), staleFiles = [], createdDirs = [];
    const pinsBackup = JSON.parse(JSON.stringify(db.pluginPins || {}));
    try {
      await fsp.mkdir(pluginsDir(), { recursive: true });
      fs.mkdirSync(marketCacheDir(), { recursive: true });
      if (multi) {
        const baseDir = path.resolve(pluginsDir(), name);
        if (fs.existsSync(baseDir)) {
          for (const rel of fs.readdirSync(baseDir)) {
            const fp = path.join(baseDir, rel);
            if (fs.statSync(fp).isFile() && !planMap.has(path.resolve(fp))) { staleFiles.push(fp); backup.set(fp, fs.readFileSync(fp)); }
          }
        }
      }
      for (const w of writePlan) {
        if (!backup.has(w.dest)) backup.set(w.dest, fs.existsSync(w.dest) ? fs.readFileSync(w.dest) : null);
        let cur = path.dirname(w.dest);
        const missing = [];
        while (!fs.existsSync(cur)) { missing.push(cur); const up = path.dirname(cur); if (up === cur) break; cur = up; }
        await fsp.mkdir(path.dirname(w.dest), { recursive: true });
        createdDirs.push(...missing.reverse());
        const tmpDest = w.dest + `.tmp-${process.pid}-${Date.now()}`;
        await fsp.writeFile(tmpDest, w.data);
        await fsp.rename(tmpDest, w.dest);
      }
      for (const fp of staleFiles) fs.unlinkSync(fp);
      db.pluginPins[name] = mainPin;
      for (const sd of stagedDeps) db.pluginPins[sd.name] = { hash: sd.hash, pub: sd.pub, perms: [] };
      saveDb();
      for (const sd of stagedDeps) fs.writeFileSync(path.join(marketCacheDir(), `${sd.name}-${sd.version}.js`), sd.buf);
      if (!multi && singleBuf) fs.writeFileSync(path.join(marketCacheDir(), `${name}-${man.version || '1.0.0'}.js`), singleBuf);
      /* [UC-054] multi 离线缓存包：完整文件集 + manifest 元数据，聚合哈希由 installFromLock 重算复核 */
      if (multi) {
        const pkgCache = {
          multi: true, name, version: man.version || '1.0.0', sha256: pkgHash,
          manifest: multiManifest,
          files: multiWritten.map(w => ({ path: w.path, b64: Buffer.from(w.buf).toString('base64') })),
        };
        fs.writeFileSync(path.join(marketCacheDir(), `${name}-${man.version || '1.0.0'}.pkg.json`), JSON.stringify(pkgCache));
      }
    } catch (werr) {
      for (const [fp, prev] of backup) {
        try { if (prev === null) { if (fs.existsSync(fp)) fs.unlinkSync(fp); } else { fs.writeFileSync(fp, prev); } } catch {}
      }
      for (const d of [...createdDirs].reverse()) { try { if (fs.existsSync(d) && !fs.readdirSync(d).length) fs.rmdirSync(d); } catch {} }
      db.pluginPins = pinsBackup;
      try { saveDb(); } catch {}
      return { ok: false, error: String(werr && werr.message || werr) };
    }
    pluginSandbox.kill();
    refreshPlugins();
    auditLog('plugin.install', `${name}${verified ? ' (signed)' : ' (unsigned)'}${multi ? ' multi' : ''}${closure.length > 1 ? ` deps=${closure.length - 1}` : ''}`);
    if (man.deprecated) auditLog('plugin.deprecated', name);   /* 非阻断：仅登记 */
    return { ok: true, name, signed: verified, unsigned: !man.signature, deprecated: man.deprecated || null, ...(hasMeta ? { meta: metaSummary } : {}), ...(depsReport.length ? { depsReport } : {}) };
  }

  async function installFromLock(pRaw) {                   /* 离线安装：缓存全命中即零网络 */
    const name = String((sanitizeDeep(pRaw) || {}).name || '');
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name)) return { ok: false, error: t('pm.errManifest') };
    const lockPath = path.join(pluginsDir(), `${name}-lock.json`);
    let lock;
    try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { return { ok: false, error: 'no lock' }; }
    /* [v15 P6][D7] 读锁即迁移写盘（range 补默认 + schema:2；幂等） */
    const mig = migrateLock(lock);
    if (mig.changed) { lock = mig.lock; await fsp.writeFile(lockPath, JSON.stringify(mig.lock, null, 2)); auditLog('plugin.lockMigrated', name); }
    const miss = [];
    const bufs = {};
    const safeRelPath = rel => {
      if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel === 'manifest.json') return false;
      if (rel.split(/[\\/]+/).includes('..') || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return false;
      return true;
    };
    for (const en of lock.entries || []) {
      /* 名称与路径安全：拒绝穿越与保留名属性键 */
      if (!en || !/^[a-zA-Z0-9_-]{1,40}$/.test(String(en.name || '')) || ['__proto__', 'constructor', 'prototype'].includes(en.name)) {
        return { ok: false, error: t('pm.errManifest') };
      }
      if (en.multi) {
        let pkg = null;
        try { pkg = JSON.parse(fs.readFileSync(path.join(marketCacheDir(), `${en.name}-${en.version}.pkg.json`), 'utf8')); } catch {}
        let okPkg = !!(pkg && Array.isArray(pkg.files) && pkg.files.length && pkg.manifest && typeof pkg.manifest === 'object');
        const files = [], fileHashes = [];
        if (okPkg) {
          for (const f of pkg.files) {
            if (!f || !safeRelPath(f.path)) { okPkg = false; break; }
            const buf = Buffer.from(String(f.b64 || ''), 'base64');
            files.push({ path: f.path, buf });
            fileHashes.push({ path: f.path, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
          }
        }
        const aggHash = okPkg ? packageHashOf(fileHashes) : null;
        if (!okPkg || aggHash !== en.sha256) { miss.push(en.name); continue; }
        if (Array.isArray(en.files) && en.files.length) {
          const wantSet = new Set(en.files.map(f => f.path + ':' + f.sha256));
          const gotSet = new Set(fileHashes.map(f => f.path + ':' + f.sha256));
          if (wantSet.size !== gotSet.size || [...wantSet].some(x => !gotSet.has(x))) { miss.push(en.name); continue; }
        }
        bufs[en.name] = { multi: true, files, manifest: Object.assign({}, pkg.manifest, { files: fileHashes }) };
      } else {
        let cached = null;
        try { cached = fs.readFileSync(path.join(marketCacheDir(), `${en.name}-${en.version}.js`)); } catch {}
        if (!cached || crypto.createHash('sha256').update(cached).digest('hex') !== en.sha256) miss.push(en.name);
        else bufs[en.name] = cached;
      }
    }
    if (miss.length) return { ok: false, error: t('mk.offlineMiss', { list: miss.join('、') }) };
    for (const en of lock.entries) {
      const item = bufs[en.name];
      if (item && item.multi) {
        const baseDir = path.resolve(pluginsDir(), en.name);
        const keepRel = new Set(item.files.map(f => f.path));
        /* 清理目标目录中不在缓存清单内的残留文件，避免离线恢复后被 UC-056 判多余文件篡改 */
        const cleanStale = (dirAbs, relBase) => {
          let es = [];
          try { es = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
          for (const e of es) {
            const rel = relBase ? relBase + '/' + e.name : e.name;
            const fp = path.join(dirAbs, e.name);
            if (e.isDirectory()) { cleanStale(fp, rel); try { if (!fs.readdirSync(fp).length) fs.rmdirSync(fp); } catch {} }
            else if (rel !== 'manifest.json' && !keepRel.has(rel)) { try { fs.unlinkSync(fp); } catch {} }
          }
        };
        cleanStale(baseDir, '');
        for (const f of item.files) {
          const dest = path.resolve(baseDir, f.path);
          if (!dest.startsWith(baseDir + path.sep)) return { ok: false, error: t('pm.errManifest') };
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          await fsp.writeFile(dest, f.buf);
        }
        await fsp.mkdir(baseDir, { recursive: true });
        await fsp.writeFile(path.join(baseDir, 'manifest.json'), JSON.stringify(item.manifest, null, 2));
      } else {
        await fsp.writeFile(path.join(pluginsDir(), `${en.name}.js`), item);
      }
    }
    pluginSandbox.kill();
    refreshPlugins();
    auditLog('plugin.installOffline', name);
    return { ok: true, entries: (lock.entries || []).length };
  }

  async function marketList() {
    const db = getDb();
    const u = String((db.settings.market || {}).url || '').replace(/\/+$/, '');
    if (!u) return { ok: false, error: t('mk.errUrl') };
    if (!outboundOk(u)) return { ok: false, error: t('err.marketUrlDenied') };   /* [R309] */
    try {
      const r = await fetchFn(u + '/plugins', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const index = await r.json();
      let revoked = [];
      try { const kr = await fetchFn(u + '/keys', { signal: AbortSignal.timeout(5000) }); if (kr.ok) revoked = (await kr.json()).revoked || []; } catch {}
      return { ok: true, index, revoked };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }

  async function marketCheck() {                           /* 【D9】主进程真实汇总 */
    const db = getDb();
    const u = String((db.settings.market || {}).url || '').replace(/\/+$/, '');
    if (!u) return { ok: false, error: t('mk.errUrl') };
    if (!outboundOk(u)) return { ok: false, error: t('err.marketUrlDenied') };   /* [R309] */
    const pins = Object.entries(db.pluginPins || {}).filter(([, pin]) => pin && pin.hash);
    if (!pins.length) return { ok: true, updates: [], failed: [], unreachable: false };
    const updates = [], failed = [];
    let reachable = false;
    await Promise.all(pins.map(async ([name]) => {
      try {
        const r = await fetchFn(`${u}/plugins/${encodeURIComponent(name)}/latest?h=${db.pluginPins[name].hash}`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) { if (r.status === 404) return; failed.push(name); return; }
        reachable = true;
        const j = await r.json();
        if (j.update) updates.push({ name, latest: j.latest, manifestUrl: j.manifestUrl });
      } catch { failed.push(name); }
    }));
    const unreachable = !reachable && failed.length === pins.length;
    return { ok: true, updates, failed, unreachable };
  }

  async function marketVerifyChain() {                     /* 升级：见证交叉核对 */
    const db = getDb();
    const u = String((db.settings.market || {}).url || '').replace(/\/+$/, '');
    if (!u) return { ok: false, error: t('mk.errUrl') };
    if (!outboundOk(u)) return { ok: false, error: t('err.marketUrlDenied') };   /* [R309] */
    const w = String((db.settings.market || {}).witness || '').replace(/\/+$/, '');
    try {
      const r = await fetchFn(u + '/log', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      const valid = !!verifyChain(j.log || []);
      let witnessOk = null;
      if (w && valid && (j.log || []).length) {
        try {
          const wr = await fetchFn(w + '/witness/' + encodeURIComponent(u), { signal: AbortSignal.timeout(6000) });
          if (wr.ok) {
            const wj = await wr.json();
            const head = (j.log || [])[j.log.length - 1];
            witnessOk = wj.head === head.hash;       /* 见证头与市场链头一致 */
          } else witnessOk = false;
        } catch { witnessOk = false; }
      }
      return { ok: true, valid, witnessOk, length: (j.log || []).length };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }

  async function selfcheckAgainstChain(base) {              /* [N63 R267] 单源：索引 latest 对比透明日志链 */
    let index, log;
    try {
      const r = await fetchFn(base + '/plugins', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      index = await r.json();
      const lr = await fetchFn(base + '/log', { signal: AbortSignal.timeout(8000) });
      if (!lr.ok) return { ok: false, error: 'HTTP ' + lr.status };
      log = (await lr.json()).log || [];
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
    const valid = verifyChain(log);
    const chainBy = {};
    for (const e of log) if (e && e.name && e.name !== '__rotate__') chainBy[e.name] = e;
    const bp = (index && index.plugins) || {};
    const drift = [];
    for (const n of Object.keys(bp)) {
      const latest = (bp[n] || {}).latest || {};
      const ce = chainBy[n];
      if (!ce || ce.sha256 !== latest.distSha256 || (latest.version != null && ce.version !== latest.version))
        drift.push({ plugin: n, base: latest.distSha256 || null, there: ce ? ce.sha256 : null });
    }
    for (const n of Object.keys(chainBy)) if (!bp[n]) drift.push({ plugin: n, extra: true, base: null, there: chainBy[n].sha256 || null });
    if (drift.length > 0) {
      auditLog('market.mirrorDrift', `${base} selfcheck (${drift.length}): ${drift.slice(0, 20).map(x => x.plugin).join(',')}`);
      try { sendWebhook('market.mirrorDrift', null, t('mk.driftAlert', { n: drift.length })); } catch {}
    }
    return { ok: true, selfcheck: true, base, valid, drifted: drift.length, drift, mirrors: [], newlyQuarantined: [],
      quarantine: typeof quarantineList === 'function' ? quarantineList() : [] };
  }

  async function marketMirrorCheck() {                    /* [N63 R268/R280/R267] 多源 diffIndexes → 审计/webhook/隔离；单源自检 */
    const all = (typeof marketOrigins === 'function' ? marketOrigins() : [])
      .map(u => String(u || '').replace(/\/+$/, '')).filter(u => u && outboundOk(u));
    if (!all.length) return { ok: false, error: t('mk.errUrl') };
    if (all.length < 2) return selfcheckAgainstChain(all[0]);
    const active = all.filter(u => !isQuarantined(u));
    const base = active[0] || all[0];
    let baseIndex;
    try {
      const r = await fetchFn(base + '/plugins', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      baseIndex = await r.json();
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
    const mirrors = [], newlyQuarantined = [];
    let total = 0;
    for (const url of all.slice(1)) {
      if (isQuarantined(url)) { mirrors.push({ url, ok: false, skipped: true, quarantined: true, drifted: 0, drift: [] }); continue; }
      try {
        const r = await fetchFn(url + '/plugins', { signal: AbortSignal.timeout(8000) });
        if (!r.ok) { mirrors.push({ url, ok: false, error: 'HTTP ' + r.status, drifted: 0, drift: [] }); continue; }
        const idx = await r.json();
        const drift = diffIndexes(baseIndex, idx);
        total += drift.length;
        let quarantined = false;
        if (drift.length > 0) {
          auditLog('market.mirrorDrift', `${url} (${drift.length}): ${drift.slice(0, 20).map(x => x.plugin).join(',')}`);
          if (drift.length > 10) {
            quarantineOrigin(url);
            newlyQuarantined.push(url);
            quarantined = true;
            auditLog('market.mirrorQuarantine', url);
          }
        }
        mirrors.push({ url, ok: true, drifted: drift.length, drift, quarantined });
      } catch (e) { mirrors.push({ url, ok: false, error: String(e.message || e), drifted: 0, drift: [] }); }
    }
    if (total > 0) {
      try { sendWebhook('market.mirrorDrift', null, t('mk.driftAlert', { n: total })); } catch {}
    }
    return { ok: true, selfcheck: false, base, drifted: total, mirrors, newlyQuarantined,
      quarantine: typeof quarantineList === 'function' ? quarantineList() : [] };
  }

  function marketQuarantine(p) {                         /* [N63 R293] 查询 / 解除隔离（clear=origin|true） */
    let cleared = 0;
    const clear = p && typeof p === 'object' ? p.clear : undefined;
    if (clear) {
      cleared = clearQuarantine(clear);
      if (cleared) auditLog('market.quarantineCleared', String(clear === true ? '*' : clear));
    }
    return { ok: true, cleared, list: typeof quarantineList === 'function' ? quarantineList() : [] };
  }

  let watchTimer = null, watchBusy = false;
  function stopWatchTimer() {
    if (watchTimer != null) { try { clearIntervalFn(watchTimer); } catch {} watchTimer = null; }
  }
  function syncWatch() {                                 /* [N63 R268/R280] 15min 定时巡检，开关 market.watch 驱动 */
    const db = getDb();
    const enabled = !!(((db.settings || {}).market || {}).watch);
    if (!enabled) { stopWatchTimer(); return { ok: true, watching: false }; }
    if (watchTimer == null) {
      watchTimer = setIntervalFn(() => {
        const cur = getDb();
        if (!(((cur.settings || {}).market || {}).watch)) { stopWatchTimer(); return; }
        if (watchBusy) return;
        watchBusy = true;
        Promise.resolve().then(() => marketMirrorCheck()).catch(() => {}).finally(() => { watchBusy = false; });
      }, watchMs);
      if (watchTimer && typeof watchTimer.unref === 'function') watchTimer.unref();
    }
    return { ok: true, watching: true };
  }

  function registerIpc(ipcHandle) {
    ipcHandle('plugins:install', (e, p) => installPlugin(p));
    ipcHandle('plugins:installFromLock', (e, pRaw) => installFromLock(pRaw));
    ipcHandle('market:list', () => marketList());
    ipcHandle('market:check', () => marketCheck());
    ipcHandle('market:verifyChain', () => marketVerifyChain());
    ipcHandle('market:mirrorCheck', () => marketMirrorCheck());
    ipcHandle('market:quarantine', (e, p) => marketQuarantine(p));
  }

  return { installPlugin, installFromLock, marketList, marketCheck, marketVerifyChain, marketMirrorCheck, marketQuarantine, syncWatch, rawPubToKey, registerIpc };
}

module.exports = { createMarketService, rawPubToKey };
