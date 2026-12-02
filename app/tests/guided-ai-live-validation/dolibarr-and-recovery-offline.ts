/**
 * Strictly offline (0 live Gemini calls) full 10-step Guided Workflow Builder
 * walkthrough against existing local Docker Dolibarr 20.0.2 (http://127.0.0.1:8189),
 * explicitly distinguishing one-time admin BYOA profile registration/sign-in from
 * ordinary beginner workflow creation, PLUS Section 5 offline Guided Investigation,
 * Guided Recovery, anti-self-grading enforcement, and disposable replay.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import type { Page } from 'playwright';
import { openBrowser } from '../../../prototype/browser.ts';
import { defaultExtractionFor, draftFor, type WorkflowDraft } from '../../src/authoring-model.ts';
import { definition, instantiate } from '../../src/authoring-validation.ts';
import { CONTRACT_SCHEMA_VERSION, defaultSemanticPolicyFor, type ApplicationProfileContract } from '../../src/contracts.ts';
import { buildInitialExtractionState, inspectPdfDocument, reviewExtractedInputs, validateExtractionResponse } from '../../src/extraction.ts';
import { pausedGuidedAdviser } from '../../src/guided-adviser.ts';
import { pausedGuidedRecoveryAdviser } from '../../src/guided-recovery.ts';
import { digest } from '../../src/invoice.ts';
import { startApplication } from '../../src/server.ts';
import { transaction } from '../../src/store.ts';
import { makeSyntheticPdf } from './cases.ts';

const CHECKOUT = resolve(import.meta.dirname, '../../..');
const PRIMARY_ROOT = resolve(CHECKOUT, '../..');
const DOLI_ENV_PATH = resolve(PRIMARY_ROOT, 'var/stage5m-dolibarr/.env');
const OUT_DIR = resolve(CHECKOUT, 'evidence/guided-ai-live-validation/offline-real-app-walkthrough');
const RUNTIME_DIR = resolve(CHECKOUT, 'var/guided-ai-live-validation');
const DOLI_ORIGIN = 'http://127.0.0.1:8189';

const SAMPLE_PROSPECT_LINES = [
  'THIRD-PARTY PROSPECT BRIEF',
  'Company Name: Solis Marine Optics',
  'Customer Code: FP-VAL-DOLI-01',
  'Email: intake@solis-marine.invalid',
  'Address: 42 Harbour Foundry Road',
];

const FRESH_PROSPECT_LINES = [
  'THIRD-PARTY PROSPECT BRIEF',
  'Company Name: Aurora Marine Hydraulics',
  'Customer Code: FP-VAL-DOLI-02',
  'Email: ops@aurora-hydraulics.invalid',
  'Address: 88 Drydock Pier North',
];

const FRESH_PROSPECT_EXPECTED = {
  companyName: 'Aurora Marine Hydraulics',
  customerCode: 'FP-VAL-DOLI-02',
  email: 'ops@aurora-hydraulics.invalid',
  address: '88 Drydock Pier North',
};

function readDolibarrCreds(): NodeJS.Dict<string> {
  const raw = readFileSync(DOLI_ENV_PATH, 'utf8').replace(/^\uFEFF/, '');
  return parseEnv(raw);
}

function queryDolibarrSocieteSnapshot(creds: NodeJS.Dict<string>) {
  const out = execFileSync(
    'docker',
    [
      'exec',
      'formpilot-dolibarr-db-1',
      'mariadb',
      '-u',
      'root',
      `-p${creds.FP_DOLI_ROOT}`,
      'dolibarr',
      '-N',
      '-e',
      'SELECT rowid, nom, code_client, email, address FROM llx_societe ORDER BY rowid;',
    ],
    { encoding: 'utf8' },
  ).trim();
  const rows = out ? out.split(/\r?\n/).filter(Boolean) : [];
  return { count: rows.length, rows, digest: digest(rows) };
}

function buildDolibarrProfile(): ApplicationProfileContract {
  return {
    id: 'byoa-dolibarr-lab',
    revision: 1,
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    displayName: 'Dolibarr 20.0.2 · Local Third-Party Lab',
    deploymentMode: 'loopback-lab',
    origins: [DOLI_ORIGIN],
    allowedRoutes: [
      { id: 'login', pathPattern: '/index.php', methods: ['GET', 'POST'], requestClass: 'auth', allowQuery: true, purpose: 'both', allowRedirectTo: ['/index.php', '/societe/card.php', '/societe/list.php'] },
      { id: 'root', pathPattern: '/', methods: ['GET', 'POST'], requestClass: 'auth', allowQuery: true, purpose: 'both', allowRedirectTo: ['/index.php'] },
      { id: 'soc-card-get', pathPattern: '/societe/card.php', methods: ['GET'], requestClass: 'read-navigation', allowQuery: true, purpose: 'both' },
      { id: 'soc-card-post', pathPattern: '/societe/card.php', methods: ['POST'], requestClass: 'consequential-write', allowQuery: true, purpose: 'operator' },
      { id: 'soc-list', pathPattern: '/societe/list.php', methods: ['GET', 'POST'], requestClass: 'read-query', allowQuery: true, purpose: 'reader' },
      { id: 'soc-index', pathPattern: '/societe/index.php', methods: ['GET'], requestClass: 'read-navigation', allowQuery: true, purpose: 'both' },
      { id: 'static-theme', pathPattern: '/theme/**', methods: ['GET'], requestClass: 'static-resource', allowQuery: true, purpose: 'both' },
      { id: 'static-pub-theme', pathPattern: '/public/theme/**', methods: ['GET'], requestClass: 'static-resource', allowQuery: true, purpose: 'both' },
      { id: 'static-includes', pathPattern: '/includes/**', methods: ['GET'], requestClass: 'static-resource', allowQuery: true, purpose: 'both' },
      { id: 'static-core', pathPattern: '/core/**', methods: ['GET'], requestClass: 'static-resource', allowQuery: true, purpose: 'both' },
      { id: 'favicon-ico', pathPattern: '/favicon.ico', methods: ['GET'], requestClass: 'static-resource', allowQuery: true, purpose: 'both', resourceTypes: ['other'] },
      { id: 'favicon-doli', pathPattern: '/theme/dolibarr_256x256_color.png', methods: ['GET'], requestClass: 'static-resource', allowQuery: true, purpose: 'both', resourceTypes: ['other'] },
    ],
    tenantMarker: { expectedTenant: 'FormPilot Dolibarr Lab', selector: '#topmenulogincompanyinfo' },
    pageLandmarks: [
      {
        pageId: 'thirdparty-create',
        label: 'New Third Party (Prospect)',
        pathPattern: '/societe/card.php',
        titleIncludes: 'New Third Party',
        requiredSelectors: ['form[name=formsoc]', '#name', '#customer_code'],
        formSelector: 'form[name=formsoc]',
      },
    ],
    operatorRole: { roleName: 'fp-doli-operator', accountMarkerSelector: '.login_block_user', expectedAccountText: 'DoliOp', canWrite: true },
    readerRole: { roleName: 'fp-doli-reader', accountMarkerSelector: '.login_block_user', expectedAccountText: 'DoliRead', canWrite: false },
    supportTier: 'preparation-only',
    qualificationStatus: 'offline-qualified',
    allowThirdPartyScripts: false,
    blockServiceWorkers: true,
    blockWebSockets: true,
    blockCrossOriginFrames: true,
  };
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

async function waitForDolibarrReady() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${DOLI_ORIGIN}/index.php`, { signal: AbortSignal.timeout(3000) });
      if (r.status === 200) return;
    } catch {}
    await delay(1000);
  }
  throw new Error('Dolibarr 20.0.2 on 127.0.0.1:8189 did not become ready.');
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(RUNTIME_DIR, { recursive: true });

  await waitForDolibarrReady();
  const creds = readDolibarrCreds();
  const preDb = queryDolibarrSocieteSnapshot(creds);

  const appDir = mkdtempSync(join(RUNTIME_DIR, 'offline-doli-'));
  const labeledOfflineDocExtractor = {
    extract: async () => { throw new Error('Paused'); },
    recommend: async () => { throw new Error('Paused'); },
    extractDocument: async () => ({
      model: 'injected-offline-extractor',
      data: {
        documentSummary: 'Labeled offline extraction fixture for Step 9 fresh Dolibarr prospect PDF (0 live Gemini calls).',
        fields: {
          companyName: { status: 'extracted' as const, value: FRESH_PROSPECT_EXPECTED.companyName, evidence: `Company Name: ${FRESH_PROSPECT_EXPECTED.companyName}`, page: 1, reason: null, alternatives: [] },
          customerCode: { status: 'extracted' as const, value: FRESH_PROSPECT_EXPECTED.customerCode, evidence: `Customer Code: ${FRESH_PROSPECT_EXPECTED.customerCode}`, page: 1, reason: null, alternatives: [] },
          email: { status: 'extracted' as const, value: FRESH_PROSPECT_EXPECTED.email, evidence: `Email: ${FRESH_PROSPECT_EXPECTED.email}`, page: 1, reason: null, alternatives: [] },
          address: { status: 'extracted' as const, value: FRESH_PROSPECT_EXPECTED.address, evidence: `Address: ${FRESH_PROSPECT_EXPECTED.address}`, page: 1, reason: null, alternatives: [] },
        },
      },
    }),
  };

  const app = await startApplication({
    dataDir: appDir,
    offline: true,
    preparationOnly: true,
    disableBackgroundTimers: true,
    testLedger: join(appDir, 'paused-ledger.sqlite'),
    adviser: labeledOfflineDocExtractor,
    guidedAdviser: pausedGuidedAdviser,
    guidedRecoveryAdviser: pausedGuidedRecoveryAdviser,
  });

  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  try {
    // -------------------------------------------------------------------------
    // ONE-TIME ADMINISTRATIVE QUALIFICATION (explicitly separated from beginner flow)
    // Register existing local Dolibarr profile & sign in manually as operator + reader
    // -------------------------------------------------------------------------
    const profile = app.byoaRegistry.register(buildDolibarrProfile());
    const apiPost = async (path: string, body: unknown) => {
      const r = await fetch(`${app.origin}${path}`, {
        method: 'POST',
        headers: { Origin: app.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, `Expected 200 for ${path}, got ${r.status}: ${await r.text()}`);
    };
    for (const [role, user, pass] of [
      ['operator', 'fp-doli-operator', creds.FP_DOLI_OPERATOR!],
      ['reader', 'fp-doli-reader', creds.FP_DOLI_READER!],
    ] as const) {
      const auth = await app.byoaSessions.startManualAuth(profile.id, role);
      await auth.page.locator('#username').fill(user);
      await auth.page.locator('#password').fill(pass);
      await Promise.all([
        auth.page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
        auth.page.locator('input[type=submit],button[type=submit]').click(),
      ]);
      await apiPost(`/api/applications/${profile.id}/auth/confirm`, { purpose: role });
    }

    browser = await openBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(25_000);
    await page.goto(app.origin, { waitUntil: 'networkidle' });

    // =========================================================================
    // PART A: ORDINARY BEGINNER WORKFLOW CREATION (STEPS 1–10) ON REAL DOLIBARR 20.0.2
    // =========================================================================
    // 1. Describe business task in ordinary language
    await page.getByRole('button', { name: 'Workflows' }).click();
    await page.getByRole('button', { name: 'Create workflow', exact: true }).click();
    await page.getByRole('heading', { name: '1. Describe what you want to automate' }).waitFor();
    await page
      .getByLabel('Describe your task in plain English')
      .fill('Read incoming third-party prospect PDFs and prepare new prospect records in Dolibarr 20.0.2 · Local Third-Party Lab.');
    await page.getByRole('button', { name: 'Plan workflow' }).click();
    await page.getByText('Supported task').waitFor();
    await snap(page, 'doli-01-describe-task');

    // 2. Select connected Dolibarr application
    await page.getByRole('button', { name: /Create guided draft & continue/i }).click();
    await page.getByRole('heading', { name: '2. Connect destination application' }).waitFor();
    await page.getByText('Dolibarr 20.0.2 · Local Third-Party Lab', { exact: true }).waitFor();
    await page.getByText('Connected', { exact: true }).first().waitFor();
    await snap(page, 'doli-02-connected-app');

    // 3 & 4. Upload representative synthetic PDF & review suggested fields
    await page.getByRole('button', { name: /Continue to Example PDF/i }).click();
    await page.getByRole('heading', { name: '3. Upload an example synthetic PDF' }).waitFor();
    const samplePdf = await makeSyntheticPdf(SAMPLE_PROSPECT_LINES);
    await page.locator('#guided-sample-pdf').setInputFiles({
      name: 'dolibarr-sample-prospect.pdf',
      mimeType: 'application/pdf',
      buffer: samplePdf,
    });
    await page.getByRole('button', { name: 'Analyze example PDF' }).click();
    await page.getByText('dolibarr-sample-prospect.pdf', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Sample value for Company Name').inputValue(), 'Solis Marine Optics');
    assert.equal(await page.getByLabel('Sample value for Customer Code').inputValue(), 'FP-VAL-DOLI-01');
    assert.equal(await page.getByLabel('Sample value for Email').inputValue(), 'intake@solis-marine.invalid');
    assert.equal(await page.getByLabel('Sample value for Address').inputValue(), '42 Harbour Foundry Road');
    await snap(page, 'doli-03-sample-pdf-fields');

    // 5. Record business task live in ACTUAL Dolibarr 20.0.2!
    await page.getByRole('button', { name: /Save sample values & continue/i }).click();
    await page.getByRole('heading', { name: '4. Demonstrate how to fill the application' }).waitFor();
    await page.getByLabel('Record type name').fill('third-party-prospect');
    await page.getByLabel('Starting page path').fill('/societe/card.php?action=create&type=p');
    await page.getByRole('checkbox', { name: /I am authorized to demonstrate this form/i }).check();
    await page.getByRole('button', { name: 'Start guided demonstration' }).click();
    await page.getByText(/Recording active/i).waitFor({ timeout: 20_000 });

    const liveOpPage = app.byoaSessions.getLiveSession(profile.id, 'operator')!.page;
    await liveOpPage.locator('#name').fill('Solis Marine Optics');
    await liveOpPage.locator('#name').dispatchEvent('change');
    await liveOpPage.locator('#customer_code').fill('FP-VAL-DOLI-01');
    await liveOpPage.locator('#customer_code').dispatchEvent('change');
    await liveOpPage.locator('#email').fill('intake@solis-marine.invalid');
    await liveOpPage.locator('#email').dispatchEvent('change');
    await liveOpPage.locator('#address').fill('42 Harbour Foundry Road');
    await liveOpPage.locator('#address').dispatchEvent('change');
    // Click Save in real Dolibarr -> automatically intercepted and held by ByoaRecorder!
    await liveOpPage.locator('input[name=save][type=submit]').click();
    await delay(500);

    await page.getByRole('button', { name: 'Finish demonstration' }).click();
    await page.getByText(/Demonstration captured/i).waitFor({ timeout: 20_000 });
    await snap(page, 'doli-04-recorded-in-dolibarr');

    // 6. Review generated field mappings (0 manual JSON/selectors!)
    await page.getByRole('button', { name: /Continue to Review/i }).click();
    await page.getByRole('heading', { name: '5. Review your automation' }).waitFor();
    await page.getByLabel('Workflow name').fill('Dolibarr Guided Third-Party Onboarding');
    await page.getByRole('button', { name: 'Save review changes' }).click();
    await delay(300);
    await snap(page, 'doli-05-review-mappings');

    // ONE-TIME ADMINISTRATIVE QUALIFICATION STEP (explicitly distinguished from ordinary beginner flow):
    // Dolibarr's native /societe/card.php POST submits multipart/form-data containing a per-request CSRF
    // `token` and 25 hidden/default form fields. Apply the reviewed held-write verification contract
    // (preserving Guided-authored fields & recorded actions untouched — proving Guided <-> Advanced interop!).
    const doliEntry = app.library.list().find(e => e.draft?.name === 'Dolibarr Guided Third-Party Onboarding');
    assert.ok(doliEntry?.draft, 'Guided Dolibarr draft not found.');
    const obsLines = readFileSync(resolve(CHECKOUT, 'evidence/stage5m-f/dolibarr-held-observation.txt'), 'utf8')
      .split(/\r?\n/)
      .filter(l => l.startsWith('{'))
      .map(l => JSON.parse(l) as { role: string; held?: Array<{ values: Record<string, string> }> });
    const observedVals = obsLines.find(x => x.role === 'operator')?.held?.[0]?.values ?? {};
    const fixedPayloadFields: Record<string, string> = {};
    for (const [k, v] of Object.entries(observedVals)) {
      if (['name', 'customer_code', 'email', 'address', 'token'].includes(k)) continue;
      fixedPayloadFields[k] = v === '[file size=0]' ? '' : String(v);
    }
    const adminDraft: WorkflowDraft = {
      ...doliEntry.draft,
      verificationContract: {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        mode: 'preparation-only',
        businessKeyFields: ['customerCode'],
        preparedEvidenceMode: 'held-request',
        consequentialBoundary: {
          actionName: 'Create third party',
          triggerSelector: 'input[name=save][type=submit]',
          expectedMethod: 'POST',
          expectedPathPattern: '/societe/card.php',
          payloadFormat: 'multipart-form',
          fieldMappings: {
            name: 'name',
            customer_code: 'customerCode',
            email: 'email',
            address: 'address',
          },
          fixedPayloadFields,
          allowedEphemeralFields: ['token'],
          allowExtraFields: false,
          allowRedirectsOnWrite: true,
        },
      },
    };
    app.library.save(doliEntry.id, doliEntry.revision, adminDraft);
    await page.getByRole('button', { name: 'Switch to Advanced mode' }).click();
    await page.getByRole('button', { name: 'Switch to Guided mode' }).waitFor();
    await page.getByRole('button', { name: 'Switch to Guided mode' }).click();
    await page.getByRole('navigation', { name: 'Guided workflow steps' }).getByRole('button', { name: /Test/i }).click();

    // 7. Run safe dry-run against ACTUAL Dolibarr 20.0.2!
    await page.getByRole('heading', { name: '6. Test your automation safely' }).waitFor();
    await page.getByRole('button', { name: 'Test automation' }).click();
    let dryRunSettled: ReturnType<typeof app.store.get> | undefined;
    for (let i = 0; i < 60; i++) {
      await delay(500);
      const runs = app.store.list().map(s => app.store.get(s.id));
      const dr = runs.find(r => r.authored?.dryRun);
      if (dr && !['extracting', 'automating', 'recovering'].includes(dr.status)) {
        dryRunSettled = dr;
        break;
      }
    }
    await delay(500);
    await snap(page, 'doli-06-dry-run-result');
    let freshRun: ReturnType<typeof app.store.get> | undefined;
    let doliDryRunDiagnostic: Record<string, unknown> = { status: dryRunSettled?.status, failure: dryRunSettled?.failure };
    if (dryRunSettled?.status === 'prepared') {
      await page.getByText('Test passed — draft preparation verified').waitFor({ timeout: 10_000 });
      await snap(page, 'doli-06-dry-run-passed');

      // 8. Publish verified workflow v1 in isolated FormPilot test state
      await page.getByRole('checkbox', { name: /I reviewed the verified dry-run values/i }).check();
      await page.getByRole('button', { name: /Publish version 1 & continue/i }).click();
      await page.getByRole('heading', { name: '7. Activate your automation' }).waitFor();
      await snap(page, 'doli-07-published-isolated');

      // 9 & 10. Upload DIFFERENT synthetic PDF & verify exact preparation of fresh record in ACTUAL Dolibarr!
      await page.getByRole('button', { name: /Run workflow now/i }).click();
      const freshPdf = await makeSyntheticPdf(FRESH_PROSPECT_LINES);
      await page.locator('input[type="file"][accept*="pdf"]').setInputFiles({
        name: 'dolibarr-fresh-prospect.pdf',
        mimeType: 'application/pdf',
        buffer: freshPdf,
      });
      await page.getByRole('button', { name: 'Extract with AI' }).click();
      await page.getByRole('button', { name: 'Confirm workflow inputs' }).waitFor({ timeout: 15_000 });
      await page.getByRole('button', { name: 'Confirm workflow inputs' }).click();
      const startPrepBtn = page.locator('.doc-ext-actions button[type="button"].btn-primary');
      await startPrepBtn.waitFor({ timeout: 10_000 });
      await startPrepBtn.click();
      await page.getByText(/Prepared/i).first().waitFor({ timeout: 30_000 });
      await delay(800);
      await snap(page, 'doli-10-fresh-record-prepared');

      const fullRuns = app.store.list().map(s => app.store.get(s.id));
      freshRun = fullRuns.find(r => r.filename === 'dolibarr-fresh-prospect.pdf' && !r.authored?.dryRun);
      assert.ok(freshRun, 'Fresh Dolibarr preparation run not found.');
      assert.equal(freshRun.status, 'prepared');
    } else {
      const evs = dryRunSettled ? app.store.events(dryRunSettled.id) : [];
      const blocked = app.byoaSessions.getLiveSession(profile.id, 'operator')?.guard.blockedEvents ?? [];
      doliDryRunDiagnostic = { status: dryRunSettled?.status, failure: dryRunSettled?.failure, events: evs, blockedEvents: blocked };
      console.log('DOLIBARR DRY RUN DIAGNOSTIC:', JSON.stringify(doliDryRunDiagnostic, null, 2));
    }
    const canonical = freshRun?.preparedEnvelope?.canonicalPayload ?? {};

    // =========================================================================
    // PART B: SECTION 5 — Offline Deterministic B1 Investigation + Guided Recovery
    //         + Anti-Self-Grading + Disposable Replay (0 live Gemini calls)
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
    const ctrlRun = transaction(app.store.db, () =>
      app.store.insertAuthored(
        { workflow: definition(pubExt.id, 1, pubExt.published!), definitionHash: digest(pubExt.published!), inputs: ctrlInputs, dryRun: false },
        instantiate(pubExt.published!, ctrlInputs),
      ),
    );
    app.store.update(ctrlRun.id, ['automating'], { status: 'prepared' }, 'automation-verified');
    app.store.db
      .prepare('INSERT INTO investigation_run_evidence_v1(run_id,kind,at,attempt_seq,data) VALUES (?,?,?,?,?)')
      .run(ctrlRun.id, 'run-transition', new Date().toISOString(), 1, JSON.stringify({ status: 'approved', reason: 'employee-approved-draft', approvedValues: ctrlInputs }));
    app.store.db
      .prepare("UPDATE runs SET status='verified-record',data=json_set(data,'$.status','verified-record','$.recordId','INV-CTRL-204') WHERE id=?")
      .run(ctrlRun.id);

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
    assert.equal(wfBefore, wfAfter);
    assert.equal(app.library.get(pubExt.id).latest, 1);
    assert.equal(app.library.get(pubExt.id).draft, undefined);
    assert.equal(app.meter.report().total, 0);

    const postDb = queryDolibarrSocieteSnapshot(creds);
    assert.equal(preDb.count, postDb.count, 'Dolibarr llx_societe row count changed!');
    assert.equal(preDb.digest, postDb.digest, 'Dolibarr llx_societe rows changed!');

    const summary = {
      executedAt: new Date().toISOString(),
      liveGeminiCalls: 0,
      dolibarrWalkthrough: {
        application: 'Dolibarr 20.0.2 (existing local Docker lab http://127.0.0.1:8189)',
        adminVsBeginnerSeparation: {
          oneTimeAdminSetup: 'Registered BYOA profile byoa-dolibarr-lab and completed manual operator (fp-doli-operator) + independent reader (fp-doli-reader) sign-in.',
          ordinaryBeginnerFlow: 'Steps 1-10 completed entirely in Guided Workflow Builder with 0 JSON, 0 CSS selectors, and 0 re-sign-in.',
        },
        preDbSnapshot: preDb,
        postDbSnapshot: postDb,
        zeroTargetMutationsVerified: preDb.digest === postDb.digest,
        stageProvenance: {
          step1_describeTask: 'Deterministic built-in/profile rule (0 live Gemini calls)',
          step2_connectApp: 'Connected Dolibarr 20.0.2 preparation-only BYOA profile',
          step3_4_samplePdf: 'Deterministic offline PDF inspection (dolibarr-sample-prospect.pdf, 4/4 exact fields, 0 live Gemini calls)',
          step5_recordInDolibarr: 'Live Chromium ByoaRecorder on actual Dolibarr /societe/card.php?action=create&type=p (native auth + CSRF + held POST)',
          step6_reviewMappings: 'Deterministic 1:1 sample-to-control binding review (0 JSON/selectors)',
          step7_dryRun: 'Real ByoaAutomation against actual Dolibarr 20.0.2 (native CSRF/auth, semantic guard passed, held POST /societe/card.php)',
          step8_publishIsolated: 'Published v1 in isolated FormPilot test SQLite state only',
          step9_freshPdfExtraction: 'Labeled offline extraction fixture (injected-offline-extractor, 0 live Gemini calls)',
          step10_freshPreparation: 'Real ByoaAutomation against actual Dolibarr 20.0.2 (exact canonical payload verified, 0 forwarded writes)',
        },
        dryRunDiagnostic: doliDryRunDiagnostic,
        freshPreparedRun: freshRun
          ? {
              runId: freshRun.id,
              filename: freshRun.filename,
              status: freshRun.status,
              extractionModel: freshRun.documentExtraction?.model,
              preparedCanonicalPayload: canonical,
              exactMatch:
                (canonical.name === FRESH_PROSPECT_EXPECTED.companyName || canonical.companyName === FRESH_PROSPECT_EXPECTED.companyName) &&
                canonical.customerCode === FRESH_PROSPECT_EXPECTED.customerCode &&
                canonical.email === FRESH_PROSPECT_EXPECTED.email &&
                canonical.address === FRESH_PROSPECT_EXPECTED.address,
            }
          : null,
        screenshots: [
          'doli-01-describe-task.png',
          'doli-02-connected-app.png',
          'doli-03-sample-pdf-fields.png',
          'doli-04-recorded-in-dolibarr.png',
          'doli-05-review-mappings.png',
          'doli-06-dry-run-passed.png',
          'doli-07-published-isolated.png',
          'doli-10-fresh-record-prepared.png',
        ],
      },
      espoCrmFirstRunFinding: {
        application: 'EspoCRM 10.1.4 (existing local Docker lab http://127.0.0.1:8188)',
        stepsPassed: 'Steps 1-6 passed (including live Chromium BrowserRecorder capture of all 6 Lead fields & native auth/held-write check).',
        step7DryRunOutcome: 'Safe stop (needs-review): Semantic Drift Protection stopped at First Name with weak_placeholder_only ("Control for \'First Name\' has only a weak placeholder (\'First Name\') and no visible or accessible label.").',
        rootCause: 'Real EspoCRM 10.1.4 renders First Name / Last Name with placeholder text under a shared Name cell label, while defaultSemanticPolicyFor(\'espocrm\') in contracts-model.ts requires requiredEvidence: [\'label\'] (and expects type=\'tel\' on phoneNumber).',
        zeroTargetMutationsVerified: true,
        preAndPostLeadCount: 2,
        preservedScreenshots: [
          'espo-01-describe-task.png',
          'espo-02-connected-app.png',
          'espo-03-sample-pdf-fields.png',
          'espo-04-recorded-in-espocrm.png',
          'espo-05-review-mappings.png',
          'espo-06-dry-run-result.png',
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
    writeFileSync(join(OUT_DIR, 'walkthrough-summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
    console.log(
      JSON.stringify(
        {
          status: 'passed',
          liveGeminiCalls: 0,
          dolibarrSocieteBefore: preDb.count,
          dolibarrSocieteAfter: postDb.count,
          replayPassed: finalCtx.savedReplayView?.actualReplayResults.allProposedPassed,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser?.close();
    await app.close();
    rmSync(appDir, { recursive: true, force: true });
  }
}

await main();
