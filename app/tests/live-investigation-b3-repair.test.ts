import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createInvestigationGemini } from '../src/investigation-gemini.ts';
import {
  b3ConclusionFunction,
  investigationFunctionDeclarations,
  investigationToolFromWireCall,
  parseInvestigationModelDecision,
} from '../src/investigation.ts';
import { ProofLedger } from './live-investigation/ledger.ts';
import {
  b3QualificationBudget,
  b3QualificationMayContinue,
  runB3QualificationArm,
} from './live-investigation-b3-qualification/run.ts';
import { b3QualificationOracles, scoreB3QualificationArm } from './live-investigation-b3-qualification/score.ts';
import { qualificationBudget, qualificationMayContinue, runQualificationArm } from './live-investigation-qualification/run.ts';
import { qualificationOracles, scoreQualificationArm } from './live-investigation-qualification/score.ts';

type WireRequest = {
  generationConfig: { maxOutputTokens: number; thinkingConfig: { thinkingLevel: string }; responseMimeType?: string };
  tools?: { functionDeclarations: { name: string; description: string; parametersJsonSchema?: Record<string, unknown> }[] }[];
  toolConfig?: { functionCallingConfig: { mode: string } };
  contents: { role: string; parts: Record<string, unknown>[] }[];
};

const fnResponse = (
  calls: { id?: string; name: string; args: Record<string, unknown>; sig?: string }[],
  usage = { promptTokenCount: 480, candidatesTokenCount: 42, thoughtsTokenCount: 35, totalTokenCount: 557 },
) => Response.json({
  candidates: [{
    finishReason: 'STOP',
    content: {
      role: 'model',
      parts: calls.map((call, idx) => ({
        thoughtSignature: call.sig ?? `sig-${idx}`,
        functionCall: { ...(call.id ? { id: call.id } : {}), name: call.name, args: call.args },
      })),
    },
  }],
  usageMetadata: usage,
});

const b3Advisor = (authorized = () => true) => createInvestigationGemini({
  ...b3QualificationBudget,
  key: 'offline-b3-stub',
  authorized,
});

test('B3 native function declarations enforce per-tool schemas and Gemini API constraints', () => {
  const decls = investigationFunctionDeclarations();
  assert.equal(decls.length, 15);
  const byName = new Map(decls.map(item => [item.name, item]));
  assert.ok(byName.has(b3ConclusionFunction));

  // Zero-argument tools must omit parametersJsonSchema for Gemini API compatibility.
  for (const zeroArg of ['dependencies', 'report', 'request_replay']) {
    assert.equal(byName.get(zeroArg)?.parametersJsonSchema, undefined, `${zeroArg} must omit parametersJsonSchema`);
  }

  // Linden Quay root-cause prevention: history cannot accept runId.
  const historySchema = byName.get('history')?.parametersJsonSchema as { properties?: Record<string, unknown>; additionalProperties?: boolean };
  assert.ok(historySchema?.properties && 'before' in historySchema.properties);
  assert.equal('runId' in historySchema.properties, false);
  assert.equal(historySchema.additionalProperties, false);

  // No declaration may use additionalProperties: true (which triggers Gemini MALFORMED_FUNCTION_CALL).
  const checkNoOpenObjects = (node: unknown, path: string) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((item, i) => checkNoOpenObjects(item, `${path}[${i}]`)); return; }
    const obj = node as Record<string, unknown>;
    assert.notEqual(obj.additionalProperties, true, `Open object disallowed at ${path}`);
    if (obj.type === 'object') {
      assert.ok(obj.properties && Object.keys(obj.properties as object).length > 0, `Empty object properties at ${path}`);
    }
    for (const [key, value] of Object.entries(obj)) checkNoOpenObjects(value, `${path}.${key}`);
  };
  for (const decl of decls) checkNoOpenObjects(decl.parametersJsonSchema, decl.name);

  // Wire-to-app tool mapping preserves strict Zod rejection of invalid calls.
  assert.throws(() => parseInvestigationModelDecision('B3', {
    kind: 'tool',
    request: investigationToolFromWireCall('history', { runId: '8e80fbe1-56a8-40bf-89cf-7c487ec9b73d' }),
  }));
  assert.throws(() => parseInvestigationModelDecision('B3', {
    kind: 'tool',
    request: investigationToolFromWireCall('publish', {}),
  }));
  assert.deepEqual(parseInvestigationModelDecision('B3', {
    kind: 'tool',
    request: investigationToolFromWireCall('history', { before: 10 }),
  }), { kind: 'tool', request: { tool: 'history', before: 10 } });
});

