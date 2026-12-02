import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import type { LibraryEntry, RecordingStatus } from '../src/authoring-model.ts';
import { startApplication } from '../src/server.ts';
import { snipeConfig } from '../src/snipe.ts';
import { snipeOrigin, tagRoute } from '../src/snipe-contract.ts';
import { assetCatalog } from '../src/workflows.ts';
import type { AssetInput } from '../src/workflows.ts';
import { awaitRun, call, root } from './driver.ts';
import type { Detail } from './driver.ts';

const configDir = process.env.FORMPILOT_SNIPEIT_CONFIG ?? join(root, '..', 'FormPilot AI Practical Experiments', 'continuation', 'docker');
const config = await snipeConfig(configDir);
assert(config, 'Run this check with the qualified local Snipe-IT credentials.');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const evidence = join(root, 'evidence', 'stage5h', stamp);
const dataDir = await mkdtemp(join(root, 'var', 'stage5h-dashboard-'));
await mkdir(evidence, { recursive: true });
const suffix = randomUUID().slice(0, 8).toUpperCase();
const results: Record<string, unknown> = { source: 'Scripted headed Chromium interactions', dataDir, suffix };
const save = (name: string, data: unknown) => writeFile(join(evidence, `${name}.json`), JSON.stringify(data, null, 2) + '\n');
let recordingPage: Page | undefined;
let preparedPage: Page | undefined;
const options: Parameters<typeof startApplication>[0] = { dataDir, offline: true, visual: true, snipeDirectory: configDir,
  observeSnipe: (page, phase) => { if (phase === 'recording') recordingPage = page; else preparedPage = page; } };
let app = await startApplication(options);
const browser = await openBrowser();
const dashboard = await browser.newPage({ viewport: { width: 1440, height: 960 } });
dashboard.setDefaultTimeout(12_000);
const get = <T,>(path: string) => call<T>(app.origin, path);
const button = (label: string) => dashboard.getByRole('button', { name: label, exact: true });
const waitText = (value: string) => dashboard.getByText(value, { exact: true }).first().waitFor();
const workflows = async () => {
  await (await button('All workflows').isVisible() ? button('All workflows') : button('Workflows')).click();
  await dashboard.getByRole('heading', { name: 'Your workflows' }).waitFor();
};
const workflowRow = (name: string) => dashboard.locator('.workflow-library-row').filter({ has: dashboard.getByText(name, { exact: true }) });

async function mutation(action: () => Promise<unknown>, route: RegExp, method: 'POST' | 'PUT' = 'POST', status = 202) {
  const [response] = await Promise.all([dashboard.waitForResponse(r => route.test(new URL(r.url()).pathname) && r.request().method() === method), action()]);
  const data = await response.json();
  assert.equal(response.status(), status, JSON.stringify(data));
  return data;
}

function asset(id: string, name = `Stage 5H Asset ${id}`): AssetInput {
  return { assetTag: `FP-5H-${suffix}-${id}`, serial: `SN-5H-${suffix}-${id}`, assetName: name,
    company: assetCatalog.company.name, model: assetCatalog.model.name, status: assetCatalog.status.name };
}

async function independentlyAbsent(tag: string) {
  const response = await fetch(snipeOrigin + '/api/v1/hardware' + tagRoute(tag), { headers: {
    Accept: 'application/json', Authorization: `Bearer ${config!.readToken}`,
  }, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000) });
  const value = await response.json();
  assert(response.status === 404 || response.ok && value.status === 'error' && /not found|does not exist/i.test(String(value.messages)));
}

async function fillDashboardAsset(input: AssetInput, prefix: string) {
  for (const [key, value] of Object.entries(input)) {
    const field = dashboard.locator(`#${prefix}-${key}`);
    if (!await field.count()) continue;
    if (await field.evaluate(element => element instanceof HTMLSelectElement)) await field.selectOption(value);
    else await field.fill(value);
  }
}

