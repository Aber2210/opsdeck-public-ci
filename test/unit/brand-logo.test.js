/** [N172] 全新品牌 Logo 资源与多端图标一致性测试：
 *  口号/定位「OpsDeck · 本地服务驾驶舱」；杜绝左上角、弹窗、托盘、窗口、打包、Tauri 六处图标互不一致。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createShellService } = require('../../scripts/shell-service.js');

const ROOT = path.join(__dirname, '..', '..');
const BRAND = path.join(ROOT, 'src', 'assets', 'brand');
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const read = p => fs.readFileSync(path.join(ROOT, p));

function readPngInfo(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.readUInt32BE(0), 0x89504e47, file + ' 非 PNG 魔数');
  let off = 8, width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (off + 8 <= b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString('ascii', off + 4, off + 8);
    const data = b.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    off += 12 + len;
    if (type === 'IEND') break;
  }
  assert.equal(bitDepth, 8, '期望 8bit PNG');
  assert.equal(colorType, 6, '期望 RGBA(6) 带透明通道 PNG');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, height * (width * 4 + 1), 'IDAT 解压字节长度须严格符合 RGBA 扫描线尺寸（完整无截断）');
  return { width, height, buf: b, raw };
}

test('N172 品牌 SVG 矢量稿：合法 viewBox、原创几何元素、无脚本与外部资源依赖', () => {
  const p = path.join(BRAND, 'logo-mark.svg');
  assert.ok(fs.existsSync(p), '缺少 src/assets/brand/logo-mark.svg');
  const s = fs.readFileSync(p, 'utf8');
  assert.ok(s.includes('<svg') && s.includes('viewBox="0 0 1024 1024"'));
  assert.ok(!/<script/i.test(s) && !/href=["']https?:/i.test(s), 'SVG 内禁止脚本或外部链接引用');
  assert.ok(s.includes('linearGradient'), '含品牌渐变定义');
  assert.ok((s.match(/<(polygon|path)\b/g) || []).length >= 3, '含罗盘针与驾驶舱弧几何图形');
});

test('N172 多尺寸 PNG 与多尺寸 ICO：尺寸、RGBA 完整性全部合规，非纯色占位图', () => {
  const sizes = { 'tray-16.png': 16, 'tray-24.png': 24, 'tray-32.png': 32, 'icon-64.png': 64, 'icon-256.png': 256, 'icon-512.png': 512, 'icon-1024.png': 1024 };
  for (const [name, dim] of Object.entries(sizes)) {
    const info = readPngInfo(path.join(BRAND, name));
    assert.equal(info.width, dim, name + ' 宽度');
    assert.equal(info.height, dim, name + ' 高度');
    // 采样扫描线像素：统计出现的不同 RGB 组合（忽略 alpha）证明非单色块
    const stride = dim * 4 + 1;
    const colors = new Set();
    for (let y = 0; y < dim; y++) {
      const row = info.raw.subarray(y * stride + 1, (y + 1) * stride);
      for (let x = 0; x < dim; x += 1) colors.add(`${row[x * 4]},${row[x * 4 + 1]},${row[x * 4 + 2]}`);
      if (colors.size > 40) break;
    }
    assert.ok(colors.size > 12, `${name} 仅 ${colors.size} 种颜色，疑似单色/低质占位图（新 Logo 应含渐变与多色几何）`);
  }
  const ico = fs.readFileSync(path.join(BRAND, 'icon.ico'));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1, 'ICO 类型须为 1');
  assert.ok(ico.readUInt16LE(4) >= 5, 'icon.ico 应包含至少 5 个尺寸条目');
});

test('N172 打包与 Tauri 图标与品牌主资源同源一致（消除蓝方块与下载箭头旧图标）', () => {
  const brandIcoSha = sha256(read('src/assets/brand/icon.ico'));
  const bPng = readPngInfo(path.join(ROOT, 'build', 'icon.png'));
  assert.equal(bPng.width, 1024);
  assert.equal(sha256(bPng.buf), sha256(read('src/assets/brand/icon-1024.png')), 'build/icon.png 须与品牌 1024 PNG 同源');
  assert.equal(sha256(read('build/icon.ico')), brandIcoSha, 'build/icon.ico 与品牌 ico 同源');

  const tPng = readPngInfo(path.join(ROOT, 'src-tauri', 'icons', 'icon.png'));
  assert.equal(tPng.width, 512);
  assert.equal(sha256(tPng.buf), sha256(read('src/assets/brand/icon-512.png')), 'Tauri icon.png 须为品牌 512 PNG');
  assert.equal(sha256(read('src-tauri/icons/icon.ico')), brandIcoSha, 'Tauri icon.ico 与品牌 ico 同源');

  const pkg = JSON.parse(read('package.json').toString('utf8'));
  assert.equal(pkg.build.win.target.join(','), 'zip', 'win.target 仍为 zip');
  assert.ok(String(pkg.build.win.icon || '').includes('src/assets/brand/') && fs.existsSync(path.join(ROOT, pkg.build.win.icon)), 'win.icon 指向品牌 ico 文件');
});

/* ---------------- 托盘与窗口 mock 环境 ---------------- */
function mkShellHarness() {
  const calls = { trays: [], windows: [] };
  class FakeTray {
    constructor(icon) { this.icon = icon; this.tooltip = ''; this.menu = null; this.destroyed = false; calls.trays.push(this); }
    setToolTip(v) { this.tooltip = v; }
    setContextMenu(m) { this.menu = m; }
    on(ev, fn) { this.handlers = Object.assign(this.handlers || {}, { [ev]: fn }); }
    destroy() { this.destroyed = true; }
  }
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts; calls.windows.push(this);
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
    }
    loadFile() {}
    isVisible() { return true; }
    isFocused() { return true; }
    show() {}
    hide() {}
    focus() {}
    isDestroyed() { return false; }
  }
  const nativeImage = {
    createFromBuffer: (buf, opts) => ({ buf, opts }),
    createFromPath: (p) => ({ path: p, buf: fs.readFileSync(p) }),
  };
  const app = { quit() {}, setLoginItemSettings() {}, getName: () => 'OpsDeck', on() {} };
  const db = { settings: { hotkeys: {}, minimizeToTray: false }, services: [] };
  const svc = createShellService({
    getDb: () => db, t: k => k, app, BrowserWindow: FakeBrowserWindow, Tray: FakeTray,
    Menu: { buildFromTemplate: tpl => ({ template: tpl }) }, nativeImage,
    globalShortcut: { unregisterAll() {}, register: () => true }, dialog: { showMessageBox: async () => ({ response: 0 }) },
    appDir: ROOT, windows: new Set(), getFocusWindow: () => null, setFocusWindow: () => {},
    writeCrash: async () => {}, startAllRunning() {}, stopAllRunning() {}, launchServiceById() {},
    sleep: async () => {}, isQuitting: () => true,
  });
  return { svc, calls };
}

