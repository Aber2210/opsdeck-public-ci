'use strict';
/** [N209-B] 应用内一键升级干净 VM harness 纯函数库（跨平台、零 Electron/网络副作用）。 */
const { isValidReleaseVersion } = require('./version-sync-lib.js');

const REQUIRED_INAPP_STEPS = Object.freeze({
  portable: Object.freeze([
    'preclean', 'extract-base', 'launch-base-seed',
    'inapp-check-download', 'inapp-apply-and-relaunch', 'verify-upgraded-runtime-and-data',
  ]),
  nsis: Object.freeze([
    'preclean', 'install-base-seed', 'launch-base',
    'inapp-check-download', 'inapp-launch-and-complete-installer', 'verify-upgraded-runtime-and-data',
  ]),
});

function flagVal(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function parseInappArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const kind = flagVal(args, '--kind') || '';
  if (kind !== 'portable' && kind !== 'nsis') throw new Error('缺少或非法 --kind（须为 portable|nsis）：' + kind);
  const baseZipDir = flagVal(args, '--base-zip-dir') || '';
  const baseNsisDir = flagVal(args, '--base-nsis-dir') || '';
  const workDir = flagVal(args, '--work') || '';
  const reportPath = flagVal(args, '--report') || '';
  if (!workDir) throw new Error('缺少必填参数 --work 工作目录');
  if (!reportPath) throw new Error('缺少必填参数 --report 报告路径');
  if (kind === 'portable' && !baseZipDir) throw new Error('portable 模式缺少 --base-zip-dir');
  if (kind === 'nsis' && !baseNsisDir) throw new Error('nsis 模式缺少 --base-nsis-dir');

  const baseVersion = flagVal(args, '--base-version') || '0.1.0';
  if (!isValidReleaseVersion(baseVersion)) throw new Error('--base-version 非法 version（须为 x.y.z）：' + baseVersion);
  let targetVersion;
  if (args.includes('--target-version')) {
    targetVersion = flagVal(args, '--target-version') || '';
    if (!isValidReleaseVersion(targetVersion)) throw new Error('--target-version 非法 version（须为 x.y.z）：' + targetVersion);
  }

  const expectRaw = flagVal(args, '--expect-target-sha256') || '';
  if (expectRaw && !/^[0-9a-f]{64}$/i.test(expectRaw)) throw new Error('--expect-target-sha256 须为 64 位 hex sha256 值');

  return {
    kind,
    baseZipDir,
    baseNsisDir,
    targetZipDir: flagVal(args, '--target-zip-dir') || '',
    targetNsisDir: flagVal(args, '--target-nsis-dir') || '',
    workDir,
    reportPath,
    baseVersion,
    targetVersion,
    liveGithub: args.includes('--live-github'),
    expectTargetSha256: expectRaw.toLowerCase(),
  };
}

function sha256SumsText(entries) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter(e => e && typeof e.name === 'string' && e.name.length > 0 && e.name.toLowerCase() !== 'sha256sums')
    .slice()
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (!list.length) return '';
  return list.map(e => `${String(e.sha256).toLowerCase()}  ${e.name}`).join('\n') + '\n';
}

function buildMockReleasePayload({ targetVersion, baseUrl, assets, publishedAt } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const kept = (Array.isArray(assets) ? assets : []).filter(a => {
    const n = String((a && a.name) || '');
    if (!n || n.includes('/') || n.includes('\\')) return false;
    const lower = n.toLowerCase();
    if (lower === 'sha256sums' || lower.endsWith('.zip')) return true;
    return lower.endsWith('.exe') && !/uninstall/i.test(n);
  });
  return {
    tag_name: 'v' + targetVersion,
    name: 'OpsDeck v' + targetVersion,
    published_at: publishedAt || new Date().toISOString(),
    body: 'In-app upgrade verification package',
    html_url: base,
    assets: kept.map(a => {
      const name = String(a.name);
      const url = base + '/' + encodeURIComponent(name);
      return { name, size: Number(a.size) || 0, content_type: 'application/octet-stream', url, browser_download_url: url };
    }),
  };
}

function classifyInstallerButtonText(text) {
  const s = String(text || '').replace(/&/g, '').trim().toLowerCase();
  if (!s) return 'other';
  if (s.includes('cancel') || s.includes('back') || s.includes('取消') || s.includes('返回')) return 'skip';
  if (s.includes('install') || s.includes('安装')) return 'install';
  if (s.includes('next') || s.includes('下一步') || s.endsWith('>')) return 'next';
  if (s.includes('finish') || s.includes('完成')) return 'finish';
  if (s === 'ok' || s === 'yes' || s.includes('确定') || s.includes('是')) return 'ok';
  return 'other';
}

