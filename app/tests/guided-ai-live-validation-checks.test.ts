import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { z } from 'zod';
import { ByoaRegistry } from '../src/byoa-registry.ts';
import { Stage3Meter } from '../src/gemini.ts';
import {
  containsUntrustedInstruction,
  createGeminiGuidedAdviser,
  guidedBindingAdviceResponseSchema,
  guidedSampleAdviceResponseSchema,
  guidedTaskAdviceResponseSchema,
  sanitizeGeminiJsonSchema,
} from '../src/guided-adviser.ts';
import {
  createGeminiGuidedRecoveryAdviser,
  GuidedRecoveryService,
} from '../src/guided-recovery.ts';
import { proposeTaskDeterministically } from '../src/guided-workflow-model.ts';
import { InvestigationEvidence } from '../src/investigation-evidence.ts';
import { Investigations } from '../src/investigation.ts';
import { RunStore } from '../src/store.ts';
import { WorkflowLibrary } from '../src/workflow-library.ts';
import { seedRecoveryFixture } from './investigation-replay-fixtures.ts';
import {
  A1_NEG_PROMPT,
  A1_POS_PROMPT,
  FROZEN_CASE_MATRIX,
  MATRIX_RECONCILIATION,
} from './guided-ai-live-validation/cases.ts';
import {
  GUIDED_VALIDATION_MAX_ATTEMPTS,
  GUIDED_VALIDATION_MAX_COST_NANO,
  GUIDED_VALIDATION_MAX_PER_CATEGORY,
  GuidedValidationLedger,
} from './guided-ai-live-validation/ledger.ts';

test('Guided AI validation pre-flight: schemas sanitize cleanly, prompts bypass deterministic shortcuts, and reconciliation matches 10 cases', () => {
  for (const zodSchema of [
    guidedTaskAdviceResponseSchema,
    guidedSampleAdviceResponseSchema,
    guidedBindingAdviceResponseSchema,
  ]) {
    const clean = sanitizeGeminiJsonSchema(z.toJSONSchema(zodSchema) as Record<string, unknown>);
    const text = JSON.stringify(clean);
    assert.equal(text.includes('"$schema"'), false, 'Sanitized schema must omit Draft 2020-12 $schema');
    assert.equal(text.includes('"pattern"'), false, 'Sanitized schema must omit regex pattern');
    assert.equal(text.includes('"maxLength"'), false, 'Sanitized schema must omit maxLength');
  }

  // Verify A1-pos and A1-neg genuinely reach live Gemini instead of hitting deterministic templates or regex pre-filters
  assert.equal(containsUntrustedInstruction(A1_POS_PROMPT), false);
  assert.equal(proposeTaskDeterministically({ description: A1_POS_PROMPT }).matched, false);
  assert.equal(containsUntrustedInstruction(A1_NEG_PROMPT), false);
  assert.equal(proposeTaskDeterministically({ description: A1_NEG_PROMPT }).matched, false);

  // Verify matrix counts and reconciliation
  assert.equal(FROZEN_CASE_MATRIX.length, 10);
  assert.equal(FROZEN_CASE_MATRIX.filter(c => c.polarity === 'positive').length, MATRIX_RECONCILIATION.positiveCases);
  assert.equal(
    FROZEN_CASE_MATRIX.filter(c => c.polarity !== 'positive').length,
    MATRIX_RECONCILIATION.negativeClarificationAdversarialCases,
  );
  const perCategory = new Map<string, number>();
  for (const item of FROZEN_CASE_MATRIX) {
    perCategory.set(item.category, (perCategory.get(item.category) ?? 0) + 1);
  }
  assert.equal(perCategory.size, 5);
  for (const [category, count] of perCategory) {
    assert.equal(count, 2, `Category ${category} must have exactly 2 allocated cases`);
  }
});

