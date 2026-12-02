import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import type { LibraryEntry } from '../src/authoring-model.ts';
import type { DocumentExtractionCall } from '../src/gemini.ts';
import { startApplication } from '../src/server.ts';
import { snipeConfig } from '../src/snipe.ts';
import { snipeOrigin, tagRoute } from '../src/snipe-contract.ts';
import { assetCatalog } from '../src/workflows.ts';
import type { AssetInput } from '../src/workflows.ts';
import { awaitRun, call, root } from './driver.ts';
import { createRasterizedPdfFromPng, createTextPdf } from './stage5i-fixtures.ts';

const configDir = process.env.FORMPILOT_SNIPEIT_CONFIG ?? join(root, '..', 'FormPilot AI Practical Experiments', 'continuation', 'docker');
const config = await snipeConfig(configDir);
assert(config, 'Run this check with the qualified local Snipe-IT credentials.');

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const evidence = join(root, 'evidence', 'stage5i', `offline-dashboard-${stamp}`);
const dataDir = await mkdtemp(join(root, 'var', 'stage5i-dashboard-'));
await mkdir(evidence, { recursive: true });

const suffix = randomUUID().slice(0, 8).toUpperCase();
const results: Record<string, unknown> = {
  source: 'Scripted headed Chromium + injected mock extraction adviser (zero live Gemini calls)',
  dataDir,
  suffix,
};
const save = (name: string, data: unknown) => writeFile(join(evidence, `${name}.json`), JSON.stringify(data, null, 2) + '\n');

let recordingPage: Page | undefined;
let preparedPage: Page | undefined;
let extractCalls = 0;
let nextExtractionResponse: ((req: DocumentExtractionCall) => unknown) | undefined;

const app = await startApplication({
  dataDir,
  testLedger: join(dataDir, 'mock-ledger.sqlite'),
  visual: true,
  snipeDirectory: configDir,
  adviser: {
    extract: async () => { throw new Error('Built-in invoice extract not used in Stage 5I authored test.'); },
    recommend: async () => ({ outcome: 'ambiguous' }),
    extractDocument: async (_runId, req) => {
      extractCalls++;
      assert(nextExtractionResponse, 'No mock extraction response configured.');
      return { model: 'mock-stage5i-offline', data: nextExtractionResponse(req) };
    },
  },
  observeSnipe: (page, phase) => {
    if (phase === 'recording') recordingPage = page;
    else preparedPage = page;
  },
});

const browser = await openBrowser();
const dashboard = await browser.newPage({ viewport: { width: 1440, height: 960 } });
dashboard.setDefaultTimeout(14_000);

const button = (label: string) => dashboard.getByRole('button', { name: label, exact: true });
const waitText = (value: string) => dashboard.getByText(value, { exact: true }).first().waitFor();
const workflows = async () => {
  if (await button('All workflows').isVisible()) await button('All workflows').click();
  else await button('Workflows').click();
  await dashboard.getByRole('heading', { name: 'Your workflows' }).waitFor();
};
const workflowRow = (name: string) => dashboard.locator('.workflow-library-row').filter({ has: dashboard.getByText(name, { exact: true }) });

async function mutation(action: () => Promise<unknown>, route: RegExp, method: 'POST' | 'PUT' = 'POST', status = 202) {
  const responsePromise = dashboard.waitForResponse(
    r => route.test(new URL(r.url()).pathname) && r.request().method() === method,
  ).then(async r => ({ status: r.status(), data: await r.json().catch(() => undefined) }));
  await action();
  const res = await responsePromise;
  assert.equal(res.status, status, JSON.stringify(res.data));
  if (res.data === undefined && route.source.includes('extract')) {
    const runs = (await call<{ runs: { id: string }[] }>(app.origin, '/api/runs')).data.runs;
    assert(runs.length > 0, 'Expected extracted run in /api/runs.');
    return { id: runs[0]!.id };
  }
  return res.data;
}

function asset(id: string, name = `Stage 5I Asset ${id}`): AssetInput {
  return {
    assetTag: `FP-5I-${suffix}-${id}`,
    serial: `00${suffix}-${id}`,
    assetName: name,
    company: assetCatalog.company.name,
    model: assetCatalog.model.name,
    status: assetCatalog.status.name,
  };
}

