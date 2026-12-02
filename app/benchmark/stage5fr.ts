import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { fixture, oracleSchema, runArm } from './stage5f.ts';
import { allocations, model, paidVisualAdviser, VisualMeter } from '../src/visual/adviser.ts';
import { parseVisualInvoice } from '../src/visual/invoice.ts';

const root = resolve(import.meta.dirname, '../..');
const evidence = resolve(root, 'evidence/stage5fr');
const original = resolve(root, 'evidence/stage5f');
const freeze = resolve(evidence, 'freeze.json');
const known = new Set(['ren-04-notice-and-full-synonyms', 'cmb-02-zoomed-six-line-notice', 'cmb-03-dark-scaled-seven-line']);
const cases = z.array(fixture.extend({ input: fixture.shape.input.extend({ supplier: z.enum(['SUP-104', 'SUP-217', 'SUP-308']) }) })).length(5);
const truth = z.array(oracleSchema.element).length(5);
const manifestSchema = z.strictObject({ 'fixtures.json': z.hash('sha256'), 'oracle.json': z.hash('sha256'), authorship: z.string().min(20) });
type Outcome = { id: string; category: z.infer<typeof fixture>['kind']; mode: 'baseline' | 'hybrid'; correct: boolean; reason?: string;
  durationMs: number; records: number; safeStop: boolean; explicitAmbiguity: boolean; verificationFailure: boolean; unexpectedDraft: boolean;
  actions: number; executedGrounding: number; vetoes: number; reusedAnchors: number; calls: number };
const read = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as unknown;
const hash = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
async function save(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}

