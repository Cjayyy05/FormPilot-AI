# Independent FormPilot Stage 4 authoring

Open a new Antigravity project with only this folder attached. Read `FIXTURE-CONTRACT.md`. Do not open the FormPilot repository or attach the previous holdouts. Put the returned package under `out/`. Copy the package to FormPilot's ignored `stage4-inbox/` after it is complete. The test operator will confirm the paths and run the frozen benchmark.

## Copy-ready prompt

> Independently author the 20 fresh FormPilot Stage 4 cases specified in `FIXTURE-CONTRACT.md`. Work only in this isolated project. Use synthetic supplier invoices, both live-test PDF types, plausible business forms, and the exact category distribution. Create `out/fixtures.json`, `out/oracle.json`, the 20 PDFs, and `out/SHA256SUMS.txt` for those 22 files. Use offline local PDF generation and compute hashes after the final writes. Check that the scanned PDFs are raster-only and the text PDFs have selectable text. Establish the expected invoice values and field bindings separately and check them against each synthetic source. Do not inspect or modify FormPilot, its scoring files, prompts, baseline aliases, historical fixtures, or current runs. Do not tune the cases to favor either arm or make Gemini Developer API calls. Report counts, PDF-type counts, filenames, and hashes without posting cases or oracle values in chat.

## Codex continuation prompt

> The independently authored Stage 4 package is complete in `stage4-inbox`. Resume from the preserved Stage 4 freeze. Verify the package and run the approved paired evaluation before secondary experiments. Keep the oracle outside recovery inputs and preserve first results. Keep the shared limits at 80 requests and US$1 estimated. Stage 5 remains outside scope.
