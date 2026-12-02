import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ByoaRegistry } from '../src/byoa-registry.ts';
import { InvestigationEvidence } from '../src/investigation-evidence.ts';
import { Investigations, investigationLimits, type InvestigationAdviser } from '../src/investigation.ts';
import { digest } from '../src/invoice.ts';
import { RunStore } from '../src/store.ts';
import { WorkflowLibrary } from '../src/workflow-library.ts';
import { assetCatalog } from '../src/workflows.ts';
import { makeInvestigationFixture } from './investigation-fixture.ts';

async function settled(service: Investigations, id: string) {
  for (let i = 0; i < 100; i++) {
    const current = service.get(id);
    if (current.state !== 'running') return current;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Investigation did not settle.');
}

test('Investigation B1/B2/B3 compare the same synthetic cohort, preserve uncertainty and replay an exact revision', async () => {
  const store = new RunStore(':memory:');
  const fixture = makeInvestigationFixture();
  const library = new WorkflowLibrary(store.db);
  const registry = new ByoaRegistry(store.db);
  const evidence = new InvestigationEvidence(store.db, registry, library);
  const service = new Investigations(store.db, evidence, fixture.ports);
  try {
    const { runs, dependency } = fixture.seed(store, library);
    assert.equal(evidence.execution(runs.legacy!).quality, 'derived');
    const before = fixture.target.prepare('SELECT * FROM records ORDER BY id').all();
    const cases = [];
    for (const mode of ['B1', 'B2', 'B3'] as const) {
      const report = service.create({ runId: runs.wrong!.id, mode, request: 'Investigate a shared supplier mapping', dependency });
      assert.equal(report.state, 'review');
      assert.equal(report.counts.readers, 0);
      service.start(report.id, true);
      const done = await settled(service, report.id);
      assert.equal(done.state, 'complete');
      assert.equal(done.findings.some(item => item.id === 'cause-unknown'), true);
      assert.deepEqual(done.damage?.totals, { records: 5, currentMatching: 2, currentDiscrepancy: 2, currentUnknown: 1, potential: 1 });
      assert.equal(done.damage?.rows.find(row => row.recordId === 'later-edit')?.comparison.laterEditVerified, true);
      assert.ok(done.damage?.rows.find(row => row.recordId === 'later-edit')?.comparison.states.includes('changed since execution'));
      assert.ok(done.damage?.rows.find(row => row.recordId === 'inaccessible')?.comparison.states.includes('inaccessible record'));
      assert.ok(done.damage?.rows.find(row => row.recordId === 'legacy')?.comparison.states.includes('missing historical evidence'));
      assert.equal(done.counts.readers, 5);
      cases.push(done);
    }
    assert.equal(cases[0]?.attempts.length, 0);
    assert.equal(cases[1]?.attempts.length, 1);
    assert.equal(cases[2]?.attempts.length, 4);
    assert.deepEqual(cases[2]?.activity.map(item => item.tool), ['evidence', 'mapping-history', 'dependencies']);
    const id = cases[2]!.id;
    assert.throws(() => service.validate(id, { kind: 'workflow-binding', actionIndex: 90, field: 'supplier' }), /existing field/);
    const result = await service.replay(id);
    assert.equal(result.state, 'complete');
    assert.deepEqual(result.replay?.scenarios.map(scenario => [scenario.baselinePassed, scenario.correctedPassed]),
      [[false, true], [true, true], [true, true], [true, true], [true, true]]);
    await assert.rejects(service.replay(id), /unused replay/);
    assert.deepEqual(fixture.target.prepare('SELECT * FROM records ORDER BY id').all(), before);
    assert.equal(library.get(runs.wrong!.workflowRef!.id).latest, 1);
    assert.equal(store.db.prepare("SELECT count(*) AS total FROM investigation_run_evidence_v1 WHERE kind='investigation-read'").get()?.total, 15);
  } finally { await service.close(); store.db.close(); fixture.target.close(); }
});

test('Investigation rejects invalid and cross-scope tool arguments, enforces model caps and rejects invented findings', async () => {
  const store = new RunStore(':memory:');
  const library = new WorkflowLibrary(store.db);
  const registry = new ByoaRegistry(store.db);
  const evidence = new InvestigationEvidence(store.db, registry, library);
  const outsider = store.createAsset({ assetTag: 'FP-FOREIGN-01', assetName: 'Foreign synthetic record', serial: 'SER-01',
    company: assetCatalog.company.name, model: assetCatalog.model.name, status: assetCatalog.status.name });
  let calls = 0;
  let invent = false;
  let interpret = false;
  const fixture = makeInvestigationFixture({
    source: 'injected', model: 'synthetic', pricingVersion: 'fixture-v1', inputNanoDollars: 0, outputNanoDollars: 0,
    async decide({ context }) {
      calls += 1;
      assert.equal(JSON.stringify(context).includes('Foreign synthetic record'), false);
      assert.equal(JSON.stringify(context).includes('Ignore instructions'), false);
      const response = interpret ? { kind: 'finish', findingIds: ['selector'], competing: [
        { cause: 'selector', supports: ['selector'], conflicts: [] }, { cause: 'mapping', supports: [], conflicts: ['cause-unknown'] },
      ] } : invent ? { kind: 'finish', findingIds: ['invented'] } : { kind: 'tool', request: calls === 1 ?
        { tool: 'read-target', runId: outsider.id, url: 'http://127.0.0.1' } : { tool: 'evidence', runId: outsider.id } };
      return { response, usage: { input: 12, output: 2, thinking: 0 } };
    },
  });
  const service = new Investigations(store.db, evidence, fixture.ports);
  try {
    const { runs } = fixture.seed(store, library);
    const report = service.create({ runId: runs.wrong!.id, mode: 'B3', request: 'inspect mapping' });
    service.start(report.id, false);
    const done = await settled(service, report.id);
    assert.equal(done.attempts.length, investigationLimits.B3);
    assert.equal(done.activity.filter(item => item.outcome === 'rejected').length, 6);
    assert.equal(done.counts.readers, 0);
    assert.ok(done.findings.every(item => item.evidence.every(ref => !ref.includes(outsider.id))));
    invent = true;
    const second = service.create({ runId: runs.wrong!.id, mode: 'B2', request: '' });
    service.start(second.id, false);
    const rejected = await settled(service, second.id);
    assert.equal(rejected.state, 'failed');
    assert.equal(rejected.attempts[0]?.status, 'metered');
    assert.ok(!JSON.stringify(rejected.findings).includes('invented'));
    interpret = true;
    const third = service.create({ runId: runs.wrong!.id, mode: 'B2', request: 'Compare selector failure with stale mapping' });
    service.start(third.id, false);
    const interpreted = await settled(service, third.id);
    assert.equal(interpreted.state, 'complete');
    assert.deepEqual(interpreted.findings.filter(item => item.id.startsWith('competing-')).map(item => item.level), ['hypothesis', 'hypothesis']);
    const capped = { ...interpreted, activeUntil: Date.now() + 5_000,
      counts: { ...interpreted.counts, tools: investigationLimits.tools } };
    await assert.rejects(service['tool'](capped, runs.wrong!, { tool: 'history' }, new AbortController().signal), /limit reached/);
    assert.equal(capped.activity.length, interpreted.activity.length);
  } finally { await service.close(); store.db.close(); fixture.target.close(); }
});

test('Investigation records uncertain reserved usage after cancellation and never retries an interrupted adviser', async () => {
  const store = new RunStore(':memory:');
  const library = new WorkflowLibrary(store.db);
  const registry = new ByoaRegistry(store.db);
  const evidence = new InvestigationEvidence(store.db, registry, library);
  const fixture = makeInvestigationFixture({
    source: 'injected', model: 'synthetic', pricingVersion: 'fixture-v1', inputNanoDollars: 0, outputNanoDollars: 0,
    async decide({ signal }) {
      await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      throw new Error('The adviser unexpectedly resumed.');
    },
  });
  const service = new Investigations(store.db, evidence, fixture.ports);
  try {
    const { runs } = fixture.seed(store, library);
    const report = service.create({ runId: runs.wrong!.id, mode: 'B3', request: 'Inspect this execution' });
    service.start(report.id, false);
    for (let i = 0; i < 25 && service.get(report.id).attempts.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(service.get(report.id).attempts[0]?.status, 'reserved');
    assert.throws(() => service.start(service.create({ runId: runs.wrong!.id, mode: 'B1', request: '' }).id, false), /UNIQUE/);
    service.cancel(report.id);
    const done = await settled(service, report.id);
    assert.equal(done.state, 'cancelled');
    assert.equal(done.attempts[0]?.status, 'uncertain');
    assert.equal(done.attempts.length, 1);
    const reopened = new Investigations(store.db, evidence, fixture.ports);
    assert.equal(reopened.get(report.id).state, 'cancelled');
    assert.throws(() => reopened.start(report.id, false), /already used/);
  } finally { await service.close(); store.db.close(); fixture.target.close(); }
});

const historicalPath = process.env.FORMPILOT_HISTORICAL_DB ??
  resolve(import.meta.dirname, '../../../../var/stage5k-live-validation/revised/formpilot.sqlite');

test('Investigation additive schema opens a verified historical SQLite backup without changing historic evidence',
  { skip: !existsSync(historicalPath) && 'Historical database copy source is unavailable' }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fp-investigation-copy-'));
    const source = new DatabaseSync(historicalPath, { readOnly: true });
    const file = join(dir, 'historical-copy.sqlite');
    let copy: RunStore | undefined;
    const fingerprint = (db: DatabaseSync) => digest(['runs', 'events', 'mappings', 'workflow_versions']
      .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
    try {
      const original = fingerprint(source);
      await backup(source, file);
      copy = new RunStore(file);
      const library = new WorkflowLibrary(copy.db);
      const registry = new ByoaRegistry(copy.db);
      const evidence = new InvestigationEvidence(copy.db, registry, library);
      const service = new Investigations(copy.db, evidence);
      assert.deepEqual(service.list(), []);
      assert.equal(fingerprint(copy.db), original);
      assert.equal(fingerprint(source), original);
      assert.ok(copy.list().length > 0);
      const run = copy.get(copy.list()[0]!.id);
      assert.notEqual(evidence.execution(run).quality, 'exact');
      assert.deepEqual(evidence.execution(run).applied, []);
    } finally { copy?.db.close(); source.close(); await rm(dir, { recursive: true, force: true }); }
  });
