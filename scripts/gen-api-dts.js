#!/usr/bin/env node
/** [N112][R258] 与 docs-site API 文档/parity 同源生成渲染层 window.api 的 TypeScript 类型声明：
 *  源为 preload.js（parsePreload 复用 gen-api-doc.js）+ docs/09-parity.md（通道状态注释），
 *  产物 sdk/lsm-api.d.ts；不新增依赖。 */
const fs = require('fs'), path = require('path');
const { parsePreload, channelStatus } = require('./gen-api-doc.js');
const root = path.join(__dirname, '..');

function tsParams(args) {
  const list = String(args || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!list.length) return '';
  return list.map(a => {
    const rest = a.startsWith('...');
    const name = (rest ? a.slice(3) : a)
      .split('=')[0].split(':')[0].trim().replace(/[^A-Za-z0-9_$]/g, '') || 'arg';
    return rest ? `...${name}: any[]` : `${name}: any`;
  }).join(', ');
}

function buildApiDts(preloadSrc, paritySrc) {
  const { rows, evs } = parsePreload(preloadSrc);
  const lines = [
    '/** 由 scripts/gen-api-dts.js 自动生成（源：preload.js + docs/09-parity.md），请勿手改。 */',
    'export interface OpsDeckApi {',
  ];
  for (const r of rows) {
    lines.push(`  /** 通道 \`${r.ch}\`（Electron ${channelStatus(paritySrc, r.ch)}） */`);
    lines.push(`  ${r.fn}(${tsParams(r.args)}): Promise<any>;`);
  }
  for (const e of evs) {
    lines.push(`  /** 事件 \`${e.ch}\`（返回取消订阅函数） */`);
    lines.push(`  ${e.fn}(cb: (data: any) => void): () => void;`);
  }
  /* [B02/CA 3b3dc1] 非 IPC invoke 的本地桥接辅助方法（如 getPathForFile）也纳入类型声明 */
  const knownFns = new Set([...rows.map(r => r.fn), ...evs.map(e => e.fn)]);
  const extra = [];
  for (const m of String(preloadSrc || '').matchAll(/^\s*([A-Za-z_$][\w$]*):\s*\(([^)]*)\)\s*=>\s*([^\n]+)$/gm)) {
    const body = m[3].trim();
    if (body.includes('ipcRenderer.invoke') || body.includes('ipcRenderer.on')) continue;
    if (knownFns.has(m[1])) continue;
    knownFns.add(m[1]);
    extra.push({ fn: m[1], args: m[2], ret: body.startsWith('Promise') ? 'Promise<any>' : 'string' });
  }
  for (const x of extra) lines.push(`  ${x.fn}(${tsParams(x.args)}): ${x.ret};`);
  lines.push('}', '', 'declare global {', '  interface Window {', '    api: OpsDeckApi;', '  }', '}', '');
  return { dts: lines.join('\n'), invoke: rows.length, events: evs.length };
}

if (require.main === module) {
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  const parity = fs.readFileSync(path.join(root, 'docs', '09-parity.md'), 'utf8');
  const { dts, invoke, events } = buildApiDts(preload, parity);
  fs.mkdirSync(path.join(root, 'sdk'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sdk', 'lsm-api.d.ts'), dts);
  console.log(`[gen-api-dts] ${invoke} invoke / ${events} events → sdk/lsm-api.d.ts`);
}

module.exports = { buildApiDts, tsParams };
