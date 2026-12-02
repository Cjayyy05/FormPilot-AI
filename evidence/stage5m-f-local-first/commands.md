# Reproduce the local-first evidence

Run from the isolated Stage 5M-F checkout with the installed Windows Chromium, dependencies and existing loopback labs. Keep synthetic lab passwords in their ignored local configuration. These checks use injected advisers and disposable fixture submissions.

```powershell
$node24 = (Resolve-Path '../../.tools/runtime/node_modules/node-win-x64/bin/node.exe').Path
$env:Path = (Split-Path -Parent $node24) + ';' + $env:Path
$env:FORMPILOT_ENABLE_LIVE_GEMINI = '0'
npm.cmd --prefix app run check
npm.cmd --prefix app run build
npm.cmd --prefix app test
```

To exercise historical compatibility on the actual Stage 5K data, copy the local Stage 5K SQLite database to the corresponding ignored location in the isolated checkout. Compare the source SHA-256 before and after. The migration test operates on a further temporary copy.

Start only the existing lab containers on Docker's local engine. Refresh the read-only Dolibarr source, account grant and unique-index observations before using them as administrative input. The scripts load the synthetic local login configuration from the adjacent lab directories.

```powershell
docker start formpilot-dolibarr-db-1 formpilot-dolibarr-app-1 formpilot-dolibarr-loopback-1 formpilot-erpnext-db-1 formpilot-erpnext-redis-cache-1 formpilot-erpnext-redis-queue-1 formpilot-erpnext-backend-1 formpilot-erpnext-frontend-1 formpilot-erpnext-loopback-1

$env:FORMPILOT_DOLIBARR_EVIDENCE_DIR = 'evidence/stage5m-f-local-first'
$env:FORMPILOT_ERPNEXT_EVIDENCE_DIR = 'evidence/stage5m-f-local-first/erpnext-dashboard'
& $node24 app/tests/stage5mf-dolibarr-dashboard.ts --local-first
& $node24 app/tests/stage5mf-erpnext-dashboard.ts --local-first

$env:FORMPILOT_LOCAL_FIRST_FIXTURE_EVIDENCE = (Resolve-Path 'evidence/stage5m-f-local-first').Path
& $node24 --test --test-concurrency=1 app/tests/stage5m.test.ts
```

Use a fresh evidence directory for a new replay to preserve the first screenshots and traces. Supply the reviewed Dolibarr audit files in that directory before the harness starts. The evidence files record the authority inputs and qualification window for this run. [Dolibarr harness](../../app/tests/stage5mf-dolibarr-dashboard.ts) · [ERPNext harness](../../app/tests/stage5mf-erpnext-dashboard.ts)

After the browser checks, compare read-only business record counts to the preflight observations. Stop only the specific lab containers started for this run. Preserve existing volumes and records.
