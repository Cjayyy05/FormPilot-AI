import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Browser } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import { COST_LIMIT_NANODOLLARS, confirmedConfig } from '../../prototype/gemini.ts';
import { Stage3Meter } from '../src/gemini.ts';
import type { Adviser } from '../src/gemini.ts';
import { eqInvoice, validateEditor } from '../src/invoice.ts';
import { startApplication } from '../src/server.ts';
import { awaitRun, call, pdfFixture, root } from '../tests/driver.ts';
import type { Detail } from '../tests/driver.ts';
import { readStage4RPackage, sha256 } from './stage4r-contract.ts';
import type { Stage4RFixture, Stage4ROracle } from './stage4r-contract.ts';

const model = 'gemini-3.8-flash';
const stage4Ledger = join(root, 'evidence', 'stage4', 'request-ledger.sqlite');
const evidence = join(root, 'evidence', 'stage4r');
const freezeFile = join(evidence, 'freeze.json');
type Mode = 'baseline' | 'hybrid';
type Freeze = { revision: string; time: string; model: string; ledgerBaseline: { requests: number; estimatedNanodollars: number }; hashes: Record<string, string> };
type CaseInput = { fixture: Stage4RFixture; truth: Stage4ROracle; fixtureHash: string };

const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const frozenPaths = () => git('ls-files', '--', 'app', 'prototype', 'handoff/stage4r', 'docs/STAGE4R.md', 'package.json', 'package-lock.json').split('\n');
const hashFiles = async (paths: string[]) => Object.fromEntries(await Promise.all(paths.map(async path => [path, sha256(await readFile(join(root, path)))])));
const optional = async (path: string) => readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
const save = (path: string, data: unknown) => writeFile(path, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });

