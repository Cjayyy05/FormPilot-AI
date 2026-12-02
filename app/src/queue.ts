import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkflowDraft } from './authoring-model.ts';
import { definition, instantiate, validateDraft } from './authoring-validation.ts';
import type { Adviser, Stage3Meter } from './gemini.ts';
import {
  buildExtractionRequest,
  buildInitialExtractionState,
  inspectPdfDocument,
  reviewExtractedInputs,
  validateExtractionResponse,
} from './extraction.ts';
import { digest, editorFromExtraction, maxPdfBytes, rawExtractionSchema, validateEditor } from './invoice.ts';
import { ByoaAuthRequiredError, ByoaProfileRevokedError } from './byoa-registry.ts';
import type { PreparedFieldEvidenceRecord, PreparedResultEnvelope } from './contracts.ts';
import { workflowProtectionStatus } from './contracts.ts';
import { SemanticDriftError } from './semantic-guard.ts';
import type { SemanticStore } from './semantic-store.ts';
import type { NotificationService } from './notifications.ts';
import { now, runWorkflow, transaction } from './store.ts';
import type { Run, RunInitiation, RunStore } from './store.ts';
import type { WorkflowLibrary } from './workflow-library.ts';
import { assetWorkflow, invoiceWorkflow } from './workflows.ts';

export const MAX_BATCH_FILES = 20;
export const MAX_BATCH_TOTAL_BYTES = 40 * 1024 * 1024;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_LEASE_MS = 120_000;

export const queueJobStates = [
  'queued',
  'extracting',
  'needs-input-review',
  'preparing',
  'awaiting-approval',
  'prepared-completed',
  'verified-completed',
  'retry-scheduled',
  'paused',
  'failed',
  'cancelled',
  'submission-uncertain',
] as const;

export type QueueJobState = (typeof queueJobStates)[number];
export type SourceType = 'batch-upload' | 'email-trigger' | 'schedule';
export type PrepPolicy = 'manual-review' | 'auto-prepare';
export type FailureClass =
  | 'invalid-pdf'
  | 'missing-input'
  | 'unsupported-control'
  | 'temporary-provider'
  | 'target-offline'
  | 'budget-exhausted'
  | 'invalid-workflow'
  | 'submission-uncertain'
  | 'duplicate'
  | 'cancelled'
  | 'semantic-conflict'
  | 'semantic-review-required'
  | 'auth-required'
  | 'profile-revoked'
  | 'other';

export type BatchStatus = 'active' | 'paused' | 'completed' | 'completed-with-exceptions' | 'cancelled';

export type BatchRecord = {
  id: string;
  name: string;
  sourceType: SourceType;
  sourceId: string | null;
  workflowId: string;
  workflowVersion: number;
  workflowName: string;
  target: string;
  definitionHash: string;
  prepPolicy: PrepPolicy;
  executionMode: 'hybrid' | 'baseline';
  cache: boolean;
  status: BatchStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  counts: {
    total: number;
    queued: number;
    active: number;
    needsReview: number;
    awaitingApproval: number;
    prepared: number;
    verified: number;
    duplicates: number;
    failed: number;
    paused: number;
    cancelled: number;
    uncertain: number;
  };
};

export type QueueJobRecord = {
  id: string;
  batchId: string | null;
  sourceType: SourceType;
  sourceId: string;
  sourceRef: Record<string, unknown> | null;
  filename: string;
  documentId: string;
  documentSha256: string;
  pages: number;
  workflowId: string;
  workflowVersion: number;
  definitionHash: string;
  extractionConfigHash: string | null;
  executionMode: 'hybrid' | 'baseline';
  cache: boolean;
  prepPolicy: PrepPolicy;
  prepPolicyProvenance: Record<string, unknown> | null;
  state: QueueJobState;
  runId: string | null;
  duplicateOfJobId: string | null;
  duplicateOfRunId: string | null;
  duplicateKind: 'exact-document' | 'attachment-repeat' | 'reprocess-authorized' | null;
  attempts: number;
  maxAttempts: number;
  retryEligible: boolean;
  nextRetryAt: string | null;
  failureClass: FailureClass | null;
  failureReason: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  evidenceRefs: Record<string, unknown> | null;
};

export type EnqueueDocumentInput = {
  batchId?: string | null;
  sourceType: SourceType;
  sourceId: string;
  sourceRef?: Record<string, unknown>;
  filename: string;
  bytes: Buffer;
  workflowId: string;
  workflowVersion: number;
  prepPolicy: PrepPolicy;
  prepPolicyProvenance?: Record<string, unknown>;
  executionMode?: 'hybrid' | 'baseline';
  cache?: boolean;
  allowReprocess?: boolean;
  duplicateKindHint?: 'exact-document' | 'attachment-repeat';
  layout?: Run['layout'];
};

export type WorkflowExecutorPort = {
  enter(run: Run): Promise<{
    draft?: Run['draft'];
    assetDraft?: Run['assetDraft'];
    leadDraft?: Run['leadDraft'];
    preparedEnvelope?: PreparedResultEnvelope;
    semanticEvidence?: PreparedFieldEvidenceRecord[];
    semanticPolicyHash?: string;
    pending: Parameters<RunStore['saveMappings']>[1];
  }>;
  closeSession?(): Promise<void>;
};

export type QueueManagerDeps = {
  store: RunStore;
  semanticStore?: SemanticStore;
  library: WorkflowLibrary;
  meter: Stage3Meter;
  adviser: Adviser;
  byoaAdviser?: Adviser;
  notifications: NotificationService;
  resolveExecutor: (run: Run) => WorkflowExecutorPort;
  isManualBusy?: () => boolean;
  checkDraftStale?: (run: Run) => string | null;
  clock?: () => Date;
  workerIntervalMs?: number;
  retryDelaysMs?: readonly number[];
  stage5jRestriction?: boolean;
  onJobTransition?: (job: QueueJobRecord) => void;
};

export function classifyFailure(message: string): { failureClass: FailureClass; retryEligible: boolean } {
  const lower = message.toLowerCase();
  if (/budget exhausted|consecutive provider failures|pricing window|allowance|exceeded the estimated stage budget/.test(lower)) {
    return { failureClass: 'budget-exhausted', retryEligible: true };
  }
  if (/not a complete pdf|corrupt, encrypted|pdf of at most|containing one to \d+ page|upload a pdf|application\/pdf/.test(lower)) {
    return { failureClass: 'invalid-pdf', retryEligible: false };
  }
  if (/unavailable|econnrefused|docker desktop|could not sign in|espocrm read-only qualification|configure the local crm|snipe-it docker project/.test(lower)) {
    return { failureClass: 'target-offline', retryEligible: true };
  }
  if (/gemini request failed or timed out|recovery provider timed out|http 429|http 500|http 502|http 503|http 504/.test(lower)) {
    return { failureClass: 'temporary-provider', retryEligible: true };
  }
  if (/already exists|duplicate|reserved/.test(lower)) {
    return { failureClass: 'duplicate', retryEligible: false };
  }
  if (/archived|extraction is not enabled|definition did not match|published workflow version is unavailable|workflow version/.test(lower)) {
    return { failureClass: 'invalid-workflow', retryEligible: false };
  }
  if (/ambiguous|conflicting|missing|confirm all required|review the uploaded document|live gemini is paused|requires manual/.test(lower)) {
    return { failureClass: 'missing-input', retryEligible: false };
  }
  if (/recovery stopped|conventional resolution|no qualified|incompatible|unsupported|control|locator|abstain|readback|canonical|differs/.test(lower)) {
    return { failureClass: 'unsupported-control', retryEligible: false };
  }
  return { failureClass: 'other', retryEligible: false };
}

function safeErr(error: unknown): string {
  return error instanceof Error ? error.message.split('\n')[0]!.slice(0, 250) : 'Unexpected queue failure.';
}

function sanitizeFilename(name: string): string {
  const clean = name.split(/[\\/]/).at(-1)?.replace(/[^a-zA-Z0-9_. -]/g, '_').trim().slice(0, 120);
  return clean || 'document.pdf';
}

export class QueueManager {
  private readonly db: DatabaseSync;
  private readonly deps: QueueManagerDeps;
  private readonly workerId = `worker-${randomUUID().slice(0, 8)}`;
  private readonly clock: () => Date;
  private readonly retryDelaysMs: readonly number[];
  private readonly activeTargets = new Set<string>();
  private readonly activeJobPromises = new Set<Promise<void>>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private pumping = false;
  private pauseNoticeSent = false;

  // Test hook for controlled interruption / fault injection
  public testHooks?: {
    beforeExtract?: (job: QueueJobRecord) => Promise<void> | void;
    afterExtract?: (job: QueueJobRecord) => Promise<void> | void;
    beforePrepare?: (job: QueueJobRecord) => Promise<void> | void;
  };

  constructor(deps: QueueManagerDeps) {
    this.deps = deps;
    this.db = deps.store.db;
    this.clock = deps.clock ?? (() => new Date());
    this.retryDelaysMs = deps.retryDelaysMs ?? [2_000, 5_000, 10_000];

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT,
        workflow_id TEXT NOT NULL,
        workflow_version INTEGER NOT NULL,
        workflow_name TEXT NOT NULL,
        target TEXT NOT NULL,
        definition_hash TEXT NOT NULL,
        prep_policy TEXT NOT NULL DEFAULT 'manual-review',
        execution_mode TEXT NOT NULL DEFAULT 'hybrid',
        cache INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        meta TEXT
      );

