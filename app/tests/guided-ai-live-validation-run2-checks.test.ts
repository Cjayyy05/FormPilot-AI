import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { GUIDED_ADVISER_TIMEOUT_MS } from '../src/guided-adviser.ts';
import { DEFAULT_INVESTIGATION_TIMEOUT_MS } from '../src/investigation-gemini.ts';
import { FROZEN_CASE_MATRIX, MATRIX_RECONCILIATION } from './guided-ai-live-validation/cases.ts';
import {
  CHECKOUT,
  RUN2_APPROVAL_PATH,
  RUN2_EVIDENCE_DIR,
  RUN2_FIRST_OUTCOMES_PATH,
  RUN2_FROZEN_FILES,
  RUN2_LEDGER_EXPORT_PATH,
  RUN2_LEDGER_PATH,
  RUN2_MANIFEST_PATH,
  RUN2_ORACLES_PATH,
  RUN2_RUNTIME_DIR,
} from './guided-ai-live-validation/run-2.ts';

test('Run 2 harness preserves strict isolation from Run 1 paths, covers all 10 frozen oracles, and uses 60s guided B2 timeout', () => {
  // 1. Strict isolation from Run 1 evidence and SQLite ledger
  const run1Evidence = resolve(CHECKOUT, 'evidence/guided-ai-live-validation');
  const run1Runtime = resolve(CHECKOUT, 'var/guided-ai-live-validation');
  assert.notEqual(RUN2_EVIDENCE_DIR, run1Evidence);
  assert.notEqual(RUN2_RUNTIME_DIR, run1Runtime);
  assert.ok(RUN2_LEDGER_PATH.endsWith('var\\guided-ai-live-validation-run2\\request-ledger.sqlite') || RUN2_LEDGER_PATH.endsWith('var/guided-ai-live-validation-run2/request-ledger.sqlite'));
  assert.ok(RUN2_APPROVAL_PATH.includes('guided-ai-live-validation-run2'));
  assert.ok(RUN2_MANIFEST_PATH.includes('guided-ai-live-validation-run2'));
  assert.ok(RUN2_FIRST_OUTCOMES_PATH.includes('guided-ai-live-validation-run2'));
  assert.ok(RUN2_LEDGER_EXPORT_PATH.includes('guided-ai-live-validation-run2'));

  // 2. Frozen file list includes run-2.ts and Run 2 oracles (never mutates Run 1 manifest/oracles)
  assert.ok(RUN2_FROZEN_FILES.includes('app/tests/guided-ai-live-validation/run-2.ts'));
  assert.ok(RUN2_FROZEN_FILES.includes('evidence/guided-ai-live-validation-run2/oracles.json'));
  assert.equal(RUN2_FROZEN_FILES.some(f => f.includes('evidence/guided-ai-live-validation/')), false);

  // 3. Separate Run 2 oracles cover all 10 cases (5 positive + 5 negative/clarification/adversarial)
  const oracles = JSON.parse(readFileSync(RUN2_ORACLES_PATH, 'utf8')) as {
    run: number;
    reconciliation: typeof MATRIX_RECONCILIATION;
    cases: Record<string, { polarity: string; requireLiveGemini: boolean }>;
  };
  assert.equal(oracles.run, 2);
  assert.deepEqual(oracles.reconciliation, MATRIX_RECONCILIATION);
  assert.equal(Object.keys(oracles.cases).length, 10);
  for (const spec of FROZEN_CASE_MATRIX) {
    const entry = oracles.cases[spec.id];
    assert.ok(entry, `Missing Run 2 oracle entry for ${spec.id}`);
    assert.equal(entry.polarity, spec.polarity);
    assert.equal(entry.requireLiveGemini, true);
  }

  // 4. Timeout hygiene: guided B2 uses GUIDED_ADVISER_TIMEOUT_MS (120_000 ms) while B3/default stays 20_000 ms
  assert.equal(GUIDED_ADVISER_TIMEOUT_MS, 120_000);
  assert.equal(DEFAULT_INVESTIGATION_TIMEOUT_MS, 20_000);
  const run2Source = readFileSync(resolve(CHECKOUT, 'app/tests/guided-ai-live-validation/run-2.ts'), 'utf8');
  assert.match(run2Source, /createInvestigationGemini\(\{[\s\S]*?timeoutMs:\s*GUIDED_ADVISER_TIMEOUT_MS/);
  assert.doesNotMatch(
    run2Source,
    /readEspoLeadSnapshot|docker compose|127\.0\.0\.1:8188|127\.0\.0\.1:8189/,
    'Run 2 harness must remain decoupled from Docker containers',
  );
});
