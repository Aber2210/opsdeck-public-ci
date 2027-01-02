/** [N30] 命令编排脚本生成（自 main.js 迁出）：bash/cmd/ps5/ps7 串联与并行语义，纯函数。
 *  opts.keepAlive 尾并行块追加 wait（PS 并行块亦据 keepAlive!==false 决定 Wait-Process，false 时不等待）；opts.platform 可注入平台 */
function buildScript(cmds, kind, opts = {}) {
  const platform = opts.platform || process.platform;
  const items = cmds.filter(c => c && c.cmd && c.cmd.trim() && c.enabled !== false);
  if (!items.length) return '';
  if (kind === 'ps5' || kind === 'ps7') {
    const parts = [];
    let par = [];
    const flushPar = () => {
      if (!par.length) return;
      const file = platform === 'win32' ? 'cmd' : 'bash';
      const flag = platform === 'win32' ? '/c' : '-c';
      const vars = par.map((c, i) =>
        `$lsmp${i} = Start-Process -NoNewWindow -PassThru -FilePath "${file}" -ArgumentList '${flag}', '${c.replace(/'/g, "''")}'`).join('; ');
      /* [B04/SOL-040] keepAlive:false（非驻留并行·不等待）不追加 Wait-Process；默认驻留/内嵌 keepAlive 保持会话仍等待 */
      parts.push({ text: opts.keepAlive === false ? vars : `${vars}; Wait-Process -Id ${par.map((_, i) => `$lsmp${i}.Id`).join(',')}`, exec: 'parallel' });
      par = [];
    };
    for (const c of items) { if (c.exec === 'parallel') par.push(c.cmd); else { flushPar(); parts.push({ text: c.cmd, exec: c.exec }); } }
    flushPar();
    let out = parts[0].text;
    for (let i = 1; i < parts.length; i++) {
      const prevExec = parts[i - 1].exec;
      let sep;
      if (prevExec === 'parallel' || prevExec === 'any') sep = '; ';
      else if (kind === 'ps7') sep = ' && ';
      else sep = '; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ';   /* [B04/SOL-040] PS5 不支持 &&，用退出码守卫短路 and 后续命令 */
      out += sep + parts[i].text;
    }
    return out;
  }
  const wrap = c => kind === 'cmd' ? `start "" /b cmd /c "${c.replace(/"/g, '""')}"` : `(${c}) &`;
  let out = '';
  items.forEach((c, i) => {
    const piece = c.exec === 'parallel' ? wrap(c.cmd) : c.cmd;
    if (i === 0) { out = piece; return; }
    const prev = items[i - 1];
    /* [UC-019 / ed.execHint] 用户承诺：「并行命令立即返回不等待；其后的串行命令不会等待并行组结束（bash 内嵌会以 wait 收尾保持会话）」。
       bash：并行块 `(c) &` 的 `&` 本身是异步命令结束符，后接 `' '` 使后续串行立即在前台执行、不组间 wait（不可写 `& ;`）；
       仅脚本末尾 keepAlive 且末项为并行时追加 `' wait'` 保持会话。并行接并行 `' '` 延续后台并发。
       cmd：start /b 立即返回，无跨进程 wait，用独立 & 分隔各块。 */
    const sep = prev.exec === 'parallel'
      ? (kind === 'cmd' ? ' & ' : ' ')
      : prev.exec === 'any' ? (kind === 'cmd' ? ' & ' : '; ') : ' && ';
    out += sep + piece;
  });
  if (opts.keepAlive && items[items.length - 1].exec === 'parallel' && kind !== 'cmd') out += ' wait';
  return out;
}
module.exports = { buildScript };
