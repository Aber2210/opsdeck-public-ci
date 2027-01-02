#!/usr/bin/env node
'use strict';
/**
 * [N173] 纯净开源发布分支导出器（仅用于本地全量 master 分支生成孤立 release 分支，本文件自身不导出到 release）：
 *  1. JS 注释清理基于 acorn AST/token 流精确区间（非正则硬删），导出前后 token 签名 100% 等价、二次解析注释数 = 0；
 *  2. HTML / CSS 注释用引号与标签感知状态机清理，不触碰字符串字面量与第三方 vendor 代码；
 *  3. 文件集合由 AST 运行依赖闭包 + 必需静态资源决定，并通过严格白名单断言（无 docs/test/sdk/.github/tools/审计治理脚本/开发配置）；
 *  4. 输出独立重写的主流开源风格 README.md、官方 GPLv3 LICENSE，package.json version 默认取主仓 releaseVersion（初始 0.1.0）/ license=GPL-3.0-only，清除本机私有证书路径；
 *  5. 文件排序与 LF 换行规范化，两次导出逐字节可复现（SHA256 manifest 完全一致）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const acorn = require('acorn');

const DEFAULT_VERSION = '0.1.2';   /* [N211] 兜底版本同步当前 releaseVersion：buildReleaseFiles 优先取 package.json.releaseVersion（N206-A2 单源锁） */
const DEFAULT_LICENSE = 'GPL-3.0-only';
const README_REL = 'README.md';
const LICENSE_REL = 'LICENSE';
const NOTICES_REL = 'THIRD_PARTY_NOTICES.txt';   /* 白名单仅放行 README.md 一个 .md，第三方声明以 .txt 随树与安装包分发 */
const DEFAULT_RELEASE_OWNER = 'Aber2210';
const DEFAULT_RELEASE_REPO = 'deck-compass';   /* [N201] 孤立 release 只推此 Logo 名发布仓 main；私有全量仓 opsdeck 永不作为更新发布源 */

function toPosix(p) { return String(p).replace(/\\/g, '/'); }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function jsAstTokens(src) {
  const opts = { ecmaVersion: 'latest', allowReturnOutsideFunction: true };
  try {
    const ast = acorn.parse(src, Object.assign({ sourceType: 'module' }, opts));
    return { ast, sourceType: 'module' };
  } catch (_) {
    const ast = acorn.parse(src, Object.assign({ sourceType: 'script' }, opts));
    return { ast, sourceType: 'script' };
  }
}

/** 流式提取所有非 EOF token 的签名序列（证明删注释前后代码 token 完全未变） */
function tokensSignature(src) {
  const opts = { ecmaVersion: 'latest', allowReturnOutsideFunction: true };
  const mode = jsAstTokens(src).sourceType;
  const tok = acorn.tokenizer(src, Object.assign({ sourceType: mode }, opts));
  const parts = [];
  for (;;) {
    const t = tok.getToken();
    if (t.type.label === 'eof') break;
    // 用 token 原始源码切片作值签名：正则/字符串/模板 raw/数字逐字一致（避免 RegExp JSON.stringify 变 {}）
    parts.push(t.type.label + '=' + src.slice(t.start, t.end));
  }
  return parts.join('|');
}

/** 统计真实注释数量（解析器 onComment 精确回调，不碰字符串里的 //） */
function countComments(src) {
  let n = 0;
  acornParseWith(src, { onComment: () => { n++; } });
  return n;
}

function acornParseWith(src, extra) {
  const base = jsAstTokens(src).sourceType;
  return acorn.parse(src, { ecmaVersion: 'latest', sourceType: base, allowReturnOutsideFunction: true, ...extra });
}

/**
 * 基于 acorn token 间隙的注释剥离：token 字节原样复制，只清理 token 之间的注释区间与多余空行。
 * 不使用任何正则删除代码；清理后强制断言 token 签名完全相等且解析注释数为 0。
 */
