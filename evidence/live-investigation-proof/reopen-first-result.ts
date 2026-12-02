import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { openBrowser } from '../../prototype/browser.ts';
import { startApplication } from '../../app/src/server.ts';

const root = resolve('var/live-investigation-proof');
const arm = join(root, 'primary', 'foxtail-date-stop-B2-SliCeW');
const { result } = JSON.parse(await readFile(join(arm, 'first-result.json'), 'utf8'));
const originalPath = join(arm, 'formpilot.sqlite');
const hash = async () => createHash('sha256').update(await readFile(originalPath)).digest('hex');
const firstHash = await hash();
const destination = await mkdtemp(join(root, 'offline-reopened-b2-'));
const source = new DatabaseSync(originalPath, { readOnly: true });
try {
  await backup(source, join(destination, 'formpilot.sqlite'));
} finally {
  source.close();
}
const app = await startApplication({
  dataDir: destination, offline: true, preparationOnly: true, disableBackgroundTimers: true,
  snipeDirectory: join(destination, 'snipe-disabled'), espoDirectory: join(destination, 'espo-disabled'),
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
    await page.getByRole('button', { name: /B2 · failed/ }).click();
    await page.getByText('B2 · Gemini interpretation (live)', { exact: true }).waitFor();
    await page.getByText(result.error, { exact: true }).waitFor();
    await page.getByText(/1 \/ 2 model attempts/).waitFor();
    assert.equal(await page.getByText(/Gemini selected|Gemini assessment/).count(), 0);
    assert.deepEqual(errors, []);
    assert.equal(app.erpRecordCount(), 0);
    assert.equal(app.meter.report().total, 0);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(destination, 'offline-reopened-live-b2-failure.png'), fullPage: true, animations: 'disabled' });
    console.log(JSON.stringify({ caseId: result.id, state: result.state, source: result.source, error: result.error, modelRequestsDuringCapture: 0, applicationErrors: errors.length }));
  } finally {
    await browser.close();
  }
} finally {
  await app.close();
}
assert.equal(await hash(), firstHash, 'original arm database unchanged after capture');
console.log('Original arm database SHA-256 unchanged.');
console.log(join(destination, 'offline-reopened-live-b2-failure.png'));