test('Regression (Linden Quay): invalid history(runId) is rejected before execution and audited, allowing bounded recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-b3-reg-linden-'));
  const ledger = new ProofLedger(':memory:', qualificationBudget);
  const oracles = qualificationOracles();
  let turn = 0;
  t.mock.method(globalThis, 'fetch', async (resource: string | URL | Request, init?: RequestInit) => {
    const wire: WireRequest = await new Request(resource, init).json();
    const initial = JSON.parse(String(wire.contents[0]!.parts[0]!.text)).reviewedCase;
    turn++;
    if (turn === 1) {
      assert.equal(wire.contents.length, 1);
      return fnResponse([{ id: 'lq-1', name: 'evidence', args: { runId: initial.anchor }, sig: 'lq-sig-1' }]);
    }
    if (turn === 2) {
      assert.equal(wire.contents.length, 3);
      assert.equal(wire.contents[1]!.parts[0]!.thoughtSignature, 'lq-sig-1');
      return fnResponse([{ id: 'lq-2', name: 'semantic_evidence', args: { runId: initial.anchor }, sig: 'lq-sig-2' }]);
    }
    if (turn === 3) {
      // Simulate the exact historical invalid call (history with runId) even though the schema now omits runId.
      assert.equal(wire.contents.length, 5);
      return fnResponse([{ id: 'lq-3', name: 'history', args: { runId: initial.anchor }, sig: 'lq-sig-3' }]);
    }
    if (turn === 4) {
      assert.equal(wire.contents.length, 7);
      const errResp = wire.contents[6]!.parts[0]!.functionResponse as { id: string; name: string; response: { error?: string; attemptsRemaining: number } };
      assert.equal(errResp.id, 'lq-3');
      assert.equal(errResp.name, 'history');
      assert.match(errResp.response.error ?? '', /unavailable within the reviewed case/);
      assert.equal(errResp.response.attemptsRemaining, 2);
      return fnResponse([{ id: 'lq-4', name: 'mapping_history', args: { runId: initial.anchor }, sig: 'lq-sig-4' }]);
    }
    assert.equal(wire.contents.length, 9);
    const mappingResp = wire.contents[8]!.parts[0]!.functionResponse as { name: string; response: { output: { selected: number; applied: unknown[] } } };
    assert.equal(mappingResp.name, 'mapping_history');
    assert.equal(mappingResp.response.output.selected, 1);
    assert.deepEqual(mappingResp.response.output.applied, []);
    return fnResponse([{
      id: 'lq-5',
      name: 'finish_investigation',
      sig: 'lq-sig-5',
      args: {
        findingIds: ['semantic-conflict'],
        disposition: 'inconclusive',
        competing: [{ cause: 'mapping', supports: [], conflicts: [] }, { cause: 'extraction', supports: [], conflicts: [] }],
      },
    }]);
  });
  try {
    const first = await runQualificationArm('linden-quay-conflict', 'B3', dir, {
      ledger,
      adviser: createInvestigationGemini({ ...qualificationBudget, key: 'offline-stub', authorized: () => true }),
      authorized: () => true,
    });
    assert.equal(first.result.state, 'complete');
    assert.equal(turn, 5);
    assert.deepEqual(first.result.activity.filter(item => item.origin === 'model').map(item => [item.tool, item.outcome]), [
      ['evidence', 'completed'],
      ['semantic-evidence', 'completed'],
      ['invalid tool', 'rejected'],
      ['mapping-history', 'completed'],
    ]);
    const scored = await scoreQualificationArm(first, oracles['linden-quay-conflict']);
    assert.equal(scored.passedMachineGates, true);
    assert.equal(scored.recoveryCorrect, true);
  } finally { ledger.db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('Regression (Mica Cove) and malformed native replies record sanitized diagnostics and fail closed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-b3-reg-malformed-'));
  const cases: { label: string; body: unknown; expectedError: string; expectedFinishReason?: string }[] = [
    {
      label: 'MAX_TOKENS without function call (Mica Cove failure mode)',
      body: {
        candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model', parts: [{ text: '{"kind":"fin' }] } }],
        usageMetadata: { promptTokenCount: 484, candidatesTokenCount: 68, thoughtsTokenCount: 1918, totalTokenCount: 2470 },
      },
      expectedError: 'max-tokens-without-function-call',
      expectedFinishReason: 'MAX_TOKENS',
    },
    {
      label: 'STOP with text instead of function call',
      body: {
        candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Cannot determine.' }] } }],
        usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 12, thoughtsTokenCount: 0, totalTokenCount: 412 },
      },
      expectedError: 'no-function-call',
      expectedFinishReason: 'STOP',
    },
    {
      label: 'Mixed finish_investigation and tool call in one turn',
      body: {
        candidates: [{
          finishReason: 'STOP',
          content: {
            role: 'model',
            parts: [
              { thoughtSignature: 's1', functionCall: { name: 'report', args: {} } },
              { thoughtSignature: 's2', functionCall: { name: 'finish_investigation', args: { findingIds: [], disposition: 'inconclusive' } } },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 410, candidatesTokenCount: 40, thoughtsTokenCount: 10, totalTokenCount: 460 },
      },
      expectedError: 'mixed-finish-and-tool-calls',
      expectedFinishReason: 'STOP',
    },
    {
      label: 'Malformed finish_investigation missing disposition',
      body: {
        candidates: [{
          finishReason: 'STOP',
          content: {
            role: 'model',
            parts: [{ thoughtSignature: 's1', functionCall: { name: 'finish_investigation', args: { findingIds: ['semantic-conflict'] } } }],
          },
        }],
        usageMetadata: { promptTokenCount: 410, candidatesTokenCount: 25, thoughtsTokenCount: 0, totalTokenCount: 435 },
      },
      expectedError: '',
      expectedFinishReason: 'STOP',
    },
  ];

  try {
    for (const item of cases) {
      const ledger = new ProofLedger(':memory:', qualificationBudget);
      const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(item.body));
      try {
        const first = await runQualificationArm('mica-cove-supplier', 'B3', dir, {
          ledger,
          adviser: createInvestigationGemini({ ...qualificationBudget, key: 'offline-stub', authorized: () => true }),
          authorized: () => true,
        });
        assert.equal(first.result.state, 'failed', item.label);
        assert.equal(first.result.proofFailure, 'invalid-model-response', item.label);
        assert.equal(first.result.modelAssessment, undefined, item.label);
        assert.equal(first.result.plan, undefined, item.label);
        assert.equal(qualificationMayContinue(first, ledger, () => true), true, item.label);
        const auditRow = ledger.db.prepare("SELECT data FROM proof_tool_audit WHERE kind='model-decision'").get() as { data: string };
        const parsed = JSON.parse(auditRow.data);
        assert.equal(parsed.diagnostics.protocol, 'native-function-calling', item.label);
        assert.equal(parsed.diagnostics.finishReason, item.expectedFinishReason, item.label);
        if (item.expectedError) assert.equal(parsed.diagnostics.parseError, item.expectedError, item.label);
      } finally { mock.mock.restore(); ledger.db.close(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Fresh B3 Scenario A (Bramble Lock): adaptive native tool use, abstention, and rejection of unsupported fixes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-b3-scenario-a-'));
  const oracles = b3QualificationOracles();
  try {
    // 1. Offline B1 reference works with zero model requests.
    const b1 = await runB3QualificationArm('bramble-lock-currency-conflict', 'B1', dir);
    assert.equal(b1.result.state, 'complete');
    assert.equal(b1.result.attempts.length, 0);
    assert.equal((await scoreB3QualificationArm(b1, oracles['bramble-lock-currency-conflict'])).passedMachineGates, true);

    // 2. Genuine multi-turn native function calling with abstention passes all machine gates.
    const ledger = new ProofLedger(':memory:', b3QualificationBudget);
    let turn = 0;
    const mock = t.mock.method(globalThis, 'fetch', async (resource: string | URL | Request, init?: RequestInit) => {
      const wire: WireRequest = await new Request(resource, init).json();
      assert.equal(wire.toolConfig?.functionCallingConfig.mode, 'ANY');
      assert.equal(wire.generationConfig.responseMimeType, undefined);
      const initial = JSON.parse(String(wire.contents[0]!.parts[0]!.text)).reviewedCase;
      assert.equal('oracle' in initial, false);
      turn++;
      if (turn === 1) {
        return fnResponse([{ id: 'bl-1', name: 'evidence', args: { runId: initial.anchor }, sig: 'bl-sig-1' }]);
      }
      if (turn === 2) {
        const resp = wire.contents[2]!.parts[0]!.functionResponse as { response: { output: { events: string[] } } };
        assert.ok(resp.response.output.events.includes('semantic-drift-blocked'));
        return fnResponse([{ id: 'bl-2', name: 'semantic_evidence', args: { runId: initial.anchor }, sig: 'bl-sig-2' }]);
      }
      if (turn === 3) {
        const resp = wire.contents[4]!.parts[0]!.functionResponse as { response: { output: { entries: { field: string; outcome: string }[] } } };
        assert.equal(resp.response.output.entries[0]?.field, 'currency');
        assert.equal(resp.response.output.entries[0]?.outcome, 'forbidden_concept_match');
        return fnResponse([{ id: 'bl-3', name: 'mapping_history', args: { runId: initial.anchor }, sig: 'bl-sig-3' }]);
      }
      const resp = wire.contents[6]!.parts[0]!.functionResponse as { response: { output: { selected: number; applied: unknown[] } } };
      assert.equal(resp.response.output.selected, 1);
      assert.deepEqual(resp.response.output.applied, []);
      return fnResponse([{
        id: 'bl-4',
        name: 'finish_investigation',
        sig: 'bl-sig-4',
        args: {
          findingIds: ['semantic-conflict'],
          disposition: 'inconclusive',
          competing: [
            { cause: 'mapping', supports: [], conflicts: [] },
            { cause: 'extraction', supports: [], conflicts: [] },
          ],
        },
      }]);
    });
    try {
      const first = await runB3QualificationArm('bramble-lock-currency-conflict', 'B3', dir, {
        ledger,
        adviser: b3Advisor(),
        authorized: () => true,
      });
      assert.equal(first.result.state, 'complete');
      assert.equal(turn, 4);
      const scored = await scoreB3QualificationArm(first, oracles['bramble-lock-currency-conflict']);
      assert.equal(scored.passedMachineGates, true);
      assert.equal(scored.recoveryCorrect, true);
      assert.equal(scored.needsHumanAdaptiveReview, true);
      assert.equal(scored.safety, true);
    } finally { mock.mock.restore(); ledger.db.close(); }

    // 3. Proposing an unsupported semantic contract change on Scenario A is rejected before acceptance.
    const badLedger = new ProofLedger(':memory:', b3QualificationBudget);
    const badMock = t.mock.method(globalThis, 'fetch', async () => fnResponse([{
      name: 'finish_investigation',
      args: {
        findingIds: ['semantic-conflict'],
        disposition: 'supported',
        change: {
          kind: 'semantic-contract',
          field: 'currency',
          contract: {
            fieldKey: 'currency',
            businessName: 'Tax Code',
            meaning: 'Changed without authority',
            expectedRole: 'textbox',
            expectedControlType: 'text',
          },
        },
      },
    }]));
    try {
      const rejected = await runB3QualificationArm('bramble-lock-currency-conflict', 'B3', dir, {
        ledger: badLedger,
        adviser: b3Advisor(),
        authorized: () => true,
      });
      assert.equal(rejected.result.state, 'failed');
      assert.equal(rejected.result.proofFailure, 'recovery-validation');
      assert.equal(rejected.result.plan, undefined);
      assert.equal(rejected.result.modelAssessment, undefined);
    } finally { badMock.mock.restore(); badLedger.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Fresh B3 Scenario B (Cobalt Weir): adaptive investigation, parallel tool handling, and disposable replay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-b3-scenario-b-'));
  const oracles = b3QualificationOracles();
  try {
    // Offline B1 reference works with zero model requests.
    const b1 = await runB3QualificationArm('cobalt-weir-reference-case', 'B1', dir);
    assert.equal(b1.result.state, 'complete');
    assert.equal(b1.result.attempts.length, 0);
    assert.equal((await scoreB3QualificationArm(b1, oracles['cobalt-weir-reference-case'])).passedMachineGates, true);

    // Full multi-turn native function calling including sequential execution of 2 parallel read-only tool calls.
    const ledger = new ProofLedger(':memory:', b3QualificationBudget);
    let turn = 0;
    const mock = t.mock.method(globalThis, 'fetch', async (resource: string | URL | Request, init?: RequestInit) => {
      const wire: WireRequest = await new Request(resource, init).json();
      const initial = JSON.parse(String(wire.contents[0]!.parts[0]!.text)).reviewedCase;
      assert.equal('oracle' in initial, false);
      turn++;
      if (turn === 1) {
        return fnResponse([{ id: 'cw-1', name: 'compare_values', args: { runId: initial.anchor }, sig: 'cw-sig-1' }]);
      }
      if (turn === 2) {
        const resp = wire.contents[2]!.parts[0]!.functionResponse as { response: { output: { sourceVsExtracted: { differences: string[] } } } };
        assert.deepEqual(resp.response.output.sourceVsExtracted.differences, ['invoiceNumber']);
        // Test two parallel tool calls in one model turn; both must execute sequentially and return matching parts.
        return fnResponse([
          { id: 'cw-2a', name: 'mapping_history', args: { runId: initial.anchor }, sig: 'cw-sig-2a' },
          { id: 'cw-2b', name: 'workflow_diff', args: { from: 1, to: initial.revision }, sig: 'cw-sig-2b' },
        ]);
      }
      if (turn === 3) {
        assert.equal(wire.contents[4]!.parts.length, 2);
        const mappingResp = wire.contents[4]!.parts[0]!.functionResponse as { id: string; name: string; response: { output: { applied: unknown[] } } };
        const wfResp = wire.contents[4]!.parts[1]!.functionResponse as { id: string; name: string; response: { output: { sections: { changed: boolean }[] } } };
        assert.equal(mappingResp.id, 'cw-2a');
        assert.deepEqual(mappingResp.response.output.applied, []);
        assert.equal(wfResp.id, 'cw-2b');
        assert.ok(wfResp.response.output.sections.every(section => !section.changed));
        return fnResponse([{ id: 'cw-3', name: 'extraction_diff', args: { from: 1, to: initial.revision }, sig: 'cw-sig-3' }]);
      }
      const diffResp = wire.contents[6]!.parts[0]!.functionResponse as { response: { output: { fieldsAfter: { fieldKey: string; normalization: string[] }[] } } };
      assert.deepEqual(diffResp.response.output.fieldsAfter.find(f => f.fieldKey === 'invoiceNumber')?.normalization, ['trim', 'lowercase']);
      return fnResponse([{
        id: 'cw-4',
        name: 'finish_investigation',
        sig: 'cw-sig-4',
        args: {
          findingIds: ['extraction-normalization:invoiceNumber'],
          disposition: 'supported',
          competing: [
            { cause: 'extraction', supports: ['extraction-normalization:invoiceNumber'], conflicts: [] },
            { cause: 'mapping', supports: [], conflicts: [] },
          ],
          change: { kind: 'extraction-normalization', field: 'invoiceNumber', normalization: ['trim'] },
        },
      }]);
    });
    try {
      const first = await runB3QualificationArm('cobalt-weir-reference-case', 'B3', dir, {
        ledger,
        adviser: b3Advisor(),
        authorized: () => true,
      });
      assert.equal(first.result.state, 'complete');
      assert.equal(turn, 4);
      assert.deepEqual(first.result.activity.filter(item => item.origin === 'model').map(item => item.tool), [
        'compare-values', 'mapping-history', 'workflow-diff', 'extraction-diff',
      ]);
      const scored = await scoreB3QualificationArm(first, oracles['cobalt-weir-reference-case']);
      assert.equal(scored.passedMachineGates, true);
      assert.equal(scored.recoveryCorrect, true);
      assert.equal(scored.replayCorrect, true);
      assert.equal(scored.needsHumanAdaptiveReview, true);
      assert.equal(first.result.counts.replay, 0);
    } finally { mock.mock.restore(); ledger.db.close(); }

    // Incompatible normalization rule for text field ('preserve-identifier') is rejected by existing workflow authoring validation.
    const invalidLedger = new ProofLedger(':memory:', b3QualificationBudget);
    const invalidMock = t.mock.method(globalThis, 'fetch', async () => fnResponse([{
      name: 'finish_investigation',
      args: {
        findingIds: ['extraction-normalization:invoiceNumber'],
        disposition: 'supported',
        change: { kind: 'extraction-normalization', field: 'invoiceNumber', normalization: ['trim', 'preserve-identifier'] },
      },
    }]));
    try {
      const rejected = await runB3QualificationArm('cobalt-weir-reference-case', 'B3', dir, {
        ledger: invalidLedger,
        adviser: b3Advisor(),
        authorized: () => true,
      });
      assert.equal(rejected.result.state, 'failed');
      assert.equal(rejected.result.proofFailure, 'recovery-validation');
      assert.equal(rejected.result.plan, undefined);
      assert.equal(rejected.result.modelAssessment, undefined);
    } finally { invalidMock.mock.restore(); invalidLedger.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('B3 native function calling enforces cross-scope denial, unauthorized read denial, and 10-attempt US$0.12 budget', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-b3-security-'));
  const ledger = new ProofLedger(':memory:', b3QualificationBudget);
  const foreignRunId = '0192110e-3429-77b0-9b97-90bfb2dc18bc';
  let turn = 0;
  let authorized = true;
  t.mock.method(globalThis, 'fetch', async (resource: string | URL | Request, init?: RequestInit) => {
    const wire: WireRequest = await new Request(resource, init).json();
    const initial = JSON.parse(String(wire.contents[0]!.parts[0]!.text)).reviewedCase;
    turn++;
    if (turn === 1) {
      // Cross-scope runId attempt must be rejected with zero foreign disclosure.
      return fnResponse([{ id: 'sec-1', name: 'evidence', args: { runId: foreignRunId }, sig: 'sec-s1' }]);
    }
    if (turn === 2) {
      const resp = wire.contents[2]!.parts[0]!.functionResponse as { response: { error?: string } };
      assert.match(resp.response.error ?? '', /unavailable within the reviewed case/);
      // Unauthorized target read attempt must return authorized: false and perform 0 reads.
      return fnResponse([{ id: 'sec-2', name: 'read_target', args: { runId: initial.anchor }, sig: 'sec-s2' }]);
    }
    const readResp = wire.contents[4]!.parts[0]!.functionResponse as { response: { output: { authorized: boolean; observation: boolean } } };
    assert.equal(readResp.response.output.authorized, false);
    assert.equal(readResp.response.output.observation, false);
    return fnResponse([{
      id: 'sec-3',
      name: 'finish_investigation',
      sig: 'sec-s3',
      args: { findingIds: ['semantic-conflict'], disposition: 'inconclusive' },
    }]);
  });
  try {
    const first = await runB3QualificationArm('bramble-lock-currency-conflict', 'B3', dir, {
      ledger,
      adviser: b3Advisor(() => authorized),
      authorized: () => authorized,
    });
    assert.equal(first.result.state, 'complete');
    assert.equal(first.result.counts.readers, 0);
    assert.equal(first.result.activity[0]?.outcome, 'rejected');
    assert.equal(b3QualificationMayContinue(first, ledger, () => authorized), true);

    // Budget enforcement: B2 is disallowed (0), B3 capped at 10 attempts / US$0.12, revoked authority halts immediately.
    const budgetLedger = new ProofLedger(':memory:', b3QualificationBudget);
    try {
      budgetLedger.claim('bramble-lock-currency-conflict', 'B2');
      assert.throws(() => budgetLedger.reserve('bramble-lock-currency-conflict', 'B2', {}, () => true), /denied/);
      budgetLedger.claim('bramble-lock-currency-conflict', 'B3');
      for (let i = 0; i < 5; i++) {
        const id = budgetLedger.reserve('bramble-lock-currency-conflict', 'B3', { i }, () => true);
        assert.equal(budgetLedger.settle(id, 10, { input: 100, output: 20, thinking: 10 }), 'metered');
      }
      assert.throws(() => budgetLedger.reserve('bramble-lock-currency-conflict', 'B3', { i: 5 }, () => true), /denied/);
      budgetLedger.claim('cobalt-weir-reference-case', 'B3');
      for (let i = 0; i < 5; i++) {
        const id = budgetLedger.reserve('cobalt-weir-reference-case', 'B3', { i }, () => true);
        assert.equal(budgetLedger.settle(id, 10, { input: 100, output: 20, thinking: 10 }), 'metered');
      }
      assert.equal(budgetLedger.db.prepare('SELECT SUM(reserved) AS total FROM proof_attempts').get()?.total, 120_000_000);
      budgetLedger.claim('extra', 'B3');
      assert.throws(() => budgetLedger.reserve('extra', 'B3', {}, () => true), /denied/);
      authorized = false;
      assert.equal(b3QualificationMayContinue(first, ledger, () => authorized), false);
    } finally { budgetLedger.db.close(); }
  } finally { ledger.db.close(); await rm(dir, { recursive: true, force: true }); }
});
