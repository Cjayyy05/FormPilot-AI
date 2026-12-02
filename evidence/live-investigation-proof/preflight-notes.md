# Focused proof preflight evidence

Frozen implementation `0d459fb745686e27a3ca8c5c15bfd48031335d65`. The accepted offline implementation is `e462a3a1fc8358e26e74aaeda76041526d0b84bd`, with prior reports at `cb1afaaf8789afc9587a5b2558a9fad1162907b0`. The SHA-256 of the [manifest](manifest.json) is `054d720bb0ddb1d629674ce71908908d44b64626b6d54f728d006e4c8a7ef9e4`.

## Offline checks

- Node.js 24.22.3 resolved installed Google GenAI 3.6.1, Playwright 1.65.1 and Zod 4.6.7 through the checkout's normal module resolution. The first direct-path version probe used the wrong local package directory. Module-resolution-based inspection returned the installed versions with no dependency changes.
- The initial TypeScript check reported that an empty alternatives array inferred `never[]` in the synthetic replay builder. Declaring the fixture alternatives as a string array corrected it. The subsequent TypeScript check and production build passed. The existing Vite chunk advisory remains visible.
- Five new B1 preflight cases completed with zero model usage, zero altered run/workflow/queue/reservation snapshots and zero business writes. The separate preflight replay scored five corrected outcomes against its oracle. The main B1 behavior and the engineering replay have separate entries in the comparison. [Preflight results](preflight-comparison.json)
- Nine focused tests passed, including the SDK wire-contract test, the isolated per-arm budget and uncertainty stop, and accepted investigation and recovery regressions. The wire test intercepts the provider transport. It verifies the exact outbound model, request settings, model-action path, typed tool results, separate metering and denial without approval. This is not a live model result.
- The full offline suite passed **63/63**, comprising the 61 accepted regressions and two focused proof tests, with zero failures, skips or cancellations. The stable dashboard walkthrough passed its scope, injected B3 activity, damage counts, replay and responsive checks. [Verification totals and log hashes](preflight-verification.json) · [Stable offline dashboard](offline-stable-demo-light-mobile.png)
- Invocation with no owner-approval file exited at the gate. The isolated SQLite ledger still reported zero attempts. No test enabled live Gemini dispatch or used an earlier allowance. [Provider registry check](provider-metadata.json)

## Reproduction

Use the existing Node.js and Chromium. The focused and full application tests need access to their disposable loopback servers. Keep the approval file absent during the offline commands.

```powershell
$env:Path = "$(Resolve-Path '../../.tools/runtime/node_modules/node-win-x64/bin');$env:Path"
$env:PLAYWRIGHT_BROWSERS_PATH = (Resolve-Path '../../node_modules/playwright-core/.local-browsers').Path
$env:FORMPILOT_ENABLE_LIVE_GEMINI = '0'
$env:npm_config_update_notifier = 'false'
npm.cmd --prefix app run check
npm.cmd --prefix app run build
npm.cmd --prefix app test
node --test app/tests/live-investigation-checks.test.ts app/tests/investigation.test.ts app/tests/investigation-continuation.test.ts
node app/tests/live-investigation/proof.ts --init-ledger
node app/tests/live-investigation/proof.ts --offline
```

Use the output directory printed by the offline runner with `node app/tests/live-investigation/score.ts <output-directory> --preflight`. The API registry-only check uses `node app/tests/live-investigation/provider-metadata.ts` and sends no prompt. Raw logs and the empty production-proof ledger schema are retained under `var/live-investigation-proof`. The prior benchmark files, previous results and accepted screenshots remain unchanged.
