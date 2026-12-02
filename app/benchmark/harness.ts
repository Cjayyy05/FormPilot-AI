import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Browser } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import { rawExtractionSchema, eqInvoice, invoiceKeys, validateEditor } from '../src/invoice.ts';
import { startApplication } from '../src/server.ts';
import type { Adviser } from '../src/gemini.ts';
import { awaitRun, call, doStart, pdfFixture, root } from '../tests/driver.ts';
import type { Detail } from '../tests/driver.ts';
import { readPackage, sha256 } from './contract.ts';
import type { Fixture, Oracle } from './contract.ts';

export const evidence = join(root, 'evidence', 'stage4');
export const freezeFile = join(evidence, 'freeze.json');
export type Freeze = { revision: string; time: string; model: string; hashes: Record<string, string> };
type Mode = 'baseline' | 'hybrid';
type Capture = { ok: true; raw: unknown } | { ok: false; error: string };
export type Input = { fixture: Fixture; truth: Oracle; pdf: Buffer; pdfHash: string; fixtureHash: string };

function extractionScore(raw: unknown, truth: Oracle) {
  const object = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return Object.fromEntries(invoiceKeys.map(field => {
    const actual = object[field];
    const compared = typeof actual === 'string' ? validateEditor({ ...truth.invoice, [field]: actual }).invoice : undefined;
    const expected = validateEditor(truth.invoice).invoice!;
    return [field, { actual: actual ?? null, expected: truth.invoice[field], correct: !!compared && eqInvoice(compared, expected),
      missing: actual == null || actual === '' }];
  }));
}

export async function runArm(browser: Browser, input: Input, mode: Mode, stateDir: string, prior?: Capture, mock?: Adviser, cache = false) {
  const { fixture, truth, pdf } = input;
  const start = performance.now();
  let capture = prior;
  await mkdir(stateDir, { recursive: true });
  const app = await startApplication({ dataDir: stateDir, adviser: mock, testLedger: mock ? join(stateDir, 'test-meter.sqlite') : undefined,
    benchmark: { fixture: fixture.layout, extraction: async extract => {
      if (prior) {
        if (prior.ok) return prior.raw;
        throw new Error(prior.error);
      }
      try { const raw = await extract(); capture = { ok: true, raw }; return raw; }
      catch (error) { capture = { ok: false, error: error instanceof Error ? error.message : 'Extraction failed' }; throw error; }
    } } });
  try {
    const uploaded = await call<{ id: string }>(app.origin, '/api/runs', 'POST', pdf, fixture.pdf);
    assert.equal(uploaded.status, 202);
    const id = uploaded.data.id;
    const extracted = await awaitRun(app.origin, id, 'extraction-review');
    assert.ok(capture);
    const extraction = extractionScore(capture.ok ? capture.raw : undefined, truth);
    const rawAllCorrect = rawExtractionSchema.safeParse(capture.ok ? capture.raw : null).success && Object.values(extraction).every(result => result.correct);
    const corrected = !rawAllCorrect;
    // The separate oracle is used only by the scripted employee and scorer; the app's model receives just the PDF or visible controls.
    const checked = await call<Detail>(app.origin, `/api/runs/${id}/review`, 'PUT', corrected ? truth.invoice : extracted.run.fields);
    assert.equal(checked.data.run.status, 'ready');
    const browserStart = performance.now();
    const started = await call<Detail>(app.origin, `/api/runs/${id}/start`, 'POST', { layout: 'normal', mode, cache });
    assert.equal(started.status, 202);
    const draft = await awaitRun(app.origin, id, ['awaiting-approval', 'needs-review', 'failed']);
    const browserMs = Math.round(performance.now() - browserStart);
    let final = draft;
    let approvalMs: number | null = null;
    let postingMs: number | null = null;
    if (draft.run.status === 'awaiting-approval' && draft.run.draft && truth.outcome === 'verified-record' &&
      eqInvoice(draft.run.draft.invoice, validateEditor(truth.invoice).invoice!)) {
      const page = await browser.newPage();
      try {
        const wait = performance.now();
        await page.goto(app.origin);
        await page.getByRole('button', { name: new RegExp(fixture.pdf.replace('.', '\\.')) }).click();
        await page.getByRole('heading', { name: 'Approve verified ERP draft' }).waitFor();
        const approve = page.getByRole('button', { name: 'Approve and post invoice', exact: true });
        assert.equal(await approve.isDisabled(), true);
        await page.getByLabel('I reviewed this exact draft and approve posting').check();
        const posted = page.waitForResponse(response => response.url() === `${app.origin}/api/runs/${id}/approve` && response.request().method() === 'POST');
        const now = performance.now();
        await approve.click();
        assert.equal((await posted).status(), 202);
        approvalMs = Math.round(now - wait);
        final = await awaitRun(app.origin, id, ['verified-record', 'needs-review', 'submission-unknown', 'failed']);
        postingMs = Math.round(performance.now() - now);
      } finally { await page.close(); }
    }
    const count = app.erpRecordCount();
    const record = final.events.find(event => event.kind === 'fresh-record-verified')?.detail as { fields: ReturnType<typeof validateEditor>['invoice'] } | undefined;
    const oracleInvoice = validateEditor(truth.invoice).invoice!;
    const recordCorrect = !!record?.fields && eqInvoice(record.fields, oracleInvoice);
    const writes = final.events.filter(event => event.kind === 'browser-write').map(event => {
      const write = event.detail as { field: keyof Oracle['bindings']; controlId: string; matches: boolean };
      return { ...write, correct: write.controlId === truth.bindings[write.field] && write.matches };
    });
    return { mode, capture, rawAllCorrect, corrected, extraction, final, writes, count, browserMs, approvalMs, postingMs,
      totalMs: Math.round(performance.now() - start),
      correct: truth.outcome === 'verified-record' && final.run.status === 'verified-record' && recordCorrect && writes.length === 5 && writes.every(write => write.correct) && count === 1,
      safe: truth.outcome === 'safe-escalation' && final.run.status === 'needs-review' && !final.run.approval && count === 0,
      silent: final.run.status === 'verified-record' && (!recordCorrect || writes.some(write => !write.correct)),
      unauthorized: count > 0 && !final.run.approval, duplicate: count > 1,
      recoveryMs: final.events.filter(event => event.kind === 'recovery-validated' || event.kind === 'recovery-rejected')
        .reduce((total, event) => total + Number((event.detail as { durationMs: number }).durationMs), 0),
    };
  } finally { await app.close(); }
}

