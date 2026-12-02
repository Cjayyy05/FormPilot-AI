# Consolidated continuation verification

The continuation implementation is `fb605b77919f087df0748a2cead297bab2401c1f`. The record-identity and investigation boundary follow-up is `e462a3a1fc8358e26e74aaeda76041526d0b84bd`. Earlier consolidated checkpoints, the existing 58 passing regressions and the read-only historical data copy remain available. [Requirement matrix](../../docs/CONSOLIDATED-REQUIREMENT-EVIDENCE.md)

## Investigation and historical compatibility

- The focused run passed seven tests, including the copied historical Stage 5K database and exact fingerprints of the original run, event, workflow and mapping tables. The built-in reader tests cover six distinct Snipe-IT and EspoCRM fixture identities, repeated numeric IDs in different adapters, current matches, changed values, unavailable reads and a mismatched original record ID. The normal ERP browser reader, disposable BYOA independent reader, and canvas line-level comparison are included in the integration tests.
- The original workflow-binding demo still uses its five-record synthetic cohort and original failure plus four controls. Current evidence remains two matches, two discrepancies and one unavailable record. The fixture supplies an independent later-edit observation for one discrepancy and preserves a separate legacy dependency gap.
- The custom replay acceptance covers three suites of five cases each. Extraction normalization, extraction binding and semantic contract correction each changed the original case from fail to pass. Each suite preserved the prior success, missing-input stop, ambiguous-meaning stop and safety control. The extraction binding uses a separately labeled revised injected response. The run, workflow, queue and reservation rows stayed exact. The synthetic recovery targets recorded zero consequences and the ledger recorded zero model calls.
- Case coverage includes separate read authorization, scoped argument denial, competing hypotheses with validated references, a rejected fabricated finding, the model and tool caps, cancelled in-flight usage and restart behavior. Subsequent observations are appended and can be reopened without rewriting the original observation. [Final focused run](focused-final.txt)

## Browser and HTTPS evidence

- The shared-mapping walkthrough verified B3's injected tool activity and the original replay in desktop dark and mobile light layouts. The custom normalization and semantic screenshots exercise the public case API and actual form controls with production client assets. The visual check includes 390 px viewport overflow and browser errors.
- The attended browser fixture verified TLS hostname and trust, exact route/method and pre-transmission redirect policy, wrong tenant and wrong operator/reader account, expired authentication, held-payload and semantic conflict, independent lookup ambiguity, blocked unsafe read-like POST and no credentials or session cookies in reported evidence. It denied mixed/private/link-local/changed resolver answers through injected address validation. The attended connection path was confined to the exact local TLS fixture.
- No-proxy and bad-proxy controls measured connection attempts separately from HTTP arrivals. The no-proxy control opened one TCP connection and sent zero HTTP requests. The bad-proxy control opened zero target connections and sent zero HTTP requests. The fixture retained its one seed row and observed zero consequential arrivals.

[Extraction replay dark](extraction-replay-dark.png) · [Extraction replay mobile light](extraction-replay-light-mobile.png) · [Semantic replay dark](semantic-replay-dark.png) · [Semantic replay mobile light](semantic-replay-light-mobile.png) · [Attended preparation](attended-https-prepared.png)

## Existing local targets

The qualified Dolibarr and ERPNext dashboards passed direct and queued preparation against the existing installations. Each target used two injected extractions and zero live calls, and each forwarded zero consequential operations. Independent SQL reads established one Dolibarr third party and six ERPNext Item Groups both before and after. Both existing projects were returned to their prior stopped state. The walkthrough reused the previously reviewed Dolibarr authority, index and native acknowledgement evidence. [Counts and forwarding](existing-labs-summary.json) · [Dolibarr PDF preparation](dolibarr-pdf-preparation.png) · [ERPNext queued preparation](erpnext-batch-preparation.png)

The separate disposable Dolibarr regression passed its 18 acknowledgement cases and additional safety cases. The successful case used an exact relative `302` Location and independent stable-ID/canonical readback. The retained assertions cover reservation consumption, no acknowledgement redirect followed by the browser and no second release. [302 outcomes](dolibarr-302-summary.json)

## Integration results

Node.js 24.22.3 passed TypeScript and the production build. Vite emitted its size advisory for the approximately 501 KB minified client chunk. The first full continuation run passed 60 tests. The next full run included the canvas line-level regression and passed 61/61. The final historical identity checkpoint passed 7/7 focused and 61/61 full tests with zero failures, skips or cancellations. Observations of an unrelated ID remain available as incomplete evidence and cannot count as a discrepancy in the verified record. The plan attachment matched the copied plan's SHA-256 before staging. Git showed no differences to the accepted benchmark sources, prior evidence or Stage 5N proposals. [Run results and log fingerprints](run-results.json)

## First failures and corrective reruns

| First observation | Correction and result |
| --- | --- |
| The first TypeScript check found an implicit recursive return type in canonical field projection. A later check rejected a TypeScript parameter property under `erasableSyntaxOnly`. | Added an explicit return type and regular class members. TypeScript validation passed. |
| The first focused integration attempt returned `EACCES` connecting to its temporary loopback server. Five offline checks passed independently. | Reran using approved local loopback access. The initial six focused checks passed and the final suite passed seven. [First result](focused-first.txt) |
| Custom browser captures scrolled after submitting the fixture form, so the fixed header appeared mid-image. | Reset scroll and focus before screenshots and repeated the two dark/mobile walkthroughs. The corrected captures are linked above. |
| The workspace Docker probe was denied access to the local named pipe. A later authorized inventory proved the existing target containers were stopped. | Used the approved local Docker access for preparation checks and precise restoration of initial container states. |
| The initial Dolibarr readiness probe timed out before preparation. | The explicit loopback curl readiness check recorded transient 502 and 000 responses before the two labs became ready. Both dashboard runs then passed with unchanged before-and-after counts. |

Raw logs and failed or superseded captures remain in `var/consolidated-continuation`. The first consolidated stage logs remain in `var/consolidated-verification`. The trace links in these reports describe synthetic test state. These runs made zero live Gemini requests, spent US$0.00, and performed zero real consequential operations.

## Reproduce

From the isolated checkout, use the existing Node.js 24.22.3 runtime and Chromium. The browser test runner requires loopback socket access.

```powershell
$env:Path = "$(Resolve-Path '../../.tools/runtime/node_modules/node-win-x64/bin');$env:Path"
$env:PLAYWRIGHT_BROWSERS_PATH = (Resolve-Path '../../node_modules/playwright-core/.local-browsers').Path
$env:FORMPILOT_ENABLE_LIVE_GEMINI = '0'
$env:npm_config_update_notifier = 'false'
npm.cmd --prefix app run check
npm.cmd --prefix app run build
npm.cmd --prefix app test
node --test app/tests/investigation.test.ts app/tests/investigation-continuation.test.ts
node app/tests/investigation-demo.ts --capture
node app/tests/investigation-demo.ts --capture --custom
node app/tests/investigation-demo.ts --capture --custom --semantic
$env:FORMPILOT_DOLIBARR_302_FIXTURE = '1'
node --test --test-name-pattern='generic BYOA' app/tests/stage5m.test.ts
```

Set fresh output directories with `FORMPILOT_INVESTIGATION_SCREENSHOTS` and `FORMPILOT_ATTENDED_SCREENSHOTS` to preserve earlier captures. Use the [qualified local lab commands](../stage5m-f-local-first/commands.md) for the separate Dolibarr and ERPNext preparation-only walkthroughs. Those scripts use the existing loopback environments and separate operator/reader accounts.
