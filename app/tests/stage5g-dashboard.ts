import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openBrowser } from '../../prototype/browser.ts';
import { assetCatalog, assetWorkflow } from '../src/workflows.ts';
import type { AssetInput } from '../src/workflows.ts';
import { awaitRun, call, pdfFixture, root } from './driver.ts';
import type { Detail } from './driver.ts';

const origin = process.argv[2] ?? 'http://127.0.0.1:4514';
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('The dashboard target must be loopback.');
const suffix = (process.argv[3] ?? randomUUID().slice(0, 8)).toUpperCase();
if (!/^[A-Z0-9]{1,12}$/.test(suffix)) throw new Error('Use an alphanumeric evidence suffix.');
const evidence = join(root, 'evidence', 'stage5g', new Date().toISOString().replace(/[:.]/g, '-'));
await mkdir(evidence, { recursive: true });
const save = (name: string, data: unknown) => writeFile(join(evidence, name + '.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const settings = (await call<{ mode: string; snipeConfigured: boolean }>(origin, '/api/runs')).data;
assert.equal(settings.mode, 'gemini-paused');
assert.equal(settings.snipeConfigured, true);
const browser = await openBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const runIds: string[] = [];
try {
  await page.goto(origin);
  const selectAsset = async () => {
    await page.getByRole('button', { name: 'New workflow', exact: true }).click();
    await page.getByLabel('Workflow', { exact: true }).selectOption(assetWorkflow.id);
  };
  async function stage(input: AssetInput, expected = 'awaiting-approval' as 'awaiting-approval' | 'needs-review') {
    await selectAsset();
    await page.getByLabel('Asset tag', { exact: true }).fill(input.assetTag);
    await page.getByLabel('Serial number', { exact: true }).fill(input.serial);
    await page.getByLabel('Asset name', { exact: true }).fill(input.assetName);
    for (const [label, value] of [['Company', input.company], ['Model', input.model], ['Status', input.status]]) {
      await page.getByLabel(label, { exact: true }).selectOption(value);
    }
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/assets/runs' && r.request().method() === 'POST'),
      page.getByRole('button', { name: 'Prepare in Snipe-IT', exact: true }).click(),
    ]);
    assert.equal(response.status(), 201);
    const { id } = await response.json() as { id: string };
    runIds.push(id);
    const done = await awaitRun(origin, id, expected);
    assert.equal(done.run.workflowRef?.id, assetWorkflow.id);
    assert.equal(done.run.workflowRef?.version, assetWorkflow.version);
    await save(input.assetTag, done);
    return done;
  }
  const sample = {
    assetTag: `FP-STAGE5G-${suffix}-01`, serial: `FP-SN-5G-${suffix}-01`, assetName: 'Stage 5G Review Laptop 01',
    company: assetCatalog.company.name, model: assetCatalog.model.name, status: assetCatalog.status.name,
  };
  const first = await stage(sample);
  assert.deepEqual(first.run.assetDraft?.payload, sample);
  assert(first.events.some(event => event.kind === 'asset-form-verified' && (event.detail as { absentBeforeSave: boolean }).absentBeforeSave));
  const saveButton = page.getByRole('button', { name: 'Approve and save asset', exact: true });
  await saveButton.waitFor();
  assert.equal(await saveButton.isDisabled(), true);
  await page.screenshot({ path: join(evidence, 'asset-approval-dark.png'), fullPage: true });
  const wrong = await call(origin, `/api/runs/${first.run.id}/approve`, 'POST', {
    accept: true, draftId: first.run.assetDraft?.id, version: first.run.assetDraft?.version, hash: '0'.repeat(64),
  });
  assert.equal(wrong.status, 409);

  const secondInput = { ...sample, assetTag: `FP-STAGE5G-${suffix}-02`, serial: `FP-SN-5G-${suffix}-02`, assetName: 'Stage 5G Review Laptop 02' };
  const second = await stage(secondInput);
  assert.deepEqual(second.run.assetDraft?.payload, secondInput);
  assert(second.events.some(event => event.kind === 'asset-form-verified' && (event.detail as { absentBeforeSave: boolean }).absentBeforeSave));
  const edited = { ...secondInput, assetName: 'Stage 5G Review Laptop 02 Revised' };
  const review = await call<Detail>(origin, `/api/runs/${second.run.id}/review`, 'PUT', edited);
  assert.equal(review.status, 200);
  assert.equal(review.data.run.assetDraft, undefined);
  const stale = await call(origin, `/api/runs/${second.run.id}/approve`, 'POST', {
    accept: true, draftId: second.run.assetDraft?.id, version: second.run.assetDraft?.version, hash: second.run.assetDraft?.hash,
  });
  assert.equal(stale.status, 409);

  const duplicate = await stage({ ...sample, assetTag: 'FP-SNIPE-SEED-01' }, 'needs-review');
  assert.match(duplicate.run.failure ?? '', /already exists/);

  await page.getByRole('button', { name: 'New workflow', exact: true }).click();
  const invoice = { supplier: 'Stage 5G Synthetic Supply', invoiceNumber: `STAGE5G-${suffix}`, invoiceDate: '2026-11-29', currency: 'MYR', total: '47.20' };
  await page.getByLabel('Invoice PDF').setInputFiles({ name: 'stage5g-owner-invoice.pdf', mimeType: 'application/pdf', buffer: await pdfFixture(invoice) });
  const [uploaded] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + '/api/runs' && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Extract invoice', exact: true }).click(),
  ]);
  const { id } = await uploaded.json() as { id: string };
  runIds.push(id);
  await awaitRun(origin, id, 'extraction-review');
  for (const [key, value] of Object.entries(invoice)) await page.locator('#' + key).fill(value);
  await page.getByRole('button', { name: 'Save reviewed invoice', exact: true }).click();
  await awaitRun(origin, id, 'ready');
  await page.getByRole('button', { name: 'Start browser automation', exact: true }).click();
  const invoiceDraft = await awaitRun(origin, id, 'awaiting-approval');
  assert(invoiceDraft.run.draft);
  await save('invoice-draft', invoiceDraft);
  const wrongTarget = await call(origin, `/api/runs/${first.run.id}/approve`, 'POST', {
    accept: true, draftId: invoiceDraft.run.draft.id, version: invoiceDraft.run.draft.version, hash: invoiceDraft.run.draft.hash,
  });
  assert.equal(wrongTarget.status, 409);

  await page.getByRole('button', { name: 'Executions', exact: false }).first().click();
  await page.getByText(assetWorkflow.name + ' · v1', { exact: true }).first().waitFor();
  await page.getByText('Supplier Invoice Entry · v1', { exact: true }).first().waitFor();
  await page.screenshot({ path: join(evidence, 'unified-history-dark.png'), fullPage: true });
  const theme = page.getByRole('button', { name: /theme|light mode/i }).first();
  if (await theme.count()) await theme.click();
  await selectAsset();
  await page.screenshot({ path: join(evidence, 'asset-intake-light.png'), fullPage: true });
  await page.setViewportSize({ width: 430, height: 900 });
  await page.waitForFunction(() => (document.querySelector('#primary-sidebar')?.getBoundingClientRect().right ?? 0) <= 1);
  await page.screenshot({ path: join(evidence, 'asset-intake-narrow.png'), fullPage: true });
  await save('results', { checks: { freshAssets: 2, absentBeforeSave: true, approveRequiresReview: true, stale: stale.status,
    wrongHash: wrong.status, wrongTarget: wrongTarget.status, duplicateEscalated: true, manualInvoiceDraft: true },
    approvalCandidates: { asset: first.run, invoice: invoiceDraft.run }, liveGemini: 0 });
  console.log(JSON.stringify({ evidence, assetRun: first.run.id, invoiceRun: invoiceDraft.run.id }));
} catch (error) {
  await page.screenshot({ path: join(evidence, 'first-failure.png'), fullPage: true }).catch(() => {});
  await save('first-failure', { reason: error instanceof Error ? error.message : String(error),
    runs: await Promise.all(runIds.map(id => call(origin, `/api/runs/${id}`))) });
  console.log(evidence);
  throw error;
} finally { await browser.close(); }
