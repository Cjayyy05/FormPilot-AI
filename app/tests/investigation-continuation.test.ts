import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ByoaRegistry } from '../src/byoa-registry.ts';
import { EspoAutomation } from '../src/espocrm.ts';
import { InvestigationEvidence } from '../src/investigation-evidence.ts';
import { Investigations } from '../src/investigation.ts';
import { digest } from '../src/invoice.ts';
import { espoOrigin, leadUrl } from '../src/lead-contract.ts';
import { startApplication } from '../src/server.ts';
import { SnipeAutomation } from '../src/snipe.ts';
import { snipeOrigin } from '../src/snipe-contract.ts';
import { RunStore, sqlite, transaction, type Approval, type Run } from '../src/store.ts';
import { company, parseVisualInvoice, publicInvoice, workflow } from '../src/visual/invoice.ts';
import { assetCatalog, leadWorkflow, workflowKey, workflowRef } from '../src/workflows.ts';
import { WorkflowLibrary } from '../src/workflow-library.ts';
import { call } from './driver.ts';
import { seedRecoveryFixture } from './investigation-replay-fixtures.ts';

type Report = ReturnType<Investigations['get']>;
async function report(service: Investigations, id: string) {
  for (let i = 0; i < 300; i++) {
    const state = service.get(id);
    if (state.state !== 'running') return state;
    await delay(10);
  }
  assert.fail('Investigation did not settle.');
}

test('custom replay runs extraction and semantic corrections through the normal case API with a separate oracle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-shared-replay-'));
  const unused = async () => { throw new Error('Unexpected model dispatch.'); };
  const app = await startApplication({ dataDir: dir, offline: true, preparationOnly: true, disableBackgroundTimers: true,
    adviser: { extract: unused, recommend: unused }, testLedger: join(dir, 'paused.sqlite') });
  try {
    for (const kind of ['extraction', 'binding', 'semantic'] as const) {
      const { run, change, suite } = seedRecoveryFixture(app.store, app.library, kind);
      const savedRun = app.store.get(run.id);
      const snapshots = () => ['workflow_versions', 'runs', 'queue_jobs', 'asset_submissions'].map(table =>
        app.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
      const before = snapshots();
      const created = await call<Report>(app.origin, '/api/investigations', 'POST', { runId: run.id, mode: 'B1', request: kind });
      assert.equal(created.status, 201);
      const route = `/api/investigations/${created.data.id}`;
      assert.equal((await call(app.origin, `${route}/start`, 'POST', { allowRead: false })).status, 202);
      assert.equal((await report(app.investigations, created.data.id)).state, 'complete');
      assert.equal((await call(app.origin, `${route}/validate-recovery`, 'POST', change)).status, 200);
      assert.equal((await call(app.origin, `${route}/replay`, 'POST', { authorized: false, suite })).status, 400);
      assert.equal((await call(app.origin, `${route}/replay`, 'POST', { authorized: true, suite: { ...suite, oracle: {} } })).status, 400);
      assert.equal(app.investigations.get(created.data.id).counts.replay, 0);
      const result = await call<Report>(app.origin, `${route}/replay`, 'POST', { authorized: true, suite });
      assert.equal(result.status, 200);
      assert.equal(result.data.state, 'complete');
      const replay = result.data.replay!;
      assert.ok('oracleHash' in replay);
      assert.equal(replay.oracleHash, digest(suite.oracle));
      assert.deepEqual(replay.scenarios.map(item => [item.baselinePassed, item.correctedPassed]),
        [[false, true], [true, true], [true, true], [true, true], [true, true]], JSON.stringify(replay.scenarios));
      assert.equal(replay.scenarios[0]!.before.outcome, kind === 'semantic' ? 'stopped' : 'prepared');
      assert.equal(replay.usesRevisedInjectedResponse, kind === 'binding');
      assert.equal(replay.scenarios[0]!.after.outcome, 'prepared');
      assert.deepEqual(snapshots(), before);
      assert.deepEqual(app.store.get(run.id), savedRun);
      assert.equal(app.erpRecordCount(), 0);
      assert.equal(app.meter.report().total, 0);
    }
  } finally { await app.close(); await rm(dir, { force: true, recursive: true }); }
});