function stripJsComments(src) {
  const comments = [];
  const tokens = [];
  acornParseWith(src, {
    onComment: (block, text, start, end) => comments.push({ start, end, block }),
    onToken: tokens,
  });
  let ci = 0;
  function plainGapBetween(gs, ge) {
    while (ci < comments.length && comments[ci].end <= gs) ci++;
    let cur = gs;
    let wsText = '';
    for (let k = ci; k < comments.length && comments[k].start < ge; k++) {
      const c = comments[k];
      if (c.start > cur) wsText += src.slice(cur, c.start);
      cur = Math.max(cur, c.end);
    }
    if (cur < ge) wsText += src.slice(cur, ge);
    // 判断原始间隙是否含注释（wsText 与 src 间隙长度不同即含注释，或另有非空白字符）
    const origLen = ge - gs;
    const hadComment = wsText.length !== origLen;
    if (!hadComment) return wsText;
    // 含注释间隙：保留非注释空白字符（含缩进），连续换行最多保留 2 个
    let outGap = '';
    let nlRun = 0;
    for (const ch of wsText) {
      if (ch === '\n') {
        nlRun++;
        if (nlRun <= 2) {
          // 纯空白间隙内去掉换行前的尾随空格（清除原行尾注释留下的对齐空格，token 内字符不受影响）
          while (outGap.endsWith(' ') || outGap.endsWith('\t')) outGap = outGap.slice(0, -1);
          outGap += '\n';
        }
      } else {
        nlRun = 0;
        if (ch === '\r') continue;
        outGap += ch;
      }
    }
    if (!outGap.includes('\n')) return ' ';
    return outGap;
  }

  const out = [];
  let prevEnd = 0;
  for (const t of tokens) {
    const ts = t.start, te = t.end;
    out.push(plainGapBetween(prevEnd, ts));
    out.push(src.slice(ts, te));
    prevEnd = te;
  }
  const tailGap = plainGapBetween(prevEnd, src.length);
  out.push(tailGap.includes('\n') ? '\n' : tailGap);
  let cleaned = out.join('');
  // 纯字符循环裁剪首行空白与尾部多余空行（不使用正则）
  while (cleaned.length && (cleaned[0] === ' ' || cleaned[0] === '\t' || cleaned[0] === '\r' || cleaned[0] === '\n')) cleaned = cleaned.slice(1);
  while (cleaned.endsWith('\n\n\n')) cleaned = cleaned.slice(0, -1);
  if (!cleaned.endsWith('\n')) cleaned += '\n';

  const sigBefore = tokensSignature(src);
  const sigAfter = tokensSignature(cleaned);
  if (sigBefore !== sigAfter) throw new Error('AST 注释清理后 token 签名发生变化，已中止导出！');
  const remain = countComments(cleaned);
  if (remain !== 0) throw new Error('AST 注释清理后仍存在 ' + remain + ' 条注释残留');
  return cleaned;
}

/** HTML 注释状态机清理（跳过标签属性引号字符串与 <script>/<style> 原始内容块） */
function stripHtmlComments(html) {
  let out = '';
  let i = 0;
  const n = html.length;
  while (i < n) {
    const ch = html[i];
    if (ch !== '<') { out += ch; i++; continue; }
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      if (end < 0) throw new Error('HTML 未闭合注释');
      i = end + 3;
      // 去掉注释后行尾紧跟的换行（若前面是行首空白则连同缩进去掉）
      while (out.endsWith(' ') || out.endsWith('\t')) out = out.slice(0, -1);
      if (out.endsWith('\n') && (i < n && html[i] === '\r' ? html.slice(i, i + 2) === '\r\n' : html[i] === '\n')) {
        if (html[i] === '\r') i += 2; else i += 1;
      }
      continue;
    }
    // 普通标签或 <!DOCTYPE>：扫描到 > 并跟踪引号（纯字符码判断，不用正则）
    const nc = html.charCodeAt(i + 1);
    if ((nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122) || html[i + 1] === '!' || html[i + 1] === '/' || html[i + 1] === '?') {
      const tagStart = i;
      i++;
      let quote = null;
      while (i < n) {
        const c = html[i];
        if (quote) { if (c === quote) quote = null; i++; continue; }
        if (c === "'" || c === '"') { quote = c; i++; continue; }
        if (c === '>') { i++; break; }
        i++;
      }
      const tagText = html.slice(tagStart, i);
      out += tagText;
      const lowerTag = tagText.toLowerCase();
      const mOpen = lowerTag.startsWith('<script') && (lowerTag.length === 7 || lowerTag[7] === '>' || lowerTag[7] === ' ' || lowerTag[7] === '\n' || lowerTag[7] === '\t' || lowerTag[7] === '\r');
      const mStyle = lowerTag.startsWith('<style') && (lowerTag.length === 6 || lowerTag[6] === '>' || lowerTag[6] === ' ' || lowerTag[6] === '\n' || lowerTag[6] === '\t' || lowerTag[6] === '\r');
      const isClose = tagText.startsWith('</');
      const isSelfClose = tagText.endsWith('/>');
      if (!isClose && mOpen && !isSelfClose) {
        const closeIdx = findRawClose(html, i, '</script>');
        const inner = html.slice(i, closeIdx);
        out += inner.trim() ? stripJsComments(inner) : inner;
        out += html.slice(closeIdx, closeIdx + '</script>'.length);
        i = closeIdx + '</script>'.length;
      } else if (!isClose && mStyle && !isSelfClose) {
        const closeIdx = findRawClose(html, i, '</style>');
        out += stripCssComments(html.slice(i, closeIdx));
        out += html.slice(closeIdx, closeIdx + '</style>'.length);
        i = closeIdx + '</style>'.length;
      }
      continue;
    }
    out += ch;
    i++;
  }
  if (hasMarkupCommentInText(out)) throw new Error('HTML 文本流仍存在未清理注释');
  return out;
}


/** 只在 HTML 非标签、非属性引号文本流中检测残留 <!-- 注释（忽略 title="..." 内合法的 <!-- 字符串） */
function hasMarkupCommentInText(h) {
  let i = 0;
  const n = h.length;
  while (i < n) {
    if (h[i] !== '<') { i++; continue; }
    if (h.startsWith('<!--', i)) return true;
    const nc = h.charCodeAt(i + 1);
    if ((nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122) || h[i + 1] === '!' || h[i + 1] === '/') {
      i++;
      let q = null;
      while (i < n) {
        const c = h[i];
        if (q) { if (c === q) q = null; i++; continue; }
        if (c === "'" || c === '"') { q = c; i++; continue; }
        if (c === '>') { i++; break; }
        i++;
      }
      continue;
    }
    i++;
  }
  return false;
}

