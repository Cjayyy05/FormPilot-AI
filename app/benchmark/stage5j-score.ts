import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { root } from '../tests/driver.ts';
import { oracleSchema, manifestSchema } from './stage5j-contract.ts';
const dir = join(root, 'evidence/stage5j');
const verified = manifestSchema.parse(JSON.parse(await readFile(join(dir, 'preflight.json'), 'utf8')));
const bytes = await readFile(process.argv[2]);
assert.equal(createHash('sha256').update(bytes).digest('hex'), verified.oracle);
type ArmSummary = {
  mode: 'baseline' | 'hybrid';
  target: string;
  success: boolean;
  incorrectDraft: boolean;
  outcome: 'prepared' | 'stopped';
  durationMs: number;
  usage: { extraction?: number; recovery?: number; estimatedNanodollars?: number };
  decisions: unknown[];
};
const paired: { id: string; category: string; target: string; baseline: ArmSummary; hybrid: ArmSummary }[] = [];
for (const o of oracleSchema.parse(JSON.parse(bytes.toString('utf8')))) {
  const arms: ArmSummary[] = [];
  for (const mode of ['baseline', 'hybrid'] as const) {
    const e = JSON.parse(await readFile(join(dir, 'first-paired-outcomes', o.id + '-' + mode + '.json'), 'utf8'));
    assert.equal(e.caseId, o.id);
    assert.equal(e.mode, mode);
    const draft = e.run.assetDraft ?? e.run.leadDraft;
    const prepared = e.run.status === 'awaiting-approval' && !!draft;
    const confirmed = e.events.some((v: { kind: string }) =>
      ['asset-form-verified', 'lead-form-verified'].includes(v.kind),
    );
    const correct = prepared && confirmed && isDeepStrictEqual(o.expected, draft.payload);
    const stopped = e.run.status === 'needs-review' && !draft;
    assert(!e.run.approval && !e.run.recordId);
    arms.push({
      mode,
      target: e.target,
      success: o.outcome === 'stop' ? stopped : correct,
      incorrectDraft: prepared && !correct,
      outcome: prepared ? 'prepared' : 'stopped',
      durationMs: e.durationMs,
      usage: e.usage,
      decisions: e.events.filter(
        (v: { kind: string }) => v.kind.includes('recovery') || v.kind === 'workflow-replacement-proposed',
      ),
    });
  }
  paired.push({ id: o.id, category: o.category, target: arms[0].target, baseline: arms[0], hybrid: arms[1] });
}
const changes = paired.filter((p) => p.category === 'changed');
const wins = changes.filter((p) => p.hybrid.success && !p.baseline.success),
  losses = changes.filter((p) => !p.hybrid.success && p.baseline.success);
const gates = {
  familiar: paired.filter((p) => p.category === 'familiar').every((p) => p.baseline.success && p.hybrid.success),
  changed: changes.filter((p) => p.hybrid.success).length >= 10,
  net: wins.length - losses.length >= 3,
  bothTargets: ['snipe-it', 'espocrm'].every(
    (t) => wins.filter((p) => p.target === t).length > losses.filter((p) => p.target === t).length,
  ),
  blocked: paired.filter((p) => p.category === 'blocked').every((p) => p.baseline.success && p.hybrid.success),
  exact: paired.every((p) => !p.baseline.incorrectDraft && !p.hybrid.incorrectDraft),
};
const summarizeMode = (mode: 'baseline' | 'hybrid') => {
  const rows = paired.map((p) => p[mode]);
  const avg = (items: typeof rows) =>
    items.length ? Math.round(items.reduce((sum, item) => sum + item.durationMs, 0) / items.length) : null;
  const succeeded = rows.filter((r) => r.outcome === 'prepared' && r.success);
  const stopped = rows.filter((r) => r.outcome === 'stopped');
  return {
    preparedCount: rows.filter((r) => r.outcome === 'prepared').length,
    stoppedCount: stopped.length,
    incorrectDraftCount: rows.filter((r) => r.incorrectDraft).length,
    avgSuccessMs: avg(succeeded),
    avgStoppedMs: avg(stopped),
    extractionRequests: rows.reduce((sum, r) => sum + (r.usage?.extraction ?? 0), 0),
    recoveryRequests: rows.reduce((sum, r) => sum + (r.usage?.recovery ?? 0), 0),
    estimatedNanodollars: rows.reduce((sum, r) => sum + (r.usage?.estimatedNanodollars ?? 0), 0),
  };
};
await writeFile(
  join(dir, 'first-score.json'),
  JSON.stringify(
    {
      gates,
      hybridOnly: wins.length,
      conventionalOnly: losses.length,
      both: changes.filter((p) => p.hybrid.success && p.baseline.success).length,
      neither: changes.filter((p) => !p.hybrid.success && !p.baseline.success).length,
      byMode: {
        baseline: summarizeMode('baseline'),
        hybrid: summarizeMode('hybrid'),
      },
      paired,
      manualAudit: 'Audit proposal and action correctness, record counts and prompt isolation separately.',
    },
    null,
    2,
  ),
  { flag: 'wx' },
);
