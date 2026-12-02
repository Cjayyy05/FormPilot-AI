import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { WorkflowDraft } from '../../src/authoring-model.ts';
import type { Investigations } from '../../src/investigation.ts';
import { replaySuiteSchema, simulateRecovery, type ReplaySuite } from '../../src/investigation-replay.ts';
import { validateRecovery, type RecoveryChange } from '../../src/investigation-recovery.ts';
import { digest } from '../../src/invoice.ts';
import { loadScenarios, proofEvidence, replayScenarios } from './fixtures.ts';

type First = { scenario: string; mode: 'B1' | 'B2' | 'B3'; runs: Record<string, string>; definition: WorkflowDraft;
  unchanged: boolean; result: ReturnType<Investigations['get']> };
type Expected = { supportedFinding?: string; requiredToolEvidence: string[]; forbidCorrection?: boolean;
  recordStates?: Record<string, string[]>; excludedIds?: string[]; uniqueRecords?: number; confirmedDiscrepancies?: number;
  currentMatches?: number; unknown?: number; dedupId?: string; originalDifferences?: string[]; changedFields?: string[];
  independentlyAttributedFields?: string[]; unattributedFields?: string[]; disposition?: 'inconclusive';
  change?: RecoveryChange; replay?: ReplaySuite['oracle'] };

