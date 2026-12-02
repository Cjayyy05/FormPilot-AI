# Final Stage 5M-F reproduction

Run from the isolated checkout with only the existing dependencies and the existing lab configuration. Use the normal command approval mechanism for Docker and loopback browser access. Keep lab credentials in the ignored local files.

```powershell
$node24 = (Resolve-Path '../../.tools/runtime/node_modules/node-win-x64/bin/node.exe').Path
$env:Path = (Split-Path -Parent $node24) + ';' + $env:Path
$env:FORMPILOT_ENABLE_LIVE_GEMINI = '0'
$npmCli = Join-Path (Split-Path -Parent (Get-Command npm.cmd).Source) 'node_modules/npm/bin/npm-cli.js'
& $node24 --version
& $node24 $npmCli --prefix app run check
& $node24 $npmCli --prefix app run build
& $node24 $npmCli --prefix app test
& $node24 --test --test-concurrency=1 app/tests/stage5k.test.ts app/tests/stage5l.test.ts app/tests/stage5m.test.ts app/tests/stage5mf.test.ts app/tests/stage5mf-final.test.ts
```

Start and stop the same nine existing runtime containers listed in the [previous reproduction commands](../continuation-commands.md). This continuation used the existing synthetic grants. It did not rerun role provisioning.

```powershell
$env:FORMPILOT_ERPNEXT_EVIDENCE_DIR = 'evidence/stage5m-f/final-qualification/erpnext-dashboard-accepted'
& $node24 app/tests/stage5mf-erpnext-dashboard.ts
$env:FORMPILOT_DOLIBARR_EVIDENCE_DIR = 'evidence/stage5m-f/final-qualification/dolibarr-accepted'
& $node24 app/tests/stage5mf-dolibarr-dashboard.ts
```

Each harness uses a newly isolated FormPilot database. Choose new output directories for subsequent runs to preserve these captures. The ERPNext harness drives the actual dashboard and uses the separate process trust input for the following reviewed browser POST operations.

| Purpose | Exact path |
| --- | --- |
| Read only with exactly one `doctype=Item Group` form parameter | `/api/method/frappe.desk.treeview.get_children` |
| Read only with exactly one `doctype=Item Group` form parameter | `/api/method/frappe.desk.reportview.get` |
| Read only with exactly one `doctype=Item Group` form parameter | `/api/method/frappe.desk.reportview.get_count` |
| Read only with exactly one `doctype=Item Group` form parameter | `/api/method/frappe.desk.listview.get_list_settings` |
| Suppressed | `/api/method/erpnext.accounts.utils.get_fiscal_year` |
| Suppressed | `/api/method/frappe.desk.doctype.notification_log.notification_log.get_notification_logs` |
| Suppressed | `/api/method/frappe.desk.doctype.event.event.get_events` |
| Suppressed | `/api/method/frappe.desk.desktop.get_workspace_sidebar_items` |
| Suppressed | `/api/method/frappe.desk.desktop.get_desktop_page` |
| Suppressed | `/api/method/frappe.desk.doctype.route_history.route_history.deferred_insert` |
| Suppressed | `/api/method/frappe.model.utils.user_settings.save` |

For ordinary startup, the deployment owner supplies the approved local policy JSON through `FORMPILOT_BYOA_OFFLINE_READ_POSTS`. The `read` list contains objects with `url`, `formField` and `equals`. The `suppress` list contains full local HTTP URLs. Prefix each reviewed path with `http://127.0.0.1:8190`. Use `doctype` as the form field and `Item Group` as its exact value. Enter the application and workflow configuration through the dashboard as shown in the harness.

The Linux Chromium prerequisite was inspected without downloads. The local Playwright installer ran with `--dry-run`.

```powershell
docker info --format '{{.OSType}} {{.Architecture}} {{json .SecurityOptions}}'
docker image ls --digests --no-trunc --format '{{.Repository}}:{{.Tag}} {{.Digest}} {{.ID}} {{.Size}}'
docker network inspect none --format '{{.Name}} {{.Driver}} {{.Internal}}'
$env:PLAYWRIGHT_HOST_PLATFORM_OVERRIDE = 'ubuntu24.04-x64'
& $node24 ../../node_modules/playwright/cli.js install --dry-run chromium
```

[Runner prerequisite decision](../../../docs/STAGE5M-F-SECURITY-VERIFICATION.md#final-runner-prerequisite-check)
