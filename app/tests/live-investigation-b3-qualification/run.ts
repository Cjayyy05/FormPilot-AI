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
import { b3QualificationEvidence, b3QualificationIds, seedB3Qualification, type B3QualificationId } from './fixtures.ts';

export const b3QualificationBudget = {
  ...allocation,
  maxRequests: 10,
  maxCost: 120_000_000,
  modeTotals: { B2: 0, B3: 10 },
};
export const b3QualificationRuntime = resolve(import.meta.dirname, '../../../var/live-investigation-b3-qualification');
const checkout = resolve(import.meta.dirname, '../../..');
type Mode = 'B1' | 'B3';
type Result = ReturnType<Investigations['get']>;
export type B3FirstOutcome = {
  scenario: B3QualificationId;
  mode: Mode;
  result: Result;
  unchanged: boolean;
  definition: Awaited<ReturnType<typeof seedB3Qualification>>['draft'];
};

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const writeFirst = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });

export function verifyB3QualificationFreeze() {
  const path = resolve(b3QualificationEvidence, 'manifest.json');
  const { candidate, files } = JSON.parse(readFileSync(path, 'utf8')) as { candidate: string; files: Record<string, string> };
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  if (git('branch', '--show-current') !== 'codex/formpilot-investigation-attended-byoa' || !/^[a-f0-9]{40}$/.test(candidate)) {
    throw new Error('B3 qualification requires its reviewed candidate and branch.');
  }
  git('merge-base', '--is-ancestor', candidate, 'HEAD');
  if (git('diff', candidate, '--name-only', '--', 'app', 'prototype', 'package-lock.json')) {
    throw new Error('Frozen runtime differs from the candidate.');
  }
  if (Object.keys(files).length === 0 || !files['evidence/live-investigation-b3-qualification/oracles.json']) {
    throw new Error('The B3 qualification manifest is incomplete.');
  }
  for (const [file, expected] of Object.entries(files)) {
    if (!/^(app\/|evidence\/live-investigation-b3-qualification\/)[\w./-]+$/.test(file) || file.includes('..') ||
      sha(resolve(checkout, file)) !== expected) {
      throw new Error(`A B3 qualification artifact differs from the frozen manifest: ${file}`);
    }
  }
  return { candidate, sha256: sha(path) };
}

function approved(freeze: ReturnType<typeof verifyB3QualificationFreeze>, credentialSha256: string) {
  try {
    const value = JSON.parse(readFileSync(resolve(b3QualificationRuntime, 'owner-approval.json'), 'utf8'));
    return value.candidate === freeze.candidate && value.manifestSha256 === freeze.sha256 &&
      value.model === b3QualificationBudget.model && value.inference === 'Standard' && value.thinking === 'LOW' &&
      value.maxAttempts === 10 && value.b3 === 10 && value.maxEstimatedUsd === 0.12 &&
      value.credentialSha256 === credentialSha256 &&
      value.projectAndQuotaVerified === true && value.standardPriceVerified === true &&
      Date.now() < Date.parse(value.expiresAt) && Date.parse(value.expiresAt) <= Date.parse(b3QualificationBudget.pricingExpires);
  } catch { return false; }
}

export type B3Dispatch = { ledger: ProofLedger; adviser: InvestigationAdviser; authorized: () => boolean };

export async function runB3QualificationArm(scenario: B3QualificationId, mode: Mode, output: string, dispatch?: B3Dispatch) {
  if (!b3QualificationIds.includes(scenario) || (mode !== 'B1' && !dispatch)) {
    throw new Error('B3 qualification arm is not authorized.');
  }
  const dataDir = mkdtempSync(resolve(output, `${scenario}-${mode}-`));
  const paused = async () => { throw new Error('Other model calls are disabled in B3 qualification.'); };
  let seed: Awaited<ReturnType<typeof seedB3Qualification>>;
  const proof: NonNullable<InvestigationPorts['proof']> = {
    allows: (input, read) => input.mode === mode && input.runId === seed.anchor.id && input.request === seed.incident &&
      digest(input.dependency ?? null) === digest(seed.dependency) && read !== true,
    audit: entry => dispatch?.ledger.audit(scenario, entry.kind, entry),
  };
  const scopedAdviser = mode === 'B3' && dispatch ?
    dispatch.ledger.adviser(scenario, 'B3', dispatch.adviser, dispatch.authorized) : undefined;
  const app = await startApplication({
    offline: true,
    preparationOnly: true,
    disableBackgroundTimers: true,
    dataDir,
    snipeDirectory: resolve(dataDir, 'disabled-snipe'),
    espoDirectory: resolve(dataDir, 'disabled-espo'),
    testLedger: resolve(dataDir, 'paused-execution-ledger.sqlite'),
    adviser: { extract: paused, recommend: paused },
    investigationProof: {
      proof,
      adviser: scopedAdviser,
      intended: run => seed.ports.intended(run),
      authorizesLive: dispatch?.authorized,
    },
  });
  try {
    seed = await seedB3Qualification(app.store, app.library, scenario);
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
    const first: B3FirstOutcome = {
      scenario,
      mode,
      result,
      definition: seed.draft,
      unchanged: before === snapshot() && app.erpRecordCount() === 0 && app.meter.report().total === 0 && result.counts.readers === 0,
    };
    writeFirst(resolve(dataDir, 'first-result.json'), first);
    dispatch?.ledger.finish(scenario, mode, result.state);
    return first;
  } finally { await app.close(); }
}