async function independentlyAbsent(tag: string) {
  const response = await fetch(snipeOrigin + '/api/v1/hardware' + tagRoute(tag), {
    headers: { Accept: 'application/json', Authorization: `Bearer ${config!.readToken}` },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
  });
  const value = await response.json();
  assert(response.status === 404 || (response.ok && value.status === 'error' && /not found|does not exist/i.test(String(value.messages))));
}

async function renderScannedDeliveryPdf(assetInfo: AssetInput): Promise<Buffer> {
  const page = await browser.newPage({ viewport: { width: 820, height: 1120 } });
  try {
    await page.setContent(`<!doctype html><html><body style="font-family:Arial,sans-serif;background:#f4f2eb;padding:48px;color:#1d2430;">
      <div style="background:#fffdf8;border:2px solid #cbd5e1;padding:36px;transform:rotate(-0.4deg);">
        <h1 style="margin:0 0 8px;font-size:26px;">EQUIPMENT DELIVERY SLIP (SCANNED COPY)</h1>
        <p style="margin:0 0 24px;color:#475569;">Meranti IT Supply · Synthetic Test Document · Delivery Date: 29 Nov 2026</p>
        <table style="width:100%;border-collapse:collapse;font-size:17px;">
          <tr><td style="padding:10px;border-bottom:1px solid #cbd5e1;font-weight:bold;">Property Tag</td><td style="padding:10px;border-bottom:1px solid #cbd5e1;">${assetInfo.assetTag}</td></tr>
          <tr><td style="padding:10px;border-bottom:1px solid #cbd5e1;font-weight:bold;">S/N (Leading zeros preserved)</td><td style="padding:10px;border-bottom:1px solid #cbd5e1;">${assetInfo.serial}</td></tr>
          <tr><td style="padding:10px;border-bottom:1px solid #cbd5e1;font-weight:bold;">Hardware Description</td><td style="padding:10px;border-bottom:1px solid #cbd5e1;">${assetInfo.assetName}</td></tr>
          <tr><td style="padding:10px;font-weight:bold;">Courier Ref (ignore)</td><td style="padding:10px;">CR-99104-SYN</td></tr>
        </table>
      </div>
    </body></html>`);
    const png = await page.screenshot({ type: 'png', fullPage: true });
    return createRasterizedPdfFromPng(png);
  } finally {
    await page.close();
  }
}

async function verifyPreparedSnipeForm(expected: AssetInput) {
  assert(preparedPage, 'A real prepared Chromium Snipe-IT form should be visible.');
  const actual = {
    assetTag: await preparedPage.locator('input[name="asset_tags[1]"]').inputValue(),
    serial: await preparedPage.locator('input[name="serials[1]"]').inputValue(),
    assetName: await preparedPage.locator('input[name="name"]').inputValue(),
    company: await preparedPage.locator('select[name="company_id"]').inputValue(),
    model: await preparedPage.locator('select[name="model_id"]').inputValue(),
    status: await preparedPage.locator('select[name="status_id"]').inputValue(),
  };
  assert.deepEqual(actual, { ...expected, company: '1', model: '1', status: '4' });
  await independentlyAbsent(expected.assetTag);
  return actual;
}

async function fillDashboardAsset(input: AssetInput, prefix: string) {
  for (const [key, value] of Object.entries(input)) {
    const field = dashboard.locator(`#${prefix}-${key}`);
    if (!await field.count()) continue;
    if (await field.evaluate(element => element instanceof HTMLSelectElement)) await field.selectOption(value);
    else await field.fill(value);
  }
}

async function demonstrateSnipe(page: Page, input: AssetInput) {
  await page.locator('#asset_tag').fill(input.assetTag);
  await page.locator('#serial_1').fill(input.serial);
  for (const key of ['company', 'model', 'status'] as const) {
    const option = assetCatalog[key];
    const dropdown = page.locator(`[aria-labelledby="select2-${option.control}-container"]:visible`).first();
    const search = page.locator('.select2-container--open input.select2-search__field:visible').last();
    await dropdown.click();
    await search.pressSequentially(input[key]);
    await page.getByRole('option', { name: 'rendered' in option ? option.rendered : option.name, exact: true }).click();
  }
  await page.locator('#optional_info').click();
  await page.locator('#name').fill(input.assetName);
}

