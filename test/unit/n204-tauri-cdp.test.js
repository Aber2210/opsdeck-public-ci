/** N204 GitHub Actions e2e-tauri 实跑发现：wry 覆盖 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 导致 CDP 端口未开 + CDP 测试取证不足契约测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

test('N204-CDP1 build_window 显式把 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 合并默认禁用项后传给 additional_browser_args', () => {
  const rs = fs.readFileSync(path.join(ROOT, 'src-tauri', 'src', 'runtime.rs'), 'utf8');
  assert.ok(rs.includes('fn webview2_additional_browser_args('), '须有纯函数 webview2_additional_browser_args 便于单测合并语义');
  assert.ok(rs.includes('--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection'), '合并时必须保留 wry 默认禁用项（wry 文档明示覆盖默认参数需自行补齐）');
  const start = rs.indexOf('fn build_window(');
  assert.ok(start >= 0);
  const end = rs.indexOf('\n}\n', start);
  const body = rs.slice(start, end);
  assert.ok(body.includes('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS') && body.includes('webview2_additional_browser_args('), 'build_window 须读取环境变量并调用纯函数计算');
  assert.ok(body.includes('.additional_browser_args('), 'build_window 必须把合并参数传给 wry/tao .additional_browser_args(...)（仅设环境变量会被 wry 默认非空参数覆盖）');
});

test('N204-CDP2 tauri-runtime-cdp.test.js 捕获子进程输出/退出状态且在 CDP 未就绪时输出诊断上下文，冷启动预算充足', () => {
  const src = fs.readFileSync(path.join(ROOT, 'test', 'e2e', 'tauri-runtime-cdp.test.js'), 'utf8');
  assert.ok(src.includes("stdio: ['ignore', 'pipe', 'pipe']"), '不得再用 stdio ignore 吞掉 lsm.exe 启动错误/panic 输出');
  assert.ok(src.includes('stderrTail') && src.includes('stdoutTail'), 'CDP 未就绪断言信息须携带 stderrTail/stdoutTail 诊断上下文');
  assert.ok(/for \(let i = 0; i < (\d+); i\+\+\)\s*\{\s*await sleep\(400\)/.test(src), 'CDP 就绪轮询须为 400ms 间隔的显式循环');
  const m = /for \(let i = 0; i < (\d+); i\+\+\)\s*\{\s*await sleep\(400\)/.exec(src);
  assert.ok(Number(m[1]) * 400 >= 30000, '冷启动 WebView2 在 CI 上可能超过 10s，CDP 就绪窗口须 ≥30s（不放宽任何功能断言，只放宽窗口等待）');
});

test('N204-CDP3 .setup 启动后台绑定本地服务避免慢通配 listen 阻塞主窗口，LAN E2E 有界轮询就绪不放宽断言', () => {
  const mainRs = require('fs').readFileSync(require('path').join(ROOT, 'src-tauri', 'src', 'main.rs'), 'utf8');
  const si = mainRs.indexOf('.setup(|app| {');
  const ei = mainRs.indexOf('.invoke_handler(', si);
  assert.ok(si >= 0 && ei > si);
  const setupBody = mainRs.slice(si, ei);
  assert.ok(!setupBody.includes('\n            lan::restart(app.handle());'), '严禁在主线程 .setup 同步执行 lan::restart 绑定 0.0.0.0（listen 慢可达数十秒，卡住建窗）');
  assert.ok(/thread::spawn\(move \|\| \{[\s\S]{0,120}lan::restart\(/.test(setupBody), 'LAN 服务须在独立后台线程启动');
  assert.ok(/thread::spawn\(move \|\| \{[\s\S]{0,120}runtime::restart_api\(/.test(setupBody), 'REST API 须在后台线程启动且不排在慢 LAN 绑定之后');
  assert.ok(setupBody.includes('create_main_window(app.handle())'), '主窗口仍在 .setup 创建');

  const e2e = require('fs').readFileSync(require('path').join(ROOT, 'test', 'e2e', 'tauri-runtime-cdp.test.js'), 'utf8');
  assert.ok(/for \(let i = 0; i < \d+; i\+\+\)[\s\S]{0,360}api\/status[\s\S]{0,260}assert\.equal\(lanOk\.code, 200/.test(e2e), 'LAN 200 断言前须有有界轮询等待服务就绪（保留精确 200 断言）');
  assert.ok(e2e.includes("assert.equal(lanBad.code, 403"), '错误令牌 403 断言保持不变');
});
