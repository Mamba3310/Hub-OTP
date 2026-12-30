# Swift RMM agent installer for Windows: registers a startup scheduled task that runs the agent.
# Usage (elevated PowerShell):
#   .\scripts\install-agent.ps1 -Server "ws://console-host:8787/ws" -Name "OFFICE-PC"
#   .\scripts\install-agent.ps1 -Server "ws://console-host:8787/ws?token=SECRET" -Name "OFFICE-PC"
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [string]$Name = $env:COMPUTERNAME,
  [string]$Node = "node",
  [string]$AgentPath = (Join-Path $PSScriptRoot "..\agent\agent.js"),
  [string]$TaskName = "Swift RMM Agent"
)
$ErrorActionPreference = "Stop"
# Run hidden: -WindowStyle Hidden launches the agent with --background, which detaches to a
# windowless copy that logs to agent.log next to the agent folder (see agent/silent.js).
$inner = '& "' + $Node + '" "' + $agent + '" --server "' + $Server + '" --name "' + $Name + '" --auto-update on --background'
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($inner))
$action = 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + $encoded
$action = '"' + $Node + '" "' + $agent + '" --server "' + $Server + '" --name "' + $Name + '" --auto-update on'
& schtasks.exe /create /tn $TaskName /tr $action /sc onstart /rl highest /f | Out-Null
if ($LASTEXITCODE -ne 0) { throw "schtasks failed with exit code $LASTEXITCODE" }
Write-Host "Installed '$TaskName' (starts at boot, runs in the background with highest privileges)."
Write-Host 'Start now:   schtasks /run /tn "' + $TaskName + '"'
Write-Host 'Uninstall:   schtasks /delete /tn "' + $TaskName + '" /f'