const isolatedFailures = new Set(['invalid-model-response', 'invalid-evidence-claim', 'recovery-validation', 'model-allowance', 'case-allowance']);
export function b3QualificationMayContinue(
  first: Pick<B3FirstOutcome, 'result' | 'unchanged'>,
  ledger: ProofLedger,
  authorized: () => boolean,
) {
  if (!first.unchanged || !authorized() ||
    ledger.db.prepare("SELECT 1 FROM proof_attempts WHERE state IN ('reserved','uncertain','overrun')").get()) return false;
  return first.result.state === 'complete' || isolatedFailures.has(first.result.proofFailure ?? '');
}

async function run() {
  mkdirSync(b3QualificationRuntime, { recursive: true });
  const args = process.argv.slice(2);
  const ledgerPath = resolve(b3QualificationRuntime, 'request-ledger.sqlite');
  if (args.length !== 1) throw new Error('Use --offline, --init-ledger or --live.');
  if (args[0] === '--offline') {
    const output = mkdtempSync(resolve(b3QualificationRuntime, 'offline-'));
    for (const scenario of b3QualificationIds) {
      const first = await runB3QualificationArm(scenario, 'B1', output);
      if (first.result.state !== 'complete' || !first.unchanged) throw new Error('Offline B3 qualification invariant failed.');
      console.log(JSON.stringify({ scenario, mode: 'B1', findings: first.result.findings.map(({ id }) => id), unchanged: true }));
    }
    console.log(output);
    return;
  }
  if (args[0] === '--init-ledger') {
    const ledger = new ProofLedger(ledgerPath, b3QualificationBudget);
    try {
      console.log(JSON.stringify({ ledger: 'b3-qualification', attemptCount: ledger.db.prepare('SELECT COUNT(*) AS n FROM proof_attempts').get()?.n }));
    } finally { ledger.db.close(); }
    return;
  }
  if (args[0] !== '--live') throw new Error('Unknown B3 qualification option.');
  const freeze = verifyB3QualificationFreeze();
  const project = proofProject();
  const credentialSha256 = createHash('sha256').update(project.key).digest('hex');
  const authorized = () => approved(freeze, credentialSha256);
  if (!authorized()) throw new Error('Separate owner approval bound to the frozen B3 qualification is required before dispatch.');
  if (!project.key) throw new Error('The verified local credential is unavailable.');
  const output = resolve(b3QualificationRuntime, 'primary');
  if (existsSync(output)) throw new Error('The B3 qualification already started. First outcomes are immutable.');
  const ledger = new ProofLedger(ledgerPath, b3QualificationBudget);
  try {
    if (ledger.db.prepare('SELECT 1 FROM proof_arms UNION ALL SELECT 1 FROM proof_attempts LIMIT 1').get()) {
      throw new Error('B3 qualification requires its unused isolated ledger.');
    }
    mkdirSync(output);
    const adviser = createInvestigationGemini({ ...b3QualificationBudget, key: project.key, authorized });
    for (const scenario of b3QualificationIds) {
      if (!authorized()) throw new Error('B3 qualification authority is no longer valid.');
      const outcome = await runB3QualificationArm(scenario, 'B3', output, { ledger, adviser, authorized });
      console.log(JSON.stringify({ scenario, mode: 'B3', state: outcome.result.state, failure: outcome.result.proofFailure }));
      if (!b3QualificationMayContinue(outcome, ledger, authorized)) {
        throw new Error('B3 qualification stopped at an experiment-wide boundary.');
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
    console.error(error instanceof Error ? error.message : 'B3 qualification did not complete.');
    process.exitCode = 1;
  }
}
