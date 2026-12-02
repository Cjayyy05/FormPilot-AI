$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$data = Join-Path $root ('var\launcher-test-' + [guid]::NewGuid())
$oldVisual = $env:FORMPILOT_VISUAL
$oldKey = $env:GEMINI_API_KEY
$portHolder = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$portHolder.Start()
$occupied = $portHolder.LocalEndpoint.Port

try {
  $env:FORMPILOT_VISUAL = '0'
  $env:GEMINI_API_KEY = 'test-only-not-a-live-key'
  & "$root\Start-FormPilot.cmd" -NoBrowser -DataDir $data -Port $occupied -ErpPort ($occupied + 1)
  if ($LASTEXITCODE -ne 0) { throw 'Launcher failed.' }

  $pidFile = Join-Path $data 'formpilot.pid.json'
  $instance = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
  if ($instance.port -eq $occupied -or $instance.dataDir -ne $data) { throw 'Launcher did not isolate the test state and ports.' }
  $dashboard = "http://127.0.0.1:$($instance.port)"
  $mockErp = "http://127.0.0.1:$($instance.erpPort)"
  $runs = Invoke-RestMethod "$dashboard/api/runs"
  if (-not $runs.visualAvailable -or $runs.erpOrigin -ne $mockErp -or @($runs.runs).Count -ne 0) {
    throw 'One clean instance must advertise both targets.'
  }
  if ((Invoke-WebRequest "$mockErp/records" -UseBasicParsing).StatusCode -ne 200) { throw 'DOM mock ERP did not respond.' }

  & "$root\Start-FormPilot.cmd" -NoBrowser -DataDir $data
  if ($LASTEXITCODE -ne 0) { throw 'Second launch failed.' }
  $reused = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
  if ($reused.pid -ne $instance.pid -or $reused.port -ne $instance.port) { throw 'Second launch did not reuse the tracked instance.' }

  & "$root\Stop-FormPilot.cmd" -DataDir $data
  if ($LASTEXITCODE -ne 0 -or (Test-Path -LiteralPath $pidFile) -or (Get-Process -Id $instance.pid -ErrorAction SilentlyContinue)) {
    throw 'Scoped stop did not remove the tracked test process.'
  }
  if ($portHolder.LocalEndpoint.Port -ne $occupied) { throw 'The unrelated listener was affected.' }
  Write-Host 'PASS: one launch serves DOM and visual, uses isolated state, avoids an occupied port, reuses the same process and stops it by data directory.'
} finally {
  if ($pidFile -and (Test-Path -LiteralPath $pidFile)) { & "$root\Stop-FormPilot.cmd" -DataDir $data }
  $portHolder.Stop()
  $env:FORMPILOT_VISUAL = $oldVisual
  $env:GEMINI_API_KEY = $oldKey
}
