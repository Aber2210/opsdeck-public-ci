#!/usr/bin/env node
'use strict';
/** [N209-B] 干净 Windows VM 应用内一键升级实测执行器（只在 GitHub Actions 独立 job 运行，本机绝不执行 main）：
 *  portable：本地 base zip 解压（含中文空格路径）→ 真实非 HEADLESS 启动写种子 → UI 更新检查/下载（SHA256SUMS 强校验）
 *            → 应用内 restart 触发外部 helper 替换 → 无竞态双证据确认 → 杀净拉起进程后独立启动验证新版本与数据保留。
 *  nsis：本地 base NSIS /S 起点安装 → 真实启动写种子 → UI 检查/下载 NSIS .exe（非 zip）并比对字节 →
 *        应用内 restart 拉起已下载安装器向导 → Win32 BM_CLICK 逐页点击完成覆盖安装（绝不外部 /S 冒充）→ 独立启动验证。
 *  --live-github：不启动 mock HTTP、不注入 LSM_UPDATE_MOCK_RELEASE、不开 ssrf.allowPrivate，PAT 仅经 saveSettings 产品路径注入；
 *        harness 子进程 env 一律剥离 RELEASE_GH_TOKEN，报告落盘前整体脱敏。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const http = require('http');
const {
  parseInappArgs, sha256SumsText, buildMockReleasePayload, validateInappReport, redactSecretText, closeElectronAppSafe, finalizeInappReport, readAsarPackageFresh,
} = require('./e4-inapp-upgrade-lib.js');
const { decodePsJsonBase64 } = require('./portable-update-plan-lib.js');
const {
  buildCleanElectronEnv, checkRuntimeInfo, evaluateCleanPreconditions, verifySeedPreserved,
} = require('./e4-win-lifecycle-lib.js');
const { isValidReleaseVersion } = require('./version-sync-lib.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha256File = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const normPath = p => String(p || '').replace(/^\\\\\?\\/, '').toLowerCase();
const samePathLoose = (a, b) => !!a && !!b && path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();

function findSingleFile(dir, pred, label) {
  if (!dir || !fs.existsSync(dir)) throw new Error(`${label} 目录不存在：${dir}`);
  const files = fs.readdirSync(dir).filter(f => pred(f) && fs.statSync(path.join(dir, f)).isFile());
  if (files.length !== 1) throw new Error(`${label} 在 ${dir} 中应恰好 1 个文件，实得 ${files.length}：${files.join(', ')}`);
  return path.join(dir, files[0]);
}

function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

function psExec(commandText, timeoutMs = 120000) {
  const r = cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', commandText], {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error('PowerShell 失败 exit=' + r.status + ': ' + String(r.stderr || r.stdout || '').slice(0, 500));
  return String(r.stdout || '');
}

function psJson(scriptBlock, timeoutMs = 60000) {
  const wrapped = `$__items = @(& { ${scriptBlock} }); $s = ConvertTo-Json -InputObject @($__items) -Compress -Depth 6; if ($null -eq $s -or $s -eq '') { $s = '[]' }; [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)))`;
  return decodePsJsonBase64(psExec(wrapped, timeoutMs));
}

function queryUninstallEntries() {
  const script = [
    "$paths=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');",
    "Get-ItemProperty $paths -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*OpsDeck*' } | Select-Object DisplayName,DisplayVersion,InstallLocation,UninstallString,PSPath",
  ].join(' ');
  return psJson(script, 60000);
}

function queryProcessesByName(exeBaseName) {
  const safe = String(exeBaseName).replace(/'/g, "''");
  return psJson(`Get-CimInstance Win32_Process -Filter "Name='${safe}'" -ErrorAction SilentlyContinue | Select-Object ProcessId,ExecutablePath,CommandLine,ParentProcessId`, 30000);
}

function findProcessesByExactExe(exePath) {
  const target = normPath(path.resolve(exePath));
  return queryProcessesByName(path.basename(exePath)).filter(p => p && normPath(p.ExecutablePath) === target);
}

function killProcessesByExactExe(exePath) {
  const procs = findProcessesByExactExe(exePath);
  for (const p of procs) {
    if (p.ProcessId && Number(p.ProcessId) !== process.pid) {
      cp.spawnSync('taskkill', ['/PID', String(p.ProcessId), '/T', '/F'], { stdio: 'ignore', timeout: 15000 });
    }
  }
  return procs.map(p => p.ProcessId);
}

function expandZip(zipPath, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  psExec(`Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(destDir)} -Force`, 300000);
}

function findAppRootDir(baseDir) {
  if (fs.existsSync(path.join(baseDir, 'resources', 'app.asar'))) return baseDir;
  const subs = fs.readdirSync(baseDir, { withFileTypes: true }).filter(e => e.isDirectory());
  for (const s of subs) {
    const cand = path.join(baseDir, s.name);
    if (fs.existsSync(path.join(cand, 'resources', 'app.asar'))) return cand;
  }
  return baseDir;
}

function readAsarPackage(installOrPortableDir) {
  const asar = require('@electron/asar');
  const asarFile = path.join(installOrPortableDir, 'resources', 'app.asar');
  return readAsarPackageFresh(asar, asarFile);
}

async function writeClickNsPs1(scriptPath) {
  const content = [
    "param([string]$LogPath = '')",
    "Add-Type -TypeDefinition @'",
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public class NsWinPick {',
    '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc cb, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hWnd);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int max);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);',
    '  public const uint BM_CLICK = 0x00F5;',
    '  public static string Text(IntPtr h) { var sb = new StringBuilder(1024); GetWindowTextW(h, sb, sb.Capacity); return sb.ToString(); }',
    '  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassNameW(h, sb, sb.Capacity); return sb.ToString(); }',
    '  public static List<IntPtr> VisibleTops() {',
    '    var list = new List<IntPtr>();',
    '    EnumWindows(delegate(IntPtr h, IntPtr l) { if (IsWindowVisible(h)) list.Add(h); return true; }, IntPtr.Zero);',
    '    return list;',
    '  }',
    '  public static List<string[]> Buttons(IntPtr parent) {',
    '    var list = new List<string[]>();',
    '    EnumChildWindows(parent, delegate(IntPtr h, IntPtr l) {',
    '      if (Cls(h) == "Button") list.Add(new string[] { h.ToString(), Text(h), IsWindowVisible(h).ToString(), IsWindowEnabled(h).ToString() });',
    '      return true;',
    '    }, IntPtr.Zero);',
    '    return list;',
    '  }',
    '  public static void Click(string hwndStr) { SendMessageW(new IntPtr(long.Parse(hwndStr)), BM_CLICK, IntPtr.Zero, IntPtr.Zero); }',
    '}',
    "'@",
    '',
    'function Classify-Btn([string]$raw) {',
    "  $s = ($raw -replace '&','').Trim().ToLowerInvariant()",
    "  if ($s.Length -eq 0) { return 'other' }",
    "  if ($s.Contains('cancel') -or $s.Contains('back') -or $s.Contains('取消') -or $s.Contains('返回')) { return 'skip' }",
    "  if ($s.Contains('install') -or $s.Contains('安装')) { return 'install' }",
    "  if ($s.Contains('next') -or $s.Contains('下一步') -or $s.EndsWith('>')) { return 'next' }",
    "  if ($s.Contains('finish') -or $s.Contains('完成')) { return 'finish' }",
    "  if ($s -eq 'ok' -or $s -eq 'yes' -or $s.Contains('确定') -or $s.Contains('是')) { return 'ok' }",
    "  return 'other'",
    '}',
    '',
    'foreach ($top in [NsWinPick]::VisibleTops()) {',
    '  $title = [NsWinPick]::Text($top)',
    "  if ($title -notmatch '(?i)OpsDeck|Setup|安装') { continue }",
    '  $btns = [NsWinPick]::Buttons($top)',
    '  if ($btns.Count -eq 0) { continue }',
    "  if ($LogPath) { Add-Content -LiteralPath $LogPath -Encoding UTF8 -Value (\"WIN hwnd=$top title='$title' buttons=$($btns.Count)\") }",
    '  foreach ($b in $btns) {',
    '    if ($LogPath) { Add-Content -LiteralPath $LogPath -Encoding UTF8 -Value ("  btn hwnd={0} text=[{1}] visible={2} enabled={3}" -f $b[0], $b[1], $b[2], $b[3]) }',
    '  }',
    '  $cands = @($btns | Where-Object { $_[2] -eq \'True\' -and $_[3] -eq \'True\' })',
    '  $chosen = $null',
    '  $chosenKind = \'\'',
    "  foreach ($prio in @('install', 'next', 'finish', 'ok')) {",
    '    foreach ($b in $cands) {',
    '      if ((Classify-Btn $b[1]) -eq $prio) { $chosen = $b; $chosenKind = $prio; break }',
    '    }',
    '    if ($null -ne $chosen) { break }',
    '  }',
    '  if ($null -ne $chosen) {',
    '    if ($LogPath) { Add-Content -LiteralPath $LogPath -Encoding UTF8 -Value ("CLICK hwnd={0} kind={1} text=[{2}] win=[{3}]" -f $chosen[0], $chosenKind, $chosen[1], $title) }',
    '    [NsWinPick]::Click($chosen[0])',
    '    exit 0',
    '  }',
    '}',
    'exit 0',
    '',
  ].join('\n');
  fs.writeFileSync(scriptPath, content, 'utf8');
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseInappArgs(argv);
  const reportPath = path.resolve(opts.reportPath);
  const workDir = path.resolve(opts.workDir);
  const live = !!opts.liveGithub;
  const token = live ? String(process.env.RELEASE_GH_TOKEN || '') : '';
  const red = text => redactSecretText(String(text == null ? '' : text), token);

  if (live && !token) {
    throw new Error('live-github 模式缺少 harness 环境变量 RELEASE_GH_TOKEN（fail-closed）');
  }

  const report = {
    ok: false, mode: opts.kind, liveGithub: live, startedAt: new Date().toISOString(),
    platform: process.platform, runnerOs: process.env.RUNNER_OS || '', runnerImageOS: process.env.ImageOS || '',
    versions: { baseVersion: opts.baseVersion, targetVersion: opts.targetVersion || null },
    artifacts: {}, steps: [], summary: null, diagnostics: null, fatalError: null,
  };
  let activeApp = null;
  let server = null;
  let mockJsonPath = '';
  let httpBaseUrl = '';
  const mockShaByName = {};

  function writeReport() {
    try {
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      const json = red(JSON.stringify(report, null, 2)) + '\n';
      fs.writeFileSync(reportPath, json, 'utf8');
    } catch (e) { console.error(red('[e4-inapp] 写报告失败: ' + (e && e.message || e))); }
  }

  async function runStep(id, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      report.steps.push({ id, ok: true, ms: Date.now() - t0, detail: detail || {} });
      console.log(red(`[e4-inapp] ✓ ${id} (${Date.now() - t0}ms)`));
      return detail;
    } catch (e) {
      const errText = red(String((e && e.stack) || e));
      report.steps.push({ id, ok: false, ms: Date.now() - t0, error: errText });
      console.error(red(`[e4-inapp] ✗ ${id}: ` + (e && e.message || e)));
      throw e;
    }
  }

  async function closeApp(appObj) {
    const target = appObj || activeApp;
    if (!target) return;
    try { await closeElectronAppSafe(target, { pidAliveFn: pidAlive }); } catch {}
    if (target === activeApp) activeApp = null;
    try { await sleep(1000); } catch {}
  }

  function pidAlive(pid) {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code !== 'ESRCH'); }
  }

  function buildAppEnv({ withMock = false } = {}) {
    const env = buildCleanElectronEnv(process.env);
    delete env.LSM_UPDATE_DRY_RUN;
    delete env.LSM_UPDATE_MOCK_RELEASE;
    delete env.RELEASE_GH_TOKEN;
    delete env.ELECTRON_RUN_AS_NODE;
    if (withMock && !live && mockJsonPath) env.LSM_UPDATE_MOCK_RELEASE = mockJsonPath;
    return env;
  }

  async function dismissWizardIfPresent(win) {
    const skipBtn = win.locator('#modalLayer [data-wact="skip"]');
    try {
      await skipBtn.waitFor({ state: 'visible', timeout: 5000 });
      await skipBtn.click();
      const t0 = Date.now();
      while (Date.now() - t0 < 8000) {
        if ((await win.locator('#modalLayer.open').count()) === 0) return true;
        await sleep(200);
      }
      throw new Error('点击 skip 后向导弹窗未关闭');
    } catch (e) {
      if (String(e && e.message || e).includes('未关闭')) throw e;
      return false;
    }
  }

  async function prepareSession(win, { isBase = true } = {}) {
    await dismissWizardIfPresent(win);
    if (!live) {
      const ok = await win.evaluate(async () => {
        await globalThis.window.api.saveSettings({ ssrf: { allowPrivate: true } });
        const d = await globalThis.window.api.getData();
        return !!(d && d.settings && d.settings.ssrf && d.settings.ssrf.allowPrivate === true);
      });
      if (!ok) throw new Error('mock 模式 ssrf.allowPrivate 未生效');
      return { allowPrivate: true };
    }
    if (isBase && token) {
      const r = await win.evaluate(async tok => {
        const res = await globalThis.window.api.saveSettings({ update: { ghToken: tok } });
        return { ok: !!(res && res.ok !== false) };
      }, token);
      if (!r.ok) throw new Error('live 模式 PAT 经 saveSettings 写入失败');
    }
    const ssrfOff = await win.evaluate(async () => {
      const d = await globalThis.window.api.getData();
      return !(d && d.settings && d.settings.ssrf && d.settings.ssrf.allowPrivate === true);
    });
    if (!ssrfOff) throw new Error('live 模式要求 ssrf.allowPrivate 保持默认 false');
    return { allowPrivate: false, ghTokenInjectedViaBridge: !!(isBase && token) };
  }

  async function launchApp(exePath, { withMock = false } = {}) {
    const { _electron } = require('@playwright/test');
    const app = await _electron.launch({
      executablePath: exePath, args: ['--no-sandbox', '--disable-gpu'],
      env: buildAppEnv({ withMock }), timeout: 90000,
    });
    activeApp = app;
    const win = await app.firstWindow({ timeout: 60000 });
    await win.waitForLoadState('domcontentloaded', { timeout: 60000 });
    await win.waitForFunction(() => typeof window !== 'undefined' && !!globalThis.window.api, null, { timeout: 30000 });
    const info = await app.evaluate(({ app: a }) => {
      const e = process.env || {}, av = process.argv || [];
      const headless = e.LSM_E2E === '1' || av.includes('--e2e') || !!e.LSM_SMOKE || av.includes('--smoke') || !!e.LSM_BENCH || av.includes('--bench');
      return { version: a.getVersion(), name: a.getName(), userData: a.getPath('userData'), isPackaged: a.isPackaged, headless };
    });
    return { app, win, info };
  }

  function assertRuntime(info, expectedVersion, expectedUserData) {
    const chk = checkRuntimeInfo(info, { expectedVersion, expectedUserData });
    if (!chk.ok) throw new Error('运行时断言失败：' + chk.problems.join('；') + ' | 实测=' + JSON.stringify(info));
    return { version: info.version, userData: info.userData, isPackaged: info.isPackaged, headless: info.headless };
  }

  async function getCenterSnap(win) {
    const r = await win.evaluate(() => globalThis.window.api.centerGetUpdate());
    return (r && r.snapshot && typeof r.snapshot === 'object') ? r.snapshot : r;
  }

  async function pollCenter(win, pred, timeoutMs, label) {
    const t0 = Date.now();
    for (;;) {
      const s = await getCenterSnap(win).catch(() => null);
      if (s && s.state === 'error') {
        throw new Error(`更新中心进入 error 状态（${label}）：` + String(s.error || 'unknown'));
      }
      if (s && pred(s)) return s;
      if (Date.now() - t0 > timeoutMs) throw new Error(`轮询更新状态超时（${label}, ${timeoutMs}ms），最后 state=${s && s.state} version=${s && s.version}`);
      await sleep(500);
    }
  }

  async function openUpdateModalIfNeeded(win) {
    const layer = win.locator('.uc-modal-layer');
    const dialog = win.locator('.uc-dialog[role="dialog"]');
    if (await layer.isVisible().catch(() => false) && await dialog.isVisible().catch(() => false)) return;
    const pill = win.locator('[data-role="update-pill"]').first();
    if (await pill.count()) {
      await pill.click({ timeout: 8000 }).catch(() => {});
    }
    await dialog.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  }

  async function triggerApply(win, planMarkerDir = '') {
    const hasPlanOnDisk = () => {
      try { return fs.existsSync(planMarkerDir) && fs.readdirSync(planMarkerDir).some(f => /^update-plan-.*\.json$/.test(f)); } catch { return false; }
    };
    await openUpdateModalIfNeeded(win);
    const rb = win.locator('button.uc-btn[data-action="restart"]').first();
    const visible = await rb.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
    let clickError = '';
    if (visible) {
      /* 先移开鼠标收起品牌 pill 的 hover 卡，防 hover 卡片覆盖弹窗按钮导致点击不派发或超时 */
      try { await win.mouse.move(8, 650, { steps: 5 }); } catch {}
      await sleep(400);
      await rb.click({ timeout: 8000 }).catch(e => { clickError = String((e && e.message) || e).slice(0, 500); });
      if (!clickError) {
        /* [N209] 纯本地磁盘轮询判定 applyUpdateAdapter 是否已进入（绝不循环 await win.evaluate 被主线程偶发忙阻塞拖住） */
        const t0 = Date.now();
        while (Date.now() - t0 < 10000) {
          if (win.isClosed() || hasPlanOnDisk()) return 'ui-click';
          await sleep(100);
        }
        if (hasPlanOnDisk()) return 'ui-click';
      }
    }

    /* Bridge 兜底仅当 10s 内无磁盘计划且无窗口退出证据时执行一次，并如实读取产品返回值 */
    if (win.isClosed()) return 'ui-click-in-progress';
    if (hasPlanOnDisk()) return 'ui-click-in-progress';
    try { await win.mouse.move(8, 650, { steps: 3 }); } catch {}
    let r;
    try {
      const v = await win.evaluate(() => globalThis.window.api.centerActionUpdate({ action: 'apply' }));
      r = { returned: v };
    } catch (e) {
      r = { threw: String((e && e.message) || e) };
    }
    if (r.threw) {
      if (/Target closed|target closed|Browser has been closed|Execution context was destroyed|Target page, context or browser has been closed/i.test(r.threw)) return 'ui-click-in-progress';
      throw new Error('bridge fallback apply 异常：' + r.threw + (clickError ? `（先前 UI 点击失败：${clickError}）` : ''));
    }
    const v = r.returned;
    if (v && v.ok === false) throw new Error('bridge fallback apply 失败：' + String(v.error || '') + (clickError ? `（先前 UI 点击失败：${clickError}）` : ''));
    return 'bridge-fallback';
  }

  async function checkAndDownloadViaUi({ app, win, targetVersion, kind, expectedName, expectedSha, liveCheckInfo }) {
    const t0 = Date.now();
    await win.evaluate(() => globalThis.window.api.centerCheckUpdate({ manual: true })).catch(() => null);
    const snapAvail = await pollCenter(win, s => s.state === 'available' && s.version === targetVersion, live ? 90000 : 60000, 'check available ' + targetVersion);
    await openUpdateModalIfNeeded(win);
    const dlBtn = win.locator('button.uc-btn[data-action="download"]').first();
    await dlBtn.waitFor({ state: 'visible', timeout: 10000 });
    await dlBtn.click({ timeout: 10000 });
    const snapReady = await pollCenter(win, s => s.state === 'ready', live ? 300000 : 180000, 'download ready');
    const downloadsDir = await app.evaluate(({ app: a }) => a.getPath('downloads'));
    let downloadedFile = '';
    if (expectedName && fs.existsSync(path.join(downloadsDir, expectedName))) {
      downloadedFile = path.join(downloadsDir, expectedName);
    } else if (snapReady.packagePath && fs.existsSync(snapReady.packagePath) && samePathLoose(path.dirname(snapReady.packagePath), downloadsDir)) {
      downloadedFile = snapReady.packagePath;
    } else {
      const re = kind === 'nsis' ? /\.exe$/i : /\.zip$/i;
      const cands = fs.readdirSync(downloadsDir).filter(f => re.test(f) && !/uninstall/i.test(f) && !f.endsWith('.part'))
        .map(f => ({ f, mtime: fs.statSync(path.join(downloadsDir, f)).mtimeMs }))
        .filter(x => x.mtime >= t0 - 10000)
        .sort((a, b) => b.mtime - a.mtime);
      if (cands.length) downloadedFile = path.join(downloadsDir, cands[0].f);
    }
    if (!downloadedFile || !fs.existsSync(downloadedFile)) throw new Error(`下载完成后在 downloads 目录未找到目标文件：${downloadsDir}（期望 ${expectedName || kind}）`);
    const size = fs.statSync(downloadedFile).size;
    if (!(size > 0)) throw new Error('下载文件 size 为 0');
    const sha256 = sha256File(downloadedFile);
    if (snapReady.sha256Verified === false) throw new Error('snapshot.sha256Verified 为 false，SHA256SUMS 校验未通过');

    const out = {
      snapshotVersion: snapAvail.version, snapshotStateAfter: snapReady.state, snapshotMode: snapReady.mode || null,
      downloadedFile, downloadedAssetName: path.basename(downloadedFile), size, sha256,
      sha256VerifiedFlag: snapReady.sha256Verified !== false,
    };
    if (!live) {
      if (expectedName && path.basename(downloadedFile) !== expectedName) {
        throw new Error(`下载文件名不符：实测 ${path.basename(downloadedFile)} 期望 ${expectedName}`);
      }
      if (sha256 !== expectedSha) throw new Error(`下载文件 sha256 与 staged 目标包不一致：${sha256} ≠ ${expectedSha}`);
      out.stagedSha256Matched = true;
    } else {
      const liveInfo = await verifyLiveReleaseAsset(token, downloadedFile, size, sha256, opts.expectTargetSha256, liveCheckInfo);
      Object.assign(out, liveInfo);
    }
    return out;
  }

  async function verifyLiveReleaseAsset(tok, downloadedFile, size, sha256, expectSha) {
    const headers = { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json', 'User-Agent': 'OpsDeck' };
    let res = null;
    try {
      const rtBase = String(((require('./runtime-config-lib.js').getRuntimeConfig().endpoints || {}).githubApiBaseUrl || '')).replace(/\/+$/, '');
      const rootPkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
      const pub0 = [].concat((rootPkg.build || {}).publish || [])[0] || {};
      const ownerRepo = (pub0.owner && pub0.repo) ? (String(pub0.owner) + '/' + String(pub0.repo)) : ('Aber2210/deck-compass');
      res = await fetch(`${rtBase}/repos/${ownerRepo}/releases/latest`, { headers, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error('GitHub latest release fetch 异常：' + redactSecretText(String(e && e.message || e), tok));
    }
    if (!res.ok) throw new Error('GitHub latest release HTTP ' + res.status);
    const j = await res.json();
    const baseName = path.basename(downloadedFile);
    const asset = (Array.isArray(j.assets) ? j.assets : []).find(a => a && a.name === baseName);
    if (!asset) throw new Error('GitHub latest release 资产列表未找到同名文件：' + baseName);
    const assetSize = Number(asset.size);
    const assetDigest = String(asset.digest || '');
    const out = {
      downloadedSha256: sha256, assetSize, assetDigest: assetDigest || null,
      digestFieldPresent: assetDigest.startsWith('sha256:'),
      sha256MatchesReleaseDigest: false,
      expectTargetSha256Provided: !!expectSha,
      expectTargetSha256Matched: expectSha ? false : null,
    };
    if (assetDigest.startsWith('sha256:')) {
      const remoteSha = assetDigest.slice(7).toLowerCase();
      if (sha256 !== remoteSha || size !== assetSize) {
        throw new Error(`下载文件与 GitHub asset digest/size 不符：local=${sha256}/${size} remote=${remoteSha}/${assetSize}`);
      }
      out.sha256MatchesReleaseDigest = true;
    }
    if (expectSha) {
      if (sha256 !== String(expectSha).toLowerCase()) throw new Error('下载文件 sha256 与 --expect-target-sha256 钉值不符');
      out.expectTargetSha256Matched = true;
    }
    return out;
  }

  function makeSeed(seedName, id) {
    return {
      id, name: seedName, path: workDir, type: 'generic',
      commands: [{ id: 'cmd-n209-seed', label: 'noop', cmd: 'echo n209', enabled: true }],
      autoRestart: { enabled: false },
    };
  }

  async function seedViaBridge(win, seed) {
    return win.evaluate(async s => {
      const r = await globalThis.window.api.saveService(s);
      const d = await globalThis.window.api.getData();
      return { ok: !!(r && r.ok !== false), error: r && r.error ? String(r.error) : '', foundInGetData: ((d && d.services) || []).some(x => x && x.name === s.name) };
    }, seed);
  }

  function diskDataHasSeed(dataJsonPath, seedName) {
    try {
      const j = JSON.parse(fs.readFileSync(dataJsonPath, 'utf8'));
      return verifySeedPreserved(j.services, seedName);
    } catch { return false; }
  }

  async function waitDataJsonSeed(dataJsonPath, seedName, timeoutMs = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (diskDataHasSeed(dataJsonPath, seedName)) return true;
      await sleep(500);
    }
    return false;
  }

  async function waitInstalledPackage(expectedVersion, timeoutMs = 120000) {
    const t0 = Date.now();
    const candidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpsDeck'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'OpsDeck'),
    ].filter(Boolean);
    for (const e of queryUninstallEntries()) {
      if (e.InstallLocation) candidates.push(String(e.InstallLocation).replace(/^"|"$/g, '').replace(/[\\/]+$/, ''));
    }
    while (Date.now() - t0 < timeoutMs) {
      for (const base of candidates) {
        const exe = path.join(base, 'OpsDeck.exe');
        if (fs.existsSync(exe)) {
          try {
            const asarPkg = readAsarPackage(base);
            if (asarPkg.version === expectedVersion) return { installDir: base, exePath: exe, version: asarPkg.version, lsmBuildTarget: asarPkg.lsmBuildTarget };
          } catch {}
        }
      }
      await sleep(2000);
    }
    throw new Error(`等待已安装版本 ${expectedVersion} 就绪超时（${timeoutMs}ms）`);
  }

  function startMockServer(httpRoot) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        try {
          const rawPath = String(req.url || '/').split('?')[0];
          const rel = decodeURIComponent(rawPath).replace(/^\/+/, '');
          if (!rel || path.basename(rel) !== rel) { res.writeHead(400); res.end(); return; }
          const file = path.join(httpRoot, rel);
          if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
          const st = fs.statSync(file);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(st.size) });
          if (req.method === 'HEAD') { res.end(); return; }
          fs.createReadStream(file).pipe(res);
        } catch {
          try { res.writeHead(500); res.end(); } catch {}
        }
      });
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
  }

  let targetZipPath = '', targetNsisExePath = '', targetZipSha256 = '', targetNsisSha256 = '';
  let baseZipPath = '', baseNsisInstaller = '';
  let installDir = '', installedExe = '', baseExe = '', expectedPortableData = '';
  let sysDefaultUserData = '', seedName = '', seed = null;
  let downloadedInstallerPath = '', downloadedPackagePath = '', applyVia = '';
  const extraSummary = {};

  function recordLiveDownloadSummary(dl) {
    if (!live) return;
    extraSummary.liveGithub = true;
    extraSummary.downloadedSha256 = dl.sha256;
    extraSummary.downloadedAssetName = dl.downloadedAssetName;
    extraSummary.assetSize = dl.assetSize;
    extraSummary.digestFieldPresent = dl.digestFieldPresent;
    extraSummary.sha256MatchesReleaseDigest = dl.sha256MatchesReleaseDigest;
    extraSummary.expectTargetSha256Provided = dl.expectTargetSha256Provided;
    extraSummary.expectTargetSha256Matched = dl.expectTargetSha256Matched;
  }

  try {
    if (process.platform !== 'win32') throw new Error('应用内一键升级 VM harness 必须在 Windows 平台执行（当前 ' + process.platform + '）');
    fs.mkdirSync(workDir, { recursive: true });
    sysDefaultUserData = path.join(process.env.APPDATA || '', 'OpsDeck');
    seedName = 'N209-Inapp-Seed-' + opts.baseVersion.replace(/\./g, '');
    seed = makeSeed(seedName, 'b209b209-0001-4001-8001-000000000001');

    // 预定位包（targetVersion 未传时从本地目标包推导，live 模式也可直接由 --target-version 传入）
    if (opts.baseZipDir) baseZipPath = findSingleFile(opts.baseZipDir, f => /\.zip$/i.test(f), 'base portable zip');
    if (opts.baseNsisDir) baseNsisInstaller = findSingleFile(opts.baseNsisDir, f => /\.exe$/i.test(f) && !/^uninstall/i.test(f), 'base NSIS 安装器');
    if (!live) {
      if (opts.targetZipDir) targetZipPath = findSingleFile(opts.targetZipDir, f => /\.zip$/i.test(f), 'target portable zip');
      if (opts.targetNsisDir) targetNsisExePath = findSingleFile(opts.targetNsisDir, f => /\.exe$/i.test(f) && !/^uninstall/i.test(f), 'target NSIS 安装器');
      if (opts.kind === 'portable' && !targetZipPath) throw new Error('mock portable 模式缺少 --target-zip-dir');
      if (opts.kind === 'nsis' && !targetNsisExePath) throw new Error('mock nsis 模式缺少 --target-nsis-dir');
      if (targetZipPath) { targetZipSha256 = sha256File(targetZipPath); report.artifacts.targetZip = { name: path.basename(targetZipPath), sha256: targetZipSha256 }; }
      if (targetNsisExePath) { targetNsisSha256 = sha256File(targetNsisExePath); report.artifacts.targetNsis = { name: path.basename(targetNsisExePath), sha256: targetNsisSha256 }; }
    }
    if (baseZipPath) report.artifacts.baseZip = { name: path.basename(baseZipPath), sha256: sha256File(baseZipPath) };
    if (baseNsisInstaller) report.artifacts.baseNsis = { name: path.basename(baseNsisInstaller), sha256: sha256File(baseNsisInstaller) };

    let targetVersion = opts.targetVersion;
    if (!targetVersion) {
      if (opts.kind === 'portable' && targetZipPath) {
        const refDir0 = path.join(workDir, 'target-version-probe');
        expandZip(targetZipPath, refDir0);
        targetVersion = readAsarPackage(findAppRootDir(refDir0)).version;
        fs.rmSync(refDir0, { recursive: true, force: true });
      } else if (targetNsisExePath) {
        const m = path.basename(targetNsisExePath).match(/(\d+\.\d+\.\d+)/);
        targetVersion = m ? m[1] : '';
      }
      if (!isValidReleaseVersion(String(targetVersion || ''))) throw new Error('无法推导合法 targetVersion version：' + targetVersion);
      report.versions.targetVersion = targetVersion;
    }
    const targetVersionFinal = targetVersion;

    if (!live) {
      const httpRoot = path.join(workDir, 'http-assets');
      fs.rmSync(httpRoot, { recursive: true, force: true });
      fs.mkdirSync(httpRoot, { recursive: true });
      const copyIn = p => { if (p) fs.copyFileSync(p, path.join(httpRoot, path.basename(p))); };
      copyIn(targetZipPath);
      copyIn(targetNsisExePath);
      if (targetNsisExePath) {
        const bm = targetNsisExePath + '.blockmap';
        if (fs.existsSync(bm)) copyIn(bm);
      }
      const entries = [];
      for (const f of fs.readdirSync(httpRoot).sort()) {
        const full = path.join(httpRoot, f);
        if (fs.statSync(full).isFile() && f.toLowerCase() !== 'sha256sums') {
          const h = sha256File(full);
          mockShaByName[f] = h;
          entries.push({ name: f, sha256: h });
        }
      }
      fs.writeFileSync(path.join(httpRoot, 'SHA256SUMS'), sha256SumsText(entries), 'utf8');
      server = await startMockServer(httpRoot);
      httpBaseUrl = 'http://127.0.0.1:' + server.address().port;
      const assets = fs.readdirSync(httpRoot).map(name => ({ name, size: fs.statSync(path.join(httpRoot, name)).size }));
      const payload = buildMockReleasePayload({ targetVersion: targetVersionFinal, baseUrl: httpBaseUrl, assets });
      mockJsonPath = path.join(workDir, 'mock-release.json');
      fs.writeFileSync(mockJsonPath, JSON.stringify(payload, null, 2), 'utf8');
      report.artifacts.mockRelease = { tagName: payload.tag_name, baseUrl: httpBaseUrl, assetNames: payload.assets.map(a => a.name) };
    }

    if (opts.kind === 'portable') {
      let portableDir = '';
      await runStep('preclean', async () => {
        const exists = fs.existsSync(sysDefaultUserData);
        if (exists) throw new Error('干净预检失败：%APPDATA%\\OpsDeck 已存在，拒绝改动非测试目录');
        if (!baseZipPath) throw new Error('缺少 base portable zip');
        return { sysUserDataExists: false, baseZip: baseZipPath };
      });

      await runStep('extract-base', async () => {
        portableDir = path.join(workDir, '便携 应用', '含 空格 Dir');
        expandZip(baseZipPath, portableDir);
        const appRoot = findAppRootDir(portableDir);
        baseExe = path.join(appRoot, 'OpsDeck.exe');
        if (!fs.existsSync(baseExe)) throw new Error('解压后未找到 OpsDeck.exe：' + baseExe);
        const asarPkg = readAsarPackage(appRoot);
        if (asarPkg.version !== opts.baseVersion) throw new Error(`base zip asar version=${asarPkg.version} 期望 ${opts.baseVersion}`);
        if (asarPkg.lsmBuildTarget !== 'zip') throw new Error('base zip lsmBuildTarget 应为 zip，实测 ' + asarPkg.lsmBuildTarget);
        expectedPortableData = path.join(appRoot, 'data');
        return { extractDir: appRoot, baseExe, asarVersion: asarPkg.version, lsmBuildTarget: asarPkg.lsmBuildTarget, expectedPortableData };
      });

      await runStep('launch-base-seed', async () => {
        const s = await launchApp(baseExe, { withMock: true });
        assertRuntime(s.info, opts.baseVersion, expectedPortableData);
        const prep = await prepareSession(s.win);
        const sv = await seedViaBridge(s.win, seed);
        if (!sv.ok || !sv.foundInGetData) throw new Error('种子服务写入失败：' + JSON.stringify(sv));
        const dataJson = path.join(expectedPortableData, 'data.json');
        if (!(await waitDataJsonSeed(dataJson, seedName))) throw new Error('便携 data.json 磁盘未持久化种子服务：' + dataJson);
        const marker = path.join(expectedPortableData, 'keep-marker-n209.txt');
        fs.writeFileSync(marker, 'N209-PORTABLE-DATA-KEEP-OK\n', 'utf8');
        return { runtime: s.info, prep, seedName, dataJson, marker };
      });

      await runStep('inapp-check-download', async () => {
        const wins = activeApp.windows();
        const win = wins[0];
        const dl = await checkAndDownloadViaUi({
          app: activeApp, win, targetVersion: targetVersionFinal, kind: 'portable',
          expectedName: live ? '' : path.basename(targetZipPath), expectedSha: targetZipSha256,
        });
        downloadedPackagePath = dl.downloadedFile;
        recordLiveDownloadSummary(dl);
        return Object.assign({ flow: live ? 'live-github' : 'mock-http' }, dl);
      });

      await runStep('inapp-apply-and-relaunch', async () => {
        const refDir = path.join(workDir, 'target-zip-ref');
        expandZip(downloadedPackagePath, refDir);
        const targetAsarSha = sha256File(path.join(findAppRootDir(refDir), 'resources', 'app.asar'));
        const info = await activeApp.evaluate(({ app: a }) => ({ userData: a.getPath('userData') }));
        const planDir = path.join(info.userData, 'update-center');
        applyVia = await triggerApply(activeApp.windows()[0], planDir);
        const appToClose = activeApp;
        activeApp = null;
        /* [N209] applyUpdateAdapter 成功路径自行 app.quit()：先等应用自然退出最多 20s，绝不盲目强杀尚未启动更新的被测应用 */
        const quitWaitStart = Date.now();
        while (Date.now() - quitWaitStart < 20000 && findProcessesByExactExe(baseExe).length > 0) {
          await sleep(500);
        }
        if (findProcessesByExactExe(baseExe).length > 0) {
          try { await Promise.race([appToClose.close(), sleep(5000)]); } catch {}
        }

        const installDirAfter = path.dirname(baseExe);
        const defaultResultFile = path.join(planDir, 'last-update-result.json');
        const t0 = Date.now();
        let evidence = '', relaunchPid = 0, relaunchObserved = false;
        while (Date.now() - t0 < 180000) {
          let planResultFile = defaultResultFile;
          try {
            const plans = fs.readdirSync(planDir).filter(f => /^update-plan-.*\.json$/.test(f))
              .map(f => ({ f, m: fs.statSync(path.join(planDir, f)).mtimeMs })).sort((a, b) => b.m - a.m);
            if (plans.length) {
              const pj = JSON.parse(fs.readFileSync(path.join(planDir, plans[0].f), 'utf8'));
              if (pj && pj.resultFile) planResultFile = pj.resultFile;
            }
          } catch {}

          if (fs.existsSync(planResultFile)) {
            try {
              const rj = JSON.parse(fs.readFileSync(planResultFile, 'utf8'));
              if (rj && rj.ok === false) throw new Error(`便携 helper 报告失败：stage=${rj.stage} error=${rj.error || ''}`);
              if (rj && rj.ok === true && rj.stage === 'done') {
                /* [N209-CR03] 绝不只凭 relaunchPid>0 判拉起成功：必须目标 OpsDeck.exe 有运行实例且持续存活 >=5s（排除 Node 模式秒退假阳性） */
                if (findProcessesByExactExe(baseExe).length > 0) {
                  await sleep(5000);
                  const runningLater = findProcessesByExactExe(baseExe);
                  if (runningLater.length > 0) {
                    relaunchPid = Number(rj.relaunchPid) || Number(runningLater[0].ProcessId) || 0;
                    evidence = 'resultFile';
                  }
                }
              }
            } catch (e) {
              if (String(e && e.message || e).includes('便携 helper 报告失败')) throw e;
            }
            if (evidence === 'resultFile') { relaunchObserved = true; break; }
          }

          // 证据 B：resultFile 已被新进程消费删除（或尚未写盘）——asar sha256 与目标 zip 内完全一致 + 程序目录进程在跑，稳定观察 5s
          try {
            const curAsarSha = sha256File(path.join(installDirAfter, 'resources', 'app.asar'));
            const running = findProcessesByExactExe(baseExe);
            if (curAsarSha === targetAsarSha && running.length > 0) {
              await sleep(5000);
              if (fs.existsSync(planResultFile)) {
                try {
                  const late = JSON.parse(fs.readFileSync(planResultFile, 'utf8'));
                  if (late && late.ok === false) throw new Error(`便携 helper 延迟报告失败：${late.error || ''}`);
                } catch (e2) {
                  if (String(e2 && e2.message || e2).includes('便携 helper 延迟报告失败')) throw e2;
                }
              }
              const runningAfter = findProcessesByExactExe(baseExe);
              if (runningAfter.length > 0) {
                relaunchPid = runningAfter[0].ProcessId || 0;
                evidence = 'relaunchProcess+asarSha256';
                relaunchObserved = true;
                break;
              }
            }
          } catch {}
          await sleep(1000);
        }
        if (!evidence) {
          const diag = { applyVia, planDir, defaultResultFile };
          try { diag.planDirEntries = fs.existsSync(planDir) ? fs.readdirSync(planDir).sort() : ['<planDir not exists>']; } catch (e) { diag.planDirErr = String(e.message || e); }
          try {
            diag.resultFileExists = fs.existsSync(defaultResultFile);
            if (diag.resultFileExists) diag.resultFileRaw = fs.readFileSync(defaultResultFile, 'utf8').slice(0, 2000);
          } catch {}
          try {
            const plans = fs.existsSync(planDir) ? fs.readdirSync(planDir).filter(f => /^update-plan-.*\.json$/.test(f)).sort() : [];
            if (plans.length) diag.latestPlanJson = JSON.parse(fs.readFileSync(path.join(planDir, plans[plans.length - 1]), 'utf8'));
          } catch (e) { diag.planReadErr = String(e.message || e); }
          try {
            const lp = path.join(planDir, 'portable-helper-stdio.log');
            diag.helperStdioExists = fs.existsSync(lp);
            if (diag.helperStdioExists) diag.helperStdioTail = fs.readFileSync(lp, 'utf8').slice(-8000);
          } catch (e) { diag.helperStdioErr = String(e.message || e); }
          try { diag.baseExeProcessesRunning = findProcessesByExactExe(baseExe).map(p => p.ProcessId); } catch {}
          diag.appAsarVersionNow = (() => { try { return readAsarPackage(installDirAfter).version; } catch (e) { return 'ERR:' + e.message; } })();
          report.diagnostics = diag;
          throw new Error('180s 内未获得便携 helper 成功证据（resultFile 或 relaunchProcess+asarSha256）：详见 report.diagnostics');
        }

        const finalAsarSha = sha256File(path.join(installDirAfter, 'resources', 'app.asar'));
        if (finalAsarSha !== targetAsarSha) throw new Error(`替换后 app.asar sha256=${finalAsarSha} 与目标 ${targetAsarSha} 不一致`);
        const asarVersionAfter = readAsarPackage(installDirAfter).version;
        if (asarVersionAfter !== targetVersionFinal) throw new Error(`替换后 asar version=${asarVersionAfter} 期望 ${targetVersionFinal}`);
        killProcessesByExactExe(baseExe);
        await sleep(2000);
        const left = findProcessesByExactExe(baseExe);
        if (left.length) { killProcessesByExactExe(baseExe); await sleep(2000); }
        return {
          resultOk: true, stage: 'done', helperEvidence: evidence, helperRelaunchedPidObserved: !!relaunchPid,
          relaunchPid, relaunchObserved, asarVersionAfterReplace: asarVersionAfter, applyVia,
        };
      });

      await runStep('verify-upgraded-runtime-and-data', async () => {
        const s = await launchApp(baseExe, { withMock: false });
        try {
          assertRuntime(s.info, targetVersionFinal, expectedPortableData);
          await dismissWizardIfPresent(s.win);
          const services = await s.win.evaluate(async () => { const d = await globalThis.window.api.getData(); return (d && d.services) || []; });
          if (!verifySeedPreserved(services, seedName)) throw new Error('升级后便携 getData 中未找到种子服务');
          const marker = path.join(expectedPortableData, 'keep-marker-n209.txt');
          const markerText = fs.readFileSync(marker, 'utf8');
          if (markerText !== 'N209-PORTABLE-DATA-KEEP-OK\n') throw new Error('便携数据目录 marker 文件内容变化：' + markerText);
          report.summary = {
            baseVersion: opts.baseVersion, targetVersion: targetVersionFinal, finalVersion: s.info.version,
            seedPreserved: true, dataKeptInPortableDir: true, applyVia, liveGithub: live,
            userData: s.info.userData, ...extraSummary,
          };
          return { runtime: s.info, seedPreserved: true, markerKept: true };
        } finally {
          await closeApp(s.app);
        }
      });
    } else {
      // NSIS 分支
      await runStep('preclean', async () => {
        if (!baseNsisInstaller) throw new Error('缺少 base NSIS 安装器');
        const st = {
          sysUserDataExists: fs.existsSync(sysDefaultUserData),
          installRegExists: queryUninstallEntries().length > 0,
          installDirExists: fs.existsSync(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpsDeck')),
        };
        const ev = evaluateCleanPreconditions(st);
        if (!ev.ok) throw new Error(ev.problems.join('；'));
        return { preconditionState: st, installer: path.basename(baseNsisInstaller) };
      });

      await runStep('install-base-seed', async () => {
        const r = cp.spawnSync(baseNsisInstaller, ['/S'], { encoding: 'utf8', timeout: 240000 });
        if (r.status !== 0) throw new Error(`起点 NSIS 静默安装失败 exit=${r.status}: ${String(r.stderr || '').slice(0, 300)}`);
        const pkgInfo = await waitInstalledPackage(opts.baseVersion);
        if (pkgInfo.lsmBuildTarget !== 'nsis') throw new Error('安装版 lsmBuildTarget 应为 nsis，实测 ' + pkgInfo.lsmBuildTarget);
        installDir = pkgInfo.installDir; installedExe = pkgInfo.exePath;
        const s = await launchApp(installedExe, { withMock: true });
        let prep = null;
        try {
          assertRuntime(s.info, opts.baseVersion, sysDefaultUserData);
          prep = await prepareSession(s.win);
          const sv = await seedViaBridge(s.win, seed);
          if (!sv.ok || !sv.foundInGetData) throw new Error('NSIS 种子写入失败：' + JSON.stringify(sv));
        } finally {
          await closeApp(s.app);
        }
        const dataJson = path.join(sysDefaultUserData, 'data.json');
        if (!diskDataHasSeed(dataJson, seedName)) throw new Error('系统 userData data.json 未落盘种子服务：' + dataJson);
        return { installDir, exePath: installedExe, asarVersion: opts.baseVersion, seedName, dataJson, prep };
      });

      await runStep('launch-base', async () => {
        const s = await launchApp(installedExe, { withMock: true });
        assertRuntime(s.info, opts.baseVersion, sysDefaultUserData);
        await prepareSession(s.win);
        const services = await s.win.evaluate(async () => { const d = await globalThis.window.api.getData(); return (d && d.services) || []; });
        if (!verifySeedPreserved(services, seedName)) throw new Error('重启 base 后种子服务不可见');
        return { version: s.info.version, userData: s.info.userData, seedVisible: true };
      });

      await runStep('inapp-check-download', async () => {
        const dl = await checkAndDownloadViaUi({
          app: activeApp, win: activeApp.windows()[0], targetVersion: targetVersionFinal, kind: 'nsis',
          expectedName: live ? '' : path.basename(targetNsisExePath), expectedSha: targetNsisSha256,
        });
        if (!/\.exe$/i.test(dl.downloadedFile)) throw new Error('NSIS 模式下载到的不是 .exe 安装器：' + dl.downloadedFile);
        downloadedInstallerPath = dl.downloadedFile;
        recordLiveDownloadSummary(dl);
        return Object.assign({ flow: live ? 'live-github' : 'mock-http', downloadedInstallerPath }, dl);
      });

      await runStep('inapp-launch-and-complete-installer', async () => {
        const beforePids = new Set(queryProcessesByName(path.basename(downloadedInstallerPath)).map(p => Number(p.ProcessId)));
        applyVia = await triggerApply(activeApp.windows()[0], '');

        // 验证从应用内拉起了已下载 .exe 安装器首进程（ExecutablePath 精确匹配）
        let firstPid = 0, installerSpawned = false, matchBasis = '';
        const tSpawn = Date.now();
        while (Date.now() - tSpawn < 60000) {
          const procs = queryProcessesByName(path.basename(downloadedInstallerPath))
            .filter(p => !beforePids.has(Number(p.ProcessId)));
          const exact = procs.find(p => normPath(p.ExecutablePath) === normPath(path.resolve(downloadedInstallerPath)));
          if (exact) { firstPid = exact.ProcessId; installerSpawned = true; matchBasis = 'ExecutablePath'; break; }
          const cmdMatch = procs.find(p => String(p.CommandLine || '').toLowerCase().includes(path.basename(downloadedInstallerPath).toLowerCase()));
          if (cmdMatch) { firstPid = cmdMatch.ProcessId; installerSpawned = true; matchBasis = 'CommandLine'; break; }
          await sleep(500);
        }
        if (!installerSpawned) throw new Error('60s 内未观测到由应用内触发的已下载 NSIS 安装器进程：' + downloadedInstallerPath);

        const clickPs1 = path.join(workDir, 'click-nsis.ps1');
        const logPath = path.join(workDir, 'nsis-windows-log.txt');
        await writeClickNsPs1(clickPs1);
        const t0 = Date.now();
        let versionOkSince = 0;
        let installed = false;
        while (Date.now() - t0 < 180000) {
          cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', clickPs1, '-LogPath', logPath], {
            encoding: 'utf8', timeout: 30000,
          });
          let verOkNow = false;
          try {
            const asarVer = readAsarPackage(installDir).version;
            const regs = queryUninstallEntries();
            const regVerOk = regs.some(r => String(r.DisplayVersion || '') === targetVersionFinal);
            verOkNow = (asarVer === targetVersionFinal && regVerOk);
          } catch { verOkNow = false; }
          if (verOkNow) {
            if (!versionOkSince) versionOkSince = Date.now();
            /* [协调者复核加固] NSIS 在文件释放阶段即写注册表版本；版本达标后继续点 Finish/OK 并等 15s 让安装器自行收尾退出 */
            if (Date.now() - versionOkSince >= 15000) { installed = true; break; }
          } else {
            versionOkSince = 0;
          }
          await sleep(2000);
        }
        if (!installed) {
          let tail = '';
          try { tail = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).slice(-120).join('\n'); } catch {}
          report.diagnostics = { nsisWindowsLogTail: red(tail).slice(-20000), installDir, targetVersion: targetVersionFinal };
          throw new Error('180s 内 NSIS 安装向导未完成目标版本覆盖安装（fail-closed，未外部 /S 覆盖；窗口按钮日志见 diagnostics）');
        }
        /* 收尾后清理仍驻留的安装器子进程（只杀本轮新拉起的下载安装器实例，绝不用外部 /S 覆盖） */
        for (const p of queryProcessesByName(path.basename(downloadedInstallerPath))) {
          if (!beforePids.has(Number(p.ProcessId))) {
            try { cp.spawnSync('taskkill', ['/PID', String(p.ProcessId), '/T', '/F'], { encoding: 'utf8', timeout: 15000 }); } catch {}
          }
        }

        const runningNow = findProcessesByExactExe(installedExe).map(p => p.ProcessId);
        const killed = killProcessesByExactExe(installedExe);
        await closeApp(activeApp);
        await sleep(2000);
        const stillLeft = findProcessesByExactExe(installedExe);
        if (stillLeft.length) { killProcessesByExactExe(installedExe); await sleep(2000); }
        return {
          installerSpawnedFromDownloadedExe: installerSpawned,
          installerSpawnMatchBasis: matchBasis, firstInstallerPid: firstPid,
          installerCompletedByWizardClick: true,
          autoRelaunchedProcessesObserved: runningNow, killedPids: killed, applyVia,
        };
      });

      await runStep('verify-upgraded-runtime-and-data', async () => {
        const upgradedExe = path.join(installDir, 'OpsDeck.exe');
        if (path.resolve(upgradedExe) !== path.resolve(installedExe)) {
          if (!fs.existsSync(upgradedExe)) throw new Error('升级后安装目录缺少 OpsDeck.exe');
        }
        const s = await launchApp(upgradedExe, { withMock: false });
        try {
          assertRuntime(s.info, targetVersionFinal, sysDefaultUserData);
          await dismissWizardIfPresent(s.win);
          const services = await s.win.evaluate(async () => { const d = await globalThis.window.api.getData(); return (d && d.services) || []; });
          if (!verifySeedPreserved(services, seedName)) throw new Error('升级后系统 userData getData 中未找到种子服务');
          const dataJson = path.join(sysDefaultUserData, 'data.json');
          if (!diskDataHasSeed(dataJson, seedName)) throw new Error('升级后磁盘 data.json 未保留种子服务');
          report.summary = {
            baseVersion: opts.baseVersion, targetVersion: targetVersionFinal, finalVersion: s.info.version,
            seedPreserved: true, installerCompletedByWizardClick: true, applyVia, liveGithub: live,
            userData: s.info.userData, ...extraSummary,
          };
          return { runtime: s.info, seedPreserved: true, dataJsonKept: true };
        } finally {
          await closeApp(s.app);
        }
      });
    }

    finalizeInappReport(report, opts.kind);
  } catch (e) {
    report.ok = false;
    report.fatalError = red(String((e && e.stack) || e));
  } finally {
    if (activeApp) { try { await closeApp(activeApp); } catch {} }
    if (server) { try { server.closeAllConnections && server.closeAllConnections(); } catch {} try { server.close(); } catch {} }
    writeReport();
  }

  const finalV = validateInappReport(report, opts.kind);
  return report.ok && finalV.ok ? 0 : 1;
}

if (require.main === module) {
  /* [N209] report 已在 main() finally 同步写盘；显式 process.exit 防 Playwright 断连残留句柄/定时器拖住 Node 进程导致 CI step 挂死 */
  main().then(code => { process.exit(typeof code === 'number' ? code : (process.exitCode || 1)); }, e => { console.error('[e4-inapp] 未捕获异常：' + String(e && e.stack || e)); process.exit(1); });
}

module.exports = { main };
