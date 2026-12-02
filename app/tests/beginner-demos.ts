import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import express from 'express';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import type { LibraryEntry } from '../src/authoring-model.ts';
import { CONTRACT_SCHEMA_VERSION, type ApplicationProfileContract } from '../src/contracts.ts';
import type { GuidedAuthoringAdviser } from '../src/guided-adviser.ts';
import type { InvestigationAdviser } from '../src/investigation.ts';
import { startApplication } from '../src/server.ts';
import { transaction } from '../src/store.ts';
import { seedRecoveryFixture } from './investigation-replay-fixtures.ts';

const EVIDENCE_DIR = resolve('evidence/beginner-friendly');

async function makeSyntheticPdf(lines: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  let y = 780;
  for (const line of lines) {
    page.drawText(line, { x: 48, y, size: 11, font });
    y -= 20;
  }
  return Buffer.from(await doc.save());
}

/**
 * Local loopback BYOA web application ("Meridian Prospect Portal") used for
 * Demos 1 & 2 when external Docker labs (Snipe-IT 8187, EspoCRM 8188,
 * Dolibarr 8189, ERPNext 8190) are not running.
 * Mirrors the exact session/form/held-write surface of stage5m.test.ts.
 */
async function startLocalByoaTarget() {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

  type RecordRow = { id: number; companyName: string; refCode: string; notes: string };
  const records: RecordRow[] = [
    { id: 101, companyName: 'Boreal Seed Optics', refCode: 'SEED-REF-01', notes: 'Pre-existing synthetic seed' },
  ];
  let postAttempts = 0;

  const getRole = (req: express.Request): 'operator' | 'reader' | null => {
    const cookie = req.headers.cookie ?? '';
    if (cookie.includes('mp_role=operator')) return 'operator';
    if (cookie.includes('mp_role=reader')) return 'reader';
    return null;
  };

  app.get('/login', (_req, res) => {
    res.send(`<!doctype html><html lang="en"><head><title>Sign In · Meridian Prospect Portal</title></head><body>
      <div id="tenant-banner">Meridian Synthetic Tenant</div>
      <form method="POST" action="/login">
        <label for="u">Username</label><input id="u" name="username" type="text">
        <label for="p">Password</label><input id="p" name="password" type="password">
        <button id="login-btn" type="submit">Sign In</button>
      </form>
    </body></html>`);
  });

  app.post('/login', (req, res) => {
    const user = String(req.body.username ?? '');
    if (user === 'meridian-operator') {
      res.setHeader('Set-Cookie', 'mp_role=operator; Path=/; HttpOnly');
      res.redirect(303, '/records/new');
      return;
    }
    if (user === 'meridian-reader') {
      res.setHeader('Set-Cookie', 'mp_role=reader; Path=/; HttpOnly');
      res.redirect(303, '/records/search');
      return;
    }
    res.status(401).send('Invalid credentials');
  });

  app.get('/records/new', (req, res) => {
    const role = getRole(req);
    if (!role) {
      res.redirect(303, '/login');
      return;
    }
    res.send(`<!doctype html><html lang="en"><head><title>New Prospect · Meridian Prospect Portal</title></head><body>
      <div id="tenant-banner">Meridian Synthetic Tenant</div>
      <div id="user-badge">${role === 'operator' ? 'meridian-operator' : 'meridian-reader'}</div>
      <h1>Create Prospect</h1>
      <form id="prospect-form" method="POST" action="/records">
        <fieldset><legend>Prospect details</legend>
          <div><label for="company_name">Company Name</label><input id="company_name" name="company_name" type="text"></div>
          <div><label for="ref_code">Reference Code</label><input id="ref_code" name="ref_code" type="text"></div>
          <div><label for="notes">Inquiry Notes</label><textarea id="notes" name="notes"></textarea></div>
        </fieldset>
        <button id="save-record" type="submit">Create Prospect</button>
      </form>
    </body></html>`);
  });

  app.get('/records/search', (req, res) => {
    const role = getRole(req);
    if (!role) {
      res.redirect(303, '/login');
      return;
    }
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const matched = q ? records.filter(r => r.refCode.toLowerCase().includes(q) || r.companyName.toLowerCase().includes(q)) : records;
    res.send(`<!doctype html><html lang="en"><head><title>Search · Meridian Prospect Portal</title></head><body>
      <div id="tenant-banner">Meridian Synthetic Tenant</div>
      <div id="user-badge">${role === 'operator' ? 'meridian-operator' : 'meridian-reader'}</div>
      <div id="search-results">${matched.map(r => `<div class="row" data-id="${r.id}">${r.companyName} (${r.refCode})</div>`).join('')}</div>
    </body></html>`);
  });

  app.post('/records', (_req, res) => {
    postAttempts++;
    res.status(403).send('Writes must be held during preparation-only demos.');
  });

  const server = http.createServer(app);
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', () => ok()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Could not bind local BYOA target');
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    recordsCount: () => records.length,
    postAttempts: () => postAttempts,
    close: () => new Promise<void>(ok => server.close(() => ok())),
  };
}

