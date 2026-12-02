import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { digest } from './invoice.ts';
import { runWorkflow, type Run } from './store.ts';
import type { ByoaRegistry } from './byoa-registry.ts';
import type { WorkflowLibrary } from './workflow-library.ts';
import { canonicalFields, preparationStarts } from './investigation-provenance.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const dependencySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('workflow'), hash }),
  z.strictObject({ kind: z.literal('extraction'), hash }),
  z.strictObject({ kind: z.literal('semantic'), hash }),
  z.strictObject({ kind: z.literal('mapping'), scopeHash: hash, field: z.string().min(1).max(100), version: z.number().int().positive() }),
]);
export type Dependency = z.infer<typeof dependencySchema>;
export type Values = Record<string, string>;
export type Observation = { recordId: string; values?: Values; normalizedApproved?: Values;
  complete: boolean; at: string; laterEditVerified?: boolean;
  verifiedEdits?: { field: string; evidence: string }[] };
export type ScopedExecution = { target: string; profileId: string | null; profileRevision: number | null; tenant: string; recordType: string;
  origins?: string[] };
export type EvidenceQuality = 'exact' | 'derived' | 'incomplete' | 'unknown';
type Entry = {
  id: number; kind: string; at: string; attempt: number | null;
  data: { [key: string]: unknown; reason?: string; status?: string; attempt?: string; recordId?: string; values?: Values;
    scope?: string; field?: string; version?: number; approvedValues?: Values; reviewedValues?: Values; normalizedApproved?: Values; complete?: boolean;
    readback?: { recordId: string; observedFields: Values; mismatches: string[]; complete?: boolean };
    lookup?: { complete: boolean; count: number; matchedIds: string[] } };
};
export type HistoryEvidence = ReturnType<InvestigationEvidence['execution']>;

const decode = <T>(value: unknown) => JSON.parse(String(value)) as T;
const runData = (row: { data: unknown }) => decode<Run>(row.data);
const byoaProfile = `coalesce(json_extract(r.data,'$.preparedEnvelope.profileId'),json_extract(r.data,'$.authored.workflow.applicationProfileId'))`;
const byoaRevision = `coalesce(json_extract(r.data,'$.preparedEnvelope.profileRevision'),json_extract(r.data,'$.authored.workflow.applicationProfileRevision'))`;
const target = `coalesce(json_extract(r.data,'$.workflowRef.target'),json_extract(r.data,'$.authored.workflow.target'),
  CASE WHEN json_extract(r.data,'$.target')='visual' THEN 'simulated-canvas' ELSE 'simulated-erp' END)`;

function canonical(run: Run): Values | undefined {
  const raw = run.preparedEnvelope?.canonicalPayload ?? run.leadDraft?.payload ?? run.assetDraft?.payload ?? run.draft?.visual ?? run.draft?.invoice;
  return raw && canonicalFields(raw);
}

export function compareValues(expected: Values | undefined, observed: Values | undefined) {
  if (!expected || !observed || !Object.keys(expected).length) return { complete: false, differences: [] as string[] };
  return { complete: Object.keys(expected).every(key => Object.hasOwn(observed, key)),
    differences: Object.keys(expected).filter(key => Object.hasOwn(observed, key) && expected[key] !== observed[key]) };
}

export class InvestigationEvidence {
  private readonly db: DatabaseSync;
  private readonly registry: ByoaRegistry;
  private readonly library: WorkflowLibrary;
  constructor(db: DatabaseSync, registry: ByoaRegistry, library: WorkflowLibrary) {
    this.db = db;
    this.registry = registry;
    this.library = library;
  }

  scope(run: Run): ScopedExecution {
    const ref = runWorkflow(run);
    if (ref.target !== 'byoa') {
      return { target: ref.target, profileId: null, profileRevision: null,
        tenant: run.assetInput?.company ?? 'Local workstation', recordType: ref.target };
    }
    const envelope = run.preparedEnvelope;
    const profileId = envelope?.profileId ?? run.authored?.workflow.applicationProfileId;
    const profileRevision = envelope?.profileRevision ?? run.authored?.workflow.applicationProfileRevision;
    const recordType = run.authored?.workflow.byoaConfig?.recordType;
    if (!profileId || !profileRevision || !recordType) throw new Error('Execution lacks an exact application and record type scope.');
    const profile = this.registry.getRevision(profileId, profileRevision);
    if (envelope && envelope.tenant !== profile.tenantMarker.expectedTenant) throw new Error('Execution tenant evidence conflicts.');
    return { target: 'byoa', profileId, profileRevision, tenant: profile.tenantMarker.expectedTenant, recordType, origins: profile.origins };
  }

  watermark() {
    return Number(this.db.prepare('SELECT coalesce(max(rowid),0) AS id FROM runs').get()?.id);
  }

