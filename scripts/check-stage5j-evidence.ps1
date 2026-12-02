[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
function Check-File([string]$file,[string]$expected) {
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $expected) { throw "Historical checksum mismatch: $file" }
}
$index = Get-Content -Raw (Join-Path $repo 'evidence/stage5h/2026-11-28T18-44-16-267Z/integrity.json') | ConvertFrom-Json
$historical = @($index.indexed) + @($index.priorLiveLedgers)
foreach ($entry in $historical) { Check-File (Join-Path $repo $entry.file) $entry.sha256 }
$visual = Get-Content -Raw (Join-Path $repo 'evidence/stage5fr/original-evidence-hashes.json') | ConvertFrom-Json
foreach ($entry in $visual.psobject.Properties) { Check-File (Join-Path $repo $entry.Name) $entry.Value }
$freeze = Join-Path $repo 'evidence/stage5i/live-validation-2026-11-28T19-43-27-826Z/frozen-eval'
$docs = (Get-Content -Raw (Join-Path $freeze 'freeze-manifest.json') | ConvertFrom-Json).files
foreach ($entry in $docs.psobject.Properties) { Check-File (Join-Path $freeze $entry.Name) $entry.Value }
Check-File (Join-Path $repo 'evidence/stage5i/request-ledger.sqlite') 'ad5469f689a9227632c6d8dea0aaebc18a50eda30f7560405ffbf6728412cfd2'
[pscustomobject]@{ HistoricalIndex=$historical.Count; OriginalVisualEvidence=@($visual.psobject.Properties).Count; Stage5IFreeze=@($docs.psobject.Properties).Count; Stage5ILedger='unchanged' }