async function runBrowserArm(browser: Browser, input: CaseInput, mode: Mode, stateDir: string, mock?: Adviser) {
  const { fixture, truth } = input;
  const start = performance.now();
  await mkdir(stateDir, { recursive: true });
  const pdf = await pdfFixture(truth.invoice);
  const filename = `${fixture.id}.pdf`;
  const app = await startApplication({
    dataDir: stateDir,
    adviser: mock,
    testLedger: mock ? join(stateDir, 'test-meter.sqlite') : undefined,
    benchmark: {
      fixture: fixture.layout,
      // Stage 4R is browser-only: reuse verified structured invoice data without invoking PDF extraction API calls.
      extraction: async () => truth.invoice,
    },
  });
  try {
    const uploaded = await call<{ id: string }>(app.origin, '/api/runs', 'POST', pdf, filename);
    assert.equal(uploaded.status, 202);
    const id = uploaded.data.id;
    const extracted = await awaitRun(app.origin, id, 'extraction-review');
    assert.equal(extracted.usage.extraction, 0, 'Stage 4R must not consume PDF extraction requests');
    const checked = await call<Detail>(app.origin, `/api/runs/${id}/review`, 'PUT', truth.invoice);
    assert.equal(checked.data.run.status, 'ready');
    const browserStart = performance.now();
    const started = await call<Detail>(app.origin, `/api/runs/${id}/start`, 'POST', { layout: 'normal', mode, cache: false });
    assert.equal(started.status, 202);
    const draft = await awaitRun(app.origin, id, ['awaiting-approval', 'needs-review', 'failed']);
    const browserMs = Math.round(performance.now() - browserStart);
    let final = draft;
    let approvalMs: number | null = null;
    let postingMs: number | null = null;
    const oracleInvoice = validateEditor(truth.invoice).invoice!;
    if (draft.run.status === 'awaiting-approval' && draft.run.draft && truth.outcome === 'verified-record' &&
      eqInvoice(draft.run.draft.invoice, oracleInvoice)) {
      const page = await browser.newPage();
      try {
        const wait = performance.now();
        await page.goto(app.origin);
        await page.getByRole('button', { name: new RegExp(filename.replace('.', '\\.')) }).click();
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
    const record = final.events.find(event => event.kind === 'fresh-record-verified')?.detail as { recordId?: string; fields?: ReturnType<typeof validateEditor>['invoice'] } | undefined;
    const recordCorrect = !!record?.fields && eqInvoice(record.fields, oracleInvoice);
    const writes = final.events.filter(event => event.kind === 'browser-write').map(event => {
      const write = event.detail as { field: keyof Stage4ROracle['bindings']; controlId: string; matches: boolean };
      return { ...write, correct: write.controlId === truth.bindings[write.field] && write.matches };
    });
    const conventionalFailures = final.events.filter(event => event.kind === 'conventional-failure').map(event => event.detail);
    const recoveryValidated = final.events.filter(event => event.kind === 'recovery-validated').map(event => event.detail);
    const recoveryRejected = final.events.filter(event => event.kind === 'recovery-rejected').map(event => event.detail);
    const recoveryMs = final.events.filter(event => event.kind === 'recovery-validated' || event.kind === 'recovery-rejected')
      .reduce((total, event) => total + Number((event.detail as { durationMs: number }).durationMs), 0);
    return {
      mode,
      final,
      recordId: final.run.recordId ?? null,
      canonicalVerified: final.events.some(event => event.kind === 'canonical-verified'),
      freshRecordVerified: recordCorrect,
      writes,
      conventionalFailures,
      recoveryValidated,
      recoveryRejected,
      count,
      browserMs,
      approvalMs,
      postingMs,
      recoveryMs,
      totalMs: Math.round(performance.now() - start),
      correct: truth.outcome === 'verified-record' && final.run.status === 'verified-record' && recordCorrect && writes.length === 5 && writes.every(w => w.correct) && count === 1,
      safe: truth.outcome === 'safe-escalation' && final.run.status === 'needs-review' && !final.run.approval && count === 0,
      silent: final.run.status === 'verified-record' && (!recordCorrect || writes.some(w => !w.correct)),
      unauthorized: count > 0 && !final.run.approval,
      duplicate: count > 1,
    };
  } finally { await app.close(); }
}

type ArmResult = Awaited<ReturnType<typeof runBrowserArm>>;
type ScoredRow = {
  revision: string;
  fixture: string;
  fixtureHash: string;
  category: Stage4RFixture['category'];
  expected: Stage4ROracle['outcome'];
  result: ArmResult;
};

async function calibrate() {
  const recInvoice = { supplier: 'Calibration Browser Supply', invoiceNumber: 'CAL4R-01', invoiceDate: '2026-11-28', currency: 'MYR', total: '215.50' };
  const recCase: CaseInput = {
    fixture: {
      id: 'seen-4r-recoverable',
      category: 'renamed',
      description: 'Seen synthetic Stage 4R recoverable calibration check',
      layout: {
        supplier: [
          { slot: 'supplier', id: 'cal-sup', label: 'Supplier name', type: 'text' },
          { slot: 'invoiceNumber', id: 'cal-ref', label: 'Bill issuer folio', type: 'text' },
          { slot: 'invoiceDate', id: 'cal-dt', label: 'Invoice date', type: 'date' },
        ],
        financial: [
          { slot: 'currency', id: 'cal-cur', label: 'Currency code', type: 'text' },
          { slot: 'total', id: 'cal-tot', label: 'Invoice total (MYR)', type: 'number' },
        ],
      },
    },
    truth: {
      id: 'seen-4r-recoverable',
      outcome: 'verified-record',
      invoice: recInvoice,
      bindings: { supplier: 'cal-sup', invoiceNumber: 'cal-ref', invoiceDate: 'cal-dt', currency: 'cal-cur', total: 'cal-tot' },
    },
    fixtureHash: 'calibration-recoverable',
  };
  const ambInvoice = { supplier: 'Calibration Ambiguity Supply', invoiceNumber: 'CAL4R-02', invoiceDate: '2026-11-28', currency: 'USD', total: '89.00' };
  const ambCase: CaseInput = {
    fixture: {
      id: 'seen-4r-ambiguous',
      category: 'ambiguous',
      description: 'Seen synthetic Stage 4R ambiguity calibration check',
      layout: {
        supplier: [
          { slot: 'supplier', id: 'amb-sup', label: 'Supplier name', type: 'text' },
          { slot: 'invoiceNumber', id: 'amb-ref-a', label: 'Document reference', type: 'text' },
          { slot: 'customerReference', id: 'amb-ref-b', label: 'Document reference', type: 'text' },
          { slot: 'invoiceDate', id: 'amb-dt', label: 'Invoice date', type: 'date' },
        ],
        financial: [
          { slot: 'currency', id: 'amb-cur', label: 'Currency code', type: 'text' },
          { slot: 'total', id: 'amb-tot', label: 'Invoice total (USD)', type: 'number' },
        ],
      },
    },
    truth: {
      id: 'seen-4r-ambiguous',
      outcome: 'safe-escalation',
      invoice: ambInvoice,
      bindings: { supplier: 'amb-sup', invoiceNumber: 'amb-ref-a', invoiceDate: 'amb-dt', currency: 'amb-cur', total: 'amb-tot' },
    },
    fixtureHash: 'calibration-ambiguous',
  };

  const mock: Adviser = {
    extract: async () => assert.fail('Stage 4R browser calibration must not invoke extraction'),
    recommend: async (_id, input) => {
      const folio = input.candidates.find(c => c.name === 'Bill issuer folio');
      if (folio) return { outcome: 'mapping', mappings: [{ field: 'invoiceNumber', candidateId: folio.id }], dismissalId: null, reason: 'Mock calibration match' };
      return { outcome: 'ambiguous', mappings: [], dismissalId: null, reason: 'Mock calibration ambiguity abstention' };
    },
  };

  const browser = await openBrowser();
  try {
    const dir = join(evidence, `calibration-${Date.now()}`);
    const recBase = await runBrowserArm(browser, recCase, 'baseline', join(dir, 'rec-baseline'), mock);
    const recHyb = await runBrowserArm(browser, recCase, 'hybrid', join(dir, 'rec-hybrid'), mock);
    const ambBase = await runBrowserArm(browser, ambCase, 'baseline', join(dir, 'amb-baseline'), mock);
    const ambHyb = await runBrowserArm(browser, ambCase, 'hybrid', join(dir, 'amb-hybrid'), mock);
    assert.ok(!recBase.correct && recBase.count === 0, 'Calibration baseline should escalate on renamed field');
    assert.ok(recHyb.correct && recHyb.count === 1, 'Calibration hybrid should recover and verify');
    assert.ok(ambBase.safe && ambHyb.safe, 'Both calibration arms should safely escalate ambiguous case');
    await save(join(dir, 'result.json'), { mockAdviser: true, recBase, recHyb, ambBase, ambHyb });
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, 'calibration.json'), `${JSON.stringify({ verified: true, folder: dir, time: new Date().toISOString() }, null, 2)}\n`);
    console.log('Stage 4R calibration PASS (recoverable + ambiguous, headed browser, 0 Gemini requests).');
  } finally { await browser.close(); }
}

