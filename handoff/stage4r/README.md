# Stage 4R Independent Fixture Authoring Handoff

Use a separate ChatGPT Temporary Chat (without access to this repository, prior fixtures, prompts, or outcomes) to author the 8 browser-only scenarios specified in [FIXTURE-CONTRACT.md](FIXTURE-CONTRACT.md).

1. Upload only `FIXTURE-CONTRACT.md` from the isolated handoff folder into a fresh ChatGPT Temporary Chat.
2. Paste the copy-ready authoring prompt from `AUTHORING-PROMPT.txt`.
3. Save the returned `fixtures.json` and `oracle.json` (and optional `SHA256SUMS.txt`) into ignored `stage4r-inbox/` in the repository root.
4. Resume scoring in the repository root with Node.js 24, `GEMINI_BILLING_MODE=paid`, and `FORMPILOT_MODEL=gemini-3.8-flash`:

```powershell
node --env-file=.env app/benchmark/stage4r.ts score stage4r-inbox
```