test('N172 系统托盘（状态栏）与窗口图标使用品牌 PNG，不再与旧纯色块或彼此脱节', () => {
  const { svc, calls } = mkShellHarness();
  svc.buildTray();
  assert.equal(calls.trays.length, 1);
  const trayBuf = calls.trays[0].icon.buf;
  assert.ok(Buffer.isBuffer(trayBuf) && trayBuf.length > 0, '托盘 icon 含 PNG 字节');
  assert.equal(sha256(trayBuf), sha256(read('src/assets/brand/tray-16.png')), '托盘图标必须等于品牌 tray-16.png（非 makePngIcon 蓝方块）');

  svc.createWindow('');
  assert.equal(calls.windows.length, 1);
  const winBuf = calls.windows[0].opts.icon.buf;
  assert.ok(Buffer.isBuffer(winBuf) && winBuf.length > 0, '窗口 icon 为 PNG 字节');
  assert.equal(sha256(winBuf), sha256(read('src/assets/brand/tray-32.png')), '窗口/顶栏任务栏图标必须等于品牌 32px 图标（与托盘同源系列）');
});

test('N172 左上角 HTML/CSS 与更新弹窗品牌位统一引用同一 logo-mark.svg', () => {
  const html = read('src/index.html').toString('utf8');
  assert.ok(html.includes('./assets/brand/logo-mark.svg'), 'index.html 品牌区应引用 ./assets/brand/logo-mark.svg');
  const m = /<div class="brand-logo[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(html);
  assert.ok(m && !m[1].includes('⚡'), '.brand-logo 内不得继续裸放 emoji ⚡');

  const css = read('src/css/style.css').toString('utf8');
  const cm = /\.brand-logo\s*\{([^}]*)\}/.exec(css);
  assert.ok(cm && !cm[1].includes('linear-gradient(135deg,var(--accent)'), '.brand-logo 不再使用旧紫蓝渐变方块底色');

  const ucSrc = read('src/js/components/updateCenter.js').toString('utf8');
  assert.ok(ucSrc.includes('./assets/brand/logo-mark.svg'), '更新弹窗 uc-brand-tile 必须引用同一个 logo-mark.svg');
});
