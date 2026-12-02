# Offline verification — Focused B3 Repair and Targeted Qualification

Candidate `bf39646bda1c0db13dc5ae29c340016beb7f15b8` on `codex/formpilot-investigation-attended-byoa` (`var/stage5mf-checkout`). Manifest SHA-256: `1cb9c4dd2132a79608b712a5819b096b32e57b6e9c12ec827481879061d7c80f` (26 files). Prior closed qualification remains preserved at `54fa06254ae7ef088d7c7570a9b4d2c7be4adf42`.

| Check | Command / Scope | Outcome |
| --- | --- | --- |
| TypeScript | `npm --prefix app run check` | Passed (`0` errors) |
| Production build | `npm --prefix app run build` | Passed (existing >500 kB chunk advisory retained) |
| Full suite (sandboxed) | `npm --prefix app test` (`FORMPILOT_ENABLE_LIVE_GEMINI=0`) | `73/74` passed; `attended-https.test.ts` failed only on MSYS2 `openssl.exe` (`0xC0000142`) inside sandbox |
| Attended HTTPS (host runtime) | `node --test app/tests/attended-https.test.ts` | `1/1` passed (`mediation: 51, blocked: 19, forwards: 0, fixtureRows: 1`) |
| Combined full regression | All `app/tests/*.test.ts` | **74/74 passed** (68 baseline + 6 new B3 repair tests) |
| Focused investigation + SDK | `investigation*.test.ts` + `live-investigation*.test.ts` | **20/20 passed** (intercepted HTTP, 0 live Gemini calls) |
| Offline B1 reference | `run.ts --offline` + `score.ts --offline` | **2/2 passed** (`offline-reference-passed`, 0 model calls) |
| Isolated ledger & gate | `run.ts --init-ledger` + `run.ts --live` | `0` attempts; `--live` refused cleanly without exact owner approval |
| Dashboard walkthroughs | `investigation-demo.ts --capture` & `--capture --custom` | Passed (desktop dark + light mobile + 5/5 custom replay) |

## Preserved First Failures and Corrective Reruns

1. Legacy B3 structured-JSON wire mocks (`live-investigation-checks.test.ts`, `live-investigation-contract.test.ts`) failed `4/14` immediately after switching B3 to native function calling; updated mocks to assert native `functionDeclarations`, `FunctionCallingConfigMode.ANY`, `thoughtSignature` echo-back, and `functionResponse` parts.
2. Initial native B3 multi-turn run failed `3/14` because `8,586` bytes of verbose function declarations tripped the conservative `/ 2` byte-to-token pre-flight cap on Turn 2 and `reply.text` triggered an SDK non-text-part warning. Compacted descriptions, refined the pre-flight upper bound, and read text length directly from text parts -> `14/14` passed with zero warnings.
3. Initial `live-investigation-b3-repair.test.ts` failed `2/6` (activity list included the trailing deterministic `dependencies` entry) and then `1/6` (`preserve-identifier` is disallowed for `type: 'text'` by `validateDraft`). Scoped activity assertions to `origin === 'model'`, restricted Scenario B's oracle to `['trim']`, and added explicit negative validation coverage for `preserve-identifier` -> `6/6` passed.
4. `attended-https.test.ts` failed inside the Windows sandbox (`openssl.exe` exit `3221225794`) and passed `1/1` directly on host Node.js `v24.22.3`.
