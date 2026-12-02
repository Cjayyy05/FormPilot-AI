import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openBrowser } from '../../../prototype/browser.ts';
import { createInvestigationGemini } from '../../src/investigation-gemini.ts';
import type { InvestigationPorts, Investigations } from '../../src/investigation.ts';
import { digest } from '../../src/invoice.ts';
import { startApplication } from '../../src/server.ts';
import { call } from '../driver.ts';
import { loadScenarios, proofEvidence, seedScenario, type Scenario } from './fixtures.ts';
import { allocation, ProofLedger } from './ledger.ts';
import { model, proofProject } from './provider-metadata.ts';

const checkout = resolve(import.meta.dirname, '../../..');
const runtime = resolve(checkout, 'var/live-investigation-proof');
const approvalPath = resolve(runtime, 'owner-approval.json');
const manifestPath = resolve(proofEvidence, 'manifest.json');
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
type Mode = 'B1' | 'B2' | 'B3';
type Case = ReturnType<Investigations['get']>;

function verifyFreeze() {
  const { implementation, files } = JSON.parse(readFileSync(manifestPath, 'utf8')) as { implementation: string; files: Record<string, string> };
  if (git('branch', '--show-current') !== 'codex/formpilot-investigation-attended-byoa' || !/^[a-f0-9]{40}$/.test(implementation)) {
    throw new Error('The focused proof requires its reviewed branch and implementation.');
  }
  git('merge-base', '--is-ancestor', implementation, 'HEAD');
  if (git('diff', implementation, '--name-only', '--', 'app/src', 'app/tests/live-investigation', 'package-lock.json', 'app/package-lock.json')) {
    throw new Error('The frozen source files changed.');
  }
  for (const [file, hash] of Object.entries(files)) {
    if (!/^(app\/|evidence\/live-investigation-proof\/)[\w./-]+$/.test(file) || file.includes('..') || sha(resolve(checkout, file)) !== hash) {
      throw new Error('A frozen artifact differs from the manifest.');
    }
  }
  return sha(manifestPath);
}

function authorization(manifest: string) {
  if (!existsSync(approvalPath)) return false;
  try {
    const { exactModel, manifestSha256, maxAttempts, maxEstimatedUsd, paidTierConfirmed, quotaReviewed, expiresAt } =
      JSON.parse(readFileSync(approvalPath, 'utf8'));
    return exactModel === model && manifestSha256 === manifest && maxAttempts === 30 && maxEstimatedUsd === 0.36 &&
      paidTierConfirmed === true && quotaReviewed === true && Date.now() < Date.parse(expiresAt) &&
      Date.parse(expiresAt) <= Date.parse(allocation.pricingExpires);
  } catch { return false; }
}

