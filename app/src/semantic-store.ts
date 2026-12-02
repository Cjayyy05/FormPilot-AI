import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SEMANTIC_POLICY_VERSION } from './contracts.ts';
import type {
  SemanticAttestationRecord,
  SemanticAttestationScope,
  SemanticReviewRecord,
} from './contracts.ts';
import { now, transaction } from './store.ts';

const parsed = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const json = (value: unknown) => JSON.stringify(value ?? null);

export const STAGE5L_MIGRATION_VERSION = 1;
export const STAGE5L_MIGRATION_NAME = 'stage5l_semantic_contracts_and_attestations';

export type MigrationRecord = {
  version: number;
  name: string;
  appliedAt: string;
};

/**
 * Applies additive Stage 5L SQLite tables without touching any historical
 * Stage 3–5K tables, serialized workflow definitions, digests, or approvals.
 */
export function applyStage5LMigration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS semantic_attestations (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      tenant TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL,
      contract_hash TEXT NOT NULL,
      page_id TEXT NOT NULL,
      field_key TEXT NOT NULL,
      action_op TEXT NOT NULL,
      locale TEXT NOT NULL,
      evidence_digest TEXT NOT NULL,
      status TEXT NOT NULL,
      policy_version INTEGER NOT NULL,
      reason TEXT NOT NULL,
      reviewer TEXT NOT NULL,
      source_run_id TEXT NOT NULL,
      last_verified_run_id TEXT,
      evidence_json TEXT NOT NULL,
      contract_summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      verified_at TEXT,
      quarantined_at TEXT,
      quarantine_reason TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS semantic_attestations_scope_uidx ON semantic_attestations(
      app_id, tenant, workflow_id, workflow_version, contract_hash, page_id, field_key, action_op, locale, evidence_digest
    );
    CREATE INDEX IF NOT EXISTS semantic_attestations_lookup_idx ON semantic_attestations(
      app_id, workflow_id, workflow_version, field_key, status
    );
    CREATE TABLE IF NOT EXISTS semantic_reviews (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      job_id TEXT,
      field_key TEXT NOT NULL,
      page_id TEXT NOT NULL,
      action_op TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      status TEXT NOT NULL,
      outcome TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      explanation TEXT NOT NULL,
      intended_json TEXT NOT NULL,
      previous_evidence_json TEXT,
      current_evidence_json TEXT NOT NULL,
      differences_json TEXT NOT NULL,
      adviser_json TEXT,
      reusable_eligible INTEGER NOT NULL DEFAULT 0,
      allowed_next_action TEXT NOT NULL,
      evidence_digest TEXT NOT NULL,
      decided_by TEXT,
      decided_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS semantic_reviews_run_idx ON semantic_reviews(run_id, created_at);
    CREATE INDEX IF NOT EXISTS semantic_reviews_status_idx ON semantic_reviews(status, created_at);
  `);

  const existing = db.prepare('SELECT version FROM schema_migrations WHERE version=?').get(STAGE5L_MIGRATION_VERSION);
  if (!existing) {
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?,?,?)')
      .run(STAGE5L_MIGRATION_VERSION, STAGE5L_MIGRATION_NAME, now());
  }
}

/**
 * Reverses the additive Stage 5L schema tables cleanly on an isolated database copy
 * while leaving all historical Stage 3–5K tables, runs, workflow_versions, mappings,
 * asset_submissions, batches, and queue_jobs untouched.
 * Never re-enables any consumed submission attempt.
 */
export function rollbackStage5LMigration(db: DatabaseSync): { rolledBack: boolean; preservedTables: string[] } {
  return transaction(db, () => {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
    if (!exists) return { rolledBack: false, preservedTables: [] };
    db.exec(`
      DROP TABLE IF EXISTS semantic_reviews;
      DROP TABLE IF EXISTS semantic_attestations;
      DELETE FROM schema_migrations WHERE version = ${STAGE5L_MIGRATION_VERSION};
    `);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map(row => String(row.name));
    return { rolledBack: true, preservedTables: tables };
  });
}

export function listMigrations(db: DatabaseSync): MigrationRecord[] {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (!exists) return [];
  return db
    .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC')
    .all()
    .map(row => ({
      version: Number(row.version),
      name: String(row.name),
      appliedAt: String(row.applied_at),
    }));
}

function rowToAttestation(row: Record<string, unknown>): SemanticAttestationRecord {
  return {
    id: String(row.id),
    scope: {
      appId: String(row.app_id),
      tenant: String(row.tenant),
      workflowId: String(row.workflow_id),
      workflowVersion: Number(row.workflow_version),
      contractHash: String(row.contract_hash),
      pageId: String(row.page_id),
      fieldKey: String(row.field_key),
      actionOp: String(row.action_op),
      locale: String(row.locale),
      evidenceDigest: String(row.evidence_digest),
    },
    status: String(row.status) as SemanticAttestationRecord['status'],
    policyVersion: Number(row.policy_version),
    reason: String(row.reason),
    reviewer: String(row.reviewer),
    sourceRunId: String(row.source_run_id),
    lastVerifiedRunId: row.last_verified_run_id ? String(row.last_verified_run_id) : undefined,
    evidenceSummary: parsed<Record<string, unknown>>(row.evidence_json),
    contractSummary: parsed<Record<string, unknown>>(row.contract_summary_json),
    createdAt: String(row.created_at),
    verifiedAt: row.verified_at ? String(row.verified_at) : undefined,
    quarantinedAt: row.quarantined_at ? String(row.quarantined_at) : undefined,
    quarantineReason: row.quarantine_reason ? String(row.quarantine_reason) : undefined,
  };
}

function rowToReview(row: Record<string, unknown>): SemanticReviewRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    jobId: row.job_id ? String(row.job_id) : undefined,
    fieldKey: String(row.field_key),
    pageId: String(row.page_id),
    actionOp: String(row.action_op),
    scope: parsed<SemanticAttestationScope>(row.scope_json),
    status: String(row.status) as SemanticReviewRecord['status'],
    outcome: String(row.outcome) as SemanticReviewRecord['outcome'],
    reasonCode: String(row.reason_code),
    explanation: String(row.explanation),
    intended: parsed<SemanticReviewRecord['intended']>(row.intended_json),
    previousEvidence: row.previous_evidence_json ? parsed<Record<string, unknown>>(row.previous_evidence_json) : undefined,
    currentEvidence: parsed<Record<string, unknown>>(row.current_evidence_json),
    differences: parsed<string[]>(row.differences_json),
    adviserAssessment: row.adviser_json ? parsed<SemanticReviewRecord['adviserAssessment']>(row.adviser_json) : undefined,
    reusableEligible: Boolean(row.reusable_eligible),
    allowedNextAction: String(row.allowed_next_action) as SemanticReviewRecord['allowedNextAction'],
    evidenceDigest: String(row.evidence_digest),
    decidedBy: row.decided_by ? String(row.decided_by) : undefined,
    decidedAt: row.decided_at ? String(row.decided_at) : undefined,
    createdAt: String(row.created_at),
  };
}

export class SemanticStore {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    applyStage5LMigration(db);
  }

  // ---- Attestations ----

  findExactAttestation(scope: SemanticAttestationScope): SemanticAttestationRecord | undefined {
    const row = this.db.prepare(`
      SELECT * FROM semantic_attestations
      WHERE app_id=? AND tenant=? AND workflow_id=? AND workflow_version=? AND contract_hash=?
        AND page_id=? AND field_key=? AND action_op=? AND locale=? AND evidence_digest=?
    `).get(
      scope.appId,
      scope.tenant,
      scope.workflowId,
      scope.workflowVersion,
      scope.contractHash,
      scope.pageId,
      scope.fieldKey,
      scope.actionOp,
      scope.locale,
      scope.evidenceDigest,
    );
    return row ? rowToAttestation(row) : undefined;
  }

  findVerifiedAttestation(scope: SemanticAttestationScope): SemanticAttestationRecord | undefined {
    const entry = this.findExactAttestation(scope);
    if (!entry || entry.status !== 'verified') return undefined;
    return entry;
  }

  findPendingOrVerifiedForField(
    scope: Omit<SemanticAttestationScope, 'evidenceDigest'>,
  ): SemanticAttestationRecord[] {
    return this.db.prepare(`
      SELECT * FROM semantic_attestations
      WHERE app_id=? AND tenant=? AND workflow_id=? AND workflow_version=? AND contract_hash=?
        AND page_id=? AND field_key=? AND action_op=? AND locale=?
        AND status IN ('verified', 'pending-verification')
      ORDER BY created_at DESC
    `).all(
      scope.appId,
      scope.tenant,
      scope.workflowId,
      scope.workflowVersion,
      scope.contractHash,
      scope.pageId,
      scope.fieldKey,
      scope.actionOp,
      scope.locale,
    ).map(row => rowToAttestation(row));
  }

  private upsertPendingAttestationInTx(params: {
    scope: SemanticAttestationScope;
    reason: string;
    reviewer: string;
    sourceRunId: string;
    evidenceSummary: Record<string, unknown>;
    contractSummary: Record<string, unknown>;
  }): SemanticAttestationRecord {
    const existing = this.findExactAttestation(params.scope);
    const ts = now();
    if (existing) {
      if (existing.status === 'verified') return existing;
      this.db.prepare(`
        UPDATE semantic_attestations
        SET status='pending-verification', reason=?, reviewer=?, source_run_id=?, evidence_json=?, contract_summary_json=?,
            quarantined_at=NULL, quarantine_reason=NULL
        WHERE id=?
      `).run(
        params.reason,
        params.reviewer,
        params.sourceRunId,
        json(params.evidenceSummary),
        json(params.contractSummary),
        existing.id,
      );
      return this.getAttestation(existing.id)!;
    }
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO semantic_attestations (
        id, app_id, tenant, workflow_id, workflow_version, contract_hash, page_id, field_key, action_op, locale,
        evidence_digest, status, policy_version, reason, reviewer, source_run_id, evidence_json, contract_summary_json, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id,
      params.scope.appId,
      params.scope.tenant,
      params.scope.workflowId,
      params.scope.workflowVersion,
      params.scope.contractHash,
      params.scope.pageId,
      params.scope.fieldKey,
      params.scope.actionOp,
      params.scope.locale,
      params.scope.evidenceDigest,
      'pending-verification',
      SEMANTIC_POLICY_VERSION,
      params.reason,
      params.reviewer,
      params.sourceRunId,
      json(params.evidenceSummary),
      json(params.contractSummary),
      ts,
    );
    return this.getAttestation(id)!;
  }

  createPendingAttestation(params: {
    scope: SemanticAttestationScope;
    reason: string;
    reviewer: string;
    sourceRunId: string;
    evidenceSummary: Record<string, unknown>;
    contractSummary: Record<string, unknown>;
  }): SemanticAttestationRecord {
    return transaction(this.db, () => this.upsertPendingAttestationInTx(params));
  }

  /**
   * Promotes a human-confirmed attestation to reusable 'verified' ONLY after
   * independent preparation verification has succeeded for the run.
   */
  promoteAttestation(id: string, verifiedRunId: string): SemanticAttestationRecord | undefined {
    return transaction(this.db, () => {
      const existing = this.getAttestation(id);
      if (!existing || !['pending-verification', 'verified'].includes(existing.status)) return undefined;
      const ts = now();
      this.db.prepare(`
        UPDATE semantic_attestations
        SET status='verified', verified_at=coalesce(verified_at, ?), last_verified_run_id=?
        WHERE id=?
      `).run(ts, verifiedRunId, id);
      return this.getAttestation(id);
    });
  }

  touchVerifiedAttestation(id: string, runId: string): void {
    this.db.prepare(`
      UPDATE semantic_attestations SET last_verified_run_id=? WHERE id=? AND status='verified'
    `).run(runId, id);
  }

  quarantineAttestation(id: string, reason: string): SemanticAttestationRecord | undefined {
    return transaction(this.db, () => {
      const ts = now();
      this.db.prepare(`
        UPDATE semantic_attestations
        SET status='quarantined', quarantined_at=?, quarantine_reason=?
        WHERE id=? AND status IN ('verified', 'pending-verification')
      `).run(ts, reason, id);
      return this.getAttestation(id);
    });
  }

  quarantineMismatchedForField(
    scope: Omit<SemanticAttestationScope, 'evidenceDigest'>,
    currentEvidenceDigest: string,
    reason: string,
  ): SemanticAttestationRecord[] {
    return transaction(this.db, () => {
      const active = this.findPendingOrVerifiedForField(scope).filter(
        item => item.scope.evidenceDigest !== currentEvidenceDigest,
      );
      const ts = now();
      const quarantined: SemanticAttestationRecord[] = [];
      for (const item of active) {
        this.db.prepare(`
          UPDATE semantic_attestations
          SET status='quarantined', quarantined_at=?, quarantine_reason=?
          WHERE id=? AND status IN ('verified', 'pending-verification')
        `).run(ts, reason, item.id);
        const updated = this.getAttestation(item.id);
        if (updated) quarantined.push(updated);
      }
      return quarantined;
    });
  }

  getAttestation(id: string): SemanticAttestationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM semantic_attestations WHERE id=?').get(id);
    return row ? rowToAttestation(row) : undefined;
  }

  listAttestations(filter?: { workflowId?: string; status?: SemanticAttestationRecord['status'] }): SemanticAttestationRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.workflowId) {
      clauses.push('workflow_id=?');
      params.push(filter.workflowId);
    }
    if (filter?.status) {
      clauses.push('status=?');
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM semantic_attestations ${where} ORDER BY created_at DESC LIMIT 200`)
      .all(...params)
      .map(row => rowToAttestation(row));
  }

  // ---- Semantic Reviews ----

  recordReview(input: Omit<SemanticReviewRecord, 'id' | 'createdAt' | 'status'>): SemanticReviewRecord {
    return transaction(this.db, () => {
      // Supersede any earlier pending review for the same run + field
      this.db.prepare(`
        UPDATE semantic_reviews SET status='superseded'
        WHERE run_id=? AND field_key=? AND status='pending'
      `).run(input.runId, input.fieldKey);
      const id = randomUUID();
      const ts = now();
      this.db.prepare(`
        INSERT INTO semantic_reviews (
          id, run_id, job_id, field_key, page_id, action_op, scope_json, status, outcome, reason_code,
          explanation, intended_json, previous_evidence_json, current_evidence_json, differences_json,
          adviser_json, reusable_eligible, allowed_next_action, evidence_digest, created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        id,
        input.runId,
        input.jobId ?? null,
        input.fieldKey,
        input.pageId,
        input.actionOp,
        json(input.scope),
        'pending',
        input.outcome,
        input.reasonCode,
        input.explanation,
        json(input.intended),
        input.previousEvidence ? json(input.previousEvidence) : null,
        json(input.currentEvidence),
        json(input.differences),
        input.adviserAssessment ? json(input.adviserAssessment) : null,
        input.reusableEligible ? 1 : 0,
        input.allowedNextAction,
        input.evidenceDigest,
        ts,
      );
      return this.getReview(id)!;
    });
  }

  getReview(id: string): SemanticReviewRecord | undefined {
    const row = this.db.prepare('SELECT * FROM semantic_reviews WHERE id=?').get(id);
    return row ? rowToReview(row) : undefined;
  }

  reviewsForRun(runId: string): SemanticReviewRecord[] {
    return this.db
      .prepare('SELECT * FROM semantic_reviews WHERE run_id=? ORDER BY created_at DESC')
      .all(runId)
      .map(row => rowToReview(row));
  }

  pendingReviews(): SemanticReviewRecord[] {
    return this.db
      .prepare("SELECT * FROM semantic_reviews WHERE status='pending' ORDER BY created_at DESC LIMIT 100")
      .all()
      .map(row => rowToReview(row));
  }

  confirmReview(
    reviewId: string,
    reviewer: string,
    reason?: string,
  ): { review: SemanticReviewRecord; attestation: SemanticAttestationRecord } {
    return transaction(this.db, () => {
      const review = this.getReview(reviewId);
      if (!review) throw new Error('Semantic review record was not found.');
      if (review.status !== 'pending') throw new Error(`Semantic review is already ${review.status}.`);
      if (review.outcome !== 'novel-potential-equivalence' || !review.reusableEligible || review.allowedNextAction !== 'confirm-equivalence-and-resume') {
        throw new Error('This semantic conflict cannot be confirmed as equivalent. Update the workflow contract or inspect the target application.');
      }
      const ts = now();
      this.db.prepare(`
        UPDATE semantic_reviews SET status='confirmed', decided_by=?, decided_at=? WHERE id=?
      `).run(reviewer, ts, reviewId);
      const attestation = this.upsertPendingAttestationInTx({
        scope: review.scope,
        reason: reason?.trim() || `Human confirmed equivalence: ${review.explanation}`,
        reviewer,
        sourceRunId: review.runId,
        evidenceSummary: review.currentEvidence,
        contractSummary: review.intended,
      });
      return { review: this.getReview(reviewId)!, attestation };
    });
  }

  rejectReview(reviewId: string, reviewer: string): SemanticReviewRecord {
    return transaction(this.db, () => {
      const review = this.getReview(reviewId);
      if (!review) throw new Error('Semantic review record was not found.');
      if (review.status !== 'pending') throw new Error(`Semantic review is already ${review.status}.`);
      const ts = now();
      this.db.prepare(`
        UPDATE semantic_reviews SET status='rejected', decided_by=?, decided_at=? WHERE id=?
      `).run(reviewer, ts, reviewId);
      return this.getReview(reviewId)!;
    });
  }
}
