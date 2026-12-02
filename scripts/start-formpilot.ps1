[CmdletBinding()]
param(
  [int]$Port = 4174,
  [int]$ErpPort = 4175,
  [string]$DataDir = '',
  [switch]$NoBrowser,
  [switch]$StartSnipeIT,
  [switch]$StartEspoCRM,
  [switch]$StartLocalMail,
  [int]$LocalSmtpPort = 3025,
  [int]$LocalImapPort = 3143
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$NodeBin = Join-Path $Root '.tools\runtime\node_modules\node-win-x64\bin'
$NodeExe = Join-Path $NodeBin 'node.exe'
$NpmCmd = (Get-Command npm.cmd -ErrorAction Stop).Source
$AppDir = Join-Path $Root 'app'
$VarDir = Join-Path $Root 'var'
$EnvFile = Join-Path $Root '.env'
$SnipeDir = $env:FORMPILOT_SNIPEIT_CONFIG
if (-not $SnipeDir) {
  $SnipeDir = Join-Path (Split-Path -Parent $Root) 'FormPilot AI Practical Experiments\continuation\docker'
}
if (Test-Path -LiteralPath $SnipeDir -PathType Container) {
  $env:FORMPILOT_SNIPEIT_CONFIG = $SnipeDir
}

if (-not $DataDir) {
  $DataDir = Join-Path $VarDir 'demo-live'
}
$DataDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)
$PidFile = Join-Path $DataDir 'formpilot.pid.json'
$LogOut = Join-Path $DataDir 'formpilot-stdout.log'
$LogErr = Join-Path $DataDir 'formpilot-stderr.log'

if (-not (Test-Path $NodeExe)) {
  Write-Error "Validated Node.js 24 runtime was not found at $NodeExe. Run project setup before launching."
  exit 1
}

if ($env:FORMPILOT_ENABLE_LIVE_GEMINI -eq '1' -and -not (Test-Path $EnvFile) -and -not $env:GEMINI_API_KEY -and -not $env:GOOGLE_API_KEY) {
  Write-Warning 'No local .env file or Gemini API environment variable detected. Extraction and live recovery require an authorized local key.'
}

if ($StartSnipeIT) {
  try {
    if (-not (Test-Path -LiteralPath (Join-Path $SnipeDir 'compose.yaml') -PathType Leaf)) {
      throw 'Qualified Compose project was not found. Set FORMPILOT_SNIPEIT_CONFIG to its Docker directory.'
    }
    $engine = & docker version --format '{{.Server.Version}}' 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $engine) { throw 'Start Docker Desktop and wait for its Linux engine.' }
    & docker compose --project-directory $SnipeDir -p formpilot-snipeit-feasibility up -d --pull never
    if ($LASTEXITCODE -ne 0) { throw 'Check the pinned images and loopback port 8187 in the qualified Compose project.' }
    $deadline = (Get-Date).AddSeconds(25)
    do {
      try {
        $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8187/login' -UseBasicParsing -TimeoutSec 2
        if ($r.StatusCode -eq 200 -and $r.Content -match 'FormPilot isolated asset lab') { break }
      } catch { }
      Start-Sleep -Milliseconds 600
    } until ((Get-Date) -ge $deadline)
    if ((Get-Date) -ge $deadline) { throw 'The qualified Snipe-IT login did not become ready on 127.0.0.1:8187.' }
    Write-Host '  Snipe-IT  : http://127.0.0.1:8187 (qualified login reachable)'
  } catch { Write-Warning "Snipe-IT startup did not finish. $($_.Exception.Message) Invoice workflows remain available." }
}

if (!$StartSnipeIT -and (Test-Path -LiteralPath $SnipeDir -PathType Container)) {
  try {
    $targetLogin = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8187/login' -TimeoutSec 2 -MaximumRedirection 0
    if ($targetLogin.Content -notmatch 'FormPilot isolated asset lab') { throw 'Unexpected application.' }
    Write-Host 'Snipe-IT asset lab ready at http://127.0.0.1:8187'
  } catch { Write-Warning 'Snipe-IT is unavailable. Start with -StartSnipeIT to use asset workflows.' }
}
if ($StartEspoCRM) {
  try {
    & (Join-Path $PSScriptRoot 'espocrm.ps1') -Action Start
    & $NodeExe (Join-Path $PSScriptRoot 'qualify-espo-identities.ts')
    if ($LASTEXITCODE -ne 0) { throw 'CRM identity qualification failed.' }
  } catch { Write-Warning "EspoCRM is unavailable. $($_.Exception.Message) Other workflows remain available." }
} elseif (Test-Path (Join-Path $VarDir 'stage5j-espocrm/.identities.env')) {
  try { & (Join-Path $PSScriptRoot 'espocrm.ps1') -Action Status }
  catch { Write-Warning 'EspoCRM is offline. Start with -StartEspoCRM to use lead workflows.' }
}