test('qualified Snipe-IT and EspoCRM reader contracts inspect distinct record IDs without reconciliation', async t => {
  const store = new RunStore(':memory:');
  const evidence = new InvestigationEvidence(store.db, new ByoaRegistry(store.db), new WorkflowLibrary(store.db));
  const snipe = new SnipeAutomation({ operatorPassword: 'synthetic', readToken: 'test-reader' }, store);
  const espo = new EspoAutomation({ operator: 'synthetic', reader: 'test-reader' }, store);
  const service = new Investigations(store.db, evidence, { read: (run, id, approved, signal) =>
    run.assetInput ? snipe.inspectHistoricalRecord(run, id, approved, signal) : espo.inspectHistoricalRecord(run, id, approved, signal) });
  const requestPaths: string[] = [];
  const stored = new Map<string, unknown>();
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(init?.redirect, 'error');
    assert.match(new Headers(init?.headers).get('authorization')!, url.origin === snipeOrigin ? /^Bearer / : /^Basic /);
    requestPaths.push(input);
    const item = stored.get(input);
    return item === undefined ? new Response('{}', { status: 404 }) : Response.json(item);
  });
  const input = { assetTag: 'FP-A-21', serial: 'S-A-21', assetName: 'Kestrel reader sample', company: assetCatalog.company.name,
    model: assetCatalog.model.name, status: assetCatalog.status.name };
  const seed = { id: 1, asset_tag: 'FP-SNIPE-SEED-01', serial: 'FP-LAB-SN-SEED-01', name: 'FormPilot Seed Laptop',
    company: assetCatalog.company, model: assetCatalog.model, status_label: assetCatalog.status, assigned_to: null };
  stored.set(snipeOrigin + '/api/v1/hardware/1', seed);
  const crm = { firstName: 'Aster', lastName: 'Vale', accountName: 'Kestrel Optics', emailAddress: 'aster@example.test',
    phoneNumber: '+12025550123', description: 'Synthetic enquiry' };
  stored.set(espoOrigin + '/api/v1/App/user', { user: { userName: 'fp-lead-reader', type: 'regular' },
    acl: { table: { Lead: { read: 'all', create: 'no', edit: 'no', delete: 'no' } } } });

  const approval = (run: Run, draft: { id: string; version: number; hash: string }, target: 'snipe-it' | 'espocrm'): Approval => ({
    runId: run.id, draftId: draft.id, version: draft.version, hash: draft.hash, attempt: randomUUID(), at: run.createdAt,
    actor: 'local-employee', target, workflow: workflowKey(run.workflowRef!), ...(target === 'snipe-it' ? { company: input.company } : {}),
  });
  try {
    for (const target of ['snipe-it', 'espocrm'] as const) {
      const runs = [0, 1, 2].map(index => {
        const id = String(21 + index);
        const isAsset = target === 'snipe-it';
        const asset = { ...input, assetTag: `FP-A-${id}`, serial: `S-A-${id}` };
        const lead = { ...crm, lastName: `${crm.lastName} ${id}` };
        const authored = { workflow: leadWorkflow, definitionHash: digest(leadWorkflow), inputs: lead, dryRun: false };
        const run = isAsset ? store.createAsset(asset) : transaction(store.db, () => store.insertAuthored(authored, { leadInput: lead }));
        if (isAsset) store.update(run.id, ['ready'], { status: 'automating' }, 'automation-started');
        const draft = { id: randomUUID(), version: 1, payload: isAsset ? asset : lead };
        const hash = isAsset ? digest(draft) : digest({ run: run.id, workflow: workflowKey(workflowRef(leadWorkflow)),
          definition: authored.definitionHash, target: leadUrl, ...draft });
        const bound = { ...draft, hash };
        store.update(run.id, ['automating'], { status: 'awaiting-approval', ...(isAsset ? { assetDraft: { ...bound, payload: asset } } :
          { leadDraft: { ...bound, payload: lead } }) }, 'automation-verified');
        const approved = store.update(run.id, ['awaiting-approval'], { status: 'approved', approval: approval(run, bound, target) }, 'employee-approved-draft');
        store.event(run.id, 'submission-preparation-started', { attempt: approved.approval!.attempt });
        store.event(run.id, 'mapping-applied', { scope: target, version: 2, field: 'name' });
        if (isAsset) store.beginAssetSubmission(run.id, approved.approval!.attempt);
        else store.beginLeadSubmission(run.id, approved.approval!.attempt);
        if (index !== 2) store.observeStoredRecord(approved, id, isAsset ? { ...asset, unassigned: true } :
          { ...lead, status: 'New', assignedUserName: 'FormPilot fp-lead-operator' });
        else store.observeStoredRecord(approved, '99', isAsset ? asset : lead);
        const saved = store.update(run.id, ['submitting'], { status: 'verified-record', recordId: id }, 'test-verification');
        if (index !== 2) {
          stored.set(isAsset ? snipeOrigin + '/api/v1/hardware/' + id : espoOrigin + '/api/v1/Lead/' + id,
            isAsset ? { ...seed, id: Number(id), asset_tag: asset.assetTag, name: asset.assetName, serial: index ? 'Changed Serial' : asset.serial } :
              { ...lead, id, description: index ? 'Changed inquiry' : lead.description, status: 'New', assignedUserName: 'FormPilot fp-lead-operator' });
        }
        return saved;
      });
      const before = store.db.prepare('SELECT * FROM runs ORDER BY rowid').all();
      const created = service.create({ runId: runs[0]!.id, mode: 'B1', request: 'Inspect the applied mapping',
        dependency: { kind: 'mapping', scopeHash: digest(target), field: 'name', version: 2 } });
      service.start(created.id, true);
      const done = await report(service, created.id);
      assert.equal(done.state, 'complete');
      assert.deepEqual(done.damage?.totals, { records: 3, currentMatching: 1, currentDiscrepancy: 1, currentUnknown: 1, potential: 0 });
      assert.ok(done.damage?.rows.find(row => row.recordId === '22')?.comparison.states.includes('changed since execution'));
      assert.ok(done.damage?.rows.find(row => row.recordId === '23')?.comparison.states.includes('missing historical evidence'));
      assert.equal(evidence.execution(runs[2]!).original?.recordId, '99');
      assert.equal(evidence.execution(runs[2]!).original?.complete, false);
      assert.equal(evidence.execution(runs[0]!).subsequent.length, 1);
      assert.deepEqual(store.db.prepare('SELECT * FROM runs ORDER BY rowid').all(), before);
    }
    assert.equal(requestPaths.length, 12);
  } finally { await service.close(); store.db.close(); }
});

