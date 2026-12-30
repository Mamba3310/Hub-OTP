#!/usr/bin/env node
// Build a single self-extracting Windows setup file from a bundle:
//   node scripts/make-setup.js [--from dist/swift-rmm-0.6.2.json] [--out dist/Swift-RMM-0.6.2-Setup.cmd]
// Double-click the .cmd: it decodes the embedded bundle with PowerShell and writes every
// file next to itself (or into the folder passed as the first argument).
import fs from 'node:fs';
import path from 'node:path';

export const MARKER = '#===SWIFT-RMM-BUNDLE===';

export function buildSetupCmd(bundle) {
  if (!bundle || !Array.isArray(bundle.files) || !bundle.files.length) throw new Error('bundle has no files');
  const json = JSON.stringify(bundle);
  const b64 = Buffer.from(json, 'utf8').toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 4000) lines.push(b64.slice(i, i + 4000));
  const ps = [
    "$ErrorActionPreference='Stop'",
    "$raw=[IO.File]::ReadAllText($env:SELF)",
    "$marker='" + MARKER + "'",
    "$i=$raw.LastIndexOf($marker)",
    "if($i -lt 0){ Write-Host 'Setup file is incomplete - download it again'; exit 1 }",
    "$b64=($raw.Substring($i+$marker.Length) -replace '[^A-Za-z0-9+/=]','')",
    "$json=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)) | ConvertFrom-Json",
    "$root=[IO.Path]::GetFullPath($env:DEST.TrimEnd('\\'))",
    "$n=0",
    "$errs=@()",
    "foreach($f in $json.files){",
    "  $p=[IO.Path]::Combine($root, ($f.path -replace '/','\\'))",
    "  $dir=[IO.Path]::GetDirectoryName($p)",
    "  try {",
    "    if($dir -and -not (Test-Path -LiteralPath $dir)){ New-Item -ItemType Directory -Path $dir -Force | Out-Null }",
    "    [IO.File]::WriteAllBytes($p, [Convert]::FromBase64String($f.dataB64))",
    "    $n++",
    "  } catch { $errs += ($f.path + ': ' + $_.Exception.Message) }",
    "}",
    "if($errs.Count -gt 0){ Write-Host ('FAILED to write ' + $errs.Count + ' file(s):'); foreach($e in $errs){ Write-Host ('  ' + $e) }; exit 1 }",
    "Write-Host ('unpacked swift-rmm ' + $json.version + ' - ' + $n + ' files -> ' + $root)",
  ].join('; ');
  const head = [
    '@echo off',
    'setlocal',
    'set "SELF=%~f0"',
    'set "DEST=%~1"',
    'if "%DEST%"=="" set "DEST=%~dp0"',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "' + ps.replace(/"/g, '') + '"',
    'if errorlevel 1 ( echo. & echo Setup FAILED - see the message above. & pause & exit /b 1 )',
    'echo.',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '  echo Done. Folder: %DEST%',
    '  echo.',
    '  echo Node.js is not installed on this PC, so the console cannot start yet.',
    '  echo Install it with:  winget install OpenJS.NodeJS.LTS',
    '  echo Then run this file again.',
    '  pause',
    '  exit /b 1',
    ')',
    'netsh advfirewall firewall add rule name="Swift RMM 8787" dir=in action=allow protocol=TCP localport=8787 >nul 2>nul',
    'echo Starting Swift RMM hub - console opens at http://localhost:8787',
    'echo The link for other PCs on this network is printed below (http://YOUR-IP:8787/join).',
    'echo (Keep this window open while you use it. Ctrl+C stops the server.)',
    'start "" /b powershell -NoProfile -Command "Start-Sleep 2; Start-Process \'http://localhost:8787\'"',
    'cd /d "%DEST%"',
    'node server.js',
    'pause',
    'exit /b 0',
  ];
  return head.join('\r\n') + '\r\n' + MARKER + '\r\n' + lines.join('\r\n') + '\r\n';
}

export function extractBundleFromCmd(text) {
  const i = text.lastIndexOf(MARKER);
  if (i < 0) throw new Error('marker missing');
  const b64 = text.slice(i + MARKER.length).replace(/[^A-Za-z0-9+/=]/g, '');
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
}

function parseArgs(argv) {
  const out = { from: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from') out.from = argv[++i];
    else if (argv[i] === '--out') out.out = argv[++i];
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const from = args.from ? path.resolve(args.from) : path.resolve('dist/swift-rmm-' + JSON.parse(fs.readFileSync('package.json', 'utf8')).version + '.json');
  const bundle = JSON.parse(fs.readFileSync(from, 'utf8'));
  const out = args.out ? path.resolve(args.out) : path.join(path.dirname(from), 'Swift-RMM-' + bundle.version + '-Setup.cmd');
  const cmd = buildSetupCmd(bundle);
  fs.writeFileSync(out, cmd, 'ascii');
  console.log(out + ' (' + Math.round(cmd.length / 1024) + ' KB, ' + bundle.files.length + ' files)');
}