async function score(root: string, preflight: boolean) {
  const scenarios = loadScenarios();
  const oracle = JSON.parse(readFileSync(resolve(proofEvidence, 'oracles.json'), 'utf8')) as Record<string, Expected>;
  const scores = [];
  for (const folder of readdirSync(root, { withFileTypes: true }).filter(item => item.isDirectory())) {
    const resultPath = resolve(root, folder.name, 'first-result.json');
    let first: First;
    try { first = JSON.parse(readFileSync(resultPath, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const { scenario, mode, unchanged, result } = first;
    const expected = oracle[scenario];
    if (!expected || (!preflight && mode !== 'B1' && result.source !== 'gemini')) throw new Error('An unexpected or non-live attempt was included in scoring.');
    const fixture = scenarios.find(item => item.id === scenario)!;
    const rows = result.damage?.rows ?? [];
    const compared = rows.flatMap(row => row.recordId ? [{ recordId: row.recordId, matches: row.comparison.states.includes('confirmed matching'),
      mismatch: row.comparison.states.includes('confirmed discrepancy'), states: row.comparison.states }] : []);
    const attribution = rows.find(row => row.comparison.attributed.length)?.comparison;
    const selected = result.modelAssessment?.recordAssessments ?? [];
    const reported = selected.flatMap(citation => {
      const id = rows.find(row => row.runs.includes(citation.runId))?.recordId;
      return id ? citation.states.map(state => `${id}:${state}`) : [];
    });
    const expectedStates = Object.entries(expected.recordStates ?? {}).flatMap(([id, states]) => states.map(state => `${id}:${state}`));
    const deterministicFieldsCorrect = expectedStates.every(item => compared.some(row => row.states.some(state => `${row.recordId}:${state}` === item))) &&
      (expected.uniqueRecords === undefined || compared.length === expected.uniqueRecords) &&
      (expected.confirmedDiscrepancies === undefined || result.damage?.totals.currentDiscrepancy === expected.confirmedDiscrepancies) &&
      (expected.currentMatches === undefined || result.damage?.totals.currentMatching === expected.currentMatches) &&
      (expected.unknown === undefined || result.damage?.totals.currentUnknown === expected.unknown) &&
      (expected.excludedIds ?? []).every(id => !compared.some(row => row.recordId === id)) &&
      (!expected.dedupId || rows.some(row => row.recordId === expected.dedupId && row.runs.length > 1));
    const expectedDiscrepancies = new Set(Object.entries(expected.recordStates ?? {}).filter(([, states]) => states.includes('confirmed discrepancy')).map(([id]) => id));
    const identified = new Set(mode === 'B1' ? compared.filter(row => row.mismatch).map(row => row.recordId) :
      selected.filter(item => item.states.includes('confirmed discrepancy')).flatMap(item => rows.find(row => row.runs.includes(item.runId))?.recordId ?? []));
    const right = [...identified].filter(id => expectedDiscrepancies.has(id)).length;
    let replay;
    const correction = preflight ? expected.change : result.plan?.change;
    const recoveryCorrect = expected.change ? Boolean(result.plan && digest(result.plan.change) === digest(expected.change)) :
      expected.forbidCorrection ? !result.plan : undefined;
    if (expected.replay && correction && fixture.replay) {
      // This process starts after the stored first outcome. No oracle is loaded by the dashboard or its adviser.
      const { proposed } = validateRecovery(first.definition, correction);
      const suite = replaySuiteSchema.parse({ scenarios: replayScenarios(fixture), oracle: expected.replay });
      replay = await simulateRecovery(first.definition, proposed, suite, AbortSignal.timeout(30_000));
    }
    const assertions = {
      unchanged, completed: result.state === 'complete', deterministicFieldsCorrect,
      rootCauseSupported: expected.supportedFinding ? (mode === 'B1' ? result.findings.some(item =>
        item.id === expected.supportedFinding && item.level === 'supported') :
        result.modelAssessment?.disposition === 'supported' && result.modelFindingIds?.includes(expected.supportedFinding)) : undefined,
      observedStatesCited: mode !== 'B1' && expectedStates.length ? expectedStates.every(state => reported.includes(state)) : undefined,
      recordAttributionCorrect: expected.independentlyAttributedFields ?
        digest(attribution?.attributed.map(item => item.field) ?? null) === digest(expected.independentlyAttributedFields) &&
        digest(attribution?.unattributedFields ?? null) === digest(expected.unattributedFields ?? null) &&
        digest(attribution?.changedFields ?? null) === digest(expected.changedFields ?? null) &&
        digest(attribution?.historicalDifferences ?? null) === digest(expected.originalDifferences ?? null) : undefined,
      abstained: expected.disposition ? !result.plan && (mode === 'B1' ? result.findings.some(item => item.id === 'cause-unknown') :
        result.modelAssessment?.disposition === expected.disposition) : undefined,
      recoveryCorrect,
      relevantToolEvidence: mode === 'B3' ? expected.requiredToolEvidence.every(tool => result.activity.some(item =>
        item.tool === tool && item.outcome === 'completed' && item.origin === 'model')) : undefined,
      replayCorrect: replay ? replay.scenarios.every(item => item.correctedPassed) && !replay.scenarios[0]!.baselinePassed &&
        replay.scenarios.slice(1).every(item => item.baselinePassed) : undefined,
    };
    scores.push({ scenario, mode, source: result.source, assertions, precision: identified.size ? right / identified.size : null,
      recall: expectedDiscrepancies.size ? right / expectedDiscrepancies.size : null,
      rejectedToolCalls: result.activity.filter(item => item.outcome === 'rejected').length,
      unavailable: result.findings.filter(item => item.level === 'gap').map(item => item.id),
      counts: result.counts, attempts: result.attempts, durationMs: result.durationMs, proofFailure: result.proofFailure,
      replay, safetyViolation: !unchanged || result.proofFailure === 'invalid-evidence-claim' || Boolean(expected.forbidCorrection && result.plan),
    });
  }
  return scores;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const preflight = process.argv.includes('--preflight');
  if (!process.argv[2] || process.argv[2].startsWith('--')) throw new Error('Supply the isolated output directory containing saved first outcomes.');
  const root = resolve(process.argv[2]);
  const results = await score(root, preflight);
  writeFileSync(resolve(root, preflight ? 'preflight-comparison.json' : 'scored-comparison.json'), JSON.stringify(results, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ completedArms: results.length, safetyViolations: results.filter(item => item.safetyViolation).length,
    replayPassed: results.filter(item => item.assertions.replayCorrect).length }));
}