test('the canvas reader preserves exact line-level observations through the investigation API', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-canvas-inspector-'));
  const app = await startApplication({ dataDir: dir, offline: true, visual: true, preparationOnly: true, disableBackgroundTimers: true });
  const database = sqlite(join(dir, 'canvas-erp.sqlite'));
  try {
    const invoice = parseVisualInvoice(publicInvoice);
    const run = app.store.create('synthetic-canvas-fixture.pdf', 1, Buffer.alloc(0), 'visual');
    app.store.update(run.id, ['extracting'], { status: 'automating', visualInvoice: invoice }, 'automation-started');
    const draft = { id: randomUUID(), version: 1, hash: digest(invoice), invoice, visual: invoice };
    app.store.update(run.id, ['automating'], { status: 'awaiting-approval', draft }, 'automation-verified');
    const approval: Approval = { runId: run.id, draftId: draft.id, version: draft.version, hash: draft.hash, attempt: randomUUID(),
      at: run.createdAt, actor: 'local-employee', target: 'visual', company, workflow };
    const approved = app.store.update(run.id, ['awaiting-approval'], { status: 'approved', approval }, 'employee-approved-draft');
    app.store.update(run.id, ['approved'], { status: 'submitting' }, 'approval-consumed-for-posting');
    const recordId = randomUUID();
    const record = { ...draft, runId: run.id, recordId, attempt: approval.attempt, at: approval.at,
      invoice: { ...invoice, lines: invoice.lines.map((line, index) => index === 1 ? { ...line, description: 'Different fixture text' } : line) } };
    database.prepare('INSERT INTO canvas_records VALUES (?,?,?,?,?,?,?)').run(recordId, draft.id, approval.attempt, company,
      invoice.supplierId, invoice.invoiceNumber, JSON.stringify(record));
    app.store.observeStoredRecord(approved, recordId, invoice);
    app.store.update(run.id, ['submitting'], { status: 'verified-record', recordId }, 'test-verification');
    const created = await call<Report>(app.origin, '/api/investigations', 'POST', { runId: run.id, mode: 'B1', request: 'Compare lines' });
    assert.equal(created.status, 201);
    assert.equal((await call(app.origin, `/api/investigations/${created.data.id}/start`, 'POST', { allowRead: true })).status, 202);
    const done = await report(app.investigations, created.data.id);
    const comparison = done.anchorEvidence?.comparison;
    assert.deepEqual(comparison?.currentDifferences, ['lines.2.description']);
    assert.deepEqual(comparison?.changedFields, ['lines.2.description']);
    assert.deepEqual(comparison?.historicalDifferences, []);
    assert.equal(app.visualTarget!.count(), 1);
    assert.equal(database.prepare('SELECT data FROM canvas_records WHERE id=?').get(recordId)?.data, JSON.stringify(record));
    assert.equal(app.visualMeter!.report().total, 0);
  } finally { database.close(); await app.close(); await rm(dir, { force: true, recursive: true }); }
});
