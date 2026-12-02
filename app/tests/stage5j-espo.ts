import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import { applyPresentation } from '../benchmark/stage5j-presentation.ts';
import { startApplication } from '../src/server.ts';
import { defaultExtractionFor, authoringTargets } from '../src/authoring-model.ts';
import type { LibraryEntry, RecordingStatus } from '../src/authoring-model.ts';
import { leadSelectors } from '../src/espocrm.ts';
import type { Lead } from '../src/lead-contract.ts';
import type { Adviser } from '../src/gemini.ts';
import { createTextPdf } from './stage5i-fixtures.ts';
import { root, call, awaitRun } from './driver.ts';

const dir = join(root, 'evidence', 'stage5j');
await mkdir(dir, { recursive: true });
const evidence = await mkdtemp(join(dir, 'espo-'));
const dataDir = await mkdtemp(join(root, 'var', 'stage5j-espo-'));
const makeLead = (): Lead => {
  const key = randomUUID().slice(0, 8);
  return {
    firstName: 'Rae',
    lastName: 'Synthetic-' + key,
    accountName: 'FormPilot Training',
    emailAddress: 'rae.' + key + '@example.invalid',
    phoneNumber: '+12025550124',
    description: 'Synthetic request for equipment availability',
  };
};
let recording: Page | undefined;
let changed = '';
let combinedMode = false;
let recoveries = 0,
  extractions = 0;
const document = makeLead();
const adviser: Adviser = {
  extract: async () => {
    throw new Error('Unexpected invoice extraction.');
  },
  recommend: async () => {
    throw new Error('Unexpected invoice recovery.');
  },
  recoverWorkflow: async (_id, ctx) => {
    recoveries++;
    const expectedByField: Record<string, string> = {
      firstName: 'Personal appellation before the family name',
      accountName: 'Prospective client organization',
      description: 'Customer project summary',
    };
    const wanted = expectedByField[ctx.field];
    const item = wanted ? ctx.candidates.find((c) => c.label === wanted) : undefined;
    return {
      status: item ? 'match' : 'missing',
      candidate: item?.candidate ?? null,
      action: item ? 'fill' : null,
      basis: item ? 'label' : 'insufficient',
    };
  },
  extractDocument: async () => {
    extractions++;
    return {
      model: 'injected-5j',
      data: {
        documentSummary: 'Synthetic customer inquiry',
        fields: Object.fromEntries(
          Object.entries(document).map(([k, v]) => [
            k,
            { status: 'extracted', value: v, evidence: v, page: 1, reason: null, alternatives: [] },
          ]),
        ),
      },
    };
  },
};
async function presentation(page: Page) {
  if (combinedMode) {
    await applyPresentation(page, {
      target: 'espocrm',
      edits: [
        { field: 'accountName', component: true, id: 'client-org-v2', label: 'Prospective client organization', move: 'last' },
        { field: 'description', component: true, id: 'inquiry-summary-v2', label: 'Customer project summary', move: 'first' },
      ],
    });
    return;
  }
  if (changed)
    await applyPresentation(page, {
      target: 'espocrm',
      edits: [{ field: 'firstName', component: true, id: 'customer-greeting-v2', label: changed }],
    });
}
const start = () =>
  startApplication({
    offline: true,
    dataDir,
    adviser,
    espoDirectory: join(root, 'var', 'stage5j-espocrm'),
    espoPresentation: presentation,
    observeLeadRecording: (page) => {
      recording = page;
    },
  });
