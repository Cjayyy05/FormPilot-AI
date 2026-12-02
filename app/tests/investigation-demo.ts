import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openBrowser } from '../../prototype/browser.ts';
import { startApplication } from '../src/server.ts';
import { makeInvestigationFixture } from './investigation-fixture.ts';
import { seedRecoveryFixture } from './investigation-replay-fixtures.ts';

const dir = await mkdtemp(join(tmpdir(), 'formpilot-investigation-demo-'));
const fixture = makeInvestigationFixture();
const unusedAdviser = async (): Promise<never> => { throw new Error('The investigation demo does not call extraction or locator recovery.'); };
const app = await startApplication({ dataDir: dir, offline: true, preparationOnly: true,
  adviser: { extract: unusedAdviser, recommend: unusedAdviser },
  testLedger: join(dir, 'paused-demo.sqlite'), investigationFixture: fixture.ports, disableBackgroundTimers: true });
try {
  const { runs } = fixture.seed(app.store, app.library);
  const deepLink = `${app.origin}/?run=${runs.wrong!.id}`;
  const custom = process.argv.includes('--custom') ? seedRecoveryFixture(app.store, app.library,
    process.argv.includes('--semantic') ? 'semantic' : 'extraction') : undefined;
  const customLink = custom && `${app.origin}/?run=${custom.run.id}`;
  if (process.argv.includes('--capture')) {
    const output = resolve(process.env.FORMPILOT_INVESTIGATION_SCREENSHOTS ?? 'var/consolidated-verification');
    await mkdir(output, { recursive: true });
    const browser = await openBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      if (custom && customLink) {
        await page.goto(customLink);
        await page.getByRole('button', { name: 'Investigate', exact: true }).click();
        await page.getByRole('button', { name: 'Review scope' }).click();
        await page.getByRole('button', { name: 'Start investigation' }).click();
        await page.getByText('Validate an extraction or semantic revision', { exact: true }).click();
        await page.getByLabel('Exact proposed change (JSON)').fill(JSON.stringify(custom.change, null, 2));
        await page.getByRole('button', { name: 'Validate revision' }).click();
        await page.getByText('Run custom synthetic scenarios', { exact: true }).click();
        await page.getByLabel('Synthetic scenarios (JSON)').fill(JSON.stringify(custom.suite.scenarios));
        await page.getByLabel('Expected outcomes by scenario ID (JSON)').fill(JSON.stringify(custom.suite.oracle));
        await page.getByRole('button', { name: 'Run custom replay' }).click();
        await page.getByText('original-invoice · Original failed · Proposed passed').waitFor();
        await page.getByText('prior-invoice · Original passed · Proposed passed').waitFor();
        assert.equal(await page.getByText(/Proposed passed/).count(), 5);
        const mode = process.argv.includes('--semantic') ? 'semantic' : 'extraction';
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const resetScroll = () => page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          window.scrollTo({ top: 0, behavior: 'instant' });
        });
        await resetScroll();
        await page.screenshot({ path: join(output, `${mode}-replay-dark.png`), fullPage: true });
        await page.getByRole('button', { name: 'Switch to light mode' }).click();
        await page.setViewportSize({ width: 390, height: 844 });
        await resetScroll();
        await page.waitForFunction(() => document.querySelector('#primary-sidebar')!.getBoundingClientRect().right <= 0);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: join(output, `${mode}-replay-light-mobile.png`), fullPage: true, animations: 'disabled' });
        assert.deepEqual(errors, []);
        assert.equal(app.erpRecordCount(), 0);
        assert.equal(app.meter.report().total, 0);
        console.log(`Offline dashboard verified ${mode} revision, custom replay, five outcomes and both color modes.`);
      } else {
        await page.goto(deepLink);
      await page.getByRole('button', { name: 'Investigate', exact: true }).click();
      await page.getByLabel('Investigation mode').selectOption('B3');
      await page.getByLabel('Investigation request').fill('Inspect a shared supplier mapping and compare the stored invoices.');
      await page.getByLabel('Suspected dependency').selectOption({ label: 'Mapping · supplier v1' });
      await page.getByRole('button', { name: 'Review scope' }).click();
      await page.getByLabel(/Allow up to/).check();
      await page.screenshot({ path: join(output, 'investigation-scope-dark.png') });
      await page.getByRole('button', { name: 'Start investigation' }).click();
      await page.getByRole('heading', { name: 'Damage Inspector' }).waitFor();
      await page.getByText('5 identified records · 2 current matches · 2 current discrepancies · 1 without complete current evidence').waitFor();
      await page.getByRole('button', { name: 'Run disposable replay' }).click();
      await page.getByText('Original invoice · Original failed · Proposed passed').waitFor();
      await page.getByText('Tool activity', { exact: true }).click();
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: join(output, 'investigation-report-dark.png'), fullPage: true });
      await page.getByRole('button', { name: 'Switch to light mode' }).click();
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setViewportSize({ width: 480, height: 844 });
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        window.scrollTo(0, 0);
      });
      await page.getByRole('button', { name: 'Open navigation' }).waitFor();
      await page.waitForFunction(() => document.querySelector('#primary-sidebar')!.getBoundingClientRect().right <= 0);
      await page.screenshot({ path: join(output, 'investigation-report-light-mobile.png'), fullPage: true, animations: 'disabled' });
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
      assert.equal(app.meter.db.prepare('SELECT count(*) AS total FROM requests').get()?.total, 0);
      console.log('Offline dashboard verified scope review, B3 tool activity, damage counts, replay and light/mobile layout.');
      }
    } finally { await browser.close(); }
  } else {
    console.log(`Open ${deepLink}. Choose Investigate and select Mapping · supplier v1. Press Ctrl+C to stop.`);
    if (custom && customLink) {
      console.log(`Custom replay execution: ${customLink}`);
      for (const [name, data] of Object.entries({ change: custom.change, scenarios: custom.suite.scenarios, oracle: custom.suite.oracle })) {
        const path = join(dir, `${name}.json`);
        await writeFile(path, JSON.stringify(data, null, 2));
        console.log(`${name}: ${path}`);
      }
    }
    await new Promise<void>(resolve => process.once('SIGINT', () => resolve()));
  }
} finally {
  await app.close();
  fixture.target.close();
  await rm(dir, { recursive: true, force: true });
}
