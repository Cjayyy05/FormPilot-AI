import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { matchesSubmission, reconcileAsset } from '../src/snipe-contract.ts';
import { RunStore } from '../src/store.ts';
import { startApplication } from '../src/server.ts';
import { assetCatalog, assetWorkflow, executeActions } from '../src/workflows.ts';
import type { AssetInput } from '../src/workflows.ts';
import { call, root } from './driver.ts';

const data: AssetInput = {
  assetTag: 'FP-5G-TEST-01', serial: 'SER-SYN-01', assetName: 'Synthetic laptop',
  company: assetCatalog.company.name, model: assetCatalog.model.name, status: assetCatalog.status.name,
};
const canonical = {
  id: 12, asset_tag: data.assetTag, serial: data.serial, name: data.assetName, company: assetCatalog.company,
  model: assetCatalog.model, status_label: assetCatalog.status, assigned_to: null,
};

test('shared interpreter applies changed fixed bindings and rejects unsupported operations', async () => {
  let observed = '';
  const field = async () => ({ write: async (value: string) => { observed = value; }, read: async () => observed });
  await executeActions([{ op: 'fill', control: 'assetName', value: { input: 'assetName' } }], data, { field });
  assert.equal(observed, data.assetName);
  await executeActions([{ op: 'fill', control: 'assetName', value: { fixed: 'Configured asset label' } }], data, { field });
  assert.equal(observed, 'Configured asset label');
  await assert.rejects(executeActions([{ op: 'advance', screen: 'external-write' }], data, { field }), /does not support/);
  await assert.rejects(executeActions([{ op: 'fill', control: 'assetName', value: { input: 'missing' } }], data, { field }), /missing/);
  await executeActions([{ op: 'fill', control: 'assetName', value: { input: 'missing', optional: true } }], data, { field });
  assert.equal(observed, 'Configured asset label');
});

test('unconfigured Snipe-IT reports a setup error while invoice targets remain available', async () => {
  const directory = await mkdtemp(join(root, 'var', 'stage5g-offline-'));
  const app = await startApplication({ dataDir: directory, offline: true, visual: true });
  try {
    const unavailable = await call<{ error: string }>(app.origin, '/api/assets/runs', 'POST', data);
    assert.equal(unavailable.status, 409);
    assert.match(unavailable.data.error, /Snipe-IT Docker project/);
    const runs = await call<{ mode: string; snipeConfigured: boolean; visualAvailable: boolean }>(app.origin, '/api/runs');
    assert.deepEqual([runs.data.mode, runs.data.snipeConfigured, runs.data.visualAvailable], ['gemini-paused', false, true]);
    assert.equal((await fetch(app.erpOrigin + '/records')).status, 200);
  } finally { await app.close(); }
});

test('asset Save guard rejects changed, duplicated, assigned and uploaded data', () => {
  const form = new FormData();
  for (const [key, value] of Object.entries({
    'asset_tags[1]': data.assetTag, 'serials[1]': data.serial, name: data.assetName,
    company_id: '1', model_id: '1', status_id: '4', _token: 'csrf-mock',
  })) form.set(key, value);
  assert.equal(matchesSubmission(form, data), true);
  form.append('asset_tags[1]', data.assetTag);
  assert.equal(matchesSubmission(form, data), false);
  form.set('asset_tags[1]', data.assetTag);
  for (const [key, value] of [
    ['asset_tags[2]', 'EXTRA'], ['assigned_user', '1'], ['location_id', '1'], ['image', new File(['bytes'], 'sample.txt')],
  ] as const) {
    form.set(key, value);
    assert.equal(matchesSubmission(form, data), false);
    form.delete(key);
  }
  form.set('name', 'A changed asset');
  assert.equal(matchesSubmission(form, data), false);
});

test('read-only reconciliation distinguishes confirmed, absent, ambiguous and unverifiable', async () => {
  const listed = { id: canonical.id, asset_tag: data.assetTag };
  const read = (rows: unknown[], idRecord: unknown = canonical) => async (path: string) => {
    if (path.startsWith('/bytag/')) return canonical;
    if (path.startsWith('?')) return { total: rows.length, rows };
    assert.equal(path, '/12');
    return idRecord;
  };
  assert.deepEqual(await reconcileAsset(read([listed]), data), { kind: 'confirmed', id: 12 });
  assert.deepEqual(await reconcileAsset(async () => undefined, data), { kind: 'absent' });
  assert.deepEqual(await reconcileAsset(read([listed, { ...listed, id: 21 }]), data), { kind: 'ambiguous' });
  assert.deepEqual(await reconcileAsset(read([listed], { ...canonical, serial: 'wrong' }), data), { kind: 'unverifiable' });
  assert.deepEqual(await reconcileAsset(async () => { throw new Error('network'); }, data), { kind: 'unverifiable' });
});

test('consumed asset approval remains reserved when an interrupted run is recovered', () => {
  const store = new RunStore(':memory:');
  try {
    const base = store.createAsset(data);
    const draft = { id: randomUUID(), hash: 'a'.repeat(64), version: 1, payload: data };
    const approval = { runId: base.id, draftId: draft.id, hash: draft.hash, version: 1, attempt: randomUUID(),
      at: base.createdAt, actor: 'local-employee' as const, target: 'snipe-it' as const, company: data.company, workflow: 'it-asset-registration:1' };
    const reference = store.get(base.id).workflowRef;
    assert.equal(reference?.version, assetWorkflow.version);
    store.update(base.id, ['ready'], { status: 'approved', assetDraft: draft, approval }, 'test');
    store.beginAssetSubmission(base.id, approval.attempt);
    store.recoverInterrupted();
    assert.equal(store.get(base.id).status, 'submission-unknown');
    assert.equal(store.assetAttempt(data.assetTag.toLowerCase())?.attempt, approval.attempt);
    assert.throws(() => store.beginAssetSubmission(base.id, approval.attempt), /stale/);
    const second = store.createAsset(data);
    const other = { ...approval, runId: second.id, attempt: randomUUID() };
    store.update(second.id, ['ready'], { status: 'approved', assetDraft: draft, approval: other }, 'test');
    assert.throws(() => store.beginAssetSubmission(second.id, other.attempt), /already exists/);
    assert.equal(store.get(second.id).status, 'approved');
  } finally { store.db.close(); }
});
