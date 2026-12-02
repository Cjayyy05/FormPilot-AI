import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { signApproval } from '../src/browser-contract.ts';
import { Stage3Meter } from '../src/gemini.ts';
import { InvestigationEvidence } from '../src/investigation-evidence.ts';
import { fieldsFromInvoice, pdfPages } from '../src/invoice.ts';
import { startApplication } from '../src/server.ts';
import { RunStore, sqlite } from '../src/store.ts';
import type { Editor } from '../src/invoice.ts';
import type { Layout, Run } from '../src/store.ts';
import { awaitRun, call, doApprove, doStart, pdfFixture, root } from './driver.ts';

const editor: Editor = { supplier: 'Meranti Test Supplies', invoiceNumber: 'STAGE3-01', invoiceDate: '2026-11-27', currency: 'MYR', total: '1481.60' };

test('uploaded PDF validation checks actual format, size and page count', async () => {
  assert.equal(await pdfPages(await pdfFixture(editor)), 1);
  await assert.rejects(pdfPages(Buffer.from('invoice content')), /complete PDF/);
  await assert.rejects(pdfPages(Buffer.from('%PDF-1.7\n999garbage\n%%EOF')), /corrupt/);
  await assert.rejects(pdfPages(Buffer.alloc(5 * 1024 * 1024 + 1)), /5 MB/);
  await assert.rejects(pdfPages(await pdfFixture(editor, 4)), /one to three/);
});

test('meter enforces both cumulative limits, persists accounting and preserves missing usage', async () => {
  await mkdir(join(root, 'var'), { recursive: true });
  const dir = await mkdtemp(join(root, 'var', 'meter-'));
  const file = join(dir, 'meter.sqlite');
  let meter = new Stage3Meter(file);
  const model = 'gemini-3.8-flash';
  await assert.rejects(meter.send('fault', 'extraction', model, async () => {
    assert.equal(meter.report().rows[0].status, 'in-flight');
    await assert.rejects(meter.send('concurrent', 'recovery', model, async () => assert.fail('Second transport must not run')), /already in flight/);
    throw new Error('simulated transport fault');
  }), /failed/);
  assert.ok(meter.report().estimatedNanodollars > 0);
  meter.db.close();
  meter = new Stage3Meter(file);
  assert.equal(meter.report().total, 1);
  for (let i = 1; i < 40; i++) await meter.send('meter-test', 'recovery', model, async () => ({ text: '{}', usage: { input: 1, output: 1 } }));
  await assert.rejects(meter.send('over-limit', 'recovery', model, async () => assert.fail('Request 41 must not run')), /budget exhausted/);
  meter.db.close();
  const costMeter = new Stage3Meter(join(dir, 'cost.sqlite'));
  await assert.rejects(costMeter.send('reported-cost', 'extraction', model, async () => ({ text: '{}', usage: { input: 1, output: 300_000 } })), /exceeded/);
  await assert.rejects(costMeter.send('over-cost', 'extraction', model, async () => assert.fail('Cost cap must block transport')), /budget exhausted/);
  costMeter.db.close();
});

