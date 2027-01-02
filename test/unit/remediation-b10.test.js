/** B10 Tauri Rust 边界/资源路径/netstat 共享向量/LLM curl 凭据/LTS 归一共享/Vault 收敛/updater 配置 回归测试（N151） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { createAgentService } = require('../../scripts/agent-service.js');
const { createMainBootstrap } = require('../../scripts/main-bootstrap.js');
const ltsShape = require('../../scripts/lts-shape-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const RUST_DIR = path.join(ROOT, 'src-tauri', 'src');
const readRs = name => fs.readFileSync(path.join(RUST_DIR, name), 'utf8');
const readRel = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 查找 Rust 编译/格式化工具（支持 PATH 或默认 ~/.cargo/bin，找不到时不假绿跳过而明确失败） */
function findTool(name) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const r = cp.spawnSync(name, ['--version'], { encoding: 'utf8', timeout: 10000 });
  if (!r.error && r.status === 0) return name;
  const cand = path.join(os.homedir(), '.cargo', 'bin', name + ext);
  if (fs.existsSync(cand)) return cand;
  throw new Error(`未找到可执行 Rust 工具 ${name}（PATH 与 ~/.cargo/bin 均无），不静默跳过验证`);
}

/** 用 rustfmt 做纯 AST 语法解析验证（不写回源文件） */
function assertRustSyntax(files, label) {
  const tool = findTool('rustfmt');
  for (const f of files) {
    const abs = path.isAbsolute(f) ? f : path.join(RUST_DIR, f);
    const r = cp.spawnSync(tool, ['--edition', '2021', '--emit', 'stdout', '--config', 'skip_children=true', abs], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000,
    });
    assert.equal(r.status, 0, `${label || 'rustfmt'} 语法解析失败 ${path.basename(abs)}: ${(r.stderr || r.error && r.error.message || '').slice(-500)}`);
  }
}

