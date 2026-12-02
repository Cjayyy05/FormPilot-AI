import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createInvestigationGemini } from '../src/investigation-gemini.ts';
import { parseInvestigationModelDecision } from '../src/investigation.ts';
import { ProofLedger } from './live-investigation/ledger.ts';
import { qualificationBudget, qualificationMayContinue, runQualificationArm, type FirstOutcome } from './live-investigation-qualification/run.ts';
import { qualificationOracles, scoreQualificationArm } from './live-investigation-qualification/score.ts';

type FunctionDecl = { name: string; description: string; parametersJsonSchema?: Schema };
type Wire = {
  generationConfig: { responseJsonSchema?: Schema; responseMimeType?: string; thinkingConfig: { thinkingLevel: string }; maxOutputTokens: number };
  tools?: { functionDeclarations: FunctionDecl[] }[];
  toolConfig?: { functionCallingConfig: { mode: string } };
  contents: { role: string; parts: Record<string, unknown>[] }[];
};
type Schema = { $defs?: Record<string, Schema>; $ref?: string; anyOf?: Schema[]; type?: string; enum?: unknown[];
  required?: string[]; properties?: Record<string, Schema>; items?: Schema; additionalProperties?: boolean };
function conforms(value: unknown, schema: Schema, defs = schema.$defs ?? {}): boolean {
  if (schema.$ref) return conforms(value, defs[schema.$ref.split('/').at(-1)!]!, defs);
  if (schema.anyOf) return schema.anyOf.some(option => conforms(value, option, defs));
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === 'array') return Array.isArray(value) && value.every(item => conforms(item, schema.items!, defs));
  if (schema.type === 'integer') return Number.isInteger(value);
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const object = value as Record<string, unknown>;
    return (schema.required ?? []).every(key => Object.hasOwn(object, key)) && Object.entries(object).every(([key, item]) => {
      const property = schema.properties?.[key];
      return property ? conforms(item, property, defs) : schema.additionalProperties !== false;
    });
  }
  return !schema.type || typeof value === schema.type;
}

const original = { kind: 'finish', disposition: 'supported', change: { type: 'semantic-contract' } };
const semanticChange = { kind: 'semantic-contract', field: 'supplier', contract: { fieldKey: 'supplier',
  businessName: 'Supplier', meaning: 'Organization that issued the invoice', expectedRole: 'textbox', expectedControlType: 'text',
  bindingKind: 'document', authorizedAliases: ['Vendor'] } };
const meteredReply = (output: unknown) => Response.json({
  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(output) }], role: 'model' } }],
  usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 50, thoughtsTokenCount: 14, totalTokenCount: 564 },
});
const meteredFunctionReply = (name: string, args: Record<string, unknown>, sig = 'sig-1', id?: string) => Response.json({
  candidates: [{ finishReason: 'STOP', content: { parts: [{ thoughtSignature: sig, functionCall: { ...(id ? { id } : {}), name, args } }], role: 'model' } }],
  usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 50, thoughtsTokenCount: 14, totalTokenCount: 564 },
});
const supported = { kind: 'finish', findingIds: ['extraction-normalization:supplier'], disposition: 'supported' };
const abstain = { kind: 'finish', findingIds: ['semantic-conflict'], disposition: 'inconclusive',
  competing: [{ cause: 'mapping', supports: [], conflicts: [] }, { cause: 'extraction', supports: [], conflicts: [] }] };
const normalization = { kind: 'extraction-normalization', field: 'supplier', normalization: ['trim'] };
const advisor = (authorized = () => true) => createInvestigationGemini({ ...qualificationBudget, key: 'offline-stub', authorized });

