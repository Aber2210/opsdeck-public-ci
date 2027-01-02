#!/usr/bin/env node
'use strict';
/** [N206-B] E4 Windows 干净 VM 实测编排（在 GitHub Actions 全新 windows-latest job 上运行）：
 *  NSIS 模式：干净预检 → v0.1.0 静默安装 → 非 HEADLESS 真实启动（系统默认 userData、nsis 包标识）→ 种子服务落盘 →
 *            v0.1.1 覆盖升级（版本升级、种子数据保留）→ 自定义数据目录复制+重启生效 → 恢复默认+重启回系统默认 → 静默卸载与数据保留契约。
 *  portable 模式：干净预检 → zip 解压到带空格目录 → 非 HEADLESS 启动默认 userData=<程序所在文件夹>/data 且未写系统目录 →
 *            种子重启持久 → 自定义数据目录切换生效 → 恢复默认回 <程序所在文件夹>/data。
 *  仅结束自己经 Playwright 启动的子进程（PID 句柄），绝不按映像名全局杀进程。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const {
  parseE4Args, evaluateCleanPreconditions, expectedPortableUserData, checkRuntimeInfo,
  verifyPointerText, verifySeedPreserved, buildCleanElectronEnv, requiredStepIds,
} = require('./e4-win-lifecycle-lib.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha256File = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function findSingleFile(dir, pred, label) {
  const files = fs.readdirSync(dir).filter(f => pred(f) && fs.statSync(path.join(dir, f)).isFile());
  if (files.length !== 1) throw new Error(`${label} 在 ${dir} 中应恰好 1 个文件，实得 ${files.length}：${files.join(', ')}`);
  return path.join(dir, files[0]);
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code !== 'ESRCH'); }
}

async function main() {
  const opts = parseE4Args(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('用法：node scripts/e4-win-lifecycle.js --mode nsis|portable [--installer-dir D --next-installer-dir D | --zip-dir D] --work DIR --report FILE.json [--old-version 0.1.0 --new-version 0.1.1] [--dry-plan]\n');
    return 0;
  }
  if (opts.dryPlan) {
    process.stdout.write(JSON.stringify({ mode: opts.mode, oldVersion: opts.oldVersion, newVersion: opts.newVersion, steps: requiredStepIds(opts.mode) }) + '\n');
    return 0;
  }

  const report = {
    ok: false, mode: opts.mode, startedAt: new Date().toISOString(),
    platform: process.platform, runnerOs: process.env.RUNNER_OS || '', runnerImageOS: process.env.ImageOS || '',
    versions: { oldVersion: opts.oldVersion, newVersion: opts.newVersion },
    artifacts: {}, steps: [], fatalError: null,
  };
  let activeApp = null;

  function writeReport() {
    fs.mkdirSync(path.dirname(path.resolve(opts.reportPath)), { recursive: true });
    fs.writeFileSync(opts.reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  async function runStep(id, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      report.steps.push({ id, ok: true, ms: Date.now() - t0, detail: detail || {} });
      console.log(`[E4] ✓ ${id} (${Date.now() - t0}ms)`);
    } catch (e) {
      report.steps.push({ id, ok: false, ms: Date.now() - t0, error: String(e && e.stack || e) });
      console.error(`[E4] ✗ ${id}: ${e && e.message || e}`);
      throw e;
    }
  }

  async function closeApp(appObj) {
    const app = appObj || activeApp;
    if (!app) return;
    const proc = app.process();
    const pid = proc && proc.pid;
    try { await Promise.race([app.close(), sleep(25000).then(() => { try { if (proc && proc.exitCode === null) proc.kill(); } catch {} })]); }
    catch { try { if (proc && proc.exitCode === null) proc.kill(); } catch {} }
    if (app === activeApp) activeApp = null;
    if (pid) {
      for (let i = 0; i < 40 && pidAlive(pid); i++) await sleep(500);
      if (pidAlive(pid)) throw new Error('应用子进程在退出宽限后仍未结束（pid=' + pid + '）');
    }
    await sleep(1200);
  }

  function psExec(commandText) {
    const r = cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', commandText], { encoding: 'utf8', timeout: 120000 });
    if (r.status !== 0) throw new Error('PowerShell 失败 exit=' + r.status + ': ' + String(r.stderr || r.stdout || '').slice(0, 400));
    return String(r.stdout || '');
  }

  function queryUninstallEntries() {
    const ps = [
      "$paths=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');",
      "$items=@(Get-ItemProperty $paths -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*OpsDeck*' } | Select-Object DisplayName,DisplayVersion,InstallLocation,UninstallString,PSPath);",
      'Write-Output ($items | ConvertTo-Json -Compress)',
    ].join(' ');
    const raw = psExec(ps).trim();
    if (!raw) return [];
    const j = JSON.parse(raw);
    return Array.isArray(j) ? j : (j ? [j] : []);
  }

  function readAsarPackage(installOrPortableDir) {
    const asar = require('@electron/asar');
    const asarFile = path.join(installOrPortableDir, 'resources', 'app.asar');
    return JSON.parse(asar.extractFile(asarFile, 'package.json').toString('utf8'));
  }

  async function launchNonHeadless(exePath) {
    const { _electron } = require('@playwright/test');
    const app = await _electron.launch({
      executablePath: exePath, args: ['--no-sandbox', '--disable-gpu'],
      env: buildCleanElectronEnv(process.env), timeout: 90000,
    });
    activeApp = app;
    const win = await app.firstWindow({ timeout: 60000 });
    await win.waitForLoadState('domcontentloaded', { timeout: 60000 });
    await win.waitForFunction(() => typeof globalThis.window !== 'undefined' && !!globalThis.window.api, null, { timeout: 30000 });
    const info = await app.evaluate(({ app: a }) => {
      const e = process.env || {}, av = process.argv || [];
      const headless = e.LSM_E2E === '1' || av.includes('--e2e') || !!e.LSM_SMOKE || av.includes('--smoke') || !!e.LSM_BENCH || av.includes('--bench');
      return { version: a.getVersion(), name: a.getName(), userData: a.getPath('userData'), appData: a.getPath('appData'), isPackaged: a.isPackaged, headless };
    });
    return { app, win, info };
  }

  async function getServicesViaBridge(win) {
    return win.evaluate(async () => { const d = await globalThis.window.api.getData(); return (d && d.services) || []; });
  }

  async function seedViaBridge(win, seed) {
    return win.evaluate(async s => {
      const r = await globalThis.window.api.saveService(s);
      const d = await globalThis.window.api.getData();
      return { ok: !!(r && r.ok !== false), error: r && r.error ? String(r.error) : '', foundInGetData: ((d && d.services) || []).some(x => x && x.name === s.name) };
    }, seed);
  }

  async function changeDataDirViaBridge(win, spec) {
    return win.evaluate(async p => globalThis.window.api.saveSettings({ dataDir: p }), spec);
  }

  function assertRuntime(info, expectedVersion, expectedUserData) {
    const chk = checkRuntimeInfo(info, { expectedVersion, expectedUserData });
    if (!chk.ok) throw new Error('运行时断言失败：' + chk.problems.join('；') + ' | 实测=' + JSON.stringify(info) + ' 期望 userData=' + expectedUserData);
    return { version: info.version, userData: info.userData, headless: info.headless, isPackaged: info.isPackaged, appName: info.name };
  }

  function runSilentInstaller(installerPath) {
    const r = cp.spawnSync(installerPath, ['/S'], { encoding: 'utf8', timeout: 240000 });
    if (r.status !== 0) throw new Error(`静默安装失败 ${path.basename(installerPath)} exit=${r.status}: ${String(r.stderr || '').slice(0, 300)}`);
    return { installer: path.basename(installerPath), exitCode: r.status };
  }

  async function waitInstalledPackage(expectedVersion, timeoutMs = 90000) {
    const t0 = Date.now();
    const candidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpsDeck'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'OpsDeck'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Local Service Manager'),
    ].filter(p => p && !p.startsWith('Programs'));
    const extraRegs = queryUninstallEntries();
    for (const e of extraRegs) {
      if (e.InstallLocation) candidates.push(String(e.InstallLocation).replace(/^"|"$/g, '').replace(/[\\/]+$/, ''));
    }
    while (Date.now() - t0 < timeoutMs) {
      const regs = queryUninstallEntries();
      for (const base of candidates) {
        const exe = path.join(base, 'OpsDeck.exe');
        if (fs.existsSync(exe)) {
          try {
            const asarPkg = readAsarPackage(base);
            if (asarPkg.version === expectedVersion) {
              return { installDir: base, exePath: exe, version: asarPkg.version, lsmBuildTarget: asarPkg.lsmBuildTarget, registryEntries: regs.map(r => ({ displayName: r.DisplayName, displayVersion: r.DisplayVersion, installLocation: r.InstallLocation })) };
            }
          } catch {}
        }
      }
      await sleep(2000);
    }
    throw new Error(`等待已安装版本 ${expectedVersion} 就绪超时（${timeoutMs}ms）`);
  }

  try {
    if (process.platform !== 'win32') throw new Error('E4 生命周期实测必须在 Windows 平台执行（当前 ' + process.platform + '）');
    const workDir = path.resolve(opts.workDir);
    fs.mkdirSync(workDir, { recursive: true });
    const sysDefaultUserData = path.join(process.env.APPDATA, 'OpsDeck');
    const pointerFile = path.join(sysDefaultUserData, 'data-location.json');
    const seedName = 'E4-Seed-DataDir-' + opts.oldVersion.replace(/\./g, '');
    const seed = { id: 'e4e4e4e4-0001-4000-8000-000000000001', name: seedName, path: workDir, type: 'generic', commands: [{ label: 'noop', cmd: 'echo e4', enabled: true }], autoRestart: { enabled: false } };
    const customDir = path.join(workDir, 'custom data dir');

    if (opts.mode === 'nsis') {
      let installerOld = null, installerNew = null, installedExe = null, installDir = '';

      await runStep('preclean', () => {
        installerOld = findSingleFile(opts.installerDir, f => f.endsWith('.exe') && !/^uninstall/i.test(f), '旧版 NSIS 安装器');
        installerNew = findSingleFile(opts.nextInstallerDir, f => f.endsWith('.exe') && !/^uninstall/i.test(f), '新版 NSIS 安装器');
        report.artifacts.installerOld = { name: path.basename(installerOld), sha256: sha256File(installerOld) };
        report.artifacts.installerNew = { name: path.basename(installerNew), sha256: sha256File(installerNew) };
        const st = { sysUserDataExists: fs.existsSync(sysDefaultUserData), installRegExists: queryUninstallEntries().length > 0, installDirExists: fs.existsSync(path.join(process.env.LOCALAPPDATA, 'Programs', 'OpsDeck')) };
        const ev = evaluateCleanPreconditions(st);
        if (!ev.ok) throw new Error(ev.problems.join('；'));
        return { preconditionState: st };
      });

      await runStep('install-v-old', async () => {
        const r = runSilentInstaller(installerOld);
        const pkgInfo = await waitInstalledPackage(opts.oldVersion);
        if (pkgInfo.lsmBuildTarget !== 'nsis') throw new Error('安装版 lsmBuildTarget 应为 nsis，实测 ' + pkgInfo.lsmBuildTarget);
        installDir = pkgInfo.installDir; installedExe = pkgInfo.exePath;
        return Object.assign({}, r, { installDir, exePath: installedExe, asarVersion: pkgInfo.version, lsmBuildTarget: pkgInfo.lsmBuildTarget, registry: pkgInfo.registryEntries });
      });

      await runStep('launch-v-old-default', async () => {
        const s = await launchNonHeadless(installedExe);
        const info = assertRuntime(s.info, opts.oldVersion, sysDefaultUserData);
        await closeApp(s.app);
        return info;
      });

      await runStep('seed-persist', async () => {
        const s1 = await launchNonHeadless(installedExe);
        const sv = await seedViaBridge(s1.win, seed);
        await closeApp(s1.app);
        if (!sv.ok || !sv.foundInGetData) throw new Error('种子服务写入或 getData 读取失败：' + JSON.stringify(sv));
        const dataPath = path.join(sysDefaultUserData, 'data.json');
        const diskDb = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
        if (!verifySeedPreserved(diskDb.services, seedName)) throw new Error('关闭应用后系统默认 data.json 磁盘未持久化种子服务：' + dataPath);
        return { seedSave: sv, dataJsonOnDisk: dataPath, persistedInDisk: true };
      });

      await runStep('upgrade-v-new', async () => {
        const r = runSilentInstaller(installerNew);
        const pkgInfo = await waitInstalledPackage(opts.newVersion);
        if (pkgInfo.lsmBuildTarget !== 'nsis') throw new Error('升级后包 lsmBuildTarget 非 nsis');
        installDir = pkgInfo.installDir; installedExe = pkgInfo.exePath;
        const s = await launchNonHeadless(installedExe);
        const info = assertRuntime(s.info, opts.newVersion, sysDefaultUserData);
        const services = await getServicesViaBridge(s.win);
        await closeApp(s.app);
        if (!verifySeedPreserved(services, seedName)) throw new Error('升级到新版本后种子服务数据丢失');
        return Object.assign({}, r, { runtime: info, seedPreservedAfterUpgrade: true });
      });

      await runStep('custom-datadir', async () => {
        const s1 = await launchNonHeadless(installedExe);
        const r = await changeDataDirViaBridge(s1.win, { action: 'set', path: customDir, copyData: true, restart: false });
        await closeApp(s1.app);
        if (!r || r.ok !== true || !r.dataDirChange || r.dataDirChange.ok !== true || r.dataDirChange.restarting !== false) {
          throw new Error('设置自定义数据目录接口返回异常：' + JSON.stringify(r));
        }
        if (!fs.existsSync(pointerFile)) throw new Error('指针文件未写入预期系统默认 userData 位置：' + pointerFile);
        const ptr = verifyPointerText(fs.readFileSync(pointerFile, 'utf8'), customDir);
        if (!ptr.ok) throw new Error('指针内容未指向自定义目录：' + JSON.stringify(ptr));
        const customDb = JSON.parse(fs.readFileSync(path.join(customDir, 'data.json'), 'utf8'));
        if (!verifySeedPreserved(customDb.services, seedName)) throw new Error('自定义目录复制的 data.json 缺少种子服务');

        const s2 = await launchNonHeadless(installedExe);
        const info = assertRuntime(s2.info, opts.newVersion, customDir);
        const services = await getServicesViaBridge(s2.win);
        await closeApp(s2.app);
        if (!verifySeedPreserved(services, seedName)) throw new Error('重启到自定义数据目录后种子服务不可见');
        return { bridgeResultOk: true, pointerFile, pointerTarget: customDir, runtimeAfterRestart: info, seedPreserved: true };
      });

      await runStep('reset-datadir', async () => {
        const s1 = await launchNonHeadless(installedExe);
        const r = await changeDataDirViaBridge(s1.win, { action: 'reset', copyData: true, restart: false });
        await closeApp(s1.app);
        if (!r || r.ok !== true || !r.dataDirChange || r.dataDirChange.ok !== true) throw new Error('恢复默认接口返回异常：' + JSON.stringify(r));
        const pv = verifyPointerText(fs.existsSync(pointerFile) ? fs.readFileSync(pointerFile, 'utf8') : null, null);
        if (!pv.ok) throw new Error('恢复默认后指针未清除：' + JSON.stringify(pv));
        const s2 = await launchNonHeadless(installedExe);
        const info = assertRuntime(s2.info, opts.newVersion, sysDefaultUserData);
        await closeApp(s2.app);
        return { pointerCleared: true, runtimeAfterResetRestart: info };
      });

      await runStep('uninstall', async () => {
        const uninstExe = findSingleFile(installDir, f => /^uninstall.*\.exe$/i.test(f), 'NSIS 卸载器');
        const r = cp.spawnSync(uninstExe, ['/S'], { encoding: 'utf8', timeout: 180000 });
        const t0 = Date.now();
        while (Date.now() - t0 < 90000) {
          const regsGone = queryUninstallEntries().length === 0;
          const exeGone = !fs.existsSync(installedExe);
          if (regsGone && exeGone) {
            const dataKept = fs.existsSync(path.join(sysDefaultUserData, 'data.json'));
            if (!dataKept) throw new Error('deleteAppDataOnUninstall:false 契约下卸载后系统 userData data.json 不应被删除');
            return { uninstallerExit: r.status, registryEntriesRemoved: true, mainExeRemoved: true, appDataRetainedPerContract: dataKept };
          }
          await sleep(2000);
        }
        throw new Error(`卸载清理超时：regs=${queryUninstallEntries().length}，exeExists=${fs.existsSync(installedExe)}`);
      });
    } else {
      // portable 模式
      let zipFile = null, portableExe = null, portableDefaultDir = '';
      const portableExtractRoot = path.join(workDir, 'Portable Apps', 'OpsDeck App');

      await runStep('preclean', () => {
        zipFile = findSingleFile(opts.zipDir, f => f.toLowerCase().endsWith('.zip'), '便携 zip');
        report.artifacts.zip = { name: path.basename(zipFile), sha256: sha256File(zipFile) };
        const st = { sysUserDataExists: fs.existsSync(sysDefaultUserData), installRegExists: queryUninstallEntries().length > 0, installDirExists: false };
        const ev = evaluateCleanPreconditions(st);
        if (!ev.ok) throw new Error(ev.problems.join('；'));
        return { preconditionState: st };
      });

      await runStep('extract-zip', () => {
        fs.mkdirSync(portableExtractRoot, { recursive: true });
        const cmd = `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${portableExtractRoot.replace(/'/g, "''")}' -Force`;
        psExec(cmd);
        portableExe = path.join(portableExtractRoot, 'OpsDeck.exe');
        if (!fs.existsSync(portableExe)) throw new Error('解压后未找到根目录 OpsDeck.exe：' + portableExe);
        portableDefaultDir = expectedPortableUserData(portableExe);
        const asarPkg = readAsarPackage(portableExtractRoot);
        if (asarPkg.version !== opts.oldVersion) throw new Error(`便携包内版本 ${asarPkg.version} ≠ ${opts.oldVersion}`);
        return { extractDir: portableExtractRoot, exePath: portableExe, asarVersion: asarPkg.version, expectedPortableUserData: portableDefaultDir };
      });

      await runStep('launch-portable-default', async () => {
        const s = await launchNonHeadless(portableExe);
        const info = assertRuntime(s.info, opts.oldVersion, portableDefaultDir);
        await closeApp(s.app);
        const sysDataJsonCreated = fs.existsSync(path.join(sysDefaultUserData, 'data.json'));
        if (sysDataJsonCreated) throw new Error('便携默认启动不应向系统默认目录写入 data.json');
        return Object.assign({}, info, { portableDataDir: portableDefaultDir, sysDefaultDataJsonCreated: sysDataJsonCreated });
      });

      await runStep('seed-persist', async () => {
        const s1 = await launchNonHeadless(portableExe);
        const sv = await seedViaBridge(s1.win, seed);
        await closeApp(s1.app);
        if (!sv.ok || !sv.foundInGetData) throw new Error('便携种子写入失败：' + JSON.stringify(sv));
        const dataFile = path.join(portableDefaultDir, 'data.json');
        const diskDb = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
        if (!verifySeedPreserved(diskDb.services, seedName)) throw new Error('便携默认 <程序所在文件夹>/data/data.json 未持久化种子服务');
        return { dataFileOnDisk: dataFile, persistedInPortableDataDir: true };
      });

      await runStep('custom-datadir', async () => {
        const s1 = await launchNonHeadless(portableExe);
        const r = await changeDataDirViaBridge(s1.win, { action: 'set', path: customDir, copyData: true, restart: false });
        await closeApp(s1.app);
        if (!r || r.ok !== true || !r.dataDirChange || r.dataDirChange.ok !== true) throw new Error('便携设置自定义目录失败：' + JSON.stringify(r));
        const ptr = verifyPointerText(fs.readFileSync(pointerFile, 'utf8'), customDir);
        if (!ptr.ok) throw new Error('便携自定义指针内容不符：' + JSON.stringify(ptr));
        const s2 = await launchNonHeadless(portableExe);
        const info = assertRuntime(s2.info, opts.oldVersion, customDir);
        const services = await getServicesViaBridge(s2.win);
        await closeApp(s2.app);
        if (!verifySeedPreserved(services, seedName)) throw new Error('便携切到自定义目录后种子数据不可见');
        return { pointerFile, runtimeAfterRestart: info, seedPreserved: true };
      });

      await runStep('reset-portable-default', async () => {
        const s1 = await launchNonHeadless(portableExe);
        const r = await changeDataDirViaBridge(s1.win, { action: 'reset', copyData: true, restart: false });
        await closeApp(s1.app);
        if (!r || r.ok !== true || !r.dataDirChange || r.dataDirChange.ok !== true) throw new Error('便携恢复默认失败：' + JSON.stringify(r));
        const pv = verifyPointerText(fs.existsSync(pointerFile) ? fs.readFileSync(pointerFile, 'utf8') : null, null);
        if (!pv.ok) throw new Error('便携恢复默认后指针未清除：' + JSON.stringify(pv));
        const s2 = await launchNonHeadless(portableExe);
        const info = assertRuntime(s2.info, opts.oldVersion, portableDefaultDir);
        const services = await getServicesViaBridge(s2.win);
        await closeApp(s2.app);
        if (!verifySeedPreserved(services, seedName)) throw new Error('便携恢复默认回 <程序目录>/data 后数据丢失');
        return { runtimeAfterResetRestart: info, backToPortableDefault: true, seedPreserved: true };
      });
    }

    report.ok = requiredStepIds(opts.mode).every(id => report.steps.some(s => s.id === id && s.ok === true));
    if (!report.ok) throw new Error('步骤未全部成功：' + report.steps.filter(s => !s.ok).map(s => s.id).join(','));
  } catch (e) {
    report.ok = false;
    report.fatalError = String(e && e.message || e);
  } finally {
    if (activeApp) { try { await closeApp(activeApp); } catch {} }
    report.finishedAt = new Date().toISOString();
    writeReport();
  }
  return report.ok ? 0 : 1;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }, e => {
    console.error('[E4] 未捕获异常：' + (e && e.stack || e));
    process.exitCode = 1;
  });
}

module.exports = { main };
