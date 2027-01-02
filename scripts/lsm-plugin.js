#!/usr/bin/env node
/** [v12] 插件 SDK CLI：
 *  node scripts/lsm-plugin.js init <name>          生成模板插件
 *  node scripts/lsm-plugin.js test <dir|file>      本地跑 probe（3 次 × 5s 上限，默认内置 127.0.0.1 随机端口 HTTP mock）
 *  node scripts/lsm-plugin.js sign <file> [--…]    转发 plugin-sign.js  */
const fs = require('fs'), path = require('path'), cp = require('child_process');
const [cmd, arg] = process.argv.slice(2);
const fail = m => { console.error('[lsm-plugin] ✗ ' + m); process.exit(1); };

async function runTest(target) {
  if (!target || !fs.existsSync(target)) fail('用法：lsm-plugin test <dir|file>');
  const file = fs.statSync(target).isDirectory() ? path.join(target, 'index.js') : path.resolve(target);
  if (!fs.existsSync(file)) fail('未找到 ' + file);
  let mod;
  try { mod = require(path.resolve(file)); } catch (e) { fail('加载失败：' + e.message); }
  if (typeof (mod && mod.probe) !== 'function') fail('缺少 probe(svc) 导出（见 sdk/lsm-plugin.d.ts）');
  /* [B02/R1-C-14] 未显式指定 LSM_MOCK_PORT 时自动起本地随机端口 HTTP 200 mock，避免默认端口 1 必失败 */
  let mockServer = null, mockPort = Number(process.env.LSM_MOCK_PORT) || 0;
  if (!mockPort) {
    const http = require('http');
    mockServer = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); });
    await new Promise((res, rej) => { mockServer.once('error', rej); mockServer.listen(0, '127.0.0.1', res); });   /* [B03 加固] 绑 127.0.0.1 免 IPv6/IPv4 双栈协商 */
    mockPort = mockServer.address().port;
  }
  try {
    const mock = { id: 'test-svc', name: 'mock-service', type: 'node', path: process.cwd(), host: 'local',
      health: { type: 'http', port: mockPort, path: '/' }, tags: [], env: [] };
    const results = [];
    /* [UC-058] 默认单次 5s 与生产沙箱（plugin-service.js 5000ms）及 docs/05 承诺一致；高级用户可用 env 调大 */
    const envTimeout = Number(process.env.LSM_PLUGIN_TEST_TIMEOUT_MS);
    const timeoutMs = Number.isInteger(envTimeout) && envTimeout > 0 ? envTimeout : 5000;
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      let timer;
      const ok = await Promise.race([
        Promise.resolve().then(() => mod.probe(mock)).then(v => !!v).catch(() => false),
        new Promise(res => { timer = setTimeout(() => res(false), timeoutMs); }),   /* 与生产沙箱 5s 对齐，模板 probe 3.5s 留出余量 */
      ]).finally(() => clearTimeout(timer));
      results.push({ run: i + 1, ok, ms: Date.now() - t0 });
      console.log(`  run ${i + 1}: ${ok ? '✓ 健康' : '✗ 未就绪/失败'} (${results[i].ms}ms)`);
    }
    const pass = results.every(r => r.ok);
    console.log(`[lsm-plugin] ${pass ? '✓ 通过' : '✗ 未通过'}${process.env.LSM_MOCK_PORT ? '' : '（已使用自动本地 mock）'}`);
    if (mockServer) { try { mockServer.closeAllConnections(); } catch {} await new Promise(r => { try { mockServer.close(() => r()); setTimeout(r, 500).unref(); } catch { r(); } }); }
    process.exit(pass ? 0 : 1);
  } finally {
    if (mockServer) { try { mockServer.closeAllConnections && mockServer.closeAllConnections(); } catch {} }
  }
}

if (cmd === 'init') {
  if (!arg || !/^[a-zA-Z0-9_-]{1,40}$/.test(arg)) fail('用法：lsm-plugin init <name>（name 限字母数字_-）');
  const dir = path.resolve(arg);
  if (fs.existsSync(dir)) fail('目录已存在：' + dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), `/** ${arg} —— LSM 探针插件（sdk/lsm-plugin.d.ts 有完整类型） */
/** @param {import('../../sdk/lsm-plugin.d.ts').LsmServiceContext} svc */
async function probe(svc) {
  // 返回 true = 健康。示例：探测服务 openUrl 或健康端口
  const port = svc.health && svc.health.port;
  if (!port) return false;
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(3500) });   // 直连 127.0.0.1 避免双栈延迟；3.5s 留出宿主往返余量（小于 5s 沙箱上限）
    return r.ok;
  } catch { return false; }
}
module.exports = { name: '${arg}', probe };
`);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    name: arg, version: '0.1.0', main: 'index.js',
    description: `${arg} health probe`,
  }, null, 2));
  const cliAbs = path.join(__dirname, 'lsm-plugin.js').replace(/\\/g, '/');
  const dirAbs = dir.replace(/\\/g, '/');
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${arg}\n\n1. 本地自测（任意目录可执行）：\`node "${cliAbs}" test "${dirAbs}"\`\n2. 签名发布：\`node "${path.join(__dirname, 'plugin-sign.js').replace(/\\/g, '/')}" "${dirAbs}/index.js" --name ${arg}\`\n3. 规范见仓库 docs/18-plugin-sdk.md（依赖默认本地 mock，自测无需外部服务）\n`);
  console.log(`[lsm-plugin] ✓ 模板已生成：${dir}`);
  process.exit(0);
} else if (cmd === 'test') {
  /* [B02/R1-B-08] 不再穿透到文件末尾无条件 fail */
  runTest(arg).catch(e => fail(String(e && e.message || e)));
} else if (cmd === 'sign') {
  const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'plugin-sign.js'), ...process.argv.slice(3)], { stdio: 'inherit' });
  process.exit(r.error ? 1 : (r.status ?? 1));   /* [B02/CA 48e02e] 信号终止/启动失败 status=null 时返回非零 */
} else {
  fail('用法：lsm-plugin init <name> | test <dir|file> | sign <file> [--…]');
}