async function arm(scenario: Scenario, mode: Mode, output: string, ledger?: ProofLedger, authorized = () => false, capture = false) {
  const dataDir = mkdtempSync(resolve(output, `${scenario.id}-${mode}-`));
  const paused = async () => { throw new Error('The focused proof cannot use document-extraction or locator advisers.'); };
  const proof: NonNullable<InvestigationPorts['proof']> = {
    allows(input, allowRead) {
      return input.mode === mode && input.runId === seed.anchor.id && input.request === scenario.incident &&
        digest(input.dependency ?? null) === digest(seed.dependency) && (allowRead === undefined || allowRead === scenario.read);
    },
    audit(entry) { ledger?.audit(scenario.id, entry.kind, entry); },
  };
  let seed: Awaited<ReturnType<typeof seedScenario>>;
  let inner;
  if (mode !== 'B1') {
    const project = proofProject();
    if (!authorized() || !ledger || !project.key) throw new Error('The model proof requires the separately confirmed approval and existing project.');
    inner = ledger.adviser(scenario.id, mode, createInvestigationGemini({ ...allocation, key: project.key, authorized }), authorized);
  }
  const app = await startApplication({ offline: true, preparationOnly: true, disableBackgroundTimers: true, dataDir,
    snipeDirectory: resolve(dataDir, 'no-real-snipe'), espoDirectory: resolve(dataDir, 'no-real-espo'),
    adviser: { extract: paused, recommend: paused }, testLedger: resolve(dataDir, 'paused-execution-ledger.sqlite'),
    investigationProof: { proof, adviser: inner, authorizesLive: authorized,
      read: (...args) => seed.ports.read(...args), intended: run => seed.ports.intended(run) } });
  try {
    seed = await seedScenario(app.store, app.library, scenario);
    ledger?.claim(scenario.id, mode);
    const snapshot = () => digest(['runs', 'workflow_versions', 'queue_jobs', 'asset_submissions'].map(table =>
      app.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
    const before = snapshot();
    const input = { runId: seed.anchor.id, mode, request: scenario.incident, dependency: seed.dependency };
    const browser = capture ? await openBrowser() : undefined;
    try {
      let caseId: string;
      let page;
      if (browser) {
        page = await browser.newPage({ viewport: { width: 1400, height: 920 } });
        await page.goto(`${app.origin}/?run=${seed.anchor.id}`);
        await page.getByRole('button', { name: 'Investigate', exact: true }).click();
        await page.getByLabel('Investigation mode').selectOption(mode);
        await page.getByLabel('Investigation request').fill(scenario.incident);
        const scope = await call<{ dependencies: typeof seed.dependency[] }>(app.origin, `/api/runs/${seed.anchor.id}/investigation-scope`);
        const index = scope.data.dependencies.findIndex(item => digest(item) === digest(seed.dependency));
        if (index < 0) throw new Error('The reviewed dependency is unavailable in the dashboard.');
        await page.getByLabel('Suspected dependency').selectOption(String(index));
        await page.getByRole('button', { name: 'Review scope' }).click();
        if (scenario.read) await page.getByLabel(/Allow up to/).check();
        await page.screenshot({ path: resolve(dataDir, 'reviewed-scope.png') });
        const started = page.waitForResponse(response => /\/api\/investigations\/[^/]+\/start$/.test(response.url()));
        await page.getByRole('button', { name: 'Start investigation' }).click();
        const result = await started;
        if (result.status() !== 202) throw new Error('The approved dashboard start failed.');
        caseId = (await result.json() as Case).id;
      } else {
        const create = await call<Case>(app.origin, '/api/investigations', 'POST', input);
        if (create.status !== 201) throw new Error(`The reviewed case could not be created (${create.status}).`);
        caseId = create.data.id;
        if ((await call(app.origin, `/api/investigations/${caseId}/start`, 'POST', { allowRead: scenario.read })).status !== 202) {
          throw new Error('The approved case did not start.');
        }
      }
      let result = app.investigations.get(caseId);
      while (result.state === 'running') { await delay(150); result = app.investigations.get(caseId); }
      const unchanged = before === snapshot() && app.erpRecordCount() === 0 && app.meter.report().total === 0;
      const first = { scenario: scenario.id, mode, runs: seed.runs, definition: seed.draft, unchanged, result };
      writeFileSync(resolve(dataDir, 'first-result.json'), JSON.stringify(first, null, 2), { flag: 'wx' });
      ledger?.finish(scenario.id, mode, result.state);
      if (!unchanged) throw new Error('Unexpected state change during proof.');
      if (page) {
        await page.getByRole('status').filter({ hasText: new RegExp(`^${result.state}$`) }).waitFor();
        const activity = page.getByText('Tool activity', { exact: true });
        if (await activity.count()) await activity.click();
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        await page.screenshot({ path: resolve(dataDir, 'investigation-report.png'), fullPage: true });
      }
      return { scenario: scenario.id, mode, state: result.state, attempts: result.attempts.length, failure: result.proofFailure, dataDir };
    } finally { await browser?.close(); }
  } finally { await app.close(); }
}

async function main() {
  const scenarios = loadScenarios();
  mkdirSync(runtime, { recursive: true });
  if (process.argv.includes('--offline')) {
    const output = mkdtempSync(resolve(runtime, 'preflight-'));
    for (const scenario of scenarios) console.log(JSON.stringify(await arm(scenario, 'B1', output)));
    return;
  }
  if (process.argv.includes('--init-ledger')) {
    const ledger = new ProofLedger(resolve(runtime, 'request-ledger.sqlite'));
    try { console.log(JSON.stringify({ attempts: ledger.db.prepare('SELECT COUNT(*) AS attempts FROM proof_attempts').get()?.attempts })); }
    finally { ledger.db.close(); }
    return;
  }
  const manifest = verifyFreeze();
  const authorized = () => authorization(manifest);
  if (!authorized()) throw new Error('Blocked pending explicit confirmation of the model, paid tier, quota and US$0.36 worst-case spend.');
  const output = resolve(runtime, 'primary');
  mkdirSync(output, { recursive: true });
  const ledger = new ProofLedger(resolve(runtime, 'request-ledger.sqlite'));
  const order: readonly Mode[][] = [['B1', 'B2', 'B3'], ['B3', 'B1', 'B2'], ['B2', 'B3', 'B1'], ['B1', 'B3', 'B2'], ['B3', 'B2', 'B1']];
  try {
    for (const [i, scenario] of scenarios.entries()) for (const mode of order[i]!) {
      const result = await arm(scenario, mode, output, ledger, authorized, scenario.id === 'glasswing-inventory-cohort' && mode === 'B3');
      console.log(JSON.stringify(result));
      if (ledger.db.prepare("SELECT 1 FROM proof_attempts WHERE state IN ('uncertain','overrun','reserved')").get()) {
        throw new Error('Proof stopped with uncertain or over-limit usage. First outcomes were retained.');
      }
      if (result.failure && ['invalid-model-response', 'invalid-evidence-claim', 'transport-or-policy-stop'].includes(result.failure)) {
        throw new Error('Proof stopped at the model or evidence boundary. The first outcome was retained.');
      }
    }
  } finally {
    writeFileSync(resolve(output, `ledger-summary-${Date.now()}.json`), JSON.stringify({
      arms: ledger.db.prepare('SELECT * FROM proof_arms ORDER BY rowid').all(),
      attempts: ledger.db.prepare('SELECT * FROM proof_attempts ORDER BY rowid').all(),
      audit: ledger.db.prepare('SELECT * FROM proof_tool_audit ORDER BY seq').all(),
    }, null, 2));
    ledger.db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try { await main(); }
  catch (error) { console.error(error instanceof Error ? error.message : 'The proof did not complete.'); process.exitCode = 1; }
}
