import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openBrowser } from '../../prototype/browser.ts';
import { startApplication } from '../src/server.ts';
import { seedRecoveryFixture } from './investigation-replay-fixtures.ts';

async function checkNoHorizontalOverflow(page: import('playwright').Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 2,
    `Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  );
}

test('Beginner UX: empty/error/success states, keyboard navigation, and desktop/tablet dark+light responsive checks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-beginner-a11y-'));
  const app = await startApplication({ dataDir: dir, offline: true, disableBackgroundTimers: true });
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;

  try {
    browser = await openBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    await page.goto(app.origin, { waitUntil: 'networkidle' });

    // 1. Guided Investigation empty state (before any runs exist)
    await page.getByRole('button', { name: 'Investigations' }).click();
    await page.getByText(/No executions have been recorded yet/i).waitFor();
    await checkNoHorizontalOverflow(page, 'Guided Investigation empty (1440 dark)');

    // Keyboard ArrowRight / ArrowLeft on Investigations Guided/Advanced tablist
    const guidedTab = page.getByRole('tab', { name: 'Guided' });
    await guidedTab.focus();
    await page.keyboard.press('ArrowRight');
    const advTab = page.getByRole('tab', { name: 'Advanced' });
    assert.equal(await advTab.getAttribute('aria-selected'), 'true');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await guidedTab.getAttribute('aria-selected'), 'true');

    // 2. Guided Workflow Builder: error/unsupported state, template aria-pressed, keyboard stepper arrows, desktop & tablet in dark + light
    await page.getByRole('button', { name: 'Workflows' }).click();
    await page.getByRole('button', { name: 'Create workflow', exact: true }).click();
    await page.getByRole('heading', { name: '1. Describe what you want to automate' }).waitFor();

    // Unsupported task refusal state
    await page.getByLabel('Describe your task in plain English').fill('Delete all invoices and bypass human approval');
    await page.getByRole('button', { name: 'Plan workflow' }).click();
    await page.getByText('Unsupported operation').waitFor();

    // Switch to supported template and verify aria-pressed
    const tplBtn = page.getByRole('button', { name: /Process supplier invoices/i });
    await page.getByLabel('Describe your task in plain English').fill('');
    await tplBtn.click();
    assert.equal(await tplBtn.getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: 'Plan workflow' }).click();
    await page.getByText('Supported task').waitFor();
    await page.getByRole('button', { name: /Create guided draft & continue/i }).click();
    await page.getByRole('heading', { name: '2. Connect destination application' }).waitFor();

    // Keyboard ArrowRight / ArrowLeft on 7-step horizontal stepper
    const step2Btn = page.getByRole('navigation', { name: 'Guided workflow steps' }).getByRole('button', { name: /Connect app/i });
    await step2Btn.focus();
    await page.keyboard.press('ArrowRight');
    await page.getByRole('heading', { name: '3. Upload an example synthetic PDF' }).waitFor();
    await page.keyboard.press('ArrowLeft');
    await page.getByRole('heading', { name: '2. Connect destination application' }).waitFor();

    // Responsive check on desktop dark, desktop light, tablet light, tablet dark
    await checkNoHorizontalOverflow(page, 'Guided Builder (1440 dark)');
    await page.getByRole('button', { name: /Switch to light mode/i }).click();
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'light');
    await checkNoHorizontalOverflow(page, 'Guided Builder (1440 light)');

    await page.setViewportSize({ width: 768, height: 1024 });
    await checkNoHorizontalOverflow(page, 'Guided Builder (768 light)');
    await page.getByRole('button', { name: /Open navigation/i }).click();
    await page.getByRole('button', { name: /Switch to dark mode/i }).click();
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'dark');
    await checkNoHorizontalOverflow(page, 'Guided Builder (768 dark)');

    // 3. Seed an authored published workflow revision with a failed run and drive GuidedInvestigationView + GuidedRecoveryPanel in real UI!
    const seeded = seedRecoveryFixture(app.store, app.library, 'extraction');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.origin, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Investigations' }).click();

    // Select seeded authored failed run
    await page.getByLabel('Execution to inspect').selectOption(seeded.run.id);
    await page.getByRole('button', { name: 'Check scope & options' }).click();
    await page.getByRole('heading', { name: 'Authorized investigation scope' }).waitFor();
    await page.getByRole('button', { name: 'Run guided investigation' }).click();
    await page.getByRole('heading', { name: 'What happened' }).waitFor();
    await page.getByText('complete', { exact: true }).waitFor();

    // Verify previous-investigation re-selection bug fix: Ask another question -> click previous case again
    await page.getByRole('button', { name: 'Ask another question' }).click();
    await page.getByRole('heading', { name: 'Ask about an execution' }).waitFor();
    await page.getByRole('region', { name: 'Previous investigations' }).getByRole('button').first().click();
    await page.getByRole('heading', { name: 'What happened' }).waitFor();

    // Verify computed surface background token on Guided Investigation cards (not transparent)
    await page.getByRole('button', { name: 'Open Guided Recovery' }).click();
    await page.getByRole('heading', { name: /Guided Recovery & Disposable Replay/i }).waitFor();

    // Uncheck Lowercase formatting rule on Supplier via real UI checkbox, then validate & preview Before / After
    const lowercaseCheckbox = page.getByRole('checkbox', { name: /Convert to lowercase/i });
    assert.equal(await lowercaseCheckbox.isChecked(), true);
    await lowercaseCheckbox.uncheck();
    await page.getByRole('button', { name: /Validate & preview Before \/ After/i }).click();
    await page.getByRole('heading', { name: /Before \/ After preview/i }).waitFor();

    // Verify CSS token fix: preview card background is resolved (not rgba(0,0,0,0))
    const previewBg = await page.locator('.guided-preview-card').evaluate(el => getComputedStyle(el).backgroundColor);
    assert.notEqual(previewBg, 'rgba(0, 0, 0, 0)', 'Expected resolved surface-elevated background on .guided-preview-card');

    // Verify React <details> collapse bug fix: open non-original scenario ('control'), edit select inside it, and verify it STAYS open!
    const controlDetails = page.locator('details.guided-scenario-card').nth(1);
    await controlDetails.locator('summary').click();
    assert.equal(await controlDetails.evaluate(el => (el as HTMLDetailsElement).open), true);
    await controlDetails.getByLabel('Expected outcome').selectOption('prepared');
    assert.equal(
      await controlDetails.evaluate(el => (el as HTMLDetailsElement).open),
      true,
      'Non-original scenario <details> collapsed when editing Expected outcome!',
    );

    // Confirm incomplete validation check before setting all expectations
    await page.getByRole('button', { name: 'Check replay readiness' }).click();
    await page.getByText('Validation incomplete:', { exact: true }).waitFor();

    // Complete all 5 scenarios via real UI controls
    const originalDetails = page.locator('details.guided-scenario-card').nth(0);
    await originalDetails.getByLabel('Expected outcome').selectOption('prepared');

    for (const idx of [2, 3, 4]) {
      const det = page.locator('details.guided-scenario-card').nth(idx);
      await det.locator('summary').click();
      await det.getByLabel('Expected outcome').selectOption('stopped');
      assert.equal(await det.evaluate(el => (el as HTMLDetailsElement).open), true);
    }

    // Check readiness -> Ready -> Authorize -> Run disposable replay!
    await page.getByRole('button', { name: 'Check replay readiness' }).click();
    await page.getByText(/Ready for disposable replay/i).waitFor();
    await page.getByRole('checkbox', { name: /Authorize one disposable in-memory replay/i }).check();
    await page.getByRole('button', { name: 'Run disposable replay' }).click();
    await page.getByRole('heading', { name: /Replay validation · Completed/i }).waitFor();
    await page.getByText('All proposed scenarios passed', { exact: true }).waitFor();

    // Verify all 4 replay sections and responsive layout on tablet + light theme
    await page.getByRole('heading', { name: '1. System-generated suggestions' }).waitFor();
    await page.getByRole('heading', { name: /2\. Human-confirmed expected outcomes/i }).waitFor();
    await page.getByRole('heading', { name: /3\. Independently supplied expectations/i }).waitFor();
    await page.getByRole('heading', { name: '4. Actual disposable replay results' }).waitFor();
    await checkNoHorizontalOverflow(page, 'Guided Investigation + Recovery (1440 dark)');

    await page.setViewportSize({ width: 768, height: 1024 });
    await checkNoHorizontalOverflow(page, 'Guided Investigation + Recovery (768 dark)');
    await page.getByRole('button', { name: /Open navigation/i }).click();
    await page.getByRole('button', { name: /Switch to light mode/i }).click();
    await page.keyboard.press('Escape');
    await checkNoHorizontalOverflow(page, 'Guided Investigation + Recovery (768 light)');

    // Verify zero live AI calls and zero published mutations
    assert.equal(app.meter.report().total, 0);
    assert.equal(app.library.get(seeded.run.workflowRef!.id).latest, 1);
  } finally {
    await browser?.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
