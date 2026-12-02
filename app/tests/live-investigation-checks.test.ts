import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createInvestigationGemini } from '../src/investigation-gemini.ts';
import { digest } from '../src/invoice.ts';
import { startApplication } from '../src/server.ts';
import { loadScenarios, seedScenario } from './live-investigation/fixtures.ts';
import { allocation, ProofLedger } from './live-investigation/ledger.ts';

test('live investigation proof ledger persists and enforces the arm allocation and global uncertainty stop', () => {
  const ledger = new ProofLedger(':memory:');
  try {
    ledger.claim('a', 'B2');
    assert.throws(() => ledger.reserve('a', 'B2', {}, () => false), /authority/);
    const first = ledger.reserve('a', 'B2', {}, () => true);
    assert.throws(() => ledger.reserve('a', 'B2', {}, () => true), /denied dispatch/);
    assert.equal(ledger.settle(first, 15, { input: 10, output: 3, thinking: 7 }), 'metered');
    assert.throws(() => ledger.reserve('a', 'B2', {}, () => true), /denied dispatch/);
    assert.throws(() => ledger.claim('a', 'B2'), /UNIQUE/);
    ledger.claim('b', 'B3');
    const second = ledger.reserve('b', 'B3', {}, () => true);
    assert.equal(ledger.settle(second, 50), 'uncertain');
    ledger.claim('c', 'B3');
    assert.throws(() => ledger.reserve('c', 'B3', {}, () => true), /denied dispatch/);
    assert.equal(ledger.db.prepare('SELECT SUM(reserved) AS total FROM proof_attempts').get()?.total, 24_000_000);
  } finally { ledger.db.close(); }
});

test('live investigation provider wire test holds tool dispatch inside the reviewed scope using an offline HTTP stub', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'formpilot-proof-wire-'));
  const ledger = new ProofLedger(join(dataDir, 'proof.sqlite'));
  const scenario = loadScenarios().find(item => item.id === 'glasswing-inventory-cohort')!;
  const paused = async () => { throw new Error('No extraction service in this wire test.'); };
  let wireCalls = 0;
  let authorized = false;
  let seed: Awaited<ReturnType<typeof seedScenario>>;
  const app = await startApplication({ offline: true, preparationOnly: true, disableBackgroundTimers: true,
    dataDir, testLedger: join(dataDir, 'offline.sqlite'), adviser: { extract: paused, recommend: paused },
    snipeDirectory: join(dataDir, 'no-snipe'), espoDirectory: join(dataDir, 'no-espo'),
    investigationProof: {
      proof: { allows: (input, read) => input.runId === seed.anchor.id && input.request === scenario.incident &&
        digest(input.dependency ?? null) === digest(seed.dependency) && (read === undefined || read === true),
      audit: item => ledger.audit(scenario.id, item.kind, item) },
      authorizesLive: () => authorized, intended: run => seed.ports.intended(run), read: (...args) => seed.ports.read(...args),
      adviser: ledger.adviser(scenario.id, 'B3', createInvestigationGemini({ ...allocation, key: 'unit-test-key', authorized: () => authorized }),
        () => authorized),
    } });
  try {
    seed = await seedScenario(app.store, app.library, scenario);
    ledger.claim(scenario.id, 'B3');
    const input = { runId: seed.anchor.id, mode: 'B3', request: scenario.incident, dependency: seed.dependency };
    assert.throws(() => app.investigations.create(input), /unavailable/);
    authorized = true;
    const created = app.investigations.create(input);
    assert.throws(() => app.investigations.start(created.id, false), /fixed reviewed read scope/);
    t.mock.method(globalThis, 'fetch', async (resource: string | URL | Request, init?: RequestInit) => {
      const request = new Request(resource, init);
      assert.equal(request.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
      assert.equal(request.method, 'POST');
      const body = await request.json();
      assert.equal(body.generationConfig.maxOutputTokens, 2_000);
      assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
      assert.equal(body.generationConfig.responseMimeType, undefined);
      assert.equal(body.toolConfig.functionCallingConfig.mode, 'ANY');
      assert.ok(Array.isArray(body.tools?.[0]?.functionDeclarations));
      const context = JSON.parse(body.contents[0].parts[0].text).reviewedCase;
      assert.equal(context.anchor, seed.anchor.id);
      let part: Record<string, unknown>;
      if (!wireCalls) {
        assert.equal(body.contents.length, 1);
        assert.equal(context.attemptsRemaining, 5);
        part = { thoughtSignature: 'sig-turn-1', functionCall: { id: 'call-1', name: 'dependencies', args: {} } };
      } else {
        assert.equal(body.contents.length, 3);
        assert.equal(body.contents[1].role, 'model');
        assert.equal(body.contents[1].parts[0].thoughtSignature, 'sig-turn-1');
        assert.equal(body.contents[2].role, 'user');
        assert.equal(body.contents[2].parts[0].functionResponse.id, 'call-1');
        assert.equal(body.contents[2].parts[0].functionResponse.name, 'dependencies');
        assert.equal(body.contents[2].parts[0].functionResponse.response.output.totals.records, 3);
        part = { thoughtSignature: 'sig-turn-2', functionCall: { id: 'call-2', name: 'finish_investigation', args: {
          findingIds: [], disposition: 'observed-only',
          recordAssessments: [{ runId: seed.anchor.id, states: ['confirmed discrepancy'] }],
        } } };
      }
      wireCalls += 1;
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [part], role: 'model' } }],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 30, thoughtsTokenCount: 20, totalTokenCount: 250 } });
    });
    app.investigations.start(created.id, true);
    let result = app.investigations.get(created.id);
    for (let i = 0; i < 400 && result.state === 'running'; i++) { await delay(10); result = app.investigations.get(created.id); }
    assert.equal(result.state, 'complete', result.error);
    assert.equal(wireCalls, 2);
    assert.deepEqual(result.activity.map(item => item.tool), ['dependencies']);
    assert.equal(result.activity[0]?.origin, 'model');
    assert.equal(result.modelAssessment?.disposition, 'observed-only');
    assert.equal(result.attempts[0]?.usage?.thinking, 20);
    assert.equal(ledger.db.prepare('SELECT COUNT(*) AS total FROM proof_attempts').get()?.total, 2);
    assert.equal(app.erpRecordCount(), 0);
  } finally { await app.close(); ledger.db.close(); await rm(dataDir, { recursive: true, force: true }); }
});