let app = await start();
async function request<T>(path: string, body?: unknown, method = 'POST') {
  const result = await call<T>(app.origin, path, method, body);
  assert(result.status >= 200 && result.status < 300, path + ' ' + JSON.stringify(result.data));
  return result.data;
}
async function publish(entry: LibraryEntry) {
  const route = '/api/workflows/' + entry.id;
  const dry = await request<{ id: string; entry: LibraryEntry }>(route + '/test', {
    revision: entry.revision,
    input: makeLead(),
  });
  await awaitRun(app.origin, dry.id, 'prepared');
  await request(route + '/publish', { revision: dry.entry.revision, reviewed: true, testRunId: dry.id });
}
const records: unknown[] = [];
try {
  const dashboardBrowser = await openBrowser();
  let manual: LibraryEntry;
  try {
    const dashboard = await dashboardBrowser.newPage({ viewport: { width: 1440, height: 900 } });
    await dashboard.goto(app.origin);
    const button = (name: string) => dashboard.getByRole('button', { name, exact: true });
    await button('Workflows').click();
    await button('Create workflow').click();
    await dashboard.getByLabel('Workflow name', { exact: true }).fill('Manual lead intake');
    await dashboard.getByLabel('Target application', { exact: true }).selectOption('espocrm');
    await dashboard.getByLabel(/Include the qualified starting/).check();
    const response = dashboard.waitForResponse(
      (r) => r.url() === app.origin + '/api/workflows' && r.request().method() === 'POST',
    );
    await button('Create draft').click();
    manual = await (await response).json();
    await dashboard.getByRole('heading', { name: 'Manual lead intake', exact: true }).waitFor();
    await dashboard.screenshot({ path: join(evidence, 'lead-workflow-editor.png') });
  } finally {
    await dashboardBrowser.close();
  }

  await publish(manual);
  const sample = makeLead();
  await request('/api/recording', {
    name: 'Recorded inquiry intake',
    target: 'espocrm',
    screen: 'lead-create',
    authorized: true,
    fields: authoringTargets.espocrm.controls,
    sample,
  });
  for (let i = 0; i < 120 && !recording; i++) {
    const status = await request<RecordingStatus>('/api/recording', undefined, 'GET');
    assert.notEqual(status.state, 'interrupted', status.message);
    await delay(200);
  }
  assert(recording);
  for (const [key, selector] of Object.entries(leadSelectors)) {
    const box = recording.locator('#main').locator(selector);
    await box.fill(key === 'phoneNumber' ? sample.phoneNumber.slice(2) : sample[key as keyof Lead]);
    await box.blur();
  }
  const finished = await request<{ entry: LibraryEntry }>('/api/recording/stop', {});
  const entry = finished.entry;
  assert(entry?.draft, 'Recording did not produce a draft.');
  assert.equal(entry.evidence?.events.filter((e) => e.kind === 'input').length, 6);
  assert(!entry.evidence?.events.some((e) => e.kind === 'unsupported'));
  const route = '/api/workflows/' + entry.id;
  const configured = await request<LibraryEntry>(
    route,
    { revision: entry.revision, draft: { ...entry.draft, extraction: defaultExtractionFor(entry.draft) } },
    'PUT',
  );
  await publish(configured);
  const pdf = await createTextPdf({
    title: 'Customer inquiry',
    vendor: 'FormPilot Synthetic Lab',
    deliveryRef: 'INQ-5J',
    deliveryDate: '2026-11-29',
    lines: Object.entries(document).map(([label, value]) => ({ label, value })),
  });
  await writeFile(join(evidence, 'inquiry.pdf'), pdf);
  const upload = await fetch(app.origin + route + '/extract', {
    method: 'POST',
    headers: {
      origin: app.origin,
      'content-type': 'application/pdf',
      'x-workflow-version': '1',
      'x-document-name': 'inquiry.pdf',
    },
    body: new Uint8Array(pdf),
  });
  assert.equal(upload.status, 202);
  const { id } = await upload.json();
  const review = await awaitRun(app.origin, id, 'extraction-review');
  const inputs = Object.fromEntries(review.run.documentExtraction!.fields.map((f) => [f.key, f.currentValue]));
  assert.deepEqual(inputs, document);
  await request('/api/runs/' + id + '/review', { inputs }, 'PUT');
  await request('/api/runs/' + id + '/start', {});
  const prepared = await awaitRun(app.origin, id, 'awaiting-approval');
  assert.deepEqual(prepared.run.leadDraft?.payload, document);
  records.push({ case: 'PDF preparation', id, status: prepared.run.status, events: prepared.events });
  async function execute(name: string, mode: 'baseline' | 'hybrid', success: boolean, calls: number) {
    const before = recoveries,
      input = makeLead();
    const { id } = await request<{ id: string }>(route + '/execute', { version: 1, mode, input });
    const result = await awaitRun(app.origin, id, success ? 'awaiting-approval' : 'needs-review');
    assert.equal(recoveries - before, calls);
    if (success) assert.deepEqual(result.run.leadDraft?.payload, input);
    assert.equal(result.usage.total, 0);
    records.push({ case: name, id, status: result.run.status, events: result.events, reason: result.run.failure });
    return result.events;
  }
  await execute('familiar', 'baseline', true, 0);
  changed = 'Personal appellation before the family name';
  await execute('cold conventional', 'baseline', false, 0);
  assert((await execute('cold injected', 'hybrid', true, 1)).some((e) => e.kind === 'mapping-saved'));
  await app.close();
  app = await start();
  assert((await execute('restart', 'hybrid', true, 0)).some((e) => e.kind === 'mapping-reused'));
  changed = 'Unspecified appellation';
  assert((await execute('stale', 'hybrid', false, 1)).some((e) => e.kind === 'mapping-quarantined'));
  changed = '';
  combinedMode = true;
  await execute('combined account+description conventional', 'baseline', false, 0);
  await execute('combined account+description injected', 'hybrid', true, 2);
  assert.equal(extractions, 1);
  console.log('EspoCRM qualification passed', evidence);
} finally {
  await writeFile(
    join(evidence, 'results.json'),
    JSON.stringify({ dataDir, extractions, recoveries, records }, null, 2),
  );
  await app.close();
}