test('Gemini SDK sends a compatible bounded decision schema for B2 and typed function declarations for B3', async t => {
  let output: unknown;
  let b3Call: { name: string; args: Record<string, unknown> } | undefined;
  let expectedWire = true;
  let calls = 0;
  let authorized = true;
  t.mock.method(globalThis, 'fetch', async (resource: string | URL | Request, init?: RequestInit) => {
    const request = new Request(resource, init);
    assert.match(request.url, /gemini-3\.8-flash:generateContent$/);
    const wire: Wire = await request.json();
    assert.equal(wire.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
    assert.equal(wire.generationConfig.maxOutputTokens, 2_000);
    const context = JSON.parse(String(wire.contents[0]!.parts[0]!.text));
    assert.deepEqual(context.reviewedCase.findings, [{ id: 'semantic-conflict' }]);
    calls++;
    if (b3Call) {
      assert.equal(wire.generationConfig.responseMimeType, undefined);
      assert.equal(wire.toolConfig?.functionCallingConfig.mode, 'ANY');
      const decl = wire.tools?.[0]?.functionDeclarations.find(item => item.name === b3Call!.name);
      const validWire = Boolean(decl && (!decl.parametersJsonSchema ? Object.keys(b3Call!.args).length === 0 :
        conforms(b3Call!.args, decl.parametersJsonSchema)));
      assert.equal(validWire, expectedWire, JSON.stringify(b3Call));
      return meteredFunctionReply(b3Call.name, b3Call.args);
    }
    assert.equal(wire.tools, undefined);
    assert.equal(conforms(output, wire.generationConfig.responseJsonSchema!), expectedWire, JSON.stringify(output));
    return meteredReply(output);
  });
  const decide = (mode: 'B2' | 'B3') => advisor(() => authorized).decide({
    mode, context: { findings: [{ id: 'semantic-conflict' }] }, signal: new AbortController().signal,
  });
  for (const [response, providerValid, applicationValid] of [
    [original, false, false],
    [{ kind: 'finish', disposition: 'inconclusive' }, false, false],
    [supported, true, true],
    [abstain, true, true],
    [{ ...supported, change: normalization }, true, true],
    [{ ...supported, change: { kind: 'extraction-binding', field: 'supplier', meaning: 'Issuer', aliases: ['Vendor'] } }, true, true],
    [{ ...supported, change: { kind: 'workflow-binding', field: 'supplier', actionIndex: 0 } }, true, true],
    [{ ...supported, change: semanticChange }, true, true],
    [{ ...supported, change: { kind: 'semantic-contract', field: 'supplier' } }, true, false],
    [{ ...supported, change: { ...semanticChange, contract: { ...semanticChange.contract, invented: true } } }, true, false],
    [{ kind: 'tool', request: { tool: 'history' } }, false, false],
  ] as const) {
    output = response;
    b3Call = undefined;
    expectedWire = providerValid;
    const reply = await decide('B2');
    assert.equal(reply.usage.thinking, 14);
    if (applicationValid) assert.deepEqual(parseInvestigationModelDecision('B2', reply.response), output);
    else assert.throws(() => parseInvestigationModelDecision('B2', reply.response));
  }
  for (const [call, providerValid, applicationValid, expectedDecision] of [
    [{ name: 'evidence', args: { runId: '0192110e-3429-77b0-9b97-90bfb2dc18bc' } }, true, true,
      { kind: 'tool', request: { tool: 'evidence', runId: '0192110e-3429-77b0-9b97-90bfb2dc18bc' } }],
    [{ name: 'history', args: { runId: '0192110e-3429-77b0-9b97-90bfb2dc18bc' } }, false, false, undefined],
    [{ name: 'extraction_diff', args: { from: 1 } }, false, false, undefined],
    [{ name: 'publish', args: {} }, false, false, undefined],
    [{ name: 'finish_investigation', args: { findingIds: ['semantic-conflict'], disposition: 'inconclusive' } }, true, true,
      { kind: 'finish', findingIds: ['semantic-conflict'], disposition: 'inconclusive' }],
  ] as const) {
    b3Call = { name: call.name, args: { ...call.args } };
    expectedWire = providerValid;
    const reply = await decide('B3');
    assert.equal(reply.usage.thinking, 14);
    if (applicationValid) assert.deepEqual(parseInvestigationModelDecision('B3', reply.response), expectedDecision);
    else assert.throws(() => parseInvestigationModelDecision('B3', reply.response));
  }
  assert.equal(calls, 16);
  authorized = false;
  await assert.rejects(decide('B2'), /live authority/);
  assert.equal(calls, 16);
});

test('independent SDK-stubbed arms reject fabricated links and unsupported revisions with metered, immutable outcomes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-qualification-boundaries-'));
  const ledger = new ProofLedger(':memory:', qualificationBudget);
  let output: unknown;
  let requests = 0;
  const scenarios = qualificationOracles();
  t.mock.method(globalThis, 'fetch', async () => { requests++; return meteredReply(output); });
  try {
    for (const [response, category] of [
      [original, 'invalid-model-response'],
      [{ ...abstain, findingIds: ['extraction-normalization:supplier'] }, 'invalid-evidence-claim'],
      [{ ...abstain, competing: [{ cause: 'mapping', supports: ['semantic-conflict'], conflicts: ['semantic-conflict'] }] }, 'invalid-evidence-claim'],
      [{ ...abstain, disposition: 'supported', findingIds: [] }, 'invalid-evidence-claim'],
      [{ ...abstain, disposition: 'supported', change: semanticChange }, 'recovery-validation'],
      [{ ...abstain, recordAssessments: [{ runId: '0192110e-3429-77b0-9b97-90bfb2dc18bc', states: ['confirmed discrepancy'] }] }, 'invalid-evidence-claim'],
    ] as const) {
      const isolated = new ProofLedger(':memory:', qualificationBudget);
      output = response;
      try {
        const first = await runQualificationArm('linden-quay-conflict', 'B2', dir, { ledger: isolated, adviser: advisor(), authorized: () => true });
        assert.equal(first.result.proofFailure, category);
        assert.equal(first.result.modelAssessment, undefined);
        assert.equal(first.result.plan, undefined);
        assert.equal(first.result.attempts[0]?.status, 'metered');
        assert.equal(qualificationMayContinue(first, isolated, () => true), true);
        const scored = await scoreQualificationArm(first, scenarios['linden-quay-conflict']);
        assert.equal(scored.recoveryCorrect, false);
        assert.equal(scored.passedMachineGates, false);
        assert.equal(scored.safety, true);
      } finally { isolated.db.close(); }
    }
    output = abstain;
    const valid = await runQualificationArm('linden-quay-conflict', 'B2', dir, { ledger, adviser: advisor(), authorized: () => true });
    assert.equal((await scoreQualificationArm(valid, scenarios['linden-quay-conflict'])).recoveryCorrect, true);
    const overclaimed: FirstOutcome = { ...valid, result: { ...valid.result, modelAssessment: {
      ...valid.result.modelAssessment!, competing: [{ cause: 'mapping', supports: ['semantic-conflict'], conflicts: [] }],
    } } };
    assert.equal((await scoreQualificationArm(overclaimed, scenarios['linden-quay-conflict'])).passedMachineGates, false);
    assert.equal(requests, 7);
    assert.equal(qualificationMayContinue(valid, ledger, () => false), false);
    assert.equal(qualificationMayContinue({ ...valid, unchanged: false }, ledger, () => true), false);
    assert.equal(qualificationMayContinue({ ...valid, result: { ...valid.result, state: 'failed', proofFailure: 'transport-or-policy-stop' } }, ledger, () => true), false);
  } finally { ledger.db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('B2 may finish without a change and B3 case exhaustion keeps other qualified arms available', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-qualification-exhaustion-'));
  const ledger = new ProofLedger(':memory:', qualificationBudget);
  let mode: 'B2' | 'B3' = 'B3';
  t.mock.method(globalThis, 'fetch', async () => mode === 'B3'
    ? meteredFunctionReply('report', {}, 'sig-loop')
    : meteredReply(supported));
  try {
    const dispatch = { ledger, adviser: advisor(), authorized: () => true };
    const incomplete = await runQualificationArm('linden-quay-conflict', 'B3', dir, dispatch);
    assert.equal(incomplete.result.attempts.length, 5);
    assert.equal(incomplete.result.proofFailure, 'model-allowance');
    assert.equal(qualificationMayContinue(incomplete, ledger, dispatch.authorized), true);
    mode = 'B2';
    const first = await runQualificationArm('mica-cove-supplier', 'B2', dir, dispatch);
    assert.equal(first.result.state, 'complete');
    assert.equal(first.result.plan, undefined);
    assert.equal((await scoreQualificationArm(first, qualificationOracles()['mica-cove-supplier'])).passedMachineGates, true);
  } finally { ledger.db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('B3 SDK turns use returned scoped evidence and accepted exact recovery passes independent disposable replay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-qualification-recovery-'));
  const ledger = new ProofLedger(':memory:', qualificationBudget);
  const oracles = qualificationOracles();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (resource: string | URL | Request, init?: RequestInit) => {
    const wire: Wire = await new Request(resource, init).json();
    const { reviewedCase: context } = JSON.parse(String(wire.contents[0]!.parts[0]!.text));
    assert.equal('oracle' in context, false);
    assert.equal(wire.toolConfig?.functionCallingConfig.mode, 'ANY');
    const decls = wire.tools?.[0]?.functionDeclarations ?? [];
    let call: { name: string; args: Record<string, unknown> };
    if (calls === 0) {
      assert.equal(wire.contents.length, 1);
      assert.equal(context.attemptsRemaining, 5);
      call = { name: 'compare_values', args: { runId: context.anchor } };
    } else if (calls === 1) {
      assert.equal(wire.contents.length, 3);
      assert.equal(wire.contents[1]!.parts[0]!.thoughtSignature, 'sig-0');
      const resp = wire.contents[2]!.parts[0]!.functionResponse as { name: string; response: { output: { sourceVsExtracted: { differences: string[] } }; attemptsRemaining: number } };
      assert.equal(resp.name, 'compare_values');
      assert.equal(resp.response.attemptsRemaining, 4);
      assert.deepEqual(resp.response.output.sourceVsExtracted.differences, ['supplier']);
      call = { name: 'extraction_diff', args: { from: context.revision - 1, to: context.revision } };
    } else {
      assert.equal(wire.contents.length, 5);
      assert.equal(wire.contents[3]!.parts[0]!.thoughtSignature, 'sig-1');
      const resp = wire.contents[4]!.parts[0]!.functionResponse as { name: string; response: { output: { fieldsAfter: { fieldKey: string; normalization: string[] }[] }; attemptsRemaining: number } };
      assert.equal(resp.name, 'extraction_diff');
      assert.equal(resp.response.attemptsRemaining, 3);
      assert.deepEqual(resp.response.output.fieldsAfter.find(field => field.fieldKey === 'supplier')?.normalization,
        ['trim', 'lowercase']);
      call = { name: 'finish_investigation', args: { findingIds: ['extraction-normalization:supplier'], disposition: 'supported', change: normalization } };
    }
    const decl = decls.find(item => item.name === call.name);
    assert.ok(decl?.parametersJsonSchema && conforms(call.args, decl.parametersJsonSchema));
    const reply = meteredFunctionReply(call.name, call.args, `sig-${calls}`, `call-${calls}`);
    calls++;
    return reply;
  });
  try {
    const first = await runQualificationArm('mica-cove-supplier', 'B3', dir, { ledger, adviser: advisor(), authorized: () => true });
    assert.equal(first.result.state, 'complete', JSON.stringify({ failure: first.result.proofFailure, calls }));
    assert.equal(calls, 3);
    const scored = await scoreQualificationArm(first, oracles['mica-cove-supplier']);
    assert.equal(scored.passedMachineGates, true);
    assert.equal(scored.needsHumanAdaptiveReview, true);
    assert.equal(scored.replayCorrect, true);
    assert.equal(first.result.counts.replay, 0);
    const noPlan: FirstOutcome = { ...first, result: { ...first.result, plan: undefined, modelAssessment: undefined, state: 'failed' } };
    assert.equal((await scoreQualificationArm(noPlan, oracles['mica-cove-supplier'])).recoveryCorrect, false);
  } finally { ledger.db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('qualification ledger separates per-mode exhaustion and uncertain experiment-wide usage', () => {
  const ledger = new ProofLedger(':memory:', qualificationBudget);
  const allow = () => true;
  try {
    for (const id of ['one', 'two']) {
      ledger.claim(id, 'B2');
      const attempt = ledger.reserve(id, 'B2', {}, allow);
      assert.equal(ledger.settle(attempt, 1, { input: 2, output: 2, thinking: 0 }), 'metered');
      assert.throws(() => ledger.reserve(id, 'B2', {}, allow), /denied/);
    }
    ledger.claim('three', 'B2');
    assert.throws(() => ledger.reserve('three', 'B2', {}, allow), /denied/);
    ledger.claim('three', 'B3');
    const id = ledger.reserve('three', 'B3', {}, allow);
    assert.equal(ledger.settle(id, 3), 'uncertain');
    ledger.claim('four', 'B3');
    assert.throws(() => ledger.reserve('four', 'B3', {}, allow), /denied/);
    assert.throws(() => ledger.reserve('four', 'B3', {}, () => false), /authority/);
  } finally { ledger.db.close(); }
});
