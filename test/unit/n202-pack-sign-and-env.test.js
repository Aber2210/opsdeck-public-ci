/** N202 打包/跨平台签名验证回归：真实 electron-builder 拒绝 extraMetadata.build、Path 大小写白名单、artifactName 与 latest.yml 一致性 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { buildPluginHostEnv } = require('../../scripts/plugin-service.js');
const { buildElectronBuilderConfig } = require('../../scripts/pack-config-lib.js');
const { validateConfiguration } = require('app-builder-lib/out/util/config/config.js');

const ROOT = path.join(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const rc = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime-config.json'), 'utf8'));

test('N202-A 插件宿主环境白名单在 Windows Path 大小写下仍输出唯一规范 PATH 键且不泄漏秘密', () => {
  const env = buildPluginHostEnv({ Path: 'D:\\tools\\bin;C:\\Windows\\System32', SystemRoot: 'C:\\Windows', MY_SECRET_TOKEN: 's3cr3t', NODE_OPTIONS: '--inspect' });
  assert.equal(env.PATH, 'D:\\tools\\bin;C:\\Windows\\System32', '纯对象 env.PATH 必须存在（不依赖宿主启动器键名大小写）');
  assert.equal(env.Path, undefined, '不得同时残留 Path 与 PATH 两个仅大小写不同的键（Node 22 spawn 会拒绝）');
  assert.equal(env.MY_SECRET_TOKEN, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
});

test('N202-B artifactName 无空格且与 releaseAssetPattern 兼容；electron-builder 配置通过官方 validateConfiguration', async () => {
  const art = pkg.build.artifactName || '';
  assert.ok(art && !art.includes(' '), 'build.artifactName 不得含空格（否则本地文件名与 latest.yml 连字符 url 分叉）');
  const renderedZip = art.replace('${productName}', 'OpsDeck').replace('${version}', pkg.version).replace('${os}', 'win').replace('${arch}', 'x64').replace('${ext}', 'zip');
  const pat = new RegExp(rc.update.releaseAssetPattern);
  assert.ok(pat.test(renderedZip), `渲染产物名 ${renderedZip} 须匹配 runtime-config releaseAssetPattern ${rc.update.releaseAssetPattern}`);

  for (const t of ['zip', 'nsis']) {
    const cfg = buildElectronBuilderConfig({ pkg, target: t });
    assert.equal(cfg.extraMetadata && cfg.extraMetadata.build, undefined, '禁止 extraMetadata.build');
    assert.equal(cfg.extraMetadata.lsmBuildTarget, t);
    await validateConfiguration(cfg, { isEnabled: false, add() {} });
  }
});
