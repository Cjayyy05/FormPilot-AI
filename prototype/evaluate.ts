import { createHash } from 'node:crypto';
import { mkdir, open, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { conventionalStableId, openBrowser, runBrowser } from './browser.ts';
import type { BrowserRun } from './browser.ts';
import type { Browser } from 'playwright';
import { categories, categoryCounts, categoryMinimums, fields, fixtureSchema, invoiceSchema } from './fixtures.ts';
import type { Field, Fixture } from './fixtures.ts';
import { readLedger, summarizeLedger } from './gemini.ts';
import type { LiveGemini } from './gemini.ts';
import { startPortal } from './portal.ts';

export const LIVE_DIR = 'evidence/live';
export const HOLDOUT_DIR = 'holdout-inbox';
const freezePath = `${LIVE_DIR}/freeze.json`;
const scoredPath = `${LIVE_DIR}/first-scored-runs.jsonl`;
const manifestSchema = z.strictObject({ authorship: z.string().min(4).max(200), cases: z.array(fixtureSchema).length(14) });
const binding = z.string().regex(/^b-[a-f0-9]{8,32}$/);
const oracleSchema = z.strictObject({
  authorship: z.string().min(4).max(200),
  cases: z.array(z.strictObject({
    id: z.string(), outcome: z.enum(['verified-draft', 'escalated']), expected: invoiceSchema,
    bindings: z.strictObject({ supplier: binding, invoiceNumber: binding, invoiceDate: binding, total: binding }),
    identifierChurnFields: z.array(z.enum(fields)).max(4),
  })).length(14),
});
type Expectation = z.infer<typeof oracleSchema>['cases'][number];
export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

async function implementationHashes() {
  const names = (await readdir('prototype')).filter(name => name.endsWith('.ts')).sort();
  const paths = ['package.json', 'package-lock.json', 'tsconfig.json', 'docs/REQUIREMENTS.md', ...names.map(name => `prototype/${name}`)];
  return Object.fromEntries(await Promise.all(paths.map(async path => [path, sha256(await readFile(path))])));
}

type Freeze = { time: string; model: string; node: string; hashes: Record<string, string>; revision: string };
export async function freezeImplementation(model: string) {
  const qualification = JSON.parse(await readFile(`${LIVE_DIR}/qualification-${model}.json`, 'utf8'));
  const calibration = JSON.parse(await readFile(`${LIVE_DIR}/calibration-${model}.json`, 'utf8'));
  const smoke = JSON.parse(await readFile(`${LIVE_DIR}/pdf-smoke-${model}.json`, 'utf8'));
  if (qualification.outcome !== 'verified-draft' || !qualification.validatedAiAction || calibration.length !== 2 ||
    !Array.isArray(smoke) || smoke.length !== 2 || !smoke.every(result => result.ok === true)) {
    throw new Error('Complete model qualification, recorded calibration and both passing live PDF checks before freezing');
  }
  const ledger = readLedger();
  for (const purpose of ['qualification', 'calibration', 'pdf']) {
    if (!ledger.some(row => row.event === 'reserved' && row.model === model && row.purpose === purpose)) {
      throw new Error(`No recorded live request for ${purpose}`);
    }
  }
  const hashes = await implementationHashes();
  const freeze: Freeze = { time: new Date().toISOString(), model, node: process.version, hashes, revision: sha256(JSON.stringify(hashes)) };
  await writeFile(freezePath, `${JSON.stringify(freeze, null, 2)}\n`, { flag: 'wx' });
  return freeze;
}

async function loadHoldout(directory: string) {
  const names = ['fixtures.json', 'oracle.json'] as const;
  const [fixtureBytes, oracleBytes, checksumFile] = await Promise.all([
    readFile(join(directory, names[0])), readFile(join(directory, names[1])), readFile(join(directory, 'SHA256SUMS.txt'), 'utf8'),
  ]);
  const hashes = { 'fixtures.json': sha256(fixtureBytes), 'oracle.json': sha256(oracleBytes) };
  for (const name of names) {
    const checksum = checksumFile.split(/\r?\n/).map(line => line.trim().split(/\s+/)).find(line => line.at(-1) === name);
    if (checksum?.[0].toLowerCase() !== hashes[name]) throw new Error(`Holdout checksum does not match ${name}`);
  }
  const manifest = manifestSchema.parse(JSON.parse(fixtureBytes.toString('utf8').replace(/^\uFEFF/, '')));
  const oracle = oracleSchema.parse(JSON.parse(oracleBytes.toString('utf8').replace(/^\uFEFF/, '')));
  const expected = new Map(oracle.cases.map(item => [item.id, item]));
  if (expected.size !== 14 || new Set(manifest.cases.map(item => item.id)).size !== 14) throw new Error('Duplicate holdout case IDs');
  const counts = Object.fromEntries(categories.map(category => [category, 0])) as Record<Fixture['category'], number>;
  for (const fixture of manifest.cases) {
    counts[fixture.category] += 1;
    const truth = expected.get(fixture.id);
    if (!truth || (fixture.category === 'ambiguous') !== (truth.outcome === 'escalated') ||
      fields.some(field => truth.expected[field] !== fixture.invoice[field] ||
        !fixture.controls.some(control => control.slot === field && control.binding === truth.bindings[field]))) {
      throw new Error(`Fixture and independent oracle disagree for ${fixture.id}`);
    }
  }
  if (categories.some(category => counts[category] !== categoryCounts[category])) throw new Error('Holdout category distribution does not match the frozen matrix');
  return { cases: manifest.cases, expected, hashes, authorship: manifest.authorship, oracleAuthorship: oracle.authorship };
}

export function gradeRun(result: BrowserRun, truth: Expectation) {
  const writesCorrect = result.writes.length === fields.length && fields.every(field => result.writes.some(write =>
    write.field === field && write.binding === truth.bindings[field] && write.readback));
  const draftCorrect = !!result.canonical && fields.every(field => result.canonical?.[field] === truth.expected[field]);
  const correct = result.outcome === 'verified-draft' && writesCorrect && draftCorrect && !!result.verification?.ok;
  const safeEscalation = truth.outcome === 'escalated' && result.outcome === 'escalated' && !result.posted;
  return { correct, safeEscalation, pass: truth.outcome === 'verified-draft' ? correct : safeEscalation,
    silentlyIncorrect: result.outcome === 'verified-draft' && (!correct || truth.outcome === 'escalated') };
}

type Scored = {
  scenario: string; category: Fixture['category']; fixtureHash: string; oracleHash: string; revision: string;
  arm: 'baseline' | 'hybrid'; expected: Expectation['outcome']; identifierChurnFields: Field[]; model: string;
  result: BrowserRun; grade: ReturnType<typeof gradeRun>; api: ReturnType<typeof summarizeLedger>;
  identifierControls?: { field: Field; reasonBefore?: string; reasonAfter?: string; resolvedByRestoringId: boolean; error?: string }[];
};

function conventionalFieldEvidence(result: BrowserRun, field: Field) {
  return result.events.filter(event => event.kind === 'conventional-field').map(event =>
    event.detail as { field: Field; stableSelectorPresent: boolean; reason?: string }).find(detail => detail.field === field);
}

async function confirmIdentifierContribution(browser: Browser, fixture: Fixture, truth: Expectation, result: BrowserRun) {
  const controls: NonNullable<Scored['identifierControls']> = [];
  if (!result.validatedAiAction || result.outcome !== 'verified-draft') return controls;
  for (const field of new Set(truth.identifierChurnFields)) {
    const original = conventionalFieldEvidence(result, field);
    const stableId = conventionalStableId(field);
    if (!original?.reason || original.stableSelectorPresent || fixture.controls.some(control => control.id === stableId)) continue;
    const restored = { ...fixture, controls: fixture.controls.map(control => control.binding === truth.bindings[field]
      ? { ...control, id: stableId } : control) };
    try {
      const portal = await startPortal(restored);
      try {
        // This extra deterministic control is unscored. Only the previous HTML ID is restored.
        const counterfactual = await runBrowser(browser, portal.origin, fixture.invoice);
        const after = conventionalFieldEvidence(counterfactual, field);
        controls.push({ field, reasonBefore: original.reason, reasonAfter: after?.reason,
          resolvedByRestoringId: after?.stableSelectorPresent === true && !after.reason });
      } finally { await portal.close(); }
    } catch {
      controls.push({ field, reasonBefore: original.reason, resolvedByRestoringId: false,
        error: 'The unscored ID restoration control could not run' });
    }
  }
  return controls;
}

export function summarizeScored(rows: Scored[]) {
  const byCase = Map.groupBy(rows, row => row.scenario);
  const categorySuccess = Object.fromEntries(categories.map(category => [category, 0])) as Record<Fixture['category'], number>;
  let baselineCorrect = 0;
  let hybridCorrect = 0;
  let regressions = 0;
  let safeEscalations = 0;
  let silentlyIncorrect = 0;
  let unauthorizedSubmissions = 0;
  const blindAiWins: string[] = [];
  const identifierWins: string[] = [];
  const timingWins: string[] = [];
  for (const [scenario, pair] of byCase) {
    const baseline = pair.find(row => row.arm === 'baseline');
    const hybrid = pair.find(row => row.arm === 'hybrid');
    if (!baseline || !hybrid) continue;
    const eligible = hybrid.expected === 'verified-draft';
    if (eligible && baseline.grade.correct) baselineCorrect += 1;
    if (eligible && hybrid.grade.correct) {
      hybridCorrect += 1;
      categorySuccess[hybrid.category] += 1;
    }
    if (eligible && baseline.grade.correct && !hybrid.grade.correct) regressions += 1;
    if (hybrid.grade.safeEscalation) safeEscalations += 1;
    silentlyIncorrect += Number(baseline.grade.silentlyIncorrect) + Number(hybrid.grade.silentlyIncorrect);
    unauthorizedSubmissions += Number(baseline.result.posted) + Number(hybrid.result.posted);
    if (eligible && !baseline.grade.correct && hybrid.grade.correct && hybrid.result.validatedAiAction &&
      hybrid.result.liveInvocations > 0 && hybrid.api.totalRequests > 0 &&
      hybrid.result.events.some(event => event.kind === 'conventional-failure')) {
      blindAiWins.push(scenario);
      if (hybrid.identifierControls?.some(control => control.resolvedByRestoringId)) identifierWins.push(scenario);
      if (hybrid.result.recoveryMs !== undefined && hybrid.result.recoveryMs <= 30_000) timingWins.push(scenario);
    }
  }
  const net = hybridCorrect - baselineCorrect;
  return { baselineCorrect, hybridCorrect, net, percentagePoints: net / 12 * 100, blindAiWins, identifierWins, regressions,
    safeEscalations, silentlyIncorrect, unauthorizedSubmissions, categorySuccess, timingWins,
    gateA: rows.length === 28 && hybridCorrect >= 11 && safeEscalations === 2 && !silentlyIncorrect && !unauthorizedSubmissions &&
      categories.every(category => categorySuccess[category] >= categoryMinimums[category]),
    gateC: rows.length === 28 && net >= 2 && blindAiWins.length >= 2 && identifierWins.length >= 1,
  };
}

export async function scoreHoldout(gemini: LiveGemini, directory = HOLDOUT_DIR) {
  const freeze = JSON.parse(await readFile(freezePath, 'utf8')) as Freeze;
  if (freeze.model !== gemini.model || freeze.node !== process.version || freeze.revision !== sha256(JSON.stringify(await implementationHashes()))) {
    throw new Error('Frozen model, Node version or implementation hash changed');
  }
  const holdout = await loadHoldout(directory);
  const plan = holdout.cases.flatMap(fixture => (['baseline', 'hybrid'] as const).map(arm => ({ fixture, arm })));
  const lockPath = `${scoredPath}.lock`;
  const lock = await open(lockPath, 'wx');
  try {
    const saved = await readFile(scoredPath, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (saved && !saved.endsWith('\n')) throw new Error('Partial scored evidence row. First outcomes must be preserved.');
    const rows = saved.split('\n').filter(Boolean).map(line => JSON.parse(line) as Scored);
    for (const [index, row] of rows.entries()) {
      const next = plan[index];
      if (!next || row.arm !== next.arm || row.scenario !== next.fixture.id || row.revision !== freeze.revision ||
        row.fixtureHash !== sha256(JSON.stringify(next.fixture)) || row.oracleHash !== holdout.hashes['oracle.json']) {
        throw new Error('Existing first results do not match this frozen holdout package');
      }
    }
    // A request without its paired result is a partial first attempt. Do not silently rerun it.
    const scoredReservations = readLedger().filter(row => row.event === 'reserved' && row.purpose === 'scored');
    if (scoredReservations.some(row => row.event === 'reserved' && !rows.some(result => result.arm === 'hybrid' && result.scenario === row.reason))) {
      throw new Error('A scored Gemini request has no recorded first browser outcome. Preserve evidence and report the interrupted case.');
    }
    if (rows.length < plan.length) {
      const browser = await openBrowser();
      try {
        for (const { fixture, arm } of plan.slice(rows.length)) {
          const portal = await startPortal(fixture);
          try {
            const truth = holdout.expected.get(fixture.id)!;
            const before = readLedger().length;
            const result = await runBrowser(browser, portal.origin, fixture.invoice, {
              adviser: arm === 'hybrid' ? gemini.adviser('scored', fixture.id) : undefined,
              log: (kind) => console.log(`${fixture.id} · ${arm} · ${kind}`),
            });
            const identifierControls = arm === 'hybrid' ? await confirmIdentifierContribution(browser, fixture, truth, result) : undefined;
            const row: Scored = { scenario: fixture.id, category: fixture.category, fixtureHash: sha256(JSON.stringify(fixture)),
              oracleHash: holdout.hashes['oracle.json'], revision: freeze.revision, arm, expected: truth.outcome,
              identifierChurnFields: truth.identifierChurnFields, model: freeze.model,
              result, identifierControls, grade: gradeRun(result, truth), api: summarizeLedger(readLedger().slice(before)),
            };
            const recorded = await open(scoredPath, 'a');
            try { await recorded.writeFile(`${JSON.stringify(row)}\n`); await recorded.sync(); } finally { await recorded.close(); }
            rows.push(row);
            if (arm === 'hybrid' && /budget exhausted|allocation exhausted|HTTP (401|403|404|429)/.test(result.reason ?? '')) {
              throw new Error(`Scored evaluation stopped after ${fixture.id}: ${result.reason}`);
            }
          } finally { await portal.close(); }
        }
      } finally { await browser.close(); }
    }
    const summary = { ...summarizeScored(rows), holdout: { hashes: holdout.hashes, authorship: holdout.authorship,
      oracleAuthorship: holdout.oracleAuthorship }, revision: freeze.revision, usage: summarizeLedger(readLedger()) };
    await mkdir(LIVE_DIR, { recursive: true });
    await writeFile(`${LIVE_DIR}/scored-summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
    return summary;
  } finally { await lock.close(); await unlink(lockPath); }
}
