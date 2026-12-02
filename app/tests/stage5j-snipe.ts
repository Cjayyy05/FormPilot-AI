import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { applyPresentation } from '../benchmark/stage5j-presentation.ts';
import { startApplication } from '../src/server.ts';
import type { Adviser } from '../src/gemini.ts';
import type { LibraryEntry } from '../src/authoring-model.ts';
import { assetCatalog } from '../src/workflows.ts';
import { call, awaitRun, root } from './driver.ts';

const base = join(root, 'evidence', 'stage5j');
await mkdir(base, { recursive: true });
const evidence = await mkdtemp(join(base, 'snipe-'));
const dataDir = await mkdtemp(join(root, 'var', 'stage5j-snipe-'));
let label = '';
let requests = 0;
const adviser: Adviser = {
  extract: async () => {
    throw new Error('Unexpected invoice extraction.');
  },
  recommend: async () => {
    throw new Error('Unexpected legacy recovery.');
  },
  recoverWorkflow: async (_id, context) => {
    requests++;
    const item = context.candidates.find((c) => c.label === 'Factory-stamped unit reference');
    return {
      status: item ? 'match' : 'ambiguous',
      candidate: item?.candidate ?? null,
      action: item ? 'fill' : null,
      basis: item ? 'label' : 'insufficient',
    };
  },
};
async function presentation(page: Page) {
  if (label)
    await applyPresentation(page, {
      target: 'snipe-it',
      edits: [{ field: 'serial', component: true, id: 'unit-reference-v2', label: label }],
    });
}
const start = () =>
  startApplication({
    dataDir,
    offline: true,
    adviser,
    snipePresentation: presentation,
    snipeDirectory: join(root, '..', 'FormPilot AI Practical Experiments', 'continuation', 'docker'),
  });
let app = await start();
const records: unknown[] = [];
const input = () => {
  const key = randomUUID().slice(0, 8);
  return {
    assetTag: 'FP-5J-' + key,
    serial: 'SN-' + key,
    assetName: 'Training laptop ' + key,
    company: assetCatalog.company.name,
    model: assetCatalog.model.name,
    status: assetCatalog.status.name,
  };
};
try {
  const created = await call<LibraryEntry>(app.origin, '/api/workflows', 'POST', {
    name: 'Asset intake 5J',
    target: 'snipe-it',
    scaffold: true,
  });
  assert.equal(created.status, 201);
  const route = '/api/workflows/' + created.data.id;
  const dry = await call<{ id: string; entry: LibraryEntry }>(app.origin, route + '/test', 'POST', {
    revision: created.data.revision,
    input: input(),
  });
  assert.equal(dry.status, 202, JSON.stringify(dry.data));
  await awaitRun(app.origin, dry.data.id, 'prepared');
  const published = await call<LibraryEntry>(app.origin, route + '/publish', 'POST', {
    revision: dry.data.entry.revision,
    reviewed: true,
    testRunId: dry.data.id,
  });
  assert.equal(published.status, 200, JSON.stringify(published.data));
  async function execute(
    name: string,
    mode: 'baseline' | 'hybrid',
    expected: 'awaiting-approval' | 'needs-review',
    expectedCalls: number,
  ) {
    const before = requests;
    const started = await call<{ id: string }>(app.origin, route + '/execute', 'POST', {
      version: 1,
      input: input(),
      mode,
    });
    assert.equal(started.status, 202, JSON.stringify(started.data));
    const { run, events, usage } = await awaitRun(app.origin, started.data.id, expected);
    assert.equal(requests - before, expectedCalls);
    assert.equal(usage.total, 0);
    records.push({
      name,
      runId: run.id,
      status: run.status,
      reason: run.failure,
      events,
      injectedCalls: requests - before,
      usage: usage.total,
    });
    if (expected === 'awaiting-approval') assert(events.some((e) => e.kind === 'asset-form-verified'));
    return events;
  }
  await execute('familiar', 'baseline', 'awaiting-approval', 0);
  label = 'Factory-stamped unit reference';
  await execute('cold conventional', 'baseline', 'needs-review', 0);
  assert((await execute('cold injected', 'hybrid', 'awaiting-approval', 1)).some((e) => e.kind === 'mapping-saved'));
  await app.close();
  app = await start();
  assert(
    (await execute('restart fresh input', 'hybrid', 'awaiting-approval', 0)).some((e) => e.kind === 'mapping-reused'),
  );
  label = 'Unspecified reference';
  assert((await execute('changed again', 'hybrid', 'needs-review', 1)).some((e) => e.kind === 'mapping-quarantined'));
  console.log('Snipe-IT real browser qualification passed', evidence);
} finally {
  await writeFile(join(evidence, 'results.json'), JSON.stringify({ dataDir, requests, records }, null, 2));
  await app.close();
}