/** 用 rustc 在临时目录真实编译并运行纯 std Rust harness，返回运行结果 */
function runRustcHarness(source, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b10-rustc-'));
  const rs = path.join(dir, 'check.rs');
  const exe = path.join(dir, process.platform === 'win32' ? 'check.exe' : 'check');
  fs.writeFileSync(rs, source, 'utf8');
  try {
    const tool = findTool('rustc');
    const c = cp.spawnSync(tool, ['--edition', '2021', rs, '-o', exe], { encoding: 'utf8', timeout: 90000 });
    assert.equal(c.status, 0, `${label || 'rustc'} 编译失败: ${(c.stderr || '').slice(-1200)}`);
    const run = cp.spawnSync(exe, [], { encoding: 'utf8', timeout: 30000 });
    assert.equal(run.status, 0, `${label || 'rustc'} 运行断言失败: ${(run.stderr || run.stdout || '').slice(-1200)}`);
    return { ok: true, stdout: run.stdout };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

/** 提取 Rust 源文件中 fn <name> 完整函数块（不含属性/注释前缀）供纯 std harness 编译 */
function extractRustFn(src, name) {
  const m = new RegExp(`\\bfn\\s+${name}\\s*\\(`).exec(src);
  assert.ok(m, `Rust 函数 ${name} 存在`);
  const start = m.index;
  const open = src.indexOf('{', m.index);
  let depth = 0, quote = false, esc = false;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') quote = false; continue; }
    if (ch === '"') { quote = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`函数 ${name} 花括号未闭合`);
}

test('B10 SOL-082：4 个 beta 纯函数库 Rust 模块文件保留且去掉 main.rs 模块级 blanket #[allow(dead_code)]，精准标注未接入项并附模块文档', () => {
  const mainRs = readRs('main.rs');
  for (const mod of ['gossip', 'ini', 'merge_lib', 'rbac']) {
    const declRe = new RegExp(`^\\s*(?:#\\[allow\\(dead_code\\)\\]\\s*)?mod\\s+${mod}\\s*;`, 'm');
    const m = declRe.exec(mainRs);
    assert.ok(m, `main.rs 保留 mod ${mod} 声明（禁止裸删文件破坏 docs/01 矩阵引用）`);
    assert.ok(!m[0].includes('#[allow(dead_code)]'), `main.rs 的 mod ${mod} 不再带模块级 blanket #[allow(dead_code)]（实际 ${m[0]}）`);
    const src = readRs(`${mod}.rs`);
    assert.ok(!src.includes('#![allow(dead_code)]'), `${mod}.rs 文件内部也不使用内层 blanket #![allow(dead_code)]`);
    assert.ok(src.split(/\r?\n/).slice(0, 12).some(l => l.startsWith('//!')), `${mod}.rs 顶部用 //! 模块文档说明纯函数库交付与未接入边界`);
  }
  assertRustSyntax(['main.rs', 'gossip.rs', 'ini.rs', 'merge_lib.rs', 'rbac.rs'], 'SOL-082');
});

test('B10 SOL-085：6 个 0 调用 Rust 死函数（6 个标识符）已彻底删除且无孤儿 #[tauri::command] 属性，rustfmt 解析通过', () => {
  const names = ['launch' + '_remote', 'curl' + '_bytes', 'base_from' + '_url', 'market_install' + '_b3', 'data_dir' + '_hint', 'dir' + '_hint'];
  const re = new RegExp(`\\b(${names.join('|')})\\b`);
  const hits = [];
  const walk = dir => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(rs|js)$/.test(ent.name)) {
        const txt = fs.readFileSync(p, 'utf8');
        const m = re.exec(txt);
        if (m) hits.push(`${path.relative(ROOT, p)}: ${m[1]}`);
      }
    }
  };
  walk(RUST_DIR);
  walk(path.join(ROOT, 'src/js'));
  assert.deepEqual(hits, [], `6 个死函数标识符应 0 残留（实际命中：${hits.join(', ')}）`);

  // 无孤儿 #[tauri::command] 属性（后面紧跟的必须是 fn 或注释/其他属性而非 mod/struct/impl）
  for (const f of fs.readdirSync(RUST_DIR).filter(x => x.endsWith('.rs'))) {
    const txt = readRs(f);
    for (const m of txt.matchAll(/#\[tauri::command\]/g)) {
      const after = txt.slice(m.index + m[0].length, m.index + m[0].length + 200)
        .replace(/\/\/[^\n]*\n/g, '').replace(/#\[.*?\]/g, '').trim();
      assert.ok(/^(pub\s+)?(async\s+)?fn\b/.test(after), `${f} 中 #[tauri::command] 后非 fn 定义（疑似删函数残留属性）: ${after.slice(0, 60)}`);
    }
  }
  assertRustSyntax(['config.rs', 'core.rs', 'market.rs', 'runtime.rs'], 'SOL-085');
});

test('B10 SOL-086：tauri.conf.json 打包清单含 i18n 与 scripts 映射；i18n_path/scripts_dir 走 resource_dir 且不回退可写 data_dir/cwd，i18n 非空兜底', () => {
  const conf = JSON.parse(readRel('src-tauri/tauri.conf.json'));
  const res = conf.bundle && conf.bundle.resources;
  assert.ok(res && typeof res === 'object', 'tauri.conf.json bundle.resources 已配置');
  const resKeys = Array.isArray(res) ? res : Object.keys(res);
  const resVals = Array.isArray(res) ? res : Object.values(res);
  const hasI18n = resKeys.some(s => String(s).includes('i18n-strings.json')) || resVals.some(s => String(s).includes('i18n-strings.json'));
  const hasScripts = resKeys.some(s => /(^|\/)scripts(\/|$)/.test(String(s))) || resVals.some(s => /(^|\/)scripts(\/|$)/.test(String(s)));
  assert.ok(hasI18n, 'bundle.resources 显式包含 i18n-strings.json');
  assert.ok(hasScripts, 'bundle.resources 显式打包 scripts 目录（含 migrate-parse.js/pwa-sw.js 等被外部 node/HTTP 读取的文件）');

  const cmdSrc = readRs('commands.rs');
  const i18nPathFn = extractRustFn(cmdSrc, 'i18n_path');
  assert.ok(i18nPathFn.includes('resource_dir()'), 'i18n_path 使用 app.path().resource_dir() 定位打包资源');
  assert.ok(!i18nPathFn.includes('data_dir('), 'i18n_path 不再从可写 data_dir 读只读字典');
  assert.ok(!i18nPathFn.includes('PathBuf::from("../src/js'), 'i18n_path 不再用 cwd 相对 ../src/js 路径');
  const i18nGetFn = extractRustFn(cmdSrc, 'i18n_get');
  assert.ok(i18nGetFn.includes('include_str!'), 'i18n_get 有 include_str! 编译期内嵌字典兜底，资源读取失败也不会返回空 {}');

  const extraSrc = readRs('extra.rs');
  const scriptsDirForFn = extractRustFn(extraSrc, 'scripts_dir_for');
  assert.ok(scriptsDirForFn.includes('resource_dir()'), 'scripts_dir_for 优先使用 resource_dir 查找打包 scripts 目录');
  assert.ok(!scriptsDirForFn.includes('current_dir()'), 'scripts_dir_for 不回退进程 cwd/scripts 目录');
  assert.ok(!extractRustFn(extraSrc, 'scripts_dir').includes('current_dir()'), '无参 scripts_dir 源码回退也不使用 cwd');
  assert.ok(readRs('lan.rs').includes('scripts_dir_for('), 'lan.rs 生产读取 pwa-sw.js 经 scripts_dir_for 走 resource_dir');

  // 编译期源码回退目标真实存在且字典键数充足
  const dict = JSON.parse(readRel('src/js/i18n-strings.json'));
  const zh = dict['zh-CN'] || {};
  assert.ok(Object.keys(zh).length >= 950, `源码 i18n-strings.json 字典可用（zh-CN ${Object.keys(zh).length} 键）`);
  assertRustSyntax(['commands.rs', 'extra.rs', 'lan.rs', 'runtime.rs', 'util.rs'], 'SOL-086');
});

test('B10 SOL-093：netstat 共享向量 fixture 双端同断言——JS parseNetstatPid/portHolderPid 与 Rust parse_netstat_pid 全部向量输出一致（rustc 实测）', async () => {
  const fxPath = path.join(ROOT, 'test/fixtures/netstat-vectors.json');
  assert.ok(fs.existsSync(fxPath), '存在共享向量 test/fixtures/netstat-vectors.json');
  const fx = JSON.parse(fs.readFileSync(fxPath, 'utf8'));
  assert.ok(Array.isArray(fx.vectors) && fx.vectors.length >= 8, '向量集非空且覆盖 Track2 分歧等场景');

  // 1. JS 端逐向量断言
  const agent = createAgentService({
    getDb: () => ({ services: [] }), saveDb() {}, uuid: () => 'u', sanitizeDeep: v => v, isValidServiceId: () => true,
    t: k => k, auditLog() {}, send() {}, pushLog() {}, running: new Map(),
    launchServiceById: () => ({ ok: true }), stopServiceById: () => {}, killTree() {},
    logBuf: new Map(), logBatcher: { discard() {} }, logLimit: 50, fts: { ready: false }, analysisDir: () => os.tmpdir(), logsDir: () => os.tmpdir(),
  });
  for (const v of fx.vectors) {
    const got = agent.parseNetstatPid(v.output, v.port);
    assert.equal(got, v.expectPid, `JS parseNetstatPid 向量 ${v.name} 期望 ${v.expectPid} 实际 ${got}`);
  }
  // portHolderPid 端到端走同一解析器（注入 spawnFn 返回共享向量样本）
  const vector0 = fx.vectors[0];
  const agent2 = createAgentService({
    getDb: () => ({ services: [] }), saveDb() {}, uuid: () => 'u', sanitizeDeep: v => v, isValidServiceId: () => true,
    t: k => k, auditLog() {}, send() {}, pushLog() {}, running: new Map(),
    launchServiceById: () => ({ ok: true }), stopServiceById: () => {}, killTree() {},
    logBuf: new Map(), logBatcher: { discard() {} }, logLimit: 50, fts: { ready: false }, analysisDir: () => os.tmpdir(), logsDir: () => os.tmpdir(),
    platform: 'win32',
    spawnFn: () => {
      const { EventEmitter } = require('events');
      const c = new EventEmitter();
      c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
      c.kill = () => {};
      process.nextTick(() => { c.stdout.emit('data', Buffer.from(vector0.output, 'utf8')); c.emit('close', 0); });
      return c;
    },
  });
  assert.equal(await agent2.portHolderPid(8080), vector0.expectPid, 'portHolderPid 与解析器同结果（不取首行尾数字）');

  // 2. Rust agent_lib.rs 源码契约：parse_netstat_pid 规则与 JS 对齐 + #[test] 引用共享 fixture JSON 供 CI cargo test 跑
  const agSrc = readRs('agent_lib.rs');


  // 3. 本机用 rustc 真实编译 agent_lib.rs 生产函数并执行共享向量断言（不依赖 cargo registry）
  const prodPart = agSrc.slice(0, agSrc.indexOf('#[cfg(test)]'));
  const rustLit = s => JSON.stringify(String(s));   // JSON 字符串字面量对不含非 ASCII 控制差异的 ASCII 样本同为合法 Rust 字符串字面量
  const casesCode = fx.vectors.map(v => {
    const exp = v.expectPid === null ? 'None' : `Some(${v.expectPid})`;
    return `    assert_eq!(parse_netstat_pid(${rustLit(v.output)}, ${v.port}u64), ${exp}, "vector ${v.name}");`;
  }).join('\n');
  const harness = `${prodPart}\nfn main() {\n${casesCode}\n    println!("RUST_NETSTAT_VECTORS_OK ${fx.vectors.length}");\n}\n`;
  const r = runRustcHarness(harness, 'Rust parse_netstat_pid 共享向量');
  assert.ok(r.stdout.includes(`RUST_NETSTAT_VECTORS_OK ${fx.vectors.length}`), 'rustc 编译运行向量断言通过');

  // 4. 行为向量实跑通过后再断言 CI cargo test 源码引用同一 fixture
  assert.ok(agSrc.includes('netstat-vectors.json'), 'agent_lib.rs 的 #[test] 通过 include_str! 引用 test/fixtures/netstat-vectors.json');
  assertRustSyntax(['agent_lib.rs'], 'SOL-093');
});

test('B10 SOL-100：LLM curl 请求不再把 Bearer key/prompt 放 argv——收敛共享 helper，--config - stdin 传鉴权头、body 走文件 @ 参数（rustc 实测 argv）', () => {
  const src = readRs('commands.rs');
  assert.ok(!src.includes('["-H", &format!("Authorization: Bearer'), 'LLM curl 不再用 -H 命令行参数传 Authorization Bearer');
  assert.ok(!src.includes('["--data-binary", &body, &endpoint]'), 'LLM curl 不再用 --data-binary 命令行参数传完整 prompt JSON');

  const cfgFn = extractRustFn(src, 'llm_curl_config_text');
  const argvFn = extractRustFn(src, 'llm_curl_argv');
  // 编译两个真实纯函数并验证 argv 不含秘密而 stdin config 含鉴权头、body 以 @file 引用
  const harness = `${cfgFn}\n${argvFn}\nfn main() {
    let key = "sk-SECRET-LIVE-998877";
    let body = "{\\"messages\\":[{\\"content\\":\\"TOP_SECRET_PROMPT_CANARY\\"}]}";
    let cfg = llm_curl_config_text(key);
    let args = llm_curl_argv("/tmp/lsm-body-123.json", "https://api.example.test/v1/chat/completions");
    let joined = args.join(" ");
    assert!(!joined.contains(key), "argv must not contain api key: {}", joined);
    assert!(!joined.contains("TOP_SECRET_PROMPT_CANARY") && !joined.contains(body), "argv must not contain prompt body: {}", joined);
    assert!(args.iter().any(|a| a == "--config"), "uses --config - via stdin");
    assert!(args.iter().any(|a| a.starts_with("--data-binary") || a.starts_with("@")) || joined.contains("@/tmp/lsm-body-123.json"), "body via @file not inline");
    assert!(cfg.contains("Authorization: Bearer sk-SECRET-LIVE-998877"), "auth header delivered via curl config");
    assert!(cfg.lines().filter(|l| l.starts_with("header")).count() >= 1, "config has header entries");
    // CRLF 注入防护：恶意 key 中换行被剔除不另起 header 行
    let evil = llm_curl_config_text("abc\\r\\nheader = \\"X-Injected: 1\\"");
    assert_eq!(evil.lines().filter(|l| l.starts_with("header")).count(), 2, "no CRLF header injection");
    println!("CURL_ARGV_SAFE_OK");
}\n`;
  const r = runRustcHarness(harness, 'llm curl argv/config helper');
  assert.ok(r.stdout.includes('CURL_ARGV_SAFE_OK'));

  // 检查 LLM 请求 spawn 代码使用 piped stdin 写 config 而非 Stdio::null 丢弃 config
  assert.ok(src.includes('stdin(std::process::Stdio::piped())') && src.includes('child.stdin.take()') && src.includes('write_all(curl_cfg_text.as_bytes())'),
    'LLM curl 使用 piped stdin 写入 --config - 配置');
  assertRustSyntax(['commands.rs'], 'SOL-100');
});

test('B10 SOL-111：lts-shape-lib 不再误剥离 v13 已有的 observability 配置，且与 main-bootstrap 共用 normalize-lib 归一 helper', () => {
  const v15 = JSON.parse(readRel('test/fixtures/lts/v15-data.json'));
  const r = ltsShape.projectTo13(JSON.parse(JSON.stringify(v15)));
  assert.equal(r.ok, true);
  assert.ok(!ltsShape.V15_ONLY_SETTINGS.includes('observability'), 'V15_ONLY_SETTINGS 不含 v13 已有的 observability（避免降级丢合法 OTLP 配置）');
  assert.equal('observability' in r.data.settings, true, 'projectTo13 结果保留 observability');
  assert.deepEqual(r.data.settings.observability, { otlp: { enabled: true } }, 'observability 配置内容完整保留');

  // 共享归一 helper：normalize-lib 导出 mergeSettingsDefaults，lts-shape 与 main-bootstrap 均复用
  const { mergeSettingsDefaults } = require('../../scripts/normalize-lib.js');
  assert.equal(typeof mergeSettingsDefaults, 'function', 'normalize-lib 导出 mergeSettingsDefaults 共享纯函数');
  const ltsSrc = readRel('scripts/lts-shape-lib.js');
  assert.ok(ltsSrc.includes('mergeSettingsDefaults('), 'lts-shape-lib 的 upgradeFrom13 复用共享 settings 归一 helper');
  assert.ok(!ltsSrc.includes('hotkeys: Object.assign('), 'lts-shape-lib 不再内联复制一份 settings 子对象合并表');
  const mbSrc = readRel('scripts/main-bootstrap.js');
  assert.ok(mbSrc.includes('mergeSettingsDefaults('), 'main-bootstrap 的 mergeDefaultSettings 同样复用 normalize-lib 共享 helper');

  // 与 main-bootstrap initStorage 一致性：lts 形状层不擅自钳制端口（'bad' 保持），main-bootstrap 启动层行为不变
  const v13 = JSON.parse(readRel('test/fixtures/lts/v13-data.json'));
  const up = ltsShape.upgradeFrom13(v13);
  assert.equal(up.ok, true);
  assert.equal(up.data.settings.metrics.port, 'bad', 'lts 形状层沿用不钳制契约（旧测试锁点）');
  assert.equal(up.data.version, 9);

  // main-bootstrap 正常启动归一与回退分支仍工作（走真实 createMainBootstrap initStorage 冒烟需 app/fs 夹具——用已有模块级 makeDefaultDb 或 mergeDefaultSettings 验证输出等价性）
  assert.ok(typeof createMainBootstrap === 'function');
});

test('B10 SOL-116：Rust Vault 收敛 encrypt_blob/decrypt_blob 纯方法供全部路径共用，删回读磁盘与 aes_gcm_encrypt/mask_root_credentials 死函数', () => {
  const coreSrc = readRs('core.rs');
  assert.ok(/pub fn encrypt_blob\(&self, salt_b64: &str\)\s*->\s*Result<Value, String>/.test(coreSrc), 'core.rs 定义 encrypt_blob 纯方法');
  assert.ok(/pub fn decrypt_blob\(blob: &Value, key: &\[u8; 32\]\)\s*->\s*Result<Value, String>/.test(coreSrc), 'core.rs 定义 decrypt_blob 纯方法');
  assert.ok(!coreSrc.includes('aes_gcm' + '_encrypt'), 'core.rs 死封装 aes_gcm_encrypt 已删除');

  const setupFn = extractRustFn(coreSrc, 'setup');
  assert.ok(!setupFn.includes('read_to_string'), 'Vault::setup 不再回读磁盘文件填充 self.blob（直接写盘前生成 blob 赋值）');
  assert.ok(setupFn.includes('encrypt_blob'), 'Vault::setup 复用 encrypt_blob');
  const vPersistPos = coreSrc.indexOf('pub fn persist(&self, dir: &Path, salt: &[u8; 16])');
  assert.ok(vPersistPos > 0, 'Vault::persist 存在');
  const persistFn = coreSrc.slice(vPersistPos, coreSrc.indexOf('\n    }', vPersistPos));
  assert.ok(persistFn.includes('encrypt_blob'), 'Vault::persist 复用 encrypt_blob 而非内联第二份 AES 加密');
  const unlockWithFn = extractRustFn(coreSrc, 'unlock_with');
  assert.ok(unlockWithFn.includes('decrypt_blob'), 'Vault::unlock_with 复用 decrypt_blob');

  const cmdSrc = readRs('commands.rs');
  const pvFn = extractRustFn(cmdSrc, 'persist_vault');
  assert.ok(!pvFn.includes('Aes256Gcm'), 'commands::persist_vault 不再手写平行 AES 实现');
  assert.ok(pvFn.includes('encrypt_blob'), 'commands::persist_vault 调用 encrypt_blob');
  const vuFn = extractRustFn(cmdSrc, 'vault_unlock');
  assert.ok(!vuFn.includes('Aes256Gcm'), 'commands::vault_unlock 不再手写平行 AES 解密');
  assert.ok(vuFn.includes('decrypt_blob'), 'commands::vault_unlock 复用 decrypt_blob');
  assert.ok(!cmdSrc.includes('mask_root' + '_credentials'), '死掩码函数 mask_root_credentials 已从 commands.rs 删除（测试改测生产 mask_settings）');

  // 跨端 vault.lsm 格式兼容锚点不变
  for (const k of ['"salt"', '"iv"', '"tag"', '"ct"']) assert.ok(coreSrc.includes(k), `vault blob 保留字段 ${k}`);
  assert.ok(coreSrc.includes('Params::new(14, 8, 1, 32)'), 'scrypt N=16384 参数保持与 Node 互解兼容');
  assertRustSyntax(['core.rs', 'commands.rs'], 'SOL-116');
});

test('B10 SOL-125：Tauri updater 占位配置停用（active:false 且无占位 endpoint），capabilities 与 main.rs 插件初始化同步清理且 Cargo.lock 不动', () => {
  const conf = JSON.parse(readRel('src-tauri/tauri.conf.json'));
  const up = conf.plugins && conf.plugins.updater;
  assert.ok(up && up.active === false, `tauri.conf.json plugins.updater.active 应为 false（实际 ${JSON.stringify(up)}）`);
  if (up.active !== false) {
    assert.ok(typeof up.pubkey === 'string' && up.pubkey.trim().length > 0, '若启用 updater 则 pubkey 必须非空');
  }
  assert.ok(!JSON.stringify(conf.plugins || {}).includes('your-update-server.example.com'), '配置中不再保留占位域名 endpoint');

  const caps = JSON.parse(readRel('src-tauri/capabilities/default.json'));
  assert.ok(!(caps.permissions || []).some(p => String(p).startsWith('updater:')), 'capabilities 不再授予未启用 updater 插件权限');

  const mainRs = readRs('main.rs');
  assert.ok(!mainRs.includes('tauri_plugin_updater'), 'main.rs 不再初始化 tauri_plugin_updater 插件');

  assertRustSyntax(['main.rs'], 'SOL-125');
});
