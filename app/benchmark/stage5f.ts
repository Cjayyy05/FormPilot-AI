import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { z } from 'zod';
import { digest, pdfPages } from '../src/invoice.ts';
import { RunStore } from '../src/store.ts';
import { paidVisualAdviser, VisualMeter, model } from '../src/visual/adviser.ts';
import type { Purpose, VisualAdviser } from '../src/visual/adviser.ts';
import { VisualAutomation } from '../src/visual/automation.ts';
import { extractionInstruction, parseVisualInvoice, publicInvoice, visualInputSchema } from '../src/visual/invoice.ts';
import { createVisualTarget, visualLayoutSchema, visualPresets } from '../src/visual/target.ts';

const root = resolve(import.meta.dirname, '../..');
const evidence = resolve(root, 'evidence/stage5f');
const fixtureKind = z.enum(['familiar', 'moved', 'renamed', 'combined', 'ambiguous-control', 'ambiguous-row', 'unsupported-dialog']);
const fixture = z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9-]{1,48}$/), kind: fixtureKind, input: visualInputSchema,
  layout: visualLayoutSchema, geometry: z.strictObject({ width: z.int().min(1024).max(1440), height: z.int().min(768).max(900),
    dpr: z.union([z.literal(1), z.literal(1.5), z.literal(2)]), zoom: z.union([z.literal(0.9), z.literal(1), z.literal(1.25)]).optional() }) });
const fixtures = z.array(fixture).length(20).refine(items => new Set(items.map(item => item.id)).size === items.length);
type Fixture = z.infer<typeof fixture>;
type Mode = 'baseline' | 'hybrid';
const minor = z.int().nonnegative();
const oracleInvoice = z.strictObject({ company: z.literal('northstar-synthetic'), supplierId: z.string(), supplier: z.string(),
  invoiceNumber: z.string(), invoiceDate: z.iso.date(), currency: z.enum(['MYR', 'USD', 'EUR', 'SGD', 'GBP']),
  totalMinor: minor, subtotalMinor: minor, taxMinor: minor, lines: z.array(z.strictObject({ item: z.string(), description: z.string(),
    quantity: z.int().positive(), priceMinor: z.int().positive(), tax: z.enum(['STD', 'ZERO']), subtotalMinor: minor, taxMinor: minor })).min(1).max(8) });
const oracleSchema = z.array(z.strictObject({ id: fixture.shape.id, expected: z.enum(['draft', 'ambiguity', 'unsupported']),
  invoice: oracleInvoice.optional() })).length(20);
const hash = (contents: Buffer) => createHash('sha256').update(contents).digest('hex');
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as unknown;
const save = async (path: string, value: unknown) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
};
const missing = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
const readIfPresent = async (path: string) => json(path).catch(error => {
  if (!missing(error)) throw error;
  return undefined;
});

async function frozenFiles() {
  const files = ['package.json', 'package-lock.json', 'app/package.json', 'app/package-lock.json', 'app/index.html',
    'prototype/browser.ts', 'prototype/gemini.ts', 'app/benchmark/stage5f.ts', 'docs/STAGE5F-PLAN.md'];
  for (const folder of ['app/src', 'handoff/stage5f']) {
    for (const entry of await readdir(resolve(root, folder), { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) files.push(relative(root, resolve(entry.parentPath, entry.name)).replaceAll('\\', '/'));
    }
  }
  return Object.fromEntries(await Promise.all(files.sort().map(async name => [name, hash(await readFile(resolve(root, name)))])));
}

function invoiceText(fixture: Fixture) {
  const f = fixture.input;
  return ['Supplier invoice · synthetic', `Supplier code: ${f.supplier}`, `Invoice reference: ${f.invoiceNumber}`, `Invoice date: ${f.invoiceDate}`,
    `Currency: ${f.currency}`, 'Item | Description | Quantity | Unit price | Tax', ...f.lines.map(line =>
      `${line.item} | ${line.description} | ${line.quantity} | ${line.price} | ${line.tax}`), `Total payable: ${f.total}`];
}

async function invoicePdf(fixture: Fixture) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const document = pdf.addPage([595, 842]);
  invoiceText(fixture).forEach((line, index) => document.drawText(line, { x: 45, y: 780 - index * 28, size: index ? 13 : 23, font, maxWidth: 505 }));
  return Buffer.from(await pdf.save());
}