function validateInappReport(report, kind) {
  if (!Object.prototype.hasOwnProperty.call(REQUIRED_INAPP_STEPS, kind)) {
    return { ok: false, missingOrFailed: ['kind:' + String(kind)] };
  }
  const missingOrFailed = [];
  const steps = report && Array.isArray(report.steps) ? report.steps : [];
  for (const id of REQUIRED_INAPP_STEPS[kind]) {
    const row = steps.find(s => s && s.id === id);
    if (!row || row.ok !== true) missingOrFailed.push(id);
  }
  if (!report || report.ok !== true) missingOrFailed.push('report.ok');
  if (!report || report.mode !== kind) missingOrFailed.push('report.mode');
  const sum = report && report.summary;
  if (!sum || sum.finalVersion !== sum.targetVersion || sum.seedPreserved !== true) missingOrFailed.push('summary');
  return { ok: missingOrFailed.length === 0, missingOrFailed };
}

function redactSecretText(text, secret) {
  const s = String(text == null ? '' : text);
  if (secret == null || String(secret) === '') return s;
  return s.split(String(secret)).join('***REDACTED***');
}

/* [N209-CR01] 容错关闭 Electron 应用：NSIS 覆盖安装中断开 Playwright 连接后 app.process() 会同步抛 TypeError，
   必须独立捕获且继续尝试 close/kill，任何路径都不向调用方抛出异常。 */
async function closeElectronAppSafe(appObj, opts = {}) {
  if (!appObj) return;
  const sleep = typeof opts.sleepFn === 'function' ? opts.sleepFn : (ms => new Promise(r => setTimeout(r, ms)));
  const closeTimeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 12000;
  let proc = null;
  try { proc = appObj.process(); } catch { proc = null; }
  const pid = proc && Number(proc.pid);
  /* [N209-CR06] 持有有界超时 timer 句柄并在 race 结束后 clearTimeout，避免 close 快速完成仍残留 12s timer 拖住进程退出 */
  let capTimer = null;
  const capP = new Promise(resolve => { capTimer = setTimeout(resolve, closeTimeoutMs); });
  try { await Promise.race([Promise.resolve().then(() => appObj.close()), capP]).catch(() => {}); } catch {}
  finally { if (capTimer !== null) { try { clearTimeout(capTimer); } catch {} capTimer = null; } }
  try { if (proc && proc.exitCode === null && typeof proc.kill === 'function') proc.kill(); } catch {}
  if (pid && typeof opts.pidAliveFn === 'function') {
    for (let i = 0; i < 20; i++) {
      let alive = false;
      try { alive = !!opts.pidAliveFn(pid); } catch { alive = false; }
      if (!alive) break;
      try { await sleep(500); } catch {}
    }
  }
}

/* [N209] 收尾报告判定的非循环实现：先按步骤/summary 算出 preOk 写入 report.ok，再用产品 validateInappReport 交叉核验 */
function finalizeInappReport(report, kind) {
  if (!report || typeof report !== 'object') return false;
  const stepsOk = Array.isArray(report.steps) && report.steps.length > 0 && report.steps.every(s => s && s.ok === true);
  const sum = report.summary || {};
  const preOk = stepsOk && sum.finalVersion === sum.targetVersion && sum.seedPreserved === true;
  report.ok = !!preOk;
  const v = validateInappReport(report, kind);
  report.ok = !!preOk && v.ok === true;
  if (!report.ok) report.diagnostics = Object.assign({}, report.diagnostics || {}, { validationMissingOrFailed: v.missingOrFailed });
  return report.ok;
}

/* [N209-ASAR-UNCACHE] @electron/asar 按归档路径缓存 header：便携原地覆盖 app.asar 后必须先 uncache 再 extractFile，否则按旧偏移读出新文件 NUL/错位字节 */
function readAsarPackageFresh(asarLib, asarFile) {
  if (asarLib && typeof asarLib.uncache === 'function') asarLib.uncache(asarFile);
  else if (asarLib && typeof asarLib.uncacheAll === 'function') asarLib.uncacheAll();
  return JSON.parse(asarLib.extractFile(asarFile, 'package.json').toString('utf8'));
}

module.exports = {
  REQUIRED_INAPP_STEPS, parseInappArgs, sha256SumsText, buildMockReleasePayload,
  classifyInstallerButtonText, validateInappReport, redactSecretText, closeElectronAppSafe, finalizeInappReport, readAsarPackageFresh,
};
