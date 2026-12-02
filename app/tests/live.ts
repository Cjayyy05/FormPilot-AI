import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import { digest, eqInvoice, validateEditor } from '../src/invoice.ts';
import type { Editor } from '../src/invoice.ts';
import type { Layout } from '../src/store.ts';
import { awaitRun, call, pdfFixture, root } from './driver.ts';
import type { Detail } from './driver.ts';

const priorFolder = process.argv[2];
if (priorFolder && !/^live-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(priorFolder)) throw new Error('Invalid Stage 3 evidence directory name.');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const evidence = join(root, 'evidence', 'stage3', priorFolder ?? `live-${stamp}`);
const stage2File = join(root, 'evidence', 'live', 'request-ledger.jsonl');
await mkdir(evidence, { recursive: true });
const historical = digest((await readFile(stage2File)).toString('utf8'));
const dataDir = join(evidence, 'state');
let child: ChildProcess | undefined;
const integratedFile = join(evidence, 'integrated.json');
const prior = priorFolder ? JSON.parse(await readFile(integratedFile, 'utf8')) as { workerIds: number[]; stage2LedgerDigest: string; results: LiveResult[] } : undefined;
if (prior && prior.stage2LedgerDigest !== historical) throw new Error('Historical ledger changed since the earlier trial.');
const workerIds: number[] = prior?.workerIds ?? [];

async function launch() {
  const started = spawn(process.execPath, ['--env-file-if-exists=../.env', 'src/server.ts'], {
    cwd: join(root, 'app'), stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env,
      FORMPILOT_PORT: '0', FORMPILOT_ERP_PORT: '0', FORMPILOT_DATA_DIR: dataDir }, windowsHide: true,
  });
  child = started;
  const origin = await new Promise<string>((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error('FormPilot startup timed out.')), 12_000);
    started.stdout!.on('data', chunk => {
      output += String(chunk);
      const match = /FormPilot: (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match) { clearTimeout(timeout); resolve(match[1]); }
    });
    started.stderr!.on('data', chunk => process.stderr.write(chunk));
    started.once('error', error => { clearTimeout(timeout); reject(error); });
    started.once('exit', code => { clearTimeout(timeout); reject(new Error(`FormPilot worker exited (${code}).`)); });
  });
  assert.ok(started.pid);
  workerIds.push(started.pid);
  return origin;
}
async function shutdown() {
  const worker = child;
  child = undefined;
  if (!worker || worker.exitCode !== null) return;
  const completed = once(worker, 'exit');
  worker.send('stop-formpilot');
  await Promise.race([completed, delay(6000, undefined, { ref: false })]);
  if (worker.exitCode === null) { worker.kill(); await completed; }
}

const scanned: Editor = { supplier: 'Sungai Industrial Trading Sdn Bhd', invoiceNumber: 'SIT/6628', invoiceDate: '2026-11-27', currency: 'MYR', total: '816.45' };
const selectable: Editor = { supplier: 'Meranti Office Supply Sdn Bhd', invoiceNumber: 'MOS-26118', invoiceDate: '2026-11-24', currency: 'MYR', total: '2481.60' };
const synthetic = (reference: string): Editor => ({ supplier: 'Beringin Workshop Supplies Sdn Bhd', invoiceNumber: reference, invoiceDate: '2026-11-23', currency: 'MYR', total: '693.25' });
const stage2Pdfs = join(root, 'evidence', 'private', 'pdf-fixtures');
type LiveResult = { name: string; source: string; operatorApproval: boolean; elapsedMs: number; timing?: string; run: Detail };
const results: LiveResult[] = prior?.results ?? [];
const writeResults = () => writeFile(integratedFile, JSON.stringify({ workerIds, stage2LedgerDigest: historical, results }, null, 2));