test('headed browser and mock adviser prove approval, duplicate, interrupted and wrong-record boundaries', { timeout: 130_000 }, async () => {
  const dir = await mkdtemp(join(root, 'var', 'safety-'));
  const key = randomBytes(32);
  let wrongField = false;
  const testFaults: Record<string, 'lose-response' | 'omit-record' | 'alter-record' | undefined> = {
    'LOSE-01': 'lose-response', 'ABSENT-01': 'omit-record', 'WRONG-01': 'alter-record',
  };
  const app = await startApplication({ dataDir: dir, testLedger: join(dir, 'test-ledger.sqlite'), signingKey: key,
    adviser: { extract: async () => ({ ...editor, invoiceNumber: null }), recommend: async (_id, input) => wrongField ? {
      outcome: 'mapping', dismissalId: null, reason: 'Intentional wrong-field control',
      mappings: [{ field: 'invoiceNumber', candidateId: input.candidates.find(item => item.name === 'Customer reference')?.id }],
    } : { outcome: 'post-record' } },
    erpFault: record => testFaults[record.invoice.invoiceNumber],
  });
  const rejectedDocument = await call(app.origin, '/api/runs', 'POST', Buffer.from('invalid PDF'));
  assert.equal(rejectedDocument.status, 409);
  const pdf = await pdfFixture(editor);
  const testEvidence: { label: string; state: string; count: number; evidence: unknown }[] = [];
  const save = (label: string, result: Awaited<ReturnType<typeof awaitRun>>) => testEvidence.push({ label, state: result.run.status, count: app.erpRecordCount(),
    evidence: { run: result.run, events: result.events } });

  async function entry(invoiceNumber: string, layout: Layout = 'normal', mode = 'baseline') {
    const uploaded = await call<{ id: string }>(app.origin, '/api/runs', 'POST', pdf);
    assert.equal(uploaded.status, 202);
    const id = uploaded.data.id;
    const extracted = await awaitRun(app.origin, id, 'extraction-review');
    assert.equal((extracted.run.extraction as { invoiceNumber: unknown }).invoiceNumber, null);
    assert.equal((await doStart(app.origin, id, layout, mode)).status, 409);
    const reviewed = await call(app.origin, `/api/runs/${id}/review`, 'PUT', { ...editor, invoiceNumber });
    assert.equal(reviewed.status, 200);
    const started = await doStart(app.origin, id, layout, mode);
    assert.equal(started.status, 202);
    return id;
  }

  try {
    const normal = await entry(editor.invoiceNumber, 'popup-known');
    const draft = await awaitRun(app.origin, normal, 'awaiting-approval');
    assert.ok(draft.events.some(event => event.kind === 'deterministic-fallback' && (event.detail as { field: string }).field === 'total'));
    assert.ok(draft.events.some(event => event.kind === 'modal-dismissed' && (event.detail as { source: string }).source === 'conventional'));
    assert.equal(draft.run.fields?.invoiceNumber, editor.invoiceNumber);
    assert.equal((draft.run.extraction as { invoiceNumber: unknown }).invoiceNumber, null);
    assert.equal(app.erpRecordCount(), 0);
    assert.equal((await call(app.origin, `/api/runs/${normal}/approve`, 'POST', { accept: false })).status, 400);
    assert.equal((await doApprove(app.origin, { ...draft.run, draft: { ...draft.run.draft!, version: draft.run.draft!.version + 1 } })).status, 409);
    const withoutGrant = await fetch(`${app.erpOrigin}/drafts/${draft.run.draft!.id}/post`, { method: 'POST', headers: { origin: app.erpOrigin } });
    assert.equal(withoutGrant.status, 403);
    assert.equal((await doApprove(app.origin, draft.run)).status, 202);
    const posted = await awaitRun(app.origin, normal, 'verified-record');
    assert.equal(app.erpRecordCount(), 1);
    assert.deepEqual(fieldsFromInvoice(posted.run.draft!.invoice), editor);
    const provenance = new InvestigationEvidence(app.store.db, app.byoaRegistry, app.library).execution(posted.run);
    assert.match(provenance.definitionHash ?? '', /^[a-f0-9]{64}$/);
    assert.match(provenance.extractionConfigHash ?? '', /^[a-f0-9]{64}$/);
    assert.equal(provenance.original?.recordId, posted.run.recordId);
    assert.equal(provenance.entries.find(item => item.kind === 'upload-accepted')?.data.documentHash?.toString().length, 64);
    assert.equal(provenance.mappingPhase, 'release');
    const observed = await app.automation.inspectHistoricalRecord(posted.run, posted.run.recordId!, provenance.approved!, AbortSignal.timeout(15_000));
    assert.deepEqual(observed.values, provenance.original?.values);
    assert.equal((await doApprove(app.origin, posted.run)).status, 409);
    const replay = await fetch(`${app.erpOrigin}/drafts/${posted.run.draft!.id}/post`, { method: 'POST', redirect: 'manual',
      headers: { origin: app.erpOrigin, 'x-formpilot-approval': signApproval(key, posted.run.approval!) } });
    assert.equal(replay.status, 303);
    assert.equal(replay.headers.get('location'), `/records/${posted.run.recordId}`);
    assert.equal(app.erpRecordCount(), 1);
    save('no-approval, stale token, verified posting, repeat approval and genuine attempt replay', posted);

    const ordinary = await awaitRun(app.origin, await entry('ORDINARY-ID-01', 'identifiers'), 'awaiting-approval');
    assert.ok(ordinary.events.some(event => event.kind === 'deterministic-fallback'));
    assert.ok(!ordinary.events.some(event => event.kind === 'live-recovery'));
    assert.equal((await call(app.origin, `/api/runs/${ordinary.run.id}/reject`, 'POST', {})).status, 200);
    assert.equal(app.erpRecordCount(), 1);
    save('ordinary ID changes with accessible labels recovered conventionally', ordinary);

    const duplicate = await awaitRun(app.origin, await entry(editor.invoiceNumber), 'awaiting-approval');
    assert.equal((await doApprove(app.origin, duplicate.run)).status, 202);
    const duplicateResult = await awaitRun(app.origin, duplicate.run.id, 'needs-review');
    assert.match(duplicateResult.run.failure ?? '', /Duplicate/i);
    assert.equal(app.erpRecordCount(), 1);
    save('duplicate business invoice rejected', duplicateResult);

    const modified = await awaitRun(app.origin, await entry('EDIT-01'), 'awaiting-approval');
    const db = sqlite(join(dir, 'erp.sqlite'));
    const row = JSON.parse(String(db.prepare('SELECT data FROM drafts WHERE id=?').get(modified.run.draft!.id)!.data));
    row.version++;
    row.values.total = '1400.00';
    db.prepare('UPDATE drafts SET data=? WHERE id=?').run(JSON.stringify(row), modified.run.draft!.id);
    db.close();
    assert.equal((await doApprove(app.origin, modified.run)).status, 202);
    const stale = await awaitRun(app.origin, modified.run.id, 'needs-review');
    assert.match(stale.run.failure ?? '', /canonical draft differs|draft was changed/);
    assert.equal(app.erpRecordCount(), 1);
    save('ERP draft drift invalidated approval before submit', stale);

    for (const [ref, outcome, count] of [['LOSE-01', 'verified-record', 2], ['ABSENT-01', 'submission-unknown', 2], ['WRONG-01', 'submission-unknown', 3]] as const) {
      const item = await awaitRun(app.origin, await entry(ref), 'awaiting-approval');
      assert.equal((await doApprove(app.origin, item.run)).status, 202);
      const result = await awaitRun(app.origin, item.run.id, outcome);
      assert.equal(app.erpRecordCount(), count);
      assert.ok(result.events.some(event => event.kind === 'attempt-lookup'));
      if (ref === 'LOSE-01') assert.ok(result.events.some(event => event.kind === 'posting-response-lost'));
      if (ref === 'WRONG-01') assert.ok(result.events.some(event => event.kind === 'record-verification-failed'));
      if (ref === 'WRONG-01') {
        const saved = new InvestigationEvidence(app.store.db, app.byoaRegistry, app.library).execution(result.run);
        assert.equal(saved.original?.complete, true);
        assert.notDeepEqual(saved.original?.values, saved.approved);
      }
      assert.equal(result.run.recordId !== undefined, outcome === 'verified-record');
      save(ref, result);
    }

    const blocked = await awaitRun(app.origin, await entry('MODEL-01', 'renamed', 'hybrid'), 'needs-review');
    assert.equal(app.erpRecordCount(), 3);
    assert.ok(blocked.events.some(event => event.kind === 'recovery-rejected'));
    save('mocked posting action rejected by recovery schema', blocked);

    wrongField = true;
    const misbound = await awaitRun(app.origin, await entry('WRONG-SLOT-01', 'renamed', 'hybrid'), 'needs-review');
    assert.ok(misbound.events.some(event => event.kind === 'browser-readback' && (event.detail as { step: string }).step === 'supplier'));
    const review = app.automation.session!.page;
    assert.equal(await review.locator('[data-business-slot="invoiceNumber"]').innerText(), '');
    assert.equal(await review.locator('[data-business-slot="customerReference"]').innerText(), 'WRONG-SLOT-01');
    assert.equal(misbound.run.approval, undefined);
    assert.equal(app.erpRecordCount(), 3);
    save('wrong-field browser readback passed; canonical review rejected missing invoice reference and unexpected customer reference', misbound);

    const interrupted: Run = app.store.create('interrupted.pdf', 1, pdf);
    await app.close();
    const reopened = new RunStore(join(dir, 'formpilot.sqlite'));
    reopened.recoverInterrupted();
    assert.equal(reopened.get(interrupted.id).status, 'needs-review');
    assert.equal(reopened.get(normal).recordId, posted.run.recordId);
    reopened.db.close();
    const evidenceDir = process.env.FORMPILOT_TEST_EVIDENCE_DIR ?? join(dir, 'evidence');
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(join(evidenceDir, 'deterministic-safety.json'), JSON.stringify({ adviser: 'mock', testEvidence, interrupted: interrupted.id }, null, 2));
  } catch (error) { await app.close().catch(() => {}); throw error; }
});
