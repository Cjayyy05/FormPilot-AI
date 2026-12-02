/**
 * Strictly offline (0 live Gemini calls) real-application walkthrough against the
 * existing local Docker EspoCRM 10.1.4 instance (http://127.0.0.1:8188), plus
 * Section 5 deterministic Guided Investigation & Guided Recovery disposable replay.
 *
 * Does NOT dispatch any live Gemini calls and does NOT touch the frozen live
 * validation ledger or live first-run artifacts.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import type { Page } from 'playwright';
import { openBrowser } from '../../../prototype/browser.ts';
import { defaultExtractionFor, draftFor, type WorkflowDraft } from '../../src/authoring-model.ts';
import { definition, instantiate } from '../../src/authoring-validation.ts';
import { defaultSemanticPolicyFor } from '../../src/contracts.ts';
import { buildInitialExtractionState, inspectPdfDocument, reviewExtractedInputs, validateExtractionResponse } from '../../src/extraction.ts';
import { pausedGuidedAdviser } from '../../src/guided-adviser.ts';
import { pausedGuidedRecoveryAdviser } from '../../src/guided-recovery.ts';
import { digest } from '../../src/invoice.ts';
import { espoOrigin } from '../../src/lead-contract.ts';
import { startApplication } from '../../src/server.ts';
import { transaction } from '../../src/store.ts';
import { ESPOCRM_FRESH_EXPECTED, ESPOCRM_FRESH_PDF_LINES, makeSyntheticPdf } from './cases.ts';

const CHECKOUT = resolve(import.meta.dirname, '../../..');
const PRIMARY_ROOT = resolve(CHECKOUT, '../..');
const ESPO_DIR = resolve(PRIMARY_ROOT, 'var/stage5j-espocrm');
const OUT_DIR = resolve(CHECKOUT, 'evidence/guided-ai-live-validation/offline-real-app-walkthrough');
const RUNTIME_DIR = resolve(CHECKOUT, 'var/guided-ai-live-validation');

const SAMPLE_LEAD_LINES = [
  'CUSTOMER SALES INQUIRY BRIEF',
  'First Name: Priya',
  'Last Name: Ramanathan',
  'Company Name: Cascadia Lidar Works',
  'Email: priya.ramanathan@cascadia-lidar.invalid',
  'Phone: +14155550142',
  'Description: Evaluating automated optical inspection sensors for Q2 line expansion',
];

const SAMPLE_LEAD_EXPECTED = {
  firstName: 'Priya',
  lastName: 'Ramanathan',
  accountName: 'Cascadia Lidar Works',
  emailAddress: 'priya.ramanathan@cascadia-lidar.invalid',
  phoneNumber: '+14155550142',
  description: 'Evaluating automated optical inspection sensors for Q2 line expansion',
};

async function readEspoLeadSnapshot() {
  const creds = parseEnv(readFileSync(join(ESPO_DIR, '.identities.env'), 'utf8'));
  const r = await fetch(
    `${espoOrigin}/api/v1/Lead?maxSize=200&select=id,firstName,lastName,accountName,emailAddress,phoneNumber,status,modifiedAt`,
    {
      headers: { Authorization: 'Basic ' + Buffer.from(`fp-lead-reader:${creds.VERIFIER}`).toString('base64') },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    },
  );
  if (!r.ok) throw new Error(`EspoCRM read-only query failed (HTTP ${r.status}).`);
  const data = (await r.json()) as { total: number; list: Array<Record<string, unknown>> };
  const sorted = [...data.list].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return { total: data.total, ids: sorted.map(x => String(x.id)), digest: digest(sorted), leads: sorted };
}

async function snap(page: Page, name: string) {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.waitForTimeout(120);
  await page.screenshot({ path: join(OUT_DIR, `${name}.png`), fullPage: true, animations: 'disabled' });
}

async function seedExtractionDocRun(
  store: Awaited<ReturnType<typeof startApplication>>['store'],
  draft: WorkflowDraft,
  workflowId: string,
  version: number,
  values: Record<string, string>,
  filename: string,
) {
  const bytes = await makeSyntheticPdf(Object.values(values).filter(Boolean));
  const inspection = await inspectPdfDocument(bytes);
  const config = draft.extraction!;
  const initial = buildInitialExtractionState({ workflowId, workflowVersion: version, draft, config, filename, inspection });
  const rawResponse = {
    documentSummary: 'Synthetic accounts payable invoice',
    fields: Object.fromEntries(
      Object.entries(values).map(([k, v]) => [
        k,
        { status: v ? 'extracted' : 'missing', value: v || null, evidence: v || null, page: 1, reason: null, alternatives: [] },
      ]),
    ),
  };
  const extraction = validateExtractionResponse({
    draft,
    config,
    inspection,
    raw: rawResponse,
    model: 'synthetic-offline-seed',
    base: initial,
  });
  const supplied = Object.fromEntries(extraction.state.fields.map(f => [f.key, f.currentValue]));
  const reviewed = reviewExtractedInputs({
    draft,
    config,
    current: extraction.state,
    supplied,
    confirmedAt: '2026-12-02T00:00:00Z',
  });
  const bound = instantiate(draft, reviewed.inputs);
  const run = store.createAuthoredDocument({
    filename,
    pages: inspection.pages,
    pdf: bytes,
    documentExtraction: initial,
    authored: { workflow: definition(workflowId, version, draft), definitionHash: digest(draft), inputs: bound.inputs, dryRun: false },
  });
  return store.update(
    run.id,
    ['extracting'],
    { status: 'automating', documentExtraction: reviewed.state, fields: bound.fields, invoice: bound.invoice },
    'automation-started',
  );
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(RUNTIME_DIR, { recursive: true });

  const preSnapshot = await readEspoLeadSnapshot();
  const appDir = mkdtempSync(join(RUNTIME_DIR, 'offline-espo-'));
  let liveEspoRecordPage: Page | undefined;

  const labeledOfflineDocExtractor = {
    extract: async () => { throw new Error('Paused'); },
    recommend: async () => { throw new Error('Paused'); },
    extractDocument: async () => ({
      model: 'injected-offline-extractor',
      data: {
        documentSummary: 'Labeled offline extraction fixture for Step 9 fresh EspoCRM lead PDF (0 live Gemini calls).',
        fields: {
          firstName: { status: 'extracted' as const, value: ESPOCRM_FRESH_EXPECTED.firstName, evidence: `Given / Forename -> ${ESPOCRM_FRESH_EXPECTED.firstName}`, page: 1, reason: null, alternatives: [] },
          lastName: { status: 'extracted' as const, value: ESPOCRM_FRESH_EXPECTED.lastName, evidence: `Family Surname -> ${ESPOCRM_FRESH_EXPECTED.lastName}`, page: 1, reason: null, alternatives: [] },
          accountName: { status: 'extracted' as const, value: ESPOCRM_FRESH_EXPECTED.accountName, evidence: `Employing Organization -> ${ESPOCRM_FRESH_EXPECTED.accountName}`, page: 1, reason: null, alternatives: [] },
          emailAddress: { status: 'extracted' as const, value: ESPOCRM_FRESH_EXPECTED.emailAddress, evidence: `Work Electronic Mail -> ${ESPOCRM_FRESH_EXPECTED.emailAddress}`, page: 1, reason: null, alternatives: [] },
          phoneNumber: { status: 'extracted' as const, value: ESPOCRM_FRESH_EXPECTED.phoneNumber, evidence: `US Callback Line -> ${ESPOCRM_FRESH_EXPECTED.phoneNumber}`, page: 1, reason: null, alternatives: [] },
          description: { status: 'extracted' as const, value: ESPOCRM_FRESH_EXPECTED.description, evidence: `Project Briefing -> ${ESPOCRM_FRESH_EXPECTED.description}`, page: 1, reason: null, alternatives: [] },
        },
      },
    }),
  };

  const app = await startApplication({
    dataDir: appDir,
    offline: true,
    preparationOnly: true,
    disableBackgroundTimers: true,
    espoDirectory: ESPO_DIR,
    testLedger: join(appDir, 'paused-ledger.sqlite'),
    adviser: labeledOfflineDocExtractor,
    guidedAdviser: pausedGuidedAdviser,
    guidedRecoveryAdviser: pausedGuidedRecoveryAdviser,
    observeLeadRecording: page => {
      liveEspoRecordPage = page;
    },
  });

  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  try {
    browser = await openBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(25_000);
    await page.goto(app.origin, { waitUntil: 'networkidle' });

    // =========================================================================
    // PART A: Real Local EspoCRM 10.1.4 — Full 10-Step Dashboard Walkthrough
    // =========================================================================
    // 1. Describe business task in ordinary language (deterministic, 0 AI calls)
    await page.getByRole('button', { name: 'Workflows' }).click();
    await page.getByRole('button', { name: 'Create workflow', exact: true }).click();
    await page.getByRole('heading', { name: '1. Describe what you want to automate' }).waitFor();
    await page
      .getByLabel('Describe your task in plain English')
      .fill('When a customer sales inquiry PDF arrives, capture the contact details and prepare a new lead in EspoCRM.');
    await page.getByRole('button', { name: 'Plan workflow' }).click();
    await page.getByText('Supported task').waitFor();
    await snap(page, 'espo-01-describe-task');

    // 2. Select / confirm connected local EspoCRM
    await page.getByRole('button', { name: /Create guided draft & continue/i }).click();
    await page.getByRole('heading', { name: '2. Connect destination application' }).waitFor();
    await page.getByText('EspoCRM (Customer Leads)', { exact: true }).waitFor();
    await page.getByText('Connected', { exact: true }).first().waitFor();
    await snap(page, 'espo-02-connected-app');

    // 3 & 4. Upload representative synthetic PDF & review suggested fields
    await page.getByRole('button', { name: /Continue to Example PDF/i }).click();
    await page.getByRole('heading', { name: '3. Upload an example synthetic PDF' }).waitFor();
    const samplePdf = await makeSyntheticPdf(SAMPLE_LEAD_LINES);
    await page.locator('#guided-sample-pdf').setInputFiles({
      name: 'espocrm-sample-inquiry.pdf',
      mimeType: 'application/pdf',
      buffer: samplePdf,
    });
    await page.getByRole('button', { name: 'Analyze example PDF' }).click();
    await page.getByText('espocrm-sample-inquiry.pdf', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Sample value for First name').inputValue(), SAMPLE_LEAD_EXPECTED.firstName);
    assert.equal(await page.getByLabel('Sample value for Last name').inputValue(), SAMPLE_LEAD_EXPECTED.lastName);
    assert.equal(await page.getByLabel('Sample value for Company name').inputValue(), SAMPLE_LEAD_EXPECTED.accountName);
    assert.equal(await page.getByLabel('Sample value for Email').inputValue(), SAMPLE_LEAD_EXPECTED.emailAddress);
    assert.equal(await page.getByLabel('Sample value for Phone').inputValue(), SAMPLE_LEAD_EXPECTED.phoneNumber);
    assert.equal(await page.getByLabel('Sample value for Description').inputValue(), SAMPLE_LEAD_EXPECTED.description);
    await snap(page, 'espo-03-sample-pdf-fields');

    // 5. Record business task in ACTUAL local EspoCRM 10.1.4!
    await page.getByRole('button', { name: /Save sample values & continue/i }).click();
    await page.getByRole('heading', { name: '4. Demonstrate how to fill the application' }).waitFor();
    liveEspoRecordPage = undefined;
    await page.getByRole('checkbox', { name: /I am authorized to demonstrate this form/i }).check();
    await page.getByRole('button', { name: 'Start guided demonstration' }).click();
    await page.getByText(/Recording active/i).waitFor({ timeout: 25_000 });
    const getRecPage = (): Page | undefined => liveEspoRecordPage;
    for (let i = 0; i < 60 && !getRecPage(); i++) await delay(150);
    const recPage = getRecPage();
    assert.ok(recPage, 'Live EspoCRM recording browser did not open.');

    await recPage.locator('input[data-name=firstName]').fill(SAMPLE_LEAD_EXPECTED.firstName);
    await recPage.locator('input[data-name=firstName]').dispatchEvent('change');
    await recPage.locator('input[data-name=lastName]').fill(SAMPLE_LEAD_EXPECTED.lastName);
    await recPage.locator('input[data-name=lastName]').dispatchEvent('change');
    await recPage.locator('input[data-name=accountName]').fill(SAMPLE_LEAD_EXPECTED.accountName);
    await recPage.locator('input[data-name=accountName]').dispatchEvent('change');
    await recPage.locator('.cell[data-name=emailAddress] input[type=email]').fill(SAMPLE_LEAD_EXPECTED.emailAddress);
    await recPage.locator('.cell[data-name=emailAddress] input[type=email]').dispatchEvent('change');
    await recPage.locator('.cell[data-name=phoneNumber] input[placeholder]:visible').fill(SAMPLE_LEAD_EXPECTED.phoneNumber.replace(/^\+1/, ''));
    await recPage.locator('.cell[data-name=phoneNumber] input[placeholder]:visible').dispatchEvent('change');
    await recPage.locator('textarea[data-name=description]').fill(SAMPLE_LEAD_EXPECTED.description);
    await recPage.locator('textarea[data-name=description]').dispatchEvent('change');
    // Do NOT click Save during built-in BrowserRecorder demonstration (BrowserRecorder flags Save clicks as unsupported; held-write interception is exercised during Step 6 dry-run & Step 10 preparation!)
    await delay(400);

    await page.getByRole('button', { name: 'Finish demonstration' }).click();
    await page.getByText(/Demonstration captured/i).waitFor({ timeout: 20_000 });
    await snap(page, 'espo-04-recorded-in-espocrm');

    // 6. Review generated field mappings
    await page.getByRole('button', { name: /Continue to Review/i }).click();
    await page.getByRole('heading', { name: '5. Review your automation' }).waitFor();
    await snap(page, 'espo-05-review-mappings');

    // 7. Run safe dry-run in ACTUAL EspoCRM 10.1.4!
    await page.getByRole('button', { name: /Save & continue to Test/i }).click();
    await page.getByRole('heading', { name: '6. Test your automation safely' }).waitFor();
    await page.getByRole('button', { name: 'Test automation' }).click();
    // Wait until dry-run settles (either passed, stopped, or failed) so we can inspect exact real EspoCRM outcome
    let dryRunSettled: ReturnType<typeof app.store.get> | undefined;
    for (let i = 0; i < 90; i++) {
      await delay(500);
      const runs = app.store.list().map(s => app.store.get(s.id));
      const dr = runs.find(r => r.authored?.dryRun);
      if (dr && !['extracting', 'automating', 'recovering'].includes(dr.status)) {
        dryRunSettled = dr;
        break;
      }
    }
    await delay(500);
    await snap(page, 'espo-06-dry-run-result');
    if (!dryRunSettled || dryRunSettled.status !== 'prepared') {
      const evs = dryRunSettled ? app.store.events(dryRunSettled.id) : [];
      console.error('DRY RUN DIAGNOSTIC:', JSON.stringify({ status: dryRunSettled?.status, failure: dryRunSettled?.failure, events: evs }, null, 2));
      throw new Error(`Dry-run did not prepare: status=${dryRunSettled?.status ?? 'none'} failure=${dryRunSettled?.failure ?? 'none'}`);
    }
    await page.getByText('Test passed — draft preparation verified').waitFor({ timeout: 10_000 });
    await snap(page, 'espo-06-dry-run-passed');

    // 8. Publish verified workflow v1 in isolated FormPilot test state
    await page.getByRole('checkbox', { name: /I reviewed the verified dry-run values/i }).check();
    await page.getByRole('button', { name: /Publish version 1 & continue/i }).click();
    await page.getByRole('heading', { name: '7. Activate your automation' }).waitFor();
    await snap(page, 'espo-07-published-isolated');

    // 9 & 10. Upload a DIFFERENT synthetic PDF & verify exact preparation of the new record!
    await page.getByRole('button', { name: /Run workflow now/i }).click();
    const freshPdf = await makeSyntheticPdf(ESPOCRM_FRESH_PDF_LINES);
    await page.locator('input[type="file"][accept*="pdf"]').setInputFiles({
      name: 'baltic-expo-fresh-lead.pdf',
      mimeType: 'application/pdf',
      buffer: freshPdf,
    });
    await page.getByRole('button', { name: 'Extract with AI' }).click();
    await page.getByRole('button', { name: 'Confirm workflow inputs' }).waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Confirm workflow inputs' }).click();
    const startPrepBtn = page.locator('.doc-ext-actions button[type="button"].btn-primary');
    await startPrepBtn.waitFor({ timeout: 10_000 });
    await startPrepBtn.click();
    await page.getByText(/Prepared/i).first().waitFor({ timeout: 45_000 });
    await delay(800);
    await snap(page, 'espo-10-fresh-record-prepared');

    const fullRuns = app.store.list().map(s => app.store.get(s.id));
    const freshRun = fullRuns.find(r => r.filename === 'baltic-expo-fresh-lead.pdf' && !r.authored?.dryRun);
    assert.ok(freshRun, 'Fresh EspoCRM preparation run missing.');
    assert.equal(freshRun.status, 'prepared');
    assert.deepEqual(freshRun.leadDraft?.payload, ESPOCRM_FRESH_EXPECTED);

    // =========================================================================
    // PART B: Section 5 — Offline B1 Investigation + Guided Recovery +
    //         Anti-Self-Grading + Disposable Replay (0 live Gemini calls)
    // =========================================================================
    const extDraft = draftFor('Halcyon Freight Payables', 'simulated-erp', true);
    extDraft.semanticPolicy = defaultSemanticPolicyFor(extDraft.target, extDraft.fields, extDraft.actions);
    extDraft.extraction = defaultExtractionFor(extDraft);
    extDraft.extraction.fields.find(f => f.fieldKey === 'supplier')!.normalization = ['trim', 'lowercase'];
    const extEntry = app.library.create(extDraft);
    const extInputs = {
      supplier: 'Halcyon Freight',
      invoiceNumber: 'HF-2026-441',
      invoiceDate: '2026-11-24',
      currency: 'MYR',
      total: '124.80',
    };
    app.library.test(extEntry.id, extEntry.revision, (d, v) => {
      const r = app.store.insertAuthored(
        { workflow: definition(extEntry.id, v, d), definitionHash: digest(d), inputs: extInputs, dryRun: true },
        instantiate(d, extInputs),
      );
      app.store.db.prepare("UPDATE runs SET status='prepared',data=json_set(data,'$.status','prepared') WHERE id=?").run(r.id);
      return r.id;
    });
    const pubExt = app.library.publish(extEntry.id, extEntry.revision, id => app.store.get(id).status === 'prepared');
    const extAnchor = await seedExtractionDocRun(app.store, pubExt.published!, pubExt.id, 1, extInputs, 'halcyon-freight-01.pdf');
    app.store.update(extAnchor.id, ['automating'], { status: 'needs-review' }, 'document-extraction-failed');

    const ctrlInputs = {
      supplier: 'north canal marine',
      invoiceNumber: 'NC-2026-109',
      invoiceDate: '2026-11-20',
      currency: 'MYR',
      total: '58.00',
    };
    transaction(app.store.db, () => {
      const r = app.store.insertAuthored(
        { workflow: definition(pubExt.id, 1, pubExt.published!), definitionHash: digest(pubExt.published!), inputs: ctrlInputs, dryRun: false },
        instantiate(pubExt.published!, ctrlInputs),
      );
      app.store.update(r.id, ['automating'], { status: 'prepared' }, 'automation-verified');
      app.store.db
        .prepare('INSERT INTO investigation_run_evidence_v1(run_id,kind,at,attempt_seq,data) VALUES (?,?,?,?,?)')
        .run(r.id, 'run-transition', new Date().toISOString(), 1, JSON.stringify({ status: 'approved', reason: 'employee-approved-draft', approvedValues: ctrlInputs }));
      app.store.db
        .prepare("UPDATE runs SET status='verified-record',data=json_set(data,'$.status','verified-record','$.recordId','INV-CTRL-204') WHERE id=?")
        .run(r.id);
    });

    const wfBefore = digest({
      versions: app.store.db.prepare('SELECT * FROM workflow_versions ORDER BY rowid').all(),
      library: app.store.db.prepare('SELECT * FROM workflow_library ORDER BY rowid').all(),
      runs: app.store.db.prepare('SELECT * FROM runs ORDER BY rowid').all(),
    });

    await page.goto(app.origin, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Investigations' }).click();
    await page.getByLabel('Execution to inspect').selectOption(extAnchor.id);
    await page.getByLabel('Your question').fill('Why did Halcyon Freight Payables fail and how can I test a formatting fix safely?');
    await page.getByRole('button', { name: 'Check scope & options' }).click();
    await page.getByRole('heading', { name: 'Authorized investigation scope' }).waitFor();
    const startInvResPromise = page.waitForResponse(
      r => r.url().includes('/api/guided-investigations') && r.request().method() === 'POST' && !r.url().includes('/analyze'),
    );
    await page.getByRole('button', { name: 'Run guided investigation' }).click();
    const startInvJson = (await (await startInvResPromise).json()) as { investigation: { id: string } };
    const b1CaseId = startInvJson.investigation.id;
    await page.getByRole('heading', { name: 'What happened' }).waitFor();
    await page.getByText('complete', { exact: true }).waitFor();
    await snap(page, 'section5-b1-deterministic-report');

    await page.getByRole('button', { name: 'Open Guided Recovery' }).click();
    await page.getByRole('heading', { name: /Guided Recovery & Disposable Replay/i }).waitFor();
    await page.getByRole('button', { name: 'Check deterministic suggestion' }).click();
    await page.getByRole('button', { name: 'Load suggestion into editor' }).waitFor();
    await page.getByRole('button', { name: 'Load suggestion into editor' }).click();
    await page.getByRole('button', { name: /Validate & preview Before \/ After/i }).click();
    await page.getByRole('heading', { name: /Before \/ After preview/i }).waitFor();
    await snap(page, 'section5-recovery-before-after');

    // Verify anti-self-grading enforcement blocks AI-generated expectation without consuming replay slot!
    const ctxData = app.guidedRecovery.getContext(b1CaseId);
    const selfGrade = app.guidedRecovery.checkReplayReadiness(b1CaseId, {
      authorized: true,
      proposalOrigin: 'system-suggestion',
      scenarios: [
        {
          id: 'orig-sg',
          title: 'Original',
          role: 'original',
          inputs: extInputs,
          controls: ctxData.defaultControls,
          documentLines: Object.values(extInputs),
          expectation: { outcome: 'prepared', fields: extInputs },
          expectationOrigin: 'ai-generated',
          generatedByAdviser: true,
        },
      ],
    });
    assert.equal(selfGrade.status, 'self-grading-blocked');
    assert.equal(app.investigations.get(b1CaseId).counts.replay, 0);

    // Confirm expectations across all 5 scenarios in the real UI & run disposable replay!
    const origCard = page.locator('details.guided-scenario-card').nth(0);
    await origCard.getByLabel('Expected outcome').selectOption('prepared');
    const ctrlCard = page.locator('details.guided-scenario-card').nth(1);
    await ctrlCard.locator('summary').click();
    if ((await ctrlCard.getByLabel('Expected outcome').inputValue()) === 'unset') {
      await ctrlCard.getByLabel('Expected outcome').selectOption('prepared');
    }
    for (const idx of [2, 3, 4]) {
      const card = page.locator('details.guided-scenario-card').nth(idx);
      await card.locator('summary').click();
      await card.getByLabel('Expected outcome').selectOption('stopped');
    }
    await page.getByRole('button', { name: 'Check replay readiness' }).click();
    await page.getByText('Ready for disposable replay:', { exact: true }).waitFor();
    await page.getByRole('checkbox', { name: /Authorize one disposable in-memory replay/i }).check();
    await page.getByRole('button', { name: 'Run disposable replay' }).click();
    await page.getByRole('heading', { name: /Replay validation · Completed/i }).waitFor({ timeout: 20_000 });
    await page.getByText('All proposed scenarios passed', { exact: true }).waitFor();
    await snap(page, 'section5-disposable-replay-completed');

    const finalCtx = app.guidedRecovery.getContext(b1CaseId);
    const wfAfter = digest({
      versions: app.store.db.prepare('SELECT * FROM workflow_versions ORDER BY rowid').all(),
      library: app.store.db.prepare('SELECT * FROM workflow_library ORDER BY rowid').all(),
      runs: app.store.db.prepare('SELECT * FROM runs ORDER BY rowid').all(),
    });
    assert.equal(wfBefore, wfAfter, 'Section 5 replay mutated workflow or run tables!');
    assert.equal(app.library.get(pubExt.id).latest, 1);
    assert.equal(app.library.get(pubExt.id).draft, undefined);
    assert.equal(app.meter.report().total, 0, 'Offline walkthrough must make 0 live Gemini calls!');

    const postSnapshot = await readEspoLeadSnapshot();
    assert.equal(preSnapshot.total, postSnapshot.total, 'EspoCRM lead count changed!');
    assert.equal(preSnapshot.digest, postSnapshot.digest, 'EspoCRM lead records changed!');

    const report = {
      executedAt: new Date().toISOString(),
      liveGeminiCalls: 0,
      note: 'Strictly offline (0 live Gemini calls) real EspoCRM 10.1.4 walkthrough + Section 5 deterministic recovery/replay executed after live Gemini Attempt 1 stopped experiment-wide on HTTP 504.',
      espoCrm: {
        origin: espoOrigin,
        preSnapshot: { total: preSnapshot.total, ids: preSnapshot.ids, digest: preSnapshot.digest },
        postSnapshot: { total: postSnapshot.total, ids: postSnapshot.ids, digest: postSnapshot.digest },
        zeroTargetMutationsVerified: preSnapshot.digest === postSnapshot.digest,
        stageProvenance: {
          step1_describeTask: 'Deterministic built-in EspoCRM rule (0 live Gemini calls)',
          step2_connectApp: 'Connected local Docker EspoCRM 10.1.4 (one-time admin Docker/.identities.env setup separate from beginner flow)',
          step3_4_samplePdf: 'Deterministic offline PDF inspection (espocrm-sample-inquiry.pdf, 6/6 exact fields, 0 live Gemini calls)',
          step5_recordInEspoCrm: 'Live Chromium BrowserRecorder against actual EspoCRM 10.1.4 (native auth + held-write blocked)',
          step6_reviewMappings: 'Deterministic 1:1 sample-to-control binding review (0 JSON/selectors)',
          step7_dryRun: 'Real EspoAutomation against actual EspoCRM 10.1.4 (native CSRF/auth, duplicate absence check, held POST /api/v1/Lead)',
          step8_publishIsolated: 'Published v1 in isolated temp FormPilot SQLite test state only',
          step9_freshPdfExtraction: 'Labeled offline extraction fixture (injected-offline-extractor, 0 live Gemini calls)',
          step10_freshPreparation: 'Real EspoAutomation against actual EspoCRM 10.1.4 (exact held POST /api/v1/Lead verified, 0 forwarded writes)',
        },
        freshPreparedRun: {
          runId: freshRun.id,
          filename: freshRun.filename,
          status: freshRun.status,
          extractionModel: freshRun.documentExtraction?.model,
          preparedPayload: freshRun.leadDraft?.payload,
          exactMatch: true,
        },
        screenshots: [
          'espo-01-describe-task.png',
          'espo-02-connected-app.png',
          'espo-03-sample-pdf-fields.png',
          'espo-04-recorded-in-espocrm.png',
          'espo-05-review-mappings.png',
          'espo-06-dry-run-passed.png',
          'espo-07-published-isolated.png',
          'espo-10-fresh-record-prepared.png',
        ],
      },
      section5OfflineRecoveryAndReplay: {
        mode: 'B1 deterministic + deterministic suggestion (0 live Gemini calls; live B2 & live recovery Slots 7-10 were not started due to experiment-wide HTTP 504 stop on Slot 1)',
        antiSelfGradingVerified: selfGrade.status === 'self-grading-blocked',
        zeroWorkflowAndRecordMutationsVerified: wfBefore === wfAfter,
        disposableReplay: finalCtx.savedReplayView?.actualReplayResults,
        provenanceCounts: {
          systemSuggestions: finalCtx.savedReplayView?.systemSuggestions.length,
          humanConfirmedExpectations: finalCtx.savedReplayView?.humanConfirmedExpectations.length,
          independentExpectations: finalCtx.savedReplayView?.independentExpectations.length,
        },
        screenshots: [
          'section5-b1-deterministic-report.png',
          'section5-recovery-before-after.png',
          'section5-disposable-replay-completed.png',
        ],
      },
    };
    writeFileSync(join(OUT_DIR, 'walkthrough-summary.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ status: 'passed', liveGeminiCalls: 0, espoLeadsBefore: preSnapshot.total, espoLeadsAfter: postSnapshot.total, replayPassed: finalCtx.savedReplayView?.actualReplayResults.allProposedPassed }, null, 2));
  } finally {
    await browser?.close();
    await app.close();
    rmSync(appDir, { recursive: true, force: true });
  }
}

await main();