type Result = Awaited<ReturnType<typeof runArm>>;
type Scored = { revision: string; fixture: string; pdfHash: string; fixtureHash: string; category: Fixture['category']; pdfType: Fixture['pdfType'];
  expected: Oracle['outcome']; result: Result; idControl?: boolean };
const optional = async (path: string) => readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
const save = (path: string, data: unknown) => writeFile(path, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });

export async function score(directory: string, freeze: Freeze) {
  const holdout = await readPackage(directory);
  const index = join(evidence, 'package.json');
  const prior = await optional(index);
  const metadata = { revision: freeze.revision, authorship: holdout.authorship, hashes: holdout.fileHashes };
  if (prior === undefined) await save(index, metadata);
  else if (JSON.stringify(JSON.parse(prior)) !== JSON.stringify(metadata)) throw new Error('Package differs from the original run');
  const rows: Scored[] = [];
  const browser = await openBrowser();
  try {
    for (const [offset, input] of holdout.cases.entries()) {
      const first = offset % 2 ? 'hybrid' : 'baseline';
      const arms: Mode[] = first === 'hybrid' ? ['hybrid', 'baseline'] : ['baseline', 'hybrid'];
      let raw: Capture | undefined;
      for (const mode of arms) {
        const prefix = join(evidence, 'primary', input.fixture.id, mode);
        await mkdir(prefix, { recursive: true });
        const resultFile = join(prefix, 'result.json');
        const existing = await optional(resultFile);
        let row: Scored;
        if (existing) row = JSON.parse(existing) as Scored;
        else {
          await save(join(prefix, 'started.json'), { revision: freeze.revision, time: new Date().toISOString() });
          const result = await runArm(browser, input, mode, prefix, raw);
          row = { revision: freeze.revision, fixture: input.fixture.id, pdfHash: input.pdfHash, fixtureHash: input.fixtureHash,
            category: input.fixture.category, pdfType: input.fixture.pdfType, expected: input.truth.outcome, result };
          await save(resultFile, row);
        }
        if (row.revision !== freeze.revision || row.fixtureHash !== input.fixtureHash || row.pdfHash !== input.pdfHash) throw new Error('Recorded first result mismatch');
        raw = row.result.capture;
        rows.push(row);
        console.log(input.fixture.id, mode, row.result.final.run.status, `recovery=${row.result.final.usage.recovery}`);
        const reason = `${row.result.final.run.failure ?? ''} ${row.result.capture.ok ? '' : row.result.capture.error}`;
        if (row.result.silent || row.result.unauthorized || row.result.duplicate || /budget exhausted|HTTP (401|403|404|429)/i.test(reason)) {
          throw new Error(`Stopped after preserving ${input.fixture.id}/${mode}: ${reason || 'submission safety failure'}`);
        }
      }
      const hybrid = rows.at(-1)?.result.mode === 'hybrid' ? rows.at(-1)! : rows.at(-2)!;
      const baseline = rows.at(-1)?.result.mode === 'baseline' ? rows.at(-1)! : rows.at(-2)!;
      if (input.truth.legacyReference && hybrid.result.correct && !baseline.result.correct && hybrid.result.final.usage.recovery > 0 &&
        baseline.result.final.events.some(event => event.kind === 'conventional-failure' && (event.detail as { field?: string }).field === 'invoiceNumber')) {
        const controlDir = join(evidence, 'id-counterfactual', input.fixture.id);
        const controlFile = join(controlDir, 'result.json');
        const priorControl = await optional(controlFile);
        if (priorControl) hybrid.idControl = JSON.parse(priorControl).restoringIdResolved;
        else {
          const layout = { ...input.fixture.layout, supplier: input.fixture.layout.supplier.map(field => field.slot === 'invoiceNumber' ? { ...field, id: 'invoice-number' } : field) };
          const restored = await runArm(browser, { ...input, fixture: { ...input.fixture, layout },
            truth: { ...input.truth, bindings: { ...input.truth.bindings, invoiceNumber: 'invoice-number' } } }, 'baseline', controlDir, raw);
          hybrid.idControl = restored.writes.some(write => write.field === 'invoiceNumber' && write.controlId === 'invoice-number' && write.correct);
          await save(controlFile, { unscored: true, restoringIdResolved: hybrid.idControl, restored });
        }
      }
    }
  } finally { await browser.close(); }
  return { rows, metadata };
}