  history(scope: ScopedExecution, watermark: number, before: number | undefined, limit: number) {
    const bound = before ?? watermark + 1;
    const origins = scope.profileId ? this.profileOrigins(scope) : undefined;
    const rows = scope.profileId
      ? this.db.prepare(`SELECT r.rowid AS cursor,r.data FROM runs r
          JOIN application_profile_revisions p ON p.id=${byoaProfile} AND p.revision=${byoaRevision}
          WHERE r.rowid<=? AND r.rowid<? AND ${target}='byoa' AND p.id=?
          AND json_extract(p.data,'$.tenantMarker.expectedTenant')=?
          AND json_extract(p.data,'$.origins')=?
          AND coalesce(json_extract(r.data,'$.preparedEnvelope.tenant'),?)=?
          AND json_extract(r.data,'$.authored.workflow.byoaConfig.recordType')=?
          ORDER BY r.rowid DESC LIMIT ?`).all(watermark, bound, scope.profileId, scope.tenant, origins!, scope.tenant, scope.tenant, scope.recordType, limit)
      : this.db.prepare(`SELECT r.rowid AS cursor,r.data FROM runs r WHERE r.rowid<=? AND r.rowid<?
          AND ${target}=? AND coalesce(json_extract(r.data,'$.assetInput.company'),'Local workstation')=?
          ORDER BY r.rowid DESC LIMIT ?`).all(watermark, bound, scope.target, scope.tenant, limit);
    return rows.map(row => ({ cursor: Number(row.cursor), run: runData(row as { data: unknown }) }));
  }

  scopedRun(id: string, scope: ScopedExecution, watermark: number) {
    const row = this.db.prepare('SELECT data FROM runs WHERE id=? AND rowid<=?').get(id, watermark);
    if (!row) throw new Error('Execution is outside the reviewed investigation scope.');
    const run = runData(row as { data: unknown });
    const actual = this.scope(run);
    if (actual.target !== scope.target || actual.profileId !== scope.profileId ||
      actual.tenant !== scope.tenant || actual.recordType !== scope.recordType ||
      (scope.profileId && this.profileOrigins(actual) !== this.profileOrigins(scope))) {
      throw new Error('Execution is outside the reviewed investigation scope.');
    }
    return run;
  }

  private profileOrigins(scope: ScopedExecution) {
    return JSON.stringify(scope.origins ?? this.registry.getRevision(scope.profileId!, scope.profileRevision!).origins);
  }

  private entries(runId: string, limit = 100) {
    return this.db.prepare(`SELECT id,kind,at,attempt_seq,data FROM investigation_run_evidence_v1
      WHERE run_id=? AND kind<>'investigation-read' ORDER BY id DESC LIMIT ?`).all(runId, limit).reverse().map(row => ({
      id: Number(row.id), kind: String(row.kind), at: String(row.at),
      attempt: row.attempt_seq === null ? null : Number(row.attempt_seq), data: decode<Entry['data']>(row.data),
    }));
  }