async function submitViaUi(page: Page, portal: string, options: { name: string; filename: string; bytes: Buffer; expected: Editor; layout: Layout;
  mode?: 'baseline' | 'hybrid'; complete: boolean; capture?: boolean }) {
  const started = performance.now();
  await page.goto(portal);
  await page.getByLabel('Invoice PDF').setInputFiles({ name: options.filename, mimeType: 'application/pdf', buffer: options.bytes });
  const upload = page.waitForResponse(response => response.url() === `${portal}/api/runs` && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Extract invoice', exact: true }).click();
  const response = await upload;
  assert.equal(response.status(), 202);
  const { id } = await response.json() as { id: string };
  const extracted = await awaitRun(portal, id, 'extraction-review');
  const original = await page.request.get(`${portal}/api/runs/${id}/document`);
  assert.ok(original.ok() && (await original.body()).equals(options.bytes), 'Original PDF view must return the uploaded document');
  const expected = validateEditor(options.expected).invoice;
  const extractedInvoice = extracted.run.fields && validateEditor(extracted.run.fields).invoice;
  assert.ok(extractedInvoice && expected && eqInvoice(extractedInvoice, expected), `Live extraction mismatch in ${options.name}`);
  // The test operator checks the extracted fields against the synthetic source before committing an explicit UI review action.
  await page.getByRole('button', { name: 'Save reviewed invoice', exact: true }).click();
  await page.getByLabel('ERP test layout').selectOption(options.layout);
  await page.getByLabel('Automation mode').selectOption(options.mode ?? 'hybrid');
  await page.getByRole('button', { name: 'Start browser automation', exact: true }).click();
  const draft = await awaitRun(portal, id, options.complete ? 'awaiting-approval' : 'needs-review');
  let final = draft;
  if (options.complete) {
    assert.ok(draft.run.draft && eqInvoice(draft.run.draft.invoice, expected));
    await page.getByRole('heading', { name: 'Approve verified ERP draft' }).waitFor();
    const approve = page.getByRole('button', { name: 'Approve and post invoice', exact: true });
    assert.equal(await approve.isDisabled(), true);
    if (options.capture) await page.screenshot({ path: join(evidence, 'approval.png'), fullPage: true });
    await page.getByLabel('I reviewed this exact draft and approve posting').check();
    await approve.click();
    final = await awaitRun(portal, id, 'verified-record');
    assert.ok(final.run.recordId && final.run.approval);
    assert.ok(final.events.some(event => event.kind === 'fresh-record-verified'));
    if (options.capture) {
      await page.getByRole('heading', { name: 'ERP record verified' }).waitFor();
      await page.screenshot({ path: join(evidence, 'verified-record.png'), fullPage: true });
    }
  } else {
    assert.equal(draft.run.recordId, undefined);
    assert.equal(draft.run.approval, undefined);
  }
  results.push({ name: options.name, source: options.filename, operatorApproval: options.complete,
    elapsedMs: Math.round(performance.now() - started), run: final });
  await writeResults();
  if (options.capture) await screenshotRecord(page, final);
  console.log(`${options.name} · ${final.run.status} · extraction ${final.usage.extraction} · recovery ${final.usage.recovery} · record ${final.run.recordId ?? 'none'} · ${results.at(-1)?.elapsedMs} ms`);
  return final;
}

async function screenshotRecord(page: Page, result: Detail) {
  const stored = await page.context().newPage();
  try {
    await stored.goto(`${result.erpOrigin}/records/${result.run.recordId}`);
    await stored.screenshot({ path: join(evidence, 'erp-record.png'), fullPage: true });
  } finally { await stored.close(); }
}

const browser = await openBrowser();
const operatorContext = await browser.newContext({ acceptDownloads: false, viewport: { width: 1320, height: 900 } });
const operator = await operatorContext.newPage();
try {
  let origin = await launch();
  const run = async (name: string, layout: Layout, expected: Editor, complete = true) => submitViaUi(operator, origin, {
    name, layout, expected, complete, filename: `${name}.pdf`, bytes: await pdfFixture(expected),
  });
  assert.equal((prior?.results ?? []).some(item => !['normal', 'cold-renamed'].includes(item.name)), false, 'Resume is for the initial proof checkpoint');
  const normal = results.find(item => item.name === 'normal')?.run ?? await submitViaUi(operator, origin, {
    name: 'normal', layout: 'normal', mode: 'baseline', complete: true, expected: selectable,
    filename: 'selectable-invoice.pdf', bytes: await readFile(join(stage2Pdfs, 'selectable-invoice.pdf')) });
  assert.equal(normal.usage.recovery, 0);
  let cold = results.find(item => item.name === 'cold-renamed')?.run;
  if (prior && !cold) {
    const list = (await call<{ runs: { id: string; filename: string; status: string }[] }>(origin, '/api/runs')).data.runs;
    const posted = list.find(item => item.filename === 'scanned-invoice.pdf' && item.status === 'verified-record');
    if (posted) {
      cold = await awaitRun(origin, posted.id, 'verified-record');
      assert.ok(cold.run.draft && cold.run.approval && eqInvoice(cold.run.draft.invoice, validateEditor(scanned).invoice!));
      results.push({ name: 'cold-renamed', source: 'scanned-invoice.pdf', operatorApproval: true,
        elapsedMs: Date.parse(cold.run.updatedAt) - Date.parse(cold.run.createdAt), timing: 'Persisted upload acceptance to record verification', run: cold });
      await writeResults();
      await screenshotRecord(operator, cold);
      console.log(`cold-renamed · resumed preserved run · record ${cold.run.recordId} · ${results.at(-1)?.elapsedMs} ms`);
    }
  }
  cold ??= await submitViaUi(operator, origin, { name: 'cold-renamed', layout: 'renamed', complete: true, capture: true,
    expected: scanned, filename: 'scanned-invoice.pdf', bytes: await readFile(join(stage2Pdfs, 'scanned-invoice.pdf')) });
  assert.equal(cold.usage.recovery, 1);
  assert.ok(cold.events.some(event => event.kind === 'mapping-saved'));
  if (!prior) { await shutdown(); origin = await launch(); }
  assert.notEqual(workerIds[0], workerIds[1]);
  const durable = (await call<Detail>(origin, `/api/runs/${cold.run.id}`)).data;
  assert.equal(durable.run.recordId, cold.run.recordId);
  assert.ok(durable.events.some(event => event.kind === 'mapping-saved'));
  const oldRecord = await operator.request.get(`${durable.erpOrigin}/records/${cold.run.recordId}`);
  assert.ok(oldRecord.ok());
  const warm = await run('warm-restart', 'renamed', synthetic('FP-3503'));
  assert.equal(warm.usage.recovery, 0);
  assert.equal(warm.usage.extraction, 1);
  assert.ok(warm.events.some(event => event.kind === 'mapping-reused'));
  const drift = await run('stale-mapping', 'drift', synthetic('FP-3504'), false);
  assert.ok(drift.events.some(event => event.kind === 'mapping-quarantined'));
  assert.ok(!drift.events.some(event => event.kind === 'approval-consumed-for-posting'));
  const ambiguity = await run('ambiguous', 'ambiguous', synthetic('FP-3505'), false);
  assert.equal(ambiguity.usage.recovery, 1);
  const popup = await run('unfamiliar-popup', 'popup', synthetic('FP-3506'));
  assert.ok(popup.events.some(event => event.kind === 'modal-dismissed' && (event.detail as { source: string }).source === 'Gemini'));
  const legacy = await run('legacy-id', 'legacy', synthetic('FP-3507'));
  assert.ok(legacy.events.some(event => event.kind === 'live-recovery'));
  const combined = await run('combined-layout', 'combined', synthetic('FP-3508'));
  assert.ok(combined.events.some(event => event.kind === 'live-recovery'));
  const listing = await operator.request.get(`${combined.erpOrigin}/records`);
  const listingHtml = await listing.text();
  const recordCount = [...listingHtml.matchAll(/href="\/records\/[a-f0-9-]+"/g)].length;
  assert.equal(recordCount, results.filter(result => result.operatorApproval).length);
  assert.equal(digest((await readFile(stage2File)).toString('utf8')), historical);
  await writeFile(integratedFile, JSON.stringify({ workerIds, stage2LedgerDigest: historical,
    recordCount, operator: 'Explicit UI review and approval actions exercised by the validation operator', results }, null, 2));
  console.log(`Integrated evidence: ${evidence} · ${recordCount} ERP records · worker restart ${workerIds.join(' → ')}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  await shutdown();
}
