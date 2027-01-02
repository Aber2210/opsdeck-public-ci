/** 插件沙箱宿主：以 ELECTRON_RUN_AS_NODE 运行；stdin/stdout JSON-lines 协议
 *  请求：{id, plugin, args}   响应：{id, ok, value|error}   */
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
/* [S-01] 允许加载名单（主进程传入 status==='ok' 的插件）：tampered/error 一律不 require，
   否则"指纹变化将被禁用"只是 UI 状态，篡改插件的顶层代码仍会在 require 时执行 */
let allowed = new Set();
try { allowed = new Set(JSON.parse(process.argv[3] || '[]')); } catch { allowed = new Set(); }
const mods = new Map();
try {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    let name = null, main = null;
    if (ent.isDirectory()) {
      const mf = path.join(dir, ent.name, 'manifest.json');
      if (!fs.existsSync(mf)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
        name = m.name || ent.name;
        if (!allowed.has(name)) continue;
        /* 纯 probeCmd 命令插件不在沙箱宿主内通过 child_process.exec 执行（--permission 下本就被禁且属死路径）；
           仅经主进程 health-service.runProbeCmd 在安装显式确认后执行；带 main 的目录按 JS 插件加载。 */
        if (!m.main) continue;
        /* [UC-055] main 必须为非空相对路径、不越出插件目录、存在于磁盘，且（有 files 清单时）在已核验文件清单内 */
        if (typeof m.main !== 'string' || m.main.includes('\0') || path.isAbsolute(m.main)) {
          console.error('[plugin-host] reject unsafe main:', ent.name);
          continue;
        }
        const baseDir = path.resolve(dir, ent.name);
        const mainPath = path.resolve(baseDir, m.main);
        if (!mainPath.startsWith(baseDir + path.sep) || !fs.existsSync(mainPath)) {
          console.error('[plugin-host] reject escaping/missing main:', ent.name, m.main);
          continue;
        }
        if (Array.isArray(m.files) && m.files.length) {
          const relMain = path.relative(baseDir, mainPath).split(path.sep).join('/');
          if (!m.files.some(f => f && f.path === relMain)) {
            console.error('[plugin-host] main not in verified files list:', ent.name, relMain);
            continue;
          }
        }
        main = mainPath;
      } catch { continue; }
    } else if (ent.name.endsWith('.js')) { name = ent.name.replace(/\.js$/, ''); if (!allowed.has(name)) continue; main = path.join(dir, ent.name); }
    else continue;
    try { const mod = require(main); if (typeof mod.probe === 'function') mods.set(name, mod.probe); }
    catch (e) { console.error('[plugin-host] load fail:', name, e.message); }
  }
} catch (e) { console.error('[plugin-host] no plugin dir:', e.message); }
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim() || line.length > 1e6) continue;
    let req; try { req = JSON.parse(line); } catch { continue; }
    const fn = mods.get(req.plugin);
    Promise.resolve()
      .then(() => {
        if (typeof fn !== 'function') return Promise.reject(new Error('no probe export'));
        const ctx = Object.assign({}, req.args);
        const perms = Array.isArray(req.perms) ? req.perms.filter(x => x === 'ctx:env' || x === 'net' || x === 'fs:logs') : [];
        if (!perms.includes('ctx:env')) delete ctx.env;
        return fn(ctx);
      })
      .then(v => send({ id: req.id, ok: true, value: !!v }))
      .catch(e => send({ id: req.id, ok: false, error: String(e && e.message || e) }));
  }
});
function send(o) { process.stdout.write(JSON.stringify(o) + '\n'); }
console.error(`[plugin-host] ready, plugins: ${[...mods.keys()].join(', ') || '(none)'}`);
