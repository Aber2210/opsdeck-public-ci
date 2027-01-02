/* [N200 RA4] 拖拽快速添加命令规划纯函数：区分一次性依赖准备命令与常驻运行命令，
 * 避免把 npm install、dev、start 等多个常驻服务器全部 enabled 串成 && 链。零 DOM/依赖，可单测。 */

function isPrepareCommand(cmd) {
  const s = String(cmd || '').trim();
  return /^(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci)\b/i.test(s)
    || /^(?:pip3?|python3?\s+-m\s+pip|uv)\s+(?:install|sync)\b/i.test(s)
    || /^uv\s+pip\s+install\b/i.test(s) || /^poetry\s+install\b/i.test(s);
}

function planQuickAddCommands(suggestedCommands) {
  const list = Array.isArray(suggestedCommands) ? suggestedCommands.filter(c => c && c.cmd) : [];
  const prepares = list.filter(c => isPrepareCommand(c.cmd));
  const runs = list.filter(c => !isPrepareCommand(c.cmd));
  if (!runs.length) return [];   /* 仅安装命令或无命令不构成可直接启动的服务 */
  return prepares.slice(0, 1).concat(runs.slice(0, 1)).map(c => ({
    name: String(c.name || c.cmd), cmd: String(c.cmd), cmdType: c.cmdType || 'generic',
    terminalId: '', enabled: true, exec: 'and',
  }));
}

function quickAddRowModel(info) {
  const commands = planQuickAddCommands(info && info.suggestedCommands);
  return { commands, checked: commands.length > 0, hasMessage: !!(info && info.message) };
}

export { isPrepareCommand, planQuickAddCommands, quickAddRowModel };
