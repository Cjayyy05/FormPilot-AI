import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { PreparedFieldEvidenceRecord, PreparedResultEnvelope, WorkflowProtectionStatus } from './contracts.ts';
import { workflowProtectionStatus } from './contracts.ts';
import { applyStage5MMigration } from './byoa-registry.ts';
import { applyStage5LMigration } from './semantic-store.ts';
import type { DocumentExtractionState } from './extraction.ts';
import type { Editor, Invoice } from './invoice.ts';
import type { VisualInput, VisualInvoice } from './visual/invoice.ts';
import type { VisualPreset } from './visual/target.ts';
import type { AssetDraft } from './snipe-contract.ts';
import type { Lead, LeadDraft } from './lead-contract.ts';
import { leadIdentity } from './lead-contract.ts';
import { assetWorkflow, invoiceWorkflow, visualWorkflow, workflowRef } from './workflows.ts';
import type { AssetInput, Workflow, WorkflowRef } from './workflows.ts';
import { appendEvidence, canonicalFields, capturedEvents, captureRunTransition, migrateInvestigationEvidence } from './investigation-provenance.ts';

export const layouts = ['normal', 'renamed', 'identifiers', 'legacy', 'combined', 'popup-known', 'popup', 'ambiguous', 'drift'] as const;
export type Layout = (typeof layouts)[number];
export type Status = 'extracting' | 'extraction-review' | 'ready' | 'automating' | 'recovering' | 'needs-review' |
  'awaiting-approval' | 'approved' | 'submitting' | 'verified-record' | 'submission-unknown' | 'failed' | 'prepared';
export type Draft = { id: string; version: number; hash: string; invoice: Invoice; visual?: VisualInvoice };
export type Approval = { runId: string; draftId: string; version: number; hash: string; attempt: string; at: string; actor: 'local-employee';
  target?: 'visual' | 'snipe-it' | 'espocrm' | 'byoa'; company?: string; workflow?: string };
export type RunInitiation = {
  sourceType: 'manual' | 'batch-upload' | 'email-trigger' | 'schedule';
  sourceId?: string;
  batchId?: string;
  jobId?: string;
  label?: string;
  prepPolicy?: 'manual-review' | 'auto-prepare';
  prepPolicyProvenance?: string;
};
export type Run = { id: string; filename: string; pages: number; status: Status; createdAt: string; updatedAt: string;
  extraction?: unknown; fields?: Editor; errors?: Partial<Record<keyof Editor, string>>; invoice?: Invoice;
  layout?: Layout; mode?: 'baseline' | 'hybrid'; cache?: boolean; draft?: Draft; approval?: Approval;
  target?: 'visual'; visualInput?: VisualInput; visualInvoice?: VisualInvoice; visualPreset?: VisualPreset;
  recordId?: string; failure?: string; workflowRef?: WorkflowRef; assetInput?: AssetInput; assetDraft?: AssetDraft;
  authored?: { workflow: Workflow; definitionHash: string; inputs: Record<string, string>; dryRun: boolean };
  leadInput?: Lead; leadDraft?: LeadDraft; byoaInput?: Record<string, string>; documentExtraction?: DocumentExtractionState;
  initiation?: RunInitiation;
  semanticEvidence?: PreparedFieldEvidenceRecord[];
  semanticPolicyHash?: string;
  semanticReviewId?: string;
  semanticOutcome?: 'explicit-incompatibility' | 'novel-potential-equivalence' | 'insufficient-or-conflicting';
  preparedEnvelope?: PreparedResultEnvelope };
export const runWorkflow = (run: Run) => run.workflowRef ?? workflowRef(run.target ? visualWorkflow : invoiceWorkflow);
export type Event = { at: string; kind: string; detail?: unknown };
export type Mapping = { scope: string; field: string; locator: string; evidence: string; role: string; type: string; fingerprint: string };
export type StoredMapping = Mapping & { version: number; status: 'verified' | 'quarantined'; verifiedAt: string; lastVerifiedAt?: string; lastVerifiedRun?: string; runId: string };
export type MappingRecord = Omit<StoredMapping, 'status'> & { status: 'verified' | 'quarantined' | 'superseded' };

