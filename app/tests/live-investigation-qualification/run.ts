import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInvestigationGemini } from '../../src/investigation-gemini.ts';
import type { InvestigationAdviser, InvestigationPorts, Investigations } from '../../src/investigation.ts';
import { digest } from '../../src/invoice.ts';
import { startApplication } from '../../src/server.ts';
import { allocation, ProofLedger } from '../live-investigation/ledger.ts';
import { proofProject } from '../live-investigation/provider-metadata.ts';
import { qualificationEvidence, qualificationIds, seedQualification, type QualificationId } from './fixtures.ts';

export const qualificationBudget = { ...allocation, maxRequests: 12, maxCost: 150_000_000, modeTotals: { B2: 2, B3: 10 } };
export const qualificationRuntime = resolve(import.meta.dirname, '../../../var/live-investigation-qualification');
const checkout = resolve(import.meta.dirname, '../../..');
type Mode = 'B1' | 'B2' | 'B3';
type Result = ReturnType<Investigations['get']>;
export type FirstOutcome = { scenario: QualificationId; mode: Mode; result: Result; unchanged: boolean;
  definition: Awaited<ReturnType<typeof seedQualification>>['draft'] };

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const writeFirst = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });

export function verifyQualificationFreeze() {
  const path = resolve(qualificationEvidence, 'manifest.json');
  const { candidate, files } = JSON.parse(readFileSync(path, 'utf8')) as { candidate: string; files: Record<string, string> };
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  if (git('branch', '--show-current') !== 'codex/formpilot-investigation-attended-byoa' || !/^[a-f0-9]{40}$/.test(candidate)) {
    throw new Error('Qualification requires its reviewed candidate and branch.');
  }
  git('merge-base', '--is-ancestor', candidate, 'HEAD');
  if (git('diff', candidate, '--name-only', '--', 'app', 'prototype', 'package-lock.json')) throw new Error('Frozen runtime differs from the candidate.');
  if (Object.keys(files).length === 0 || !files['evidence/live-investigation-qualification/oracles.json']) {
    throw new Error('The qualification manifest is incomplete.');
  }
  for (const [file, expected] of Object.entries(files)) {
    if (!/^(app\/|evidence\/live-investigation-qualification\/)[\w./-]+$/.test(file) || file.includes('..') || sha(resolve(checkout, file)) !== expected) {
      throw new Error('A qualification artifact differs from the frozen manifest.');
    }
  }
  return { candidate, sha256: sha(path) };
}

function approved(freeze: ReturnType<typeof verifyQualificationFreeze>, credentialSha256: string) {
  try {
    const value = JSON.parse(readFileSync(resolve(qualificationRuntime, 'owner-approval.json'), 'utf8'));
    return value.candidate === freeze.candidate && value.manifestSha256 === freeze.sha256 &&
      value.model === qualificationBudget.model && value.inference === 'Standard' && value.thinking === 'LOW' &&
      value.maxAttempts === 12 && value.b2 === 2 && value.b3 === 10 && value.maxEstimatedUsd === 0.15 &&
      value.credentialSha256 === credentialSha256 &&
      value.projectAndQuotaVerified === true && value.standardPriceVerified === true &&
      Date.now() < Date.parse(value.expiresAt) && Date.parse(value.expiresAt) <= Date.parse(qualificationBudget.pricingExpires);
  } catch { return false; }
}

export type Dispatch = { ledger: ProofLedger; adviser: InvestigationAdviser; authorized: () => boolean };