function Test-PortInUse([int]$TestPort) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect('127.0.0.1', $TestPort, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne(250, $false)) {
      $client.EndConnect($iar)
      return $true
    }
    return $false
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Test-FormPilotReady([int]$UiPort, [int]$MockErpPort) {
  try {
    $runs = Invoke-RestMethod -Uri "http://127.0.0.1:$UiPort/api/runs" -TimeoutSec 2
    $r2 = Invoke-WebRequest -Uri "http://127.0.0.1:$MockErpPort/records" -UseBasicParsing -TimeoutSec 2
    return ($runs.visualAvailable -eq $true -and $r2.StatusCode -eq 200)
  } catch {
    return $false
  }
}

New-Item -ItemType Directory -Force -Path $VarDir | Out-Null
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

if ($StartLocalMail) {
  $MailPidFile = Join-Path $DataDir 'local-mail.pid.json'
  $mailRunning = $false
  if (Test-Path -LiteralPath $MailPidFile) {
    try {
      $savedMail = Get-Content -LiteralPath $MailPidFile -Raw | ConvertFrom-Json
      $mailProc = Get-Process -Id $savedMail.pid -ErrorAction SilentlyContinue
      if ($mailProc -and $mailProc.ProcessName -eq 'node' -and (Test-PortInUse $savedMail.imapPort)) {
        Write-Host "  Local Mail: 127.0.0.1 SMTP:$($savedMail.smtpPort) / IMAP:$($savedMail.imapPort) (already running, PID $($savedMail.pid))"
        $mailRunning = $true
      } else {
        Remove-Item -LiteralPath $MailPidFile -Force -ErrorAction SilentlyContinue
      }
    } catch { Remove-Item -LiteralPath $MailPidFile -Force -ErrorAction SilentlyContinue }
  }
  if (-not $mailRunning) {
    try {
      $mailOut = Join-Path $DataDir 'local-mail-stdout.log'
      $mailErr = Join-Path $DataDir 'local-mail-stderr.log'
      $oldSmtp = $env:FORMPILOT_LOCAL_SMTP_PORT
      $oldImap = $env:FORMPILOT_LOCAL_IMAP_PORT
      $oldMailData = $env:FORMPILOT_DATA_DIR
      $env:FORMPILOT_LOCAL_SMTP_PORT = "$LocalSmtpPort"
      $env:FORMPILOT_LOCAL_IMAP_PORT = "$LocalImapPort"
      $env:FORMPILOT_DATA_DIR = $DataDir
      $mproc = Start-Process -FilePath $NodeExe -ArgumentList 'src/local-mail-server.ts' -WorkingDirectory $AppDir -RedirectStandardOutput $mailOut -RedirectStandardError $mailErr -WindowStyle Hidden -PassThru
      $env:FORMPILOT_LOCAL_SMTP_PORT = $oldSmtp
      $env:FORMPILOT_LOCAL_IMAP_PORT = $oldImap
      $env:FORMPILOT_DATA_DIR = $oldMailData
      $mailDeadline = (Get-Date).AddSeconds(10)
      while ((Get-Date) -lt $mailDeadline) {
        if ($mproc.HasExited) { break }
        if ((Test-PortInUse $LocalSmtpPort) -and (Test-PortInUse $LocalImapPort)) { break }
        Start-Sleep -Milliseconds 200
      }
      if ((Test-PortInUse $LocalSmtpPort) -and (Test-PortInUse $LocalImapPort)) {
        @{ pid = $mproc.Id; smtpPort = $LocalSmtpPort; imapPort = $LocalImapPort; dataDir = $DataDir; startedAt = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content -Path $MailPidFile -Encoding utf8
        Write-Host "  Local Mail: 127.0.0.1 SMTP:$LocalSmtpPort / IMAP:$LocalImapPort (PID $($mproc.Id), creds in $DataDir\.local-mail.env)"
      } else {
        if (-not $mproc.HasExited) { Stop-Process -Id $mproc.Id -Force -ErrorAction SilentlyContinue }
        Write-Warning "Isolated local mail test service did not start on 127.0.0.1:$LocalSmtpPort/$LocalImapPort. Other workflows remain available."
      }
    } catch { Write-Warning "Isolated local mail test service unavailable: $($_.Exception.Message). Other workflows remain available." }
  }
}

# Reuse only a tracked instance for this data directory. Check the old state path during migration.
$trackingFiles = @($PidFile, (Join-Path $VarDir 'formpilot.pid.json'))
foreach ($trackingFile in $trackingFiles) {
  if (-not (Test-Path -LiteralPath $trackingFile)) { continue }
  try {
    $saved = Get-Content -LiteralPath $trackingFile -Raw | ConvertFrom-Json
  } catch {
    if ($trackingFile -eq $PidFile) { throw }
    continue
  }
  if ($trackingFile -ne $PidFile) {
    if (-not $saved.dataDir) { continue }
    $savedDataDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($saved.dataDir)
    if ($savedDataDir -ne $DataDir) { continue }
  }
  $existing = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
  if ($existing -and $existing.ProcessName -eq 'node') {
    if (Test-FormPilotReady $saved.port $saved.erpPort) {
      $uiUrl = "http://127.0.0.1:$($saved.port)"
      $erpUrl = "http://127.0.0.1:$($saved.erpPort)/records"
      Write-Host "FormPilot is already running (PID $($saved.pid))."
      Write-Host "  Dashboard : $uiUrl"
      Write-Host "  Mock ERP  : $erpUrl"
      Write-Host "  Data dir  : $($saved.dataDir)"
      if (-not $NoBrowser) { Start-Process $uiUrl }
      exit 0
    }
    throw "A tracked FormPilot process for $DataDir is not ready with both targets. Run Stop-FormPilot.cmd -DataDir `"$DataDir`" before restarting."
  }
  Remove-Item -LiteralPath $trackingFile -Force -ErrorAction SilentlyContinue
}

# 2. Check for port conflicts safely without killing unrelated processes
if ((Test-PortInUse $Port) -or (Test-PortInUse $ErpPort)) {
  $resolved = $false
  # A fallback inside the ephemeral range can be claimed by Chromium or an auxiliary
  # loopback listener between the port probe and startup. Prefer the dashboard range.
  $firstCandidate = if ($Port -ge 49152) { 4174 } else { $Port + 10 }
  for ($candidate = $firstCandidate; $candidate -le $firstCandidate + 100; $candidate += 10) {
    if (-not (Test-PortInUse $candidate) -and -not (Test-PortInUse ($candidate + 1))) {
      Write-Warning "Port $Port or $ErpPort is already used by another program. Switching FormPilot safely to ports $candidate and $($candidate + 1)."
      $Port = $candidate
      $ErpPort = $candidate + 1
      $resolved = $true
      break
    }
  }
  if (-not $resolved) {
    Write-Error "Ports $Port/$ErpPort are occupied and no fallback loopback port pair was available. Close conflicting processes or pass -Port and -ErpPort."
    exit 1
  }
}

# 3. Ensure frontend bundle exists
if (-not (Test-Path (Join-Path $AppDir 'dist\index.html'))) {
  Write-Host 'Building FormPilot frontend bundle...'
  $env:Path = "$NodeBin;$env:Path"
  & $NpmCmd --prefix $AppDir run build
  if ($LASTEXITCODE -ne 0) {
    Write-Error 'Frontend build failed.'
    exit 1
  }
}

# 4. Launch FormPilot + Mock ERP with validated Node.js 24 runtime (credentials loaded silently from .env)
$env:Path = "$NodeBin;$env:Path"
$env:GEMINI_BILLING_MODE = 'paid'
$env:FORMPILOT_PORT = "$Port"
$env:FORMPILOT_ERP_PORT = "$ErpPort"
$env:FORMPILOT_DATA_DIR = $DataDir
$env:FORMPILOT_VISUAL = '1'

Remove-Item -Force $LogOut, $LogErr -ErrorAction SilentlyContinue

Write-Host "Starting FormPilot on http://127.0.0.1:$Port (Mock ERP on http://127.0.0.1:$ErpPort)..."
$proc = Start-Process -FilePath $NodeExe `
  -ArgumentList '--env-file-if-exists=../.env', 'src/server.ts' `
  -WorkingDirectory $AppDir `
  -RedirectStandardOutput $LogOut `
  -RedirectStandardError $LogErr `
  -WindowStyle Hidden `
  -PassThru

# 5. Poll readiness of BOTH FormPilot and Mock ERP
$ready = $false
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline) {
  if ($proc.HasExited) { break }
  if (Test-FormPilotReady $Port $ErpPort) {
    $ready = $true
    break
  }
  Start-Sleep -Milliseconds 300
}

if (-not $ready) {
  if (-not $proc.HasExited) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  }
  Write-Error 'FormPilot did not become ready within 20 seconds.'
  if (Test-Path $LogErr) {
    $errText = Get-Content $LogErr -Raw -ErrorAction SilentlyContinue
    if ($errText) { Write-Host "Startup error: $($errText.Trim())" }
  }
  exit 1
}

@{
  pid = $proc.Id
  port = $Port
  erpPort = $ErpPort
  dataDir = $DataDir
  startedAt = (Get-Date).ToString('o')
} | ConvertTo-Json | Set-Content -Path $PidFile -Encoding utf8

$uiUrl = "http://127.0.0.1:$Port"
$erpUrl = "http://127.0.0.1:$ErpPort/records"

Write-Host ''
Write-Host 'FormPilot is ready.'
Write-Host "  Dashboard      : $uiUrl"
Write-Host "  Mock ERP       : $erpUrl"
Write-Host "  Demo data dir  : $DataDir"
if ($env:FORMPILOT_ENABLE_LIVE_GEMINI -eq '1') {
  Write-Host "  Stage 5 ledger : $(Join-Path $Root 'evidence\stage5\request-ledger.sqlite')"
} else {
  Write-Host '  Gemini         : paused'
}
Write-Host "  Process ID     : $($proc.Id)"
Write-Host "  Stop cleanly   : Run Stop-FormPilot.cmd -DataDir `"$DataDir`""
Write-Host ''

if (-not $NoBrowser) {
  Start-Process $uiUrl
}
exit 0
