// Swift RMM one-link remote join: builders for the /join page and the copy-paste
// setup scripts it hands out. Pure string builders so they are unit-tested headlessly.

export function cleanOrigin(origin) {
  const s = String(origin || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[A-Za-z0-9.\-:_\[\]]+$/i.test(s)) throw new Error('bad origin: ' + s);
  return s;
}

export function wsUrlFor(origin, token) {
  const base = cleanOrigin(origin).replace(/^http/i, 'ws');
  return base + '/ws' + (token ? '?token=' + encodeURIComponent(String(token)) : '');
}

export function joinLink(origin, token) {
  return cleanOrigin(origin) + '/join' + (token ? '?token=' + encodeURIComponent(String(token)) : '');
}

// A link the console builds on localhost is useless on another PC: use the hub's LAN address instead.
export function isLoopbackOrigin(origin) {
  try {
    const host = new URL(String(origin)).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch { return false; }
}

export function preferLanOrigin(origin, lanUrls) {
  const first = Array.isArray(lanUrls) ? lanUrls.find((u) => { try { cleanOrigin(u); return true; } catch { return false; } }) : null;
  if (first && isLoopbackOrigin(origin)) return cleanOrigin(first);
  return String(origin || '').trim().replace(/\/+$/, '');
}

// Batch/PowerShell/sh strings must not break on quotes or %-expansion in the node name.
export function safeName(name) {
  return String(name || '').replace(/[^A-Za-z0-9 ._-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 48) || 'OFFICE-PC';
}

// Downloads boot.js next to itself and runs the agent. One double-click on Windows.
export function batchScript({ origin, token, name = '' }) {
  const hub = cleanOrigin(origin);
  const ws = wsUrlFor(hub, token);
  const nm = name ? safeName(name) : '%COMPUTERNAME%';
  return [
    '@echo off',
    'setlocal EnableExtensions',
    'title Swift RMM Remote Agent',
    'set "HUB=' + hub + '"',
    'set "WS=' + ws + '"',
    'set "NAME=' + nm + '"',
    'set "DIR=%LOCALAPPDATA%\\SwiftRMM"',
    'echo.',
    'echo  Swift RMM - remote agent setup',
    'echo  Hub: %HUB%',
    'echo.',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '  echo Node.js 22 or newer is needed. Installing it with winget...',
    '  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements',
    '  where node >nul 2>nul',
    '  if errorlevel 1 (',
    '    echo.',
    '    echo Node.js is missing. Install Node 22 from https://nodejs.org , then double-click this file again.',
    '    pause',
    '    exit /b 1',
    '  )',
    ')',
    'if not exist "%DIR%" mkdir "%DIR%"',
    'if not exist "%DIR%\\package.json" echo {"type":"module"}> "%DIR%\\package.json"',
    'curl.exe -fsSL "%HUB%/boot.js" -o "%DIR%\\boot.mjs"',
    'if errorlevel 1 (',
    '  echo Could not reach the hub at %HUB%. Check Tailscale is on and the hub is running.',
    '  pause',
    '  exit /b 1',
    ')',
    'node "%DIR%\\boot.mjs" --server "%WS%" --name "%NAME%" --dir "%DIR%" --background',
    'if errorlevel 1 (',
    '  echo Could not start the agent - see the red text above.',
    '  pause',
    '  exit /b 1',
    ')',
    'echo.',
    'echo Swift RMM agent started hidden in the background. You can close this window.',
    'timeout /t 4 >nul',
    'exit /b 0',
    '',
  ].join('\r\n');
}

// For: irm <hub>/join.ps1?token=... | iex
export function ps1Script({ origin, token, name = '' }) {
  const hub = cleanOrigin(origin);
  const ws = wsUrlFor(hub, token);
  const nm = name ? "'" + safeName(name) + "'" : '$env:COMPUTERNAME';
  return [
    "$ErrorActionPreference = 'Stop'",
    "$Hub = '" + hub + "'",
    "$Ws = '" + ws + "'",
    '$Name = ' + nm,
    "$Dir = Join-Path $env:LOCALAPPDATA 'SwiftRMM'",
    'if (-not (Get-Command node -ErrorAction SilentlyContinue)) {',
    "  Write-Host 'Node.js 22 or newer is needed. Trying winget...'",
    "  if (Get-Command winget -ErrorAction SilentlyContinue) { winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements | Out-Null }",
    '  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js missing. Install Node 22 from https://nodejs.org and run this again." }',
    '}',
    'New-Item -ItemType Directory -Force -Path $Dir | Out-Null',
    '$pkg = Join-Path $Dir "package.json"',
    'if (-not (Test-Path $pkg)) { Set-Content -Path $pkg -Value \'{"type":"module"}\' -Encoding ASCII }',
    'Invoke-WebRequest -UseBasicParsing ($Hub + "/boot.js") -OutFile (Join-Path $Dir "boot.mjs")',
    '& node (Join-Path $Dir "boot.mjs") --server $Ws --name $Name --dir $Dir --background',
    "Write-Host ''",
    "Write-Host ('Swift RMM agent started hidden in the background. Log: ' + (Join-Path $Dir 'agent.log'))",
    "Write-Host 'Pair it in the console (it appears under Pending nodes). Stop it: node \"' + (Join-Path $Dir 'agent\\agent.js') + '\" --stop'",
    "Write-Host 'You can close this PowerShell window - the agent keeps running.'",
    '',
  ].join('\n');
}

// Linux / macOS: curl <hub>/join.sh | sh   (or download and run)
export function shScript({ origin, token, name = '' }) {
  const hub = cleanOrigin(origin);
  const ws = wsUrlFor(hub, token);
  const nm = name ? safeName(name) : '$(hostname)';
  return [
    '#!/bin/sh',
    'set -eu',
    "HUB='" + hub + "'",
    "WS='" + ws + "'",
    'NAME="' + nm + '"',
    'DIR="${HOME}/.swift-rmm"',
    'if ! command -v node >/dev/null 2>&1; then',
    '  echo "Node.js 22 or newer is needed: https://nodejs.org" >&2; exit 1',
    'fi',
    'mkdir -p "$DIR"',
    'curl -fsSL "$HUB/boot.js" -o "$DIR/boot.mjs"',
    'exec node "$DIR/boot.mjs" --server "$WS" --name "$NAME" --dir "$DIR"',
    '',
  ].join('\n');
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function q(token = '', name = '') {
  const p = [];
  if (token) p.push('token=' + encodeURIComponent(String(token)));
  if (name) p.push('name=' + encodeURIComponent(String(name)));
  return p.length ? '?' + p.join('&') : '';
}

// The page a remote PC opens: one button downloads the setup file.
export function joinPage({ origin, token = '', name = '', version = '' }) {
  const hub = cleanOrigin(origin);
  const t = q(token, name);
  const cmdHref = hub + '/join.cmd' + t;
  const shHref = hub + '/join.sh' + t;
  const psLink = hub + '/join.ps1' + t;
  const ps1 = 'irm ' + psLink + ' | iex';
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Join Swift RMM</title>',
    '<style>',
    ':root { --bg:#060f18; --surface:#0b1a29; --line:#1c3950; --text:#d8e7f3; --muted:#7b96ae; --cyan:#42d3e6; --ink:#062330; }',
    '*{box-sizing:border-box} body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 "Segoe UI",system-ui,sans-serif}',
    'main{max-width:720px;margin:0 auto;padding:40px 20px}',
    'h1{font-size:22px;letter-spacing:.06em;margin:0 0 4px} h1 span{color:var(--cyan)}',
    'p.lead{color:var(--muted);margin:0 0 22px}',
    '.card{background:var(--surface);border:1px solid var(--line);border-radius:6px;padding:18px;margin:0 0 14px}',
    '.card h2{font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin:0 0 10px;font-weight:500}',
    '.btn{display:inline-block;background:var(--cyan);color:var(--ink);font-weight:700;text-decoration:none;padding:11px 18px;border-radius:4px;letter-spacing:.03em;border:0;cursor:pointer}',
    '.btn.ghost{background:none;color:var(--cyan);border:1px solid var(--cyan);font-weight:500;padding:7px 12px;font-size:12.5px}',
    '.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}',
    'code,pre{font-family:"Cascadia Mono",Consolas,monospace;font-size:12.5px}',
    'pre{background:#04101a;border:1px solid var(--line);border-radius:4px;padding:10px;overflow:auto;margin:8px 0 0;white-space:pre-wrap;word-break:break-all}',
    'ol{margin:0;padding-left:18px} li{margin:4px 0}',
    '.warn{color:#f2b33d;margin-top:10px}',
    '</style></head><body><main>',
    '<h1>Swift <span>RMM</span> — connect this PC</h1>',
    '<p class="lead">Hub: <code>' + escHtml(hub) + '</code>' + (version ? ' · v' + escHtml(version) : '') + '</p>',
    '<section class="card">',
    '<h2>Windows — easiest</h2>',
    '<div class="row"><a class="btn" href="' + escHtml(cmdHref) + '" download="Swift-RMM-Setup.cmd">Download Swift RMM setup</a></div>',
    '&lt;ol style="margin-top:12px"&gt;&lt;li&gt;Click the button — a file &lt;code&gt;Swift-RMM-Setup.cmd&lt;/code&gt; downloads.&lt;/li&gt;&lt;li&gt;Double-click it. Node.js installs itself if missing (winget).&lt;/li&gt;&lt;li&gt;It starts hidden in the background (no window stays open). Pair it in the console under &lt;b&gt;Pending nodes&lt;/b&gt; — one click.&lt;/li&gt;&lt;/ol&gt;',
    '</section>',
    '<section class="card">',
    '<h2>Windows — one PowerShell line (no download)</h2>',
    '<pre id="ps">' + escHtml(ps1) + '</pre>',
    '<div class="row" style="margin-top:10px"><button class="btn ghost" id="cpy">Copy PowerShell line</button></div>',
    '</section>',
    '<section class="card">',
    '<h2>Linux / macOS</h2>',
    '<pre id="sh">curl -fsSL "' + escHtml(shHref) + '" | sh</pre>',
    '<div class="row" style="margin-top:10px"><a class="btn ghost" href="' + escHtml(shHref) + '" download="swift-rmm-join.sh">Download .sh</a></div>',
    '</section>',
    '<section class="card">',
    '<h2>Needs</h2>',
    '<p style="margin:0">Node.js 22+ (the setup file installs it if missing). Webcam needs ffmpeg (optional — screen works without it). The remote PC only has to reach this hub address — open it with the same link the console gives you.</p>',
    (token ? '' : '<p class="warn">This link has no token. Add <code>?token=YOUR-SECRET</code> to this page address, or get the link from the console\'s <b>Copy link</b> button.</p>'),
    '<p class="warn" style="display:none" id="copywarn">Copy failed — select the text above instead.</p>',
    '</section>',
    '</main><script>',
    'var b=document.getElementById("cpy");',
    'if(b)b.addEventListener("click",function(){var t=document.getElementById("ps").textContent;',
    'var done=function(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy PowerShell line"},1400)};',
    'if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(done).catch(function(){document.getElementById("copywarn").style.display="block"})}',
    'else{document.getElementById("copywarn").style.display="block"}});',
    '</script></body></html>',
    '',
  ].join('\n');
}