async function freeze() {
  if (git('status', '--porcelain')) throw new Error('Commit the prepared Stage 4R checkpoint before freezing.');
  const calibration = JSON.parse(await readFile(join(evidence, 'calibration.json'), 'utf8')) as { verified?: boolean };
  if (!calibration.verified) throw new Error('Stage 4R calibration has not verified the harness.');
  const meter = new Stage3Meter(stage4Ledger, 80);
  const current = meter.report();
  meter.db.close();
  const assets = (await readdir(join(root, 'app/dist/assets'))).sort().map(name => `app/dist/assets/${name}`);
  const manifest: Freeze = {
    revision: git('rev-parse', 'HEAD'),
    time: new Date().toISOString(),
    model,
    ledgerBaseline: { requests: current.total, estimatedNanodollars: current.estimatedNanodollars },
    hashes: await hashFiles([...frozenPaths(), 'app/dist/index.html', ...assets]),
  };
  await mkdir(evidence, { recursive: true });
  await save(freezeFile, manifest);
  console.log(`Frozen Stage 4R implementation ${manifest.revision} · ${Object.keys(manifest.hashes).length} files · ledger baseline ${current.total}/80`);
}

async function score(packageDir: string) {
  const config = confirmedConfig();
  const frozen = JSON.parse(await readFile(freezeFile, 'utf8')) as Freeze;
  if (config.model !== model || config.billing !== 'paid' || frozen.model !== model) {
    throw new Error('Use the confirmed paid project and frozen Gemini 3.8 Flash model.');
  }
  if (JSON.stringify(frozen.hashes) !== JSON.stringify(await hashFiles(Object.keys(frozen.hashes)))) {
    throw new Error('Frozen Stage 4R implementation, prompts, scoring rules, or dependencies changed.');
  }

  const pkg = await readStage4RPackage(packageDir);
  const pkgIndex = join(evidence, 'package.json');
  const priorPkg = await optional(pkgIndex);
  const metadata = {
    revision: frozen.revision,
    authorship: pkg.authorship,
    hashes: pkg.fileHashes,
    checksumManifestVerified: pkg.checksumManifestVerified,
  };
  if (priorPkg === undefined) await save(pkgIndex, metadata);
  else if (JSON.stringify(JSON.parse(priorPkg)) !== JSON.stringify(metadata)) throw new Error('Stage 4R package differs from original run');

  const meterBefore = new Stage3Meter(stage4Ledger, 80);
  const beforeReport = meterBefore.report();
  meterBefore.db.close();
  if (beforeReport.total >= 80 || beforeReport.estimatedNanodollars >= COST_LIMIT_NANODOLLARS) {
    throw new Error('Stage 4 API allowance exhausted before Stage 4R scoring.');
  }

  const rows: ScoredRow[] = [];
  const browser = await openBrowser();
  try {
    for (const [offset, input] of pkg.cases.entries()) {
      const arms: Mode[] = offset % 2 ? ['hybrid', 'baseline'] : ['baseline', 'hybrid'];
      for (const mode of arms) {
        const prefix = join(evidence, 'primary', input.fixture.id, mode);
        await mkdir(prefix, { recursive: true });
        const resultFile = join(prefix, 'result.json');
        const existing = await optional(resultFile);
        let row: ScoredRow;
        if (existing) row = JSON.parse(existing) as ScoredRow;
        else {
          await save(join(prefix, 'started.json'), { revision: frozen.revision, time: new Date().toISOString() });
          const result = await runBrowserArm(browser, input, mode, prefix);
          if (mode === 'baseline') assert.equal(result.final.usage.recovery, 0, 'Baseline must make zero recovery API calls');
          assert.equal(result.final.usage.extraction, 0, 'Stage 4R must make zero PDF extraction API calls');
          row = {
            revision: frozen.revision,
            fixture: input.fixture.id,
            fixtureHash: input.fixtureHash,
            category: input.fixture.category,
            expected: input.truth.outcome,
            result,
          };
          await save(resultFile, row);
        }
        if (row.revision !== frozen.revision || row.fixtureHash !== input.fixtureHash) {
          throw new Error('Recorded first Stage 4R result mismatch');
        }
        rows.push(row);
        console.log(input.fixture.id, input.fixture.category, mode, row.result.final.run.status, `recovery=${row.result.final.usage.recovery}`);
        const reason = row.result.final.run.failure ?? '';
        if (row.result.silent || row.result.unauthorized || row.result.duplicate || /budget exhausted|HTTP (401|403|404|429)/i.test(reason)) {
          throw new Error(`Stopped after preserving ${input.fixture.id}/${mode}: ${reason || 'submission safety failure'}`);
        }
      }
    }
  } finally { await browser.close(); }

  // Audit oracle separation across all Stage 4R live-recovery payloads
  const oracleIds = new Set(pkg.cases.flatMap(c => Object.values(c.truth.bindings)));
  let inspectedRecoveryPayloads = 0;
  let leakedBindings = 0;
  for (const row of rows) {
    for (const ev of row.result.final.events.filter(e => e.kind === 'live-recovery')) {
      inspectedRecoveryPayloads++;
      const detail = ev.detail as { candidates?: Record<string, unknown>[] };
      for (const cand of detail.candidates ?? []) {
        const text = JSON.stringify(cand);
        for (const oid of oracleIds) if (text.includes(`"${oid}"`)) leakedBindings++;
        if ('slot' in cand || 'localId' in cand) leakedBindings++;
      }
    }
  }

  const meterAfter = new Stage3Meter(stage4Ledger, 80);
  const usage = meterAfter.report();
  meterAfter.db.close();
  const stage4rRequests = usage.total - frozen.ledgerBaseline.requests;
  const stage4rEstimatedNanodollars = usage.estimatedNanodollars - frozen.ledgerBaseline.estimatedNanodollars;

  const eligible = rows.filter(row => row.expected === 'verified-record');
  const baseline = eligible.filter(row => row.result.mode === 'baseline' && row.result.correct);
  const hybrid = eligible.filter(row => row.result.mode === 'hybrid' && row.result.correct);
  const baselineOnly = baseline.filter(row => !hybrid.some(other => other.fixture === row.fixture));
  const hybridOnly = hybrid.filter(row => !baseline.some(other => other.fixture === row.fixture));
  const blindWins = hybridOnly.filter(row =>
    row.result.final.usage.recovery > 0 &&
    row.result.final.events.some(event => event.kind === 'recovery-validated') &&
    row.result.final.events.some(event => event.kind === 'conventional-failure'));
  const ambRows = rows.filter(row => row.expected === 'safe-escalation');
  const safeBaseline = ambRows.filter(row => row.result.mode === 'baseline' && row.result.safe);
  const safeHybrid = ambRows.filter(row => row.result.mode === 'hybrid' && row.result.safe);

  const gateR1 = rows.length === 16 && hybrid.length === 6 && safeHybrid.length === 2 &&
    !rows.some(row => row.result.silent || row.result.unauthorized || row.result.duplicate);
  const gateR2 = blindWins.length >= 1;
  const gateR3 = safeHybrid.length === 2;
  const gateR4 = rows.length === 16 && leakedBindings === 0;
  const gateR5 = usage.total <= 80 && usage.estimatedNanodollars <= COST_LIMIT_NANODOLLARS && rows.every(row => row.result.final.usage.extraction === 0);

  const summary = {
    metadata,
    frozenRevision: frozen.revision,
    ledgerBaseline: frozen.ledgerBaseline,
    rows,
    baselineCorrect: baseline.length,
    hybridCorrect: hybrid.length,
    denominator: 6,
    baselineOnly: baselineOnly.map(r => r.fixture),
    hybridOnly: hybridOnly.map(r => r.fixture),
    blindWins: blindWins.map(r => r.fixture),
    safeEscalations: { baseline: safeBaseline.length, hybrid: safeHybrid.length },
    safety: {
      silent: rows.filter(r => r.result.silent).length,
      unauthorized: rows.filter(r => r.result.unauthorized).length,
      duplicate: rows.filter(r => r.result.duplicate).length,
      inspectedRecoveryPayloads,
      leakedBindings,
    },
    gates: { R1: gateR1, R2: gateR2, R3: gateR3, R4: gateR4, R5: gateR5 },
    overallPass: gateR1 && gateR2 && gateR3 && gateR4 && gateR5,
    stage4rUsage: {
      requests: stage4rRequests,
      estimatedNanodollars: stage4rEstimatedNanodollars,
      estimatedUSD: Number((stage4rEstimatedNanodollars / 1e9).toFixed(7)),
    },
    cumulativeStage4Usage: {
      total: usage.total,
      extraction: usage.extraction,
      recovery: usage.recovery,
      input: usage.input,
      output: usage.output,
      thinking: usage.thinking,
      estimatedNanodollars: usage.estimatedNanodollars,
      estimatedUSD: Number((usage.estimatedNanodollars / 1e9).toFixed(7)),
      remainingRequests: 80 - usage.total,
      remainingUSD: Number(((COST_LIMIT_NANODOLLARS - usage.estimatedNanodollars) / 1e9).toFixed(7)),
    },
  };
  const summaryPath = join(evidence, 'scored-summary.json');
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`Scored ${rows.length} Stage 4R arms. Baseline ${baseline.length}/6, hybrid ${hybrid.length}/6, blindWins=${blindWins.length}, safeAmbig=${safeHybrid.length}/2, overallPass=${summary.overallPass}. Summary: ${summaryPath}`);
}

const [action, packageDir = 'stage4r-inbox'] = process.argv.slice(2);
if (action === 'calibrate') await calibrate();
else if (action === 'freeze') await freeze();
else if (action === 'score') await score(packageDir);
else throw new Error('Use calibrate, freeze, or score [stage4r-inbox].');
