import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ThinkingLevel, type GenerateContentParameters } from '@google/genai';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { draftFor } from '../src/authoring-model.ts';
import { ByoaRegistry } from '../src/byoa-registry.ts';
import { Stage3Meter } from '../src/gemini.ts';
import {
  createGeminiGuidedAdviser,
  GUIDED_ADVISER_TIMEOUT_MS,
  validateBindingAdviceResponse,
  validateSampleConfigAdviceResponse,
  validateTaskAdviceResponse,
} from '../src/guided-adviser.ts';
import { createGeminiGuidedRecoveryAdviser, GuidedRecoveryService } from '../src/guided-recovery.ts';
import { inspectPdfDocument } from '../src/extraction.ts';
import { createInvestigationGemini, DEFAULT_INVESTIGATION_TIMEOUT_MS } from '../src/investigation-gemini.ts';
import { InvestigationEvidence } from '../src/investigation-evidence.ts';
import { Investigations, parseInvestigationModelDecision } from '../src/investigation.ts';
import { RunStore } from '../src/store.ts';
import { WorkflowLibrary } from '../src/workflow-library.ts';
import { seedRecoveryFixture } from './investigation-replay-fixtures.ts';
import { FROZEN_CASE_MATRIX, MATRIX_RECONCILIATION } from './guided-ai-live-validation/cases.ts';
import {
  GUIDED_VALIDATION_INPUT_RATE_NANO,
  GUIDED_VALIDATION_MODEL,
  GUIDED_VALIDATION_OUTPUT_RATE_NANO,
  GUIDED_VALIDATION_PER_REQUEST_RESERVE_NANO,
  GUIDED_VALIDATION_PRICING_VERSION,
  GuidedValidationLedger,
} from './guided-ai-live-validation/ledger.ts';
import {
  CHECKOUT,
  RUN4_APPROVAL_PATH,
  RUN4_EVIDENCE_DIR,
  RUN4_FIRST_OUTCOMES_PATH,
  RUN4_FROZEN_FILES,
  RUN4_LEDGER_EXPORT_PATH,
  RUN4_LEDGER_PATH,
  RUN4_MANIFEST_PATH,
  RUN4_MAX_CONSECUTIVE_504_STRIKES,
  RUN4_ORACLES_PATH,
  RUN4_OUTER_TIMEOUT_MS,
  RUN4_RUNTIME_DIR,
} from './guided-ai-live-validation/run-4.ts';