function registerMeridianProfile(origin: string): ApplicationProfileContract {
  return {
    id: 'meridian-prospect-portal',
    revision: 1,
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    displayName: 'Meridian Prospect Portal',
    deploymentMode: 'loopback-lab',
    origins: [origin],
    allowedRoutes: [
      { id: 'login', pathPattern: '/login', methods: ['GET', 'POST'], requestClass: 'auth', purpose: 'both', allowRedirectTo: ['/records/new', '/records/search'] },
      { id: 'create-form', pathPattern: '/records/new', methods: ['GET'], requestClass: 'read-navigation', purpose: 'operator' },
      { id: 'search', pathPattern: '/records/search', methods: ['GET'], requestClass: 'read-query', purpose: 'reader', allowQuery: true },
      { id: 'create-post', pathPattern: '/records', methods: ['POST'], requestClass: 'consequential-write', purpose: 'operator' },
    ],
    tenantMarker: { expectedTenant: 'Meridian Synthetic Tenant', selector: '#tenant-banner', exactText: 'Meridian Synthetic Tenant' },
    pageLandmarks: [
      { pageId: 'prospect-create', label: 'Create Prospect', pathPattern: '/records/new', requiredSelectors: ['#prospect-form'], formSelector: 'form#prospect-form' },
      { pageId: 'prospect-search', label: 'Search Prospects', pathPattern: '/records/search', requiredSelectors: ['#search-results'] },
    ],
    operatorRole: { roleName: 'meridian-operator', accountMarkerSelector: '#user-badge', expectedAccountText: 'meridian-operator', canWrite: true },
    readerRole: { roleName: 'meridian-reader', accountMarkerSelector: '#user-badge', expectedAccountText: 'meridian-reader', canWrite: false },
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
  await page.waitForTimeout(100);
  await page.screenshot({
    path: join(EVIDENCE_DIR, `${name}.png`),
    fullPage: true,
    animations: 'disabled',
  });
}

async function main() {
  await mkdir(EVIDENCE_DIR, { recursive: true });
  const dir = await mkdtemp(join(tmpdir(), 'fp-beginner-demos-'));
  const target = await startLocalByoaTarget();
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;

  // Clearly labeled offline injected advisers (0 live Gemini requests)
  const injectedDocExtractor = {
    extract: async () => ({}),
    recommend: async () => ({ outcome: 'ambiguous' as const, mappings: [], dismissalId: null, reason: 'Offline demo' }),
    extractDocument: async () => ({
      model: 'injected-offline-extractor',
      data: {
        documentSummary: 'Synthetic prospect onboarding brief for Orion Acoustic Systems.',
        fields: {
          companyName: { status: 'extracted' as const, value: 'Orion Acoustic Systems', evidence: 'Company Name: Orion Acoustic Systems', page: 1, reason: null, alternatives: [] },
          referenceCode: { status: 'extracted' as const, value: 'OAS-2026-209', evidence: 'Reference Code: OAS-2026-209', page: 1, reason: null, alternatives: [] },
          inquiryNotes: { status: 'extracted' as const, value: 'New vendor onboarding', evidence: 'Inquiry Notes: New vendor onboarding', page: 1, reason: null, alternatives: [] },
        },
      },
    }),
  };

  // Injected B2 investigation adviser (explicitly labeled offline-injected, NEVER live Gemini)
  const injectedInvestigationAdviser: InvestigationAdviser = {
    source: 'injected',
    model: 'offline-synthetic-b2',
    pricingVersion: 'fixture-v1',
    inputNanoDollars: 0,
    outputNanoDollars: 0,
    async decide(input) {
      const ctx = input.context as { findings?: Array<{ id: string }> } | undefined;
      const findingIds = (ctx?.findings ?? []).map(f => f.id).slice(0, 3);
      return {
        response: {
          kind: 'finish',
          disposition: 'supported',
          findingIds,
          hypothesis: 'extraction',
          competing: [
            { cause: 'extraction', supports: findingIds.slice(0, 1), conflicts: [] },
            { cause: 'field-meaning', supports: [], conflicts: findingIds.slice(0, 1) },
          ],
        },
        usage: { input: 24, output: 12, thinking: 0 },
      };
    },
  };

  // Injected guided authoring adviser stays unused for Demo 1 (deterministic 0-AI) and tests ambiguity refusal in Demo 2
  const injectedGuidedAdviser: GuidedAuthoringAdviser = {
    source: 'injected',
    suggestBindings: async (_runId, input) => ({
      bindings: input.recordedControls.map(c => ({
        controlKey: c.controlKey,
        action: 'clarify' as const,
        question: `Which business document field should fill "${c.label}"?`,
      })),
    }),
  };

  const app = await startApplication({
    dataDir: dir,
    offline: true,
    adviser: injectedDocExtractor,
    testLedger: join(dir, 'demo-ledger.sqlite'),
    investigationFixture: { adviser: injectedInvestigationAdviser },
    guidedAdviser: injectedGuidedAdviser,
    disableBackgroundTimers: true,
  });

  const summary: Record<string, unknown> = {
    executedAt: new Date().toISOString(),
    liveGeminiCalls: 0,
    targetMode: 'local-byoa-fixture',
    localLabsNote: 'Ports 8187 (Snipe-IT), 8188 (EspoCRM), 8189 (Dolibarr), and 8190 (ERPNext) returned ECONNREFUSED in this environment; Demo 1 & Demo 2 executed live Chromium ByoaRecorder against local loopback BYOA fixture "Meridian Prospect Portal".',
    demos: {},
  };

  try {
    // -------------------------------------------------------------------------
    // Pre-requisite (One-Time Admin Qualification): Register & sign in Meridian Prospect Portal
    // -------------------------------------------------------------------------
    const profile = app.byoaRegistry.register(registerMeridianProfile(target.origin));
    const apiPost = async (path: string, body: unknown) => {
      const r = await fetch(`${app.origin}${path}`, {
        method: 'POST',
        headers: { Origin: app.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, `Expected 200 for ${path}, got ${r.status}: ${await r.text()}`);
    };
    const opAuth = await app.byoaSessions.startManualAuth(profile.id, 'operator');
    await opAuth.page.fill('#u', 'meridian-operator');
    await opAuth.page.fill('#p', 'synthetic-op-pass');
    await Promise.all([opAuth.page.waitForURL('**/records/new'), opAuth.page.click('#login-btn')]);
    await apiPost(`/api/applications/${profile.id}/auth/confirm`, { purpose: 'operator' });

    const rdAuth = await app.byoaSessions.startManualAuth(profile.id, 'reader');
    await rdAuth.page.fill('#u', 'meridian-reader');
    await rdAuth.page.fill('#p', 'synthetic-rd-pass');
    await Promise.all([rdAuth.page.waitForURL('**/records/search'), rdAuth.page.click('#login-btn')]);
    await apiPost(`/api/applications/${profile.id}/auth/confirm`, { purpose: 'reader' });

    browser = await openBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(12000);
    await page.goto(app.origin, { waitUntil: 'networkidle' });

    // =========================================================================
    // DEMO 1 — First-Time Automation Creation (Live BYOA Browser Recording!)
    // =========================================================================
    await page.getByRole('button', { name: 'Workflows' }).click();
    await page.getByRole('button', { name: 'Create workflow', exact: true }).click();
    await page.getByRole('heading', { name: '1. Describe what you want to automate' }).waitFor();

    await page
      .getByLabel('Describe your task in plain English')
      .fill('Extract prospect onboarding PDFs and prepare new prospect records in Meridian Prospect Portal.');
    await page.getByRole('button', { name: 'Plan workflow' }).click();
    await page.getByText('Supported task').waitFor();
    await snap(page, 'demo1-step1-task-proposal');

    await page.getByRole('button', { name: /Create guided draft & continue/i }).click();
    await page.getByRole('heading', { name: '2. Connect destination application' }).waitFor();
    await page.getByText('Meridian Prospect Portal', { exact: true }).waitFor();
    await page.getByText('Connected', { exact: true }).first().waitFor();
    await snap(page, 'demo1-step2-connected-app');

    await page.getByRole('button', { name: /Continue to Example PDF/i }).click();
    await page.getByRole('heading', { name: '3. Upload an example synthetic PDF' }).waitFor();

    const samplePdf1 = await makeSyntheticPdf([
      'PROSPECT ONBOARDING BRIEF',
      'Company Name: Solis Precision Components',
      'Reference Code: SPC-2026-104',
      'Inquiry Notes: Quarterly calibration inquiry',
    ]);
    await page.locator('#guided-sample-pdf').setInputFiles({
      name: 'meridian-sample.pdf',
      mimeType: 'application/pdf',
      buffer: samplePdf1,
    });
    await page.getByRole('button', { name: 'Analyze example PDF' }).click();
    await page.getByText('meridian-sample.pdf', { exact: true }).waitFor();
    await page.getByLabel('Sample value for Company Name').waitFor();
    assert.equal(await page.getByLabel('Sample value for Company Name').inputValue(), 'Solis Precision Components');
    assert.equal(await page.getByLabel('Sample value for Reference Code').inputValue(), 'SPC-2026-104');
    assert.equal(await page.getByLabel('Sample value for Inquiry Notes').inputValue(), 'Quarterly calibration inquiry');
    await snap(page, 'demo1-step3-sample-pdf');

    await page.getByRole('button', { name: /Save sample values & continue/i }).click();
    await page.getByRole('heading', { name: '4. Demonstrate how to fill the application' }).waitFor();

    // Live Guided Browser Recording via real ByoaRecorder!
    await page.getByLabel('Record type name').fill('Prospect');
    await page.getByLabel('Starting page path').fill('/records/new');
    await page.getByRole('checkbox', { name: /I am authorized to demonstrate this form/i }).check();
    await page.getByRole('button', { name: 'Start guided demonstration' }).click();
    await page.getByText(/Recording active/i).waitFor();

    // Perform real form demonstration inside the live operator Chromium window
    const liveOpPage = app.byoaSessions.getLiveSession(profile.id, 'operator')!.page;
    await liveOpPage.fill('#company_name', 'Solis Precision Components');
    await liveOpPage.dispatchEvent('#company_name', 'change');
    await liveOpPage.fill('#ref_code', 'SPC-2026-104');
    await liveOpPage.dispatchEvent('#ref_code', 'change');
    await liveOpPage.fill('#notes', 'Quarterly calibration inquiry');
    await liveOpPage.dispatchEvent('#notes', 'change');
    await liveOpPage.click('#save-record'); // Automatically intercepted and held by ByoaRecorder!
    await page.waitForTimeout(400);

    await page.getByRole('button', { name: 'Finish demonstration' }).click();
    await page.getByText(/Demonstration captured/i).waitFor();
    await snap(page, 'demo1-step4-recorded');

    // Step 5: Review (zero manual JSON/selectors!)
    await page.getByRole('button', { name: /Continue to Review/i }).click();
    await page.getByRole('heading', { name: '5. Review your automation' }).waitFor();
    await page.getByLabel('Workflow name').fill('Meridian Prospect Onboarding');
    await snap(page, 'demo1-step5-review');

    // Step 6: Test & Publish
    await page.getByRole('button', { name: /Save & continue to Test/i }).click();
    await page.getByRole('heading', { name: '6. Test your automation safely' }).waitFor();
    await page.getByRole('button', { name: 'Test automation' }).click();
    await page.getByText('Test passed — draft preparation verified').waitFor({ timeout: 15000 });
    await snap(page, 'demo1-step6-test-passed');

    await page.getByRole('checkbox', { name: /I reviewed the verified dry-run values/i }).check();
    await page.getByRole('button', { name: /Publish version 1 & continue/i }).click();
    await page.getByRole('heading', { name: '7. Activate your automation' }).waitFor();
    await snap(page, 'demo1-step7-activate');

    // Run published workflow on a fresh synthetic PDF to prepare a fresh record!
    await page.getByRole('button', { name: /Run workflow now/i }).click();
    const freshPdf1 = await makeSyntheticPdf([
      'PROSPECT ONBOARDING BRIEF',
      'Company Name: Orion Acoustic Systems',
      'Reference Code: OAS-2026-209',
      'Inquiry Notes: New vendor onboarding',
    ]);
    await page.locator('input[type="file"][accept*="pdf"]').setInputFiles({
      name: 'orion-onboarding.pdf',
      mimeType: 'application/pdf',
      buffer: freshPdf1,
    });
    await page.getByRole('button', { name: 'Extract with AI' }).click();
    await page.getByRole('button', { name: 'Confirm workflow inputs' }).waitFor({ timeout: 12000 });
    await page.getByRole('button', { name: 'Confirm workflow inputs' }).click();
    const startPrepBtn = page.locator('.doc-ext-actions button[type="button"].btn-primary');
    await startPrepBtn.waitFor({ timeout: 10000 });
    await startPrepBtn.click();
    await page.getByText(/Prepared/i).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(800);
    await snap(page, 'demo1-fresh-record-prepared');
    assert.equal(target.postAttempts(), 0, 'Demo 1 must never forward unauthorized POST writes');
    assert.equal(target.recordsCount(), 1, 'Seed count must remain 1');

    summary.demos = {
      ...(summary.demos as object),
      demo1: {
        status: 'passed',
        target: 'Meridian Prospect Portal (qualified local BYOA)',
        liveRecordingUsed: true,
        manualJsonOrSelectorsEntered: 0,
        unauthorizedWrites: target.postAttempts(),
        screenshots: [
          'demo1-step1-task-proposal.png',
          'demo1-step2-connected-app.png',
          'demo1-step3-sample-pdf.png',
          'demo1-step4-recorded.png',
          'demo1-step5-review.png',
          'demo1-step6-test-passed.png',
          'demo1-step7-activate.png',
          'demo1-fresh-record-prepared.png',
        ],
      },
    };

    // =========================================================================
    // DEMO 2 — Reuse Existing Qualified App & Explicit Ambiguity Refusal
    // =========================================================================
    await page.getByRole('button', { name: 'Workflows' }).click();
    await page.getByRole('button', { name: 'Create workflow', exact: true }).click();
    await page
      .getByLabel('Describe your task in plain English')
      .fill('Process partner referral PDFs into Meridian Prospect Portal.');
    await page.getByRole('button', { name: 'Plan workflow' }).click();
    await page.getByRole('button', { name: /Create guided draft & continue/i }).click();

    // Step 2: Reuses already-connected Meridian Prospect Portal (0 re-auth, 0 re-registration!)
    await page.getByRole('heading', { name: '2. Connect destination application' }).waitFor();
    await page.getByText('Connected', { exact: true }).first().waitFor();
    await page.getByRole('button', { name: /Continue to Example PDF/i }).click();

    // Step 3: Upload PDF where Company Name and Reference Code share identical value "APEX-770"
    const ambiguousPdf = await makeSyntheticPdf([
      'PARTNER REFERRAL BRIEF',
      'Company Name: APEX-770',
      'Reference Code: APEX-770',
      'Inquiry Notes: Priority channel partner',
    ]);
    await page.locator('#guided-sample-pdf').setInputFiles({
      name: 'partner-ambiguous.pdf',
      mimeType: 'application/pdf',
      buffer: ambiguousPdf,
    });
    await page.getByRole('button', { name: 'Analyze example PDF' }).click();
    await page.getByText('partner-ambiguous.pdf', { exact: true }).waitFor();
    await page.getByRole('button', { name: /Save sample values & continue/i }).click();

    // Step 4: Live recording enters colliding value "APEX-770" -> FormPilot REFUSES to guess silently!
    await page.getByLabel('Record type name').fill('Partner Referral');
    await page.getByLabel('Starting page path').fill('/records/new');
    await page.getByRole('checkbox', { name: /I am authorized to demonstrate this form/i }).check();
    await page.getByRole('button', { name: 'Start guided demonstration' }).click();
    await page.getByText(/Recording active/i).waitFor();

    await liveOpPage.fill('#company_name', 'APEX-770');
    await liveOpPage.dispatchEvent('#company_name', 'change');
    await liveOpPage.fill('#ref_code', 'APEX-770');
    await liveOpPage.dispatchEvent('#ref_code', 'change');
    await liveOpPage.fill('#notes', 'Priority channel partner');
    await liveOpPage.dispatchEvent('#notes', 'change');
    await liveOpPage.click('#save-record');
    await page.waitForTimeout(400);

    await page.getByRole('button', { name: 'Finish demonstration' }).click();
    await page.getByRole('heading', { name: 'Questions to confirm before continuing' }).waitFor();
    const needsChoiceCount = await page.getByText('Needs your choice', { exact: true }).count();
    assert.equal(needsChoiceCount, 2, 'Expected explicit refusal & clarification for both colliding controls');
    await snap(page, 'demo2-ambiguity-refusal');

    // Resolve both ambiguous controls via one-click business choices
    await page.getByRole('button', { name: /Use Company Name \(APEX-770\)/i }).first().click();
    await page.getByText('Binding updated on the workflow draft.').waitFor();
    await page.getByRole('button', { name: /Use Reference Code \(APEX-770\)/i }).first().click();
    await page.waitForTimeout(300);
    assert.equal(await page.getByText('Needs your choice', { exact: true }).count(), 0);
    await snap(page, 'demo2-ambiguity-resolved');

    summary.demos = {
      ...(summary.demos as object),
      demo2: {
        status: 'passed',
        reusedExistingQualifiedApp: true,
        reSignInRequired: false,
        clarificationsShown: needsChoiceCount,
        silentAmbiguousAcceptances: 0,
        screenshots: ['demo2-ambiguity-refusal.png', 'demo2-ambiguity-resolved.png'],
      },
    };

    // =========================================================================
    // DEMO 3 & DEMO 4 — Beginner Investigation (B1 + Injected B2 + Damage Inspector)
    //                    -> Direct Transition to Guided Recovery & Disposable Replay
    // =========================================================================
    // Seed an authored published workflow revision with a failed run AND a cohort with Damage Inspector cases
    const seeded = seedRecoveryFixture(app.store, app.library, 'extraction');
    const wfEntry = app.library.get(seeded.run.workflowRef!.id);
    // Add a verified prior control run on the same published workflow revision so Guided Recovery offers reusable control!
    const priorControlRun = transaction(app.store.db, () => {
      const priorInputs = {
        supplier: 'north ridge supply',
        invoiceNumber: 'NR-007',
        invoiceDate: '2026-11-18',
        currency: 'MYR',
        total: '16.25',
      };
      const r = app.store.insertAuthored(
        {
          workflow: seeded.run.authored!.workflow,
          definitionHash: seeded.run.authored!.definitionHash,
          inputs: priorInputs,
          dryRun: false,
        },
        { fields: priorInputs },
      );
      app.store.db
        .prepare("UPDATE runs SET status='verified-record',data=json_set(data,'$.status','verified-record','$.recordId','INV-PRIOR-100') WHERE id=?")
        .run(r.id);
      return app.store.get(r.id);
    });
    assert.ok(priorControlRun.id);

    await page.goto(app.origin, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Investigations' }).click();
    await page.getByLabel('Execution to inspect').selectOption(seeded.run.id);
    await page
      .getByLabel('Your question')
      .fill('Why did this invoice fail and did any other invoices have the same problem?');
    await page.getByRole('button', { name: 'Check scope & options' }).click();
    await page.getByRole('heading', { name: 'Authorized investigation scope' }).waitFor();

    // Keep the suggested shared workflow-version scope so Damage Inspector inspects the cohort, and choose Injected B2!
    const scopeRadios = page.locator('input[name="guided-scope-choice"]');
    if ((await scopeRadios.count()) > 0) {
      await scopeRadios.first().check();
    }
    await page.locator('input[name="guided-mode"][value="B2"]').check();
    await snap(page, 'demo3-scope-and-clarification');

    await page.getByRole('button', { name: 'Run guided investigation' }).click();
    await page.getByRole('heading', { name: 'What happened' }).waitFor();
    await page.getByText('complete', { exact: true }).waitFor();
    await page.getByText(/Offline injected interpretation/i).waitFor();
    await page.getByRole('heading', { name: 'What is known' }).waitFor();
    await page.getByRole('heading', { name: 'What remains uncertain' }).waitFor();
    await page.getByRole('heading', { name: 'Affected business records' }).waitFor();
    await page.getByRole('heading', { name: 'Recommended next steps' }).waitFor();
    await snap(page, 'demo3-investigation-report-b1-b2');

    // Also capture Light theme + Tablet (768x1024) responsive evidence for Demo 3
    await page.getByRole('button', { name: /Switch to light mode/i }).click();
    await snap(page, 'demo3-investigation-light-desktop');
    await page.setViewportSize({ width: 768, height: 1024 });
    await snap(page, 'demo3-investigation-light-tablet');
    await page.getByRole('button', { name: /Open navigation/i }).click();
    await page.getByRole('button', { name: /Switch to dark mode/i }).click();
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1440, height: 900 });

    summary.demos = {
      ...(summary.demos as object),
      demo3: {
        status: 'passed',
        authoredWorkflowId: wfEntry.id,
        authoredWorkflowVersion: wfEntry.latest,
        anchorRunId: seeded.run.id,
        mode: 'B2 (offline injected interpretation — 0 live Gemini calls)',
        damageInspectorDisplayed: true,
        screenshots: [
          'demo3-scope-and-clarification.png',
          'demo3-investigation-report-b1-b2.png',
          'demo3-investigation-light-desktop.png',
          'demo3-investigation-light-tablet.png',
        ],
      },
    };

    // DEMO 4 — Direct transition into Guided Recovery & Disposable Replay via real React UI!
    await page.getByRole('button', { name: 'Open Guided Recovery' }).click();
    await page.getByRole('heading', { name: /Guided Recovery & Disposable Replay/i }).waitFor();

    // Configure fix using business controls (uncheck "Convert to lowercase" on Supplier Name) — ZERO JSON pasting!
    const lowercaseBox = page.getByRole('checkbox', { name: /Convert to lowercase/i });
    assert.equal(await lowercaseBox.isChecked(), true);
    await lowercaseBox.uncheck();
    await page.getByRole('button', { name: /Validate & preview Before \/ After/i }).click();
    await page.getByRole('heading', { name: /Before \/ After preview/i }).waitFor();
    await snap(page, 'demo4-recovery-before-after');

    // Supply / confirm expectations across all 5 replay scenarios via UI controls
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
    await page.getByRole('heading', { name: /Replay validation · Completed/i }).waitFor();
    await page.getByText('All proposed scenarios passed', { exact: true }).waitFor();
    await snap(page, 'demo4-disposable-replay-results');

    // Verify zero side effects on workflow library!
    assert.equal(app.library.get(wfEntry.id).latest, 1, 'Disposable replay must never auto-publish a new version');
    assert.equal(app.library.get(wfEntry.id).draft, undefined, 'Disposable replay must never mutate workflow drafts');

    summary.demos = {
      ...(summary.demos as object),
      demo4: {
        status: 'passed',
        correctionType: 'extraction-normalization',
        jsonPasted: false,
        allProposedScenariosPassed: true,
        workflowPublishedVersionUnchanged: app.library.get(wfEntry.id).latest,
        screenshots: ['demo4-recovery-before-after.png', 'demo4-disposable-replay-results.png'],
      },
    };

    // =========================================================================
    // DEMO 5 — Guided <-> Advanced Round-Trip Interoperability
    // =========================================================================
    await page.getByRole('button', { name: 'Workflows' }).click();
    await page.getByRole('button', { name: 'Create workflow', exact: true }).click();
    await page.getByRole('button', { name: /Process supplier invoices/i }).click();
    await page.getByRole('button', { name: 'Plan workflow' }).click();
    await page.getByRole('button', { name: /Create guided draft & continue/i }).click();
    await page.getByRole('heading', { name: '2. Connect destination application' }).waitFor();

    // Switch to Advanced editor -> verify real shared draft & add Advanced-only settings
    await page.getByRole('button', { name: 'Switch to Advanced mode' }).click();
    await page.getByRole('heading', { name: 'Semantic field contracts' }).waitFor();
    await page.getByLabel('Semantic forbidden total').fill('Tax Amount, Subtotal, Custom Retention Fee');
    await page.getByLabel('Character limit 2').fill('36');
    await page.getByRole('button', { name: 'Save draft' }).click();
    await page.getByText('Draft saved.').waitFor();
    await snap(page, 'demo5-advanced-editor-override');

    // Return to Guided mode -> verify read-only Advanced override indicator & edit a business field in Step 5
    await page.getByRole('button', { name: 'Switch to Guided mode' }).click();
    await page.getByTestId('advanced-overrides-indicator').waitFor();
    await page.getByRole('navigation', { name: 'Guided workflow steps' }).getByRole('button', { name: /Review/i }).click();
    await page.getByRole('heading', { name: '5. Review your automation' }).waitFor();
    await page.getByLabel('Workflow name').fill('AP Invoices (Edited in Guided)');
    await page.getByLabel('Review label for supplier').fill('Vendor Organization');
    await page.getByRole('button', { name: 'Save review changes' }).click();
    await page.getByText(/Advanced settings preserved/i).first().waitFor();
    await snap(page, 'demo5-guided-preserves-advanced');

    // Tablet responsive capture of Guided Builder in Dark mode
    await page.setViewportSize({ width: 768, height: 1024 });
    await snap(page, 'demo5-guided-tablet-dark');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Switch back to Advanced mode -> verify BOTH Guided business edit applied AND Advanced-only settings survived!
    await page.getByRole('button', { name: 'Switch to Advanced mode' }).click();
    await page.getByRole('heading', { name: 'Semantic field contracts' }).waitFor();
    const survivedForbidden = await page.getByLabel('Semantic forbidden total').inputValue();
    const survivedCharLimit = await page.getByLabel('Character limit 2').inputValue();
    assert.match(survivedForbidden, /Custom Retention Fee/);
    assert.equal(survivedCharLimit, '36');
    await snap(page, 'demo5-advanced-roundtrip-verified');

    // Verify the persisted SQLite workflow entry has both Guided & Advanced changes intact
    const allEntries: LibraryEntry[] = app.library.list();
    const demo5Entry = allEntries.find(e => e.draft?.name === 'AP Invoices (Edited in Guided)');
    assert.ok(demo5Entry?.draft);
    assert.equal(demo5Entry.draft.fields.find(f => f.key === 'supplier')?.label, 'Vendor Organization');
    assert.equal(demo5Entry.draft.fields.find(f => f.key === 'invoiceNumber')?.maxLength, 36);
    assert.ok(
      demo5Entry.draft.semanticPolicy?.fields
        .find(f => f.fieldKey === 'total')
        ?.forbiddenConcepts?.includes('Custom Retention Fee'),
    );

    summary.demos = {
      ...(summary.demos as object),
      demo5: {
        status: 'passed',
        guidedEditsApplied: { name: 'AP Invoices (Edited in Guided)', supplierLabel: 'Vendor Organization' },
        advancedOnlySettingsPreserved: {
          invoiceNumberMaxLength: 36,
          totalForbiddenConcepts: survivedForbidden,
        },
        screenshots: [
          'demo5-advanced-editor-override.png',
          'demo5-guided-preserves-advanced.png',
          'demo5-guided-tablet-dark.png',
          'demo5-advanced-roundtrip-verified.png',
        ],
      },
    };

    assert.equal(app.meter.report().total, 0, 'Demo suite must make ZERO live Gemini API requests');
    summary.liveGeminiCalls = app.meter.report().total;
    await writeFile(join(EVIDENCE_DIR, 'demo-summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await browser?.close();
    await app.close();
    await target.close();
    await rm(dir, { recursive: true, force: true });
  }
}

await main();
