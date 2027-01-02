/** [N37] 插件运行时领域服务（自 main.js 迁出）：PluginSandbox 子进程宿主、插件清单扫描、
 *  哈希钉扎（TOFU）与插件列表缓存。
 *  主进程状态/回调经 deps 注入：getDb()、saveDb()、pluginsDir()、verifyPluginDir(opts)，
 *  可选 spawnFn 供单测覆盖（默认 child_process.spawn）。
 *  市场安装/查询 IPC 注册（plugins:install 等）见 [N59] scripts/market-service.js；本服务 registerIpc 承接 plugins:rescan / system:openPlugins。 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pluginUiMeta, PLUGIN_PERMS } = require('./plugin-manifest-lib.js');

/* [UC-005] asar 归档内路径映射到 app.asar.unpacked 物理目录：
   Electron 下 plugin-host.js 经 asarUnpack 解包，--permission 的 realpath 白名单须用物理解包路径 */
function toUnpackedPath(p) {
  return String(p)
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)
    .replace('/app.asar/', '/app.asar.unpacked/')
    .replace('\\app.asar\\', '\\app.asar.unpacked\\');
}

/* [N204] 与 Tauri resolve_perm_path（G3/CI-macOS）对齐：Node --permission 按规范化真实路径匹配 --allow-fs-read，
   授权路径含符号链接（如 macOS /var -> /private/var 或 Windows junction）时若未解析 realpath 会出现 ERR_ACCESS_DENIED；
   统一把授权目录与传给宿主的目录参数解析为 realpath，解析失败（如暂不存在路径）回退原路径。 */
function resolvePermPath(p) {
  const s = String(p == null ? '' : p);
  if (!s) return s;
  try { return fs.realpathSync(s).replace(/^\\\\\?\\/, ''); } catch { return s; }
}

