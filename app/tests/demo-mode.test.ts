import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { openBrowser } from '../../prototype/browser.ts';
import type { Editor } from '../src/invoice.ts';
import { startApplication } from '../src/server.ts';
import { layouts } from '../src/store.ts';
import { awaitRun, pdfFixture, root } from './driver.ts';

const baseInvoice: Editor = {
  supplier: 'Meranti Test Supplies',
  invoiceNumber: 'DEMO-UI-01',
  invoiceDate: '2026-11-28',
  currency: 'MYR',
  total: '1250.00',
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

test('Demo Mode separates normal operation from test controls and protects active runs', { timeout: 120_000 }, async () => {
  await mkdir(join(root, 'var'), { recursive: true });
  const dir = await mkdtemp(join(root, 'var', 'demo-mode-ui-'));

  let invoiceCounter = 0;
  let recoveryGate: ReturnType<typeof deferred<void>> | undefined;
  let recoveryReached: ReturnType<typeof deferred<void>> | undefined;

  const app = await startApplication({
    dataDir: dir,
    testLedger: join(dir, 'test-ledger.sqlite'),
    signingKey: randomBytes(32),
    adviser: {
      extract: async () => {
        invoiceCounter += 1;
        return { ...baseInvoice, invoiceNumber: `DEMO-UI-0${invoiceCounter}` };
      },
      recommend: async (_id, input) => {
        if (recoveryReached) recoveryReached.resolve();
        if (recoveryGate) await recoveryGate.promise;
        const folio = input.candidates.find(c => /folio/i.test(c.label) || /folio/i.test(c.name));
        if (folio) {
          return {
            outcome: 'mapping',
            dismissalId: null,
            reason: 'Matched renamed invoice reference field',
            mappings: [{ field: 'invoiceNumber', candidateId: folio.id }],
          };
        }
        return { outcome: 'ambiguous', dismissalId: null, reason: 'No clear candidate', mappings: [] };
      },
    },
  });

  const browser = await openBrowser();
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', msg => {
    if (msg.type() === 'error' && !msg.location().url.endsWith('/favicon.ico')) {
      consoleErrors.push(msg.text());
    }
  });
  page.on('response', res => {
    if (res.status() >= 400 && !res.url().endsWith('/favicon.ico')) {
      failedRequests.push(`${res.status()} ${res.url()}`);
    }
  });

  const pdf = await pdfFixture(baseInvoice);

  async function uploadAndPrepareReady(filename: string) {
    await page.getByRole('button', { name: 'New invoice' }).first().click();
    await page.getByLabel('Invoice PDF').setInputFiles({
      name: filename,
      mimeType: 'application/pdf',
      buffer: pdf,
    });
    const upload = page.waitForResponse(
      res => res.url() === `${app.origin}/api/runs` && res.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Extract invoice', exact: true }).click();
    const res = await upload;
    assert.equal(res.status(), 202);
    const { id } = (await res.json()) as { id: string };
    await awaitRun(app.origin, id, 'extraction-review');
    await page.getByRole('button', { name: 'Save reviewed invoice', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Save reviewed invoice', exact: true }).click();
    await awaitRun(app.origin, id, 'ready');
    await page.getByRole('button', { name: 'Start browser automation', exact: true }).waitFor();
    return id;
  }

  try {
    await page.goto(app.origin);

    // 1. Demo Mode is disabled by default & target ERP clearly identified as simulated
    const toggle = page.locator('#demo-mode-toggle');
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('role'), 'switch');
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await toggle.isDisabled(), false);

    const sidebarText = await page.locator('#primary-sidebar').innerText();
    assert.match(sidebarText, /Simulated ERP/i);
    assert.match(sidebarText, /Local simulation/i);

    // 2. Normal mode hides layout/mode selectors and defaults to Standard invoice entry + AI-assisted
    const normalRunId = await uploadAndPrepareReady('01-normal-mode.pdf');
    assert.equal(await page.locator('#layout').count(), 0, 'ERP test layout must be hidden in normal mode');
    assert.equal(await page.locator('#mode').count(), 0, 'Automation mode must be hidden in normal mode');

    const targetNoticeText = await page.locator('.target-notice').innerText();
    assert.match(targetNoticeText, /Local Simulated ERP/i);
    assert.match(targetNoticeText, /not a live company ERP/i);
    assert.match(targetNoticeText, /Standard invoice entry/i);
    assert.match(targetNoticeText, /AI-assisted/i);

    await page.getByRole('button', { name: 'Start browser automation', exact: true }).click();
    const normalDone = await awaitRun(app.origin, normalRunId, 'awaiting-approval');
    assert.equal(normalDone.run.layout, 'normal');
    assert.equal(normalDone.run.mode, 'hybrid');
    assert.equal(normalDone.run.cache, true);

    // 3. Demo Mode exposes all 9 layouts & both automation modes, and disabling resets to normal defaults
    const resetRunId = await uploadAndPrepareReady('02-toggle-reset.pdf');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');

    await page.locator('#layout').waitFor();
    await page.locator('#mode').waitFor();

    const optionValues = await page.locator('#layout option').evaluateAll(opts =>
      opts.map(opt => (opt as HTMLOptionElement).value),
    );
    assert.deepEqual(optionValues, [...layouts]);
    assert.equal(optionValues.length, 9);

    const modeValues = await page.locator('#mode option').evaluateAll(opts =>
      opts.map(opt => (opt as HTMLOptionElement).value),
    );
    assert.deepEqual(modeValues, ['hybrid', 'baseline']);

    // Select non-default Demo Mode options, then disable Demo Mode before starting
    await page.locator('#layout').selectOption('renamed');
    await page.locator('#mode').selectOption('baseline');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await page.locator('#layout').count(), 0);
    assert.equal(await page.locator('#mode').count(), 0);

    await page.getByRole('button', { name: 'Start browser automation', exact: true }).click();
    const resetDone = await awaitRun(app.origin, resetRunId, 'awaiting-approval');
    assert.equal(resetDone.run.layout, 'normal', 'Disabling Demo Mode must enforce Standard invoice entry');
    assert.equal(resetDone.run.mode, 'hybrid', 'Disabling Demo Mode must enforce AI-assisted mode');

    // 4. Demo Mode preserves non-default layout & conventional baseline functionality
    const baselineRunId = await uploadAndPrepareReady('03-demo-baseline.pdf');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    await page.locator('#layout').selectOption('popup-known');
    await page.locator('#mode').selectOption('baseline');
    await page.getByRole('button', { name: 'Start browser automation', exact: true }).click();
    const baselineDone = await awaitRun(app.origin, baselineRunId, 'awaiting-approval');
    assert.equal(baselineDone.run.layout, 'popup-known');
    assert.equal(baselineDone.run.mode, 'baseline');
    assert.equal(baselineDone.run.cache, false);

    // 5. Switching modes is locked while an execution is active and cannot alter it
    const activeRunId = await uploadAndPrepareReady('04-active-lock.pdf');
    await page.locator('#layout').selectOption('renamed');
    await page.locator('#mode').selectOption('hybrid');

    recoveryGate = deferred<void>();
    recoveryReached = deferred<void>();
    await page.getByRole('button', { name: 'Start browser automation', exact: true }).click();
    await recoveryReached.promise;

    // Wait for UI polling to reflect the active recovering/automating state
    await page.waitForFunction(() => {
      const btn = document.getElementById('demo-mode-toggle') as HTMLButtonElement | null;
      return !!btn && btn.disabled;
    });
    assert.equal(await toggle.isDisabled(), true, 'Demo Mode toggle must be locked during active execution');
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');

    // Release mock adviser and confirm active run finishes with its originally launched config
    recoveryGate.resolve();
    const activeDone = await awaitRun(app.origin, activeRunId, 'awaiting-approval');
    assert.equal(activeDone.run.layout, 'renamed');
    assert.equal(activeDone.run.mode, 'hybrid');
    assert.ok(activeDone.events.some(e => e.kind === 'recovery-validated'));

    // Toggle unlocks once execution settles
    await page.waitForFunction(() => {
      const btn = document.getElementById('demo-mode-toggle') as HTMLButtonElement | null;
      return !!btn && !btn.disabled;
    });
    assert.equal(await toggle.isDisabled(), false);

    // 6. Verify dark & light themes and 760px side-by-side width have zero horizontal overflow
    for (const width of [1366, 760]) {
      await page.setViewportSize({ width, height: 768 });
      for (const themeSwitch of [false, true]) {
        if (themeSwitch) {
          if (width === 760) {
            await page.getByRole('button', { name: 'Open navigation' }).click();
          }
          await page.locator('.theme-toggle-btn').click();
          if (width === 760) {
            await page.keyboard.press('Escape');
          }
        }
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        assert.equal(overflow, false, `No horizontal overflow at ${width}px (themeSwitch=${themeSwitch})`);
      }
    }

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(failedRequests, []);
  } finally {
    await browser.close().catch(() => {});
    await app.close().catch(() => {});
  }
});
