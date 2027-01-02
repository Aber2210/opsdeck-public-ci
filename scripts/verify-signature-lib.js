'use strict';
/** [N206/S1] Windows Authenticode 签名校验核心（可注入 runner/zip 提取器便于跨平台单测）：
 *  - 设置 CSC_LINK 或 requireSigned=true 时：顶层安装器 exe、*-unpacked 主 exe、zip 内嵌主 exe 全部实测 Get-AuthenticodeSignature，非 Valid 一律 fail；
 *  - zip-only 产物不再只 warn 跳过：必须真实从 zip 提取内嵌主 exe；即使未签名模式也必须能提取出内嵌主 exe（防坏 zip / 缺 exe 包发布）。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

function defaultRunImpl(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 120000 });
  return { code: r.status == null ? -1 : r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

function parseAuthStatus(out) {
  /* [N206/S1] 严格单行精确匹配：非空行恰 1 行且行首为 AUTH_STATUS=（防 NOT_AUTH_STATUS、多行/警告混排伪造 Valid） */
  const lines = String(out || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length !== 1 || !lines[0].startsWith('AUTH_STATUS=')) return '';
  return lines[0].slice('AUTH_STATUS='.length).trim();
}

function buildAuthStatusCommand(filePath) {
  return "Write-Output ('AUTH_STATUS=' + (Get-AuthenticodeSignature -LiteralPath " + psQuote(filePath) + ").Status)";
}

function buildZipExtractCommand(zipPath, exeName, destPath) {
  const zp = psQuote(zipPath), ep = psQuote(exeName), dp = psQuote(destPath);
  return [
    "$ErrorActionPreference='Stop';",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
    `$target=${ep};`,
    `$z=[System.IO.Compression.ZipFile]::OpenRead(${zp});`,
    'try {',
    "  $e=$z.Entries | Where-Object { $fn=$_.FullName.Replace([char]92,[string][char]47); $fn -eq $target } | Select-Object -First 1;",
    "  if ($null -eq $e) { Write-Output 'ZIP_ERR=ENTRY_NOT_FOUND'; exit 3 }",
    `  $dest=${dp};`,
    '  $dir=Split-Path -Parent $dest; if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }',
    '  [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, $dest, $true);',
    "  Write-Output ('ZIP_OK=' + $dest)",
    '} finally { $z.Dispose() }',
  ].join(' ');
}

function defaultExtractZipEntry(runImpl, zipPath, exeName, destPath) {
  const r = runImpl('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', buildZipExtractCommand(zipPath, exeName, destPath)]);
  if (r.code === 0 && fs.existsSync(destPath)) return { ok: true, filePath: destPath };
  return { ok: false, error: String(r.out || '').trim().slice(0, 240) || ('powershell exit=' + r.code) };
}

function verifyWindowsExeSignatures(opts = {}) {
  const {
    relDir, exeName = 'OpsDeck.exe', requireSigned = false,
    platform = process.platform, runImpl = defaultRunImpl, extractZipEntryImpl = null,
  } = opts || {};
  const out = { ok: true, errors: [], warnings: [], infos: [], checkedSignedCount: 0, checkedInnerCount: 0, unsignedMode: !requireSigned };
  if (platform !== 'win32') {
    out.warnings.push('非 Windows 平台跳过 Authenticode 签名校验');
    return out;
  }
  if (!relDir || !fs.existsSync(relDir) || !fs.statSync(relDir).isDirectory()) {
    out.errors.push('产物目录不存在：' + String(relDir));
    out.ok = false;
    return out;
  }

  const extractImpl = typeof extractZipEntryImpl === 'function'
    ? extractZipEntryImpl
    : (zp, ex, dd) => defaultExtractZipEntry(runImpl, zp, ex, path.join(dd, ex));

  let workTmp = null;
  try {
    workTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-auth-check-'));
    const entries = fs.readdirSync(relDir);
    const isFile = f => { try { return fs.statSync(path.join(relDir, f)).isFile(); } catch { return false; } };
    const isDir = d => { try { return fs.statSync(path.join(relDir, d)).isDirectory(); } catch { return false; } };

    const recordStatus = (label, filePath) => {
      const r = runImpl('powershell.exe', ['-NoProfile', '-Command', buildAuthStatusCommand(filePath)]);
      const st = r.code === 0 ? parseAuthStatus(r.out) : '';
      if (!st) {
        if (requireSigned) out.errors.push(`${label} Authenticode 查询失败或输出非单一状态行（exit=${r.code}: ${String(r.out || '').trim().slice(0, 120)}）`);
        else out.infos.push(`${label} 签名状态查询失败或非单一状态行（exit=${r.code}，未签名模式仅记录）`);
        return;
      }
      if (requireSigned) {
        if (r.code === 0 && st === 'Valid') {
          out.checkedSignedCount++;
          out.infos.push(`${label} Authenticode 签名有效（Status=Valid）`);
        } else {
          out.errors.push(`${label} Authenticode 签名状态非 Valid：${st}`);
        }
      } else {
        out.infos.push(`${label} 签名状态记录：${st}（未要求签名模式，不计为已签名）`);
      }
    };

    for (const f of entries.filter(x => x.endsWith('.exe') && isFile(x))) {
      recordStatus(f, path.join(relDir, f));
    }

    for (const d of entries.filter(x => x.includes('-unpacked') && isDir(x))) {
      const innerExe = path.join(relDir, d, exeName);
      if (!fs.existsSync(innerExe)) {
        out.errors.push(`${d} 解包目录存在但缺少主程序 ${exeName}（内嵌结构校验失败）`);
        continue;
      }
      out.checkedInnerCount++;
      recordStatus(`${d}/${exeName}（解包内嵌主程序）`, innerExe);
    }

    const zipFiles = entries.filter(x => x.endsWith('.zip') && isFile(x));
    zipFiles.forEach((z, idx) => {
      const zPath = path.join(relDir, z);
      const ex = extractImpl(zPath, exeName, path.join(workTmp, 'z' + idx)) || {};
      if (!ex.ok || !ex.filePath || !fs.existsSync(ex.filePath)) {
        out.errors.push(`${z} zip 内嵌主程序 ${exeName} 提取/存在性校验失败（${ex.error || 'missing file'}）——不再按 warn 跳过`);
        return;
      }
      out.checkedInnerCount++;
      recordStatus(`${z} 内嵌 ${exeName}`, ex.filePath);
    });
  } catch (e) {
    out.errors.push('签名校验执行异常：' + String(e && e.message || e));
  } finally {
    if (workTmp) { try { fs.rmSync(workTmp, { recursive: true, force: true }); } catch {} }
  }
  out.ok = out.errors.length === 0;
  return out;
}

module.exports = {
  psQuote, parseAuthStatus, buildAuthStatusCommand, buildZipExtractCommand,
  defaultRunImpl, defaultExtractZipEntry, verifyWindowsExeSignatures,
};
