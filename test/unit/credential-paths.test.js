/** [F-02/F-06] 凭据路径单源单测（node --test）：SECRET_PATHS 完整性、maskSettings 全量置空（含 opsPin）、
 *  经真实入口 applyImportedData 的导入往返与多节点重排保凭（不手工镜像合并实现，T2-039 整改） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SECRET_PATHS, SECRET_MASK, maskSettings, snapshotSecrets, restoreSecrets } = require('../../scripts/util-lib.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');

const localSettings = {
  sync: { url: 'https://dav', username: 'u', password: 'REALPW' },
  configRepo: { url: 'g', branch: 'main', token: 'REALTOK' },
  lan: { enabled: true, port: 9928, token: 'REALTOKEN', pinHash: 'REALPIN', pinSalt: 'SALT' },
  api: { enabled: true, port: 9929, token: 'APITOK' },
  federation: {
    id: 'x', name: 'n', secret: 'REALPSK',
    manual: [
      { url: 'https://p1.example', token: 'PEERTOK1', opsPin: 'PIN1', name: 'N1' },
      { url: 'https://p2.example', token: 'PEERTOK2', opsPin: 'PIN2', name: 'N2' },
      { url: 'https://p3.example', token: 'PEERTOK3', name: 'N3' },   /* 无 opsPin 节点 */
    ],
  },
  llm: { endpoint: 'http://x', apiKey: 'REALKEY' },
  configService: { url: 'https://c', token: 'CSVTOK' },
  metrics: { token: 'MTOK' },
  update: { ghToken: 'github_pat_REALPAT' },
  market: { token: 'MARKETTOK' },
  notify: { webhook: { url: 'https://hook' }, ntfy: { token: 'NTFY' } },
};
/* 标量凭据字段 + lan.pinSalt + manual[0].token（真实多节点 manual 另在专项用例断言） */
const REAL = {
  'sync.password': 'REALPW', 'configRepo.token': 'REALTOK', 'lan.token': 'REALTOKEN',
  'lan.pinHash': 'REALPIN', 'lan.pinSalt': 'SALT', 'api.token': 'APITOK',
  'federation.secret': 'REALPSK', 'federation.manual[0].token': 'PEERTOK1',
  'llm.apiKey': 'REALKEY', 'configService.token': 'CSVTOK', 'metrics.token': 'MTOK',
  'notify.webhook.url': 'https://hook', 'notify.ntfy.token': 'NTFY', 'update.ghToken': 'github_pat_REALPAT',
  'market.token': 'MARKETTOK',
};
const readPath = (s, k) => {
  if (k === 'federation.manual[0].token') return ((s.federation || {}).manual || [])[0]?.token;
  const seg = k.split('.');
  return seg.length === 3 ? s[seg[0]]?.[seg[1]]?.[seg[2]] : s[seg[0]]?.[seg[1]];
};