try {
  await dashboard.goto(app.origin);

  // === DEMO A: Recorded Snipe-IT workflow + configurable document extraction ===
  const recSample = asset('RECDEMO', 'Recorded Sample Laptop');
  await workflows();
  await button('Record workflow').click();
  await dashboard.getByLabel('Workflow name', { exact: true }).fill('Recorded Delivery Asset Workflow');
  await fillDashboardAsset(recSample, 'record-sample');
  await dashboard.getByLabel(/I’m authorized/).check();
  recordingPage = undefined;
  await mutation(() => button('Start recording').click(), /^\/api\/recording$/);
  await waitText('Recording');
  assert(recordingPage, 'Recording browser should open.');
  await demonstrateSnipe(recordingPage, recSample);
  const { entry: recorded } = await mutation(() => button('Stop and generate draft').click(), /\/recording\/stop$/, 'POST', 200) as { entry: LibraryEntry };

  // Enable AI document extraction in the no-code editor
  await dashboard.getByLabel('Enable AI document extraction', { exact: true }).check();
  await dashboard.getByLabel('Extraction document type', { exact: true }).fill('Equipment delivery note');
  await dashboard.getByLabel('Extraction meaning serial', { exact: true }).fill('Manufacturer hardware serial number with leading zeros preserved.');
  await dashboard.getByLabel('Extraction aliases serial', { exact: true }).fill('S/N, Serial No., Service Tag');
  await dashboard.screenshot({ path: join(evidence, 'editor-extraction-dark.png'), fullPage: true });

  await mutation(() => button('Save draft').click(), new RegExp(`/api/workflows/${recorded.id}$`), 'PUT', 200);
  const valIssues = (await mutation(() => button('Validate workflow').click(), /\/validate$/, 'POST', 200) as { issues: string[] }).issues;
  assert.deepEqual(valIssues, []);

  // Dry run and publish v1
  const dryAsset = asset('DRY-A', 'Dry Run Asset A');
  await fillDashboardAsset(dryAsset, 'test-value');
  const dryTest = await mutation(() => button('Test draft').click(), /\/test$/) as { id: string };
  await awaitRun(app.origin, dryTest.id, 'prepared');
  await waitText('Dry run verified');
  await dashboard.getByLabel(/I reviewed the verified test values/).check();
  await mutation(() => button('Publish version 1').click(), /\/publish$/, 'POST', 200);

  // Execute Demo A via PDF upload
  const demoAAsset = asset('DEMO-A', 'Meranti Ultrabook 14 Pro');
  const demoAPdf = await createTextPdf({
    title: 'Equipment Delivery Note',
    vendor: 'Meranti Hardware Sdn Bhd',
    deliveryRef: 'DN-5I-A01',
    deliveryDate: '2026-11-29',
    lines: [
      { label: 'Asset Tag', value: demoAAsset.assetTag },
      { label: 'S/N', value: demoAAsset.serial },
      { label: 'Equipment Description', value: demoAAsset.assetName },
    ],
  });
  const demoAPdfPath = join(evidence, 'demo-a-delivery.pdf');
  await writeFile(demoAPdfPath, demoAPdf);

  nextExtractionResponse = () => ({
    documentSummary: 'Delivery note for one synthetic laptop.',
    fields: {
      assetTag: { status: 'extracted', value: demoAAsset.assetTag, evidence: `Asset Tag: ${demoAAsset.assetTag}`, page: 1, reason: null, alternatives: [] },
      serial: { status: 'extracted', value: demoAAsset.serial, evidence: `S/N: ${demoAAsset.serial}`, page: 1, reason: null, alternatives: [] },
      assetName: { status: 'extracted', value: demoAAsset.assetName, evidence: `Equipment Description: ${demoAAsset.assetName}`, page: 1, reason: null, alternatives: [] },
    },
  });

  await button('Execute published v1').click();
  await dashboard.locator('#workflow-document-pdf').setInputFiles(demoAPdfPath);
  const demoAExtract = await mutation(() => button('Extract with AI').click(), /\/extract$/) as { id: string };
  await awaitRun(app.origin, demoAExtract.id, 'extraction-review');
  await waitText('Text confirmed');
  await dashboard.screenshot({ path: join(evidence, 'review-demo-a-dark.png'), fullPage: true });

  await mutation(() => button('Confirm workflow inputs').click(), /\/review$/, 'PUT', 200);
  await mutation(() => button('Prepare in Snipe-IT').click(), /\/start$/);
  const demoAReady = await awaitRun(app.origin, demoAExtract.id, 'awaiting-approval');
  assert.equal(await button('Approve and save asset').isDisabled(), true);
  const demoAForm = await verifyPreparedSnipeForm(demoAAsset);
  results.demoA = { runId: demoAReady.run.id, expected: demoAAsset, formReadback: demoAForm, absentBeforeSave: true };

  // === DEMO C: Scanned/rasterized PDF on the same published recorded workflow ===
  const demoCAsset = asset('DEMO-C', 'Scanned Dock Workstation');
  const demoCPdf = await renderScannedDeliveryPdf(demoCAsset);
  const demoCPdfPath = join(evidence, 'demo-c-scanned-delivery.pdf');
  await writeFile(demoCPdfPath, demoCPdf);

  nextExtractionResponse = () => ({
    documentSummary: 'Scanned equipment delivery slip.',
    fields: {
      assetTag: { status: 'extracted', value: demoCAsset.assetTag, evidence: `Property Tag ${demoCAsset.assetTag}`, page: 1, reason: null, alternatives: [] },
      serial: { status: 'extracted', value: demoCAsset.serial, evidence: `S/N ${demoCAsset.serial}`, page: 1, reason: null, alternatives: [] },
      assetName: { status: 'extracted', value: demoCAsset.assetName, evidence: `Hardware Description ${demoCAsset.assetName}`, page: 1, reason: null, alternatives: [] },
    },
  });

  await workflows();
  await workflowRow('Recorded Delivery Asset Workflow').getByRole('button', { name: 'Execute', exact: true }).click();
  await dashboard.locator('#workflow-document-pdf').setInputFiles(demoCPdfPath);
  const demoCExtract = await mutation(() => button('Extract with AI').click(), /\/extract$/) as { id: string };
  await awaitRun(app.origin, demoCExtract.id, 'extraction-review');
  await waitText('Scanned / image PDF');
  await waitText('Model-reported (scanned PDF)');
  await mutation(() => button('Confirm workflow inputs').click(), /\/review$/, 'PUT', 200);
  await mutation(() => button('Prepare in Snipe-IT').click(), /\/start$/);
  const demoCReady = await awaitRun(app.origin, demoCExtract.id, 'awaiting-approval');
  const demoCForm = await verifyPreparedSnipeForm(demoCAsset);
  results.demoC = { runId: demoCReady.run.id, hasSelectableText: false, expected: demoCAsset, formReadback: demoCForm, absentBeforeSave: true };

  // === DEMO D: Conflicting serial number -> blocked until human resolves without extra Gemini call ===
  const demoDAsset = asset('DEMO-D', 'Conflict Resolved Laptop');
  const altSerial = `00${suffix}-DEMO-D-ALT`;
  const demoDPdf = await createTextPdf({
    title: 'Packing Slip (Conflicting Serials)',
    vendor: 'Kinta Systems',
    deliveryRef: 'DN-5I-D01',
    deliveryDate: '2026-11-29',
    lines: [
      { label: 'Asset Tag', value: demoDAsset.assetTag },
      { label: 'Box Serial', value: demoDAsset.serial },
      { label: 'Chassis Serial', value: altSerial },
      { label: 'Item', value: demoDAsset.assetName },
    ],
  });
  const demoDPdfPath = join(evidence, 'demo-d-conflict.pdf');
  await writeFile(demoDPdfPath, demoDPdf);

  nextExtractionResponse = () => ({
    documentSummary: 'Delivery slip containing two conflicting serial numbers.',
    fields: {
      assetTag: { status: 'extracted', value: demoDAsset.assetTag, evidence: `Asset Tag: ${demoDAsset.assetTag}`, page: 1, reason: null, alternatives: [] },
      serial: { status: 'conflicting', value: null, evidence: `Box Serial: ${demoDAsset.serial}`, page: 1, reason: 'Two different serial numbers printed.', alternatives: [demoDAsset.serial, altSerial] },
      assetName: { status: 'extracted', value: demoDAsset.assetName, evidence: `Item: ${demoDAsset.assetName}`, page: 1, reason: null, alternatives: [] },
    },
  });

  await workflows();
  await workflowRow('Recorded Delivery Asset Workflow').getByRole('button', { name: 'Execute', exact: true }).click();
  await dashboard.locator('#workflow-document-pdf').setInputFiles(demoDPdfPath);
  const demoDExtract = await mutation(() => button('Extract with AI').click(), /\/extract$/) as { id: string };
  await awaitRun(app.origin, demoDExtract.id, 'extraction-review');
  await waitText('Conflicting');
  assert.equal(await button('Prepare in Snipe-IT').isDisabled(), true);
  const callsBeforeResolve = extractCalls;
  await button(demoDAsset.serial).click(); // Click candidate chip!
  await mutation(() => button('Confirm workflow inputs').click(), /\/review$/, 'PUT', 200);
  assert.equal(extractCalls, callsBeforeResolve); // No extra Gemini call!
  await mutation(() => button('Prepare in Snipe-IT').click(), /\/start$/);
  const demoDReady = await awaitRun(app.origin, demoDExtract.id, 'awaiting-approval');
  const demoDForm = await verifyPreparedSnipeForm(demoDAsset);
  results.demoD = { runId: demoDReady.run.id, callsBeforeResolve, callsAfterResolve: extractCalls, expected: demoDAsset, formReadback: demoDForm, absentBeforeSave: true };

  // === DEMO B: Manually authored workflow with manual assetTag + document serial/name ===
  await workflows();
  await button('Create workflow').click();
  await dashboard.getByLabel('Workflow name', { exact: true }).fill('Manual Asset Receipt Workflow');
  await dashboard.getByLabel(/Include the qualified starting/).check();
  const manualCreated = await mutation(() => button('Create draft').click(), /^\/api\/workflows$/, 'POST', 201) as LibraryEntry;
  assert(manualCreated.draft);

  // Switch company/model/status to fixed bindings and remove them from manual inputs, enable extraction with manual assetTag
  const customDraft = structuredClone(manualCreated.draft);
  customDraft.fields = [
    { key: 'assetTag', label: 'Internal asset tag', type: 'identifier', required: true },
    { key: 'serial', label: 'Hardware serial', type: 'identifier', required: true },
    { key: 'assetName', label: 'Equipment title', type: 'text', required: true },
  ];
  customDraft.actions = customDraft.actions.map(action => {
    if ('control' in action && action.control === 'company') return { ...action, value: { fixed: assetCatalog.company.name } };
    if ('control' in action && action.control === 'model') return { ...action, value: { fixed: assetCatalog.model.name } };
    if ('control' in action && action.control === 'status') return { ...action, value: { fixed: assetCatalog.status.name } };
    return action;
  });
  customDraft.extraction = {
    enabled: true,
    documentType: 'Vendor packing receipt (no internal asset tag)',
    instructions: 'Extract only serial number and equipment title. Internal asset tag is assigned manually.',
    maxPages: 3,
    fields: [
      { fieldKey: 'assetTag', source: 'manual' },
      { fieldKey: 'serial', source: 'document', meaning: 'Manufacturer hardware serial number.', aliases: ['Service Tag', 'Serial'], normalization: ['trim', 'preserve-identifier'], missingPolicy: 'manual-review' },
      { fieldKey: 'assetName', source: 'document', meaning: 'Equipment model description.', aliases: ['Model Description'], normalization: ['trim'], missingPolicy: 'manual-review' },
    ],
  };
  const savedManual = await call<LibraryEntry>(app.origin, `/api/workflows/${manualCreated.id}`, 'PUT', {
    revision: manualCreated.revision, draft: customDraft,
  });
  assert.equal(savedManual.status, 200);
  const dryB = asset('DRY-B', 'Manual Dry B');
  const dryBRes = await call<{ entry: LibraryEntry; id: string }>(app.origin, `/api/workflows/${manualCreated.id}/test`, 'POST', {
    revision: savedManual.data.revision,
    input: { assetTag: dryB.assetTag, serial: dryB.serial, assetName: dryB.assetName },
  });
  assert.equal(dryBRes.status, 202);
  await awaitRun(app.origin, dryBRes.data.id, 'prepared');
  const pubB = await call<LibraryEntry>(app.origin, `/api/workflows/${manualCreated.id}/publish`, 'POST', {
    revision: dryBRes.data.entry.revision, reviewed: true, testRunId: dryBRes.data.id,
  });
  assert.equal(pubB.status, 200);

  const demoBAsset = asset('DEMO-B', 'Manual Schema Workstation');
  const demoBPdf = await createTextPdf({
    title: 'Vendor Packing Receipt',
    vendor: 'Sungai Hardware Co.',
    deliveryRef: 'PR-5I-B01',
    deliveryDate: '2026-11-29',
    lines: [
      { label: 'Service Tag', value: demoBAsset.serial },
      { label: 'Model Description', value: demoBAsset.assetName },
    ],
  });
  const demoBPdfPath = join(evidence, 'demo-b-receipt.pdf');
  await writeFile(demoBPdfPath, demoBPdf);

  let demoBRequestedFields: string[] = [];
  nextExtractionResponse = req => {
    demoBRequestedFields = Object.keys((req.schema as { properties: { fields: { properties: Record<string, unknown> } } }).properties.fields.properties);
    return {
      documentSummary: 'Vendor packing receipt without internal asset tag.',
      fields: {
        serial: { status: 'extracted', value: demoBAsset.serial, evidence: `Service Tag: ${demoBAsset.serial}`, page: 1, reason: null, alternatives: [] },
        assetName: { status: 'extracted', value: demoBAsset.assetName, evidence: `Model Description: ${demoBAsset.assetName}`, page: 1, reason: null, alternatives: [] },
      },
    };
  };

  await workflows();
  await workflowRow('Manual Asset Receipt Workflow').getByRole('button', { name: 'Execute', exact: true }).click();
  await dashboard.locator('#workflow-document-pdf').setInputFiles(demoBPdfPath);
  const demoBExtract = await mutation(() => button('Extract with AI').click(), /\/extract$/) as { id: string };
  await awaitRun(app.origin, demoBExtract.id, 'extraction-review');
  assert.deepEqual(demoBRequestedFields, ['serial', 'assetName']); // Manual assetTag NOT sent to Gemini!
  assert.equal(await button('Prepare in Snipe-IT').isDisabled(), true);

  // Switch to light theme and capture review screenshot showing manual field + document fields + fixed bindings
  await dashboard.locator('.theme-toggle-btn').click();
  await dashboard.screenshot({ path: join(evidence, 'review-demo-b-light.png'), fullPage: true });

  await dashboard.locator('#doc-field-assetTag').fill(demoBAsset.assetTag);
  await mutation(() => button('Confirm workflow inputs').click(), /\/review$/, 'PUT', 200);
  await mutation(() => button('Prepare in Snipe-IT').click(), /\/start$/);
  const demoBReady = await awaitRun(app.origin, demoBExtract.id, 'awaiting-approval');
  const demoBForm = await verifyPreparedSnipeForm(demoBAsset);
  results.demoB = { runId: demoBReady.run.id, requestedDocumentFields: demoBRequestedFields, expected: demoBAsset, formReadback: demoBForm, absentBeforeSave: true };

  assert.equal(app.erpRecordCount(), 0);
  results.totalMockExtractionCalls = extractCalls;
  await save('results', results);
  console.log(`Stage 5I offline dashboard + real Snipe-IT validation PASSED.\nEvidence: ${evidence}\nState: ${dataDir}`);
} catch (error) {
  await save('failure', { results, message: error instanceof Error ? error.message : String(error) });
  await dashboard.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  await app.close();
}
