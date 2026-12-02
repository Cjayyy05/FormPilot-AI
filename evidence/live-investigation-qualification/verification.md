# Offline verification

Candidate `7ef94104f692e5a735fdfdea0af42520b672dd4a` on `codex/formpilot-investigation-attended-byoa`. The qualification manifest covers 27 files with SHA-256 `b636047f411b1e71fea82e87b2dc85a16aec6e4238195fefc71825607e8fde9c`. The original failed proof remains at `5aaff039c8e2caef6f3423d26883c089552ccc3c`. [Manifest](manifest.json) · [Historical report](../../docs/LIVE-INVESTIGATION-PROOF-REPORT.md)

| Check | Result |
| --- | --- |
| Full application regression | **68/68** passed on Node.js 24.22.3, including the 63 historical checks and five new repair checks. Zero skips or cancellations. |
| Focused investigation and SDK verification | **14/14** passed. The SDK used intercepted HTTP with no provider traffic. |
| TypeScript and production build | Passed. Vite retained its bundle-size advisory. |
| Stable offline browser walkthrough | Passed scope review, injected B3 tools, damage counts, disposable replay and responsive light/mobile layout. |
| New B1 references | 2/2 passed with zero model requests, target reads or protected-state changes. [Comparison](b1-comparison.json) |
| Case B disposable replay | A stubbed SDK output proposed the exact normalization change. The original failed its baseline and passed the revised simulation. All four controls kept their expected outcomes across both revisions. |
| Authorization and metering | The live entry point refused dispatch without the new approval. The new SQLite ledger has zero arms and zero attempts. No approval or primary output exists. |
| Historical preservation | Original reports, evidence, scenarios, oracles, runner and scorer match the closeout. The original on-disk ledger matches the recorded SHA-256. |

The first TypeScript pass identified an optional normalization value, a JSON Schema type narrowing and a Node.js strip-only constructor syntax issue. The first offline B1 attempt independently confirmed the constructor issue. Those were corrected before the passing candidate checks. The first SDK-stub pass revealed an incorrect test role example and a B3 context envelope that could exceed its budget. The next run isolated the remaining B3 issue to duplicate or unchanged context. The final bounded-context rerun retains the changed extraction fields and scoped evidence needed for the next turn. The raw logs and their checksums preserve the failures and reruns. [Verification record](verification.json)

The reconstructed Foxtail payload matches the ledger context hash. The generated wire schemas show the revised provider bounds. Provider acceptance of the revised grammar and genuine B3 judgment still require the explicitly approved qualification. [Recorded request reconstruction](foxtail-request-reconstruction.json) · [Revised wire contracts](candidate-wire-contracts.json) · [Signed-in preflight](provider-preflight.json)