# Swift RMM hub installer: runs the hub with NO console window, starts it at logon, logs to hub.log.
# Usage (normal PowerShell, no admin needed):
#   .\scripts\install-hub.ps1 -Port 8788 -Token yoursecret -PublicUrl https://hub.yourdomain.com -TunnelToken <CF_TUNNEL_TOKEN>
# Stop:  Stop-ScheduledTask -TaskName "SwiftRMM Hub"
# Start: Start-ScheduledTask -TaskName "SwiftRMM Hub"
param(
  [string]$Dir = 'C:\swift-rmm',
  [int]$Port = 8788,
  [string]$Token = '',
  [string]$PublicUrl = '',
  [string]$File = '',
  [string]$TunnelToken = '',
  [string]$TaskName = 'SwiftRMM Hub'
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Dir | Out-Null

# 1. Pick the hub file: -File, or the newest Swift-RMM*.js/.cjs in the hub folder, Downloads or Desktop.
$src = $File
if (-not $src) {
  $cands = @()
  foreach ($d in @($Dir, (Join-Path $env:USERPROFILE 'Downloads'), (Join-Path $env:USERPROFILE 'Desktop'))) {
    if ($d -and (Test-Path -LiteralPath $d)) {
      $cands += @(Get-ChildItem -LiteralPath $d -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^Swift-RMM.*\.(js|cjs)$' })
    }
  }
  $best = $cands | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($best) { $src = $best.FullName }
}
if (-not $src -or -not (Test-Path -LiteralPath $src)) {
  throw 'Swift-RMM single file not found. Save Swift-RMM-x.y.z.js into Downloads, or pass -File <path>.'
}
$hub = Join-Path $Dir 'Swift-RMM.cjs'
if ([IO.Path]::GetFullPath($src) -ne [IO.Path]::GetFullPath($hub)) { Copy-Item -LiteralPath $src -Destination $hub -Force }

$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) { throw 'Node.js 22 or newer is needed: winget install OpenJS.NodeJS.LTS' }

# 2. Stop any hub already running from a Swift-RMM file and the old scheduled task.
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'Swift-RMM' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch { }

# 3. Hidden launcher: wscript.exe runs node with window style 0 (invisible), --background logs to hub.log.
$argLine = '"' + $hub + '" --background --port ' + $Port
if ($Token) { $argLine += ' --token "' + $Token + '"' }
if ($PublicUrl) { $argLine += ' --public-url "' + $PublicUrl + '"' }
$vbs = Join-Path $Dir 'hub-start.vbs'
$runLine = '"' + $node.Source + '" ' + $argLine
@(
  'Set sh = CreateObject("WScript.Shell")',
  'sh.CurrentDirectory = "' + $Dir + '"',
  'sh.Run "' + ($runLine -replace '"', '""') + '", 0, False'
) | Set-Content -LiteralPath $vbs -Encoding ASCII

# 4. Start at logon (hidden) + start now.
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '"') -WorkingDirectory $Dir
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

# 4b. Optional: Cloudflare Tunnel for your own domain (hidden, starts at every logon).
if ($TunnelToken) {
  $cf = Get-Command cloudflared -ErrorAction SilentlyContinue
  $cfExe = if ($cf) { $cf.Source } else { '' }
  if (-not $cfExe) {
    foreach ($cand in @((Join-Path $env:ProgramFiles 'cloudflared\cloudflared.exe'), (Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe'))) {
      if ($cand -and (Test-Path -LiteralPath $cand)) { $cfExe = $cand; break }
    }
  }
  if (-not $cfExe) {
    Write-Host 'cloudflared not found - installing with winget ...'
    try { winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements | Out-Null } catch { }
    $cf = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cf) { $cfExe = $cf.Source }
  }
  if (-not $cfExe -or -not (Test-Path -LiteralPath $cfExe)) {
    Write-Host 'Cloudflare tunnel skipped: cloudflared is not installed (winget install Cloudflare.cloudflared).'
  } else {
    Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -match 'tunnel run' -and $_.CommandLine -match 'SwiftRMM-Tunnel|--token' } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $cfVbs = Join-Path $Dir 'cloudflared-start.vbs'
    $cfRun = '"' + $cfExe + '" --no-autoupdate tunnel run --protocol http2 --token ' + $TunnelToken
    @(
      'Set sh = CreateObject("WScript.Shell")',
      'sh.Run "' + ($cfRun -replace '"', '""') + '", 0, False'
    ) | Set-Content -LiteralPath $cfVbs -Encoding ASCII
    Copy-Item -LiteralPath $cfVbs -Destination (Join-Path ([Environment]::GetFolderPath('Startup')) 'SwiftRMM-Tunnel.vbs') -Force
    & wscript.exe $cfVbs
    Write-Host 'Cloudflare tunnel started hidden (starts at every logon). Its public hostname must point at http://localhost:' + $Port + ' in Cloudflare.'
  }
}

# 5. Wait for health and report.
$url = 'http://127.0.0.1:' + $Port + '/api/health'
$ok = $null
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 2
    if ($r.StatusCode -eq 200) { $ok = $r.Content; break }
  } catch { }
}
$log = Join-Path $Dir 'hub.log'
if ($ok) {
  Write-Host ('Swift RMM hub is running hidden on port ' + $Port + ' — no window, starts at every logon.')
  Write-Host ('Health: ' + $ok)
  if ($PublicUrl) { Write-Host ('Open: ' + $PublicUrl + '/') }
  Write-Host ('Log: ' + $log + '   Task: ' + $TaskName)
} else {
  Write-Host ('Hub did not answer on ' + $url + ' — last lines of ' + $log + ':')
  if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 25 } else { Write-Host '(no log file yet)' }
  exit 1
}
