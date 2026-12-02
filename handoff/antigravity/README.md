# Independent fixture authoring handoff

Open Gemini Antigravity in a new empty workspace outside this repository. Copy only this README and `FIXTURE-CONTRACT.md` into it. Do not grant it access to the FormPilot working tree, prompts, aliases, implementation or prior results. This package can be prepared while live work is paused. Return the generated files only after Codex records the live-calibrated freeze.

## Copy-ready prompt for Gemini Antigravity

```text
Author the independent held-out fixture package for the FormPilot AI Stage 2 experiment. Work only in this isolated empty workspace. Read FIXTURE-CONTRACT.md, which is the full public contract. Do not read, search for, modify, or run the FormPilot repository, baseline code, recovery code, prompts, API tools, or existing test evidence. Do not make Gemini Developer API calls for this task.

Create fixtures.json with exactly 14 synthetic cases and independently author oracle.json. Implement the approved categories and distribution in the contract. Include a normal accessible form, renamed labels with meaningful semantic evidence, ordinary ID changes, a realistic legacy ID-dependent variation, combinations, both informational popup styles, and both ambiguity types. Use plausible distractors and distinct invoice values. Pick opaque binding strings that reveal no business meaning in the browser. Preserve recoverability wherever the case expects a correct draft. Never engineer a case around guesses about the baseline or model prompt.

For the oracle, manually verify the intended business field, expected value, and opaque binding for each required field, and record why each of the ambiguity cases must stop in the corresponding fixture description. Include the required authorship notes. Save SHA256SUMS.txt for the exact bytes of both JSON files. Leave the three files in this workspace and report their names and hashes. Do not send the files anywhere or open the FormPilot working tree.
```

## Return and continuation

After Codex confirms that `evidence/live/freeze.json` exists, copy `fixtures.json`, `oracle.json`, and `SHA256SUMS.txt` into the ignored `holdout-inbox` folder in FormPilot AI without opening them in the implementation chat. Then tell Codex:

```text
The independently authored Gemini Antigravity holdout package is in holdout-inbox. Verify its hashes and the frozen implementation, then run the approved Stage 2 paired evaluation with npm.cmd run score -- holdout-inbox. Preserve the first results and stop before Stage 3.
```
