# FormPilot AI

Web forms change. When an RPA script keeps running after a label, control, or business meaning has shifted, it can prepare the wrong record without anyone noticing. FormPilot turns PDFs into reviewable web-form drafts and stops when it can no longer verify what a field means. Operations users can set up repeat workflows on a qualified app without writing selectors or JSON.

## From sample PDF to verified draft

- **Guided Workflow Builder.** Describe the task in plain English, upload a sample PDF, and demonstrate the form in Chromium. FormPilot proposes field bindings from the sample and recording, asks for a decision when values collide, and validates a dry run before activation.
- **Semantic Drift Guard.** Checks recorded controls against the workflow’s business-field contract, then compares the prepared form with the expected record. Missing evidence or conflicting field meaning holds the run for review.
- **Plain-English Incident Investigator.** Ask what happened in a failed run. FormPilot scopes the question to a case, cites execution evidence, and can use an optional Gemini adviser to help interpret it.
- **Guided Recovery.** Preview a proposed change and replay it in a disposable copy. The proposal and the expected outcomes come from separate inputs, so the adviser cannot grade its own fix. A passing replay leaves the published workflow and target records untouched.

## Architecture

```mermaid
flowchart TD
    UI["React dashboard"]
    API["Express API"]
    DB[("FormPilot SQLite<br/>workflows, run evidence, approvals")]
    AI["Optional Gemini adviser"]
    Browser["Playwright · Chromium"]
    Target["Target web app"]
    Records[("Target records<br/>separate database")]

    subgraph Guard["Fail-closed validation boundary"]
        Contract["Zod and deterministic workflow contracts"]
        Review["Semantic checks and canonical draft readback"]
        Approval["Exact per-record approval"]
        Hold["Hold for review"]
        Contract -->|Invalid or ambiguous| Hold
        Review -->|Drift or mismatch| Hold
        Review -->|Verified draft| Approval
    end

    UI --> API
    API <--> DB
    API --> Contract
    API -.->|Request advice| AI
    AI -.->|Untrusted proposal| Contract
    Contract -->|Validated preparation| Browser
    Browser -->|Inspect and prepare| Target
    Target -->|Observed form state| Review
    Approval -->|Authorized Save through browser| Browser
    Target <--> Records
```

**Stack.** Node.js 24 LTS, TypeScript, React 19.3.1, Vite 8.4.0, Express 5.3.0, SQLite through `node:sqlite`, Playwright 1.65.1 with Chromium, and Zod 4.6.7. The Google Gen AI SDK (3.6.1) is used for optional Gemini advice. [Root manifest](package.json) · [Application manifest](app/package.json)

## Engineering evidence

| Check | Verified result |
| --- | --- |
| Frozen Run 4 regression suite | **103/103** across two environments. **102/103** passed in the Windows sandbox, and **1/1** passed on the host for `app/tests/attended-https.test.ts`. [Run 4 report](docs/GUIDED-AI-LIVE-VALIDATION-RUN4-REPORT.md#5-post-run-integrity-build--full-regression-verification) |
| Real Docker targets, offline | **10/10 walkthrough steps each** on **Dolibarr 20.0.2** and **EspoCRM 10.1.4**. Readback verified **0 unauthorized business-record mutations**. The EspoCRM result includes the recheck after fixing composite Name handling. [Dolibarr walkthrough results](evidence/guided-ai-live-validation/offline-real-app-walkthrough/walkthrough-summary.json) · [EspoCRM recheck](evidence/espocrm-policy-fix/walkthrough-summary.json) |
| Setup and recovery effort | For the same five-field invoice task, manual setup to Guided reduced required user-entered configuration fields from **39 to 2**, required technical fields from **11 to 0**, and mandatory interactions from **46 to 13**. Guided Recovery reduced manual JSON payloads from **3 to 0**. These are scripted workflow counts. |
| Run 4 API reliability | **10/10 HTTP 200**, **1.6–7.7 s**, **0 HTTP 504s** on `gemini-3.8-flash`. **US$0.0127** rounded from **US$0.01274250** in metered token costs. [Run 4 report](docs/GUIDED-AI-LIVE-VALIDATION-RUN4-REPORT.md#3-token-usage-exact-usd-expenditure--isolated-ledgers) |
| Run 4 model quality | **7/10 functional passes** (**3/5** positive and **4/5** negative). **0/5** negative cases were silently accepted into application state. [Run 4 report](docs/GUIDED-AI-LIVE-VALIDATION-RUN4-REPORT.md#4-accepted-vs-rejected-outputs--disposable-replay-outcome) |

A guided request using Gemini’s server-side `responseJsonSchema` stalled for **58.252 s** before returning HTTP 504 in Run 3. Run 4 sent JSON without the provider-side schema and kept strict local Zod and workflow-contract validation. Earlier live tests also exposed required-field downgrades in proposed drafts. The merge logic now preserves built-in required fields and their manual-review policy. Offline replay validated a recovery against separately supplied expectations, with the original case going from **Before = fail** to **After = pass**. [Run 4 summary](docs/GUIDED-AI-LIVE-VALIDATION-RUN4-REPORT.md#1-executive-summary)

## Offline quick start

Run from the repository root in Windows PowerShell with **Node.js 24 LTS** and npm. The regression suite uses a desktop session for headed Chromium and OpenSSL for its local HTTPS fixture. Installation downloads the locked packages and Chromium. After setup, the demo and regression suite run without API keys.

```powershell
npm.cmd ci
npm.cmd --prefix app ci
$env:PLAYWRIGHT_BROWSERS_PATH = '0'
npx.cmd playwright install chromium --no-shell
$env:FORMPILOT_ENABLE_LIVE_GEMINI = '0'
$env:FORMPILOT_ALLOW_EXTERNAL_MAIL = '0'
npm.cmd --prefix app run check
npm.cmd --prefix app run build
npm.cmd --prefix app test
$env:FORMPILOT_DATA_DIR = Join-Path $PWD ('var/portfolio-demo-' + [guid]::NewGuid().ToString('N'))
npm.cmd --prefix app start
```

Open [the dashboard](http://127.0.0.1:4174) and select **New workflow → Supplier Invoice Entry**. Upload [the synthetic invoice](demo-invoices/01-normal-meranti.pdf). With Gemini paused, enter the five values from the PDF in the review form. Select **Save reviewed invoice**, then **Start browser automation** to prepare a draft. You can inspect the result before approval. [Mock ERP records](http://127.0.0.1:4175/records) are served separately on loopback. Press **Ctrl+C** in the startup terminal to stop the demo.

See the [offline portfolio walkthrough](docs/PORTFOLIO-DEMO-WALKTHROUGH.md) for guided recording, recovery replay, and real-application preparation evidence.

## Limitations

- Live guided AI passed **7/10** functional cases and is unqualified for unattended production use. `A4-neg` (ambiguous bindings) guessed a mapping and the app blocked it. `B2-pos` (extraction fault) proposed a no-op change that validation rejected. `C-pos` (normalization recovery) abstained, leaving live disposable replay unexercised.
- The offline demo uses deterministic logic. Scripted offline walkthroughs and tests inject mocked AI responses where needed.
- Guided authoring assumes the target app has been qualified. The published setup counts measure workflow steps in scripted runs. A study with nontechnical participants remains pending.

## Copyright

Copyright © 2026 FormPilot AI project owner. All rights reserved. Published for portfolio review and technical evaluation. Commercial use, redistribution, or modification requires prior written permission.