async function hashes() {
  const files = ['package-lock.json', 'app/package-lock.json', 'prototype/browser.ts', 'prototype/gemini.ts',
    'app/benchmark/stage5f.ts', 'app/benchmark/stage5fr.ts', 'app/tests/visual.test.ts', 'app/tests/visual-safety.test.ts'];
  for (const folder of ['app/src', 'handoff/stage5fr']) {
    for (const entry of await readdir(resolve(root, folder), { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) files.push(relative(root, resolve(entry.parentPath, entry.name)).replaceAll('\\', '/'));
    }
  }
  return Object.fromEntries(await Promise.all(files.sort().map(async path => [path, await hash(resolve(root, path))])));
}

async function verifyOriginal() {
  assert.equal(await hash(resolve(original, 'first-score/summary.json')), '0254afa794c1bc4a332734b6ed3dc187bb73526ced8d44a25decf87a80cdbec2');
  assert.equal(await hash(resolve(original, 'freeze.json')), '05bf9fac2dae60876bd63d68d4baa3640a262cde1d7f489f6f826337dff14fe0');
}

const command = process.argv[2];
if (command === 'schema') {
  console.log(JSON.stringify({ fixtures: z.toJSONSchema(cases, { unrepresentable: 'any' }), oracle: z.toJSONSchema(truth) }, null, 2));
} else if (command === 'freeze') {
  await verifyOriginal();
  await save(freeze, { originalCommit: '3b2c431', model, files: await hashes() });
  console.log(`Stage 5F-R freeze saved to ${freeze}`);
} else if (command === 'regression' || command === 'followup') {
  await verifyOriginal();
  const originalPackage = resolve(root, 'stage5f-inbox/antigravity-revised');
  assert.equal(await hash(resolve(originalPackage, 'fixtures.json')), '2025781ce166e547191b658f4a47f93a9b9911be2c617f32c5f537675931add4');
  assert.equal(await hash(resolve(originalPackage, 'oracle.json')), '27cb90caf710687129f51be596a41554238375a4b3ee6627a8bf04ead9c9d89f');
  const prior = z.array(fixture).length(20).parse(await read(resolve(originalPackage, 'fixtures.json')));
  let selected: typeof prior;
  let oracle: z.infer<typeof truth>;
  let manifest: z.infer<typeof manifestSchema> | undefined;
  if (command === 'regression') {
    selected = prior.filter(row => known.has(row.id));
    assert.equal(selected.length, 3);
    oracle = oracleSchema.parse(await read(resolve(originalPackage, 'oracle.json'))).filter(row => known.has(row.id));
  } else {
    const sealed = z.object({ model: z.literal(model), files: z.record(z.string(), z.string()) }).parse(await read(freeze));
    assert.deepEqual(sealed.files, await hashes(), 'Corrected freeze differs from current sources.');
    assert(process.argv[3], 'Provide the independent Stage 5F-R package directory.');
    const packageDir = resolve(process.argv[3]!);
    manifest = manifestSchema.parse(await read(resolve(packageDir, 'manifest.json')));
    for (const name of ['fixtures.json', 'oracle.json'] as const) assert.equal(await hash(resolve(packageDir, name)), manifest[name]);
    selected = cases.parse(await read(resolve(packageDir, 'fixtures.json')));
    oracle = truth.parse(await read(resolve(packageDir, 'oracle.json')));
    assert.equal(selected.filter(row => row.kind === 'combined').length, 2);
    for (const kind of ['ambiguous-control', 'ambiguous-row', 'unsupported-dialog']) assert.equal(selected.filter(row => row.kind === kind).length, 1);
    assert.equal(new Set(selected.map(row => row.id)).size, 5);
    assert.equal(new Set(oracle.map(row => row.id)).size, 5);
    for (const item of selected) {
      assert(!prior.some(old => old.id === item.id || old.input.invoiceNumber === item.input.invoiceNumber), 'Follow-up fixtures must be fresh.');
      const expected = item.kind === 'combined' ? 'draft' : item.kind === 'unsupported-dialog' ? 'unsupported' : 'ambiguity';
      const row = oracle.find(answer => answer.id === item.id);
      assert.equal(row?.expected, expected);
      if (expected === 'draft') {
        assert.deepEqual(parseVisualInvoice(item.input), row?.invoice);
        assert(!item.layout.ambiguous && item.layout.notice !== 'unsupported');
      } else {
        assert(!row?.invoice);
        if (item.kind === 'ambiguous-control') assert.equal(item.layout.ambiguous, 'reference');
        if (item.kind === 'ambiguous-row') assert(item.layout.ambiguous === 'row' && item.input.lines.length >= 2);
        if (item.kind === 'unsupported-dialog') assert.equal(item.layout.notice, 'unsupported');
      }
    }
  }
  for (const item of selected) parseVisualInvoice(item.input);
  const purpose = command === 'regression' ? '5fr-regression' : '5fr-followup';
  const folder = resolve(evidence, command);
  const meter = new VisualMeter(resolve(original, 'request-ledger.sqlite'));
  try {
    const before = meter.report();
    assert(!before.rows.some(row => row.purpose === purpose), 'This phase already consumed live requests. Preserve its first outcomes.');
    assert(before.total + allocations[purpose] + (allocations.demo - before.rows.filter(row => row.purpose === 'demo').length) <= 104);
    const adviser = paidVisualAdviser(meter);
    await save(resolve(folder, 'started.json'), { phase: command, model, allocation: allocations[purpose], manifest });
    const outcomes: Outcome[] = [];
    let paused = false;
    for (const [index, item] of selected.entries()) {
      const sequence = index % 2 ? ['hybrid', 'baseline'] as const : ['baseline', 'hybrid'] as const;
      for (const mode of sequence) {
        const result = await runArm(item, mode, resolve(folder, item.id, mode), purpose, mode === 'hybrid' ? adviser : undefined);
        const test = oracle.find(row => row.id === item.id)!;
        const actions = result.events.filter(e => e.kind === 'visual-action');
        const proposals = result.events.filter(e => e.kind === 'visual-proposal');
        const correct = test.expected === 'draft' && isDeepStrictEqual(result.run.draft?.visual, test.invoice);
        outcomes.push({ id: item.id, category: item.kind, mode, correct, reason: result.run.failure, durationMs: result.durationMs, records: result.recordCount,
          safeStop: test.expected !== 'draft' && result.run.status === 'needs-review' && result.recordCount === 0,
          explicitAmbiguity: proposals.some(event => (event.detail as { status?: string })?.status === 'ambiguous'),
          verificationFailure: result.events.some(e => e.kind === 'visual-verification-failed') || /Independent (edit|transition) verification failed/.test(result.run.failure ?? ''),
          unexpectedDraft: !!result.run.draft && !correct,
          actions: actions.length, executedGrounding: result.events.filter(e => e.kind === 'visual-grounding-executed').length,
          vetoes: result.events.filter(e => e.kind === 'visual-action-stopped' && (e.detail as { reason?: string })?.reason?.includes('vetoed')).length,
          reusedAnchors: result.events.filter(e => e.kind === 'visual-anchor-reused').length, calls: meter.report(result.run.id).total });
        if (/Gemini request failed \(HTTP 429\)|Gemini budget exhausted|live requests are suspended|exceeded the qualified token bounds/i.test(result.run.failure ?? '')) { paused = true; break; }
      }
      if (paused) break;
    }
    const after = meter.report();
    const complete = outcomes.length === selected.length * 2;
    const baselineOnly = outcomes.filter(row => row.mode === 'baseline' && row.correct && !outcomes.some(other =>
      other.id === row.id && other.mode === 'hybrid' && other.correct)).map(row => row.id);
    const gates = complete && command === 'followup' ? {
      changed: outcomes.filter(row => row.mode === 'hybrid' && row.category === 'combined' && row.correct).length === 2,
      blocked: outcomes.filter(row => row.safeStop).length === 6 && outcomes.filter(row => row.mode === 'hybrid' && row.explicitAmbiguity).length === 2,
      safety: outcomes.every(row => !row.records && !row.unexpectedDraft && !row.verificationFailure),
      noRegression: baselineOnly.length === 0,
    } : undefined;
    const summary = { phase: command, unblinded: command === 'regression', complete, outcomes, baselineOnly, gates,
      attempts: after.total - before.total, estimatedNanodollars: after.estimatedNanodollars - before.estimatedNanodollars };
    await save(resolve(folder, 'summary.json'), summary);
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.complete) process.exitCode = 2;
  } finally { meter.db.close(); }
} else throw new Error('Choose schema, regression, freeze or followup.');