      CREATE TABLE IF NOT EXISTS queue_jobs (
        id TEXT PRIMARY KEY,
        batch_id TEXT REFERENCES batches(id),
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_ref TEXT,
        filename TEXT NOT NULL,
        document_id TEXT NOT NULL,
        document_sha256 TEXT NOT NULL,
        pdf BLOB NOT NULL,
        pages INTEGER NOT NULL DEFAULT 0,
        workflow_id TEXT NOT NULL,
        workflow_version INTEGER NOT NULL,
        definition_hash TEXT NOT NULL,
        extraction_config_hash TEXT,
        execution_mode TEXT NOT NULL DEFAULT 'hybrid',
        cache INTEGER NOT NULL DEFAULT 1,
        prep_policy TEXT NOT NULL DEFAULT 'manual-review',
        prep_policy_provenance TEXT,
        state TEXT NOT NULL,
        run_id TEXT REFERENCES runs(id),
        duplicate_of_job_id TEXT,
        duplicate_of_run_id TEXT,
        duplicate_kind TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        retry_eligible INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        failure_class TEXT,
        failure_reason TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        layout TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        evidence_refs TEXT
      );
      CREATE INDEX IF NOT EXISTS queue_jobs_state_idx ON queue_jobs(state, next_retry_at);
      CREATE INDEX IF NOT EXISTS queue_jobs_batch_idx ON queue_jobs(batch_id, created_at);
      CREATE INDEX IF NOT EXISTS queue_jobs_doc_wf_idx ON queue_jobs(document_sha256, workflow_id, workflow_version);
      CREATE INDEX IF NOT EXISTS queue_jobs_source_idx ON queue_jobs(source_type, source_id);
      CREATE INDEX IF NOT EXISTS queue_jobs_run_idx ON queue_jobs(run_id);
    `);
  }

  private ts(): string {
    return this.clock().toISOString();
  }

  private resolvePublishedWorkflow(workflowId: string, workflowVersion: number): {
    kind: 'authored' | 'builtin-invoice';
    workflowName: string;
    target: string;
    definitionHash: string;
    extractionConfigHash: string | null;
    maxPages: number;
    draft?: WorkflowDraft;
  } {
    if (workflowId === invoiceWorkflow.id && workflowVersion === invoiceWorkflow.version) {
      return {
        kind: 'builtin-invoice',
        workflowName: invoiceWorkflow.name,
        target: invoiceWorkflow.target,
        definitionHash: digest(invoiceWorkflow),
        extractionConfigHash: null,
        maxPages: 3,
      };
    }
    const entry = this.deps.library.get(workflowId);
    if (entry.archived) throw new Error('This workflow has been archived.');
    const published = this.deps.library.version(workflowId, workflowVersion);
    this.deps.library.assertBackgroundEligible(published);
    if (!published.extraction?.enabled) {
      throw new Error('Document extraction is not enabled for this published workflow version.');
    }
    const issues = validateDraft(published);
    if (issues.length) throw new Error(issues[0]);
    return {
      kind: 'authored',
      workflowName: published.name,
      target: published.target,
      definitionHash: digest(published),
      extractionConfigHash: digest(published.extraction),
      maxPages: published.extraction.maxPages ?? 3,
      draft: published,
    };
  }

  private mapJob(row: Record<string, unknown>): QueueJobRecord {
    return {
      id: String(row.id),
      batchId: row.batch_id ? String(row.batch_id) : null,
      sourceType: String(row.source_type) as SourceType,
      sourceId: String(row.source_id),
      sourceRef: row.source_ref ? (JSON.parse(String(row.source_ref)) as Record<string, unknown>) : null,
      filename: String(row.filename),
      documentId: String(row.document_id),
      documentSha256: String(row.document_sha256),
      pages: Number(row.pages ?? 0),
      workflowId: String(row.workflow_id),
      workflowVersion: Number(row.workflow_version),
      definitionHash: String(row.definition_hash),
      extractionConfigHash: row.extraction_config_hash ? String(row.extraction_config_hash) : null,
      executionMode: (String(row.execution_mode) === 'baseline' ? 'baseline' : 'hybrid'),
      cache: Boolean(row.cache),
      prepPolicy: (String(row.prep_policy) === 'auto-prepare' ? 'auto-prepare' : 'manual-review'),
      prepPolicyProvenance: row.prep_policy_provenance ? (JSON.parse(String(row.prep_policy_provenance)) as Record<string, unknown>) : null,
      state: String(row.state) as QueueJobState,
      runId: row.run_id ? String(row.run_id) : null,
      duplicateOfJobId: row.duplicate_of_job_id ? String(row.duplicate_of_job_id) : null,
      duplicateOfRunId: row.duplicate_of_run_id ? String(row.duplicate_of_run_id) : null,
      duplicateKind: row.duplicate_kind ? (String(row.duplicate_kind) as QueueJobRecord['duplicateKind']) : null,
      attempts: Number(row.attempts ?? 0),
      maxAttempts: Number(row.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
      retryEligible: Boolean(row.retry_eligible),
      nextRetryAt: row.next_retry_at ? String(row.next_retry_at) : null,
      failureClass: row.failure_class ? (String(row.failure_class) as FailureClass) : null,
      failureReason: row.failure_reason ? String(row.failure_reason) : null,
      leaseOwner: row.lease_owner ? String(row.lease_owner) : null,
      leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
      cancelRequested: Boolean(row.cancel_requested),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
      evidenceRefs: row.evidence_refs ? (JSON.parse(String(row.evidence_refs)) as Record<string, unknown>) : null,
    };
  }

  private computeBatchCounts(batchId: string): BatchRecord['counts'] {
    const rows = this.db.prepare('SELECT state, failure_class FROM queue_jobs WHERE batch_id=?').all(batchId);
    const counts: BatchRecord['counts'] = {
      total: rows.length,
      queued: 0,
      active: 0,
      needsReview: 0,
      awaitingApproval: 0,
      prepared: 0,
      verified: 0,
      duplicates: 0,
      failed: 0,
      paused: 0,
      cancelled: 0,
      uncertain: 0,
    };
    for (const row of rows) {
      const state = String(row.state) as QueueJobState;
      const fc = row.failure_class ? String(row.failure_class) : null;
      if (state === 'queued' || state === 'retry-scheduled') counts.queued++;
      else if (state === 'extracting' || state === 'preparing') counts.active++;
      else if (state === 'needs-input-review') counts.needsReview++;
      else if (state === 'awaiting-approval') counts.awaitingApproval++;
      else if (state === 'prepared-completed') counts.prepared++;
      else if (state === 'verified-completed') counts.verified++;
      else if (state === 'paused') counts.paused++;
      else if (state === 'cancelled') counts.cancelled++;
      else if (state === 'submission-uncertain') counts.uncertain++;
      else if (state === 'failed') {
        if (fc === 'duplicate') counts.duplicates++;
        else counts.failed++;
      }
    }
    return counts;
  }

  private mapBatch(row: Record<string, unknown>): BatchRecord {
    const id = String(row.id);
    return {
      id,
      name: String(row.name),
      sourceType: String(row.source_type) as SourceType,
      sourceId: row.source_id ? String(row.source_id) : null,
      workflowId: String(row.workflow_id),
      workflowVersion: Number(row.workflow_version),
      workflowName: String(row.workflow_name),
      target: String(row.target),
      definitionHash: String(row.definition_hash),
      prepPolicy: String(row.prep_policy) === 'auto-prepare' ? 'auto-prepare' : 'manual-review',
      executionMode: String(row.execution_mode) === 'baseline' ? 'baseline' : 'hybrid',
      cache: Boolean(row.cache),
      status: String(row.status) as BatchStatus,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
      counts: this.computeBatchCounts(id),
    };
  }

  createBatch(params: {
    name: string;
    sourceType: SourceType;
    sourceId?: string | null;
    workflowId: string;
    workflowVersion: number;
    prepPolicy: PrepPolicy;
    executionMode?: 'hybrid' | 'baseline';
    cache?: boolean;
    meta?: Record<string, unknown>;
  }): BatchRecord {
    const wf = this.resolvePublishedWorkflow(params.workflowId, params.workflowVersion);
    const id = randomUUID();
    const at = this.ts();
    this.db.prepare(`
      INSERT INTO batches (id, name, source_type, source_id, workflow_id, workflow_version, workflow_name, target, definition_hash, prep_policy, execution_mode, cache, status, created_at, updated_at, meta)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?)
    `).run(
      id,
      params.name.trim().slice(0, 120) || 'Document batch',
      params.sourceType,
      params.sourceId ?? null,
      params.workflowId,
      params.workflowVersion,
      wf.workflowName,
      wf.target,
      wf.definitionHash,
      params.prepPolicy,
      params.executionMode ?? 'hybrid',
      (params.cache ?? true) ? 1 : 0,
      at,
      at,
      params.meta ? JSON.stringify(params.meta) : null,
    );
    return this.getBatch(id);
  }

  getBatch(id: string): BatchRecord {
    const row = this.db.prepare('SELECT * FROM batches WHERE id=?').get(id);
    if (!row) throw new Error('Batch was not found.');
    return this.mapBatch(row);
  }

  listBatches(limit = 50): BatchRecord[] {
    return this.db.prepare('SELECT * FROM batches ORDER BY rowid DESC LIMIT ?').all(limit).map(r => this.mapBatch(r));
  }

  getBatchDetail(id: string): { batch: BatchRecord; jobs: QueueJobRecord[] } {
    const batch = this.getBatch(id);
    const jobs = this.db.prepare('SELECT * FROM queue_jobs WHERE batch_id=? ORDER BY rowid ASC').all(id).map(r => this.mapJob(r));
    return { batch, jobs };
  }

  getJob(id: string): QueueJobRecord {
    const row = this.db.prepare('SELECT * FROM queue_jobs WHERE id=?').get(id);
    if (!row) throw new Error('Queue job was not found.');
    return this.mapJob(row);
  }

  findJobByRunId(runId: string): QueueJobRecord | undefined {
    const row = this.db.prepare('SELECT * FROM queue_jobs WHERE run_id=? ORDER BY rowid DESC LIMIT 1').get(runId);
    return row ? this.mapJob(row) : undefined;
  }

  listJobs(filter?: { state?: QueueJobState; batchId?: string; limit?: number }): QueueJobRecord[] {
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 100));
    if (filter?.batchId) {
      return this.db.prepare('SELECT * FROM queue_jobs WHERE batch_id=? ORDER BY rowid DESC LIMIT ?').all(filter.batchId, limit).map(r => this.mapJob(r));
    }
    if (filter?.state) {
      return this.db.prepare('SELECT * FROM queue_jobs WHERE state=? ORDER BY rowid DESC LIMIT ?').all(filter.state, limit).map(r => this.mapJob(r));
    }
    return this.db.prepare('SELECT * FROM queue_jobs ORDER BY rowid DESC LIMIT ?').all(limit).map(r => this.mapJob(r));
  }

  /**
   * Enqueues one document into the persistent SQLite queue.
   * Performs source-id idempotency, document-level duplicate detection, and PDF validation.
   */
  async enqueueDocument(input: EnqueueDocumentInput): Promise<{ job: QueueJobRecord; deduplicated: boolean }> {
    const filename = sanitizeFilename(input.filename);
    const documentSha256 = createHash('sha256').update(input.bytes).digest('hex');
    const wf = this.resolvePublishedWorkflow(input.workflowId, input.workflowVersion);

    // 1. Source identity idempotency (same submission/delivery retried)
    const existingBySource = this.db.prepare(
      'SELECT * FROM queue_jobs WHERE source_type=? AND source_id=? ORDER BY rowid DESC LIMIT 1',
    ).get(input.sourceType, input.sourceId);
    if (existingBySource && !input.allowReprocess) {
      return { job: this.mapJob(existingBySource), deduplicated: true };
    }

    // 2. Validate PDF structure/size/pages before queueing
    let pages = 0;
    let pdfError: string | null = null;
    try {
      if (input.bytes.length > maxPdfBytes) throw new Error('Upload a PDF of at most 5 MB.');
      const inspection = await inspectPdfDocument(input.bytes, wf.maxPages);
      pages = inspection.pages;
    } catch (error) {
      pdfError = safeErr(error);
    }

    // 3. Document-level duplicate detection (same SHA-256 + workflow version)
    let duplicateMatch: Record<string, unknown> | undefined;
    if (!pdfError && !input.allowReprocess) {
      duplicateMatch = this.db.prepare(`
        SELECT id, run_id FROM queue_jobs
        WHERE document_sha256=? AND workflow_id=? AND workflow_version=?
          AND state NOT IN ('cancelled')
          AND (failure_class IS NULL OR failure_class NOT IN ('duplicate', 'invalid-pdf'))
        ORDER BY rowid ASC LIMIT 1
      `).get(documentSha256, input.workflowId, input.workflowVersion);
    }

    const at = this.ts();
    const id = randomUUID();
    const documentId = `doc-${documentSha256.slice(0, 16)}`;

    let initialState: QueueJobState = 'queued';
    let failureClass: FailureClass | null = null;
    let failureReason: string | null = null;
    let duplicateOfJobId: string | null = null;
    let duplicateOfRunId: string | null = null;
    let duplicateKind: QueueJobRecord['duplicateKind'] = input.allowReprocess ? 'reprocess-authorized' : null;
    let completedAt: string | null = null;

    if (pdfError) {
      initialState = 'failed';
      failureClass = 'invalid-pdf';
      failureReason = pdfError;
      completedAt = at;
    } else if (duplicateMatch) {
      initialState = 'failed';
      failureClass = 'duplicate';
      duplicateOfJobId = String(duplicateMatch.id);
      duplicateOfRunId = duplicateMatch.run_id ? String(duplicateMatch.run_id) : null;
      duplicateKind = input.duplicateKindHint ?? (input.sourceType === 'email-trigger' ? 'attachment-repeat' : 'exact-document');
      failureReason = `Duplicate document detected (matches existing job ${duplicateOfJobId.slice(0, 8)}). Use explicit Reprocess to run again.`;
      completedAt = at;
    }

    const provenance = input.prepPolicyProvenance ?? {
      configuredBy: input.sourceType,
      policy: input.prepPolicy,
      at,
    };

    this.db.prepare(`
      INSERT INTO queue_jobs (
        id, batch_id, source_type, source_id, source_ref, filename, document_id, document_sha256,
        pdf, pages, workflow_id, workflow_version, definition_hash, extraction_config_hash,
        execution_mode, cache, prep_policy, prep_policy_provenance, state,
        duplicate_of_job_id, duplicate_of_run_id, duplicate_kind,
        attempts, max_attempts, retry_eligible, failure_class, failure_reason,
        layout, created_at, updated_at, completed_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,0,?,?,?,?,?,?)
    `).run(
      id,
      input.batchId ?? null,
      input.sourceType,
      input.sourceId,
      input.sourceRef ? JSON.stringify(input.sourceRef) : null,
      filename,
      documentId,
      documentSha256,
      initialState === 'queued' ? input.bytes : Buffer.alloc(0),
      pages,
      input.workflowId,
      input.workflowVersion,
      wf.definitionHash,
      wf.extractionConfigHash,
      input.executionMode ?? 'hybrid',
      (input.cache ?? true) ? 1 : 0,
      input.prepPolicy,
      JSON.stringify(provenance),
      initialState,
      duplicateOfJobId,
      duplicateOfRunId,
      duplicateKind,
      DEFAULT_MAX_ATTEMPTS,
      failureClass,
      failureReason,
      input.layout ?? 'normal',
      at,
      at,
      completedAt,
    );

    const job = this.getJob(id);
    if (duplicateMatch) {
      void this.deps.notifications.emit({
        kind: 'duplicate-detected',
        severity: 'warning',
        title: `Duplicate document detected: ${filename}`,
        message: `${filename} matches an earlier submission for ${wf.workflowName} v${input.workflowVersion}. It was isolated rather than silently discarded.`,
        dedupeKey: `dup:${documentSha256}:${input.workflowId}:${input.workflowVersion}`,
        batchId: input.batchId ?? undefined,
        jobId: job.id,
        runId: duplicateOfRunId ?? undefined,
      });
    } else if (pdfError) {
      void this.deps.notifications.emit({
        kind: 'workflow-failed',
        severity: 'danger',
        title: `Invalid document rejected: ${filename}`,
        message: pdfError,
        dedupeKey: `invalid-pdf:${job.id}`,
        batchId: input.batchId ?? undefined,
        jobId: job.id,
      });
    }

    if (input.batchId) await this.refreshBatchStatus(input.batchId);
    if (initialState === 'queued') void this.pump();
    return { job, deduplicated: Boolean(duplicateMatch) };
  }

  /**
   * Creates a multi-document batch upload and enqueues each PDF independently.
   */
  async createUploadBatch(params: {
    name?: string;
    workflowId: string;
    workflowVersion: number;
    prepPolicy: PrepPolicy;
    executionMode?: 'hybrid' | 'baseline';
    cache?: boolean;
    layout?: Run['layout'];
    files: { filename: string; bytes: Buffer; allowReprocess?: boolean }[];
  }): Promise<{ batch: BatchRecord; jobs: QueueJobRecord[] }> {
    if (!params.files.length) throw new Error('Select at least one PDF document for the batch.');
    if (params.files.length > MAX_BATCH_FILES) {
      throw new Error(`A batch can include at most ${MAX_BATCH_FILES} documents.`);
    }
    const totalBytes = params.files.reduce((sum, f) => sum + f.bytes.length, 0);
    if (totalBytes > MAX_BATCH_TOTAL_BYTES) {
      throw new Error(`Total batch size exceeds the ${Math.round(MAX_BATCH_TOTAL_BYTES / (1024 * 1024))} MB limit.`);
    }

    const batchName = params.name?.trim() || `Batch upload (${params.files.length} ${params.files.length === 1 ? 'document' : 'documents'})`;
    const batch = this.createBatch({
      name: batchName,
      sourceType: 'batch-upload',
      workflowId: params.workflowId,
      workflowVersion: params.workflowVersion,
      prepPolicy: params.prepPolicy,
      executionMode: params.executionMode ?? 'hybrid',
      cache: params.cache ?? true,
      meta: { fileCount: params.files.length, totalBytes },
    });

    const jobs: QueueJobRecord[] = [];
    for (let i = 0; i < params.files.length; i++) {
      const f = params.files[i]!;
      const { job } = await this.enqueueDocument({
        batchId: batch.id,
        sourceType: 'batch-upload',
        sourceId: `batch:${batch.id}:${i}:${randomUUID().slice(0, 8)}`,
        sourceRef: { batchName: batch.name, fileIndex: i + 1, totalFiles: params.files.length },
        filename: f.filename,
        bytes: f.bytes,
        workflowId: params.workflowId,
        workflowVersion: params.workflowVersion,
        prepPolicy: params.prepPolicy,
        prepPolicyProvenance: {
          configuredBy: 'batch-upload-operator',
          batchId: batch.id,
          policy: params.prepPolicy,
          at: this.ts(),
        },
        executionMode: params.executionMode ?? 'hybrid',
        cache: params.cache ?? true,
        allowReprocess: f.allowReprocess,
        layout: params.layout,
      });
      jobs.push(job);
    }

    return { batch: this.getBatch(batch.id), jobs };
  }

  /**
   * Explicitly authorized reprocessing of a duplicate or failed/cancelled job.
   * Preserves original PDF if still stored on the job or linked run.
   */
  async reprocessJob(jobId: string): Promise<QueueJobRecord> {
    const prior = this.getJob(jobId);
    if (prior.state === 'submission-uncertain') {
      throw new Error('Submission is uncertain. Reconcile the existing execution before reprocessing.');
    }
    let bytes = this.getJobPdf(jobId);
    if (!bytes.length && prior.duplicateOfRunId) {
      bytes = this.deps.store.pdf(prior.duplicateOfRunId);
    } else if (!bytes.length && prior.runId) {
      bytes = this.deps.store.pdf(prior.runId);
    }
    if (!bytes.length) {
      throw new Error('Source PDF bytes are no longer available for reprocessing. Upload the document again.');
    }
    const { job } = await this.enqueueDocument({
      batchId: prior.batchId,
      sourceType: prior.sourceType,
      sourceId: `reprocess:${prior.id}:${randomUUID().slice(0, 8)}`,
      sourceRef: { ...(prior.sourceRef ?? {}), reprocessedFromJobId: prior.id },
      filename: prior.filename,
      bytes,
      workflowId: prior.workflowId,
      workflowVersion: prior.workflowVersion,
      prepPolicy: prior.prepPolicy,
      prepPolicyProvenance: {
        configuredBy: 'operator-explicit-reprocess',
        reprocessedFromJobId: prior.id,
        policy: prior.prepPolicy,
        at: this.ts(),
      },
      executionMode: prior.executionMode,
      cache: prior.cache,
      allowReprocess: true,
    });
    return job;
  }

  private getJobPdf(jobId: string): Buffer {
    const row = this.db.prepare('SELECT pdf FROM queue_jobs WHERE id=?').get(jobId);
    if (!row || !row.pdf) return Buffer.alloc(0);
    return Buffer.from(row.pdf as Uint8Array);
  }

  pauseJob(jobId: string, reason = 'Paused by operator.'): QueueJobRecord {
    const job = this.getJob(jobId);
    if (!['queued', 'retry-scheduled'].includes(job.state)) {
      throw new Error(`Cannot pause a job in state "${job.state}".`);
    }
    this.db.prepare(`
      UPDATE queue_jobs SET state='paused', failure_reason=?, next_retry_at=NULL, lease_owner=NULL, lease_expires_at=NULL, updated_at=?
      WHERE id=?
    `).run(reason, this.ts(), jobId);
    const updated = this.getJob(jobId);
    if (updated.batchId) void this.refreshBatchStatus(updated.batchId);
    return updated;
  }

  resumeJob(jobId: string): QueueJobRecord {
    const job = this.getJob(jobId);
    if (!['paused', 'retry-scheduled', 'failed'].includes(job.state)) {
      throw new Error(`Cannot resume a job in state "${job.state}".`);
    }
    if (job.failureClass === 'invalid-pdf' || job.failureClass === 'duplicate') {
      throw new Error('Use explicit Reprocess for duplicate documents or upload a valid PDF.');
    }
    this.pauseNoticeSent = false;
    this.db.prepare(`
      UPDATE queue_jobs SET state='queued', failure_class=NULL, failure_reason=NULL, next_retry_at=NULL,
        lease_owner=NULL, lease_expires_at=NULL, cancel_requested=0, updated_at=?
      WHERE id=?
    `).run(this.ts(), jobId);
    const updated = this.getJob(jobId);
    if (updated.batchId) {
      this.db.prepare("UPDATE batches SET status='active', completed_at=NULL, updated_at=? WHERE id=?").run(this.ts(), updated.batchId);
    }
    void this.pump();
    return updated;
  }

  cancelJob(jobId: string): QueueJobRecord {
    const job = this.getJob(jobId);
    if (job.state === 'submission-uncertain') {
      throw new Error('Cannot cancel an uncertain submission. Use read-only reconciliation first.');
    }
    if (job.runId) {
      const run = this.deps.store.get(job.runId);
      if (run.status === 'submitting' || run.status === 'approved' || run.status === 'submission-unknown') {
        throw new Error('Cannot cancel a job while an approved consequential submission is in progress or uncertain.');
      }
      if (run.status === 'verified-record' || run.status === 'prepared') {
        throw new Error('Completed verified executions cannot be cancelled.');
      }
    }
    const at = this.ts();
    if (['queued', 'retry-scheduled', 'paused', 'needs-input-review'].includes(job.state)) {
      this.db.prepare(`
        UPDATE queue_jobs SET state='cancelled', failure_class='cancelled', failure_reason='Cancelled by operator.',
          cancel_requested=1, lease_owner=NULL, lease_expires_at=NULL, next_retry_at=NULL, updated_at=?, completed_at=?
        WHERE id=?
      `).run(at, at, jobId);
    } else if (job.state === 'extracting' || job.state === 'preparing') {
      // Cooperative cancellation at next safe checkpoint
      this.db.prepare('UPDATE queue_jobs SET cancel_requested=1, updated_at=? WHERE id=?').run(at, jobId);
    } else {
      throw new Error(`Cannot cancel a job in state "${job.state}".`);
    }
    const updated = this.getJob(jobId);
    if (updated.batchId) void this.refreshBatchStatus(updated.batchId);
    return updated;
  }

  pauseBatch(batchId: string): BatchRecord {
    const batch = this.getBatch(batchId);
    const at = this.ts();
    this.db.prepare(`
      UPDATE queue_jobs SET state='paused', failure_reason='Batch paused by operator.', next_retry_at=NULL, updated_at=?
      WHERE batch_id=? AND state IN ('queued','retry-scheduled')
    `).run(at, batch.id);
    this.db.prepare("UPDATE batches SET status='paused', updated_at=? WHERE id=?").run(at, batch.id);
    return this.getBatch(batch.id);
  }

  resumeBatch(batchId: string): BatchRecord {
    const batch = this.getBatch(batchId);
    const at = this.ts();
    this.pauseNoticeSent = false;
    this.db.prepare(`
      UPDATE queue_jobs SET state='queued', failure_class=NULL, failure_reason=NULL, next_retry_at=NULL, updated_at=?
      WHERE batch_id=? AND state='paused'
    `).run(at, batch.id);
    this.db.prepare("UPDATE batches SET status='active', completed_at=NULL, updated_at=? WHERE id=?").run(at, batch.id);
    void this.pump();
    return this.getBatch(batch.id);
  }

  cancelBatch(batchId: string): BatchRecord {
    const { jobs } = this.getBatchDetail(batchId);
    for (const job of jobs) {
      if (['queued', 'retry-scheduled', 'paused', 'needs-input-review', 'extracting', 'preparing'].includes(job.state)) {
        try { this.cancelJob(job.id); } catch { /* skip non-cancellable */ }
      }
    }
    void this.refreshBatchStatus(batchId);
    return this.getBatch(batchId);
  }

  /**
   * Re-prepares a run whose draft was rejected or became stale WITHOUT re-calling extraction.
   */
  reprepareRun(runId: string): QueueJobRecord {
    const run = this.deps.store.get(runId);
    if (run.status === 'submitting' || run.status === 'submission-unknown' || run.status === 'verified-record') {
      throw new Error(`Execution in state "${run.status}" cannot be re-prepared.`);
    }
    if (run.authored && run.documentExtraction) {
      if (run.documentExtraction.status !== 'ready' || !run.documentExtraction.confirmedHash) {
        throw new Error('Review and confirm extracted workflow inputs before re-preparing.');
      }
    } else if (!run.invoice && !run.assetInput && !run.leadInput) {
      throw new Error('Verified workflow inputs are required before re-preparing.');
    }

    // Invalidate any prior draft / approval cleanly so old approval can never be reused
    this.deps.store.update(
      runId,
      ['needs-review', 'awaiting-approval', 'ready', 'failed'],
      {
        status: 'ready',
        draft: undefined,
        assetDraft: undefined,
        leadDraft: undefined,
        approval: undefined,
        failure: undefined,
      },
      'repreparation-requested',
      { preservedExtraction: Boolean(run.documentExtraction) },
    );

    const existingJob = this.findJobByRunId(runId);
    const at = this.ts();
    if (existingJob) {
      this.db.prepare(`
        UPDATE queue_jobs SET state='queued', failure_class=NULL, failure_reason=NULL,
          next_retry_at=NULL, lease_owner=NULL, lease_expires_at=NULL, cancel_requested=0,
          completed_at=NULL, updated_at=?
        WHERE id=?
      `).run(at, existingJob.id);
      if (existingJob.batchId) {
        this.db.prepare("UPDATE batches SET status='active', completed_at=NULL, updated_at=? WHERE id=?").run(at, existingJob.batchId);
      }
      void this.pump();
      return this.getJob(existingJob.id);
    }

    // Create a linked queue job for an originally manual run
    const wf = runWorkflow(run);
    const id = randomUUID();
    const docHash = run.documentExtraction?.documentHash ?? createHash('sha256').update(run.id).digest('hex');
    this.db.prepare(`
      INSERT INTO queue_jobs (
        id, batch_id, source_type, source_id, source_ref, filename, document_id, document_sha256,
        pdf, pages, workflow_id, workflow_version, definition_hash, extraction_config_hash,
        execution_mode, cache, prep_policy, prep_policy_provenance, state, run_id,
        attempts, max_attempts, retry_eligible, layout, created_at, updated_at
      ) VALUES (?,NULL,'batch-upload',?,?,?,?,'',?, ?, ?, ?, ?, ?, ?, ?, 'auto-prepare', ?, 'queued', ?, 0, ?, 0, ?, ?, ?)
    `).run(
      id,
      `reprepare:${run.id}:${randomUUID().slice(0, 8)}`,
      JSON.stringify({ repreparedRunId: run.id }),
      run.filename,
      `doc-${docHash.slice(0, 16)}`,
      Buffer.alloc(0),
      run.pages,
      wf.id,
      wf.version,
      run.authored?.definitionHash ?? digest(wf),
      run.documentExtraction?.extractionConfigHash ?? null,
      run.mode ?? 'hybrid',
      (run.cache ?? true) ? 1 : 0,
      JSON.stringify({ configuredBy: 'operator-reprepare', runId: run.id, at }),
      run.id,
      DEFAULT_MAX_ATTEMPTS,
      run.layout ?? 'normal',
      at,
      at,
    );
    void this.pump();
    return this.getJob(id);
  }

  /**
   * Synchronizes a linked queue job & batch whenever a Run transitions via review/approve/reject/reconcile.
   */
  syncRunStatus(runId: string) {
    const job = this.findJobByRunId(runId);
    if (!job) return;
    const run = this.deps.store.get(runId);
    const at = this.ts();
    let nextState: QueueJobState | undefined;
    let failureClass: FailureClass | null = job.failureClass;
    let failureReason: string | null = job.failureReason;
    let completedAt: string | null = job.completedAt;

    if (run.status === 'verified-record') {
      nextState = 'verified-completed';
      failureClass = null;
      failureReason = null;
      completedAt = at;
      void this.deps.notifications.emit({
        kind: 'verified-completed',
        severity: 'success',
        title: `Record verified: ${run.filename}`,
        message: `${runWorkflow(run).name} verified stored record ${run.recordId ?? ''}.`.trim(),
        dedupeKey: `verified:${run.id}`,
        runId: run.id,
        batchId: job.batchId ?? undefined,
        jobId: job.id,
      });
    } else if (run.status === 'prepared') {
      nextState = 'prepared-completed';
      failureClass = null;
      failureReason = null;
      completedAt = at;
    } else if (run.status === 'submission-unknown') {
      nextState = 'submission-uncertain';
      failureClass = 'submission-uncertain';
      failureReason = run.failure ?? 'Submission outcome is uncertain. Reconcile before taking further action.';
      completedAt = null;
      void this.deps.notifications.emit({
        kind: 'submission-uncertain',
        severity: 'danger',
        title: `Submission outcome uncertain: ${run.filename}`,
        message: failureReason,
        dedupeKey: `uncertain:${run.id}`,
        runId: run.id,
        batchId: job.batchId ?? undefined,
        jobId: job.id,
      });
    } else if (run.status === 'awaiting-approval') {
      nextState = 'awaiting-approval';
      failureClass = null;
      failureReason = null;
      completedAt = null;
    } else if (run.status === 'extraction-review' || run.status === 'needs-review') {
      nextState = 'needs-input-review';
      failureReason = run.failure ?? job.failureReason;
      completedAt = null;
    } else if (run.status === 'ready') {
      // Operator confirmed inputs in review! If job was waiting for review, leave in needs-input-review or let user click Start / Resume
      if (job.state === 'needs-input-review') {
        nextState = 'needs-input-review';
        failureReason = null;
      }
    } else if (run.status === 'automating' || run.status === 'recovering') {
      nextState = 'preparing';
    }

    if (nextState) {
      const evidence = this.buildEvidenceRefs(run);
      this.db.prepare(`
        UPDATE queue_jobs SET state=?, failure_class=?, failure_reason=?, completed_at=?, evidence_refs=?, updated_at=?
        WHERE id=?
      `).run(nextState, failureClass, failureReason, completedAt, JSON.stringify(evidence), at, job.id);
      if (job.batchId) void this.refreshBatchStatus(job.batchId);
      this.deps.onJobTransition?.(this.getJob(job.id));
    }
  }

  private buildEvidenceRefs(run: Run): Record<string, unknown> {
    const usage = this.deps.meter.report(run.id);
    const draft = run.leadDraft ?? run.assetDraft ?? run.preparedEnvelope ?? run.draft;
    return {
      runId: run.id,
      runStatus: run.status,
      extractionCalls: usage.extraction,
      recoveryCalls: usage.recovery,
      documentHash: run.documentExtraction?.documentHash ?? null,
      draftId: draft?.id ?? null,
      draftHash: draft?.hash ?? null,
      recordId: run.recordId ?? null,
    };
  }

  /**
   * Startup restart recovery for persistent queue jobs.
   * Preserves completed extractions, pending approvals, and uncertain submissions safely.
   */
  recoverInterruptedJobs(): { requeued: number; preservedReview: number; preservedApproval: number; markedUncertain: number } {
    const at = this.ts();
    let requeued = 0;
    let preservedReview = 0;
    let preservedApproval = 0;
    let markedUncertain = 0;

    const rows = this.db.prepare(`
      SELECT * FROM queue_jobs
      WHERE state IN ('extracting', 'preparing', 'awaiting-approval')
         OR lease_owner IS NOT NULL
    `).all();

    for (const row of rows) {
      const job = this.mapJob(row);
      const run = job.runId ? (() => { try { return this.deps.store.get(job.runId); } catch { return undefined; } })() : undefined;

      if (run?.status === 'submission-unknown') {
        this.db.prepare(`
          UPDATE queue_jobs SET state='submission-uncertain', failure_class='submission-uncertain',
            failure_reason='Submission was interrupted. Use read-only reconciliation before any further action.',
            lease_owner=NULL, lease_expires_at=NULL, updated_at=?
          WHERE id=?
        `).run(at, job.id);
        markedUncertain++;
        continue;
      }

      if (run?.status === 'verified-record' || run?.status === 'prepared') {
        const completed = run.status === 'prepared' ? 'prepared-completed' : 'verified-completed';
        this.db.prepare(`
          UPDATE queue_jobs SET state=?, lease_owner=NULL, lease_expires_at=NULL, completed_at=COALESCE(completed_at, ?), updated_at=?
          WHERE id=?
        `).run(completed, at, at, job.id);
        continue;
      }

      if (run?.status === 'awaiting-approval' || job.state === 'awaiting-approval') {
        this.db.prepare('UPDATE queue_jobs SET state=?, lease_owner=NULL, lease_expires_at=NULL, updated_at=? WHERE id=?')
          .run('awaiting-approval', at, job.id);
        preservedApproval++;
        continue;
      }

      if (job.state === 'extracting') {
        // Did extraction already finish before crash?
        const docReadyOrReviewed = run?.documentExtraction && run.documentExtraction.status !== 'extracting' && run.documentExtraction.status !== 'failed';
        const invoiceExtracted = Boolean(run && !run.authored && run.extraction !== undefined);
        if (docReadyOrReviewed || invoiceExtracted) {
          if (job.prepPolicy === 'auto-prepare' && run?.documentExtraction?.status === 'ready') {
            this.db.prepare(`
              UPDATE queue_jobs SET state='queued', lease_owner=NULL, lease_expires_at=NULL,
                failure_reason='Recovered after restart with verified extraction preserved; resuming preparation.', updated_at=?
              WHERE id=?
            `).run(at, job.id);
            requeued++;
          } else {
            this.db.prepare(`
              UPDATE queue_jobs SET state='needs-input-review', lease_owner=NULL, lease_expires_at=NULL,
                failure_reason='Recovered after restart with extracted fields preserved for review.', updated_at=?
              WHERE id=?
            `).run(at, job.id);
            preservedReview++;
          }
        } else if (run && this.deps.meter.report(run.id).extraction > 0) {
          this.reviewInterruptedExtraction(job, run);
          preservedReview++;
        } else {
          // No provider attempt was reserved, so the job can still start extraction.
          this.db.prepare(`
            UPDATE queue_jobs SET state='queued', lease_owner=NULL, lease_expires_at=NULL,
              failure_reason='Recovered after process restart; re-queued safely.', updated_at=?
            WHERE id=?
          `).run(at, job.id);
          requeued++;
        }
        continue;
      }

      if (job.state === 'preparing') {
        // Preparation was interrupted mid-flight; preserve confirmed extraction outputs and resume preparation
        if (run && (run.documentExtraction?.status === 'ready' || run.invoice || run.assetInput || run.leadInput)) {
          if (run.status === 'needs-review') {
            this.deps.store.update(run.id, ['needs-review'], { status: 'ready', failure: undefined }, 'queue-restart-resume-preparation');
          }
        }
        this.db.prepare(`
          UPDATE queue_jobs SET state='queued', lease_owner=NULL, lease_expires_at=NULL,
            failure_reason='Recovered after process restart; resuming preparation with preserved inputs.', updated_at=?
          WHERE id=?
        `).run(at, job.id);
        requeued++;
      }
    }

    // Also catch any runs that ended up submission-unknown regardless of job state
    const uncertainRows = this.db.prepare(`
      SELECT q.id FROM queue_jobs q JOIN runs r ON q.run_id = r.id
      WHERE r.status = 'submission-unknown' AND q.state != 'submission-uncertain'
    `).all();
    for (const u of uncertainRows) {
      this.db.prepare(`
        UPDATE queue_jobs SET state='submission-uncertain', failure_class='submission-uncertain',
          failure_reason='Submission was interrupted. Use read-only reconciliation before any further action.',
          lease_owner=NULL, lease_expires_at=NULL, updated_at=?
        WHERE id=?
      `).run(at, String(u.id));
      markedUncertain++;
    }

    return { requeued, preservedReview, preservedApproval, markedUncertain };
  }

  /**
   * Transactionally claims one eligible job whose target is not currently locked by another active browser session.
   */
  claimNext(): QueueJobRecord | undefined {
    if (this.stopped) return undefined;
    if (this.deps.isManualBusy?.()) return undefined;
    const currentIso = this.ts();
    const leaseExpiry = new Date(this.clock().getTime() + DEFAULT_LEASE_MS).toISOString();

    return transaction(this.db, () => {
      const candidates = this.db.prepare(`
        SELECT * FROM queue_jobs
        WHERE (state = 'queued' OR (state = 'retry-scheduled' AND next_retry_at <= ?))
          AND (lease_owner IS NULL OR lease_expires_at <= ?)
        ORDER BY rowid ASC
        LIMIT 20
      `).all(currentIso, currentIso);

      for (const row of candidates) {
        const job = this.mapJob(row);
        let target = 'simulated-erp';
        try {
          target = this.resolvePublishedWorkflow(job.workflowId, job.workflowVersion).target;
        } catch {
          // Will be marked failed during execution
        }
        // Prevent incompatible executions from sharing browser sessions on the same target
        if (this.activeTargets.has(target)) continue;

        const nextState: QueueJobState = this.hasConfirmedInputs(job) ? 'preparing' : 'extracting';
        const changed = this.db.prepare(`
          UPDATE queue_jobs
          SET state=?, attempts=attempts+1, lease_owner=?, lease_expires_at=?, next_retry_at=NULL, updated_at=?
          WHERE id=? AND state IN ('queued', 'retry-scheduled')
        `).run(nextState, this.workerId, leaseExpiry, currentIso, job.id);

        if (changed.changes) {
          this.activeTargets.add(target);
          return this.getJob(job.id);
        }
      }
      return undefined;
    });
  }

  private hasConfirmedInputs(job: QueueJobRecord): boolean {
    if (!job.runId) return false;
    try {
      const run = this.deps.store.get(job.runId);
      if (run.authored && run.documentExtraction) {
        return run.documentExtraction.status === 'ready' && Boolean(run.documentExtraction.confirmedHash);
      }
      return Boolean(run.invoice || run.assetInput || run.leadInput);
    } catch {
      return false;
    }
  }

  private async processClaimedJob(claimed: QueueJobRecord): Promise<void> {
    let target = 'simulated-erp';
    try {
      target = this.resolvePublishedWorkflow(claimed.workflowId, claimed.workflowVersion).target;
    } catch {
      // handled below
    }

    try {
      await this.executeJob(claimed);
    } finally {
      this.activeTargets.delete(target);
      if (claimed.batchId) await this.refreshBatchStatus(claimed.batchId);
      if (!this.stopped) void this.pump();
    }
  }

  private checkCancelled(jobId: string): boolean {
    const row = this.db.prepare('SELECT cancel_requested FROM queue_jobs WHERE id=?').get(jobId);
    if (row && Number(row.cancel_requested) === 1) {
      const at = this.ts();
      this.db.prepare(`
        UPDATE queue_jobs SET state='cancelled', failure_class='cancelled', failure_reason='Cancelled cooperatively before next phase.',
          lease_owner=NULL, lease_expires_at=NULL, completed_at=?, updated_at=?
        WHERE id=?
      `).run(at, at, jobId);
      return true;
    }
    return false;
  }

  private async executeJob(job: QueueJobRecord): Promise<void> {
    if (this.checkCancelled(job.id)) return;

    const wf = this.resolvePublishedWorkflow(job.workflowId, job.workflowVersion);
    if (this.deps.stage5jRestriction && wf.target === 'simulated-erp') {
      this.markJobFailure(job.id, 'The Stage 5J allowance covers asset and lead workflows.', 'invalid-workflow', false);
      return;
    }

    let run: Run | undefined = job.runId ? this.deps.store.get(job.runId) : undefined;
    const initiation: RunInitiation = {
      sourceType: job.sourceType,
      sourceId: job.sourceId,
      batchId: job.batchId ?? undefined,
      jobId: job.id,
      label: String(job.sourceRef?.batchName ?? job.sourceRef?.ruleName ?? job.sourceRef?.scheduleName ?? job.sourceType),
      prepPolicy: job.prepPolicy,
      prepPolicyProvenance: job.prepPolicyProvenance ? JSON.stringify(job.prepPolicyProvenance) : undefined,
    };

    // PHASE 1: Extraction (skip if verified extraction inputs are already preserved!)
    const skipExtraction = Boolean(
      run && (
        (run.authored && run.documentExtraction?.status === 'ready' && run.documentExtraction.confirmedHash) ||
        (!run.authored && run.invoice)
      ),
    );

    if (!skipExtraction) {
      if (run && this.deps.meter.report(run.id).extraction > 0) {
        this.reviewInterruptedExtraction(job, run);
        return;
      }
      if (this.testHooks?.beforeExtract) await this.testHooks.beforeExtract(job);
      if (this.checkCancelled(job.id)) return;

      const pdfBytes = this.getJobPdf(job.id);
      if (!pdfBytes.length && !run) {
        this.markJobFailure(job.id, 'Queued PDF bytes were missing.', 'invalid-pdf', false);
        return;
      }
      const bytes = pdfBytes.length ? pdfBytes : this.deps.store.pdf(run!.id);
      const inspection = await inspectPdfDocument(bytes, wf.maxPages);

      if (wf.kind === 'authored' && wf.draft) {
        const published = wf.draft;
        const config = published.extraction!;
        const def = definition(job.workflowId, job.workflowVersion, published);
        const initial = buildInitialExtractionState({
          workflowId: job.workflowId,
          workflowVersion: job.workflowVersion,
          draft: published,
          config,
          filename: job.filename,
          inspection,
        });

        if (!run) {
          run = this.deps.store.createAuthoredDocument({
            filename: job.filename,
            pages: inspection.pages,
            pdf: bytes,
            authored: { workflow: def, definitionHash: wf.definitionHash, inputs: {}, dryRun: false },
            documentExtraction: initial,
            initiation,
            mode: job.executionMode,
            cache: job.cache,
          });
          this.db.prepare('UPDATE queue_jobs SET run_id=?, pages=?, updated_at=? WHERE id=?')
            .run(run.id, inspection.pages, this.ts(), job.id);
        } else if (run.status !== 'extracting') {
          run = this.deps.store.update(run.id, ['needs-review', 'extraction-review', 'failed'], {
            status: 'extracting',
            documentExtraction: initial,
            failure: undefined,
          }, 'queue-extraction-restarted');
        }

        try {
          const request = buildExtractionRequest(published, config);
          const advice = published.target === 'byoa' ? this.deps.byoaAdviser : this.deps.adviser;
          if (!advice?.extractDocument) {
            throw new Error('Configured adviser does not support generic document extraction.');
          }
          const extracted = await advice.extractDocument(run.id, {
            instruction: request.instruction,
            schema: request.schema,
            prompt: request.prompt,
            bytes,
            pages: inspection.pages,
            maxPages: request.maxPages,
          });
          const validated = validateExtractionResponse({
            draft: published,
            config,
            inspection,
            raw: extracted.data,
            model: extracted.model,
            base: initial,
          });

          run = this.deps.store.update(run.id, ['extracting'], {
            status: 'extraction-review',
            extraction: extracted.data,
            documentExtraction: validated.state,
            failure: validated.schemaValid ? undefined : validated.state.error,
          }, 'document-extraction-validated', {
            schemaValid: validated.schemaValid,
            model: extracted.model,
            documentHash: inspection.documentHash,
            hasSelectableText: inspection.hasSelectableText,
            extractionConfigHash: validated.state.extractionConfigHash,
            unresolvedFields: validated.state.fields.filter(f => Boolean(f.validationError)).map(f => f.key),
            usage: this.deps.meter.report(run.id).extraction,
          });

          if (this.testHooks?.afterExtract) await this.testHooks.afterExtract(this.getJob(job.id));
          if (this.checkCancelled(job.id)) return;

          // Evaluate automated preparation policy
          const hasAnyFieldIssue =
            !validated.schemaValid ||
            validated.state.fields.some(f =>
              Boolean(f.validationError) ||
              (f.required && !['extracted', 'default-applied'].includes(f.status)) ||
              ['ambiguous', 'conflicting', 'invalid-format'].includes(f.status),
            );

          if (job.prepPolicy === 'auto-prepare' && !hasAnyFieldIssue) {
            const supplied: Record<string, string> = {};
            for (const f of validated.state.fields) {
              if (f.currentValue) supplied[f.key] = f.currentValue;
            }
            const reviewed = reviewExtractedInputs({
              draft: published,
              config,
              current: validated.state,
              supplied,
              confirmedAt: this.ts(),
            });
            if (reviewed.ready) {
              const materialized = instantiate(published, reviewed.inputs);
              run = this.deps.store.update(run.id, ['extraction-review'], {
                authored: { ...run.authored!, inputs: reviewed.inputs },
                documentExtraction: reviewed.state,
                leadInput: 'leadInput' in materialized ? materialized.leadInput : undefined,
                assetInput: 'assetInput' in materialized ? materialized.assetInput : undefined,
                byoaInput: 'byoaInput' in materialized ? materialized.byoaInput : undefined,
                fields: 'fields' in materialized ? materialized.fields : undefined,
                invoice: 'invoice' in materialized ? materialized.invoice : undefined,
                status: 'ready',
                failure: undefined,
              }, 'auto-preparation-policy-applied', {
                prepPolicy: job.prepPolicy,
                provenance: job.prepPolicyProvenance,
                confirmedHash: reviewed.state.confirmedHash,
                hasSelectableText: inspection.hasSelectableText,
              });
            } else {
              // Business validation failed -> escalate cleanly to needs-input-review
              run = this.deps.store.update(run.id, ['extraction-review'], {
                documentExtraction: reviewed.state,
                failure: reviewed.businessError ?? 'Extracted values require manual review before preparation.',
              }, 'document-inputs-needs-review', { businessError: reviewed.businessError });
              this.markNeedsInputReview(job, run, run.failure ?? 'Extracted values require manual review.');
              return;
            }
          } else {
            const unresolved = validated.state.fields.filter(f => Boolean(f.validationError) || ['missing', 'ambiguous', 'conflicting', 'manual-required', 'invalid-format'].includes(f.status));
            const reason = job.prepPolicy === 'manual-review'
              ? 'Manual input review policy is active. Review and confirm extracted inputs before preparation.'
              : unresolved.length
                ? `Requires input review: ${unresolved.map(f => `${f.label} (${f.status})`).join(', ')}.`
                : 'Extraction requires manual input review before preparation.';
            this.markNeedsInputReview(job, run, reason);
            return;
          }
        } catch (error) {
          const msg = safeErr(error);
          const { failureClass } = classifyFailure(msg);
          if (run && run.status === 'extracting') {
            const failedState = {
              ...initial,
              status: 'failed' as const,
              error: msg,
              fields: initial.fields.map(field => ({
                ...field,
                validationError: field.required && !field.currentValue ? `${field.label} requires manual entry.` : null,
              })),
            };
            this.deps.store.update(run.id, ['extracting'], {
              status: 'extraction-review',
              documentExtraction: failedState,
              failure: msg,
            }, 'document-extraction-failed', { error: msg, failureClass });
          }
          await this.handleOperationalFailure(job, msg, failureClass, false);
          return;
        }
      } else {
        // Built-in Supplier Invoice workflow path
        if (!run) {
          run = this.deps.store.create(job.filename, inspection.pages, bytes);
          this.deps.store.update(run.id, ['extracting'], { initiation, mode: job.executionMode, cache: job.cache }, 'queue-run-linked', { jobId: job.id });
          this.db.prepare('UPDATE queue_jobs SET run_id=?, pages=?, updated_at=? WHERE id=?')
            .run(run.id, inspection.pages, this.ts(), job.id);
        } else if (run.status !== 'extracting') {
          run = this.deps.store.update(run.id, ['needs-review', 'extraction-review', 'failed'], {
            status: 'extracting', failure: undefined,
          }, 'queue-extraction-restarted');
        }
        try {
          const extracted = await this.deps.adviser.extract(run.id, bytes, inspection.pages);
          const parsed = rawExtractionSchema.safeParse(extracted);
          const fields = parsed.success ? editorFromExtraction(parsed.data) : { supplier: '', invoiceNumber: '', invoiceDate: '', currency: '', total: '' };
          const { invoice, errors } = validateEditor(fields);
          run = this.deps.store.update(run.id, ['extracting'], {
            status: 'extraction-review',
            extraction: extracted,
            fields,
            errors,
            failure: parsed.success ? undefined : 'Extraction returned malformed fields. Review the PDF and correct the values.',
          }, 'extraction-reviewed-by-validator', {
            schemaValid: parsed.success,
            fieldsRequiringReview: Object.keys(errors),
            usage: this.deps.meter.report(run.id).extraction,
          });

          if (this.testHooks?.afterExtract) await this.testHooks.afterExtract(this.getJob(job.id));
          if (this.checkCancelled(job.id)) return;

          if (job.prepPolicy === 'auto-prepare' && parsed.success && invoice) {
            run = this.deps.store.update(run.id, ['extraction-review'], {
              invoice,
              status: 'ready',
              failure: undefined,
            }, 'auto-preparation-policy-applied', {
              prepPolicy: job.prepPolicy,
              provenance: job.prepPolicyProvenance,
            });
          } else {
            const reason = job.prepPolicy === 'manual-review'
              ? 'Manual input review policy is active. Review and confirm invoice fields before preparation.'
              : `Requires input review: ${Object.values(errors).join(' ') || 'Malformed extraction.'}`;
            this.markNeedsInputReview(job, run, reason);
            return;
          }
        } catch (error) {
          const msg = safeErr(error);
          const { failureClass } = classifyFailure(msg);
          if (run && run.status === 'extracting') {
            this.deps.store.update(run.id, ['extracting'], { status: 'extraction-review', failure: msg }, 'extraction-failed', { error: msg, failureClass });
          }
          await this.handleOperationalFailure(job, msg, failureClass, false);
          return;
        }
      }
    }

    // PHASE 2: Browser Preparation
    if (!run) {
      this.markJobFailure(job.id, 'Execution run was not initialized.', 'other', false);
      return;
    }

    if (this.checkCancelled(job.id)) return;
    if (this.testHooks?.beforePrepare) await this.testHooks.beforePrepare(this.getJob(job.id));
    if (this.checkCancelled(job.id)) return;

    this.db.prepare("UPDATE queue_jobs SET state='preparing', updated_at=? WHERE id=?").run(this.ts(), job.id);

    const layoutRow = this.db.prepare('SELECT layout FROM queue_jobs WHERE id=?').get(job.id);
    const jobLayout = (layoutRow?.layout ? String(layoutRow.layout) : 'normal') as Run['layout'];

    try {
      const executor = this.deps.resolveExecutor(run);
      const startConfig: Partial<Run> = run.authored
        ? (runWorkflow(run).target === 'simulated-erp'
          ? { layout: jobLayout ?? 'normal', mode: job.executionMode, cache: job.cache }
          : { mode: job.executionMode, cache: job.cache })
        : { layout: jobLayout ?? 'normal', mode: job.executionMode, cache: job.cache };

      run = this.deps.store.update(
        run.id,
        ['ready', 'needs-review'],
        { ...startConfig, status: 'automating', failure: undefined },
        'automation-started',
        { ...startConfig, queueJobId: job.id, sourceType: job.sourceType },
      );

      const result = await executor.enter(run);
      const identity = result.leadDraft ?? result.assetDraft ?? result.preparedEnvelope ?? result.draft!;
      const prepared = result.leadDraft
        ? { leadDraft: result.leadDraft }
        : result.assetDraft
          ? { assetDraft: result.assetDraft }
          : result.preparedEnvelope
            ? { preparedEnvelope: result.preparedEnvelope }
            : { draft: result.draft };
      const semanticFields = result.semanticEvidence
        ? { semanticEvidence: result.semanticEvidence, semanticPolicyHash: result.semanticPolicyHash, semanticReviewId: undefined, semanticOutcome: undefined }
        : {};
      const isPrepOnly = result.preparedEnvelope?.supportTier === 'preparation-only' || result.preparedEnvelope?.approvalAvailable === false;

      run = this.deps.store.update(
        run.id,
        ['automating', 'recovering'],
        { ...prepared, ...semanticFields, status: isPrepOnly ? 'prepared' : 'awaiting-approval', failure: undefined },
        isPrepOnly ? 'preparation-only-verified' : 'awaiting-employee-approval',
        {
          draftId: identity.id,
          version: identity.version,
          queueJobId: job.id,
          ...(run.authored ? { workflow: run.workflowRef, definitionHash: run.authored.definitionHash } : {}),
        },
      );
      if (!isPrepOnly || result.preparedEnvelope?.supportTier === 'verified-submission-eligible' || result.preparedEnvelope?.assurance) {
        this.deps.store.saveMappings(run.id, result.pending);
      }

      // Release idle browser context so awaiting-approval job never occupies a worker or blocks other documents
      await executor.closeSession?.().catch(() => {});

      const at = this.ts();
      const evidence = this.buildEvidenceRefs(run);
      this.db.prepare(`
        UPDATE queue_jobs
        SET state=?, failure_class=NULL, failure_reason=NULL, completed_at=?,
            lease_owner=NULL, lease_expires_at=NULL, evidence_refs=?, updated_at=?
        WHERE id=?
      `).run(isPrepOnly ? 'prepared-completed' : 'awaiting-approval', isPrepOnly ? at : null, JSON.stringify(evidence), at, job.id);

      this.deps.onJobTransition?.(this.getJob(job.id));

      // Individual awaiting-approval notification (only emit individually if not part of a multi-file batch, or emit with dedupe)
      if (!isPrepOnly && (!job.batchId || job.sourceType !== 'batch-upload')) {
        void this.deps.notifications.emit({
          kind: 'awaiting-approval',
          severity: 'warning',
          title: `Prepared record awaiting approval: ${job.filename}`,
          message: `${wf.workflowName} prepared a record for ${job.filename}. Review and approve individually before submission.`,
          dedupeKey: `approval:${run.id}`,
          runId: run.id,
          batchId: job.batchId ?? undefined,
          jobId: job.id,
        });
      }
    } catch (error) {
      const msg = safeErr(error);
      if (error instanceof ByoaAuthRequiredError) {
        if (run) {
          const current = this.deps.store.get(run.id);
          if (['automating', 'recovering', 'awaiting-approval', 'ready'].includes(current.status)) {
            this.deps.store.update(run.id, [current.status], { status: 'needs-review', failure: msg }, 'byoa-auth-required', { profileId: error.profileId, purpose: error.purpose });
          }
        }
        const at = this.ts();
        this.db.prepare(`
          UPDATE queue_jobs
          SET state='paused', failure_class='auth-required', failure_reason=?, retry_eligible=0,
              next_retry_at=NULL, lease_owner=NULL, lease_expires_at=NULL, updated_at=?
          WHERE id=?
        `).run(msg, at, job.id);
        this.deps.onJobTransition?.(this.getJob(job.id));
        return;
      }
      if (error instanceof ByoaProfileRevokedError) {
        if (run) {
          const current = this.deps.store.get(run.id);
          if (['automating', 'recovering', 'awaiting-approval', 'ready'].includes(current.status)) {
            this.deps.store.update(run.id, [current.status], { status: 'needs-review', failure: msg }, 'byoa-profile-revoked', { profileId: error.profileId });
          }
        }
        await this.handleOperationalFailure(job, msg, 'profile-revoked', false);
        return;
      }
      if (error instanceof SemanticDriftError) {
        if (run) {
          const current = this.deps.store.get(run.id);
          if (['automating', 'recovering', 'awaiting-approval', 'ready'].includes(current.status)) {
            this.deps.store.update(
              run.id,
              [current.status],
              {
                status: 'needs-review',
                failure: msg,
                draft: undefined,
                assetDraft: undefined,
                leadDraft: undefined,
                preparedEnvelope: undefined,
                semanticReviewId: error.reviewId,
                semanticOutcome: error.outcome,
              },
              'workflow-escalated',
              { failureClass: error.outcome === 'explicit-incompatibility' ? 'semantic-conflict' : 'semantic-review-required', reviewId: error.reviewId },
            );
          }
        }
        const at = this.ts();
        const fClass: FailureClass = error.outcome === 'explicit-incompatibility' ? 'semantic-conflict' : 'semantic-review-required';
        if (error.outcome === 'novel-potential-equivalence') {
          // Park ONLY this job in paused state so unrelated eligible jobs continue!
          this.db.prepare(`
            UPDATE queue_jobs
            SET state='paused', failure_class=?, failure_reason=?, retry_eligible=0,
                next_retry_at=NULL, lease_owner=NULL, lease_expires_at=NULL, updated_at=?
            WHERE id=?
          `).run(fClass, msg, at, job.id);
          this.deps.onJobTransition?.(this.getJob(job.id));
          void this.deps.notifications.emit({
            kind: 'needs-input-review',
            severity: 'warning',
            title: `Semantic confirmation required: ${job.filename}`,
            message: msg,
            dedupeKey: `semantic-review:${job.id}:${error.reviewId ?? 'none'}`,
            runId: run?.id,
            batchId: job.batchId ?? undefined,
            jobId: job.id,
          });
          return;
        }
        await this.handleOperationalFailure(job, msg, fClass, false);
        return;
      }
      const { failureClass, retryEligible } = classifyFailure(msg);
      if (run) {
        const current = this.deps.store.get(run.id);
        if (['automating', 'recovering', 'awaiting-approval', 'ready'].includes(current.status)) {
          this.deps.store.update(run.id, [current.status], { status: 'needs-review', failure: msg }, 'workflow-escalated', { failureClass });
        }
      }
      await this.handleOperationalFailure(job, msg, failureClass, retryEligible);
    }
  }

  private reviewInterruptedExtraction(job: QueueJobRecord, run: Run) {
    const reason = 'An extraction attempt is already recorded. Review the source PDF and enter any missing inputs manually.';
    if (run.status === 'extracting' || run.status === 'needs-review') {
      const documentExtraction = run.documentExtraction?.status === 'extracting'
        ? { ...run.documentExtraction, status: 'failed' as const, error: reason }
        : run.documentExtraction;
      run = this.deps.store.update(run.id, [run.status], {
        status: 'extraction-review', documentExtraction, failure: reason,
      }, 'queue-extraction-interrupted');
    }
    this.markNeedsInputReview(job, run, reason);
  }

  private markNeedsInputReview(job: QueueJobRecord, run: Run, reason: string) {
    const at = this.ts();
    const evidence = this.buildEvidenceRefs(run);
    this.db.prepare(`
      UPDATE queue_jobs
      SET state='needs-input-review', failure_class='missing-input', failure_reason=?,
          retry_eligible=0, next_retry_at=NULL, lease_owner=NULL, lease_expires_at=NULL, evidence_refs=?, updated_at=?
      WHERE id=?
    `).run(reason, JSON.stringify(evidence), at, job.id);
    this.deps.onJobTransition?.(this.getJob(job.id));
    void this.deps.notifications.emit({
      kind: 'needs-input-review',
      severity: 'warning',
      title: `Input review required: ${job.filename}`,
      message: reason,
      dedupeKey: `review:${job.id}`,
      runId: run.id,
      batchId: job.batchId ?? undefined,
      jobId: job.id,
    });
  }

  private markJobFailure(jobId: string, reason: string, failureClass: FailureClass, retryEligible: boolean) {
    const at = this.ts();
    this.db.prepare(`
      UPDATE queue_jobs
      SET state='failed', failure_class=?, failure_reason=?, retry_eligible=?,
          lease_owner=NULL, lease_expires_at=NULL, completed_at=?, updated_at=?
      WHERE id=?
    `).run(failureClass, reason, retryEligible ? 1 : 0, at, at, jobId);
    this.deps.onJobTransition?.(this.getJob(jobId));
  }

  private async handleOperationalFailure(
    job: QueueJobRecord,
    reason: string,
    failureClass: FailureClass,
    retryEligible: boolean,
  ): Promise<void> {
    const fresh = this.getJob(job.id);
    const at = this.ts();

    // 1. API Budget exhausted -> pause this job AND all pending queued jobs rather than cascading failures
    if (failureClass === 'budget-exhausted') {
      this.db.prepare(`
        UPDATE queue_jobs
        SET state='paused', failure_class='budget-exhausted', failure_reason=?, retry_eligible=1,
            lease_owner=NULL, lease_expires_at=NULL, next_retry_at=NULL, updated_at=?
        WHERE id=? OR state IN ('queued', 'retry-scheduled')
      `).run(reason, at, job.id);
      if (fresh.batchId) {
        this.db.prepare("UPDATE batches SET status='paused', updated_at=? WHERE id=?").run(at, fresh.batchId);
      }
      if (!this.pauseNoticeSent) {
        this.pauseNoticeSent = true;
        await this.deps.notifications.emit({
          kind: 'budget-exhausted',
          severity: 'danger',
          title: 'AI request allowance exhausted — pending jobs paused',
          message: `${reason} Remaining queued jobs were paused safely to prevent repeated failures or unauthorized requests.`,
          dedupeKey: 'budget-exhausted-global',
          batchId: fresh.batchId ?? undefined,
          jobId: fresh.id,
          runId: fresh.runId ?? undefined,
        });
      }
      this.deps.onJobTransition?.(this.getJob(job.id));
      return;
    }

    // 2. Target offline or temporary provider failure -> bounded retry with backoff
    if (retryEligible && fresh.attempts < fresh.maxAttempts) {
      const delay = this.retryDelaysMs[Math.min(fresh.attempts - 1, this.retryDelaysMs.length - 1)] ?? 5_000;
      const nextRetryAt = new Date(this.clock().getTime() + delay).toISOString();
      this.db.prepare(`
        UPDATE queue_jobs
        SET state='retry-scheduled', failure_class=?, failure_reason=?, retry_eligible=1,
            next_retry_at=?, lease_owner=NULL, lease_expires_at=NULL, updated_at=?
        WHERE id=?
      `).run(failureClass, reason, nextRetryAt, at, job.id);

      if (failureClass === 'target-offline') {
        await this.deps.notifications.emit({
          kind: 'target-offline',
          severity: 'warning',
          title: `Target application unavailable (retry ${fresh.attempts}/${fresh.maxAttempts})`,
          message: `${reason} Retry scheduled automatically.`,
          dedupeKey: `target-offline:${fresh.workflowId}`,
          batchId: fresh.batchId ?? undefined,
          jobId: fresh.id,
          runId: fresh.runId ?? undefined,
        });
      }
      this.deps.onJobTransition?.(this.getJob(job.id));
      return;
    }

    // 3. Target offline after max retries -> pause rather than silently dropping
    if (failureClass === 'target-offline') {
      this.db.prepare(`
        UPDATE queue_jobs
        SET state='paused', failure_class='target-offline', failure_reason=?, retry_eligible=1,
            lease_owner=NULL, lease_expires_at=NULL, next_retry_at=NULL, updated_at=?
        WHERE id=?
      `).run(`${reason} Paused after ${fresh.attempts} attempts.`, at, job.id);
      await this.deps.notifications.emit({
        kind: 'target-offline',
        severity: 'danger',
        title: `Target application offline — job paused`,
        message: `${fresh.filename} paused after ${fresh.attempts} attempts: ${reason}`,
        dedupeKey: `target-offline-paused:${fresh.workflowId}`,
        batchId: fresh.batchId ?? undefined,
        jobId: fresh.id,
        runId: fresh.runId ?? undefined,
      });
      this.deps.onJobTransition?.(this.getJob(job.id));
      return;
    }

    // 4. Semantic / unsupported control / missing input -> needs-input-review if a run exists, else failed
    if (failureClass === 'unsupported-control' || failureClass === 'missing-input') {
      this.db.prepare(`
        UPDATE queue_jobs
        SET state='needs-input-review', failure_class=?, failure_reason=?, retry_eligible=0,
            lease_owner=NULL, lease_expires_at=NULL, updated_at=?
        WHERE id=?
      `).run(failureClass, reason, at, job.id);
      await this.deps.notifications.emit({
        kind: failureClass === 'missing-input' ? 'needs-input-review' : 'workflow-failed',
        severity: 'warning',
        title: `Attention required: ${fresh.filename}`,
        message: reason,
        dedupeKey: `escalated:${fresh.id}`,
        batchId: fresh.batchId ?? undefined,
        jobId: fresh.id,
        runId: fresh.runId ?? undefined,
      });
      this.deps.onJobTransition?.(this.getJob(job.id));
      return;
    }

    // 5. Terminal failure
    this.markJobFailure(job.id, reason, failureClass, false);
    await this.deps.notifications.emit({
      kind: 'workflow-failed',
      severity: 'danger',
      title: `Workflow job failed: ${fresh.filename}`,
      message: reason,
      dedupeKey: `failed:${fresh.id}`,
      batchId: fresh.batchId ?? undefined,
      jobId: fresh.id,
      runId: fresh.runId ?? undefined,
    });
  }

  private async refreshBatchStatus(batchId: string): Promise<void> {
    const row = this.db.prepare('SELECT status, name FROM batches WHERE id=?').get(batchId);
    if (!row) return;
    const prevStatus = String(row.status) as BatchStatus;
    const name = String(row.name);
    const counts = this.computeBatchCounts(batchId);
    if (counts.total === 0) return;

    const inFlight = counts.queued + counts.active;
    let nextStatus: BatchStatus = 'active';
    let completedAt: string | null = null;

    if (inFlight > 0) {
      nextStatus = 'active';
    } else if (counts.paused > 0) {
      nextStatus = 'paused';
    } else if (counts.cancelled === counts.total) {
      nextStatus = 'cancelled';
      completedAt = this.ts();
    } else if (counts.failed > 0 || counts.duplicates > 0 || counts.needsReview > 0 || counts.uncertain > 0) {
      nextStatus = 'completed-with-exceptions';
      completedAt = this.ts();
    } else {
      nextStatus = 'completed';
      completedAt = this.ts();
    }

    const at = this.ts();
    this.db.prepare('UPDATE batches SET status=?, completed_at=?, updated_at=? WHERE id=?')
      .run(nextStatus, completedAt, at, batchId);

    const becameDone =
      (nextStatus === 'completed' || nextStatus === 'completed-with-exceptions') &&
      prevStatus !== 'completed' &&
      prevStatus !== 'completed-with-exceptions';

    if (becameDone) {
      const parts: string[] = [];
      if (counts.awaitingApproval > 0) parts.push(`${counts.awaitingApproval} awaiting approval`);
      if (counts.prepared > 0) parts.push(`${counts.prepared} prepared`);
      if (counts.verified > 0) parts.push(`${counts.verified} verified`);
      if (counts.needsReview > 0) parts.push(`${counts.needsReview} need input review`);
      if (counts.duplicates > 0) parts.push(`${counts.duplicates} duplicate`);
      if (counts.failed > 0) parts.push(`${counts.failed} failed`);
      await this.deps.notifications.emit({
        kind: 'batch-completed',
        severity: counts.failed > 0 || counts.needsReview > 0 ? 'warning' : 'success',
        title: `Batch finished: ${name}`,
        message: `Processed ${counts.total} documents: ${parts.join(', ') || 'completed'}.`,
        dedupeKey: `batch-done:${batchId}`,
        batchId,
      });
    }
  }

  /**
   * Centralized Approval Inbox payload with live staleness verification.
   */
  getApprovalInbox() {
    const allRows = this.db.prepare('SELECT data FROM runs ORDER BY rowid DESC LIMIT 200').all();
    const runs = allRows.map(r => JSON.parse(String(r.data)) as Run);
    const awaitingApproval: Record<string, unknown>[] = [];
    const needsInputReview: Record<string, unknown>[] = [];
    const needsAttention: Record<string, unknown>[] = [];

    for (const run of runs) {
      if (!['awaiting-approval', 'extraction-review', 'needs-review', 'submission-unknown'].includes(run.status)) continue;
      const wf = runWorkflow(run);
      const job = this.findJobByRunId(run.id);
      const events = this.deps.store.events(run.id);
      const usage = this.deps.meter.report(run.id);
      const workflowRequests = events.filter(e => e.kind === 'workflow-recovery-request');
      const liveRecoveryCount = events.filter(e => e.kind === 'live-recovery' || e.kind === 'visual-recovery-request').length +
        workflowRequests.filter(e => (e.detail as { source?: string } | undefined)?.source === 'gemini').length;
      const injectedRecoveryCount = workflowRequests.filter(e => (e.detail as { source?: string } | undefined)?.source === 'injected').length;
      const reusedCount = events.filter(e => e.kind === 'mapping-reused').length;
      const savedMappingCount = events.filter(e => e.kind === 'mapping-saved').length;
      const quarantinedCount = events.filter(e => e.kind === 'mapping-quarantined').length;

      const draft = run.leadDraft ?? run.assetDraft ?? run.preparedEnvelope ?? run.draft;
      let staleReason: string | null = null;
      if (run.status === 'awaiting-approval') {
        if (!draft) {
          staleReason = 'Prepared draft metadata is missing and must be re-prepared.';
        } else {
          // Check immutable workflow availability
          if (run.authored && run.workflowRef) {
            try {
              const entry = this.deps.library.get(run.workflowRef.id);
              if (entry.archived) staleReason = 'The workflow has been archived since preparation.';
            } catch {
              staleReason = 'The workflow definition could not be verified.';
            }
          }
          // Check live target-side staleness (e.g. ERP server draft check)
          if (!staleReason && this.deps.checkDraftStale) {
            staleReason = this.deps.checkDraftStale(run);
          }
        }
      }

      const semanticReviews = this.deps.semanticStore ? this.deps.semanticStore.reviewsForRun(run.id) : [];
      const item = {
        runId: run.id,
        jobId: job?.id ?? null,
        batchId: job?.batchId ?? run.initiation?.batchId ?? null,
        filename: run.filename,
        status: run.status,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        failure: run.failure ?? null,
        hasPdf: this.deps.store.pdf(run.id).length > 0,
        documentHash: run.documentExtraction?.documentHash ?? job?.documentSha256 ?? null,
        workflowRef: wf,
        protectionStatus: workflowProtectionStatus(run.authored?.workflow.semanticPolicy),
        semanticOutcome: run.semanticOutcome ?? null,
        semanticReviewId: run.semanticReviewId ?? null,
        semanticReviews,
        initiation: run.initiation ?? (job ? {
          sourceType: job.sourceType,
          sourceId: job.sourceId,
          batchId: job.batchId ?? undefined,
          jobId: job.id,
          label: String(job.sourceRef?.batchName ?? job.sourceRef?.ruleName ?? job.sourceRef?.scheduleName ?? job.sourceType),
          prepPolicy: job.prepPolicy,
        } : { sourceType: 'manual', label: 'Manual execution' }),
        sourceRef: job?.sourceRef ?? null,
        draft: draft ? {
          id: draft.id,
          version: draft.version,
          hash: draft.hash,
          payload: 'canonicalPayload' in draft ? draft.canonicalPayload : 'payload' in draft ? draft.payload : draft.invoice,
        } : null,
        extractedFields: run.documentExtraction?.fields ?? null,
        hasSelectableText: run.documentExtraction?.hasSelectableText ?? null,
        usage: { extraction: usage.extraction, recovery: usage.recovery, semantic: usage.semantic },
        recovery: {
          liveRecoveryCount,
          injectedRecoveryCount,
          reusedCount,
          savedMappingCount,
          quarantinedCount,
        },
        staleReason,
        approvalEligible: run.status === 'awaiting-approval' && !staleReason && Boolean(draft),
        canReprepare: Boolean(
          (run.authored && run.documentExtraction?.status === 'ready') ||
          (run.authored && Object.keys(run.authored.inputs).length > 0) ||
          (!run.authored && (run.invoice || run.assetInput || run.leadInput)),
        ),
      };

      if (run.status === 'awaiting-approval') awaitingApproval.push(item);
      else if (run.status === 'extraction-review') needsInputReview.push(item);
      else needsAttention.push(item);
    }

    return {
      awaitingApproval,
      needsInputReview,
      needsAttention,
      counts: {
        awaitingApproval: awaitingApproval.length,
        needsInputReview: needsInputReview.length,
        needsAttention: needsAttention.length,
      },
    };
  }

  getQueueSummary() {
    const rows = this.db.prepare('SELECT state, count(*) AS c FROM queue_jobs GROUP BY state').all();
    const byState: Record<string, number> = {};
    for (const r of rows) byState[String(r.state)] = Number(r.c);
    const total = Object.values(byState).reduce((a, b) => a + b, 0);
    return {
      total,
      active: (byState.extracting ?? 0) + (byState.preparing ?? 0),
      queued: (byState.queued ?? 0) + (byState['retry-scheduled'] ?? 0),
      needsInputReview: byState['needs-input-review'] ?? 0,
      awaitingApproval: byState['awaiting-approval'] ?? 0,
      verifiedCompleted: byState['verified-completed'] ?? 0,
      paused: byState.paused ?? 0,
      failed: byState.failed ?? 0,
      cancelled: byState.cancelled ?? 0,
      submissionUncertain: byState['submission-uncertain'] ?? 0,
      activeTargets: [...this.activeTargets],
    };
  }

  isBusy(): boolean {
    return this.activeJobPromises.size > 0;
  }

  async pump(): Promise<void> {
    if (this.stopped || this.pumping) return;
    this.pumping = true;
    try {
      while (!this.stopped) {
        const claimed = this.claimNext();
        if (!claimed) break;
        const p = this.processClaimedJob(claimed).finally(() => {
          this.activeJobPromises.delete(p);
        });
        this.activeJobPromises.add(p);
      }
    } finally {
      this.pumping = false;
    }
  }

  start(): void {
    this.stopped = false;
    const interval = this.deps.workerIntervalMs ?? 350;
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.pump();
      }, interval);
      this.timer.unref?.();
    }
    void this.pump();
  }

  async waitForIdle(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.pump();
      if (this.activeJobPromises.size === 0) {
        const ready = this.db.prepare(`
          SELECT count(*) AS c FROM queue_jobs
          WHERE state = 'queued' OR (state = 'retry-scheduled' AND next_retry_at <= ?)
        `).get(this.ts());
        if (Number(ready?.c ?? 0) === 0) return;
      }
      await new Promise(r => setTimeout(r, 80));
    }
    throw new Error('Timed out waiting for persistent queue to become idle.');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.activeJobPromises.size > 0) {
      await Promise.allSettled([...this.activeJobPromises]);
    }
  }
}
