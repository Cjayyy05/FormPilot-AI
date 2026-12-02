import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { openBrowser } from '../../../prototype/browser.ts';
import { startApplication } from '../../../app/src/server.ts';

const checkout = resolve(import.meta.dirname, '../../..');
const root = join(checkout, 'var', 'live-investigation-b3-qualification');
const arm = join(root, 'primary', 'bramble-lock-currency-conflict-B3-kdymRg');
const { result } = JSON.parse(await readFile(join(arm, 'first-result.json'), 'utf8'));
const originalPath = join(arm, 'formpilot.sqlite');
const hash = async () => createHash('sha256').update(await readFile(originalPath)).digest('hex');
const firstHash = await hash();
const destination = await mkdtemp(join(root, 'offline-reopened-b3-'));
const source = new DatabaseSync(originalPath, { readOnly: true });
try {
  await backup(source, join(destination, 'formpilot.sqlite'));
} finally {
  source.close();
}

const app = await startApplication({
  dataDir: destination,
  offline: true,
  preparationOnly: true,
  disableBackgroundTimers: true,
  snipeDirectory: join(destination, 'snipe-disabled'),
  espoDirectory: join(destination, 'espo-disabled'),
});
try {
  const browser = await openBrowser();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === app.origin && route.request().method() === 'GET' ? route.continue() : route.abort());
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(app.origin + '/?run=' + result.input.runId);
    await page.getByRole('button', { name: 'Investigate', exact: true }).click();
    await page.getByRole('button', { name: /B3 · failed/ }).click();
    await page.getByText(result.error, { exact: true }).waitFor();
    await page.getByText(/2 \/ 6 model attempts/).waitFor();
    const toolActivity = page.getByText('Tool activity', { exact: true });
    if (await toolActivity.count()) await toolActivity.click();
    assert.deepEqual(errors, []);
    assert.equal(app.erpRecordCount(), 0);
    assert.equal(app.meter.report().total, 0);
    await page.evaluate(() => window.scrollTo(0, 0));
    const shot = join(destination, 'offline-reopened-live-b3-bramble-lock.png');
    await page.screenshot({ path: shot, fullPage: true, animations: 'disabled' });
    const trackedShot = join(import.meta.dirname, 'offline-reopened-live-b3-bramble-lock.png');
    await copyFile(shot, trackedShot);
    console.log(JSON.stringify({
      caseId: result.id,
      state: result.state,
      source: result.source,
      toolCount: result.counts.tools,
      attempts: result.attempts.length,
      error: result.error,
      modelRequestsDuringCapture: 0,
      applicationErrors: errors.length,
      screenshot: trackedShot,
    }));
  } finally {
    await browser.close();
  }
} finally {
  await app.close();
}
assert.equal(await hash(), firstHash, 'original arm database unchanged after capture');
console.log(JSON.stringify({ originalDbSha256: firstHash, unchanged: true }));