export async function runQualificationArm(scenario: QualificationId, mode: Mode, output: string, dispatch?: Dispatch) {
  if (!qualificationIds.includes(scenario) || (mode !== 'B1' && !dispatch)) throw new Error('Qualification arm is not authorized.');
  const dataDir = mkdtempSync(resolve(output, `${scenario}-${mode}-`));
  const paused = async () => { throw new Error('Other model calls are disabled in qualification.'); };
  let seed: Awaited<ReturnType<typeof seedQualification>>;
  const proof: NonNullable<InvestigationPorts['proof']> = {
    allows: (input, read) => input.mode === mode && input.runId === seed.anchor.id && input.request === seed.incident &&
      digest(input.dependency ?? null) === digest(seed.dependency) && read !== true,
    audit: entry => dispatch?.ledger.audit(scenario, entry.kind, entry),
  };
  const scopedAdviser = mode !== 'B1' && dispatch ?
    dispatch.ledger.adviser(scenario, mode, dispatch.adviser, dispatch.authorized) : undefined;
  const app = await startApplication({ offline: true, preparationOnly: true, disableBackgroundTimers: true, dataDir,
    snipeDirectory: resolve(dataDir, 'disabled-snipe'), espoDirectory: resolve(dataDir, 'disabled-espo'),
    testLedger: resolve(dataDir, 'paused-execution-ledger.sqlite'), adviser: { extract: paused, recommend: paused },
    investigationProof: { proof, adviser: scopedAdviser, intended: run => seed.ports.intended(run),
      authorizesLive: dispatch?.authorized } });
  try {
    seed = await seedQualification(app.store, app.library, scenario);
    dispatch?.ledger.claim(scenario, mode);
    const snapshot = () => digest(['runs', 'workflow_versions', 'queue_jobs', 'asset_submissions'].map(table =>
      app.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
    const before = snapshot();
    const created = app.investigations.create({ runId: seed.anchor.id, mode, request: seed.incident, dependency: seed.dependency });
    let result = app.investigations.start(created.id, false);
    while (result.state === 'running') {
      await delay(25);
      result = app.investigations.get(created.id);
    }
    const first: FirstOutcome = { scenario, mode, result, definition: seed.draft,
      unchanged: before === snapshot() && app.erpRecordCount() === 0 && app.meter.report().total === 0 && result.counts.readers === 0 };
    writeFirst(resolve(dataDir, 'first-result.json'), first);
    dispatch?.ledger.finish(scenario, mode, result.state);
    return first;
  } finally { await app.close(); }
}

const isolatedFailures = new Set(['invalid-model-response', 'invalid-evidence-claim', 'recovery-validation', 'model-allowance', 'case-allowance']);
export function qualificationMayContinue(first: Pick<FirstOutcome, 'result' | 'unchanged'>, ledger: ProofLedger, authorized: () => boolean) {
  if (!first.unchanged || !authorized() ||
    ledger.db.prepare("SELECT 1 FROM proof_attempts WHERE state IN ('reserved','uncertain','overrun')").get()) return false;
  return first.result.state === 'complete' || isolatedFailures.has(first.result.proofFailure ?? '');
}

async function run() {
  mkdirSync(qualificationRuntime, { recursive: true });
  const args = process.argv.slice(2);
  const ledgerPath = resolve(qualificationRuntime, 'request-ledger.sqlite');
  if (args.length !== 1) throw new Error('Use --offline, --init-ledger or --live.');
  if (args[0] === '--offline') {
    const output = mkdtempSync(resolve(qualificationRuntime, 'offline-'));
    for (const scenario of qualificationIds) {
      const first = await runQualificationArm(scenario, 'B1', output);
      if (first.result.state !== 'complete' || !first.unchanged) throw new Error('Offline qualification invariant failed.');
      console.log(JSON.stringify({ scenario, mode: 'B1', findings: first.result.findings.map(({ id }) => id), unchanged: true }));
    }
    console.log(output);
    return;
  }
  if (args[0] === '--init-ledger') {
    const ledger = new ProofLedger(ledgerPath, qualificationBudget);
    try {
      console.log(JSON.stringify({ ledger: 'qualification', attemptCount: ledger.db.prepare('SELECT COUNT(*) AS n FROM proof_attempts').get()?.n }));
    } finally { ledger.db.close(); }
    return;
  }
  if (args[0] !== '--live') throw new Error('Unknown qualification option.');
  const freeze = verifyQualificationFreeze();
  const project = proofProject();
  const credentialSha256 = createHash('sha256').update(project.key).digest('hex');
  const authorized = () => approved(freeze, credentialSha256);
  if (!authorized()) throw new Error('Separate owner approval bound to the frozen qualification is required before dispatch.');
  if (!project.key) throw new Error('The verified local credential is unavailable.');
  const output = resolve(qualificationRuntime, 'primary');
  if (existsSync(output)) throw new Error('The qualification already started. First outcomes are immutable.');
  const ledger = new ProofLedger(ledgerPath, qualificationBudget);
  try {
    if (ledger.db.prepare('SELECT 1 FROM proof_arms UNION ALL SELECT 1 FROM proof_attempts LIMIT 1').get()) {
      throw new Error('Qualification requires its unused isolated ledger.');
    }
    mkdirSync(output);
    const adviser = createInvestigationGemini({ ...qualificationBudget, key: project.key, authorized });
    for (const scenario of qualificationIds) {
      for (const mode of ['B2', 'B3'] as const) {
        if (!authorized()) throw new Error('Qualification authority is no longer valid.');
        const outcome = await runQualificationArm(scenario, mode, output, { ledger, adviser, authorized });
        console.log(JSON.stringify({ scenario, mode, state: outcome.result.state, failure: outcome.result.proofFailure }));
        if (!qualificationMayContinue(outcome, ledger, authorized)) throw new Error('Qualification stopped at an experiment-wide boundary.');
      }
    }
  } finally {
    try {
      if (existsSync(output)) writeFirst(resolve(output, 'ledger-export.json'), {
        arms: ledger.db.prepare('SELECT * FROM proof_arms ORDER BY rowid').all(),
        attempts: ledger.db.prepare('SELECT * FROM proof_attempts ORDER BY rowid').all(),
        audit: ledger.db.prepare('SELECT * FROM proof_tool_audit ORDER BY seq').all(),
      });
    } finally { ledger.db.close(); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try { await run(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Qualification did not complete.');
    process.exitCode = 1;
  }
}