async function recordSetup(name: string, sample: AssetInput, ambiguous = false) {
  await workflows();
  await button('Record workflow').click();
  await dashboard.getByLabel('Workflow name', { exact: true }).fill(name);
  await fillDashboardAsset(sample, 'record-sample');
  if (ambiguous) await dashboard.locator('#record-sample-serial').fill(sample.assetTag);
  await dashboard.getByLabel(/I’m authorized/).check();
  recordingPage = undefined;
  await mutation(() => button('Start recording').click(), /^\/api\/recording$/);
  await waitText('Recording');
  assert(recordingPage, 'The headed target should be available after sign-in.');
  return recordingPage as Page;
}

async function demonstrate(page: Page, input: AssetInput) {
  const tag = page.locator('#asset_tag');
  await tag.fill('INTERMEDIATE-EDIT');
  await tag.fill(input.assetTag);
  await page.locator('#serial_1').fill(input.serial);
  for (const key of ['company', 'model', 'status'] as const) {
    const option = assetCatalog[key];
    const dropdown = page.locator(`[aria-labelledby="select2-${option.control}-container"]:visible`).first();
    const search = page.locator('.select2-container--open input.select2-search__field:visible').last();
    await dropdown.click();
    if (key === 'company') { await search.press('Escape'); await dropdown.click(); }
    await search.pressSequentially(input[key]);
    await page.getByRole('option', { name: 'rendered' in option ? option.rendered : option.name, exact: true }).click();
  }
  await page.locator('#optional_info').click();
  await page.locator('#name').fill(input.assetName);
}

async function validate() {
  const { issues } = await mutation(() => button('Validate workflow').click(), /\/validate$/, 'POST', 200);
  return issues as string[];
}

async function publishAsset(input: AssetInput, version: number) {
  assert.deepEqual(await validate(), []);
  await fillDashboardAsset(input, 'test-value');
  const test = await mutation(() => button('Test draft').click(), /\/test$/) as { id: string };
  const dry = await awaitRun(app.origin, test.id, 'prepared');
  assert(dry.run.assetDraft);
  const refused = await call(app.origin, `/api/runs/${test.id}/approve`, 'POST', {
    accept: true, draftId: dry.run.assetDraft.id, version: dry.run.assetDraft.version, hash: dry.run.assetDraft.hash,
  });
  assert.equal(refused.status, 409);
  await waitText('Dry run verified');
  await dashboard.getByLabel(/I reviewed the verified test values/).check();
  const published = await mutation(() => button(`Publish version ${version}`).click(), /\/publish$/, 'POST', 200) as LibraryEntry;
  assert.equal(published.latest, version);
  await dashboard.getByRole('button', { name: `Execute published v${version}`, exact: true }).waitFor();
  return { published, dry };
}

async function executeAsset(name: string, input: AssetInput, expected: AssetInput, version: number, workflowId: string, duplicate = false) {
  await workflows();
  await workflowRow(name).getByRole('button', { name: 'Execute', exact: true }).click();
  await fillDashboardAsset(input, 'run-value');
  const { id } = await mutation(() => button('Prepare for review').click(), /\/execute$/) as { id: string };
  const done = await awaitRun(app.origin, id, duplicate ? 'needs-review' : 'awaiting-approval');
  assert.equal(done.run.workflowRef?.version, version);
  assert.equal(done.run.workflowRef?.id, workflowId);
  if (duplicate) { assert.match(done.run.failure ?? '', /already exists/); return done; }
  assert.equal(await button('Approve and save asset').isDisabled(), true);
  assert.deepEqual(done.run.assetDraft?.payload, expected);
  assert(preparedPage, 'A real prepared Chromium form should be visible.');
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
  assert(done.events.some(event => event.kind === 'asset-form-verified'));
  await save(expected.assetTag, { run: done, formReadback: actual, independentTagLookup: 'absent' });
  return done;
}