export const now = () => new Date().toISOString();
const json = (value: unknown) => JSON.stringify(value ?? null);
const parsed = <T>(value: unknown) => JSON.parse(String(value)) as T;
export function sqlite(file: string) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000');
  return db;
}
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const result = work(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

export class RunStore {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = sqlite(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL, pdf BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT);
      CREATE INDEX IF NOT EXISTS events_by_run ON events(run_id,seq);
      CREATE TABLE IF NOT EXISTS mappings (scope TEXT NOT NULL, field TEXT NOT NULL, version INTEGER NOT NULL,
        status TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,field,version));
      CREATE TABLE IF NOT EXISTS asset_submissions (target TEXT NOT NULL, tag TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
        attempt TEXT UNIQUE NOT NULL, PRIMARY KEY(target,tag));`);
    applyStage5LMigration(this.db);
    applyStage5MMigration(this.db);
    migrateInvestigationEvidence(this.db);
  }

  create(filename: string, pages: number, pdf: Buffer, target?: Run['target']) {
    const run: Run = { id: randomUUID(), filename, pages, status: 'extracting', createdAt: now(), updatedAt: now(),
      workflowRef: workflowRef(target ? visualWorkflow : invoiceWorkflow), ...(target ? { target } : {}) };
    return transaction(this.db, () => {
      this.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(run.id, run.status, json(run), pdf);
      const seq = this.event(run.id, 'upload-accepted', { pages, documentHash: createHash('sha256').update(pdf).digest('hex') });
      captureRunTransition(this.db, run, 'upload-accepted', seq);
      return run;
    });
  }
  createAsset(assetInput: AssetInput) {
    const at = now();
    const run: Run = { id: randomUUID(), filename: assetInput.assetTag, pages: 0, status: 'ready',
      createdAt: at, updatedAt: at, workflowRef: workflowRef(assetWorkflow), assetInput };
    return transaction(this.db, () => {
      this.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(run.id, run.status, json(run), Buffer.alloc(0));
      const seq = this.event(run.id, 'asset-input-reviewed', { source: 'manual', workflow: run.workflowRef });
      captureRunTransition(this.db, run, 'asset-input-reviewed', seq);
      return run;
    });
  }
  // The caller includes this insert and its event in the workflow-library transaction.
  insertAuthored(authored: NonNullable<Run['authored']>, values: Pick<Run, 'assetInput' | 'leadInput' | 'byoaInput' | 'fields' | 'invoice'>, resolution?: Pick<Run, 'mode' | 'cache' | 'layout'>) {
    const at = now();
    const run: Run = { id: randomUUID(), filename: values.assetInput?.assetTag ?? values.leadInput?.accountName ?? values.invoice?.invoiceNumber ?? Object.values(values.byoaInput ?? {})[0] ?? authored.workflow.name, pages: 0,
      status: 'automating', createdAt: at, updatedAt: at, workflowRef: workflowRef(authored.workflow), authored, ...values,
      ...(values.invoice ? { layout: 'normal' as const, mode: 'baseline' as const, cache: false } : {}), ...resolution };
    this.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(run.id, run.status, json(run), Buffer.alloc(0));
    const kind = authored.dryRun ? 'workflow-dry-run-started' : 'automation-started';
    const seq = this.event(run.id, kind, { workflow: run.workflowRef, definitionHash: authored.definitionHash });
    captureRunTransition(this.db, run, kind, seq);
    return run;
  }
  createAuthoredDocument(params: {
    filename: string;
    pages: number;
    pdf: Buffer;
    authored: NonNullable<Run['authored']>;
    documentExtraction: DocumentExtractionState;
    initiation?: RunInitiation;
    mode?: Run['mode'];
    cache?: Run['cache'];
  }) {
    const at = now();
    const ref: WorkflowRef = { ...workflowRef(params.authored.workflow), inputSource: 'Document extraction' };
    const run: Run = {
      id: randomUUID(),
      filename: params.filename,
      pages: params.pages,
      status: 'extracting',
      createdAt: at,
      updatedAt: at,
      workflowRef: ref,
      authored: params.authored,
      documentExtraction: params.documentExtraction,
      ...(params.initiation ? { initiation: params.initiation } : {}),
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.cache !== undefined ? { cache: params.cache } : {}),
    };
    return transaction(this.db, () => {
      this.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(run.id, run.status, json(run), params.pdf);
      const seq = this.event(run.id, 'document-upload-accepted', {
        pages: params.pages,
        documentHash: params.documentExtraction.documentHash,
        hasSelectableText: params.documentExtraction.hasSelectableText,
        workflow: ref,
        definitionHash: params.authored.definitionHash,
        extractionConfigHash: params.documentExtraction.extractionConfigHash,
        ...(params.initiation ? { initiation: params.initiation } : {}),
      });
      captureRunTransition(this.db, run, 'document-upload-accepted', seq);
      return run;
    });
  }
  get(id: string) {
    const row = this.db.prepare('SELECT data FROM runs WHERE id=?').get(id);
    if (!row) throw new Error('Run was not found.');
    return parsed<Run>(row.data);
  }
  pdf(id: string) {
    const row = this.db.prepare('SELECT pdf FROM runs WHERE id=?').get(id);
    if (!row) throw new Error('Run was not found.');
    return Buffer.from(row.pdf as Uint8Array);
  }
  list() {
    return this.db.prepare('SELECT data FROM runs ORDER BY rowid DESC LIMIT 100').all().map(row => {
      const run = parsed<Run>(row.data);
      const { id, filename, createdAt, updatedAt, status, recordId, layout, mode, cache, failure } = run;
      const events = this.db.prepare("SELECT kind,json_extract(detail,'$.source') AS source FROM events WHERE run_id=? AND kind IN ('workflow-recovery-request','live-recovery','recovery-validated','mapping-reused','mapping-saved','mapping-quarantined','modal-dismissed','visual-recovery-request','visual-grounding-executed','semantic-drift-blocked','semantic-review-required','semantic-attestation-reused','semantic-post-entry-drift') ORDER BY seq").all(id);
      const count = (kind: string) => events.filter(item => item.kind === kind).length;
      const workflowRequests = events.filter(event => event.kind === 'workflow-recovery-request');
      const injectedRecoveryCount = workflowRequests.filter(event=>event.source==='injected').length;
      const liveRecoveryCount = count('live-recovery') + count('visual-recovery-request') + workflowRequests.filter(event=>event.source==='gemini').length;
      const recoveryValidatedCount = count('recovery-validated') + count('visual-grounding-executed');
      const reusedCount = count('mapping-reused');
      const savedMappingCount = count('mapping-saved');
      const quarantinedCount = count('mapping-quarantined');
      const modalDismissedCount = count('modal-dismissed');
      const semanticBlockedCount = count('semantic-drift-blocked') + count('semantic-post-entry-drift');
      const semanticReviewCount = count('semantic-review-required');
      const semanticReusedCount = count('semantic-attestation-reused');
      const protectionStatus: WorkflowProtectionStatus = workflowProtectionStatus(run.authored?.workflow.semanticPolicy);
      const recoveryCount = liveRecoveryCount + injectedRecoveryCount + reusedCount + modalDismissedCount;
      const invoice = run.draft?.invoice ?? run.invoice;
      return {
        id, filename, createdAt, updatedAt, status, recordId, recoveryCount,
        layout, mode, cache, failure, target: run.target, workflowRef: runWorkflow(run), assetName: run.assetInput?.assetName,
        hasDocumentExtraction: Boolean(run.documentExtraction),
        approved: Boolean(run.approval), draftVerified: Boolean(run.draft || run.assetDraft || run.leadDraft || run.preparedEnvelope),
        supplier: invoice?.supplier ?? run.fields?.supplier ?? undefined,
        invoiceNumber: invoice?.invoiceNumber ?? run.fields?.invoiceNumber ?? undefined,
        currency: invoice?.currency ?? run.fields?.currency ?? undefined,
        totalMinor: invoice?.totalMinor,
        leadAccount: run.leadInput?.accountName,
        initiation: run.initiation,
        protectionStatus,
        semanticOutcome: run.semanticOutcome,
        semanticReviewId: run.semanticReviewId,
        semanticBlockedCount, semanticReviewCount, semanticReusedCount,
        liveRecoveryCount, injectedRecoveryCount, recoveryValidatedCount, reusedCount, savedMappingCount, quarantinedCount, modalDismissedCount,
      };
    });
  }
  events(id: string): Event[] {
    return this.db.prepare('SELECT at,kind,detail FROM events WHERE run_id=? ORDER BY seq').all(id).map(row => ({
      at: String(row.at), kind: String(row.kind), detail: parsed(row.detail),
    }));
  }
  event(id: string, kind: string, detail?: unknown) {
    if (capturedEvents.has(kind) && !this.db.isTransaction) {
      return transaction(this.db, () => this.insertEvent(id, kind, detail));
    }
    return this.insertEvent(id, kind, detail);
  }
  private insertEvent(id: string, kind: string, detail?: unknown) {
    const result = this.db.prepare('INSERT INTO events (run_id,at,kind,detail) VALUES (?,?,?,?)').run(id, now(), kind, json(detail));
    const seq = Number(result.lastInsertRowid);
    if (capturedEvents.has(kind)) {
      const source = (detail ?? {}) as Record<string, unknown>;
      const data = Object.fromEntries(['scope', 'field', 'version', 'screen', 'phase', 'evidenceDigest', 'attestationId',
        'contractHash', 'recordId', 'attempt', 'outcome', 'purpose', 'profileId', 'documentHash', 'extractionConfigHash', 'definitionHash', 'source', 'step', 'pageId',
        'payloadHash', 'method', 'path']
        .filter(key => typeof source[key] === 'string' || typeof source[key] === 'number').map(key => [key, source[key]]));
      appendEvidence(this.db, id, kind, data, seq);
    }
    return seq;
  }
  observeStoredRecord(run: Run, recordId: string, fields?: Record<string, unknown>, complete = Boolean(fields),
    normalizedApproved?: Record<string, string>) {
    if (!run.approval) throw new Error('An approved attempt is required for stored record provenance.');
    appendEvidence(this.db, run.id, 'independent-readback', { attempt: run.approval.attempt, recordId, complete,
      values: fields && canonicalFields(fields), normalizedApproved });
  }
  observeReleaseSemantics(run: Run, fields: PreparedFieldEvidenceRecord[]) {
    appendEvidence(this.db, run.id, 'release-semantics', { attempt: run.approval?.attempt, policyHash: run.semanticPolicyHash,
      fields: fields.map(({ fieldKey, contractHash, evidenceDigest, outcome }) => ({ fieldKey, contractHash, evidenceDigest, outcome })) });
  }
  update(id: string, allowed: readonly Status[], change: Partial<Run>, kind: string, detail?: unknown) {
    return transaction(this.db, () => {
      const prior = this.get(id);
      if (!allowed.includes(prior.status)) throw new Error(`Run is ${prior.status}; this action is unavailable.`);
      const run = { ...prior, ...change, updatedAt: now() };
      this.db.prepare('UPDATE runs SET status=?,data=? WHERE id=?').run(run.status, json(run), id);
      const seq = this.event(id, kind, detail);
      captureRunTransition(this.db, run, kind, seq);
      return run;
    });
  }
  assetAttempt(tag: string) {
    return this.db.prepare('SELECT run_id AS runId, attempt FROM asset_submissions WHERE target=? AND tag=?')
      .get(assetWorkflow.target, tag.toUpperCase());
  }
  leadAttempt(identity: string) {
    return this.db.prepare("SELECT run_id AS runId, attempt FROM asset_submissions WHERE target='espocrm' AND tag=?").get(identity);
  }
  beginLeadSubmission(id: string, attempt: string) {
    return transaction(this.db, () => {
      const prior = this.get(id);
      if(prior.status !== 'approved' || prior.approval?.target !== 'espocrm' || prior.approval.attempt !== attempt || !prior.leadDraft)
        throw new Error('Lead approval is stale.');
      this.db.prepare("INSERT INTO asset_submissions VALUES ('espocrm',?,?,?)").run(leadIdentity(prior.leadDraft.payload), id, attempt);
      const run: Run = {...prior, status:'submitting', updatedAt: now()};
      this.db.prepare('UPDATE runs SET status=?,data=? WHERE id=?').run(run.status,json(run),id);
      const seq = this.event(id,'approval-consumed-for-posting',{attempt});
      captureRunTransition(this.db, run, 'approval-consumed-for-posting', seq);
      return run;
    });
  }
  beginAssetSubmission(id: string, attempt: string) {
    return transaction(this.db, () => {
      const prior = this.get(id);
      if (prior.status !== 'approved' || prior.approval?.attempt !== attempt || !prior.assetDraft) throw new Error('Asset approval is stale.');
      const tag = prior.assetDraft.payload.assetTag;
      if (this.assetAttempt(tag)) throw new Error('An asset submission attempt already exists. Reconcile its execution.');
      this.db.prepare('INSERT INTO asset_submissions VALUES (?,?,?,?)').run(assetWorkflow.target, tag.toUpperCase(), id, attempt);
      const run: Run = { ...prior, status: 'submitting', updatedAt: now() };
      this.db.prepare('UPDATE runs SET status=?,data=? WHERE id=?').run(run.status, json(run), id);
      const seq = this.event(id, 'approval-consumed-for-posting', { attempt });
      captureRunTransition(this.db, run, 'approval-consumed-for-posting', seq);
      return run;
    });
  }
  recoverInterrupted(hasByoaReservation: (id: string) => boolean = () => false) {
    for (const row of this.db.prepare("SELECT id,status FROM runs WHERE status IN ('extracting','automating','recovering','approved','submitting')").all()) {
      const status = row.status as Status;
      const byoaReserved = (status === 'submitting' || status === 'approved') && hasByoaReservation(String(row.id));
      const uncertain = status === 'submitting' || byoaReserved;
      this.update(String(row.id), [status], { status: uncertain ? 'submission-unknown' : 'needs-review',
        failure: uncertain ? 'Submission was interrupted. Reconcile the attempt before taking further action.' : 'Workflow was interrupted before completion. Review the saved state.',
        ...(uncertain ? {} : { approval: undefined }) }, 'restart-interruption');
    }
  }
  mappings(scope: string) {
    return this.db.prepare("SELECT data FROM mappings WHERE scope=? AND status='verified'").all(scope).map(row => parsed<StoredMapping>(row.data));
  }
  allMappings(): MappingRecord[] {
    return this.db.prepare('SELECT status, data FROM mappings ORDER BY scope, field, version DESC').all().map(row => {
      const item = parsed<StoredMapping>(row.data);
      return { ...item, status: String(row.status) as MappingRecord['status'] };
    });
  }
  saveMappings(runId: string, entries: Mapping[]) {
    const reused = this.events(runId).filter(event => event.kind === 'mapping-reused').map(event => event.detail as Partial<StoredMapping>).filter(item => item?.scope);
    if (!entries.length && !reused.length) return;
    transaction(this.db, () => {
      const run = this.get(runId);
      const verifiedPrepOnly = run.status === 'prepared' && Boolean(run.preparedEnvelope) && !run.authored?.dryRun;
      if (run.status !== 'awaiting-approval' && !verifiedPrepOnly) throw new Error('Only verified drafts may contribute mappings.');
      for (const item of reused) {
        const row = this.db.prepare("SELECT data FROM mappings WHERE scope=? AND field=? AND version=? AND status='verified'").get(item.scope!,item.field!,item.version!);
        if (row) this.db.prepare("UPDATE mappings SET data=? WHERE scope=? AND field=? AND version=? AND status='verified'").run(
          json({...parsed<StoredMapping>(row.data),lastVerifiedAt:now(),lastVerifiedRun:runId}),item.scope!,item.field!,item.version!);
      }
      for (const item of entries) {
        const previous = this.db.prepare('SELECT max(version) AS version FROM mappings WHERE scope=? AND field=?').get(item.scope, item.field);
        this.db.prepare("UPDATE mappings SET status='superseded' WHERE scope=? AND field=? AND status='verified'").run(item.scope, item.field);
        const entry: StoredMapping = { ...item, status: 'verified', version: Number(previous?.version ?? 0) + 1, verifiedAt: now(), runId };
        this.db.prepare('INSERT INTO mappings VALUES (?,?,?,?,?)').run(entry.scope, entry.field, entry.version, entry.status, json(entry));
        this.event(runId, 'mapping-saved', entry);
      }
    });
  }
  quarantine(runId: string, entry: StoredMapping, reason: string) {
    transaction(this.db, () => {
      const changed = this.db.prepare("UPDATE mappings SET status='quarantined',data=? WHERE scope=? AND field=? AND version=? AND status='verified'")
        .run(json({ ...entry, status: 'quarantined' }), entry.scope, entry.field, entry.version);
      if (changed.changes) this.event(runId, 'mapping-quarantined', { field: entry.field, scope: entry.scope, version: entry.version, reason });
    });
  }
}