function createPluginService(deps) {
  const { getDb, saveDb, pluginsDir, verifyPluginDir, shell, logsDir } = deps;
  const spawnFn = typeof deps.spawnFn === 'function' ? deps.spawnFn : spawn;
  /* [N72] 插件宿主权限沙箱（B-lite：Node permission model）：
     仅允许读取脚本目录与插件目录（仅 fs:logs 分组宿主放行日志目录只读）；
     默认禁止写文件、越界读、child_process、Worker、原生扩展；网络/原始 process.env 仍不可由该模型限制（见 docs/07） */
  const scriptsDir = toUnpackedPath(__dirname);
  let pluginList = [];

  function sha256File(p) { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } }

  class PluginSandbox {
    constructor(opts = {}) {
      this.proc = null; this.pending = new Map(); this.seq = 0; this.buf = ''; this.gen = 0;
      /* [UC-011] group='plain' 不加载/不放行 fs:logs 插件与日志目录；'logs' 仅放 fs:logs 插件；'all' 保留旧兼容 */
      this.group = opts.group || 'all';
      this.timeoutMs = opts.timeoutMs || 5000;
      this.maxLineBytes = Number(opts.maxLineBytes) > 0 ? Number(opts.maxLineBytes) : (Number(deps.maxLineBytes) > 0 ? Number(deps.maxLineBytes) : 1024 * 1024);
      this.killGraceMs = Number(opts.killGraceMs) > 0 ? Number(opts.killGraceMs) : (Number(deps.killGraceMs) > 0 ? Number(deps.killGraceMs) : 1500);
    }
    start() {
      if (this.proc) return;
      try {
        /* [S-01] 只把 status==='ok' 的插件交给宿主加载；tampered/error 一律不 require（原实现宿主会加载目录下全部插件） */
        const hasLogsPerm = p => Array.isArray(p.perms) && p.perms.includes('fs:logs');
        const ready = pluginList.filter(p => p && p.status === 'ok' && p.name
          && (this.group === 'plain' ? !hasLogsPerm(p) : this.group === 'logs' ? hasLogsPerm(p) : true));
        const allowed = ready.map(p => p.name);
        const dir = pluginsDir();
        const scriptsReal = resolvePermPath(scriptsDir), dirReal = resolvePermPath(dir);
        /* [N204] Node --permission 对 require() 按 realpath 匹配、对 readFileSync(字面路径) 按传入路径匹配：
           同一授权目录同时给出原 path.resolve 形式与 realpath 形式（去重，非软链路径两者一致仅生成一项），
           二者指向同一真实目录故安全边界完全等价，同时兼容模块加载与插件内按字面路径 readFileSync。 */
        const grantForms = p => { const lex = path.resolve(p), real = resolvePermPath(p); return lex === real ? [lex] : [lex, real]; };
        const grantFlags = [...grantForms(scriptsDir), ...grantForms(dir)];
        const needLogs = this.group !== 'plain' && ready.some(hasLogsPerm);
        if (needLogs) {
          const lg = typeof logsDir === 'function' ? logsDir() : path.join(path.dirname(dir), 'logs');
          if (lg) grantFlags.push(...grantForms(lg));
        }
        const seen = new Set();
        const args = ['--permission'];
        for (const g of grantFlags) {
          const flag = '--allow-fs-read=' + g;
          if (!seen.has(flag)) { seen.add(flag); args.push(flag); }
        }
        args.push(path.join(scriptsReal, 'plugin-host.js'), dirReal, JSON.stringify(allowed));
        /* [UC-057] 宿主环境变量改白名单拷贝，不再把主进程全部密钥/Token 暴露给插件可读的全局 process.env */
        const env = buildPluginHostEnv(process.env);
        const proc = spawnFn(process.execPath, args,
          { env, stdio: ['pipe', 'pipe', 'inherit'] });
        const gen = ++this.gen;   /* [B02/O-03] 代次守卫：旧进程回调不得触碰新代次宿主或新 pending */
        this.proc = proc;
        let pbuf = '';
        proc.stdout.on('data', d => {
          pbuf += d.toString('utf8');
          let i;
          while ((i = pbuf.indexOf('\n')) >= 0) {
            const line = pbuf.slice(0, i); pbuf = pbuf.slice(i + 1);
            if (!line.trim()) continue;
            let msg; try { msg = JSON.parse(line); } catch { continue; }
            const p = this.pending.get(msg.id);
            if (p && p.gen === gen) { this.pending.delete(msg.id); clearTimeout(p.to); p.resolve(msg); }
          }
          /* [N208-B6B] 未成行缓冲超上限：立即清缓冲、失败兜底本代 pending 并终止宿主，防主进程内存无限膨胀 */
          if (pbuf.length > this.maxLineBytes || Buffer.byteLength(pbuf, 'utf8') > this.maxLineBytes) {
            pbuf = '';
            for (const [k, pr] of [...this.pending]) {
              if (pr.gen !== gen) continue;
              clearTimeout(pr.to); this.pending.delete(k); pr.resolve({ ok: false, error: 'host line limit exceeded' });
            }
            if (this.proc === proc) this.kill();
          }
        });
        proc.on('exit', () => {
          if (this.proc !== proc) return;   /* 旧进程迟到 exit 直接忽略，不影响新宿主 */
          this.proc = null;
          for (const [k, p] of [...this.pending]) {
            if (p.gen !== gen) continue;
            clearTimeout(p.to); this.pending.delete(k); p.resolve({ ok: false, error: 'host exited' });
          }
        });
      } catch (e) { console.warn('[LSM] plugin host:', e.message); }
    }
    kill() {
      const p = this.proc;
      this.proc = null; this.gen++;
      if (!p) return;
      /* [N208-B6B] 防孤儿：默认 SIGTERM 后宽限期未退出补 SIGKILL；已退出或正常退出立即清理 timer */
      let exited = p.exitCode !== null && p.exitCode !== undefined;
      let timer = null;
      const onExit = () => { exited = true; if (timer) clearTimeout(timer); };
      if (!exited && typeof p.once === 'function') p.once('exit', onExit);
      if (exited) return;
      try { p.kill(); } catch {}
      if (!exited) {
        timer = setTimeout(() => { if (!exited) { try { p.kill('SIGKILL'); } catch {} } }, this.killGraceMs || 1500);
        if (timer.unref) timer.unref();
      }
    }
    call(plugin, svc) {
      this.start();
      const targetProc = this.proc;
      const gen = this.gen;
      if (!targetProc) return Promise.resolve(false);
      const id = 'p' + (++this.seq);
      const st = (pluginList || []).find(x => x && x.name === plugin);
      const perms = Array.isArray(st && st.perms) ? st.perms : [];   /* [权限传递修复] 原未下发 perms → 宿主恒判 ctx:env 未授权 */
      return new Promise(resolve => {
        const to = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          /* 仅当当前宿主仍是本请求所属进程才因超时重启它，避免旧请求超时杀掉新宿主 */
          if (this.proc === targetProc) {
            this.kill();
            /* [N208-B6B] 旧代宿主被重启后，其同代其余在途 pending 立即失败 settle 不悬挂 */
            for (const [k, pr] of [...this.pending]) {
              if (pr.gen !== gen) continue;
              clearTimeout(pr.to); this.pending.delete(k); pr.resolve({ ok: false, error: 'host restarted on timeout' });
            }
            this.start();
          }
          resolve(false);
        }, this.timeoutMs);
        this.pending.set(id, { resolve, to, gen });
        try { targetProc.stdin.write(JSON.stringify({ id, plugin, args: svc, perms }) + '\n'); }
        catch { clearTimeout(to); this.pending.delete(id); resolve(false); }
      });
    }
  }

  /* [UC-011] 按插件声明权限路由到 plain / logs 两个独立宿主进程，避免 fs:logs 白名单并集跨插件泄露日志目录 */
  const plainSandbox = new PluginSandbox({ group: 'plain' });
  const logsSandbox = new PluginSandbox({ group: 'logs' });
  const pluginSandbox = {
    plainSandbox,
    logsSandbox,
    get proc() { return plainSandbox.proc || logsSandbox.proc; },
    get pending() { return plainSandbox.pending; },
    get gen() { return plainSandbox.gen; },
    start() { plainSandbox.start(); logsSandbox.start(); },
    kill() { plainSandbox.kill(); logsSandbox.kill(); },
    call(plugin, svc) {
      const st = (pluginList || []).find(x => x && x.name === plugin);
      const hasLogs = !!(st && Array.isArray(st.perms) && st.perms.includes('fs:logs'));
      return (hasLogs ? logsSandbox : plainSandbox).call(plugin, svc);
    },
  };

  function scanPlugins() {
    const db = getDb();
    const out = [];
    try { fs.mkdirSync(pluginsDir(), { recursive: true }); } catch {}
    let entries = [];
    try { entries = fs.readdirSync(pluginsDir(), { withFileTypes: true }); } catch { return out; }
    for (const ent of entries) {
      let name = null, main = null, file = ent.name, probeCmd = null;
      if (ent.isDirectory()) {
        const mf = path.join(pluginsDir(), ent.name, 'manifest.json');
        if (!fs.existsSync(mf)) continue;
        let m;
        try { m = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { out.push({ name: ent.name, file, status: 'error' }); continue; }
        name = m.name || ent.name;
        const perms = (Array.isArray(m.permissions) ? m.permissions : []).filter(x => PLUGIN_PERMS.includes(x)).slice(0, 10);
        probeCmd = typeof m.probeCmd === 'string' ? m.probeCmd : null;
        if (m.main) main = path.join(pluginsDir(), ent.name, m.main);
        const pin = db.pluginPins[name];
        /* [F-05] 目录插件完整性核验单源（存量无 files 插件 TOFU 一次性重锚 + 逐文件比对），
           scripts/plugin-verify-lib.js 单测覆盖 tmp pluginsDir 注入→改文件→tampered 全链路 */
        const r = verifyPluginDir({ dirAbs: path.join(pluginsDir(), ent.name), mf, manifest: m, pin, persistPin: p => { db.pluginPins[name] = p; saveDb(); } });
        if (r.status !== 'ok') { out.push({ name, file, status: r.status }); continue; }
        const meta = pluginUiMeta(m);
        out.push({ name, file, status: 'ok', probeCmd, signed: r.signed, perms, ...(Object.keys(meta).length ? { meta } : {}) });
        continue;
      } else if (ent.name.endsWith('.js')) { name = ent.name.replace(/\.js$/, ''); main = path.join(pluginsDir(), ent.name); }
      else continue;
      if (probeCmd && !main) { out.push({ name, file, status: 'ok', probeCmd, signed: db.pluginPins[name] && db.pluginPins[name].pub ? true : false }); continue; }  /* [v7] D8 修复 */
      if (!main || !fs.existsSync(main)) { out.push({ name, file, status: 'error' }); continue; }
      const hash = sha256File(main);
      if (!hash) { out.push({ name, file, status: 'error' }); continue; }
      const pin = db.pluginPins[name];
      if (!pin) { db.pluginPins[name] = { hash, pub: null }; saveDb(); out.push({ name, file, status: 'ok', probeCmd, signed: false }); }
      else if (pin.hash !== hash) out.push({ name, file, status: 'tampered' });
      else {
        const meta = pin.meta ? pluginUiMeta(pin.meta) : {};
        const sPerms = (Array.isArray(pin.perms) ? pin.perms : []).filter(x => PLUGIN_PERMS.includes(x));   /* [B02] 单文件已授权 perms 下发给宿主 */
        out.push({ name, file, status: 'ok', probeCmd, signed: !!pin.pub, ...(sPerms.length ? { perms: sPerms } : {}), ...(Object.keys(meta).length ? { meta } : {}) });
      }
    }
    return out;
  }
  function getPlugins() { return pluginList; }
  function refreshPlugins() { pluginList = scanPlugins(); return pluginList; }

  function registerIpc(ipcHandle) {     /* [N57] IPC 注册迁出 main.js */
    ipcHandle('plugins:rescan', () => { pluginSandbox.kill(); const list = refreshPlugins(); return { ok: true, list }; });
    ipcHandle('system:openPlugins', () => { shell.openPath(pluginsDir()); return { ok: true }; });
  }

  return { PluginSandbox, pluginSandbox, sandboxes: { plain: plainSandbox, logs: logsSandbox }, toUnpackedPath, sha256File, scanPlugins, getPlugins, refreshPlugins, PLUGIN_PERMS, registerIpc };
}