try {
  await dashboard.goto(app.origin);
  const cancelled = await recordSetup('Cancelled asset recording', asset('CANCEL'));
  await cancelled.locator('#asset_tag').fill(asset('CANCEL').assetTag);
  await button('Cancel recording').click();
  await waitText('Recording cancelled. No workflow was created.');
  const interrupted = await recordSetup('Interrupted asset recording', asset('CLOSED'));
  await interrupted.close();
  await waitText('The recording browser closed or left Create Asset. Start a new session.');
  const afterCancel = (await get<{ library: LibraryEntry[] }>('/api/workflows')).data;
  assert.equal(afterCancel.library.length, 0);
  results.recordingCancellationAndClosedWindow = 'passed';

  const blockedInput = asset('BLOCK');
  const blockedPage = await recordSetup('Blocked asset recording', blockedInput);
  await demonstrate(blockedPage, blockedInput);
  const sentinel = `FP-SECRET-SENTINEL-${suffix}`;
  const notes = blockedPage.locator('textarea[name="notes"]');
  await notes.fill(sentinel);
  await blockedPage.locator('#submit_button').click();
  await waitText('Unapproved Save was blocked.');
  const { entry: blocked } = await mutation(() => button('Stop and generate draft').click(), /\/recording\/stop$/, 'POST', 200) as { entry: LibraryEntry };
  assert(!(JSON.stringify(blocked)).includes(sentinel));
  assert(!JSON.stringify(blocked).includes(config.operatorPassword));
  assert(!JSON.stringify(blocked).includes(config.readToken));
  assert((await validate()).some(issue => issue.includes('unsupported actions')));
  await independentlyAbsent(blockedInput.assetTag);
  results.blockedRecording = { workflow: blocked.id, screenshotFrames: blocked.evidence?.frames, unsupported: blocked.evidence?.events.filter(event => event.kind === 'unsupported'), absent: true };

  const demo = asset('DEMO');
  const recordedPage = await recordSetup('Recorded asset workflow', demo, true);
  await button('Pause recording').click();
  await waitText('Paused');
  await recordedPage.locator('#asset_tag').fill('PAUSED-EDIT');
  const paused = (await get<RecordingStatus>('/api/recording')).data;
  assert.equal(paused.events.length, 1);
  await button('Resume recording').click();
  await waitText('Recording');
  await demonstrate(recordedPage, demo);
  const { entry: recorded } = await mutation(() => button('Stop and generate draft').click(), /\/recording\/stop$/, 'POST', 200) as { entry: LibraryEntry };
  assert.equal(recorded.evidence?.events.filter(event => event.kind === 'input').length, 6);
  assert(recorded.evidence?.events.some(event => event.kind === 'keyboard' && event.key === 'Escape'));
  assert(!/INTERMEDIATE-EDIT|PAUSED-EDIT/.test(JSON.stringify(recorded)));
  assert((await validate()).some(issue => issue.includes('Asset tag')));
  const provision = await call(app.origin, `/api/workflows/${recorded.id}/publish`, 'POST', { revision: recorded.revision, reviewed: true, testRunId: randomUUID() });
  assert.equal(provision.status, 409);
  const fix = async (control: string, input: string) => {
    const index = recorded.draft?.actions.findIndex(action => 'control' in action && action.control === control) ?? -1;
    assert(index >= 0);
    await dashboard.getByLabel(`Input binding ${index + 1}`, { exact: true }).selectOption(input);
  };
  await fix('assetTag', 'assetTag');
  await fix('serial', 'serial');
  await mutation(() => button('Save draft').click(), new RegExp(`/api/workflows/${recorded.id}$`), 'PUT', 200);
  const redacted = await fetch(`${app.origin}/api/workflows/${recorded.id}/frames/after`);
  assert.equal(redacted.headers.get('content-type'), 'image/png');
  await writeFile(join(evidence, 'redacted-target-after.png'), Buffer.from(await redacted.arrayBuffer()));
  await dashboard.evaluate(() => window.scrollTo(0, 0));
  await dashboard.screenshot({ path: join(evidence, 'editor-dark.png') });
  await dashboard.getByRole('link', { name: 'Ordered steps', exact: true }).click();
  await dashboard.screenshot({ path: join(evidence, 'editor-steps-dark.png') });
  const recordedV1 = await publishAsset(asset('REC-TEST'), 1);
  const r1 = await executeAsset('Recorded asset workflow', asset('REC-1'), asset('REC-1'), 1, recorded.id);
  const r2 = await executeAsset('Recorded asset workflow', asset('REC-2'), asset('REC-2'), 1, recorded.id);
  results.recorded = { workflowId: recorded.id, testRun: recordedV1.dry.run.id, replay: [r1.run.id, r2.run.id], evidence: recorded.evidence };

  await workflows();
  await button('Create workflow').click();
  await dashboard.getByLabel('Workflow name', { exact: true }).fill('Manual asset workflow');
  await mutation(() => button('Create draft').click(), /^\/api\/workflows$/, 'POST', 201);
  await dashboard.getByRole('heading', { name: 'Manual asset workflow', exact: true }).waitFor();
  const fields = [['assetTag', 'Asset tag'], ['serial', 'Serial number'], ['assetName', 'Asset name']];
  for (const [index, [key, label]] of fields.entries()) {
    await button('Add input').click();
    await dashboard.getByLabel(`Display label ${index + 1}`, { exact: true }).fill(label);
    await dashboard.getByLabel(`Field name ${index + 1}`, { exact: true }).fill(key);
  }
  const steps = ['open:asset-create', 'fill:assetTag', 'fill:serial', 'prepare:optional-information', 'fill:assetName',
    'choose:company', 'choose:model', 'choose:status', 'verify:asset-create', 'approval:asset-create'];
  for (const code of steps) {
    await dashboard.getByLabel('Operation to add').selectOption(code);
    await button('Add step').click();
  }
  for (const [position, key] of [[2, 'assetTag'], [3, 'serial'], [5, 'assetName']] as const) {
    await dashboard.getByLabel(`Input binding ${position}`, { exact: true }).selectOption(key);
  }
  for (const [position, key] of [[6, 'company'], [7, 'model'], [8, 'status']] as const) {
    await dashboard.getByLabel(`Value source ${position}`, { exact: true }).selectOption('fixed');
    await dashboard.getByLabel(`Fixed value ${position}`, { exact: true }).selectOption(assetCatalog[key].name);
  }
  const manual = await mutation(() => button('Save draft').click(), /\/api\/workflows\/[a-f0-9-]+$/, 'PUT', 200) as LibraryEntry;
  assert(manual.draft);
  const invalid = structuredClone(manual.draft);
  invalid.actions[1] = { op: 'fill', control: 'assetTag', value: { input: 'missing' } };
  const invalidResult = await call<{ issues: string[] }>(app.origin, `/api/workflows/${manual.id}/validate`, 'POST', invalid);
  assert.match(JSON.stringify(invalidResult.data.issues), /Resolve the input/);
  const manualV1 = await publishAsset(asset('MAN-TEST'), 1);
  const m1 = await executeAsset('Manual asset workflow', asset('MAN-1'), asset('MAN-1'), 1, manual.id);
  const duplicate = await executeAsset('Manual asset workflow', { ...asset('DUP'), assetTag: 'FP-SNIPE-SEED-01' }, asset('DUP'), 1, manual.id, true);

  await workflows();
  await workflowRow('Manual asset workflow').getByRole('button', { name: 'Open', exact: true }).click();
  await dashboard.getByLabel('Value source 5', { exact: true }).selectOption('fixed');
  const fixedName = 'Stage 5H Configured Asset Name';
  await dashboard.getByLabel('Fixed value 5', { exact: true }).fill(fixedName);
  await mutation(() => button('Save as new draft').click(), /\/api\/workflows\/[a-f0-9-]+$/, 'PUT', 200);
  const manualV2 = await publishAsset(asset('CHG-TEST'), 2);
  const changed = await executeAsset('Manual asset workflow', asset('CHG'), { ...asset('CHG'), assetName: fixedName }, 2, manual.id);
  results.manual = { workflowId: manual.id, originalTest: manualV1.dry.run.id, originalRun: m1.run.id, duplicateStopped: duplicate.run.id,
    revisedTest: manualV2.dry.run.id, changedRun: changed.run.id, fixedName };

  await workflows();
  await button('Create workflow').click();
  await dashboard.getByLabel('Workflow name', { exact: true }).fill('Structured invoice workflow');
  await dashboard.getByLabel('Target application', { exact: true }).selectOption('simulated-erp');
  await dashboard.getByLabel(/Include the qualified starting/).check();
  const invoiceEntry = await mutation(() => button('Create draft').click(), /^\/api\/workflows$/, 'POST', 201) as LibraryEntry;
  assert.deepEqual(await validate(), []);
  const invoice = { supplier: 'Stage 5H Synthetic Supplier', invoiceNumber: `5H-${suffix}-INVOICE`, invoiceDate: '2026-11-29', currency: 'MYR', total: '65.20' };
  async function invoiceFields(prefix: string) {
    for (const [key, value] of Object.entries(invoice)) {
      const field = dashboard.locator(`#${prefix}-${key}`);
      if (key === 'currency') await field.selectOption(value); else await field.fill(value);
    }
  }
  await invoiceFields('test-value');
  const invoiceTest = await mutation(() => button('Test draft').click(), /\/test$/) as { id: string };
  await awaitRun(app.origin, invoiceTest.id, 'prepared');
  await waitText('Dry run verified');
  await dashboard.getByLabel(/I reviewed the verified test values/).check();
  await mutation(() => button('Publish version 1').click(), /\/publish$/, 'POST', 200);
  await button('Execute published v1').click();
  invoice.invoiceNumber += '-REPLAY';
  await invoiceFields('run-value');
  const invoiceExec = await mutation(() => button('Prepare for review').click(), /\/execute$/) as { id: string };
  const invoiceResult = await awaitRun(app.origin, invoiceExec.id, 'awaiting-approval');
  assert.equal(invoiceResult.run.workflowRef?.id, invoiceEntry.id);
  assert.deepEqual(invoiceResult.run.fields, invoice);
  assert.equal(invoiceResult.run.draft?.invoice.totalMinor, 6520);
  assert.equal(app.erpRecordCount(), 0);
  results.invoice = { workflowId: invoiceEntry.id, testRun: invoiceTest.id, execution: invoiceExec.id, canonical: invoiceResult.run.draft?.invoice, postedRecords: 0 };

  await workflows();
  await workflowRow('Manual asset workflow').getByRole('button', { name: 'Open', exact: true }).click();
  await mutation(() => button('Archive workflow').click(), /\/archive$/, 'POST', 200);
  await button('Inspect version 1').click();
  await dashboard.getByRole('heading', { name: 'Published definition', exact: true }).waitFor();
  await app.close();
  app = await startApplication(options);
  const v1 = (await get<LibraryEntry>(`/api/workflows/${manual.id}`)).data;
  assert.equal(v1.archived, true);
  assert.equal(v1.latest, 2);
  const prior = (await get<Detail>(`/api/runs/${m1.run.id}`)).data;
  assert.equal(prior.run.workflowRef?.version, 1);
  assert.deepEqual(prior.run.authored?.workflow.actions, manualV1.published.published?.actions);
  const archivedRunAttempt = await call(app.origin, `/api/workflows/${manual.id}/execute`, 'POST', { version: 2, input: {} });
  assert.equal(archivedRunAttempt.status, 409);
  await dashboard.goto(app.origin);
  await workflows();
  await dashboard.locator('.theme-toggle-btn').click();
  await dashboard.setViewportSize({ width: 420, height: 900 });
  await dashboard.waitForFunction(() => (document.querySelector('.sidebar')?.getBoundingClientRect().right ?? 0) < 1);
  await dashboard.screenshot({ path: join(evidence, 'library-light-narrow.png'), fullPage: true });
  await dashboard.setViewportSize({ width: 1440, height: 960 });

  const proof = asset('OWNER-PROOF', 'Stage 5H Owner Proof Laptop');
  const staged = await executeAsset('Recorded asset workflow', proof, proof, 1, recorded.id);
  results.finalProofPending = { runId: staged.run.id, record: proof, hash: staged.run.assetDraft?.hash, unassigned: true, authorization: 'pending' };
  results.restartAndArchive = 'passed';
  await dashboard.screenshot({ path: join(evidence, 'pending-owner-proof.png'), fullPage: true });
  await save('results', results);
  console.log(`Stage 5H browser evidence: ${evidence}\nState: ${dataDir}\nPending owner proof: ${staged.run.id}`);
} catch (error) {
  await save('failure', { results, message: error instanceof Error ? error.message : 'Browser proof failed.' });
  await dashboard.screenshot({ path: join(evidence, 'dashboard-at-failure.png'), fullPage: true }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  await app.close();
}
