[CmdletBinding()]
param([ValidateSet('Start','Stop','Status')][string]$Action = 'Status')
$ErrorActionPreference = 'Stop'
$rootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$privateDir = Join-Path $rootDir 'var/stage5j-espocrm'
$envFile = Join-Path $privateDir '.env'
$composeFile = Join-Path $rootDir 'integrations/espocrm/compose.yaml'
$engine = & docker version --format '{{.Server.Version}}' 2>$null
if ($LASTEXITCODE -ne 0 -or !$engine) { throw 'Docker Linux engine is unavailable.' }
if (!(Test-Path $envFile)) {
  if ($Action -ne 'Start') { throw 'EspoCRM has not been provisioned.' }
  New-Item -Force -ItemType Directory $privateDir | Out-Null
  $lines = foreach ($name in 'DB','ROOT','ADMIN','OPERATOR') {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    "FP_ESPO_$name=" + [Convert]::ToBase64String($bytes)
  }
  $writer = [IO.File]::Open($envFile, 'CreateNew', 'Write', 'None')
  try {
    $encoded = [Text.Encoding]::ASCII.GetBytes(($lines -join [Environment]::NewLine))
    $writer.Write($encoded, 0, $encoded.Length)
  } finally { $writer.Dispose() }
}
$compose = @('compose','--project-name','formpilot-espocrm','--env-file',$envFile,'--file',$composeFile)
if ($Action -eq 'Stop') {
  & docker @compose stop
  if ($LASTEXITCODE) { throw 'EspoCRM stop failed.' }
  return
}
if ($Action -eq 'Start') {
  & docker @compose up -d
  if ($LASTEXITCODE) { throw 'EspoCRM startup failed.' }
}
$deadline = (Get-Date).AddSeconds($(if ($Action -eq 'Start') {120} else {2}))
do {
  try {
    $info = Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8188/' -TimeoutSec 2 -MaximumRedirection 0
    if ($info.Content.Contains('<title>FormPilot Lead Lab</title>')) { Write-Host 'EspoCRM lead lab ready at http://127.0.0.1:8188'; return }
  } catch {}
  Start-Sleep -Milliseconds 500
} until ((Get-Date) -ge $deadline)
throw 'EspoCRM public application identity did not become ready on loopback.'