async function makeSimplePdf(lines: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  let y = 780;
  for (const line of lines) {
    page.drawText(line, { x: 48, y, size: 11, font });
    y -= 20;
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

test('Run 4 schemaless JSON mode omits responseJsonSchema/responseSchema on guided paths while strictly rejecting malformed/extra-key/incompatible payloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-run4-schemaless-'));
  const meter = new Stage3Meter(join(dir, 'meter.sqlite'), 20, 240_000_000);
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

    const capturedArgs: GenerateContentParameters[] = [];
    let nextRawText = '';
    const stubClient = {
      models: {
        async generateContent(args: GenerateContentParameters) {
          capturedArgs.push(args);
          return {
            text: nextRawText,
            modelVersion: 'gemini-3.8-flash',
            candidates: [{ finishReason: 'STOP' }],
            usageMetadata: {
              promptTokenCount: 250,
              candidatesTokenCount: 40,
              thoughtsTokenCount: 5,
              totalTokenCount: 295,
            },
          };
        },
      },
    };

    const guidedAdviser = createGeminiGuidedAdviser(meter, {
      authorizesLive: () => true,
      client: stubClient,
    });
    const recoveryAdviser = createGeminiGuidedRecoveryAdviser(meter, {
      authorizesLive: () => true,
      client: stubClient,
    });

    // 1. Malformed JSON fails closed across task, sample, bindings, and recovery
    nextRawText = '{not valid json';
    await assert.rejects(
      () =>
        guidedAdviser.proposeTask!('run4-bad-task-json', {
          description: 'Create EspoCRM lead from PDF',
          availableTargets: [],
          registeredProfiles: [],
        }),
      /malformed JSON/i,
    );
    await assert.rejects(
      () =>
        guidedAdviser.suggestSampleConfig!('run4-bad-sample-json', {
          workflowName: 'Lead',
          target: 'espocrm',
          documentTypeHint: 'Lead',
          filename: 'a.pdf',
          pages: 1,
          hasSelectableText: true,
          sanitizedTextExcerpt: 'First Name: Priya',
          existingFields: [],
        }),
      /malformed JSON/i,
    );
    await assert.rejects(
      () =>
        guidedAdviser.suggestBindings!('run4-bad-bind-json', {
          workflowName: 'Lead',
          target: 'byoa',
          fields: [],
          recordedControls: [],
        }),
      /malformed JSON/i,
    );
    await assert.rejects(
      () =>
        recoveryAdviser.suggestRecovery!({
          caseId: doneCase.id,
          runId: extFixture.run.id,
          findings: doneCase.findings,
          fields: [{ key: 'supplier', label: 'Supplier', type: 'text', required: true }],
          extractionEnabled: true,
          semanticEnabled: true,
          actionsCount: 4,
        }),
      /malformed JSON/i,
    );

    for (const args of capturedArgs) {
      assert.equal(args.config?.responseMimeType, 'application/json');
      assert.equal(args.config?.responseJsonSchema, undefined);
      assert.equal((args.config as { responseSchema?: unknown } | undefined)?.responseSchema, undefined);
      assert.equal(args.config?.httpOptions?.timeout, 120_000);
      assert.equal(args.config?.httpOptions?.retryOptions?.attempts, 1);
      assert.equal(args.config?.thinkingConfig?.thinkingLevel, ThinkingLevel.LOW);
    }

    // 2. Strict local validators reject extra keys, incompatible normalizations, and oracle self-grading
    const extraKeyTask = validateTaskAdviceResponse(
      {
        supported: true,
        unsupportedReason: null,
        suggestedName: 'Lead Intake',
        businessObjective: 'Prepare EspoCRM lead',
        target: 'espocrm',
        applicationProfileId: null,
        operationLabel: 'Create Lead',
        expectedInputSource: 'pdf-document',
        documentType: 'Dossier',
        proposedTrigger: 'manual',
        fields: [],
        limitations: [],
        extraUnexpectedKey: 'boom',
      },
      [],
      'live-adviser',
    );
    assert.equal(extraKeyTask.ok, false);

    const badNormTask = validateTaskAdviceResponse(
      {
        supported: true,
        unsupportedReason: null,
        suggestedName: 'Lead Intake',
        businessObjective: 'Prepare EspoCRM lead',
        target: 'espocrm',
        applicationProfileId: null,
        operationLabel: 'Create Lead',
        expectedInputSource: 'pdf-document',
        documentType: 'Dossier',
        proposedTrigger: 'manual',
        fields: [
          {
            key: 'firstName',
            label: 'First Name',
            type: 'text',
            required: true,
            source: 'document',
            meaning: 'Given name',
            normalization: ['iso-date'],
          },
        ],
        limitations: [],
      },
      [],
      'live-adviser',
    );
    assert.equal(badNormTask.ok, false);

    const pdfBytes = await makeSimplePdf(['Given Name: Priya']);
    const insp = await inspectPdfDocument(pdfBytes);
    const badSampleExtraKey = validateSampleConfigAdviceResponse(
      {
        documentType: 'Dossier',
        documentSummary: 'Summary',
        extraKey: true,
        fields: [
          {
            key: 'firstName',
            label: 'First Name',
            type: 'text',
            required: true,
            source: 'document',
            meaning: 'Given name',
            status: 'extracted',
            sampleValue: 'Priya',
            evidence: 'Given Name: Priya',
            page: 1,
          },
        ],
      },
      draftFor('Lead', 'espocrm', true),
      insp,
    );
    assert.equal(badSampleExtraKey.ok, false);

    const badBindingExtraKey = validateBindingAdviceResponse(
      {
        suggestions: [{ controlKey: 'c1', decision: 'input', inputKey: 'f1' }],
        extra: 1,
      },
      { name: 'Test', target: 'byoa', fields: [{ key: 'f1', label: 'F1', type: 'text', required: true }], actions: [] },
      [{ controlKey: 'c1', label: 'C1', type: 'text' }],
    );
    assert.equal(badBindingExtraKey.ok, false);

    const recoverySvc = new GuidedRecoveryService({
      db: store.db,
      store,
      library,
      evidence,
      investigations,
      adviser: recoveryAdviser,
      authorizesLive: () => true,
    });
    nextRawText = JSON.stringify({
      abstained: false,
      rationale: 'Fix supplier casing.',
      change: { kind: 'extraction-normalization', field: 'supplier', normalization: ['trim'] },
      oracle: { orig: { outcome: 'prepared' } },
    });
    await assert.rejects(() => recoverySvc.suggestProposal(doneCase.id, { useAdviser: true }));
  } finally {
    await investigations.close();
    store.db.close();
    meter.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Guided B2 schemaless mode rejects malformed JSON locally while B3 stays 20_000 ms with native function calling untouched', async t => {
  assert.equal(GUIDED_ADVISER_TIMEOUT_MS, 120_000);
  assert.equal(DEFAULT_INVESTIGATION_TIMEOUT_MS, 20_000);

  const wireCalls: Array<{
    hasTools: boolean;
    hasResponseJsonSchema: boolean;
    responseMimeType?: string;
    serverTimeout: string | null;
  }> = [];
  let replyBody: unknown = {};

  t.mock.method(globalThis, 'fetch', async (resource: string | URL | Request, init?: RequestInit) => {
    const req = new Request(resource, init);
    const body = (await req.json()) as {
      tools?: unknown[];
      generationConfig?: { responseJsonSchema?: unknown; responseMimeType?: string };
    };
    wireCalls.push({
      hasTools: Boolean(body.tools),
      hasResponseJsonSchema: body.generationConfig?.responseJsonSchema !== undefined,
      responseMimeType: body.generationConfig?.responseMimeType,
      serverTimeout: req.headers.get('x-server-timeout'),
    });
    return Response.json(replyBody);
  });

  const base = {
    key: 'offline-b2-schemaless-key',
    model: GUIDED_VALIDATION_MODEL,
    pricingVersion: GUIDED_VALIDATION_PRICING_VERSION,
    inputNanoDollars: GUIDED_VALIDATION_INPUT_RATE_NANO,
    outputNanoDollars: GUIDED_VALIDATION_OUTPUT_RATE_NANO,
    authorized: () => true,
  };

  // Guided B2 with omitResponseJsonSchema: true + 120_000 ms timeout
  const guidedB2 = createInvestigationGemini({
    ...base,
    timeoutMs: GUIDED_ADVISER_TIMEOUT_MS,
    omitResponseJsonSchema: true,
  });

  replyBody = {
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: '{malformed' }] } }],
    usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 10, thoughtsTokenCount: 0, totalTokenCount: 190 },
  };
  const badRes = await guidedB2.decide({
    mode: 'B2',
    context: { findings: [{ id: 'semantic-conflict' }] },
    signal: new AbortController().signal,
  });
  assert.equal(badRes.response, null);
  assert.equal(badRes.diagnostics?.parseError, 'invalid-json');
  assert.throws(() => parseInvestigationModelDecision('B2', badRes.response));

  // Extra key on B2 response rejected by wireFinish z.strictObject
  replyBody = {
    candidates: [
      {
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [{ text: JSON.stringify({ kind: 'finish', findingIds: ['semantic-conflict'], disposition: 'supported', extraKey: 1 }) }],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 25, thoughtsTokenCount: 0, totalTokenCount: 205 },
  };
  const extraKeyRes = await guidedB2.decide({
    mode: 'B2',
    context: { findings: [{ id: 'semantic-conflict' }] },
    signal: new AbortController().signal,
  });
  assert.throws(() => parseInvestigationModelDecision('B2', extraKeyRes.response));

  // B3 default untouched (20_000 ms + native function declarations)
  const defaultB3 = createInvestigationGemini(base);
  replyBody = {
    candidates: [
      {
        finishReason: 'STOP',
        content: { role: 'model', parts: [{ functionCall: { name: 'report', args: {} } }] },
      },
    ],
    usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 12, thoughtsTokenCount: 0, totalTokenCount: 162 },
  };
  const b3Res = await defaultB3.decide({
    mode: 'B3',
    context: { findings: [{ id: 'semantic-conflict' }] },
    signal: new AbortController().signal,
  });
  assert.deepEqual(parseInvestigationModelDecision('B3', b3Res.response), { kind: 'tool', request: { tool: 'report' } });

  assert.equal(wireCalls.length, 3);
  assert.equal(wireCalls[0]!.hasResponseJsonSchema, false);
  assert.equal(wireCalls[0]!.responseMimeType, 'application/json');
  assert.equal(wireCalls[0]!.serverTimeout, '120');
  assert.equal(wireCalls[1]!.hasResponseJsonSchema, false);
  assert.equal(wireCalls[2]!.hasTools, true);
  assert.equal(wireCalls[2]!.serverTimeout, '20');
});

