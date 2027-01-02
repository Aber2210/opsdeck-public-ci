/** N162 跨端更新 SHA256 一致性与更新完成提示契约测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rsSrc = () => fs.readFileSync(path.join(ROOT, 'src-tauri', 'src', 'extra.rs'), 'utf8');

function extractFn(src, signature) {
  const i = src.indexOf(signature);
  assert.ok(i >= 0, 'missing signature: ' + signature);
  const open = src.indexOf('{', i);
  let d = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') d++;
    else if (src[j] === '}') { d--; if (d === 0) return src.slice(i, j + 1); }
  }
  throw new Error('unbalanced braces for ' + signature);
}

test('N162 Rust Tauri 更新下载具备与 JS 同构的 SHA256 清单强校验且先验后落盘', () => {
  const src = rsSrc();
  assert.ok(src.includes('fn expected_sha_from_sums_text('), '须有纯 std 清单哈希解析函数 expected_sha_from_sums_text');
  assert.ok(src.includes('fn is_checksum_asset_name('), '须有清单资产名识别函数 is_checksum_asset_name');
  const body = extractFn(src, 'pub fn update_gh_download_inner(');
  assert.ok(body.includes('expected_sha_from_sums_text('), 'update_gh_download_inner 必须解析 SHA256 清单');
  assert.ok(body.includes('util::sha256_hex('), 'update_gh_download_inner 必须计算下载文件 sha256');
  const idxHash = body.indexOf('util::sha256_hex(');
  const idxRename = body.indexOf('std::fs::rename(');
  assert.ok(idxHash >= 0 && idxRename > idxHash, '必须先完成 sha256 计算与比对通过后再 rename 到正式目标路径（禁止直接写目标路径）');
  assert.ok(body.includes('update.downloadRejected'), '校验失败须记录拒绝审计');
  assert.ok(body.includes('sha256Verified'), '成功返回与状态事件须带 sha256Verified 字段');
  assert.ok(body.includes('"path"'), 'downloaded 状态事件须携带 path 供前端展示路径');

  // 零新增 cargo 依赖（复用既有 sha2 工具函数，不改 Cargo.toml / Cargo.lock）
  const cargo = fs.readFileSync(path.join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
  assert.ok(!cargo.includes('sha2 = "0.11"'), '不升级 sha2 版本');
});

test('N162 前端更新下载完成推送文案准确指引解压替换且携带路径参数（不再误导「重启生效」）', () => {
  const i18n = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'js', 'i18n-strings.json'), 'utf8'));
  const zh = i18n['zh-CN']['st.upDownloaded'];
  const en = i18n['en']['st.upDownloaded'];
  assert.ok(zh.includes('解压替换') && !zh.includes('重启应用后生效'), `zh st.upDownloaded 文案须指引解压替换而非重启生效（实际 ${zh}）`);
  assert.ok(zh.includes('{p}'), 'zh 文案须包含 {p} 路径占位符');
  assert.ok(/replace/i.test(en) && !/restart to apply/i.test(en) && en.includes('{p}'), `en st.upDownloaded 文案须为 replace portable 指引（实际 ${en}）`);
  assert.deepEqual(Object.keys(i18n['zh-CN']).sort(), Object.keys(i18n.en).sort(), 'zh/en i18n 键集合必须完全对称');

  const sub = fs.readFileSync(path.join(ROOT, 'src', 'js', 'app-subscriptions.js'), 'utf8');
  assert.ok(/t\('st\.upDownloaded',\s*\{\s*p:/.test(sub), "onUpdate 的 st.upDownloaded 调用须传入 { p: ... } 路径参数");
});