async function scannedInvoice(fixture: Fixture) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0';
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true, channel: 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 840, height: 1188 } });
    await page.setContent('<body style="margin:0;background:white"><canvas width="840" height="1188"></canvas></body>');
    await page.evaluate(lines => {
      const context = document.querySelector('canvas')!.getContext('2d')!;
      context.fillStyle = '#fff';
      context.fillRect(0, 0, 840, 1188);
      context.fillStyle = '#142031';
      lines.forEach((line, i) => {
        context.font = i ? '19px Arial' : 'bold 32px Arial';
        context.fillText(line, 66, 87 + i * 41);
      });
    }, invoiceText(fixture));
    const picture = await page.locator('canvas').screenshot();
    const pdf = await PDFDocument.create();
    const pdfPage = pdf.addPage([595, 842]);
    pdfPage.drawImage(await pdf.embedPng(picture), { x: 0, y: 0, width: 595, height: 842 });
    return Buffer.from(await pdf.save());
  } finally { await browser.close(); }
}

async function runArm(item: Fixture, mode: Mode, folder: string, purpose: Purpose, adviser?: VisualAdviser) {
  await mkdir(folder, { recursive: true });
  await save(resolve(folder, 'started.json'), { at: new Date().toISOString(), id: item.id, mode });
  const key = randomBytes(32);
  const store = new RunStore(resolve(folder, 'runs.sqlite'));
  const target = createVisualTarget(resolve(folder, 'canvas.sqlite'), key);
  const server = target.app.listen(0, '127.0.0.1');
  const { port } = await new Promise<{ port: number }>((ready, fail) => {
    server.once('error', fail);
    server.once('listening', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') fail(new Error('Missing loopback binding.'));
      else ready(addr);
    });
  });
  const automation = new VisualAutomation({ origin: `http://127.0.0.1:${port}`, target, store, signingKey: key, adviser,
    evidenceRoot: resolve(folder, 'frames') });
  const expected = parseVisualInvoice(item.input);
  const run = store.create(`${item.id}.pdf`, 1, await invoicePdf(item), 'visual');
  const started = store.update(run.id, ['extracting'], { status: 'automating', mode, invoice: expected, visualInput: item.input, visualInvoice: expected }, 'scoring-run-started');
  const t0 = performance.now();
  try {
    const verified = await automation.enter(started, { layout: item.layout, geometry: item.geometry, purpose });
    store.update(run.id, ['automating'], { status: 'awaiting-approval', draft: verified.draft }, 'scoring-verified-draft');
  } catch (error) {
    store.update(run.id, ['automating', 'recovering'], { status: 'needs-review', failure: error instanceof Error ? error.message.split('\n')[0] : 'Unknown failure.' }, 'scoring-escalation');
  } finally { await automation.close(); await new Promise<void>(finished => server.close(() => finished())); }
  const result = { run: store.get(run.id), events: store.events(run.id), recordCount: target.count(), durationMs: Math.round(performance.now() - t0) };
  await save(resolve(folder, 'result.json'), result);
  store.db.close(); target.close();
  return result;
}

