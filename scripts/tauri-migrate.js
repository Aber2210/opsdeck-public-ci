#!/usr/bin/env node
/**
 * Tauri v2 迁移辅助脚本（配合 docs/06-tauri-migration.md）
 * 用法：node scripts/tauri-migrate.js <你的-tauri项目目录> [--data <data.json路径>] [--src-dir <Electron数据目录>] [--dest-dir <目标数据目录>]
 * 做三件事：① 检测 rustc/cargo/git；② 迁移 data.json、vault.lsm（若存在）与 icons 到 Tauri 真实数据目录；③ 生成迁移报告与检查清单。
 * 目标目录规则：--dest-dir 优先；否则按 Rust main.rs app.path().app_data_dir() 规则（OS 应用数据目录 + tauri.conf.json identifier）计算。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function resolveIdentifier(target) {
  for (const p of [path.join(target, 'src-tauri', 'tauri.conf.json'), path.join(target, 'tauri.conf.json')]) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j && typeof j.identifier === 'string' && j.identifier.trim()) return j.identifier.trim();
    } catch {}
  }
  return 'com.lsm.app';
}

/** 与 Tauri v2 app.path().app_data_dir() 对齐：Windows %APPDATA%\<id>，macOS ~/Library/Application Support/<id>，Linux $XDG_DATA_HOME/<id>（默认 ~/.local/share） */
function computeDestDataDir(target, opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const home = opts.homedir || os.homedir();
  const id = resolveIdentifier(target);
  let base;
  if (platform === 'win32') base = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  else if (platform === 'darwin') base = path.join(home, 'Library', 'Application Support');
  else base = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(base, id);
}

function defaultElectronDataFile(env) {
  if (process.platform === 'win32' && env.APPDATA) return path.join(env.APPDATA, 'local-service-manager', 'data.json');
  if (process.platform === 'darwin') return path.join(env.HOME || os.homedir(), 'Library', 'Application Support', 'local-service-manager', 'data.json');
  return path.join(env.HOME || os.homedir(), '.config', 'local-service-manager', 'data.json');
}

function runMigration({ target, dataPath, srcDir, destDir, env = process.env }) {
  const destDataDir = destDir ? path.resolve(destDir) : computeDestDataDir(target, { env });
  const dataFile = dataPath ? path.resolve(dataPath) : (srcDir ? path.join(path.resolve(srcDir), 'data.json') : defaultElectronDataFile(env));
  const srcDataDir = srcDir ? path.resolve(srcDir) : path.dirname(dataFile);
  fs.mkdirSync(destDataDir, { recursive: true });
  const copied = [], skipped = [];
  let dbCounts = { services: 0, terminals: 0, profiles: 0, workspaces: 0 };

  if (fs.existsSync(dataFile)) {
    try { const db = JSON.parse(fs.readFileSync(dataFile, 'utf8')); dbCounts = { services: db.services?.length || 0, terminals: db.terminals?.length || 0, profiles: db.profiles?.length || 0, workspaces: db.workspaces?.length || 0 }; } catch {}
    fs.copyFileSync(dataFile, path.join(destDataDir, 'data.json'));
    copied.push(`data.json（服务 ${dbCounts.services}、终端 ${dbCounts.terminals}、方案 ${dbCounts.profiles}、工作区 ${dbCounts.workspaces}）`);
  } else skipped.push('data.json（源文件不存在：' + dataFile + '）');

  const srcVault = path.join(srcDataDir, 'vault.lsm');
  if (fs.existsSync(srcVault)) {
    fs.copyFileSync(srcVault, path.join(destDataDir, 'vault.lsm'));
    copied.push('vault.lsm（密钥库文件，Rust 端按同格式读取）');
  } else skipped.push('vault.lsm（源数据目录无此文件：' + srcVault + '）');

  const srcIcons = path.join(srcDataDir, 'icons');
  if (srcIcons && fs.existsSync(srcIcons)) {
    const destIcons = path.join(destDataDir, 'icons');
    fs.mkdirSync(destIcons, { recursive: true });
    let n = 0;
    for (const f of fs.readdirSync(srcIcons)) {
      const fp = path.join(srcIcons, f);
      if (fs.statSync(fp).isFile()) { fs.copyFileSync(fp, path.join(destIcons, f)); n++; }
    }
    copied.push(`icons/（${n} 个图标文件）`);
  } else skipped.push('icons/（源目录无 icons 目录，自定义图片图标将回退为字母图标）');

  const report = path.join(destDataDir, 'MIGRATION-REPORT.md');
  const listMd = arr => arr.length ? arr.map(s => `- ${s}`).join('\n') : '- （无）';
  fs.writeFileSync(report, `# Tauri 迁移报告
生成时间：${new Date().toISOString()}
## 目标数据目录（Tauri app_data_dir / --dest-dir）
${destDataDir}
## 源数据目录
${srcDataDir}
## 已复制文件（实际写入上述目标目录）
${listMd(copied)}
## 未复制 / 跳过项（请核对源目录或确认原本无此数据）
${listMd(skipped)}
## 检查清单（对照 docs/06-tauri-migration.md，仍需逐项核对，不代表全部功能已自动迁移）
- [ ] src-tauri 添加 portable-pty（替代 node-pty）
- [ ] 进程树终止：taskkill /T /F（Win）与 killpg（Unix）在 Rust 端重写
- [ ] IPC：ipcRenderer.invoke → #[tauri::command]
- [ ] 托盘/全局快捷键/自启动：tray-icon / global-shortcut / autostart 插件
- [ ] 自动更新：tauri-plugin-updater（对应 electron-updater）
- [ ] git/WebDAV/探针：Rust reqwest + 自定义 command
- [ ] 渲染层：src/ 前端可原样复用（xterm.js 不变）
- [ ] 密钥库：确认 vault.lsm 已复制且密钥库可正常解锁（Rust 端 AES-256-GCM）
- [ ] logs/plugins/analysis 等其它运行目录是否需按需另行迁移（本脚本未默认搬运历史日志与插件目录）
`);
  return { destDataDir, srcDataDir, copied, skipped, reportPath: report, counts: dbCounts };
}

