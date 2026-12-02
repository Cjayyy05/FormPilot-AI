import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Browser, BrowserContext, Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import { allowsAttendedFixture, AttendedHttpsTransport, verifyAttendedSandbox, type AttendedHttpsFixture } from './attended-https.ts';
import {
  ByoaEgressProxy,
  authorizeByoaRedirect,
  installByoaPageGuard,
  matchPathPattern,
  type ByoaAuditedReadPost,
  type ByoaPageGuardController,
  type DestinationCheckOptions,
} from './byoa-network.ts';
import {
  applicationProfileSchema,
  type ApplicationProfileContract,
  type SessionIdentityContract,
} from './contracts.ts';
import { digest } from './invoice.ts';
import { captureSubmission, migrateInvestigationEvidence } from './investigation-provenance.ts';
import { now, transaction } from './store.ts';
import { executionEnvironment, type AssuranceRequest, type HumanReconciliation, type ObservedAcknowledgement, type SubmissionOutcome } from './byoa-assurance.ts';

export const STAGE5M_MIGRATION_VERSION = 2;
export const STAGE5M_MIGRATION_NAME = 'stage5m_byoa_profiles_and_guarded_submissions';

const parsed = <T>(v: unknown): T => JSON.parse(String(v)) as T;
const json = (v: unknown) => JSON.stringify(v ?? null);

export class ByoaAuthRequiredError extends Error {
  readonly profileId: string;
  readonly purpose: 'operator' | 'reader' | 'recorder';
  constructor(profileId: string, purpose: 'operator' | 'reader' | 'recorder', message: string) {
    super(message);
    this.name = 'ByoaAuthRequiredError';
    this.profileId = profileId;
    this.purpose = purpose;
  }
}

export class ByoaProfileRevokedError extends Error {
  readonly profileId: string;
  constructor(profileId: string, message = 'Application profile has been revoked.') {
    super(message);
    this.name = 'ByoaProfileRevokedError';
    this.profileId = profileId;
  }
}

