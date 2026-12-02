import type { DatabaseSync } from 'node:sqlite';
import { digest } from './invoice.ts';
import type { Run } from './store.ts';
import type { ByoaSubmissionEvidence, ByoaSubmissionReservation } from './byoa-registry.ts';
import { assetWorkflow, invoiceWorkflow, visualWorkflow, type Workflow } from './workflows.ts';
import { legacyApplicationProfile } from './contracts.ts';

export const preparationStarts = ['automation-started', 'workflow-dry-run-started', 'semantic-reprepare-started'] as const;
const phaseStarts = [...preparationStarts, 'submission-preparation-started', 'upload-accepted',
  'document-upload-accepted', 'asset-input-reviewed'] as const;
export const capturedEvents = new Set<string>([
  ...preparationStarts, 'document-upload-accepted', 'upload-accepted', 'asset-input-reviewed',
  'mapping-reused', 'mapping-applied', 'mapping-saved', 'mapping-quarantined',
  'semantic-attestation-reused', 'semantic-confirmation-revalidated', 'semantic-attestation-promoted',
  'semantic-attestation-quarantined', 'extraction-configuration-used', 'held-operation-checked',
  'semantic-drift-blocked', 'semantic-review-required', 'semantic-post-entry-drift',
  'conventional-failure', 'byoa-record-verified', 'approval-consumed-for-posting', 'byoa-auth-required',
  'submission-preparation-started',
]);

export function migrateInvestigationEvidence(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS investigation_run_evidence_v1 (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), attempt_seq INTEGER,
      event_seq INTEGER, kind TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS investigation_evidence_by_run_v1
      ON investigation_run_evidence_v1(run_id, id);
    CREATE INDEX IF NOT EXISTS investigation_mapping_dependency_v1
      ON investigation_run_evidence_v1(
        json_extract(data,'$.scope'), json_extract(data,'$.field'), json_extract(data,'$.version'), run_id
      ) WHERE kind='mapping-applied';
  `);
}

export function appendEvidence(db: DatabaseSync, runId: string, kind: string, data: object, eventSeq?: number) {
  const preparation = db.prepare(`SELECT max(seq) AS seq FROM events
    WHERE run_id=? AND kind IN (${phaseStarts.map(() => '?').join(',')})`).get(runId, ...phaseStarts);
  db.prepare(`INSERT INTO investigation_run_evidence_v1(run_id,attempt_seq,event_seq,kind,at,data)
    VALUES (?,?,?,?,?,?)`).run(runId, preparation?.seq ?? null, eventSeq ?? null, kind, new Date().toISOString(), JSON.stringify(data));
}

export function canonicalFields(raw: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(raw).flatMap(([key, value]) => {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return [[key, String(value)]];
    if (key === 'lines' && Array.isArray(value)) return [['lineCount', String(value.length)], ...value.flatMap((line, index) =>
      Object.entries(canonicalFields(line)).map(([field, text]) => [`lines.${index + 1}.${field}`, text]))];
    return [];
  }));
}

export function captureRunTransition(db: DatabaseSync, run: Run, reason: string, eventSeq: number) {
  const envelope = run.preparedEnvelope;
  const workflow: Workflow | undefined = run.authored?.workflow ?? [invoiceWorkflow, visualWorkflow, assetWorkflow].find(item =>
    item.id === run.workflowRef?.id && item.version === run.workflowRef.version && item.target === run.workflowRef.target);
  const extraction = run.documentExtraction;
  const builtin = run.workflowRef && run.workflowRef.target !== 'byoa' ? legacyApplicationProfile(run.workflowRef.target) : undefined;
  const draft = envelope ?? run.assetDraft ?? run.leadDraft ?? run.draft;
  const acceptedDraft = draft && run.approval && draft.id === run.approval.draftId &&
    draft.version === run.approval.version && draft.hash === run.approval.hash;
  // Reference bound inputs without duplicating raw documents, excerpts, raw model replies or session data.
  const values = envelope?.canonicalPayload ?? run.assetDraft?.payload ?? run.leadDraft?.payload ?? run.draft?.visual ?? run.draft?.invoice;
  const reviewed = run.byoaInput ?? run.assetInput ?? run.leadInput ?? run.visualInvoice ?? run.invoice;
  appendEvidence(db, run.id, 'run-transition', {
    evidenceVersion: 2, reason, status: run.status, workflow: run.workflowRef,
    definitionHash: run.authored?.definitionHash ?? (workflow && digest(workflow)),
    profileId: envelope?.profileId ?? workflow?.applicationProfileId ?? builtin?.id,
    profileRevision: envelope?.profileRevision ?? workflow?.applicationProfileRevision ?? builtin?.revision,
    tenant: envelope?.tenant ?? run.assetInput?.company ?? run.visualInvoice?.company ?? builtin?.tenantMarker.expectedTenant,
    recordType: run.authored?.workflow.byoaConfig?.recordType ?? run.workflowRef?.target, dryRun: run.authored?.dryRun,
    documentHash: extraction?.documentHash, extractionConfigHash: extraction?.extractionConfigHash,
    extractedInputsHash: extraction?.confirmedHash,
    extraction: extraction?.fields.map(field => ({ field: field.key, status: field.status,
      observed: field.normalizedValue === null ? null : digest(field.normalizedValue),
      reviewed: digest(field.currentValue), evidenceVerification: field.evidenceVerification })),
    semanticPolicyHash: run.semanticPolicyHash ?? envelope?.semanticPolicyHash,
    semantic: (run.semanticEvidence ?? envelope?.fieldEvidence)?.map(field => ({
      field: field.fieldKey, contractHash: field.contractHash, evidenceDigest: field.evidenceDigest, outcome: field.outcome,
    })),
    draft: draft && { id: draft.id, version: draft.version, hash: draft.hash },
    approval: acceptedDraft ? run.approval : undefined,
    approvedValues: acceptedDraft && reason === 'employee-approved-draft' && values ? canonicalFields(values) : undefined,
    reviewedValues: reviewed && (reason === 'automation-started' || reason === 'workflow-dry-run-started' || reason === 'semantic-reprepare-started')
      ? canonicalFields(reviewed) : undefined,
    held: envelope?.heldRequestSummary && { method: envelope.heldRequestSummary.method, hash: envelope.heldRequestSummary.payloadHash },
    recordId: run.recordId,
  }, eventSeq);
}

export function captureSubmission(db: DatabaseSync, reservation: ByoaSubmissionReservation, evidence?: ByoaSubmissionEvidence,
  kind: 'reservation' | 'submission-observation' = 'submission-observation') {
  appendEvidence(db, reservation.runId, kind, {
    reservationId: reservation.id, attempt: reservation.attempt, profileId: reservation.profileId,
    tenant: reservation.tenant, recordType: reservation.recordType, draftId: reservation.draftId,
    draftHash: reservation.draftHash, status: reservation.status, recordId: reservation.storedRecordId,
    heldHash: evidence?.approvedOperation.payloadHash, outcome: evidence?.outcome,
    lookup: evidence?.lookup && { complete: evidence.lookup.complete, count: evidence.lookup.count, matchedIds: evidence.lookup.matchedIds },
    readback: evidence?.readback,
  });
}