test('GuidedValidationLedger enforces 2-consecutive-504 stop rule, resets streak on metered attempt, and stops immediately on non-504 errors', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-run4-504-ledger-'));
  try {
    const ledger = new GuidedValidationLedger(join(dir, 'ledger.sqlite'), {
      maxConsecutive504Strikes: 2,
    });
    assert.equal(ledger.maxConsecutive504Strikes, 2);

    // Strike 1: single http-504 reserves $0.012, keeps stop=false, allows next slot
    const id1 = ledger.reserve('c1', 'A1-task', { slot: 1 }, () => true);
    assert.equal(ledger.settle(id1, 58_000, undefined, 'http-504'), 'uncertain');
    assert.equal(ledger.hasExperimentWideStop(), false);
    assert.deepEqual(ledger.getStopStatus(), { stopped: false, consecutive504Strikes: 1 });
    assert.equal(ledger.exportAll().summary.totalReservedNanodollars, GUIDED_VALIDATION_PER_REQUEST_RESERVE_NANO);

    // Slot 2 succeeds (metered): resets consecutive 504 counter to 0
    const id2 = ledger.reserve('c2', 'A1-task', { slot: 2 }, () => true);
    assert.equal(
      ledger.settle(id2, 2_400, { input: 300, output: 120, thinking: 0, total: 420, modelVersion: GUIDED_VALIDATION_MODEL }),
      'metered',
    );
    assert.equal(ledger.hasExperimentWideStop(), false);
    assert.deepEqual(ledger.getStopStatus(), { stopped: false, consecutive504Strikes: 0 });

    // Strike 1 again (non-consecutive 504): still allowed to continue
    const id3 = ledger.reserve('c3', 'A3-sample-pdf', { slot: 3 }, () => true);
    assert.equal(ledger.settle(id3, 61_000, undefined, 'http-504'), 'uncertain');
    assert.equal(ledger.hasExperimentWideStop(), false);
    assert.deepEqual(ledger.getStopStatus(), { stopped: false, consecutive504Strikes: 1 });

    // Strike 2 consecutively: triggers experiment-wide stop!
    const id4 = ledger.reserve('c4', 'A3-sample-pdf', { slot: 4 }, () => true);
    assert.equal(ledger.settle(id4, 62_000, undefined, 'http-504'), 'uncertain');
    assert.equal(ledger.hasExperimentWideStop(), true);
    assert.deepEqual(ledger.getStopStatus(), {
      stopped: true,
      reason: '2-consecutive-http-504',
      consecutive504Strikes: 2,
    });
    assert.throws(() => ledger.reserve('c5', 'A4-bindings', { slot: 5 }, () => true), /2-consecutive-http-504/);
    ledger.close();

    // Non-504 failures (timeout, http-403, http-429, http-500, overrun) must still stop on strike 1
    for (const [idx, errCat] of ['timeout', 'http-403', 'http-429', 'http-500'].entries()) {
      const l = new GuidedValidationLedger(join(dir, `non504-${idx}.sqlite`), { maxConsecutive504Strikes: 2 });
      const id = l.reserve('s1', 'A1-task', { errCat }, () => true);
      assert.equal(l.settle(id, 100, undefined, errCat), 'uncertain');
      assert.equal(l.hasExperimentWideStop(), true, `Expected immediate stop for ${errCat}`);
      assert.throws(() => l.reserve('s2', 'A1-task', {}, () => true), /Experiment-wide stop/);
      l.close();
    }

    // createMeteredClient and wrapB2InvestigationAdviser classify HTTP 504 as http-504 and allow continuing after 1 strike
    const netLedger = new GuidedValidationLedger(join(dir, 'net-ledger.sqlite'), { maxConsecutive504Strikes: 2 });
    let fetchMode: '504' | 'ok' = '504';
    t.mock.method(globalThis, 'fetch', async () => {
      if (fetchMode === '504') {
        return new Response(JSON.stringify({ error: { code: 504, message: 'Gateway Timeout', status: 'DEADLINE_EXCEEDED' } }), {
          status: 504,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({
        candidates: [
          {
            finishReason: 'STOP',
            content: { role: 'model', parts: [{ text: JSON.stringify({ kind: 'finish', findingIds: ['semantic-conflict'], disposition: 'supported' }) }] },
          },
        ],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 30, thoughtsTokenCount: 0, totalTokenCount: 230 },
      });
    });

    const meteredClient = netLedger.createMeteredClient(
      () => ({ caseId: 'c-slot1', category: 'A1-task' }),
      'offline-key',
      () => true,
      { forbidResponseJsonSchema: true },
    );

    // Rejects responseJsonSchema before reserving
    await assert.rejects(
      () =>
        meteredClient.models.generateContent({
          model: GUIDED_VALIDATION_MODEL,
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          config: {
            responseMimeType: 'application/json',
            responseJsonSchema: { type: 'object' },
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            httpOptions: { retryOptions: { attempts: 1 } },
          },
        }),
      /prohibited in Run 4/i,
    );
    assert.equal(netLedger.exportAll().summary.totalAttempts, 0);

    // Slot 1 hits HTTP 504 -> single-slot uncertain, stop remains false
    await assert.rejects(
      () =>
        meteredClient.models.generateContent({
          model: GUIDED_VALIDATION_MODEL,
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          config: {
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            httpOptions: { retryOptions: { attempts: 1 } },
          },
        }),
      /Single-slot upstream http-504/i,
    );
    assert.equal(netLedger.hasExperimentWideStop(), false);
    assert.equal(netLedger.exportAll().attempts[0]?.error_category, 'http-504');

    // Slot 2 (B2) hits HTTP 504 consecutively -> triggers experiment-wide stop on strike 2
    const b2Inner = createInvestigationGemini({
      key: 'offline-key',
      model: GUIDED_VALIDATION_MODEL,
      pricingVersion: GUIDED_VALIDATION_PRICING_VERSION,
      inputNanoDollars: GUIDED_VALIDATION_INPUT_RATE_NANO,
      outputNanoDollars: GUIDED_VALIDATION_OUTPUT_RATE_NANO,
      authorized: () => true,
      timeoutMs: GUIDED_ADVISER_TIMEOUT_MS,
      omitResponseJsonSchema: true,
    });
    const wrappedB2 = netLedger.wrapB2InvestigationAdviser('c-slot7', b2Inner, () => true);
    await assert.rejects(
      () =>
        wrappedB2.decide({
          mode: 'B2',
          context: { findings: [{ id: 'semantic-conflict' }] },
          signal: new AbortController().signal,
        }),
      /Experiment-wide B2 transport stop \(2-consecutive-http-504\)/i,
    );
    assert.equal(netLedger.hasExperimentWideStop(), true);
    assert.equal(netLedger.exportAll().attempts[1]?.error_category, 'http-504');
    netLedger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Run 4 harness preserves strict isolation from Runs 1-3, 130_000 ms outer timeouts, Origin header hygiene, and 10 oracles', () => {
  for (const rel of [
    'evidence/guided-ai-live-validation',
    'var/guided-ai-live-validation',
    'evidence/guided-ai-live-validation-run2',
    'var/guided-ai-live-validation-run2',
    'evidence/guided-ai-live-validation-run3',
    'var/guided-ai-live-validation-run3',
  ]) {
    assert.notEqual(RUN4_EVIDENCE_DIR, resolve(CHECKOUT, rel));
    assert.notEqual(RUN4_RUNTIME_DIR, resolve(CHECKOUT, rel));
    assert.equal(RUN4_FROZEN_FILES.some(f => f.includes(`${rel}/`)), false);
  }

  assert.ok(RUN4_LEDGER_PATH.endsWith('var\\guided-ai-live-validation-run4\\request-ledger.sqlite') || RUN4_LEDGER_PATH.endsWith('var/guided-ai-live-validation-run4/request-ledger.sqlite'));
  assert.ok(RUN4_APPROVAL_PATH.includes('guided-ai-live-validation-run4'));
  assert.ok(RUN4_MANIFEST_PATH.includes('guided-ai-live-validation-run4'));
  assert.ok(RUN4_FIRST_OUTCOMES_PATH.includes('guided-ai-live-validation-run4'));
  assert.ok(RUN4_LEDGER_EXPORT_PATH.includes('guided-ai-live-validation-run4'));
  assert.ok(RUN4_FROZEN_FILES.includes('app/tests/guided-ai-live-validation/run-4.ts'));
  assert.ok(RUN4_FROZEN_FILES.includes('evidence/guided-ai-live-validation-run4/oracles.json'));

  const oracles = JSON.parse(readFileSync(RUN4_ORACLES_PATH, 'utf8')) as {
    run: number;
    reconciliation: typeof MATRIX_RECONCILIATION;
    cases: Record<string, { polarity: string; requireLiveGemini: boolean }>;
  };
  assert.equal(oracles.run, 4);
  assert.deepEqual(oracles.reconciliation, MATRIX_RECONCILIATION);
  assert.equal(Object.keys(oracles.cases).length, 10);
  for (const spec of FROZEN_CASE_MATRIX) {
    const entry = oracles.cases[spec.id];
    assert.ok(entry, `Missing Run 4 oracle entry for ${spec.id}`);
    assert.equal(entry.polarity, spec.polarity);
    assert.equal(entry.requireLiveGemini, true);
  }

  assert.equal(GUIDED_ADVISER_TIMEOUT_MS, 120_000);
  assert.equal(RUN4_OUTER_TIMEOUT_MS, 130_000);
  assert.equal(RUN4_MAX_CONSECUTIVE_504_STRIKES, 2);
  assert.equal(DEFAULT_INVESTIGATION_TIMEOUT_MS, 20_000);

  const run4Source = readFileSync(resolve(CHECKOUT, 'app/tests/guided-ai-live-validation/run-4.ts'), 'utf8');
  assert.match(run4Source, /createInvestigationGemini\(\{[\s\S]*?timeoutMs:\s*GUIDED_ADVISER_TIMEOUT_MS[\s\S]*?omitResponseJsonSchema:\s*true/);
  assert.match(run4Source, /forbidResponseJsonSchema:\s*true/);
  assert.match(run4Source, /maxConsecutive504Strikes:\s*RUN4_MAX_CONSECUTIVE_504_STRIKES/);
  assert.match(run4Source, /--offline-dry-run/);
  assert.match(run4Source, /Origin:\s*origin/);
  assert.match(run4Source, /async function postLocal/);
  const directFetchMatches = run4Source.match(/\bfetch\s*\(/g) ?? [];
  assert.equal(directFetchMatches.length, 2, `Expected exactly 2 raw fetch() calls (probe GET + postLocal), found ${directFetchMatches.length}`);
  assert.doesNotMatch(
    run4Source,
    /readEspoLeadSnapshot|docker compose|127\.0\.0\.1:8188|127\.0\.0\.1:8189/,
    'Run 4 harness must remain decoupled from Docker containers',
  );
});
