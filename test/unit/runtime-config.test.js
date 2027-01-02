/** N167 外部运行时配置（runtime-config.json）加载器与硬编码路径/网址外置守卫测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

test('runtime-config：JSON 文件存在且通过 schema 校验、加载器读取一致', () => {
  const p = path.join(ROOT, 'runtime-config.json');
  assert.ok(fs.existsSync(p), '根目录必须存在 runtime-config.json（且已纳入 build.files）');
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const lib = require('../../scripts/runtime-config-lib.js');
  const issues = lib.validateRuntimeConfig(raw);
  assert.deepEqual(issues, [], 'schema 校验问题: ' + issues.join('; '));
  const cfg = lib.loadRuntimeConfig({ configPath: p });
  assert.deepEqual(cfg.endpoints, raw.endpoints, '加载器读取 endpoints 与 JSON 原值一致');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.build.files.some(x => String(x).replace(/^\.\//, '') === 'runtime-config.json'), 'build.files 必须包含 runtime-config.json 以便打包后可用');
});

test('runtime-config：环境变量占位解析、本地覆盖深合并与原型污染防护、公开视图不含证书私有配置', () => {
  const lib = require('../../scripts/runtime-config-lib.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rtc-'));
  try {
    const cfgFile = path.join(tmp, 'runtime-config.json');
    const localFile = path.join(tmp, 'runtime-config.local.json');
    const baseRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime-config.json'), 'utf8'));
    baseRaw.endpoints.githubApiBaseUrl = '${MY_GH_API}/api/v3';
    fs.writeFileSync(cfgFile, JSON.stringify(baseRaw), 'utf8');
    fs.writeFileSync(localFile, JSON.stringify({
      endpoints: { ntfyDefaultBaseUrl: 'https://ntfy.internal.example' },
      update: { autoDownload: true },
      signing: { certificateFile: 'O:\\certs\\override.pfx' },
    }), 'utf8');

    const cfg = lib.loadRuntimeConfig({ configPath: cfgFile, localOverridePath: localFile, env: { MY_GH_API: 'https://git.corp.example' } });
    assert.equal(cfg.endpoints.githubApiBaseUrl, 'https://git.corp.example/api/v3', '支持 ${ENV} 占位符由环境变量替换');
    assert.equal(cfg.endpoints.ntfyDefaultBaseUrl, 'https://ntfy.internal.example', '本地覆盖文件可更新默认 URL 而不改主 JSON');
    assert.equal(cfg.update.autoDownload, true);
    assert.equal(cfg.signing.certificateFile, 'O:\\certs\\override.pfx');

    // 原型污染键忽略测试
    const merged = lib.deepMerge({ a: 1 }, JSON.parse('{"__proto__":{"polluted":true},"a":2}'));
    assert.equal(merged.a, 2);
    assert.equal({}.polluted, undefined, '不得发生原型污染');
    assert.equal({}.polluted, undefined);

    const pub = lib.publicRuntimeView(cfg);
    assert.equal(pub.signing, undefined, '公开前端视图绝不得暴露证书/密码文件路径 signing 段');
    assert.equal(pub.uiExamples.llmEndpoint || (pub.uiExamples && pub.endpoints.llmDefaultEndpoint), pub.endpoints.llmDefaultEndpoint || pub.uiExamples.llmEndpoint || undefined);
    assert.ok(pub.endpoints.llmDefaultEndpoint && pub.uiExamples, '公开视图含前端所需 endpoints 与 uiExamples');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('硬编码守卫：生产代码（非注释）不得再出现未外置的外部网址字面量或系统绝对路径字面量', () => {
  const scanRoots = [
    path.join(ROOT, 'scripts'),
    path.join(ROOT, 'src', 'js'),
  ];
  const files = [path.join(ROOT, 'main.js'), path.join(ROOT, 'preload.js')];
  for (const dir of scanRoots) {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (fs.statSync(p).isFile() && f.endsWith('.js')) files.push(p);
      else if (fs.statSync(p).isDirectory()) {
        for (const sub of fs.readdirSync(p)) {
          const sp = path.join(p, sub);
          if (fs.statSync(sp).isFile() && sub.endsWith('.js')) files.push(sp);
        }
      }
    }
  }

  // 允许保留的协议锚点/标准命名空间（非可配置外部服务地址）：
  // - http://x / https://x：URL 相对解析占位基地址；w3.org XML 命名空间；localhost/127.0.0.1 协议回环（127.0.0.1 默认端口已另有设置项）
  const allowedUrlSubstrings = ['w3.org/', '127.0.0.1', 'localhost', '://x', 'https://x'];
  const offenders = [];
  for (const file of files) {
    if (file.endsWith('runtime-config-lib.js')) continue;   // 加载器自身不含默认 URL，仅读取 JSON
    if (file.endsWith('license-texts-lib.js')) continue;   /* [N200 RA1 / AGENTS §3] 官方 Apache-2.0 法律原文内嵌地址属许可证固定文本而非运行时服务端点，不可经 runtime-config 改写 */
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/);
    let inBlockComment = false;
    for (let idx = 0; idx < lines.length; idx++) {
      let ln = lines[idx];
      // 粗略剥离块注释与行注释（生产代码字符串中注释极少且本守卫聚焦字面量行）
      const trimmed = ln.trim();
      if (inBlockComment) {
        if (trimmed.includes('*/')) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith('/*')) {
        if (!trimmed.includes('*/', 2)) inBlockComment = true;
        continue;
      }
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      // 注意：不做行内 // 截断以免把字符串中的 https:// 截断漏报；仅跳过整行注释（上方已处理）
      // 只匹配带具体域名或 IPv4 主机的完整外部网址；协议头与模板 host 拼接属动态拼接非固定网址
      const urlRe = /https?:\/\/(?:\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?::\d+)?(?:\/[A-Za-z0-9._~/?#\[\]@!$&'()*+,;=%-]*)?/g;
      for (const m of ln.match(urlRe) || []) {
        const u = m.replace(/['"`).,;]+$/, '');
        if (!allowedUrlSubstrings.some(allow => u.includes(allow))) {
          offenders.push(`${path.relative(ROOT, file)}:${idx + 1} 硬编码外部 URL: ${u}`);
        }
      }
      // 硬编码绝对路径字面量（C:\... 或 C:/... 或 /usr/... /opt/... /Applications/...）——占位示例也应在 JSON
      const absRe = /['"`](?:[A-Za-z]:\\(?:Users|Windows|Program Files)[^'"`]*|[A-Za-z]:\/(?:Users|Windows|Program Files)[^'"`]*|\/usr\/(?:local\/)?bin\/[^'"`]+|\/opt\/homebrew\/[^'"`]+|\/Applications\/[^'"`]+)['"`]/g;
      for (const m of ln.match(absRe) || []) {
        offenders.push(`${path.relative(ROOT, file)}:${idx + 1} 硬编码绝对路径: ${m}`);
      }
    }
  }
  assert.deepEqual(offenders, [], '发现未通过 runtime-config.json 加载的硬编码 URL/绝对路径：\n' + offenders.join('\n'));
});