  execution(run: Run) {
    const recent = this.entries(run.id, 101);
    const truncated = recent.length > 100;
    const entries = recent.slice(-100);
    const legacyKinds = this.db.prepare('SELECT kind FROM events WHERE run_id=? ORDER BY seq DESC LIMIT 100')
      .all(run.id).map(row => String(row.kind));
    const reservation = this.registry.findReservationByRun(run.id);
    const legacy = reservation && this.registry.submissionEvidence(reservation.attempt);
    const lastApproval = entries.findLast(entry => entry.kind === 'run-transition' && entry.data.reason === 'employee-approved-draft');
    const historicalDraft = run.preparedEnvelope ?? run.assetDraft ?? run.leadDraft ?? run.draft;
    const boundLegacyApproval = run.approval && historicalDraft && run.approval.hash === historicalDraft.hash &&
      run.approval.draftId === historicalDraft.id && run.approval.version === historicalDraft.version;
    const approvedRaw = lastApproval?.data.approvedValues ??
      (boundLegacyApproval ? legacy?.approvedOperation.canonical ?? canonical(run) : undefined);
    const approved = approvedRaw && Object.fromEntries(Object.entries(approvedRaw).map(([key, value]) => [key, String(value)]));
    const reservationEntry = entries.find(entry => entry.kind === 'reservation' && entry.data.attempt === reservation?.attempt);
    // Subsequent cases cannot push the first independent observation out of the bounded event tail.
    const firstRead = (kind: string, attempt: string, condition: string) => {
      const row = this.db.prepare(`SELECT at,data FROM investigation_run_evidence_v1 WHERE run_id=? AND kind=?
        AND json_extract(data,'$.attempt')=? AND ${condition} ORDER BY id LIMIT 1`).get(run.id, kind, attempt);
      return row && { at: String(row.at), data: decode<Entry['data']>(row.data) };
    };
    const originalEntry = reservation && firstRead('submission-observation', reservation.attempt,
      "json_type(data,'$.readback')='object'");
    const firstBuiltinRead = run.approval && firstRead('independent-readback', run.approval.attempt,
      "json_type(data,'$.recordId')='text'");
    const recordId = reservation?.status === 'verified' ? reservation.storedRecordId :
      runWorkflow(run).target !== 'byoa' && run.status === 'verified-record' ? run.recordId : undefined;
    const original = originalEntry?.data.readback ? {
      recordId: originalEntry.data.readback.recordId, values: originalEntry.data.readback.observedFields,
      complete: originalEntry.data.readback.complete === true &&
        originalEntry.data.lookup?.complete === true && originalEntry.data.lookup.count === 1 &&
        originalEntry.data.lookup.matchedIds[0] === originalEntry.data.readback.recordId &&
        (!recordId || recordId === originalEntry.data.readback.recordId),
      at: originalEntry.at,
    } : firstBuiltinRead ? {
      recordId: firstBuiltinRead.data.recordId!, values: firstBuiltinRead.data.values,
      normalizedApproved: firstBuiltinRead.data.normalizedApproved,
      complete: (firstBuiltinRead.data.complete ?? Boolean(firstBuiltinRead.data.values)) &&
        (!recordId || recordId === firstBuiltinRead.data.recordId), at: firstBuiltinRead.at,
    } : undefined;
    const prepared = entries.findLast(entry => entry.kind === 'run-transition' &&
      ['prepared', 'awaiting-approval'].includes(String(entry.data.status)));
    const released = reservationEntry ?? entries.findLast(entry => entry.kind === 'run-transition' &&
      entry.data.reason === 'approval-consumed-for-posting' && entry.data.status === 'submitting');
    const operation = released ?? prepared;
    const applied = entries.filter(entry => entry.kind === 'mapping-applied' && operation?.attempt != null &&
      entry.attempt === operation.attempt && entry.id < operation.id);
    const preparationRecorded = operation?.attempt != null && entries.some(entry =>
      (preparationStarts.includes(entry.kind as typeof preparationStarts[number]) || entry.kind === 'submission-preparation-started') &&
      entry.attempt === operation.attempt);
    const quality: EvidenceQuality = preparationRecorded && !truncated ? 'exact' :
      entries.length || reservation ? 'incomplete' : run.authored || run.workflowRef ? 'derived' : 'unknown';
    const preparation = prepared && entries.find(entry => entry.kind === 'run-transition' && entry.attempt === prepared.attempt && entry.data.reviewedValues);
    const exact = prepared ?? entries.findLast(entry => entry.kind === 'run-transition');
    const subsequent = this.db.prepare(`SELECT id,at,data FROM investigation_run_evidence_v1 WHERE run_id=?
      AND kind='investigation-read' ORDER BY id DESC LIMIT 20`).all(run.id).map(row => ({
      ref: `event:${row.id}`, ...decode<{ observation: Observation }>(row.data).observation,
    }));
    return { id: run.id, status: run.status, workflow: runWorkflow(run),
      definitionHash: (exact?.data.definitionHash as string | undefined) ?? run.authored?.definitionHash,
      extractionConfigHash: run.documentExtraction?.extractionConfigHash ??
        entries.findLast(entry => entry.kind === 'extraction-configuration-used')?.data.extractionConfigHash as string | undefined,
      semanticPolicyHash: exact?.data.semanticPolicyHash as string | undefined,
      quality, truncated, entries, legacyKinds, reviewed: preparation?.data.reviewedValues,
      recordId, approved, original, subsequent, legacyReadback: legacy?.readback, applied, preparationRecorded,
      mappingPhase: released ? 'release' : 'preparation',
      extractionIssues: run.documentExtraction?.fields.filter(field =>
        field.status === 'missing' || field.status === 'ambiguous' || field.status === 'conflicting' ||
        field.status === 'invalid-format' || field.status === 'user-corrected').map(field => ({ field: field.key, status: field.status })) ?? [],
    };
  }

  revision(run: Run, version: number) {
    const ref = runWorkflow(run);
    const draft = this.library.version(ref.id, version);
    if (draft.target !== ref.target || draft.applicationProfileId !== run.authored?.workflow.applicationProfileId ||
      draft.applicationProfileRevision !== run.authored?.workflow.applicationProfileRevision) {
      throw new Error('Workflow revision is outside the reviewed profile revision.');
    }
    return draft;
  }
}

export function dependencyMatch(evidence: HistoryEvidence, dependency: Dependency): 'applied' | 'potential' | 'excluded' {
  if (dependency.kind === 'mapping') {
    if (evidence.applied.some(entry => entry.data.scope && digest(entry.data.scope) === dependency.scopeHash &&
      entry.data.field === dependency.field && entry.data.version === dependency.version)) return 'applied';
    return evidence.preparationRecorded && !evidence.truncated ? 'excluded' : 'potential';
  }
  const actual = dependency.kind === 'workflow' ? evidence.definitionHash : dependency.kind === 'extraction' ?
    evidence.extractionConfigHash : evidence.semanticPolicyHash;
  if (!actual) return 'potential';
  return actual === dependency.hash ? 'applied' : 'excluded';
}
