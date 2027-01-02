/* [N167] 标准契约更新内核（纯 JS，零 Electron / Node IO / 网络依赖，UMD 导出可直接在其它 Node/浏览器项目复用）
 *
 * 设计目标（用户要求 7）：
 *  - 有限状态机状态迁移集中在纯函数 reduceSnapshot，不依赖任何框架；
 *  - createUpdateHub 通过注入适配器（下载/检查/应用更新/持久化）工作，与具体业务存储和窗口框架解耦；
 *  - 所有广播快照均为不可变副本，监听器异常隔离；支持取消下载（AbortSignal）、跳过版本、自动下载偏好。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.UpdateHubLib = factory();
})(globalThis, function () {
  'use strict';

  const UPDATE_STATES = Object.freeze(['idle', 'checking', 'available', 'downloading', 'ready', 'error']);
  const MONTHS_EN = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);

  function clone(v) { return JSON.parse(JSON.stringify(v)); }

  function parseSemver(v) {
    const s = String(v == null ? '' : v).trim().replace(/^[vV]/, '');
    const dash = s.indexOf('-');
    const core = dash >= 0 ? s.slice(0, dash) : s;
    const pre = dash >= 0 ? s.slice(dash + 1) : null;
    const parts = core.split('.').map(x => {
      const n = parseInt(x, 10);
      return Number.isFinite(n) ? n : 0;
    });
    while (parts.length < 3) parts.push(0);
    return { parts, pre };
  }

  function compareVersions(a, b) {
    const pa = parseSemver(a), pb = parseSemver(b);
    for (let i = 0; i < 3; i++) {
      if (pa.parts[i] !== pb.parts[i]) return pa.parts[i] > pb.parts[i] ? 1 : -1;
    }
    if (pa.pre === null && pb.pre === null) return 0;
    if (pa.pre === null) return 1;
    if (pb.pre === null) return -1;
    const sa = pa.pre.split('.'), sb = pb.pre.split('.');
    const len = Math.max(sa.length, sb.length);
    for (let i = 0; i < len; i++) {
      if (i >= sa.length) return -1;
      if (i >= sb.length) return 1;
      const x = sa[i], y = sb[i];
      if (x === y) continue;
      const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
      if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
      if (nx !== ny) return nx ? -1 : 1;
      return x > y ? 1 : -1;
    }
    return 0;
  }

  function isNewerVersion(current, latest) {
    if (!latest) return false;
    return compareVersions(latest, current) > 0;
  }

  function cleanInline(s) {
    return String(s == null ? '' : s)
      .replace(/<[^>]*>/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/(\*\*|__)/g, '')
      .replace(/`/g, '')
      .trim();
  }

  function parseReleaseNotes(markdown, opts = {}) {
    const fallbackTitle = opts.fallbackTitle || 'Release Notes';
    const lines = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n').split('\n');
    const sections = [];
    let cur = null;
    const looseItems = [];
    for (const ln of lines) {
      const t = ln.trim();
      if (!t) continue;
      const h = ln.match(/^\s*#{1,4}\s+(.+?)\s*$/);
      if (h) {
        const title = cleanInline(h[1]);
        cur = { title: title || fallbackTitle, items: [] };
        sections.push(cur);
        continue;
      }
      const li = ln.match(/^\s*(?:[-*•]|\d+\.)\s+(.+)$/);
      if (li) {
        const item = cleanInline(li[1]);
        if (!item) continue;
        if (cur) cur.items.push(item);
        else looseItems.push(item);
      } else if (!cur) {
        const txt = cleanInline(t);
        if (txt) looseItems.push(txt);
      } else {
        const extra = cleanInline(t);
        if (extra && cur.items.length) cur.items[cur.items.length - 1] += ' ' + extra;
      }
    }
    const nonEmpty = sections.filter(s => s.items.length > 0);
    if (looseItems.length) nonEmpty.unshift({ title: fallbackTitle, items: looseItems });
    const plainText = nonEmpty.map(s => s.title + '\n' + s.items.join('\n')).join('\n\n');
    return { title: fallbackTitle, sections: nonEmpty, plainText };
  }

  function formatReleaseDate(publishedAt, locale = 'en-US') {
    if (!publishedAt) return '';
    const d = new Date(publishedAt);
    if (Number.isNaN(d.getTime())) return String(publishedAt);
    if (locale === 'zh-CN') return d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日';
    return MONTHS_EN[d.getUTCMonth()] + ' ' + d.getUTCDate() + ', ' + d.getUTCFullYear();
  }

  function computeProgress(receivedBytes, totalBytes) {
    const r = Math.max(0, Number(receivedBytes) || 0);
    const t = Math.max(0, Number(totalBytes) || 0);
    const rMB = (r / (1024 * 1024)).toFixed(1);
    if (t > 0) {
      const tMB = (t / (1024 * 1024)).toFixed(1);
      const pct = Math.min(100, Math.max(0, Math.round((r / t) * 100)));
      return { receivedBytes: r, totalBytes: t, percent: pct, receivedMB: rMB, totalMB: tMB, label: rMB + 'MB / ' + tMB + 'MB', indeterminate: false };
    }
    return { receivedBytes: r, totalBytes: 0, percent: 0, receivedMB: rMB, totalMB: null, label: rMB + 'MB', indeterminate: true };
  }

  function resolveUpdateMode({ platform = 'win32', isPackaged = true, buildConfig = {} } = {}) {
    if (platform !== 'win32') return 'unsupported';
    if (!isPackaged) return 'dev';
    if (buildConfig && buildConfig.lsmBuildTarget != null && buildConfig.lsmBuildTarget !== '') return String(buildConfig.lsmBuildTarget).toLowerCase() === 'nsis' ? 'nsis' : 'portable';   /* [N202] 产物 package.json.lsmBuildTarget 优先 */
    const raw = (buildConfig && buildConfig.win && buildConfig.win.target) || [];
    const list = (Array.isArray(raw) ? raw : [raw]).map(x => String((x && typeof x === 'object') ? x.target : x || '').toLowerCase());
    if (list.includes('nsis')) return 'nsis';
    return 'portable';
  }

  function initialSnapshot(deps, prefs, now) {
    return {
      state: 'idle',
      revision: 0,
      updatedAt: now,
      badgeVisible: false,
      currentVersion: String(deps.getCurrentVersion ? deps.getCurrentVersion() : ''),
      version: null,
      publishedAt: null,
      dateText: '',
      notesTitle: 'Release Notes',
      notesSections: [],
      htmlUrl: null,
      repoUrl: deps.getRepoUrl ? deps.getRepoUrl() : null,
      packagePath: null,
      sha256Verified: false,
      progress: null,
      error: null,
      lastNotice: null,
      autoDownload: !!(prefs && prefs.autoDownload),
      mode: deps.getMode ? deps.getMode() : 'portable',
    };
  }

  /** 纯函数有限状态机：非法状态事件返回原引用 prev，合法迁移返回新对象并递增 revision */
  function reduceSnapshot(prev, event, now = Date.now()) {
    const type = event && event.type;
    const st = prev.state;
    const next = patch => Object.assign({}, prev, patch, { revision: (prev.revision || 0) + 1, updatedAt: now });

    if (type === 'AUTO_DOWNLOAD_CHANGED') return next({ autoDownload: !!(event.payload && event.payload.enabled) });

    if (type === 'CHECK_START') {
      if (st === 'downloading') return prev;
      return next({ state: 'checking', error: null, lastNotice: null });
    }
    if (type === 'CHECK_RESULT') {
      if (st !== 'checking') return prev;
      const p = event.payload || {};
      if (p.upToDate) return next({ state: 'idle', badgeVisible: false, version: null, error: null, lastNotice: 'up-to-date', packagePath: null });
      return next({
        state: 'available', badgeVisible: true,
        version: p.version || null, publishedAt: p.publishedAt || null, dateText: p.dateText || '',
        notesTitle: p.notesTitle || 'Release Notes', notesSections: Array.isArray(p.notesSections) ? p.notesSections : [],
        htmlUrl: p.htmlUrl || null, repoUrl: p.repoUrl || prev.repoUrl,
        error: null, lastNotice: null, packagePath: null, sha256Verified: false,
      });
    }
    if (type === 'CHECK_SKIPPED') {
      if (st !== 'checking') return prev;
      return next({ state: 'idle', badgeVisible: false, version: null, error: null, lastNotice: 'skipped' });
    }
    if (type === 'CHECK_FAILED') {
      if (st !== 'checking') return prev;
      return next({ state: 'error', badgeVisible: false, error: String((event.payload && event.payload.error) || 'check failed'), lastNotice: 'check-error' });
    }
    if (type === 'DOWNLOAD_START') {
      if (st !== 'available' && st !== 'error') return prev;
      return next({ state: 'downloading', badgeVisible: true, error: null, lastNotice: null, progress: computeProgress(0, 0) });
    }
    if (type === 'DOWNLOAD_PROGRESS') {
      if (st !== 'downloading') return prev;
      const p = event.payload || {};
      return next({ progress: computeProgress(p.receivedBytes, p.totalBytes) });
    }
    if (type === 'DOWNLOAD_VERIFIED') {
      if (st !== 'downloading') return prev;
      const p = event.payload || {};
      const size = Number(p.size) || 0;
      return next({
        state: 'ready', badgeVisible: true, packagePath: p.packagePath || null,
        sha256Verified: p.sha256Verified !== false, progress: computeProgress(size, size), error: null, lastNotice: null,
      });
    }
    if (type === 'DOWNLOAD_CANCELLED') {
      if (st !== 'downloading') return prev;
      return next({ state: prev.version ? 'available' : 'idle', badgeVisible: !!prev.version, progress: null, lastNotice: 'cancelled' });
    }
    if (type === 'DOWNLOAD_FAILED') {
      if (st !== 'downloading') return prev;
      const hasVer = !!prev.version;
      return next({ state: hasVer ? 'available' : 'error', badgeVisible: hasVer, progress: null, error: String((event.payload && event.payload.error) || 'download failed'), lastNotice: 'download-error' });
    }
    if (type === 'SKIP_VERSION') {
      return next({ state: 'idle', badgeVisible: false, lastNotice: 'skipped' });
    }
    return prev;
  }

  /** 标准契约更新中心：依赖全部注入，返回标准方法句柄 */
  function createUpdateHub(deps) {
    if (!deps || typeof deps.fetchLatestRelease !== 'function' || typeof deps.downloadAsset !== 'function') {
      throw new Error('createUpdateHub 缺少必要适配器方法（fetchLatestRelease / downloadAsset）');
    }
    const clock = deps.clock && typeof deps.clock.now === 'function' ? () => deps.clock.now() : () => Date.now();
    const prefsStore = deps.prefsStore || { load: () => ({}), save: () => {} };
    const loaded = prefsStore.load ? (prefsStore.load() || {}) : {};
    const prefs = { autoDownload: !!loaded.autoDownload, skippedVersion: loaded.skippedVersion || '' };

    let snap = initialSnapshot(deps, prefs, clock());
    const listeners = new Set();
    let dlAbort = null;
    let dlPromise = null;
    let checkPromise = null;

    function getSnapshot() { return clone(snap); }

    function emit(event) {
      const prev = snap;
      const next = reduceSnapshot(prev, event, clock());
      if (next === prev) return false;
      snap = next;
      const copy = getSnapshot();
      for (const fn of [...listeners]) {
        try { fn(clone(copy)); } catch (_) { /* 单个监听器异常隔离 */ }
      }
      return true;
    }

    function savePrefs(patch) {
      Object.assign(prefs, patch);
      if (prefsStore.save) prefsStore.save(patch);
    }

    function subscribe(fn) {
      if (typeof fn !== 'function') throw new Error('subscribe listener 必须为函数');
      listeners.add(fn);
      return () => listeners.delete(fn);
    }

    /** [N208-B3] initStorage 从磁盘恢复 DB 后重新同步用户偏好到 hub 闭包（否则重启后 skippedVersion/autoDownload 沿用启动早期旧值） */
    function reloadPrefs() {
      const cur = prefsStore.load ? (prefsStore.load() || {}) : {};
      prefs.autoDownload = !!cur.autoDownload;
      prefs.skippedVersion = cur.skippedVersion || '';
      emit({ type: 'AUTO_DOWNLOAD_CHANGED', payload: { enabled: prefs.autoDownload } });
      return getSnapshot();
    }

    const api = { getSnapshot, subscribe, check, startDownload, cancelDownload, skipVersion, setAutoDownload, restartToUpdate, reloadPrefs };

    async function check(opts = {}) {
      const manual = !!(opts && opts.manual);
      if (snap.state === 'downloading') return getSnapshot();
      /* [N209-HUB-READY] 后台非手动自动检查（如启动 15s 延迟定时器）不得把已下载并校验完成的 ready 打回 available 并清空 packagePath */
      if (!manual && snap.state === 'ready') return getSnapshot();
      if (snap.state === 'checking' && checkPromise) return checkPromise;

      checkPromise = (async () => {
        emit({ type: 'CHECK_START' });
        const ac = new AbortController();
        try {
          const rel = await deps.fetchLatestRelease({ signal: ac.signal, force: manual });
          if (!rel) throw new Error('更新接口返回空响应');
          const tag = rel.tagName || rel.version || '';
          const cur = String(deps.getCurrentVersion ? deps.getCurrentVersion() : '');
          if (!isNewerVersion(cur, tag)) {
            emit({ type: 'CHECK_RESULT', payload: { upToDate: true } });
            return getSnapshot();
          }
          const version = String(tag).replace(/^[vV]/, '');
          if (!manual && prefs.skippedVersion && prefs.skippedVersion === version) {
            emit({ type: 'CHECK_SKIPPED', payload: { version } });
            return getSnapshot();
          }
          const parsed = parseReleaseNotes(rel.body || rel.notes || '');
          emit({
            type: 'CHECK_RESULT',
            payload: {
              version, publishedAt: rel.publishedAt || rel.date || null,
              dateText: formatReleaseDate(rel.publishedAt || rel.date || '', (opts && opts.locale) || 'en-US'),
              notesTitle: parsed.title, notesSections: parsed.sections,
              htmlUrl: rel.htmlUrl || rel.html_url || null,
              repoUrl: deps.getRepoUrl ? deps.getRepoUrl() : snap.repoUrl,
            },
          });
          if (!manual && prefs.autoDownload) return await api.startDownload();
          return getSnapshot();
        } catch (e) {
          emit({ type: 'CHECK_FAILED', payload: { error: String((e && e.message) || e) } });
          return getSnapshot();
        }
      })();

      try { return await checkPromise; } finally { checkPromise = null; }
    }

    function startDownload() {
      if (snap.state === 'downloading' && dlPromise) return dlPromise;
      if (snap.state !== 'available' && snap.state !== 'error') return Promise.resolve(getSnapshot());
      if (!snap.version) return Promise.resolve(getSnapshot());

      const ac = new AbortController();
      dlAbort = ac;
      emit({ type: 'DOWNLOAD_START' });

      dlPromise = (async () => {
        try {
          const rel = { version: snap.version, htmlUrl: snap.htmlUrl };
          const res = await deps.downloadAsset({
            release: rel,
            signal: ac.signal,
            onProgress: (receivedBytes, totalBytes) => {
              if (dlAbort === ac) emit({ type: 'DOWNLOAD_PROGRESS', payload: { receivedBytes, totalBytes } });
            },
          });
          if (ac.signal.aborted) {
            emit({ type: 'DOWNLOAD_CANCELLED' });
          } else {
            emit({ type: 'DOWNLOAD_VERIFIED', payload: { packagePath: res && res.packagePath, size: (res && res.size) || 0, sha256Verified: res ? res.sha256Verified !== false : true } });
          }
        } catch (e) {
          if (ac.signal.aborted || (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'))) emit({ type: 'DOWNLOAD_CANCELLED' });
          else emit({ type: 'DOWNLOAD_FAILED', payload: { error: String((e && e.message) || e) } });
        } finally {
          if (dlAbort === ac) { dlAbort = null; dlPromise = null; }
        }
        return getSnapshot();
      })();

      return dlPromise;
    }

    function cancelDownload() {
      if (dlAbort && snap.state === 'downloading') { dlAbort.abort(); return true; }
      return false;
    }

    async function skipVersion() {
      if (snap.state === 'downloading') { cancelDownload(); await (dlPromise || Promise.resolve()); }
      if (snap.version) savePrefs({ skippedVersion: snap.version });
      emit({ type: 'SKIP_VERSION' });
      return getSnapshot();
    }

    function setAutoDownload(enabled) {
      savePrefs({ autoDownload: !!enabled });
      emit({ type: 'AUTO_DOWNLOAD_CHANGED', payload: { enabled: !!enabled } });
      return getSnapshot();
    }

    async function restartToUpdate() {
      if (snap.state !== 'ready' || !snap.packagePath) return { ok: false, error: 'update package not ready' };
      if (typeof deps.applyUpdate !== 'function') return { ok: false, error: 'applyUpdate adapter not implemented' };
      try {
        const res = await deps.applyUpdate({ packagePath: snap.packagePath, mode: deps.getMode ? deps.getMode() : snap.mode });
        return res || { ok: true };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    return api;
  }

  return {
    UPDATE_STATES, compareVersions, isNewerVersion, parseReleaseNotes, formatReleaseDate,
    computeProgress, resolveUpdateMode, reduceSnapshot, createUpdateHub,
  };
});
