# Stage 5M-F continuation reproduction

Run from the isolated checkout. Use the existing lockfile installation, the built-in loopback fixtures and the existing local application labs. Keep the environment values and container credentials on the machine. Run the lab and loopback commands through the normal command approval mechanism when sandbox escalation applies.

## Runtime and regression

```powershell
$node24 = (Resolve-Path '../../.tools/runtime/node_modules/node-win-x64/bin/node.exe').Path
$env:Path = (Split-Path -Parent $node24) + ';' + $env:Path
$env:FORMPILOT_ENABLE_LIVE_GEMINI = '0'
$npmCli = Join-Path (Split-Path -Parent (Get-Command npm.cmd).Source) 'node_modules/npm/bin/npm-cli.js'
& $node24 --version
& $node24 $npmCli --prefix app run check
& $node24 $npmCli --prefix app run build
& $node24 $npmCli --prefix app test
& $node24 --test --test-concurrency=1 app/tests/stage5k.test.ts app/tests/stage5m.test.ts app/tests/stage5mf.test.ts
```

## Existing labs and offline browser checks

```powershell
docker start formpilot-dolibarr-db-1 formpilot-dolibarr-app-1 formpilot-dolibarr-loopback-1 formpilot-erpnext-db-1 formpilot-erpnext-redis-cache-1 formpilot-erpnext-redis-queue-1 formpilot-erpnext-backend-1 formpilot-erpnext-frontend-1 formpilot-erpnext-loopback-1
Get-Content -Raw scripts/qualify-erpnext-item-group-roles.py | docker exec -i -w /home/frappe/frappe-bench/sites formpilot-erpnext-backend-1 ../env/bin/python -
& $node24 app/tests/stage5mf-lab-observation.ts dolibarr
& $node24 app/tests/stage5mf-dolibarr-dashboard.ts
& $node24 app/tests/stage5mf-lab-observation.ts erpnext
```

The harness reads the saved Dolibarr role and unique-index observations as independent audit inputs. Refresh those inputs from the same lab before reusing the proof after any change to target permissions, tenant, schema or operation. The harness creates a new FormPilot data directory and removes it after recording the results. It loads local lab passwords from the ignored lab configuration.

## Read-only counts and cleanup

```powershell
@'
SELECT COUNT(*) AS dolibarr_third_parties FROM llx_societe;
SELECT COUNT(*) AS continuation_candidates FROM llx_societe WHERE code_client IN ('FP-5MF-DASH-RECORD','FP-5MF-DASH-DRY','FP-5MF-DASH-PDF','FP-5MF-DASH-BATCH','FP-5MF-OBSERVE-ONLY');
SHOW INDEX FROM llx_societe WHERE Key_name = 'uk_societe_code_client';
'@ | docker exec -i formpilot-dolibarr-db-1 sh -c 'mariadb -B -uroot -p"$MARIADB_ROOT_PASSWORD" "$MARIADB_DATABASE"'
docker exec formpilot-erpnext-backend-1 bench --site frontend execute frappe.db.count --kwargs '{"dt":"Item Group"}'
docker exec formpilot-erpnext-backend-1 bench --site frontend execute frappe.db.count --kwargs '{"dt":"Issue"}'
docker exec formpilot-erpnext-backend-1 bench --site frontend execute frappe.db.sql --args '["SHOW INDEX FROM `tabItem Group`"]'
docker stop formpilot-dolibarr-loopback-1 formpilot-dolibarr-app-1 formpilot-dolibarr-db-1 formpilot-erpnext-loopback-1 formpilot-erpnext-frontend-1 formpilot-erpnext-backend-1 formpilot-erpnext-redis-queue-1 formpilot-erpnext-redis-cache-1 formpilot-erpnext-db-1
docker ps -a --format '{{.Names}} {{.Status}}' | Where-Object { $_ -match '^formpilot-(dolibarr|erpnext)-' }
```

[Dashboard trace](dolibarr-dashboard-node24.txt) · [ERPNext observation](erpnext-item-group-final.txt) · [Counts and indexes](continuation-lab-counts.txt) · [Stopped lab state](continuation-lab-stop.txt)