/* [N204] 外部工具 --version 探测必须带硬超时：改 HOME 后 rustup/cargo shim 可能卡在工具链解析或更新检查；
   timeout + SIGKILL 确保单次探测最多数秒返回 false，绝不无限挂死迁移脚本。 */
function hasCommand(cmd, args = ['--version'], timeoutMs = 3000) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL' });
    return !r.error && r.status === 0;
  } catch { return false; }
}

function main(argv) {
  const valAfter = flag => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
  const dataArg = valAfter('--data'), destArg = valAfter('--dest-dir'), srcDirArg = valAfter('--src-dir');
  const target = argv.find((a, i) => !a.startsWith('--') && (i === 0 || !['--data', '--dest-dir', '--src-dir'].includes(argv[i - 1])));
  const info = msg => console.log('\x1b[36m[i]\x1b[0m ' + msg);
  const ok = msg => console.log('\x1b[32m[✓]\x1b[0m ' + msg);
  const warn = msg => console.log('\x1b[33m[!]\x1b[0m ' + msg);
  const fail = msg => { console.error('\x1b[31m[✗]\x1b[0m ' + msg); process.exit(1); };
  const has = cmd => hasCommand(cmd, ['--version'], 3000);

  if (!target) fail('用法：node scripts/tauri-migrate.js <tauri-project-dir> [--data <data.json>] [--src-dir <dir>] [--dest-dir <dir>]');
  if (!fs.existsSync(target)) fail('目标目录不存在：' + target);
  info('环境检测');
  ok('node ' + process.version);
  for (const c of ['rustc', 'cargo', 'git']) has(c) ? ok(c + ' 已安装') : warn(c + ' 未检测到（Tauri 编译必需 rustc/cargo）');

  const r = runMigration({ target, dataPath: dataArg, srcDir: srcDirArg, destDir: destArg });
  info('目标数据目录：' + r.destDataDir + (destArg ? '（--dest-dir 指定）' : '（按 tauri.conf.json identifier 计算的系统 app_data_dir）'));
  for (const c of r.copied) ok(c + ' → 已复制');
  for (const s of r.skipped) warn('跳过/未复制：' + s);
  ok('报告已生成：' + r.reportPath);
  info('完成。以上文件已写入 ' + r.destDataDir + '；未复制项与剩余兼容性核对项见 MIGRATION-REPORT.md，请核对后再运行 Tauri 版。');
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { resolveIdentifier, computeDestDataDir, runMigration, main, hasCommand };
