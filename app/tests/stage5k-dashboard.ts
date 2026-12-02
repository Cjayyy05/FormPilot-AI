import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { openBrowser } from '../../prototype/browser.ts';
import { inspectPdfDocument } from '../src/extraction.ts';
import type { Adviser } from '../src/gemini.ts';
import { LocalMailServer } from '../src/local-mail-server.ts';
import { buildMimeEmail } from '../src/mail-mime.ts';
import { SmtpClient } from '../src/mail-smtp.ts';
import { startApplication } from '../src/server.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const EVIDENCE_DIR = join(ROOT, 'evidence', 'stage5k', 'offline-acceptance');
const RUN_DIR = join(ROOT, 'var', 'stage5k-ui-acceptance');

async function makePdf(lines: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  let y = 780;
  for (const line of lines) {
    page.drawText(`${line} |`, { x: 50, y, size: 12, font });
    y -= 22;
  }
  return Buffer.from(await doc.save());
}

function parseTagged(text: string) {
  const read = (key: string) => new RegExp(`${key}:\\s*([^|]+)`).exec(text)?.[1]?.trim() ?? null;
  return {
    supplier: read('SUPPLIER'),
    invoiceNumber: read('INVNO'),
    invoiceDate: read('INVDATE'),
    currency: read('CURR'),
    total: read('TOTAL'),
  };
}

const mockAdviser: Adviser = {
  extract: async (_runId, bytes) => {
    const inspected = await inspectPdfDocument(bytes, 5);
    const text = inspected.pageTexts.join(' ');
    if (text.includes('MISSING_REF')) {
      return { supplier: 'Syarikat Missing Ref Bhd', invoiceNumber: null, invoiceDate: '2026-11-20', currency: 'MYR', total: '350.00' };
    }
    return parseTagged(text);
  },
  recommend: async (_runId, input) => {
    const folio = input.candidates.find(c => /bill issuer folio/i.test(c.label) || /bill issuer folio/i.test(c.name));
    if (folio) {
      return { outcome: 'mapping', mappings: [{ field: 'invoiceNumber', candidateId: folio.id }], dismissalId: null, reason: 'Injected recovery match.' };
    }
    return { outcome: 'ambiguous', mappings: [], dismissalId: null, reason: 'Abstain' };
  },
};

await rm(RUN_DIR, { recursive: true, force: true });
await mkdir(EVIDENCE_DIR, { recursive: true });
await mkdir(join(RUN_DIR, 'batch-pdfs'), { recursive: true });
await mkdir(join(RUN_DIR, 'scheduled-folder'), { recursive: true });

const mailServer = new LocalMailServer({
  dbPath: join(RUN_DIR, 'local-mail.sqlite'),
  username: 'fp-ui-mail',
  password: 'ui-mail-password-5k',
});
const { smtpPort, imapPort } = await mailServer.start(0, 0);

const app = await startApplication({
  dataDir: join(RUN_DIR, 'app-data'),
  adviser: mockAdviser,
  testLedger: join(RUN_DIR, 'ledger.sqlite'),
  minFileStableAgeMs: 0,
  workerIntervalMs: 180,
});

const browser = await openBrowser();
const summary: Record<string, unknown> = { startedAt: new Date().toISOString(), erpRecordCount: 0, overflowChecks: [] };