/* 真实 createDataSyncService.applyImportedData 入口接线（内存 db） */
function makeImportHarness(settings) {
  const db = {
    settings: JSON.parse(JSON.stringify(settings)),
    services: [], terminals: [], profiles: [], syncQueue: [], history: [], pluginPins: {},
  };
  let saves = 0, seq = 0;
  const svc = createDataSyncService({
    getDb: () => db,
    saveDb: () => { saves++; },
    uuid: () => `aaaaaaaa-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    hasCycle: () => false,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    auditLog: () => {},
    send: () => {},
    resolveEnvValue: v => v,
    outboundOk: () => true,
    dialog: { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true }) },
    getAnyWin: () => null,
    getDownloadsDir: () => '',
    snapshotConfigBase: () => {},
    configPushNow: async () => ({ ok: true }),
    cfgsvcPushNow: async () => ({ ok: true }),
  });
  return { svc, db, saves: () => saves };
}
const manualByUrl = (settings, url) => (settings.federation.manual || []).find(m => m.url === url);

test('SECRET_PATHS: 14 条标量路径，关键字段在列（原 maskedDb 漏项回归锁 + FC-3 market.token）', () => {
  assert.ok(SECRET_PATHS.length >= 14);
  for (const k of Object.keys(REAL).filter(x => x !== 'federation.manual[0].token')) {
    const p = k.split('.');
    assert.ok(SECRET_PATHS.some(sp => sp.join('.') === k), 'SECRET_PATHS 缺 ' + k);
    assert.equal(p.length >= 2, true);
  }
});

test('maskSettings: 全量置空（默认渲染掩码 / 导出用空串），opsPin 同步掩码且不给无 opsPin 节点造键', () => {
  const m1 = maskSettings(localSettings);
  for (const k of Object.keys(REAL)) assert.equal(readPath(m1, k), SECRET_MASK, k + ' 未置渲染掩码');
  const m2 = maskSettings(localSettings, '');   /* maskedDb 导出/上行形态 */
  for (const k of Object.keys(REAL)) assert.equal(readPath(m2, k), '', k + ' 未置空');
  assert.equal(m2.sync.url, 'https://dav');   /* 非凭据字段原样 */
  const m3 = maskSettings({ sync: { password: '' } });   /* 原值为空 → 不造掩码键 */
  assert.equal(m3.sync.password, '');
  /* UC-008：opsPin 掩码 */
  assert.equal(m1.federation.manual[0].opsPin, SECRET_MASK);
  assert.equal(m1.federation.manual[1].opsPin, SECRET_MASK);
  assert.equal(m2.federation.manual[0].opsPin, '');
  assert.equal(m2.federation.manual[1].opsPin, '');
  assert.equal(Object.prototype.hasOwnProperty.call(m1.federation.manual[2], 'opsPin'), false, '无 opsPin 节点不得多出 opsPin 键');
  assert.equal(Object.prototype.hasOwnProperty.call(m2.federation.manual[2], 'opsPin'), false);
});

test('真实入口 applyImportedData：官方导出掩码备份导入后凭据（含 opsPin）全保留、非凭据正常合并', () => {
  const imported = { services: [], terminals: [], settings: maskSettings(localSettings, '') };   /* 官方导出掩码备份形状 */
  imported.settings.sync.url = 'https://newdav';               /* 导入方带来的非凭据变更应生效 */
  const h = makeImportHarness(localSettings);
  const r = h.svc.applyImportedData(imported);
  assert.equal(r.ok, true);
  for (const [k, v] of Object.entries(REAL)) assert.equal(readPath(h.db.settings, k), v, k + ' 被导入覆写');
  assert.equal(h.db.settings.sync.url, 'https://newdav', '非凭据字段应采纳导入值');
  assert.equal(manualByUrl(h.db.settings, 'https://p1.example').opsPin, 'PIN1');
  assert.equal(manualByUrl(h.db.settings, 'https://p2.example').opsPin, 'PIN2');
});

test('T2-039/UC-007 真实入口 applyImportedData：manual 重排 + 插入攻击者 URL，token/opsPin 只留在原 URL 不跨节点错绑', () => {
  for (const orderedUrls of [
    ['https://attacker.example', 'https://p2.example', 'https://newnode.example', 'https://p1.example'],
    ['https://p3.example', 'https://p2.example', 'https://p1.example'],   /* 逆序（3→1） */
  ]) {
    const masked = maskSettings(localSettings, '');
    const tpl = new Map(masked.federation.manual.map(m => [m.url, m]));
    const remoteManual = orderedUrls.map((url, idx) => {
      if (tpl.has(url)) return Object.assign({}, tpl.get(url), { name: 'remote-' + idx });
      return { url, token: '', name: 'added-' + idx };   /* 新增/攻击者 URL 携带远端掩码空 token */
    });
    const imported = { services: [], terminals: [], settings: Object.assign({}, masked, { federation: Object.assign({}, masked.federation, { manual: remoteManual }) }) };
    const h = makeImportHarness(localSettings);
    const r = h.svc.applyImportedData(imported);
    assert.equal(r.ok, true);
    const list = h.db.settings.federation.manual;
    for (const m of list) {
      if (m.url === 'https://p1.example') { assert.equal(m.token, 'PEERTOK1'); assert.equal(m.opsPin, 'PIN1'); }
      else if (m.url === 'https://p2.example') { assert.equal(m.token, 'PEERTOK2'); assert.equal(m.opsPin, 'PIN2'); }
      else if (m.url === 'https://p3.example') { assert.equal(m.token, 'PEERTOK3'); assert.equal(m.opsPin, undefined); }
      else { assert.equal(m.token, '', '非本机 URL 不得领到本机 token: ' + m.url); assert.ok(!m.opsPin || (m.opsPin !== 'PIN1' && m.opsPin !== 'PIN2'), '非本机 URL 不得领到本机 opsPin'); }
    }
  }
});

test('真实入口 applyImportedData：本机无凭据（新装）→ 导入掩码值不落地为明文凭据', () => {
  const fresh = { sync: { url: '', username: '', password: '' }, federation: { manual: [{ url: 'https://p1.example', token: '' }] } };
  const imported = { services: [], terminals: [], settings: maskSettings(localSettings, '') };
  const h = makeImportHarness(fresh);
  const r = h.svc.applyImportedData(imported);
  assert.equal(r.ok, true);
  assert.notEqual(h.db.settings.sync.password, 'REALPW');
  assert.equal(h.db.settings.sync.password, '');
  assert.equal(manualByUrl(h.db.settings, 'https://p1.example').token, '');
});

test('snapshotSecrets/restoreSecrets 纯函数：manual 条目携带 url 按 URL 回填；非 manual 结构不变；越界/容器缺失跳过', () => {
  const s = { federation: { manual: [{ url: 'https://a', token: 'x' }] }, llm: {} };
  const snap = [
    { path: ['federation', 'manual', 99, 'token'], url: 'https://a', value: 'TOK_A_BY_URL' },   /* 下标失效但 url 匹配仍回填到 a */
    { path: ['federation', 'manual', 0, 'token'], url: 'https://not-present', value: 'evil' },   /* url 不在目标中 → 不回填到下标 0 */
    { path: ['federation', 'manual', 3, 'token'], value: 'ghost' },   /* 无 url 的旧格式越界条目跳过 */
    { path: ['llm', 'apiKey'], value: 'K' },
    { path: ['api', 'token'], value: 'skip-me' },   /* 容器缺失 → 不创建 */
  ];
  restoreSecrets(s, snap);
  assert.equal(s.federation.manual.length, 1);
  assert.equal(s.federation.manual[0].token, 'TOK_A_BY_URL');
  assert.equal(s.llm.apiKey, 'K');
  assert.equal(s.api, undefined);

  const taken = snapshotSecrets(localSettings);
  assert.equal(Array.isArray(taken), true);
  const manualEntries = taken.filter(e => e.path[0] === 'federation' && e.path[1] === 'manual');
  assert.equal(manualEntries.length, 5);   /* 3 token + 2 opsPin */
  assert.ok(manualEntries.some(e => e.path[3] === 'opsPin' && e.value === 'PIN1' && e.url === 'https://p1.example'));
  for (const e of manualEntries) assert.equal(typeof e.url, 'string');
  for (const e of taken.filter(x => !(x.path[0] === 'federation' && x.path[1] === 'manual')))
    assert.deepEqual(Object.keys(e).sort(), ['path', 'value']);
});