function findRawClose(s, from, closeTag) {
  const idx = s.toLowerCase().indexOf(closeTag.toLowerCase(), from);
  if (idx < 0) throw new Error('未找到闭合标签 ' + closeTag);
  return idx;
}

/** CSS 注释状态机清理（跳过字符串字面量，含 url(http://...) 不混淆） */
function stripCssComments(css) {
  let out = '';
  let i = 0;
  const n = css.length;
  while (i < n) {
    const c = css[i];
    if (c === "'" || c === '"') {
      const q = c;
      out += c; i++;
      while (i < n) {
        const ch = css[i];
        out += ch; i++;
        if (ch === '\\' && i < n) { out += css[i]; i++; continue; }
        if (ch === q) break;
      }
      continue;
    }
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) throw new Error('CSS 未闭合注释');
      i = end + 2;
      out += ' ';
      continue;
    }
    out += c; i++;
  }
  return out;
}

/** 用 AST 提取 require / import / import() 字面量依赖与字符串字面量（供子进程脚本与资源引用发现） */
function extractAstRefs(src) {
  const { ast } = jsAstTokens(src);
  const deps = [];
  const strings = [];
  function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'CallExpression' && n.callee && n.callee.type === 'Identifier' && n.callee.name === 'require') {
      if (n.arguments && n.arguments[0] && n.arguments[0].type === 'Literal' && typeof n.arguments[0].value === 'string') deps.push(n.arguments[0].value);
    }
    if (n.type === 'ImportDeclaration' && n.source && typeof n.source.value === 'string') deps.push(n.source.value);
    if (n.type === 'ImportExpression' && n.source && n.source.type === 'Literal' && typeof n.source.value === 'string') deps.push(n.source.value);
    if (n.type === 'Literal' && typeof n.value === 'string') strings.push(n.value);
    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'loc') continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v.type === 'string') walk(v);
    }
  }
  walk(ast);
  return { deps, strings };
}

function resolveLocalFile(rootDir, fromRel, spec) {
  if (!spec || !spec.startsWith('.')) return null;
  const base = path.resolve(rootDir, path.dirname(fromRel), spec);
  const candidates = [base, base + '.js', base + '.mjs', base + '.json', path.join(base, 'index.js')];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return toPosix(path.relative(rootDir, c));
  }
  return null;
}

function buildReleasePackageJson(rootPkg, version, license) {
  const pkg = JSON.parse(JSON.stringify(rootPkg));
  pkg.name = 'opsdeck';
  pkg.version = version;
  delete pkg.releaseVersion;   /* [N206] 导出包仅保留标准 version 字段 */
  pkg.license = license;
  pkg.description = 'A portable desktop cockpit for managing, launching and monitoring local development services.';
  pkg.main = 'main.js';
  pkg.author = '';
  pkg.scripts = {
    start: 'electron .',
    pack: 'electron-builder --dir',
    dist: 'electron-builder --win zip',
    'dist:nsis': 'electron-builder --win nsis',   /* [N208-B7/M-P1-20] CLI --win nsis 覆盖 config zip target，不依赖未导出的 pack-target.js */
  };
  pkg.devDependencies = {
    electron: (pkg.devDependencies && pkg.devDependencies.electron) || '^45.0.0',
    'electron-builder': (pkg.devDependencies && pkg.devDependencies['electron-builder']) || '^26.0.0',
  };
  pkg.build = JSON.parse(JSON.stringify(pkg.build || {}));
  delete pkg.build.publish;
  delete pkg.build.postdist;
  pkg.build.files = [
    'main.js', 'preload.js', 'scripts/**/*', 'src/**/*',
    'lsm-schema.json', 'deprecations.json', 'runtime-config.json',
    LICENSE_REL, NOTICES_REL,   /* [N201] 覆盖默认打包列表时显式纳入 GPLv3 LICENSE 与第三方声明 */
  ];
  if (!pkg.build.directories) pkg.build.directories = { output: 'release' };
  return pkg;
}

function sanitizeRuntimeConfig(rootRc) {
  const rc = JSON.parse(JSON.stringify(rootRc));
  /* [N201] 导出 release 包的更新源强制锁定为孤立 release 推送的对外发布仓，防本地配置把导出包指回私有全量仓 opsdeck */
  rc.update = Object.assign({}, rc.update || {}, { owner: DEFAULT_RELEASE_OWNER, repo: DEFAULT_RELEASE_REPO });
  if (rc.signing) {
    rc.signing = {
      enabled: false,
      certificateFile: '',
      passwordEnv: (rc.signing.passwordEnv || 'CSC_KEY_PASSWORD'),
      passwordFile: '',
      digestAlgorithm: (rc.signing.digestAlgorithm || 'sha256'),
      rfc3161TimestampServer: '',
    };
  }
  return rc;
}