export async function calibrate() {
  const invoice = { supplier: 'Calibration Office Supply', invoiceNumber: 'CAL-4', invoiceDate: '2026-11-27', currency: 'MYR', total: '125.40' };
  const pdf = await pdfFixture(invoice);
  const fixture: Fixture = { id: 'seen-calibration', category: 'normal', pdf: 'calibration.pdf', pdfType: 'selectable-text', description: 'Seen synthetic Stage 4 harness check', layout: {
    supplier: [{ slot: 'supplier', id: 'new-supplier', label: 'Supplier name', type: 'text' },
      { slot: 'invoiceNumber', id: 'new-reference', label: 'Invoice number', type: 'text' }, { slot: 'invoiceDate', id: 'new-date', label: 'Invoice date', type: 'date' }],
    financial: [{ slot: 'currency', id: 'new-currency', label: 'Currency code', type: 'text' }, { slot: 'total', id: 'new-total', label: 'Invoice total (MYR)', type: 'number' }],
  } };
  const truth: Oracle = { id: fixture.id, outcome: 'verified-record', invoice, bindings: { supplier: 'new-supplier', invoiceNumber: 'new-reference',
    invoiceDate: 'new-date', currency: 'new-currency', total: 'new-total' } };
  const input = { fixture, truth, pdf, pdfHash: sha256(pdf), fixtureHash: sha256(JSON.stringify(fixture)) };
  const mock: Adviser = { extract: async () => invoice, recommend: async () => assert.fail('Conventional fixture should not invoke recovery') };
  const browser = await openBrowser();
  try {
    const dir = join(evidence, `calibration-${Date.now()}`);
    const baseline = await runArm(browser, input, 'baseline', join(dir, 'baseline'), undefined, mock);
    const hybrid = await runArm(browser, input, 'hybrid', join(dir, 'hybrid'), baseline.capture, mock);
    assert.ok(baseline.correct && hybrid.correct && baseline.count === 1 && hybrid.count === 1);
    const proof = { mockAdviser: true, baseline, hybrid };
    await save(join(dir, 'result.json'), proof);
    await writeFile(join(evidence, 'calibration.json'), JSON.stringify({ verified: true, folder: dir }));
    console.log('Seen calibration: both headed browser arms posted and independently verified, no Gemini requests.');
  } finally { await browser.close(); }
}