export function applyStage5MMigration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS application_profiles (
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 1,
      data TEXT NOT NULL,
      policy_hash TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS application_profile_revisions (
      id TEXT NOT NULL REFERENCES application_profiles(id),
      revision INTEGER NOT NULL,
      data TEXT NOT NULL,
      policy_hash TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      PRIMARY KEY (id, revision)
    );
    CREATE TABLE IF NOT EXISTS byoa_submission_attempts (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      tenant TEXT NOT NULL,
      record_type TEXT NOT NULL,
      business_key TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES runs(id),
      draft_id TEXT NOT NULL,
      draft_hash TEXT NOT NULL,
      attempt TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL,
      stored_record_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS byoa_submission_key_uidx
      ON byoa_submission_attempts(profile_id, tenant, record_type, business_key);
    CREATE INDEX IF NOT EXISTS byoa_submission_run_idx
      ON byoa_submission_attempts(run_id);
  `);
  const existing = db.prepare('SELECT version FROM schema_migrations WHERE version=?').get(STAGE5M_MIGRATION_VERSION);
  if (!existing) {
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?,?,?)')
      .run(STAGE5M_MIGRATION_VERSION, STAGE5M_MIGRATION_NAME, now());
  }
}

export type ByoaSubmissionReservation = {
  id: string;
  profileId: string;
  tenant: string;
  recordType: string;
  businessKey: string;
  runId: string;
  draftId: string;
  draftHash: string;
  attempt: string;
  status: 'reserved' | 'forwarded' | 'verified' | 'uncertain';
  storedRecordId?: string;
  createdAt: string;
  updatedAt: string;
};

type QualificationFacts = {
  dryRunId: string;
  heldPayloadHash: string;
  semanticPolicyHash: string;
  readerProofHash: string;
  seedRecordId: string;
  authorityHash?: string;
  assurance?: AssuranceRequest;
};

export type ByoaSubmissionEvidence = {
  version: 1;
  assurance?: AssuranceRequest;
  qualificationDigest: string;
  approvedOperation: {
    method: string; path: string; payloadHash: string;
    canonical: Record<string, string>;
    heldFields?: Record<string, string>;
  };
  acknowledgement?: ObservedAcknowledgement;
  lookup?: { complete: boolean; count: number; matchedIds: string[]; reason?: string };
  readback?: { recordId: string; observedFields: Record<string, string>; mismatches: string[]; complete?: boolean };
  discrepancy?: string;
  outcome?: SubmissionOutcome;
  humanReview?: HumanReconciliation;
};

export class ByoaRegistry {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    applyStage5MMigration(db);
    migrateInvestigationEvidence(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS byoa_workflow_qualification (
        workflow_id TEXT NOT NULL,
        workflow_version INTEGER NOT NULL,
        definition_hash TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        profile_revision INTEGER NOT NULL,
        profile_hash TEXT NOT NULL,
        evidence_digest TEXT NOT NULL,
        evidence TEXT NOT NULL,
        PRIMARY KEY(workflow_id, workflow_version, definition_hash, profile_id, profile_revision, profile_hash)
      );
      CREATE TABLE IF NOT EXISTS byoa_submission_evidence (
        attempt TEXT PRIMARY KEY REFERENCES byoa_submission_attempts(attempt),
        data TEXT NOT NULL
      );
    `);
  }

  saveQualification(profile: ApplicationProfileContract, workflowId: string, version: number, definitionHash: string,
    evidence: QualificationFacts) {
    const current = this.get(profile.id);
    if (current.revokedAt || current.revision !== profile.revision || current.policyHash !== profile.policyHash || !profile.policyHash) {
      throw new Error('The application changed during qualification.');
    }
    const evidenceDigest = digest({ profile: profile.policyHash, workflowId, version, definitionHash, ...evidence });
    this.db.prepare(`INSERT OR REPLACE INTO byoa_workflow_qualification VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(workflowId, version, definitionHash, profile.id, profile.revision, profile.policyHash, evidenceDigest, json(evidence));
    return { evidenceDigest, ...evidence };
  }

  qualification(profile: ApplicationProfileContract, workflowId: string, version: number, definitionHash: string) {
    const current = this.get(profile.id);
    if (current.revokedAt || current.revision !== profile.revision || current.policyHash !== profile.policyHash || !profile.policyHash) return;
    const proof = this.db.prepare(`SELECT evidence_digest, evidence FROM byoa_workflow_qualification
      WHERE workflow_id=? AND workflow_version=? AND definition_hash=? AND profile_id=? AND profile_revision=? AND profile_hash=?`)
      .get(workflowId, version, definitionHash, profile.id, profile.revision, profile.policyHash);
    if (!proof) return;
    const evidence = parsed<QualificationFacts>(proof.evidence);
    if (digest({ profile: profile.policyHash, workflowId, version, definitionHash, ...evidence }) !== proof.evidence_digest) return;
    return { ...evidence, evidenceDigest: String(proof.evidence_digest) };
  }

  private normalizeAndHash(input: Omit<ApplicationProfileContract, 'policyHash'> & { policyHash?: string }): ApplicationProfileContract {
    const validated = applicationProfileSchema.parse({
      ...input, policyHash: undefined, qualificationStatus: 'unqualified', qualificationNotes: undefined, revokedAt: undefined,
    });
    // Validate every origin URL cleanly
    for (const origin of [...validated.origins, ...(validated.staticAssetOrigins ?? [])]) {
      const u = new URL(origin);
      if (u.username || u.password || u.pathname !== '/' || u.search || u.hash || origin !== u.origin) {
        throw new Error('An authorized origin must contain only the normalized scheme, hostname and optional port.');
      }
      if (validated.deploymentMode !== 'loopback-lab' && u.protocol !== 'https:') {
        throw new Error(`HTTPS profile "${validated.displayName}" requires HTTPS origins only.`);
      }
      if (validated.deploymentMode === 'loopback-lab' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname.toLowerCase())) {
        throw new Error(`Loopback lab profile "${validated.displayName}" allows loopback origins only.`);
      }
    }
    if (validated.deploymentMode === 'attended-https' && (validated.origins.length !== 1 ||
      validated.staticAssetOrigins?.length || validated.supportTier !== 'preparation-only')) {
      throw new Error('Attended HTTPS requires one exact origin and preparation-only support.');
    }
    const policyHash = digest({ ...validated, policyHash: undefined, revokedAt: undefined });
    return { ...validated, policyHash };
  }

  list(): ApplicationProfileContract[] {
    return this.db
      .prepare('SELECT data FROM application_profiles ORDER BY updated_at DESC')
      .all()
      .map(row => parsed<ApplicationProfileContract>(row.data));
  }

  get(id: string): ApplicationProfileContract {
    const row = this.db.prepare('SELECT data FROM application_profiles WHERE id=?').get(id);
    if (!row) throw new Error('Registered application profile was not found.');
    return parsed<ApplicationProfileContract>(row.data);
  }

  getRevision(id: string, revision: number): ApplicationProfileContract {
    const row = this.db.prepare('SELECT data FROM application_profile_revisions WHERE id=? AND revision=?').get(id, revision);
    if (!row) throw new Error(`Application profile ${id} revision ${revision} was not found.`);
    return parsed<ApplicationProfileContract>(row.data);
  }

  register(raw: Omit<ApplicationProfileContract, 'id' | 'revision' | 'policyHash'> & { id?: string }): ApplicationProfileContract {
    return transaction(this.db, () => {
      const id = raw.id?.trim() || `byoa-${randomUUID().slice(0, 8)}`;
      const existing = this.db.prepare('SELECT id FROM application_profiles WHERE id=?').get(id);
      if (existing) throw new Error(`Application profile "${id}" already exists.`);
      const profile = this.normalizeAndHash({ ...raw, id, revision: 1 });
      const ts = now();
      this.db.prepare(`
        INSERT INTO application_profiles (id, revision, data, policy_hash, revoked_at, created_at, updated_at)
        VALUES (?,?,?,?,NULL,?,?)
      `).run(profile.id, profile.revision, json(profile), profile.policyHash!, ts, ts);
      this.db.prepare(`
        INSERT INTO application_profile_revisions (id, revision, data, policy_hash, saved_at)
        VALUES (?,?,?,?,?)
      `).run(profile.id, profile.revision, json(profile), profile.policyHash!, ts);
      return profile;
    });
  }

  update(id: string, expectedRevision: number, raw: Omit<ApplicationProfileContract, 'id' | 'revision' | 'policyHash'>): ApplicationProfileContract {
    return transaction(this.db, () => {
      const current = this.get(id);
      if (current.revokedAt) throw new ByoaProfileRevokedError(id);
      if (current.revision !== expectedRevision) {
        throw new Error('Application profile revision changed. Refresh before updating.');
      }
      const next = this.normalizeAndHash({ ...raw, id, revision: current.revision + 1 });
      const ts = now();
      this.db.prepare(`
        UPDATE application_profiles SET revision=?, data=?, policy_hash=?, updated_at=? WHERE id=?
      `).run(next.revision, json(next), next.policyHash!, ts, id);
      this.db.prepare(`
        INSERT INTO application_profile_revisions (id, revision, data, policy_hash, saved_at)
        VALUES (?,?,?,?,?)
      `).run(next.id, next.revision, json(next), next.policyHash!, ts);
      return next;
    });
  }

  revoke(id: string, reason?: string): ApplicationProfileContract {
    return transaction(this.db, () => {
      const current = this.get(id);
      const ts = now();
      const revoked: ApplicationProfileContract = {
        ...current,
        qualificationStatus: 'revoked',
        qualificationNotes: reason ?? current.qualificationNotes ?? 'Revoked by owner.',
        revokedAt: ts,
      };
      this.db.prepare(`
        UPDATE application_profiles SET data=?, revoked_at=?, updated_at=? WHERE id=?
      `).run(json(revoked), ts, ts, id);
      return revoked;
    });
  }

  // ---- Durable BYOA submission reservations ----

  findReservation(profileId: string, tenant: string, recordType: string, businessKey: string): ByoaSubmissionReservation | undefined {
    const row = this.db.prepare(`
      SELECT * FROM byoa_submission_attempts
      WHERE profile_id=? AND tenant=? AND record_type=? AND business_key=?
    `).get(profileId, tenant, recordType, businessKey);
    return row ? this.mapReservation(row) : undefined;
  }

  findReservationByRun(runId: string): ByoaSubmissionReservation | undefined {
    const row = this.db.prepare('SELECT * FROM byoa_submission_attempts WHERE run_id=?').get(runId);
    return row ? this.mapReservation(row) : undefined;
  }

  reserveSubmission(params: {
    profileId: string;
    tenant: string;
    recordType: string;
    businessKey: string;
    runId: string;
    draftId: string;
    draftHash: string;
    attempt: string;
    evidence?: ByoaSubmissionEvidence;
  }): ByoaSubmissionReservation {
    return transaction(this.db, () => {
      const existing = this.findReservation(params.profileId, params.tenant, params.recordType, params.businessKey);
      if (existing) {
        throw new Error(`A submission attempt already exists for business key "${params.businessKey}". Reconcile execution ${existing.runId.slice(0, 8)} instead of resubmitting.`);
      }
      const id = randomUUID();
      const ts = now();
      this.db.prepare(`
        INSERT INTO byoa_submission_attempts (
          id, profile_id, tenant, record_type, business_key, run_id, draft_id, draft_hash, attempt, status, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,'reserved',?,?)
      `).run(
        id,
        params.profileId,
        params.tenant,
        params.recordType,
        params.businessKey,
        params.runId,
        params.draftId,
        params.draftHash,
        params.attempt,
        ts,
        ts,
      );
      if (params.evidence) {
        this.db.prepare('INSERT INTO byoa_submission_evidence VALUES (?,?)').run(params.attempt, json(params.evidence));
      }
      const reservation = this.findReservation(params.profileId, params.tenant, params.recordType, params.businessKey)!;
      captureSubmission(this.db, reservation, params.evidence, 'reservation');
      return reservation;
    });
  }

  updateReservationStatus(attempt: string, status: ByoaSubmissionReservation['status'], storedRecordId?: string): void {
    transaction(this.db, () => {
      this.db.prepare(`
      UPDATE byoa_submission_attempts
      SET status=?, stored_record_id=coalesce(?, stored_record_id), updated_at=?
      WHERE attempt=?
      `).run(status, storedRecordId ?? null, now(), attempt);
      const row = this.db.prepare('SELECT * FROM byoa_submission_attempts WHERE attempt=?').get(attempt);
      if (row) captureSubmission(this.db, this.mapReservation(row));
    });
  }

  submissionEvidence(attempt: string): ByoaSubmissionEvidence | undefined {
    const row = this.db.prepare('SELECT data FROM byoa_submission_evidence WHERE attempt=?').get(attempt);
    return row ? parsed<ByoaSubmissionEvidence>(row.data) : undefined;
  }

  updateSubmissionEvidence(attempt: string, change: Partial<ByoaSubmissionEvidence>): void {
    transaction(this.db, () => {
      const prior = this.submissionEvidence(attempt);
      if (!prior) return; // Older reservations retain their original interpretation.
      const next = { ...prior, ...change };
      this.db.prepare('UPDATE byoa_submission_evidence SET data=? WHERE attempt=?').run(json(next), attempt);
      const row = this.db.prepare('SELECT * FROM byoa_submission_attempts WHERE attempt=?').get(attempt);
      if (row) captureSubmission(this.db, this.mapReservation(row), next);
    });
  }

  recordHumanReconciliation(runId: string, attempt: string, review: HumanReconciliation): void {
    transaction(this.db, () => {
      const run = this.db.prepare('SELECT status FROM runs WHERE id=?').get(runId);
      const reservation = this.findReservationByRun(runId);
      const evidence = this.submissionEvidence(attempt);
      if (run?.status !== 'submission-unknown' || reservation?.attempt !== attempt || !evidence || evidence.humanReview) {
        throw new Error('Select an uncertain attempt that has no recorded reconciliation.');
      }
      this.db.prepare('UPDATE byoa_submission_evidence SET data=? WHERE attempt=?')
        .run(json({ ...evidence, humanReview: review }), attempt);
    });
  }

  private mapReservation(row: Record<string, unknown>): ByoaSubmissionReservation {
    return {
      id: String(row.id),
      profileId: String(row.profile_id),
      tenant: String(row.tenant),
      recordType: String(row.record_type),
      businessKey: String(row.business_key),
      runId: String(row.run_id),
      draftId: String(row.draft_id),
      draftHash: String(row.draft_hash),
      attempt: String(row.attempt),
      status: String(row.status) as ByoaSubmissionReservation['status'],
      storedRecordId: row.stored_record_id ? String(row.stored_record_id) : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}

// ---------------------------------------------------------------------------
// Isolated In-Memory Operator / Reader / Recorder Session Manager
// ---------------------------------------------------------------------------

export type LiveByoaSession = {
  profile: ApplicationProfileContract;
  purpose: 'operator' | 'reader' | 'recorder';
  proxy: ByoaEgressProxy | AttendedHttpsTransport;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  guard: ByoaPageGuardController;
  identity: SessionIdentityContract;
  mutex: Promise<void>;
};

export class ByoaSessionManager {
  private readonly registry: ByoaRegistry;
  private readonly sessions = new Map<string, LiveByoaSession>();
  private readonly networkOptions?: DestinationCheckOptions;
  private readonly ignoreHttpsErrorsForControlledFixture?: boolean;
  private readonly auditedReadPosts: ReadonlyMap<string, ByoaAuditedReadPost>;
  private readonly suppressedBackgroundPosts: ReadonlySet<string>;
  private readonly attendedFixture?: AttendedHttpsFixture;

  constructor(
    registry: ByoaRegistry,
    options?: { networkOptions?: DestinationCheckOptions; ignoreHttpsErrorsForControlledFixture?: boolean;
      auditedReadPosts?: readonly ByoaAuditedReadPost[]; suppressedBackgroundPosts?: readonly string[];
      attendedFixture?: AttendedHttpsFixture },
  ) {
    this.registry = registry;
    this.networkOptions = options?.networkOptions;
    this.ignoreHttpsErrorsForControlledFixture = options?.ignoreHttpsErrorsForControlledFixture;
    this.auditedReadPosts = new Map(options?.auditedReadPosts?.map(rule => [rule.url, {...rule}]));
    this.suppressedBackgroundPosts = new Set(options?.suppressedBackgroundPosts);
    this.attendedFixture = options?.attendedFixture;
  }

  attendedAvailable(profile: ApplicationProfileContract) {
    return !profile.revokedAt && allowsAttendedFixture(profile, this.attendedFixture);
  }

  private key(profileId: string, purpose: 'operator' | 'reader' | 'recorder') {
    return `${profileId}:${purpose}`;
  }

  statusFor(profileId: string): {
    operator: SessionIdentityContract;
    reader?: SessionIdentityContract;
  } {
    const profile = this.registry.get(profileId);
    const buildStatus = (purpose: 'operator' | 'reader'): SessionIdentityContract => {
      const live = this.sessions.get(this.key(profileId, purpose));
      if (profile.revokedAt) {
        return {
          profileId,
          profileRevision: profile.revision,
          purpose,
          origin: profile.origins[0]!,
          tenant: profile.tenantMarker.expectedTenant,
          roleName: purpose === 'operator' ? profile.operatorRole.roleName : (profile.readerRole?.roleName ?? 'reader'),
          authenticatedAt: '',
          lastVerifiedAt: '',
          status: 'revoked',
        };
      }
      if (!live) {
        return {
          profileId,
          profileRevision: profile.revision,
          purpose,
          origin: profile.origins[0]!,
          tenant: profile.tenantMarker.expectedTenant,
          roleName: purpose === 'operator' ? profile.operatorRole.roleName : (profile.readerRole?.roleName ?? 'reader'),
          authenticatedAt: '',
          lastVerifiedAt: '',
          status: 'disconnected',
        };
      }
      return { ...live.identity };
    };
    return {
      operator: buildStatus('operator'),
      ...(profile.readerRole ? { reader: buildStatus('reader') } : {}),
    };
  }

  /**
   * Opens a dedicated isolated headed Chromium context routed strictly through
   * the deny-by-default ByoaEgressProxy so the user can authenticate manually.
   * Recording, adviser access, and replay remain disabled during sign-in.
   */
  async startManualAuth(
    profileId: string,
    purpose: 'operator' | 'reader' | 'recorder',
    authPath?: string,
  ): Promise<LiveByoaSession> {
    const profile = this.registry.get(profileId);
    if (profile.revokedAt) throw new ByoaProfileRevokedError(profileId);
    if (executionEnvironment(profile) === 'hosted-unavailable') {
      throw new Error('HTTPS browser execution is disabled until independent containment and redirect enforcement are qualified.');
    }
    const attended = executionEnvironment(profile) === 'trusted-attended-https';
    if (attended && !this.attendedAvailable(profile)) throw new Error('Attended HTTPS is disabled outside the reviewed local fixture.');
    await this.disconnect(profileId, purpose);

    const proxy = attended ? undefined : new ByoaEgressProxy(profile, this.networkOptions);
    const transport = attended && this.attendedFixture ? new AttendedHttpsTransport(profile, purpose, this.attendedFixture, () => {
      const current = this.registry.get(profile.id);
      return current.revision === profile.revision && current.policyHash === profile.policyHash && this.attendedAvailable(current);
    }, () => {
      const current = this.sessions.get(this.key(profileId, purpose));
      if (current) current.identity.status = 'expired';
    }) : undefined;
    const egress = proxy ?? transport!;
    let browser: Browser | undefined;
    try {
      const proxyUrl = await egress.start();
      if (attended) {
        process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0';
        const { chromium } = await import('playwright');
        browser = await chromium.launch({ headless: false, chromiumSandbox: true,
          proxy: { server: proxyUrl, bypass: '<-loopback>' },
          args: ['--enable-automation', '--disable-background-networking', '--disable-quic',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
            '--enable-features=NetworkServiceSandbox'] });
        await verifyAttendedSandbox(browser);
      } else browser = await openBrowser();
      const context = await browser.newContext({
        ...(!attended ? { proxy: { server: proxyUrl } } : {}),
        serviceWorkers: 'block',
        acceptDownloads: false,
        ignoreHTTPSErrors: !attended && Boolean(this.ignoreHttpsErrorsForControlledFixture),
        viewport: { width: 1280, height: 900 },
      });
      context.setDefaultTimeout(10_000);
      context.setDefaultNavigationTimeout(15_000);
      const page = await context.newPage();
      const guard = await installByoaPageGuard(context, page, profile, purpose, undefined, this.auditedReadPosts,
        this.suppressedBackgroundPosts, transport?.mediate.bind(transport));
      guard.setMode('auth');
      proxy?.setRedirectPolicy((from, method, status, location) =>
        authorizeByoaRedirect(profile, purpose, guard.mode, from, method, status, location));

      const loginRoute = authPath ?? profile.allowedRoutes.find(r => r.requestClass === 'auth')?.pathPattern ?? '/';
      const cleanPath = loginRoute.includes('*') ? '/' : loginRoute;
      const login = new URL(cleanPath, profile.origins[0]);
      if (login.origin !== new URL(profile.origins[0]!).origin || login.hash ||
        !profile.allowedRoutes.some(route => route.requestClass === 'auth' && route.methods.includes('GET') &&
          (route.purpose === 'both' || route.purpose === (purpose === 'recorder' ? 'operator' : purpose)) &&
          (!login.search || route.allowQuery) && matchPathPattern(login.pathname, route.pathPattern))) {
        throw new Error('Choose an authorized sign-in page for this session.');
      }
      const response = await page.goto(login.href, { waitUntil: 'domcontentloaded' });
      if (!response?.ok()) throw new Error('The authorized sign-in page did not open.');

      const roleName = purpose === 'reader' ? (profile.readerRole?.roleName ?? 'reader') : profile.operatorRole.roleName;
      const session: LiveByoaSession = {
        profile,
        purpose,
        proxy: egress,
        browser,
        context,
        page,
        guard,
        identity: {
          profileId,
          profileRevision: profile.revision,
          purpose,
          origin: profile.origins[0]!,
          tenant: profile.tenantMarker.expectedTenant,
          roleName,
          authenticatedAt: '',
          lastVerifiedAt: '',
          status: 'authenticating',
        },
        mutex: Promise.resolve(),
      };
      this.sessions.set(this.key(profileId, purpose), session);
      return session;
    } catch (error) {
      await browser?.close().catch(() => {});
      await egress.close().catch(() => {});
      throw error;
    }
  }

  /**
   * Verifies that the manually authenticated browser context is on the exact
   * authorized origin, matches the registered tenant marker, and matches the
   * expected operator or reader role/account marker.
   */
  async confirmAuthenticated(profileId: string, purpose: 'operator' | 'reader' | 'recorder'): Promise<SessionIdentityContract> {
    const live = this.sessions.get(this.key(profileId, purpose));
    if (!live || !live.browser.isConnected() || live.page.isClosed()) {
      throw new ByoaAuthRequiredError(profileId, purpose, `Start manual sign-in for ${purpose} session first.`);
    }
    const profile = this.registry.get(profileId);
    if (profile.revokedAt) {
      await this.disconnect(profileId, purpose);
      throw new ByoaProfileRevokedError(profileId);
    }

    await this.verifySessionMarkers(live, profile);
    const ts = now();
    live.identity = {
      ...live.identity,
      authenticatedAt: live.identity.authenticatedAt || ts,
      lastVerifiedAt: ts,
      status: 'authenticated',
    };
    live.guard.setMode(purpose === 'reader' ? 'verify-read' : 'recording');
    return { ...live.identity };
  }

  async pickElement(profileId: string, purpose: 'operator' | 'reader',
    kind: 'element' | 'row' | 'link', scope?: string): Promise<string> {
    return this.withSession(profileId, purpose, async live => {
      live.guard.setMode('verify-read');
      const selector = await live.page.evaluate(({ kind, scope }) => new Promise<string | undefined>(resolve => {
        const privateElement = 'input[type=password], input[type=hidden], input[type=file], [data-secret], [autocomplete*=password], [autocomplete=one-time-code]';
        const finish = (selector?: string) => {
          clearTimeout(timeout);
          delete document.documentElement.dataset.formpilotPicking;
          window.removeEventListener('click', pick, true);
          window.removeEventListener('keydown', cancel, true);
          resolve(selector);
        };
        function cancel(event: KeyboardEvent) {
          if (event.isTrusted && event.key === 'Escape') finish();
        }
        function pick(event: MouseEvent) {
          if (!event.isTrusted || !(event.target instanceof Element)) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          const clicked = event.target;
          const selected = kind === 'row' ? clicked.closest('tr,[role=row],li,[data-row]')
            : kind === 'link' ? clicked.closest('a[href]') : clicked;
          if (!selected || selected.closest(privateElement)) return finish();
          const root = scope ? selected.closest(scope) : document;
          if (!root || root === selected) return finish();
          const tag = selected.localName;
          const classes = [...selected.classList].filter(name => /^[a-zA-Z][\w-]*$/.test(name)).slice(0, 3);
          if (kind === 'row') {
            if (classes.length) return finish(tag + classes.map(name => '.' + CSS.escape(name)).join(''));
            if (selected.parentElement?.id) return finish(`#${CSS.escape(selected.parentElement.id)} > ${tag}`);
            if (tag === 'tr' && selected.closest('table')?.id) return finish(`#${CSS.escape(selected.closest('table')!.id)} tbody tr`);
            return finish();
          }
          const candidates = [
            ...(selected.id && !scope ? [`#${CSS.escape(selected.id)}`] : []),
            ...['data-fieldname', 'name'].flatMap(name => {
              const value = selected.getAttribute(name);
              return value && /^[a-zA-Z][\w-]*$/.test(value) ? [`${tag}[${name}="${CSS.escape(value)}"]`] : [];
            }),
            ...classes.map(name => `${tag}.${CSS.escape(name)}`),
            tag,
          ];
          const unique = candidates.find(candidate => root.querySelectorAll(candidate).length === 1);
          if (unique && (scope || unique.startsWith('#') || unique.includes('['))) return finish(unique);
          if (!scope && selected.parentElement) {
            const parent = selected.parentElement;
            const parentAnchors = [
              ...(parent.id ? [`#${CSS.escape(parent.id)}`] : []),
              ...[...parent.classList].filter(name => /^[a-zA-Z][\w-]*$/.test(name))
                .map(name => `${parent.localName}.${CSS.escape(name)}`),
            ].filter(anchor => document.querySelectorAll(anchor).length === 1);
            for (const anchor of parentAnchors) {
              for (const candidate of candidates) {
                const selector = `${anchor} > ${candidate}`;
                const matches = document.querySelectorAll(selector);
                if (matches.length === 1 && matches[0] === selected) return finish(selector);
              }
            }
          }
          if (unique) return finish(unique);
          const parts: string[] = [];
          let node: Element | null = selected;
          while (node && node !== root && parts.length < 8) {
            const parent: Element | null = node.parentElement;
            if (!parent) break;
            const ordinal = Array.from(parent.children).filter(sibling => sibling.localName === node!.localName).indexOf(node);
            parts.unshift(`${node.localName}:nth-of-type(${ordinal + 1})`);
            if (parent.id && /^[a-zA-Z][\w-]*$/.test(parent.id) && !scope) {
              const selector = `#${CSS.escape(parent.id)} > ${parts.join(' > ')}`;
              if (document.querySelectorAll(selector).length === 1) return finish(selector);
            }
            if (root === document && !scope) {
              for (const parentClass of [...parent.classList].filter(name => /^[a-zA-Z][\w-]*$/.test(name))) {
                const selector = `${parent.localName}.${CSS.escape(parentClass)} > ${parts.join(' > ')}`;
                if (document.querySelectorAll(selector).length === 1) return finish(selector);
              }
            }
            node = parent;
          }
          return finish(node === root ? `:scope > ${parts.join(' > ')}` : undefined);
        }
        const timeout = setTimeout(() => finish(), 25_000);
        document.documentElement.dataset.formpilotPicking = 'true';
        window.addEventListener('click', pick, true);
        window.addEventListener('keydown', cancel, true);
      }), { kind, scope });
      if (!selector || selector.length > 160) throw new Error('No supported element was selected. Choose an identifiable element and try again.');
      return selector;
    });
  }

  async verifySessionMarkers(live: LiveByoaSession, profile: ApplicationProfileContract): Promise<void> {
    if (!live.browser.isConnected() || live.page.isClosed()) {
      live.identity.status = 'expired';
      throw new ByoaAuthRequiredError(profile.id, live.purpose, `The ${live.purpose} browser session closed. Manual reauthentication is required.`);
    }
    const currentUrl = new URL(live.page.url());
    const allowedOrigins = new Set(profile.origins.map(o => new URL(o).origin));
    if (!allowedOrigins.has(currentUrl.origin)) {
      live.identity.status = 'expired';
      throw new ByoaAuthRequiredError(profile.id, live.purpose, `Session navigated away from authorized origin (${currentUrl.origin}). Reauthenticate manually.`);
    }
    const role = live.purpose === 'reader' ? profile.readerRole : profile.operatorRole;
    if ((!profile.tenantMarker.selector && !profile.tenantMarker.titleIncludes && !profile.tenantMarker.exactText) ||
      !role || (!role.accountMarkerSelector && !role.accountMarkerByText) || !role.expectedAccountText ||
      (live.purpose === 'reader' && role.canWrite)) {
      live.identity.status = 'expired';
      throw new ByoaAuthRequiredError(profile.id, live.purpose, 'Configure tenant and account identity observations before confirming sign-in.');
    }
    if (profile.tenantMarker.exactText && await live.page.getByText(profile.tenantMarker.exactText, { exact: true }).count() !== 1) {
      live.identity.status = 'expired';
      throw new ByoaAuthRequiredError(profile.id, live.purpose, 'The exact tenant marker was not uniquely identified.');
    }
    if (profile.tenantMarker.urlPrefix && !live.page.url().startsWith(profile.tenantMarker.urlPrefix)) {
      live.identity.status = 'expired';
      throw new ByoaAuthRequiredError(profile.id, live.purpose, 'Tenant URL prefix mismatch.');
    }
    if (profile.tenantMarker.titleIncludes) {
      const title = await live.page.title();
      if (!title.includes(profile.tenantMarker.titleIncludes)) {
        live.identity.status = 'expired';
        throw new ByoaAuthRequiredError(
          profile.id,
          live.purpose,
          `Tenant marker mismatch: page title "${title}" does not contain "${profile.tenantMarker.titleIncludes}". Reauthenticate manually.`,
        );
      }
    }
    if (profile.tenantMarker.selector) {
      let count = await live.page.locator(profile.tenantMarker.selector).count();
      if (count < 1 && live.identity.status === 'authenticated') {
        await live.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        count = await live.page.locator(profile.tenantMarker.selector).count();
      }
      if (count !== 1) {
        live.identity.status = 'expired';
        throw new ByoaAuthRequiredError(profile.id, live.purpose, `Tenant marker "${profile.tenantMarker.selector}" is not present. Session may have expired.`);
      }
      const el = live.page.locator(profile.tenantMarker.selector).first();
      const text = [
        (await el.innerText().catch(() => '')) || (await el.textContent().catch(() => '')) || '',
        (await el.getAttribute('title').catch(() => '')) || '',
        (await el.getAttribute('aria-label').catch(() => '')) || '',
        (await el.getAttribute('alt').catch(() => '')) || '',
        (await el.getAttribute('src').catch(() => '')) || '',
      ].map(s => s.trim()).filter(Boolean).join(' ').trim();
      if (profile.tenantMarker.expectedTenant && !text.toLowerCase().includes(profile.tenantMarker.expectedTenant.toLowerCase())) {
        live.identity.status = 'expired';
        throw new ByoaAuthRequiredError(
          profile.id,
          live.purpose,
          `Wrong tenant detected: expected "${profile.tenantMarker.expectedTenant}", observed "${text}".`,
        );
      }
    }

    if (role.accountMarkerSelector || role.accountMarkerByText) {
      const el = (role.accountMarkerSelector ? live.page.locator(role.accountMarkerSelector)
        : live.page.getByText(role.expectedAccountText, { exact: true })).filter({ visible: true });
      if ((await el.count()) !== 1 || !(await el.isVisible())) {
        live.identity.status = 'expired';
        throw new ByoaAuthRequiredError(profile.id, live.purpose, `Authenticated ${live.purpose} account marker is missing. Sign in again.`);
      }
      const attrLabel = ((await el.getAttribute('title').catch(() => '')) || (await el.getAttribute('aria-label').catch(() => '')) || '').trim();
      const textLabel = ((await el.innerText().catch(() => '')) || (await el.textContent().catch(() => '')) || '').trim();
      if (![textLabel, attrLabel].some(label => label === role.expectedAccountText)) {
        live.identity.status = 'expired';
        throw new ByoaAuthRequiredError(
          profile.id,
          live.purpose,
          `The current page does not show the configured ${live.purpose} account identity.`,
        );
      }
      live.identity.accountLabel = role.expectedAccountText;
    }
    live.identity.lastVerifiedAt = now();
  }

  /**
   * Acquires exclusive serialized access to an authenticated session, validating
   * that the profile is active and the session markers still match.
   */
  async withSession<T>(
    profileId: string,
    purpose: 'operator' | 'reader' | 'recorder',
    work: (session: LiveByoaSession) => Promise<T>,
  ): Promise<T> {
    const profile = this.registry.get(profileId);
    if (profile.revokedAt) {
      await this.disconnectAllForProfile(profileId);
      throw new ByoaProfileRevokedError(profileId);
    }
    const live = this.sessions.get(this.key(profileId, purpose));
    if (!live || live.identity.status !== 'authenticated') {
      throw new ByoaAuthRequiredError(
        profileId,
        purpose,
        `${profile.displayName} (${purpose}) requires manual authentication before running.`,
      );
    }
    let release!: () => void;
    const prev = live.mutex;
    live.mutex = new Promise<void>(resolve => { release = resolve; });
    await prev;
    try {
      const freshProfile = this.registry.get(profileId);
      if (freshProfile.revokedAt) throw new ByoaProfileRevokedError(profileId);
      await this.verifySessionMarkers(live, freshProfile);
      return await work(live);
    } finally {
      release();
    }
  }

  getLiveSession(profileId: string, purpose: 'operator' | 'reader' | 'recorder'): LiveByoaSession | undefined {
    return this.sessions.get(this.key(profileId, purpose));
  }

  async disconnect(profileId: string, purpose: 'operator' | 'reader' | 'recorder'): Promise<void> {
    const k = this.key(profileId, purpose);
    const live = this.sessions.get(k);
    if (!live) return;
    this.sessions.delete(k);
    live.identity.status = 'disconnected';
    await live.context.close().catch(() => {});
    await live.browser.close().catch(() => {});
    await live.proxy.close().catch(() => {});
  }

  async disconnectAllForProfile(profileId: string): Promise<void> {
    for (const purpose of ['operator', 'reader', 'recorder'] as const) {
      await this.disconnect(profileId, purpose);
    }
  }

  async closeAll(): Promise<void> {
    const keys = [...this.sessions.keys()];
    for (const k of keys) {
      const [profileId, purpose] = k.split(':') as [string, 'operator' | 'reader' | 'recorder'];
      await this.disconnect(profileId, purpose);
    }
  }
}