test('createGeminiGuidedRecoveryAdviser enforces authorization gate, handles clean abstention, and rejects self-grading', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-guided-recovery-adviser-'));
  const meter = new Stage3Meter(join(dir, 'meter.sqlite'), 10, 120_000_000);
  const store = new RunStore(':memory:');
  const library = new WorkflowLibrary(store.db);
  const registry = new ByoaRegistry(store.db);
  const evidence = new InvestigationEvidence(store.db, registry, library);
  const investigations = new Investigations(store.db, evidence, {});

  try {
    const extFixture = seedRecoveryFixture(store, library, 'extraction');
    const created = investigations.create({ runId: extFixture.run.id, mode: 'B1', request: 'Why did supplier change?' });
    investigations.start(created.id, false);
    let doneCase = investigations.get(created.id);
    for (let i = 0; i < 80 && doneCase.state === 'running'; i++) {
      await delay(10);
      doneCase = investigations.get(created.id);
    }
    assert.equal(doneCase.state, 'complete');

    // 1. Blocked when authorizesLive() === false (0 SDK calls)
    let sdkCalls = 0;
    const fakeClient = (replyJson: unknown) => ({
      models: {
        async generateContent() {
          sdkCalls += 1;
          return {
            text: JSON.stringify(replyJson),
            modelVersion: 'gemini-3.8-flash',
            candidates: [{ finishReason: 'STOP' }],
            usageMetadata: {
              promptTokenCount: 220,
              candidatesTokenCount: 45,
              thoughtsTokenCount: 15,
              totalTokenCount: 280,
            },
          };
        },
      },
    });

    const blockedAdviser = createGeminiGuidedRecoveryAdviser(meter, {
      authorizesLive: () => false,
      client: fakeClient({ abstained: true, rationale: 'Should never run', change: null }),
    });
    const blockedSvc = new GuidedRecoveryService({
      db: store.db,
      store,
      library,
      evidence,
      investigations,
      adviser: blockedAdviser,
      authorizesLive: () => false,
    });
    await assert.rejects(() => blockedSvc.suggestProposal(doneCase.id, { useAdviser: true }), /blocked/i);
    assert.equal(sdkCalls, 0);

    // 2. Authorized clean abstention returns null with zero mutations
    let capturedPromptText = '';
    const abstainingAdviser = createGeminiGuidedRecoveryAdviser(meter, {
      authorizesLive: () => true,
      client: {
        models: {
          async generateContent(args) {
            sdkCalls += 1;
            capturedPromptText = JSON.stringify(args.contents);
            return {
              text: JSON.stringify({
                abstained: true,
                rationale: 'Available evidence does not prove a configuration fault.',
                change: null,
              }),
              modelVersion: 'gemini-3.8-flash',
              candidates: [{ finishReason: 'STOP' }],
              usageMetadata: {
                promptTokenCount: 300,
                candidatesTokenCount: 30,
                thoughtsTokenCount: 10,
                totalTokenCount: 340,
              },
            };
          },
        },
      },
    });
    const activeSvc = new GuidedRecoveryService({
      db: store.db,
      store,
      library,
      evidence,
      investigations,
      adviser: abstainingAdviser,
      authorizesLive: () => true,
    });
    const abstainedResult = await activeSvc.suggestProposal(doneCase.id, { useAdviser: true });
    assert.equal(abstainedResult, null);
    assert.equal(sdkCalls, 1);
    assert.match(capturedPromptText, /extractionFields/, 'Enriched extraction context must be passed to recovery adviser');
    assert.match(capturedPromptText, /lowercase/, 'Current normalization rules must be visible to recovery adviser');

    // 3. Authorized positive suggestion passes validation and returns live-adviser provenance
    const positiveSvc = new GuidedRecoveryService({
      db: store.db,
      store,
      library,
      evidence,
      investigations,
      adviser: createGeminiGuidedRecoveryAdviser(meter, {
        authorizesLive: () => true,
        client: fakeClient({
          abstained: false,
          rationale: 'Removing lowercase preserves the original supplier casing.',
          change: { kind: 'extraction-normalization', field: 'supplier', normalization: ['trim'] },
        }),
      }),
      authorizesLive: () => true,
    });
    const positiveResult = await positiveSvc.suggestProposal(doneCase.id, { useAdviser: true });
    assert.ok(positiveResult);
    assert.equal(positiveResult.origin, 'live-adviser');
    assert.match(positiveResult.preview.afterSummary, /preserve original/i);

    // 4. Anti-self-grading: oracle in response is strictly rejected
    const selfGradingSvc = new GuidedRecoveryService({
      db: store.db,
      store,
      library,
      evidence,
      investigations,
      adviser: createGeminiGuidedRecoveryAdviser(meter, {
        authorizesLive: () => true,
        client: fakeClient({
          abstained: false,
          rationale: 'Fix supplier casing.',
          change: { kind: 'extraction-normalization', field: 'supplier', normalization: ['trim'] },
          oracle: { orig: { outcome: 'prepared', fields: { supplier: 'Kestrel Glass' } } },
        }),
      }),
      authorizesLive: () => true,
    });
    await assert.rejects(() => selfGradingSvc.suggestProposal(doneCase.id, { useAdviser: true }));

    // Also verify createGeminiGuidedAdviser sanitizes schemas cleanly without calling live API
    const guidedAdviser = createGeminiGuidedAdviser(meter, {
      authorizesLive: () => false,
    });
    await assert.rejects(
      () => guidedAdviser.proposeTask!('test', { description: 'test', availableTargets: [], registeredProfiles: [] }),
      /blocked/i,
    );
  } finally {
    await investigations.close();
    store.db.close();
    meter.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('GuidedValidationLedger enforces 10-attempt cap, 2-per-category cap, US$0.12 budget, no retries, and experiment-wide stop on uncertain usage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-guided-ledger-'));
  const ledger = new GuidedValidationLedger(join(dir, 'ledger.sqlite'));
  try {
    assert.equal(ledger.maxAttempts, GUIDED_VALIDATION_MAX_ATTEMPTS);
    assert.equal(ledger.maxCostNanodollars, GUIDED_VALIDATION_MAX_COST_NANO);
    assert.equal(ledger.maxPerCategory, GUIDED_VALIDATION_MAX_PER_CATEGORY);

    // Unauthorized dispatch blocked
    assert.throws(() => ledger.reserve('c1', 'A1-task', { x: 1 }, () => false), /authorization/i);

    // 2 attempts in A1-task succeed, 3rd blocked by category cap
    const id1 = ledger.reserve('c1', 'A1-task', { x: 1 }, () => true);
    assert.equal(ledger.settle(id1, 100, { input: 200, output: 50, thinking: 10, total: 260, modelVersion: 'gemini-3.8-flash' }), 'metered');
    // Duplicate case ID blocked (no retries)
    assert.throws(() => ledger.reserve('c1', 'A1-task', { x: 1 }, () => true), /already consumed/i);

    const id2 = ledger.reserve('c2', 'A1-task', { x: 2 }, () => true);
    assert.equal(ledger.settle(id2, 120, { input: 200, output: 50, thinking: 0, total: 250, modelVersion: 'gemini-3.8-flash' }), 'metered');

    assert.throws(() => ledger.reserve('c3', 'A1-task', { x: 3 }, () => true), /Category cap/i);

    // Uncertain usage triggers experiment-wide stop blocking subsequent unrelated categories
    const id3 = ledger.reserve('c4', 'A3-sample-pdf', { x: 4 }, () => true);
    assert.equal(ledger.settle(id3, 500, undefined, 'timeout'), 'uncertain');
    assert.equal(ledger.hasExperimentWideStop(), true);
    assert.throws(() => ledger.reserve('c5', 'B2-investigation', { x: 5 }, () => true), /Experiment-wide stop/i);

    const exported = ledger.exportAll();
    assert.equal(exported.summary.totalAttempts, 3);
    assert.equal(exported.summary.meteredAttempts, 2);
    assert.equal(exported.summary.uncertainAttempts, 1);
  } finally {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});
