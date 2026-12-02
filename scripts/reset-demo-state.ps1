[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$DemoDir = Join-Path $Root 'var\demo-live'
$StopScript = Join-Path $PSScriptRoot 'stop-formpilot.ps1'

& $StopScript

if (Test-Path $DemoDir) {
  Remove-Item -Recurse -Force $DemoDir
  Write-Host "Cleared active demo database and mappings at $DemoDir."
} else {
  Write-Host "Demo state directory $DemoDir is already clean."
}

Write-Host 'Historical evidence and API ledgers under evidence/ were preserved untouched.'
Write-Host 'Run Start-FormPilot.cmd to launch a fresh demonstration session.'
exit 0