try {
  // Prepare 9 batch files (we will remove 1 in UI before starting -> 8 processed)
  const batchFiles: { name: string; bytes: Buffer }[] = [
    { name: '01-meranti.pdf', bytes: await makePdf(['SUPPLIER: Meranti Components Bhd', 'INVNO: UI-B-001', 'INVDATE: 2026-11-10', 'CURR: MYR', 'TOTAL: 1120.50']) },
    { name: '02-kinta.pdf', bytes: await makePdf(['SUPPLIER: Kinta Logistics Bhd', 'INVNO: UI-B-002', 'INVDATE: 2026-11-11', 'CURR: MYR', 'TOTAL: 845.00']) },
    { name: '03-sungai.pdf', bytes: await makePdf(['SUPPLIER: Sungai Optics Bhd', 'INVNO: UI-B-003', 'INVDATE: 2026-11-12', 'CURR: USD', 'TOTAL: 310.25']) },
    { name: '04-beringin.pdf', bytes: await makePdf(['SUPPLIER: Beringin Precision Bhd', 'INVNO: UI-B-004', 'INVDATE: 2026-11-13', 'CURR: SGD', 'TOTAL: 990.00']) },
    { name: '05-duplicate-meranti.pdf', bytes: Buffer.alloc(0) }, // filled below with copy of 01
    { name: '06-missing-ref.pdf', bytes: await makePdf(['MISSING_REF', 'Syarikat Missing Ref Bhd']) },
    { name: '07-corrupt.pdf', bytes: Buffer.from('Not a valid PDF file') },
    { name: '08-titiwangsa.pdf', bytes: await makePdf(['SUPPLIER: Titiwangsa Supplies Bhd', 'INVNO: UI-B-005', 'INVDATE: 2026-11-14', 'CURR: MYR', 'TOTAL: 2050.00']) },
    { name: '09-remove-me.pdf', bytes: await makePdf(['SUPPLIER: Removed File Bhd', 'INVNO: UI-B-REM', 'INVDATE: 2026-11-14', 'CURR: MYR', 'TOTAL: 10.00']) },
  ];
  batchFiles[4]!.bytes = batchFiles[0]!.bytes;
  const batchPaths: string[] = [];
  for (const f of batchFiles) {
    const p = join(RUN_DIR, 'batch-pdfs', f.name);
    await writeFile(p, f.bytes);
    batchPaths.push(p);
  }

  // Prepare scheduled folder PDF
  const schedPdf = await makePdf(['SUPPLIER: Scheduled Penang Mfg Bhd', 'INVNO: UI-SCH-001', 'INVDATE: 2026-11-28', 'CURR: MYR', 'TOTAL: 1640.00']);
  await writeFile(join(RUN_DIR, 'scheduled-folder', 'scheduled-invoice-001.pdf'), schedPdf);

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(app.origin, { waitUntil: 'networkidle' });

  // 1. BATCHES UI: upload 9 files, remove 09-remove-me.pdf, start 8-doc mixed batch
  await page.getByRole('button', { name: 'Batches', exact: true }).click();
  await page.getByRole('heading', { name: 'Batches', exact: true }).waitFor();
  await page.locator('#batch-name').fill('Stage 5K Offline Mixed Batch');
  await page.locator('#batch-pdf-input').setInputFiles(batchPaths);
  await page.getByRole('button', { name: 'Remove 09-remove-me.pdf' }).click();
  await page.getByRole('button', { name: 'Start batch (8)', exact: true }).click();

  await page.getByRole('heading', { name: 'Stage 5K Offline Mixed Batch' }).waitFor({ timeout: 20_000 });
  await app.queue.waitForIdle(45_000);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(EVIDENCE_DIR, '01-batch-detail-dark.png'), fullPage: true });

  // 2. AUTOMATIONS — EMAIL TRIGGERS UI
  await page.getByRole('button', { name: 'Automations', exact: true }).click();
  await page.getByRole('heading', { name: 'Automations', exact: true }).waitFor();
  await page.locator('#mail-name').fill('Isolated Local Mail Lab');
  await page.locator('#mail-host').fill('127.0.0.1');
  await page.locator('#mail-port').fill(String(imapPort));
  await page.locator('#mail-user').fill('fp-ui-mail');
  await page.locator('#mail-pass').fill('ui-mail-password-5k');
  await page.getByRole('button', { name: 'Save mailbox connection', exact: true }).click();
  await page.getByText('Isolated Local Mail Lab').first().waitFor({ timeout: 10_000 });

  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await page.getByText(/Connected to Isolated Local Mail Lab/i).waitFor({ timeout: 10_000 });

  // Add Email Trigger Rule
  await page.locator('#rule-name').fill('Vendor PDF Trigger');
  await page.locator('#rule-sender').fill('@vendor.invalid');
  await page.locator('#rule-subject').fill('Invoice');
  await page.getByRole('button', { name: 'Save trigger rule', exact: true }).click();
  await page.getByText('Vendor PDF Trigger').first().waitFor({ timeout: 10_000 });

  // Initialize cursor with first Poll now
  await page.getByRole('button', { name: 'Poll now', exact: true }).click();
  await page.getByText(/Initialized baseline cursor/i).waitFor({ timeout: 10_000 });

  // Send actual emails over TCP SMTP!
  const smtp = new SmtpClient({ host: '127.0.0.1', port: smtpPort, security: 'local-plain', isLocalTest: true });
  const emailPdf = await makePdf(['SUPPLIER: Email Triggered Sdn Bhd', 'INVNO: UI-MAIL-001', 'INVDATE: 2026-11-27', 'CURR: MYR', 'TOTAL: 925.00']);
  await smtp.sendRaw({
    from: 'billing@vendor.invalid',
    to: 'intake@formpilot.local',
    raw: buildMimeEmail({
      from: 'billing@vendor.invalid',
      to: 'intake@formpilot.local',
      subject: 'Invoice UI-MAIL-001 from Vendor',
      text: 'Attached synthetic invoice PDF.',
      attachments: [
        { filename: 'email-invoice-001.pdf', contentType: 'application/pdf', bytes: emailPdf },
        { filename: 'readme.txt', contentType: 'text/plain', bytes: Buffer.from('unsupported text attachment') },
      ],
    }),
  });
  await smtp.sendRaw({
    from: 'news@other.invalid',
    to: 'intake@formpilot.local',
    raw: buildMimeEmail({
      from: 'news@other.invalid',
      to: 'intake@formpilot.local',
      subject: 'Newsletter',
      text: 'Non-matching message',
    }),
  });

  await page.getByRole('button', { name: 'Poll now', exact: true }).click();
  await page.getByText(/1 enqueued/i).waitFor({ timeout: 10_000 });
  await app.queue.waitForIdle(20_000);
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(EVIDENCE_DIR, '02-automations-email-dark.png'), fullPage: true });

  // 3. AUTOMATIONS — SCHEDULES UI (authorized folder + real wall-clock firing!)
  await page.getByRole('tab', { name: /Schedules/i }).click();
  await page.locator('#folder-name').fill('Authorized Scheduled Folder');
  await page.locator('#folder-path').fill(join(RUN_DIR, 'scheduled-folder'));
  await page.getByRole('button', { name: 'Authorize folder', exact: true }).click();
  await page.getByText('Authorized Scheduled Folder').first().waitFor({ timeout: 10_000 });

  await page.locator('#sched-name').fill('Hourly KL Folder Scan');
  const folderId = app.scheduler.listFolders()[0]!.id;
  await page.locator('#sched-source-id').selectOption(folderId);
  await page.getByRole('button', { name: 'Save schedule', exact: true }).click();
  await page.getByText('Hourly KL Folder Scan').first().waitFor({ timeout: 10_000 });

  // Set next_run_at to 700ms in the future so the real background scheduler fires automatically!
  const schedId = app.scheduler.listSchedules()[0]!.id;
  app.store.db.prepare('UPDATE schedules SET next_run_at=? WHERE id=?').run(new Date(Date.now() + 700).toISOString(), schedId);
  await page.waitForTimeout(3000);
  await app.queue.waitForIdle(20_000);
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(EVIDENCE_DIR, '03-automations-schedules-dark.png'), fullPage: true });

  // 4. AUTOMATIONS — NOTIFICATIONS & LOCAL SMTP TEST
  await page.getByRole('tab', { name: /Notifications & safeguards/i }).click();
  await page.locator('#smtp-port').fill(String(smtpPort));
  await page.locator('#smtp-user').fill('fp-ui-mail');
  await page.locator('#smtp-pass').fill('ui-mail-password-5k');
  const emailToggle = page.getByLabel('Enable SMTP notification delivery');
  if (!(await emailToggle.isChecked())) await emailToggle.check();
  await page.getByRole('button', { name: 'Save notification settings', exact: true }).click();
  await page.getByText('Notification settings saved.').waitFor({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Send local test email', exact: true }).click();
  await page.getByText(/sent-local/i).waitFor({ timeout: 10_000 });
  await page.screenshot({ path: join(EVIDENCE_DIR, '04-automations-notifications-dark.png'), fullPage: true });

  // 5. CENTRALIZED APPROVAL INBOX UI (verifies all 3 sources: Batch upload, Email trigger, Scheduled!)
  await page.getByRole('button', { name: /Approvals/i }).first().click();
  await page.getByRole('heading', { name: 'Approval inbox', exact: true }).waitFor();
  await page.waitForTimeout(1000);
  const inboxText = await page.locator('main').innerText();
  assert.ok(inboxText.includes('Batch upload'), 'Approval inbox must show Batch upload source.');
  assert.ok(inboxText.includes('Email trigger'), 'Approval inbox must show Email trigger source.');
  assert.ok(inboxText.includes('Scheduled'), 'Approval inbox must show Scheduled source.');

  // Expand source PDF preview on first item
  await page.getByRole('button', { name: 'Inspect source PDF' }).first().click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(EVIDENCE_DIR, '05-approvals-inbox-dark.png'), fullPage: true });

  // Open Notification Center popover in dark mode
  await page.getByRole('button', { name: /Notifications \(/i }).click();
  await page.getByRole('dialog', { name: 'Notification center' }).waitFor();
  await page.screenshot({ path: join(EVIDENCE_DIR, '06-notifications-popover-dark.png') });
  await page.getByRole('button', { name: 'Mark all read', exact: true }).click();
  await page.keyboard.press('Escape');

  // Switch to light mode and capture Approvals Inbox
  await page.getByRole('button', { name: /Switch to light mode/i }).click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(EVIDENCE_DIR, '07-approvals-inbox-light.png'), fullPage: true });

  // Responsive overflow audit at 1440px, 960px, and 720px across Batches, Automations, Approvals
  const overflowChecks: { route: string; width: number; scrollWidth: number; innerWidth: number; ok: boolean }[] = [];
  for (const width of [1440, 960, 720]) {
    await page.setViewportSize({ width, height: 900 });
    for (const navLabel of ['Approvals', 'Batches', 'Automations']) {
      if (width <= 1024) {
        const openNav = page.getByRole('button', { name: 'Open navigation' });
        if (await openNav.isVisible()) await openNav.click();
      }
      await page.getByRole('button', { name: new RegExp(`^${navLabel}`, 'i') }).first().click();
      await page.waitForTimeout(400);
      const dims = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      overflowChecks.push({ route: navLabel, width, ...dims, ok: dims.scrollWidth <= dims.innerWidth + 2 });
    }
  }
  await page.setViewportSize({ width: 720, height: 900 });
  if (await page.getByRole('button', { name: 'Open navigation' }).isVisible()) {
    await page.getByRole('button', { name: 'Open navigation' }).click();
  }
  await page.getByRole('button', { name: /^Approvals/i }).first().click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(EVIDENCE_DIR, '08-approvals-narrow-720-light.png'), fullPage: true });

  for (const check of overflowChecks) {
    assert.equal(check.ok, true, `Horizontal overflow detected on ${check.route} at ${check.width}px (${check.scrollWidth} > ${check.innerWidth})`);
  }

  // Confirm ZERO unauthorized submissions occurred!
  assert.equal(app.erpRecordCount(), 0);
  summary.erpRecordCount = app.erpRecordCount();
  summary.overflowChecks = overflowChecks;
  summary.inboxCounts = app.queue.getApprovalInbox().counts;
  summary.queueSummary = app.queue.getQueueSummary();
  summary.mailNotificationsDelivered = mailServer.listMessages('Notifications').length;
  summary.completedAt = new Date().toISOString();

  await writeFile(join(EVIDENCE_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('PASS: Stage 5K browser dashboard acceptance & screenshot inspection completed cleanly.');
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await browser.close();
  await app.close();
  await mailServer.close();
}