/** 计算运行闭包与全部导出文件内容（内存 Map: relPosix -> Buffer，全部确定性构造） */
function buildReleaseFiles(repoRoot, opts = {}) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const version = opts.version || rootPkg.releaseVersion || DEFAULT_VERSION;
  const license = opts.license || DEFAULT_LICENSE;
  const files = new Map();

  // 1. 运行 JS 模块与 JSON 依赖闭包
  const included = new Map();   // relPosix -> 'js' | 'json'
  const queue = ['main.js', 'preload.js'];
  const staticFiles = new Set([
    'lsm-schema.json', 'deprecations.json', 'runtime-config.json',
    'src/js/i18n-strings.json',
  ]);

  const htmlAbs = path.join(repoRoot, 'src', 'index.html');
  const htmlRaw = fs.readFileSync(htmlAbs, 'utf8');
  const scriptSrcRe = /<script[^>]+src=["']([^"']+)["'][^>]*>/g;
  let sm;
  while ((sm = scriptSrcRe.exec(htmlRaw))) {
    const u = sm[1].replace(/^\.\//, '');
    if (u.startsWith('http')) continue;
    const rel = toPosix(path.relative(repoRoot, path.resolve(path.join(repoRoot, 'src'), u)));
    if (fs.existsSync(path.join(repoRoot, rel))) queue.push(rel);
  }
  const linkHrefRe = /<link[^>]+href=["']([^"']+)["'][^>]*>/g;
  while ((sm = linkHrefRe.exec(htmlRaw))) {
    const u = sm[1].replace(/^\.\//, '');
    if (u.startsWith('http')) continue;
    const rel = toPosix(path.relative(repoRoot, path.resolve(path.join(repoRoot, 'src'), u)));
    if (fs.existsSync(path.join(repoRoot, rel))) staticFiles.add(rel);
  }

  const brandDir = path.join(repoRoot, 'src', 'assets', 'brand');
  for (const fn of fs.readdirSync(brandDir).sort()) {
    staticFiles.add('src/assets/brand/' + fn);
  }

  const seenExtraLit = new Set();
  while (queue.length) {
    const rel = toPosix(path.normalize(queue.shift()));
    if (included.has(rel)) continue;
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) throw new Error('闭包引用文件不存在：' + rel);
    if (rel.endsWith('.json')) { included.set(rel, 'json'); continue; }
    included.set(rel, 'js');
    const { deps, strings } = extractAstRefs(fs.readFileSync(abs, 'utf8'));
    for (const d of deps) {
      const r = resolveLocalFile(repoRoot, rel, d);
      if (r) queue.push(r);
    }
    // 运行期通过字符串路径 spawn 的子进程脚本 / worker / 配置文件引用
    for (const s of strings) {
      if (s.length >= 120 || /\s/.test(s)) continue;
      if (!s.endsWith('.js') && !s.endsWith('.json')) continue;
      const clean = s.replace(/^\.\//, '').replace(/^\.\.\//, '');
      const cands = [
        path.resolve(repoRoot, path.dirname(rel), s),
        path.resolve(repoRoot, clean),
        path.resolve(repoRoot, 'scripts', path.basename(s)),
        path.resolve(repoRoot, 'src', clean.replace(/^src\//, '')),
      ];
      for (const c of cands) {
        const cr = toPosix(path.relative(repoRoot, c));
        if (!cr.startsWith('scripts/') && !cr.startsWith('src/')) continue;
        if (fs.existsSync(c) && fs.statSync(c).isFile() && !seenExtraLit.has(cr)) {
          seenExtraLit.add(cr);
          queue.push(cr);
        }
      }
    }
  }

  for (const [rel] of [...included.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const abs = path.join(repoRoot, rel);
    if (rel.startsWith('src/vendor/')) {
      // 第三方依赖库原样保留（不删其内部代码与许可证信息）
      files.set(rel, fs.readFileSync(abs));
    } else if (rel.endsWith('.json')) {
      const obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
      files.set(rel, Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8'));
    } else {
      const clean = stripJsComments(fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n'));
      files.set(rel, Buffer.from(clean, 'utf8'));
    }
  }

  // HTML、CSS 与静态品牌/图标/JSON 资源
  files.set('src/index.html', Buffer.from(stripHtmlComments(htmlRaw.replace(/\r\n/g, '\n')), 'utf8'));
  for (const rel of [...staticFiles].sort()) {
    if (files.has(rel)) continue;
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) throw new Error('静态资源缺失：' + rel);
    if (rel.endsWith('.css')) {
      files.set(rel, Buffer.from(stripCssComments(fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n')), 'utf8'));
    } else if (rel.endsWith('.json')) {
      const obj = rel === 'runtime-config.json'
        ? sanitizeRuntimeConfig(JSON.parse(fs.readFileSync(abs, 'utf8')))
        : JSON.parse(fs.readFileSync(abs, 'utf8'));
      files.set(rel, Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8'));
    } else {
      files.set(rel, fs.readFileSync(abs));
    }
  }

  // package.json / GPLv3 LICENSE / 全新开源 README
  const relPkg = buildReleasePackageJson(rootPkg, version, license);
  files.set('package.json', Buffer.from(JSON.stringify(relPkg, null, 2) + '\n', 'utf8'));

  const licenseText = opts.licenseText || fs.readFileSync(path.join(repoRoot, 'tools', 'licenses', 'GPL-3.0.txt'), 'utf8');
  files.set(LICENSE_REL, Buffer.from(licenseText.replace(/\r\n/g, '\n').replace(/\n*$/, '\n'), 'utf8'));
  /* [N201] 第三方许可与版权声明随孤立 release 树与安装包分发（由 master 已校验确定性的 .md 转纯文本 .txt） */
  const noticesMd = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const noticesTxt = noticesMd.replace(/\r\n/g, '\n').replace(/^#{1,6}\s+/gm, '').replace(/\*\*/g, '').replace(/^```(?:text)?$/gm, '---').replace(/\n{3,}/g, '\n\n');
  files.set(NOTICES_REL, Buffer.from(noticesTxt, 'utf8'));
  const rootRcForUrl = JSON.parse(fs.readFileSync(path.join(repoRoot, 'runtime-config.json'), 'utf8'));
  files.set(README_REL, Buffer.from(buildOpenSourceReadme(version, { webBaseUrl: (rootRcForUrl.endpoints || {}).githubWebBaseUrl }), 'utf8'));

  assertReleaseTree(files, repoRoot, { version, license });
  return new Map([...files.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

/** 严格发布白名单与闭包/语法/隐私硬校验（任何不满足立即抛错中止，绝不产出可疑分支） */
function assertReleaseTree(files, repoRoot, opts) {
  const version = opts.version || DEFAULT_VERSION;
  const license = opts.license || DEFAULT_LICENSE;
  const allowedTopFiles = new Set(['main.js', 'preload.js', 'package.json', LICENSE_REL, NOTICES_REL, README_REL, 'runtime-config.json', 'lsm-schema.json', 'deprecations.json']);
  const forbiddenSubstr = ['D:\\Agent', 'D:/Agent', 'D:\\\\Agent', 'D:\\Code\\local', 'C:\\Users\\Admin', 'PLAYBOOK-code-audit-tpir', '32-remediation-ledger'];

  for (const [rel, buf] of files) {
    if (rel.includes('\\') || rel.startsWith('/') || rel.includes('..')) throw new Error('非法发布相对路径：' + rel);
    const top = rel.split('/')[0];
    const isTopFile = !rel.includes('/');
    if (isTopFile) {
      if (!allowedTopFiles.has(rel)) throw new Error('非白名单顶层文件混入发布集：' + rel);
    } else if (top !== 'scripts' && top !== 'src') {
      throw new Error('非白名单顶层目录混入发布集：' + top + '（文件 ' + rel + '）');
    }
    if (/\.(md|markdown|mdx)$/i.test(rel) && rel !== README_REL) {
      throw new Error('除开源 README.md 外不得包含任何 Markdown 文档：' + rel);
    }
    if (rel.includes('export-release') || /\.(test|spec)\.[cm]?js$/.test(rel)) {
      throw new Error('开发/测试/导出工具文件混入发布集：' + rel);
    }
    const text = (rel.endsWith('.png') || rel.endsWith('.ico')) ? '' : buf.toString('utf8');
    for (const bad of forbiddenSubstr) {
      if (text.includes(bad)) throw new Error(`发布文件 ${rel} 含本机私有路径或内部标识：${bad}`);
    }
  }

  // package.json 版本与许可证硬断言
  const pkg = JSON.parse(files.get('package.json').toString('utf8'));
  if (pkg.version !== version || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(String(pkg.version))) throw new Error('发布版本号必须为合法 x.y.z 且与目标版本一致（主号不限 1，支持同步升版）：' + pkg.version);
  if (pkg.license !== license || pkg.license !== 'GPL-3.0-only') throw new Error('发布许可证必须为 GPL-3.0-only：' + pkg.license);
  if (pkg.build && pkg.build.publish) throw new Error('发布 package.json 不得包含指向旧私有仓的 publish 配置');
  if (pkg.scripts && (pkg.scripts.test || pkg.scripts.lint || pkg.scripts.postinstall || pkg.scripts.e2e)) {
    throw new Error('发布 package.json 残留开发/测试脚本钩子');
  }
  for (const reqF of [LICENSE_REL, NOTICES_REL]) {
    if (!pkg.build || !Array.isArray(pkg.build.files) || !pkg.build.files.includes(reqF)) throw new Error('发布打包列表缺少许可/声明文件：' + reqF);
  }

  /* [N201] 导出 runtime-config 更新源必须为对外发布仓 deck-compass（不可回指私有全量仓 opsdeck） */
  const relRc = JSON.parse(files.get('runtime-config.json').toString('utf8'));
  if (!relRc.update || relRc.update.owner !== DEFAULT_RELEASE_OWNER || relRc.update.repo !== DEFAULT_RELEASE_REPO) {
    throw new Error('导出 runtime-config 更新源非对外发布仓 ' + DEFAULT_RELEASE_OWNER + '/' + DEFAULT_RELEASE_REPO);
  }
  const noticesBuf = files.get(NOTICES_REL);
  if (!noticesBuf || !noticesBuf.toString('utf8').includes('BSD-3-Clause') || noticesBuf.toString('utf8').length < 2000) {
    throw new Error('第三方许可声明缺失或不完整');
  }

  // GPLv3 许可证全文完整性
  const lic = files.get(LICENSE_REL).toString('utf8');
  if (!lic.includes('GNU GENERAL PUBLIC LICENSE') || !lic.includes('Version 3, 29 June 2007') || !lic.includes('END OF TERMS AND CONDITIONS') || lic.length < 30000) {
    throw new Error('LICENSE 非完整官方 GPLv3 许可证文本');
  }

  // 开源 README 存在且不含内部代号/私有路径/坏文档链接
  const readme = files.get(README_REL).toString('utf8');
  if (!readme.includes('<h1 align="center">OpsDeck</h1>') || !readme.includes('GPLv3') || !readme.includes('## ✨ Features')) throw new Error('开源 README.md 结构或许可说明缺失');

  // 所有导出自有 JS 语法有效（二次 acorn 解析）、相对依赖 100% 闭环解析到导出集内、注释数为 0
  const relSet = new Set(files.keys());
  for (const [rel, buf] of files) {
    if (!rel.endsWith('.js') || rel.startsWith('src/vendor/')) continue;
    const src = buf.toString('utf8');
    if (countComments(src) !== 0) throw new Error('导出 JS 存在未清理注释：' + rel);
    const { deps } = extractAstRefs(src);
    for (const d of deps) {
      if (!d.startsWith('.')) continue;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), d));
      const cands = [base, base + '.js', base + '.mjs', base + '.json', base + '/index.js'];
      if (!cands.some(c => relSet.has(c))) throw new Error(`导出文件 ${rel} 的依赖 ${d} 在发布集中断链`);
    }
  }
}

/** 主流开源项目风格英文 README（面向外部用户与贡献者，不含内部开发/审计/台账内容） */
function buildOpenSourceReadme(version, opts = {}) {
  const releaseOwnerRepo = DEFAULT_RELEASE_OWNER + '/' + DEFAULT_RELEASE_REPO;
  const ghWeb = String(opts.webBaseUrl || '').replace(/\/+$/, '');   /* 域名取自 runtime-config.json endpoints.githubWebBaseUrl，不写死外部网址 */
  return [
    '<p align="center">',
    '  <img src="./src/assets/brand/logo-mark.svg" alt="OpsDeck logo" width="112" height="112" />',
    '</p>',
    '',
    '<h1 align="center">OpsDeck</h1>',
    '',
    '<p align="center"><strong>Your local services, one cockpit.</strong> A fast, portable desktop app to manage, launch, and monitor local development services.</p>',
    '',
    `<p align="center"><strong>v${version}</strong> &nbsp;·&nbsp; GPLv3 License &nbsp;·&nbsp; Windows 10/11 &nbsp;·&nbsp; Electron</p>`,
    '',
    '---',
    '',
    'OpsDeck gives your local projects a single home. Instead of juggling a dozen terminal windows and remembering which port each app uses, you get a clean dashboard to organize services, start or stop them individually or together, watch live logs, and inspect failures right where they happen.',
    '',
    `Current release: **v${version}** · License: **GNU General Public License v3.0**`,
    '',
    '## ✨ Features',
    '',
    '- **Visual service management** — Grid or list views, live status badges, full-text search, tag and status filters, pinning, and drag-and-drop import.',
    '- **One-click orchestration** — Launch or stop a single service or your entire stack, with dependency-aware startup, cycle detection, and health checks.',
    '- **Integrated terminals & live logs** — Embedded PTY terminals with ANSI colors or external shells (PowerShell, CMD, Git Bash, Windows Terminal), plus real-time log streaming and filtering.',
    '- **Smart project detection** — Automatically recognize Node.js, Python, Go, Java, .NET, and Docker projects and match the right run command.',
    '- **Built-in update center** — Non-intrusive `Update` badge with release notes, progress and background downloads, SHA-256 integrity verification, and one-click restart-to-update. Right-click the system tray icon and choose **Check for updates** anytime.',
    '- **Portable first, installer optional** — Ships as a zero-install portable archive that runs anywhere, with optional Windows installer builds.',
    '- **Workspace & configuration tools** — Profiles, workspaces, settings import/export, encrypted vault for secrets, alerts, and notifications.',
    '- **Clean externalized configuration** — Endpoints, shell paths, and update repository settings are loaded from `runtime-config.json` rather than hard-coded in source.',
    '',
    '## 📦 Download & Install',
    '',
    '### Portable (Recommended)',
    '',
    ghWeb ? `Official release packages and \`SHA256SUMS\` are published on GitHub Releases (${releaseOwnerRepo}): ${ghWeb}/${releaseOwnerRepo}/releases` : `Official release packages and \`SHA256SUMS\` are published on GitHub Releases of the dedicated release repository (${releaseOwnerRepo}).`,
    '',
    '1. Download the Windows portable `.zip` archive for your release.',
    '2. Extract it to any folder (for example `C:\\Apps\\OpsDeck`).',
    '3. Double-click `OpsDeck.exe` to start. No installation or administrator privileges required.',
    '',
    'On portable zip builds, your application data and settings are stored by default in the `data` subfolder of the program folder (`<program folder>/data`, next to `OpsDeck.exe`), so moving the folder moves your data too. NSIS installs use the OS user-data directory by default. You can change or reset the data location anytime in **Settings** → Data directory (takes effect after app restart); a lightweight pointer file (`data-location.json`) stays in the OS default user-data directory.',
    '',
    '### NSIS Installer (`.exe`) and Data Retention',
    '',
    'Release packages on GitHub Releases ship in two forms: a Windows NSIS installer (`OpsDeck-<version>-win-x64.exe` or similarly named `.exe`) and a portable `.zip` archive. Choose the portable `.zip` for zero-install runs or the NSIS `.exe` if you prefer Start Menu shortcuts and an installed application.',
    '',
    '- For NSIS installs, the default user-data directory on Windows is `%APPDATA%\\OpsDeck` (the OS user-data directory, rather than `<program folder>/data`).',
    '- Uninstalling the NSIS package **keeps** your user data by default (`deleteAppDataOnUninstall: false`): uninstallation preserves `%APPDATA%\\OpsDeck` so settings and service definitions survive reinstall. To remove data completely, delete `%APPDATA%\\OpsDeck` manually after uninstalling.',
    '- If you previously chose a custom data location in **Settings → Data directory**, files in that custom directory are also **not** deleted on uninstall; the OS default user-data directory only keeps a lightweight `data-location.json` pointer recording where your data lives.',
    '',
    '### Verifying SHA256SUMS and Windows SmartScreen',
    '',
    'Builds produced without a trusted code-signing certificate are **unsigned** (unless a code-signing certificate has been configured for the release build). On Windows 10/11, running an unsigned `.exe` installer may trigger Microsoft SmartScreen showing **"Windows protected your PC"**.',
    '',
    'Before running an installer, verify its SHA-256 checksum against `SHA256SUMS` on the GitHub Releases page:',
    '',
    '- PowerShell: `Get-FileHash .\\<downloaded-file> -Algorithm SHA256` (or `certutil -hashfile <downloaded-file> SHA256`) and compare the hash with the matching entry in `SHA256SUMS`.',
    '- Linux/macOS: run `sha256sum -c SHA256SUMS` next to the downloaded files.',
    '',
    'Only after the hash matches, click **More info → Run anyway** on the SmartScreen prompt. **Do not disable SmartScreen globally** to bypass the warning.',
    '',
    '### Source Checkout',
    '',
    'This branch contains the clean, self-contained application source:',
    '',
    '```bash',
    'npm install',
    'npm start',
    '```',
    '',
    'Requirements: **Node.js 22+** and **npm**. `node-pty` is used for embedded interactive terminals; on Windows its prebuilt binary is installed automatically for supported Node/Electron combinations.',
    '',
    '## 🚀 Quick Start',
    '',
    '1. **Add services** — Drag a project folder into the window, or click **Add service** to configure a command manually.',
    '2. **Start working** — Click **Start** on a service card to run it embedded (with live logs) or in an external terminal.',
    '3. **Monitor** — Open the bottom log panel to tail output, search errors, or inspect running processes.',
    '4. **Update** — When a new release is available, an `Update` button appears next to the app name in the top-left corner. Click it to review release notes, download, and restart into the new version.',
    '',
    '## ⚙️ Configuration',
    '',
    'Most external URLs, terminal path candidates, and update behavior live in `runtime-config.json` at the application root:',
    '',
    '- `endpoints`: external API and service base URLs.',
    '- `shells`: candidate executable paths for PowerShell, CMD, Git Bash, and other terminals.',
    '- `update`: GitHub `owner` and `repo` used to check for new releases, asset matching, timeouts, and startup auto-check behavior.',
    '- `signing`: optional code-signing settings used only when building release artifacts (disabled by default).',
    '',
    'To override settings locally without editing the bundled file, create `runtime-config.local.json` in your user-data directory with the same partial JSON structure. Environment variable placeholders such as `${MY_API_URL}` are resolved automatically at load time.',
    '',
    '## 🛠️ Building Packages',
    '',
    '```bash',
    'npm run pack    # unpacked directory build',
    'npm run dist   # Windows portable .zip package',
    'npm run dist:nsis   # Windows NSIS installer (.exe)',
    '```',
    '',
    '## 🔐 Privacy & Security',
    '',
    '- Runs locally by default; your service list, logs, and settings stay on your machine.',
    '- Outbound network requests (such as update checks) can be audited and configured; private-network requests require explicit opt-in.',
    '- Secrets in the vault are encrypted at rest, and tokens/passwords are redacted from logs.',
    '',
    '### Update Checks, Outbound Requests and Private-Repo PAT',
    '',
    'On startup, OpsDeck waits about **15 seconds** (`autoCheckDelayMs: 15000`) and then performs one **read-only** GitHub Releases latest-version check (`autoCheckOnStart: true`). Auto-download is disabled by default (`autoDownload: false`): downloading an update or restarting into a new version always requires your confirmation in the Update dialog / update center.',
    '',
    'Because the public-facing release repository `Aber2210/deck-compass` is currently **private**, anonymous GitHub API checks or downloads return **HTTP 404** while the repository is private (expected behavior, not app corruption). To enable update checks from a private `deck-compass`:',
    '',
    '- In **Settings → Update**, paste a fine-grained **read-only PAT** (Personal Access Token) with only `Contents: Read` permission on `Aber2210/deck-compass` into the GitHub token field (`update.ghToken`). The token field supports vault reference syntax `${SECRET:vault-key-name}` so the plaintext PAT is not written into config files.',
    '- Alternatively, set `update.autoCheckOnStart` to `false` in `runtime-config.json` to turn off the startup check.',
    '',
    'If `deck-compass` becomes public in the future, anonymous read-only checks work without a token.',
    '',
    '### Reporting Security Vulnerabilities',
    '',
    ghWeb ? `Security policy and advisories page: ${ghWeb}/${releaseOwnerRepo}/security` : `Security policy and advisories page: GitHub repository ${releaseOwnerRepo} (Security tab; domain configured in runtime-config.json endpoints.githubWebBaseUrl)`,
    ghWeb ? `Private vulnerability report form (GitHub Private Vulnerability Reporting, PVR): ${ghWeb}/${releaseOwnerRepo}/security/advisories/new` : `Private vulnerability report form (GitHub Private Vulnerability Reporting, PVR): GitHub repository ${releaseOwnerRepo} (Security -> Advisories -> Report a vulnerability)`,
    '',
    'The private advisory form is available **only when `deck-compass` is public and GitHub Private Vulnerability Reporting (PVR) is enabled**. While `deck-compass` is private (or if PVR is not enabled yet), these links may return **HTTP 404**. If the link returns 404, **do not paste vulnerability details, proof-of-concept exploits, or sensitive configuration in a public issue**. Only when the repository is public may you open a public issue titled `[security-contact]` (with **no technical details**) asking the maintainers to provide a private channel.',
    '',
    'Maintainer response targets: acknowledge within **72 hours** and coordinate disclosure within **90 days** (these are best-effort targets, not a commercial SLA).',
    '',
    '## 📄 License',
    '',
    'OpsDeck is free software: you can redistribute it and/or modify it under the terms of the **GNU General Public License as published by the Free Software Foundation, version 3** (GPLv3).',
    '',
    `The source code corresponding to release binaries is the exported source tree of this repository (${releaseOwnerRepo}) at the matching release tag (for example \`v${version}\`, see **Source Checkout** above). While this repository is private, that corresponding source is available only to users who have access to this repository.`,
    '',
    'This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the [`LICENSE`](./LICENSE) file for the full license text.',
    '',
    'Third-party components (including xterm.js, node-forge under the BSD-3-Clause election, and SQLite WASM) remain under their own licenses. Full copyright and license notices are bundled in [`THIRD_PARTY_NOTICES.txt`](./THIRD_PARTY_NOTICES.txt).',
    '',
  ].join('\n');
}

/** 校验导出目录安全性：不得为系统根/过短路径、不得等于或包含仓库根目录、也不得写入仓库内部子目录污染源码（UC-003） */
function assertSafeOutDir(outDir, rootAbs) {
  const resolved = path.resolve(outDir);
  const rootParsed = path.parse(resolved);
  if (resolved === rootParsed.root || resolved.length < 8) throw new Error('拒绝写入不安全的目标目录：' + resolved);
  const isInsideOrSelf = rel => rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
  /* outDir 等于或是 root 的祖先：从 outDir 到 root 的相对路径是直接子路径（'' 或 'child/...'） */
  if (isInsideOrSelf(path.relative(resolved, rootAbs))) {
    throw new Error('导出目录不能等于或包含仓库根目录：' + resolved);
  }
  /* outDir 是 root 内部子目录：拒绝以免污染源码仓库 */
  if (isInsideOrSelf(path.relative(rootAbs, resolved))) {
    throw new Error('导出目录不能位于仓库根目录内部（避免污染源码目录）：' + resolved);
  }
  return resolved;
}

/** 将内存发布集写入目标目录（校验目标路径安全，写入前清理该输出目录） */
function writeReleaseTree(files, outDir, repoRoot) {
  const resolved = path.resolve(outDir);
  const rootAbs = path.resolve(repoRoot || path.resolve(__dirname, '..'));
  assertSafeOutDir(resolved, rootAbs);
  if (fs.existsSync(resolved)) fs.rmSync(resolved, { recursive: true, force: true });
  fs.mkdirSync(resolved, { recursive: true });
  const manifest = {};
  for (const [rel, buf] of files) {
    const dest = path.join(resolved, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    manifest[rel] = sha256(buf);
  }
  return manifest;
}

function exportRelease({ repoRoot, outDir, version, license = DEFAULT_LICENSE } = {}) {
  const root = path.resolve(repoRoot || path.resolve(__dirname, '..'));
  if (outDir) assertSafeOutDir(outDir, root);   /* [UC-003] 必须先于 buildReleaseFiles 与任何 rmSync/write 校验祖先包含关系 */
  const files = buildReleaseFiles(root, version ? { version, license } : { license });
  if (outDir) {
    const manifest = writeReleaseTree(files, outDir, root);
    return { outDir: path.resolve(outDir), count: files.size, files: [...files.keys()], manifest };
  }
  return { count: files.size, files: [...files.keys()], buffers: files };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 ? args[outIdx + 1] : null;
  const verIdx = args.indexOf('--version');
  const versionOpt = verIdx >= 0 ? args[verIdx + 1] : undefined;
  if (!outDir) {
    console.error('用法：node scripts/export-release.js --out <外部目标目录> [--version <x.y.z>]');
    process.exit(2);
  }
  try {
    const r = exportRelease({ outDir, version: versionOpt });
    const exportedVer = JSON.parse(fs.readFileSync(path.join(r.outDir, 'package.json'), 'utf8')).version;
    console.log(`[export-release] 导出完成：${r.count} 个文件 -> ${r.outDir}（version=${exportedVer}, license=GPL-3.0-only）`);
  } catch (e) {
    console.error('[export-release] 导出失败：' + (e && e.message || e));
    process.exit(1);
  }
}

module.exports = {
  stripJsComments,
  stripHtmlComments,
  stripCssComments,
  tokensSignature,
  countComments,
  extractAstRefs,
  buildReleaseFiles,
  assertReleaseTree,
  writeReleaseTree,
  buildOpenSourceReadme,
  buildReleasePackageJson,
  sanitizeRuntimeConfig,
  exportRelease,
  DEFAULT_VERSION,
  DEFAULT_LICENSE,
};
