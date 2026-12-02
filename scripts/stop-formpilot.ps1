[CmdletBinding()]
param([string]$DataDir = '', [switch]$StopEspoCRM, [switch]$StopSnipeIT, [switch]$StopLocalMail)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$VarDir = Join-Path $Root 'var'
if ($StopEspoCRM) { & (Join-Path $PSScriptRoot 'espocrm.ps1') -Action Stop }
if ($StopSnipeIT) {
  $snipeDir = $env:FORMPILOT_SNIPEIT_CONFIG
  if (!$snipeDir) { $snipeDir = Join-Path (Split-Path -Parent $Root) 'FormPilot AI Practical Experiments/continuation/docker' }
  & docker compose --project-directory $snipeDir -p formpilot-snipeit-feasibility stop
  if ($LASTEXITCODE) { throw 'Snipe-IT scoped stop failed.' }
}
if (-not $DataDir) { $DataDir = Join-Path $VarDir 'demo-live' }
$DataDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)
$PidFile = Join-Path $DataDir 'formpilot.pid.json'
$MailPidFile = Join-Path $DataDir 'local-mail.pid.json'

if ($StopLocalMail -and (Test-Path -LiteralPath $MailPidFile)) {
  try {
    $minfo = Get-Content -LiteralPath $MailPidFile -Raw | ConvertFrom-Json
    $mproc = Get-Process -Id $minfo.pid -ErrorAction SilentlyContinue
    if ($mproc -and $mproc.ProcessName -eq 'node') {
      Write-Host "Stopping isolated local mail server (PID $($minfo.pid), SMTP:$($minfo.smtpPort)/IMAP:$($minfo.imapPort))..."
      Stop-Process -Id $minfo.pid -Force -ErrorAction Stop
    }
  } finally {
    Remove-Item -Force -LiteralPath $MailPidFile -ErrorAction SilentlyContinue
  }
}

if (-not (Test-Path -LiteralPath $PidFile)) {
  $legacyPidFile = Join-Path $VarDir 'formpilot.pid.json'
  if (Test-Path -LiteralPath $legacyPidFile) {
    $legacy = Get-Content -LiteralPath $legacyPidFile -Raw | ConvertFrom-Json
    if ($legacy.dataDir -and $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($legacy.dataDir) -eq $DataDir) {
      $PidFile = $legacyPidFile
    }
  }
}

if (-not (Test-Path $PidFile)) {
  Write-Host 'No tracked FormPilot instance is currently running.'
  exit 0
}

try {
  $info = Get-Content $PidFile -Raw | ConvertFrom-Json
  $proc = Get-Process -Id $info.pid -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -eq 'node') {
    Write-Host "Stopping FormPilot (PID $($info.pid), ports $($info.port)/$($info.erpPort))..."
    Stop-Process -Id $info.pid -Force -ErrorAction Stop
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline) {
      if (-not (Get-Process -Id $info.pid -ErrorAction SilentlyContinue)) { break }
      Start-Sleep -Milliseconds 200
    }
    Write-Host 'FormPilot stopped cleanly.'
  } else {
    Write-Host "Tracked process PID $($info.pid) is no longer active. Cleaning up stale state."
  }
} finally {
  Remove-Item -Force $PidFile -ErrorAction SilentlyContinue
}
exit 0
