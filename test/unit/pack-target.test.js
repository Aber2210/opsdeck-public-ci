/** [N170] 打包入口 CLI 纯函数契约测试：参数解析、内存配置与签名 env 注入、敏感信息脱敏、不污染 package.json */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parsePackArgs, buildPackPlan, redactSecret } = require('../../scripts/pack-target.js');

test('N170 pack-target：parsePackArgs 参数解析与非法目标拒绝', () => {
  assert.deepEqual(parsePackArgs([]), { target: 'zip', dir: false, sign: false, outDir: '', offline: false });
  assert.deepEqual(parsePackArgs(['--target', 'nsis', '--dir', '--sign', '--out', 'D:/out']), { target: 'nsis', dir: true, sign: true, outDir: 'D:/out', offline: false });
  assert.throws(() => parsePackArgs(['--target', 'msi']), /target/);
});

test('N170 pack-target：buildPackPlan 默认不改 pkg 且生成目标配置、证书 base64 与密码仅入子进程 env、脱敏可靠', () => {
  const rootDir = path.resolve(__dirname, '..', '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const snapshot = JSON.stringify(pkg.build.win.target);
  const rc = { signing: { enabled: true, certificateFile: 'C:/cert/s.pfx', passwordEnv: 'CSC_KEY_PASSWORD', passwordFile: 'C:/cert/pw.txt', digestAlgorithm: 'sha256' } };

  const pNoSign = buildPackPlan({ rootDir, pkg, runtimeConfig: rc, argv: ['--target', 'zip', '--out', path.join(rootDir, 'tmp-out')], env: {} });
  assert.equal(pNoSign.config.win.target[0], 'zip');
  assert.equal(pNoSign.envPatch.CSC_IDENTITY_AUTO_DISCOVERY, 'false');
  assert.ok(pNoSign.args.includes('--config'));

  const secretPw = 'SUPER_SECRET_PW_123';
  const pSign = buildPackPlan({ rootDir, pkg, runtimeConfig: rc, argv: ['--target', 'nsis', '--sign'], env: {}, certBase64: 'QkFTRTY0UERG', passwordValue: secretPw });
  assert.equal(pSign.config.win.target[0], 'nsis');
  assert.ok(pSign.config.nsis && pSign.config.nsis.oneClick === false);
  assert.equal(pSign.envPatch.CSC_LINK, 'QkFTRTY0UERG');
  assert.equal(pSign.envPatch.CSC_KEY_PASSWORD, secretPw);
  assert.equal(pSign.envPatch.CSC_IDENTITY_AUTO_DISCOVERY, undefined);
  const log = 'builder info cert=QkFTRTY0UERG pw=' + secretPw + ' done';
  const clean = redactSecret(log, [secretPw, 'QkFTRTY0UERG']);
  assert.ok(!clean.includes(secretPw) && !clean.includes('QkFTRTY0UERG') && clean.includes('***'));
  assert.equal(JSON.stringify(pkg.build.win.target), snapshot, '入参 pkg 不被修改');
});

test('N170 pack-target：--offline 使用本地 electronDist 并跳过 winCodeSign/rcedit 下载（不影响默认配置）', () => {
  const rootDir = path.resolve(__dirname, '..', '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const p = buildPackPlan({ rootDir, pkg, runtimeConfig: {}, argv: ['--offline'], env: {} });
  assert.equal(p.parsed.offline, true);
  assert.equal(p.config.electronDist, path.join(rootDir, 'node_modules', 'electron', 'dist'));
  assert.equal(p.config.win.signAndEditExecutable, false);
  assert.equal(p.envPatch.ELECTRON_BUILDER_OFFLINE, 'true');
  assert.equal(pkg.build.win.signAndEditExecutable, undefined, 'package.json 默认不被写入 signAndEditExecutable');
});