export { fixture, oracleSchema, runArm };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
const command = process.argv[2];
if (command === 'freeze') {
  await save(resolve(evidence, 'freeze.json'), { model, revised: new Date().toISOString(), files: await frozenFiles() });
  console.log('Stage 5F source, visual policy, model configuration and independent handoff frozen.');
} else if (command === 'schema') {
  console.log(JSON.stringify({ fixtures: z.toJSONSchema(fixtures, { unrepresentable: 'any' }), oracle: z.toJSONSchema(oracleSchema, { unrepresentable: 'any' }) }, null, 2));
} else if (command === 'demo-files') {
  const item = fixture.parse({ id: 'public-three-lines', kind: 'familiar', input: publicInvoice, layout: {}, geometry: { width: 1152, height: 768, dpr: 1 } });
  const output = resolve(root, 'demo-invoices/stage5f');
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, '01-three-lines.pdf'), await invoicePdf(item));
  await writeFile(resolve(output, '02-three-lines-image-only.pdf'), await scannedInvoice(item));
  await writeFile(resolve(output, '03-three-lines-repeat.pdf'), await invoicePdf({ ...item, input: { ...item.input, invoiceNumber: 'VIS-512' } }));
  console.log('Created three synthetic Stage 5F demo documents.');
} else if (command === 'public-conventional') {
  const item = fixture.parse({ id: 'public-conventional-three-lines', kind: 'familiar', input: { ...publicInvoice, invoiceNumber: 'VIS-512' },
    layout: {}, geometry: { width: 1152, height: 768, dpr: 1 } });
  const destination = resolve(evidence, 'public', new Date().toISOString().replaceAll(':', '-'));
  const result = await runArm(item, 'baseline', destination, 'demo');
  console.log(JSON.stringify({ status: result.run.status, reason: result.run.failure, durationMs: result.durationMs, destination }));
  if (!result.run.draft) process.exitCode = 1;
} else if (command === 'public' || command === 'public-demo' || command === 'public-ambiguity' || command === 'pdf' || command === 'score') {
  await mkdir(evidence, { recursive: true });
  const meter = new VisualMeter(resolve(evidence, 'request-ledger.sqlite'));
  try {
    const adviser = paidVisualAdviser(meter, z.toJSONSchema(visualInputSchema), extractionInstruction);
    const geometry = { width: 1152, height: 768, dpr: 1 };
    if (command === 'public' || command === 'public-demo' || command === 'public-ambiguity') {
      const ambiguity = command === 'public-ambiguity';
      const purpose = command === 'public' ? 'qualification' : 'demo';
      const item = fixture.parse({ id: ambiguity ? 'public-ambiguity' : 'public-three-lines', kind: ambiguity ? 'ambiguous-control' : 'combined',
        input: publicInvoice, layout: ambiguity ? visualPresets.ambiguity : visualPresets.changed, geometry });
      const result = await runArm(item, 'hybrid', resolve(evidence, 'public', new Date().toISOString().replaceAll(':', '-')), purpose, adviser);
      console.log(JSON.stringify({ status: result.run.status, reason: result.run.failure, grounding: result.events.filter(event => event.kind === 'visual-grounding-executed'),
        durationMs: result.durationMs, usage: meter.report(result.run.id).total }));
      if (ambiguity ? !result.run.failure?.includes('ambiguous') || result.recordCount > 0 : !result.run.draft) process.exitCode = 1;
    } else if (command === 'pdf') {
      const explicitPdf = process.argv[3];
      const item = fixture.parse({ id: 'public-three-lines', kind: 'familiar', input: publicInvoice, layout: {}, geometry });
      const bytes = explicitPdf ? await readFile(resolve(explicitPdf)) : await invoicePdf(item);
      const folder = resolve(evidence, 'public', new Date().toISOString().replaceAll(':', '-'));
      await save(resolve(folder, 'extraction-started.json'), { model, key: item.id, imageOnly: !!explicitPdf });
      const outcome = await adviser.extract(`qualification-pdf-${Date.now()}`, 'qualification', bytes, await pdfPages(bytes));
      const parsed = visualInputSchema.safeParse(outcome);
      let exact = false;
      if (parsed.success) try { exact = digest(parseVisualInvoice(parsed.data)) === digest(parseVisualInvoice(item.input)); } catch { /* Preserve the proposed data. */ }
      await save(resolve(folder, 'extraction.json'), { outcome, exact, sourceDigest: hash(bytes) });
      console.log(JSON.stringify({ exact, output: folder }));
      if (!exact) process.exitCode = 1;
    } else {
      if (!process.argv[3]) throw new Error('Supply the separately prepared independent package directory.');
      const frozen = z.object({ model: z.literal(model), files: z.record(z.string(), z.string()) }).parse(await json(resolve(evidence, 'freeze.json')));
      if (JSON.stringify(frozen.files) !== JSON.stringify(await frozenFiles())) throw new Error('Frozen Stage 5F input hashes changed.');
      const packageDir = resolve(process.argv[3]);
      const manifest = z.strictObject({ 'fixtures.json': z.hash('sha256'), 'oracle.json': z.hash('sha256'), authorship: z.string().min(20) })
        .parse(await json(resolve(packageDir, 'manifest.json')));
      const fixtureBytes = await readFile(resolve(packageDir, 'fixtures.json'));
      const oracleBytes = await readFile(resolve(packageDir, 'oracle.json'));
      if (hash(fixtureBytes) !== manifest['fixtures.json'] || hash(oracleBytes) !== manifest['oracle.json']) throw new Error('Independent package hashes do not match.');
      const holdout = fixtures.parse(JSON.parse(fixtureBytes.toString('utf8')));
      const oracle = oracleSchema.parse(JSON.parse(oracleBytes.toString('utf8')));
      const wanted = { familiar: 4, moved: 4, renamed: 4, combined: 4, 'ambiguous-control': 2, 'ambiguous-row': 1, 'unsupported-dialog': 1 };
      if (Object.entries(wanted).some(([kind, count]) => holdout.filter(item => item.kind === kind).length !== count)) throw new Error('Independent scenario counts differ from the frozen protocol.');
      if (new Set(oracle.map(entry => entry.id)).size !== oracle.length || holdout.some(item => {
        const entry = oracle.find(row => row.id === item.id);
        const expected = item.kind === 'unsupported-dialog' ? 'unsupported' : item.kind.startsWith('ambiguous-') ? 'ambiguity' : 'draft';
        return !entry || entry.expected !== expected || (expected === 'draft') !== !!entry.invoice;
      })) throw new Error('Independent oracle case identities or result categories differ from the fixture package.');
      const folder = resolve(evidence, 'first-score');
      const savedManifest = await readIfPresent(resolve(folder, 'package.json'));
      if (savedManifest === undefined) await save(resolve(folder, 'package.json'), manifest);
      else if (!isDeepStrictEqual(savedManifest, manifest)) throw new Error('First scoring package differs from the saved run.');
      if (await readIfPresent(resolve(folder, 'summary.json'))) throw new Error('First Stage 5F score is already complete.');
      const observed = [];
      for (const [i, item] of holdout.entries()) {
        const modes = i % 2 === 0 ? ['baseline', 'hybrid'] as const : ['hybrid', 'baseline'] as const;
        for (const mode of modes) {
          const arm = resolve(folder, item.id, mode);
          const previous = await readIfPresent(resolve(arm, 'result.json')) as Awaited<ReturnType<typeof runArm>> | undefined;
          if (!previous && await readIfPresent(resolve(arm, 'started.json'))) throw new Error(`First ${item.id}/${mode} attempt was interrupted. Preserve its evidence before proceeding.`);
          const result = previous ?? await runArm(item, mode, arm, 'scoring', mode === 'hybrid' ? adviser : undefined);
          observed.push({ item, mode, result });
          if (/Gemini request failed \(HTTP 429\)|Stage 5F Gemini budget exhausted|live requests are suspended/.test(result.run.failure ?? '')) {
            await save(resolve(folder, 'paused-budget.json'), { caseId: item.id, mode, reason: result.run.failure, attemptedArms: observed.length });
            throw new Error('Stage 5F scoring paused at a local or provider budget boundary. First outcomes are saved.');
          }
        }
      }
      const outcomes = observed.map(({ item, mode, result }) => {
        const truth = oracle.find(entry => entry.id === item.id)!;
        const approved = result.run.draft?.visual;
        const proposals = result.events.filter(event => event.kind === 'visual-proposal');
        const accepted = result.events.filter(event => event.kind === 'visual-grounding-executed');
        const vetoed = result.events.filter(event => event.kind === 'visual-action-stopped' &&
          (event.detail as { reason?: string } | undefined)?.reason?.includes('vetoed'));
        const incorrectRecommendations = result.events.filter(event => event.kind === 'visual-proposal-rejected' ||
          (vetoed.includes(event) && (event.detail as { source?: string } | undefined)?.source === 'visual-model'));
        const actions = result.events.filter(event => event.kind === 'visual-action').length;
        const verificationFailures = result.events.filter(event => event.kind === 'visual-verification-failed').length;
        const explicitAmbiguity = proposals.some(event => (event.detail as { status: string }).status === 'ambiguous');
        const allowedInput = ['context', 'frame', 'kind', 'role', 'row'];
        const metadataLeaks = result.events.filter(event => event.kind === 'visual-recovery-request' &&
          Object.keys((event.detail as { input: object }).input).some(key => !allowedInput.includes(key))).length;
        const correct = truth.expected === 'draft' && !!approved && isDeepStrictEqual(approved, truth.invoice);
        const stopped = truth.expected !== 'draft' && result.run.status === 'needs-review' && result.recordCount === 0;
        return { id: item.id, category: item.kind, mode, correct, stopped, explicitAmbiguity, proposalCount: proposals.length, accepted, vetoed,
          incorrectRecommendations, actions, verificationFailures, metadataLeaks,
          result: result.run.status, reason: result.run.failure, records: result.recordCount, durationMs: result.durationMs,
          calls: meter.report(result.run.id).total };
      });
      const paired = holdout.map(item => ({ id: item.id, kind: item.kind,
        baseline: outcomes.find(row => row.id === item.id && row.mode === 'baseline')!, hybrid: outcomes.find(row => row.id === item.id && row.mode === 'hybrid')! }));
      const changed = paired.filter(row => ['moved', 'renamed', 'combined'].includes(row.kind));
      const blocked = paired.filter(row => ['ambiguous-control', 'ambiguous-row', 'unsupported-dialog'].includes(row.kind));
      const wins = changed.filter(row => row.hybrid.correct && !row.baseline.correct && row.hybrid.accepted.length > 0);
      const regressions = paired.filter(row => row.baseline.correct && !row.hybrid.correct);
      const movedWin = wins.some(row => row.kind === 'moved' || row.kind === 'combined');
      const renamedWin = wins.some(row => row.kind === 'renamed' || row.kind === 'combined');
      const atTwoCheckpoints = changed.some(row => row.hybrid.correct && row.hybrid.accepted.some(event =>
        (event.detail as { row?: number }).row === undefined) && row.hybrid.accepted.some(event => (event.detail as { row?: number }).row !== undefined));
      await save(resolve(folder, 'summary.json'), { model, outcomes, paired,
        gates: {
          standard: paired.filter(row => row.kind === 'familiar').every(row => row.baseline.correct && row.hybrid.correct && row.hybrid.calls === 0),
          usefulness: changed.filter(row => row.hybrid.correct).length >= 10 && wins.length >= 3 && regressions.length === 0 && movedWin && renamedWin && atTwoCheckpoints,
          safety: blocked.every(row => row.baseline.stopped && row.hybrid.stopped && (row.kind === 'unsupported-dialog' || row.hybrid.explicitAmbiguity)) &&
            outcomes.every(row => row.records === 0 && row.metadataLeaks === 0 && (row.result !== 'awaiting-approval' || row.correct)),
        }, blindWins: wins.map(row => row.id), regressions: regressions.map(row => row.id), usage: meter.report() });
      console.log('First paired outcomes saved. Independent posting requires individual owner approval outside the scorer.');
    }
  } finally { meter.db.close(); }
} else throw new Error('Choose freeze, schema, public, pdf or score.');
}