/* [UC-057] 插件宿主环境变量白名单：仅保留定位运行时/临时目录/本地化所需系统变量，剥离主进程密钥与 NODE_OPTIONS；
   额外变量须经 PLUGIN_ENV_PASSTHROUGH（逗号分隔键名）显式声明放行 */
const PLUGIN_HOST_ENV_ALLOW = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'COMMONPROGRAMFILES',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
]);
function buildPluginHostEnv(baseEnv = {}, passthroughKeys) {
  const src = baseEnv || {};
  const extra = new Set((Array.isArray(passthroughKeys) ? passthroughKeys
    : String(src.PLUGIN_ENV_PASSTHROUGH || '').split(',')).map(s => String(s || '').trim().toUpperCase()).filter(Boolean));
  const out = {};
  for (const k of Object.keys(src)) {
    const u = k.toUpperCase();
    if (u === 'NODE_OPTIONS' || u === 'ELECTRON_RUN_AS_NODE' || u === 'PLUGIN_ENV_PASSTHROUGH') continue;
    if (PLUGIN_HOST_ENV_ALLOW.has(u) || extra.has(u)) {
      if (u === 'PATH') { if (out.PATH === undefined) out.PATH = src[k]; continue; }   /* [N202] Windows 原生 Path 与 PATH 统一为唯一 PATH 键 */
      out[k] = src[k];
    }
  }
  out.ELECTRON_RUN_AS_NODE = '1';
  delete out.NODE_OPTIONS;
  return out;
}

module.exports = { createPluginService, toUnpackedPath, buildPluginHostEnv, resolvePermPath };
