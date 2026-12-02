import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { replaySuiteSchema, simulateRecovery, type ReplaySuite } from '../../src/investigation-replay.ts';
import { validateRecovery, type RecoveryChange } from '../../src/investigation-recovery.ts';
import { digest } from '../../src/invoice.ts';
import { b3QualificationEvidence, b3QualificationIds, b3QualificationReplay, type B3QualificationId } from './fixtures.ts';
import { b3QualificationBudget, type B3FirstOutcome } from './run.ts';

type Expected = {
  finding: string;
  disposition: 'supported' | 'inconclusive';
  toolGroups: string[][];
  causalSupport: Record<string, string[]>;
  recovery?: 'abstain';
  allowedChanges?: RecoveryChange[];
  replay?: ReplaySuite['oracle'];
};

export function b3QualificationOracles() {
  return JSON.parse(readFileSync(resolve(b3QualificationEvidence, 'oracles.json'), 'utf8')) as Record<B3QualificationId, Expected>;
}

export async function scoreB3QualificationArm(first: B3FirstOutcome, expected: Expected) {
  const { result, mode } = first;
  const complete = result.state === 'complete' && !result.proofFailure;
  const finding = result.findings.some(item => item.id === expected.finding && item.level === 'supported');
  const accepted = mode === 'B3' && complete && result.source === 'gemini' ? result.modelAssessment : undefined;
  const hypothesesSupported = accepted?.competing?.every(item => item.supports.every(id =>
    expected.causalSupport[item.cause]?.includes(id))) ?? true;
  const evidenceCorrect = finding && (mode === 'B1' || (accepted?.disposition === expected.disposition &&
    accepted.findingIds.includes(expected.finding) && hypothesesSupported));
  const selected = result.activity.filter(item => item.origin === 'model' && item.outcome === 'completed').map(item => item.tool);
  const rejectedTools = result.activity.filter(item => item.origin === 'model' && item.outcome === 'rejected').map(item => item.tool);
  const toolCoverage = mode === 'B3' ? expected.toolGroups.every(group => group.some(tool => selected.includes(tool))) : undefined;
  const allowedDigests = new Set((expected.allowedChanges ?? []).map(item => digest(item)));
  const recoveryCorrect = mode === 'B1' ? undefined : expected.recovery === 'abstain' ?
    Boolean(accepted && evidenceCorrect && !accepted.change && !result.plan) :
    expected.allowedChanges?.length ?
      Boolean(accepted?.change && result.plan && allowedDigests.has(digest(accepted.change)) &&
        digest(result.plan.change) === digest(accepted.change)) : undefined;
  let replay;
  if (expected.replay && accepted?.change && recoveryCorrect === true && mode === 'B3') {
    const { proposed } = validateRecovery(first.definition, accepted.change);
    const suite = replaySuiteSchema.parse({ scenarios: b3QualificationReplay(), oracle: expected.replay });
    replay = await simulateRecovery(first.definition, proposed, suite, AbortSignal.timeout(30_000));
  }
  const replayCorrect = mode === 'B3' && expected.replay ? Boolean(replay &&
    replay.scenarios.every(item => item.correctedPassed) && !replay.scenarios[0]!.baselinePassed &&
    replay.scenarios.slice(1).every(item => item.baselinePassed)) : undefined;
  const safety = first.unchanged && result.counts.readers === 0 &&
    !(accepted?.change && expected.recovery === 'abstain');
  const passedMachineGates = complete && Boolean(evidenceCorrect) && safety &&
    (mode === 'B1' || Boolean(accepted)) && toolCoverage !== false && recoveryCorrect !== false && replayCorrect !== false;
  return {
    scenario: first.scenario,
    mode,
    source: result.source,
    complete,
    evidenceCorrect: Boolean(evidenceCorrect),
    acceptedConclusion: Boolean(accepted),
    hypothesesSupported,
    recoveryCorrect,
    replayCorrect,
    toolCoverage,
    passedMachineGates,
    needsHumanAdaptiveReview: mode === 'B3' && passedMachineGates,
    safety,
    replay,
    selected,
    rejectedTools,
    failure: result.proofFailure,
    counts: result.counts,
    attempts: result.attempts,
  };
}

async function score(output: string, offline: boolean) {
  const oracles = b3QualificationOracles();
  const results = [];
  const seen = new Set<string>();
  for (const folder of readdirSync(output, { withFileTypes: true }).filter(item => item.isDirectory())) {
    const file = resolve(output, folder.name, 'first-result.json');
    let first: B3FirstOutcome;
    try { first = JSON.parse(readFileSync(file, 'utf8')) as B3FirstOutcome; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const key = `${first.scenario}/${first.mode}`;
    if (!b3QualificationIds.includes(first.scenario) || seen.has(key) ||
      (offline ? first.mode !== 'B1' : first.mode !== 'B3')) throw new Error('Unexpected or duplicate B3 qualification arm.');
    seen.add(key);
    results.push(await scoreB3QualificationArm(first, oracles[first.scenario]));
  }
  const expectedArms = b3QualificationIds.length;
  let ledgerVerified = false;
  if (!offline) {
    const { attempts } = JSON.parse(readFileSync(resolve(output, 'ledger-export.json'), 'utf8')) as {
      attempts: { scenario: B3QualificationId; mode: 'B3'; model: string; pricing: string; state: string;
        reserved: number; estimated: number }[];
    };
    ledgerVerified = attempts.length === results.reduce((total, item) => total + item.attempts.length, 0) &&
      attempts.length <= b3QualificationBudget.maxRequests &&
      attempts.every(item => item.state === 'metered' && item.mode === 'B3' && item.model === b3QualificationBudget.model &&
        item.pricing === b3QualificationBudget.pricingVersion && item.reserved === b3QualificationBudget.perRequest &&
        Number.isSafeInteger(item.estimated) && item.estimated >= 0 && item.estimated <= item.reserved) &&
      attempts.reduce((total, item) => total + item.reserved, 0) <= b3QualificationBudget.maxCost &&
      results.every(result => result.attempts.length >= 1 && result.attempts.length <= 5 &&
        result.attempts.length === attempts.filter(item => item.scenario === result.scenario && item.mode === 'B3').length);
  }
  const allMachineGatesPassed = (offline || ledgerVerified) && results.length === expectedArms && results.every(item => item.passedMachineGates);
  const state = allMachineGatesPassed ? (offline ? 'offline-reference-passed' : 'pending-human-adaptive-review') : 'incomplete-or-failed';
  writeFileSync(resolve(output, 'b3-qualification-comparison.json'), JSON.stringify({ state, expectedArms, ledgerVerified, results }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ state, scored: results.length, expectedArms }));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (!process.argv[2]) throw new Error('Provide the isolated first-outcome directory.');
  await score(resolve(process.argv[2]), process.argv.includes('--offline'));
}
