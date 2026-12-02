import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { Page } from 'playwright';
import { PostingRejected } from './automation.ts';
import { performContextStep, requireContextualForm } from './byoa-context.ts';
import { navigateExactAsyncSearch, waitForSettledCount } from './byoa-search.ts';
import { ByoaEgressProxy, fatalBlockedEvents, matchPathPattern, type ParsedHeldRequest } from './byoa-network.ts';
import {
  ByoaProfileRevokedError,
  type ByoaRegistry,
  type ByoaSessionManager,
  type LiveByoaSession,
} from './byoa-registry.ts';
import {
  CONTRACT_SCHEMA_VERSION,
  semanticPolicyHash,
  type ApplicationProfileContract,
  type ByoaWorkflowConfig,
  type DetailVerificationContract,
  type DuplicateLookupContract,
  type PreparedResultEnvelope,
  type VerificationContract,
} from './contracts.ts';
import { digest } from './invoice.ts';
import type { SemanticAssessAdvice } from './semantic-adviser.ts';
import { SemanticGuardSession } from './semantic-guard.ts';
import type { SemanticStore } from './semantic-store.ts';
import type { Mapping, Run, RunStore } from './store.ts';
import { WorkflowRecovery, type RecoveryAdvice } from './workflow-recovery.ts';
import { executeActions, workflowKey } from './workflows.ts';
import { executionEnvironment, normalAcknowledgementSchema, uniquenessEvidenceSchema,
  type NormalAcknowledgement, type UniquenessEvidence } from './byoa-assurance.ts';

export type DuplicateLookupResult = {
  complete: boolean;
  count: number;
  matchedIds: string[];
  reason?: string;
};

export type DetailReadbackResult = {
  matched: boolean;
  complete?: boolean;
  recordId: string;
  observedFields: Record<string, string>;
  mismatches: string[];
};

/** Trusted local lab audit input. Browser configuration cannot register or change these facts. */
export type ByoaOfflineAuthority = Readonly<{
  origin: string;
  tenant: string;
  operatorRole: string;
  readerRole: string;
  operatorAccount: string;
  readerAccount: string;
  recordType: string;
  createPath: string;
  createMethod: 'POST' | 'PUT';
  createFields: Readonly<Record<string, string>>;
  uniqueCreateKey: string;
  auditSha256: string;
  normalAcknowledgement?: NormalAcknowledgement;
  uniquenessEvidence?: UniquenessEvidence;
}>;

export type ByoaNormalAuthorization = {
  profileId: string;
  profileRevision: number;
  origin: string;
  tenant: string;
  recordType: string;
  method: string;
  path: string;
  qualificationDigest: string;
  runId: string;
  draftId: string;
  draftHash: string;
  expiresAt: string;
};

function normalizeDetailValue(raw: string, norm?: DetailVerificationContract['fields'][number]['normalization']): string {
  const trimmed = raw.trim();
  switch (norm) {
    case 'lowercase': return trimmed.toLowerCase();
    case 'uppercase': return trimmed.toUpperCase();
    case 'digits': return trimmed.replace(/\D/g, '');
    case 'boolean': return trimmed === '1' || trimmed === 'true' ? 'true' : trimmed === '0' || trimmed === 'false' ? 'false' : trimmed;
    case 'decimal-2': {
      const num = Number(trimmed.replace(/[^0-9.-]/g, ''));
      return Number.isFinite(num) ? num.toFixed(2) : trimmed;
    }
    case 'iso-date': {
      const m = /(\d{4}-\d{2}-\d{2})/.exec(trimmed);
      return m ? m[1]! : trimmed;
    }
    default: return trimmed;
  }
}

export function buildByoaBusinessKey(
  fields: readonly string[],
  values: Readonly<Record<string, string>>,
): string {
  const parts = fields.map(k => (values[k] ?? '').trim().toLowerCase());
  if (parts.some(p => !p)) {
    throw new Error(`Business identity key is incomplete (${fields.join(', ')}).`);
  }
  return parts.join('|');
}

export function computeByoaEnvelopeHash(
  run: Run,
  envelope: Omit<PreparedResultEnvelope, 'hash'>,
): string {
  return digest({
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    runId: run.id,
    envelope,
  });
}

/**
 * Single generic BYOA DOM port executing ANY registered application profile and
 * declarative workflow configuration through the shared `executeActions` interpreter.
 *
 * Contains ZERO target-specific selectors, field maps, or application-specific branches.
 * All routes, landmarks, controls, semantic contracts, held-write mappings, duplicate
 * lookups, and detail verifications come strictly from declarative versioned contracts.
 */
export class ByoaAutomation {
  private readonly registry: ByoaRegistry;
  private readonly sessions: ByoaSessionManager;
  private readonly store: RunStore;
  private readonly semanticStore: SemanticStore;
  private readonly recoveryAdvise?: RecoveryAdvice;
  private readonly semanticAdvise?: SemanticAssessAdvice;
  private readonly presentation?: (page: Page, profileId: string) => Promise<void>;
  private readonly onFieldWrite?: (info: { field: string; controlId: string; value: string }) => void;
  private readonly disposableFixture?: { profileId: string; server: Server };
  private readonly offlineAuthority: readonly ByoaOfflineAuthority[];
  private readonly normalAuthorization?: (run: Run) => ByoaNormalAuthorization | undefined;
  private readonly isPublished: (run: Run) => boolean;

  constructor(options: {
    registry: ByoaRegistry;
    sessions: ByoaSessionManager;
    store: RunStore;
    semanticStore: SemanticStore;
    recoveryAdvise?: RecoveryAdvice;
    semanticAdvise?: SemanticAssessAdvice;
    presentation?: (page: Page, profileId: string) => Promise<void>;
    onFieldWrite?: (info: { field: string; controlId: string; value: string }) => void;
    disposableFixture?: { profileId: string; server: Server };
    offlineAuthority?: readonly ByoaOfflineAuthority[];
    normalAuthorization?: (run: Run) => ByoaNormalAuthorization | undefined;
    isPublished?: (run: Run) => boolean;
  }) {
    this.registry = options.registry;
    this.sessions = options.sessions;
    this.store = options.store;
    this.semanticStore = options.semanticStore;
    this.recoveryAdvise = options.recoveryAdvise;
    this.semanticAdvise = options.semanticAdvise;
    this.presentation = options.presentation;
    this.onFieldWrite = options.onFieldWrite;
    this.disposableFixture = options.disposableFixture;
    this.offlineAuthority = structuredClone(options.offlineAuthority ?? []);
    this.normalAuthorization = options.normalAuthorization;
    this.isPublished = options.isPublished ?? (() => false);
  }

  private isDisposableFixture(profile: ApplicationProfileContract): boolean {
    const fixture = this.disposableFixture;
    const address = fixture?.server.address();
    return !!fixture && fixture.profileId === profile.id && !!address && typeof address !== 'string' &&
      address.address === '127.0.0.1' && profile.deploymentMode === 'loopback-lab' &&
      profile.origins.length === 1 && profile.origins[0] === `http://127.0.0.1:${address.port}` &&
      !(profile.staticAssetOrigins?.length);
  }

  qualificationFor(run: Run) {
    const { profile, byoa, verification } = this.resolveContracts(run);
    if (!run.workflowRef || !run.authored) return;
    const proof = this.registry.qualification(profile, run.workflowRef.id, run.workflowRef.version, run.authored.definitionHash);
    const level = verification?.assurance?.level;
    if (level && !run.authored.dryRun && !this.isPublished(run)) return;
    const policy = run.authored.workflow.semanticPolicy;
    if (!proof || proof.assurance?.level !== level || !policy ||
      proof.semanticPolicyHash !== semanticPolicyHash(policy)) return;
    if (level === 1) return proof;
    if (level === 2) {
      const audited = this.normalAuthority(profile, byoa, verification);
      return audited && proof.authorityHash === digest(audited.authority) ? proof : undefined;
    }
    if (this.isDisposableFixture(profile)) return proof;
    if (level === 3) return;
    const authority = this.findOfflineAuthority(profile, byoa, verification);
    return authority && proof?.authorityHash === digest(authority) ? proof : undefined;
  }

  private findOfflineAuthority(profile: ApplicationProfileContract, byoa: ByoaWorkflowConfig, verification?: VerificationContract) {
    if (profile.deploymentMode !== 'loopback-lab' || profile.origins.length !== 1 || profile.staticAssetOrigins?.length ||
      !profile.readerRole || profile.readerRole.canWrite || profile.readerRole.expectedAccountText === profile.operatorRole.expectedAccountText ||
      verification?.businessKeyFields.length !== 1 || !verification.consequentialBoundary) return;
    const boundary = verification.consequentialBoundary;
    return this.offlineAuthority.find(audit =>
      audit.origin === profile.origins[0] && audit.tenant === profile.tenantMarker.expectedTenant &&
      audit.operatorRole === profile.operatorRole.roleName && audit.readerRole === profile.readerRole?.roleName &&
      audit.operatorAccount === profile.operatorRole.expectedAccountText && audit.readerAccount === profile.readerRole?.expectedAccountText &&
      audit.recordType === byoa.recordType && audit.createPath === boundary.expectedPathPattern && audit.createMethod === boundary.expectedMethod &&
      Object.keys(audit.createFields).length > 0 && Object.entries(audit.createFields).every(([key,value]) => boundary.fixedPayloadFields?.[key] === value) &&
      Object.hasOwn(boundary.fieldMappings, audit.uniqueCreateKey) &&
      boundary.fieldMappings[audit.uniqueCreateKey] === verification.businessKeyFields[0] &&
      /^[a-f0-9]{64}$/i.test(audit.auditSha256));
  }

  private normalAuthority(profile: ApplicationProfileContract, byoa: ByoaWorkflowConfig, verification?: VerificationContract) {
    const authority = this.findOfflineAuthority(profile, byoa, verification);
    const checked = normalAcknowledgementSchema.safeParse(authority?.normalAcknowledgement);
    if (!authority || !uniquenessEvidenceSchema.safeParse(authority.uniquenessEvidence).success ||
      !checked.success || Date.parse(checked.data.expiresAt) <= Date.now() ||
      !profile.operatorRole.canWrite || !(profile.tenantMarker.selector ||
        profile.tenantMarker.exactText === profile.tenantMarker.expectedTenant) ||
      verification?.preparedEvidenceMode !== 'held-request' ||
      verification.consequentialBoundary?.allowRedirectsOnWrite !== false ||
      verification.detailVerification?.detailPathTemplate !== checked.data.detailPathTemplate ||
      !Object.entries(checked.data.requiredInvariants).every(([label, value]) =>
        verification.detailVerification?.invariants?.some(i => i.label === label && i.expectedText === value))) return;
    return { authority, acknowledgement: checked.data };
  }

  private normalAuthorized(run: Run, profile: ApplicationProfileContract, byoa: ByoaWorkflowConfig, qualificationDigest: string) {
    const grant = this.normalAuthorization?.(run);
    const env = run.preparedEnvelope;
    return !!grant && !!env && this.isDisposableFixture(profile) &&
      grant.profileId === profile.id && grant.profileRevision === profile.revision &&
      grant.origin === profile.origins[0] && grant.tenant === env.tenant && grant.recordType === byoa.recordType &&
      grant.method === env.heldRequestSummary?.method && grant.path === env.heldRequestSummary.path &&
      grant.qualificationDigest === qualificationDigest && grant.runId === run.id && grant.draftId === env.id &&
      grant.draftHash === env.hash && Date.parse(grant.expiresAt) > Date.now();
  }

  assertApprovalAllowed(run: Run) {
    const { profile, byoa, verification } = this.resolveContracts(run);
    const proof = this.qualificationFor(run);
    if (!this.isDisposableFixture(profile) || run.preparedEnvelope?.supportTier !== 'verified-submission-eligible' ||
      run.preparedEnvelope.approvalAvailable === false || !proof || this.registry.findReservationByRun(run.id) ||
      (run.preparedEnvelope.assurance && run.preparedEnvelope.assurance.qualificationDigest !== proof.evidenceDigest) ||
      (verification?.assurance?.level === 2 && !this.normalAuthorized(run, profile, byoa, proof.evidenceDigest))) {
      throw new PostingRejected('BYOA consequential approval is unavailable for this workflow and target.');
    }
  }

  async qualifyDryRun(run: Run, seedValues: Readonly<Record<string, string>>) {
    const { profile, byoa, verification } = this.resolveContracts(run);
    const prepared = run.preparedEnvelope;
    const ref = run.workflowRef;
    const level = verification?.assurance?.level;
    if (!ref || !run.authored?.dryRun || run.status !== 'prepared' ||
      !verification || (level !== 1 && (verification.mode !== 'verified-submission' || profile.supportTier !== 'verified-submission-eligible')) ||
      !prepared?.heldRequestSummary || !prepared.semanticPolicyHash || !prepared.duplicateAbsentBeforeSave) {
      throw new Error('Complete a held dry run with exact duplicate absence before qualifying this workflow.');
    }
    const authority = this.findOfflineAuthority(profile, byoa, verification);
    const fixture = this.isDisposableFixture(profile);
    if ((level === 3 || (fixture && level === undefined)) && (!fixture || !verification.detailVerification?.attemptTokenSelector)) {
      throw new Error('The disposable target must independently expose its persisted submission attempt.');
    }
    if (level === 2 && !this.normalAuthority(profile, byoa, verification)) {
      throw new Error('Current target authority and committed-create acknowledgement evidence are required for Level 2.');
    }
    if (level === undefined && (byoa.contextualForm || verification.duplicateLookup?.asyncSearch) && !fixture) {
      throw new Error('This contextual workflow has no approved target-side attempt correlation. Publish at preparation only.');
    }
    if (level !== 1 && !fixture && !authority) {
      throw new Error('A trusted local audit must establish independent reader authority and the unique create key.');
    }
    if (authority) {
      await this.sessions.withSession(profile.id, 'operator', async live => {
        if (live.identity.accountLabel !== authority.operatorAccount) throw new Error('The audited operator session is required.');
      });
      await this.sessions.withSession(profile.id, 'reader', async live => {
        if (live.identity.accountLabel !== authority.readerAccount) throw new Error('The audited reader session is required.');
      });
    }
    const expectedKeys = Object.keys(prepared.canonicalPayload);
    if (Object.keys(seedValues).length !== expectedKeys.length || expectedKeys.some(key => !Object.hasOwn(seedValues, key))) {
      throw new Error('Supply the independent seed expectation for every canonical field.');
    }
    const proof = await this.verifyAuthorizedSeed({ profile, verification, seedValues });
    if (!proof.lookup.complete) throw new Error(proof.lookup.reason ?? 'The independent seed lookup was incomplete.');
    if (proof.lookup.count !== 1) throw new Error(`Independent seed lookup returned ${proof.lookup.count} exact matches. One is required.`);
    if (!proof.detail?.matched) throw new Error(proof.detail?.mismatches.join(' ') || 'The independent seed detail did not match.');
    return this.registry.saveQualification(profile, ref.id, ref.version, run.authored.definitionHash, {
      dryRunId: run.id, heldPayloadHash: prepared.heldRequestSummary.payloadHash, semanticPolicyHash: prepared.semanticPolicyHash,
      readerProofHash: digest(proof), seedRecordId: proof.detail.recordId,
      ...(authority ? { authorityHash: digest(authority) } : {}),
      ...(verification.assurance ? { assurance: verification.assurance } : {}),
    });
  }

  private resolveContracts(run: Run): {
    profile: ApplicationProfileContract;
    byoa: ByoaWorkflowConfig;
    verification?: VerificationContract;
  } {
    const wf = run.authored?.workflow;
    if (!wf || wf.target !== 'byoa' || !wf.applicationProfileId) {
      throw new Error('BYOA workflow metadata or application profile reference is missing.');
    }
    const currentProfile = this.registry.get(wf.applicationProfileId);
    if (currentProfile.revokedAt) {
      throw new ByoaProfileRevokedError(currentProfile.id, `Application profile "${currentProfile.displayName}" has been revoked.`);
    }
    const profile = wf.applicationProfileRevision
      ? this.registry.getRevision(wf.applicationProfileId, wf.applicationProfileRevision)
      : currentProfile;
    if (profile.revision !== currentProfile.revision) throw new Error('The workflow application revision is stale.');
    const byoa = (wf as unknown as { byoaConfig?: ByoaWorkflowConfig }).byoaConfig;
    if (!byoa) throw new Error('BYOA workflow declarative configuration (byoaConfig) is missing.');
    if (profile.deploymentMode === 'attended-https' && (!this.sessions.attendedAvailable(profile) ||
      wf.verificationContract?.mode !== 'preparation-only' || wf.verificationContract.assurance?.level !== 1 ||
      wf.verificationContract.preparedEvidenceMode !== 'held-request' ||
      (run.initiation && run.initiation.sourceType !== 'manual'))) {
      throw new Error('Attended HTTPS requires an authorized session, verified held preparation and direct execution.');
    }
    return { profile, byoa, verification: wf.verificationContract };
  }

  private async assertPageLandmarks(page: Page, profile: ApplicationProfileContract, pageId: string): Promise<void> {
    const landmark = profile.pageLandmarks.find(l => l.pageId === pageId);
    if (!landmark) return;
    const current = new URL(page.url());
    const allowedOrigins = new Set(profile.origins.map(o => new URL(o).origin));
    if (!allowedOrigins.has(current.origin) || !matchPathPattern(current.pathname, landmark.pathPattern)) {
      throw new Error(`Page "${pageId}" URL (${current.pathname}) differs from registered landmark "${landmark.pathPattern}".`);
    }
    if (landmark.titleIncludes) {
      const title = await page.title();
      if (!title.includes(landmark.titleIncludes)) {
        throw new Error(`Page "${pageId}" title "${title}" did not contain "${landmark.titleIncludes}".`);
      }
    }
    for (const sel of landmark.requiredSelectors) {
      if ((await page.locator(sel).count()) < 1) {
        throw new Error(`Required landmark selector "${sel}" is missing on page "${pageId}".`);
      }
    }
    for (const sel of landmark.forbiddenSelectors ?? []) {
      if ((await page.locator(sel).count()) > 0) {
        throw new Error(`Forbidden landmark selector "${sel}" appeared on page "${pageId}".`);
      }
    }
  }

  /**
   * Executes the declarative read-only duplicate lookup in the SEPARATE reader session:
   * Search by exact key -> Prove complete match count -> Return stable IDs.
   */
  async executeDuplicateLookup(
    profile: ApplicationProfileContract,
    lookup: DuplicateLookupContract,
    values: Readonly<Record<string, string>>,
  ): Promise<DuplicateLookupResult> {
    const fail = (reason: string): DuplicateLookupResult => ({ complete: false, count: -1, matchedIds: [], reason });
    const keyFields = lookup.resultKeyFields;
    const readySelector = lookup.resultReadySelector;
    const countSelector = lookup.totalCountSelector;
    if (!keyFields || !readySelector || !countSelector ||
      keyFields.length !== lookup.businessKeyFields.length ||
      new Set(keyFields.map(field => field.fieldKey)).size !== keyFields.length ||
      lookup.businessKeyFields.some(key => !values[key]?.trim() || !keyFields.some(field => field.fieldKey === key))) {
      return fail('Exact business-key bindings, a completed result landmark and a total count are required.');
    }
    if (lookup.completenessMode === 'bounded-enumeration' && !lookup.paginationNextSelector) {
      return fail('Bounded enumeration requires a declared pagination control.');
    }
    const searchKey = lookup.businessKeyFields.map(key => values[key]!.trim()).join(' ');
    const declared = profile.allowedRoutes.find(route => route.id === lookup.routeId &&
      (route.purpose === 'reader' || route.purpose === 'both') &&
      route.requestClass === 'read-query' && route.methods.includes('GET'));
    const target = new URL(lookup.searchPath, profile.origins[0]);
    if (!declared || target.origin !== new URL(profile.origins[0]!).origin ||
      !matchPathPattern(target.pathname, declared.pathPattern)) {
      return fail('The search does not match the declared reader query route.');
    }
    if (lookup.queryParamName) target.searchParams.set(lookup.queryParamName, searchKey);

    return this.sessions.withSession(profile.id, 'reader', async session => {
      session.guard.setMode('verify-read');
      session.guard.resetBlocked();
      const { page } = session;

      let networkRows: number | undefined;
      if (lookup.asyncSearch) {
        try {
          networkRows = await navigateExactAsyncSearch(page, target, lookup, searchKey);
          await waitForSettledCount(page, lookup, networkRows);
        } catch (error) {
          return fail(`The asynchronous reader search did not establish a complete current result: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}`);
        }
      } else if (!(await page.goto(target.href, { waitUntil: 'domcontentloaded' }))?.ok()) {
        return fail('The reader search did not return a successful result page.');
      }

      if (lookup.searchInputSelector) {
        const input = page.locator(lookup.searchInputSelector);
        if ((await input.count()) !== 1) {
          return fail('The reader search input was not uniquely identified.');
        }
        await input.fill(searchKey);
        const [submitted] = await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 6000 }),
          lookup.searchSubmitSelector ? page.locator(lookup.searchSubmitSelector).click() : input.press('Enter'),
        ]);
        if (!submitted?.ok()) return fail('The submitted search did not load a fresh successful result.');
      } else if (!lookup.queryParamName && lookup.completenessMode === 'exact-filter') {
        return fail('Exact mode requires a search query or a submitted search form.');
      }

      const idRegex = new RegExp(lookup.idPattern);
      const seen = new Set<string>();
      const matched: string[] = [];
      let expectedTotal: number | undefined;
      for (let pageNumber = 1; pageNumber <= lookup.maxPages; pageNumber++) {
        const explicitZero = networkRows === 0 && lookup.asyncSearch?.emptyStateShowsZero &&
          !!lookup.emptyStateSelector && !!lookup.emptyStateText;
        const ready = page.locator(readySelector).filter({ visible:true });
        const totalLocator = page.locator(countSelector);
        const count = explicitZero ? totalLocator : totalLocator.filter({ visible:true });
        if (!explicitZero) await ready.waitFor({ state: 'visible', timeout: 6000 });
        const current = new URL(page.url());
        if (current.origin !== target.origin || !matchPathPattern(current.pathname, declared.pathPattern) ||
          (lookup.queryParamName && current.searchParams.get(lookup.queryParamName) !== searchKey) ||
          (lookup.loadingSelector && await page.locator(lookup.loadingSelector).first().isVisible()) ||
          (lookup.errorSelector && await page.locator(lookup.errorSelector).first().isVisible()) ||
          fatalBlockedEvents(session.guard.blockedEvents).length) {
          return fail('The reader result is stale, blocked, incomplete or on an unexpected route.');
        }
        await this.sessions.verifySessionMarkers(session, profile);
        if (await count.count() !== 1 || (!explicitZero && !await count.isVisible())) return fail('A unique settled result total is required.');
        const countText = (explicitZero ? (await count.textContent()) ?? '' : await count.innerText()).trim();
        const totalMatch = /^(?:(?:total(?:\s+(?:results?|records?|matches?))?)\s*:\s*)?(\d+)(?:\s+(?:results?|records?|matches?))?$/i.exec(countText)
          ?? /^\((\d+)\)$/.exec(countText)
          ?? (networkRows !== undefined ? /^(\d+)\s+of\s+\1$/i.exec(countText) : null);
        if (!totalMatch) return fail('The result total is missing or ambiguous.');
        const total = Number(totalMatch[1]);
        expectedTotal ??= total;
        if (!Number.isSafeInteger(total) || total !== expectedTotal || total > 1000) return fail('The result total is inconsistent or exceeds the supported bound.');
        const rows = await (networkRows === undefined ? page.locator(lookup.resultRowSelector)
          : page.locator(lookup.resultRowSelector).filter({ visible:true })).all();
        let empty = lookup.emptyStateSelector ? page.locator(lookup.emptyStateSelector).filter({visible:true}) : undefined;
        if (lookup.emptyStateText && !empty) {
          const exactEmpty = page.getByText(lookup.emptyStateText, { exact:true }).filter({visible:true});
          empty = exactEmpty;
        }
        if (!rows.length) {
          if (total !== 0 || !empty || await empty.count() !== 1 ||
            (lookup.emptyStateText && (await empty.textContent())?.replace(/\s+/g,' ').trim() !== lookup.emptyStateText)) {
            return fail('No rows were rendered and an explicit complete empty result was not demonstrated.');
          }
        }
        if (rows.length > total - seen.size) return fail('Rendered rows exceed the declared result total.');
        for (const row of rows) {
          if (!(await row.isVisible())) return fail('A result row is hidden or stale.');
          const link = row.locator(lookup.idLinkSelector);
          if (await link.count() !== 1) return fail('A result row lacks a unique stable ID link.');
          const id = idRegex.exec((await link.getAttribute('href')) ?? await link.innerText())?.[1];
          if (!id || seen.has(id)) return fail('Result pages contain a missing or repeated stable ID.');
          seen.add(id);
          let exact = true;
          for (const key of keyFields) {
            const field = row.locator(key.selector);
            if (await field.count() !== 1 || !(await field.isVisible())) return fail('A row lacks a unique visible business-key field.');
            exact &&= normalizeDetailValue(await field.innerText(), key.normalization) ===
              normalizeDetailValue(values[key.fieldKey]!, key.normalization);
          }
          if (exact) matched.push(id);
          else if (networkRows !== undefined) return fail('A rendered result does not match the current exact search key.');
        }
        const next = lookup.paginationNextSelector ? page.locator(lookup.paginationNextSelector) : undefined;
        const hasNext = next && await next.count() === 1 && await next.isVisible() && await next.isEnabled();
        if (!hasNext) return seen.size === total && (networkRows === undefined || total === networkRows)
          ? { complete: true, count: matched.length, matchedIds: matched }
          : fail('Result rows do not account for the full declared count.');
        if (seen.size === total || pageNumber === lookup.maxPages) return fail('The declared pagination is inconsistent or exceeds the bound.');
        const [advanced] = await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 6000 }), next.click()]);
        if (!advanced?.ok()) return fail('The next page did not return a fresh successful result.');
      }
      return fail('The complete result was not demonstrated.');
    });
  }

  /**
   * Opens one stored record by stable ID in the SEPARATE reader session and
   * compares every configured canonical field and invariant independently.
   */
  async verifyStoredRecordDetail(
    profile: ApplicationProfileContract,
    detail: DetailVerificationContract,
    recordId: string,
    expectedCanonical: Readonly<Record<string, string>>,
    expectedAttempt?: string,
  ): Promise<DetailReadbackResult> {
    return this.sessions.withSession(profile.id, 'reader', async session => {
      session.guard.setMode('verify-read');
      session.guard.resetBlocked();
      const { page } = session;
      const detailPath = detail.detailPathTemplate.replaceAll('{id}', encodeURIComponent(recordId));
      const destination = new URL(detailPath, profile.origins[0]);
      if (destination.origin !== new URL(profile.origins[0]!).origin || destination.username || destination.password ||
        destination.hash || detail.detailPathTemplate.split('{id}').length !== 2) {
        return { matched: false, recordId, observedFields: {}, mismatches: ['The independent detail route must bind the stable record ID.'] };
      }
      const response = await page.goto(destination.href, { waitUntil: 'domcontentloaded' });

      if (!response?.ok() || page.url() !== destination.href || fatalBlockedEvents(session.guard.blockedEvents).length) {
        return {
          matched: false,
          recordId,
          observedFields: {},
          mismatches: ['The reader did not load the exact authorized stored-record detail.'],
        };
      }

      const mismatches: string[] = [];
      await this.sessions.verifySessionMarkers(session, profile);
      if (detail.idLandmarkSelector) {
        const id = page.locator(detail.idLandmarkSelector);
        if (await id.count() !== 1 || !(await id.isVisible()) || (await id.innerText()).trim() !== recordId) {
          mismatches.push(`Record ID landmark did not match expected stable ID "${recordId}".`);
        }
      } else if (!detail.idFromExactDetailUrl) mismatches.push('A stable ID landmark or exact detail URL is required.');
      if (expectedAttempt) {
        const token = detail.attemptTokenSelector ? page.locator(detail.attemptTokenSelector).filter({visible:true}) : undefined;
        if (!token || await token.count() !== 1 || (await token.innerText()).trim() !== expectedAttempt) {
          mismatches.push('The reader did not verify the exact persisted submission attempt.');
        }
      }

      const observedFields: Record<string, string> = Object.create(null);
      let valueMismatches = 0;
      for (const fieldSpec of detail.fields) {
        const loc = page.locator(fieldSpec.selector).filter({ visible:true });
        await loc.waitFor({state:'visible', timeout:5000}).catch(() => {});
        if ((await loc.count()) !== 1 || !(await loc.isVisible())) {
          mismatches.push(`Detail field "${fieldSpec.fieldKey}" selector "${fieldSpec.selector}" was not found.`);
          continue;
        }
        const display = fieldSpec.booleanDisplay;
        const raw = display ? await loc.getAttribute(display.attribute) :
          fieldSpec.attribute
          ? ((await loc.getAttribute(fieldSpec.attribute)) ?? '')
          : await loc.evaluate((el, direct) =>
              el instanceof HTMLInputElement && el.type === 'checkbox' ? String(el.checked) :
              el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
                ? el.value
                : el instanceof HTMLSelectElement
                  ? (el.selectedOptions[0]?.textContent ?? el.value)
                  : direct ? [...el.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('')
                    : (el.textContent ?? ''),
            fieldSpec.textMode === 'direct');
        const observed = display ? raw === display.checked ? 'true' : raw === display.unchecked ? 'false' : undefined : raw;
        if (observed === undefined || observed === null) {
          mismatches.push(`Detail field "${fieldSpec.fieldKey}" did not show a reviewed stored state.`);
          continue;
        }
        const obs = normalizeDetailValue(observed, fieldSpec.normalization);
        observedFields[fieldSpec.fieldKey] = obs;
        if (Object.hasOwn(expectedCanonical, fieldSpec.fieldKey)) {
          const exp = normalizeDetailValue(expectedCanonical[fieldSpec.fieldKey]!, fieldSpec.normalization);
          if (obs !== exp) {
            valueMismatches += 1;
            mismatches.push(`Detail mismatch on "${fieldSpec.fieldKey}": expected "${exp}", observed "${obs}".`);
          }
        }
      }
      if (Object.keys(expectedCanonical).some(key => !Object.hasOwn(observedFields, key))) {
        mismatches.push('The detail bindings do not cover every expected canonical field.');
      }

      for (const inv of detail.invariants ?? []) {
        const land = page.locator(inv.selector);
        const text = await land.count() === 1 && await land.isVisible()
          ? (inv.fromValue ? await land.inputValue() : await land.innerText()).trim() : '';
        if (text !== inv.expectedText) {
          mismatches.push(`Invariant "${inv.label}" failed: expected "${inv.expectedText}", observed "${text}".`);
        }
      }

      return { matched: mismatches.length === 0, complete: mismatches.length === valueMismatches, recordId, observedFields, mismatches };
    });
  }

  /**
   * Independent qualification helper used in Stage 5M (Dolibarr / ERPNext) to prove
   * that the generic reader verifier can locate a pre-existing authorized synthetic seed
   * by exact business key, prove count === 1, and verify all stored detail fields by stable ID!
   */
  async verifyAuthorizedSeed(params: {
    profile: ApplicationProfileContract;
    verification: VerificationContract;
    seedValues: Readonly<Record<string, string>>;
  }): Promise<{ lookup: DuplicateLookupResult; detail?: DetailReadbackResult }> {
    if (!params.verification.duplicateLookup || !params.verification.detailVerification) {
      throw new Error('Both duplicateLookup and detailVerification contracts are required to verify a seed record.');
    }
    const lookup = await this.executeDuplicateLookup(
      params.profile,
      params.verification.duplicateLookup,
      params.seedValues,
    );
    if (!lookup.complete || lookup.count !== 1) {
      return { lookup };
    }
    const detail = await this.verifyStoredRecordDetail(
      params.profile,
      params.verification.detailVerification,
      lookup.matchedIds[0]!,
      params.seedValues,
    );
    return { lookup, detail };
  }

  private async fillAndHoldOnOperatorSession(params: {
    run: Run;
    profile: ApplicationProfileContract;
    byoa: ByoaWorkflowConfig;
    verification?: VerificationContract;
    inputs: Record<string, string>;
    session: LiveByoaSession;
    semanticGuard: SemanticGuardSession;
    recovery: WorkflowRecovery;
    forwardWrite: boolean;
    authorizeForward?: (destination: string, method: string, parsed: ParsedHeldRequest) => boolean;
    normalAcknowledgement?: true;
  }): Promise<{
    canonicalPayload: Record<string, string>;
    heldRequest?: ParsedHeldRequest;
    forwarded: boolean;
  }> {
    const { run, profile, byoa, verification, inputs, session, semanticGuard, recovery, forwardWrite } = params;
    const { page, guard } = session;
    guard.setMode(forwardWrite ? 'submit' : 'prepare');
    guard.resetBlocked();

    const canonicalPayload: Record<string, string> = {};
    const form = page.locator(byoa.formSelector);
    const context = byoa.contextualForm;
    const startUrl = new URL(byoa.startPath, profile.origins[0]).href;
    let contextStage: 'initial' | 'parent' | 'dialog' = 'initial';
    const checkForm = async () => {
      if (!context) return;
      if (contextStage !== 'dialog') throw new Error('Select the reviewed parent and open its dialog before entering business fields.');
      if (fatalBlockedEvents(guard.blockedEvents).length) throw new Error('A contextual action attempted an unauthorized request.');
      await requireContextualForm(page, context, byoa.formSelector, startUrl);
      for (const spec of byoa.controls) {
        const control = form.locator(spec.selector);
        if (await control.count() !== 1 || !await control.isVisible()) {
          throw new Error(`The reviewed dialog control “${spec.label}” is missing or ambiguous.`);
        }
      }
    };
    const candidateSelector =
      byoa.candidateScopeSelector ??
      'input:not([type=hidden]):not([type=password]):not([type=file]):not([type=checkbox]):not([type=radio]):not([type=submit]):visible:not([readonly]):not([disabled]), textarea:visible:not([readonly]):not([disabled])';

    await executeActions(run.authored!.workflow.actions, inputs, {
      open: async screen => {
        if (screen !== byoa.startPageId) throw new Error(`Unsupported BYOA start page "${screen}".`);
        const response = await page.goto(startUrl, { waitUntil: 'domcontentloaded' });
        if (context && (!response?.ok() || page.url() !== startUrl)) throw new Error('The reviewed contextual start page did not load.');
        const landmark = profile.pageLandmarks.find(l => l.pageId === byoa.startPageId);
        if (!context) await form.first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
        if (landmark?.requiredSelectors[0]) {
          await page.locator(landmark.requiredSelectors[0]).first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
        }
        await this.assertPageLandmarks(page, profile, byoa.startPageId);
        if (!context && ((await form.count()) !== 1 || !await form.isVisible())) {
          throw new Error(`Expected exactly one form matching "${byoa.formSelector}" on page "${byoa.startPageId}".`);
        }
        await this.presentation?.(page, profile.id);
        // Check no unexpected write/autosave occurred on page load
        const openFatal = fatalBlockedEvents(guard.blockedEvents);
        if (openFatal.length > 0) {
          throw new Error(`Preparation blocked due to unexpected side effect or route: ${openFatal[0]!.reason}`);
        }
      },
      disclose: async screen => {
        if (context && ((screen === 'context-parent' && contextStage === 'initial') ||
          (screen === 'context-dialog' && contextStage === 'parent'))) {
          const phase = screen === 'context-parent' ? 'parent' : 'dialog';
          await performContextStep(page, guard, context, phase, startUrl, byoa.formSelector);
          contextStage = phase;
          return;
        }
        if (context) throw new Error('The contextual actions must select one reviewed parent before opening its dialog.');
        const disc = byoa.disclosures?.find(d => d.id === screen);
        if (!disc) throw new Error(`Unknown BYOA disclosure "${screen}".`);
        const trigger = page.locator(disc.selector).first();
        if ((await trigger.count()) !== 1) throw new Error(`Disclosure trigger "${disc.label}" not found.`);
        if (disc.expandedIndicatorSelector && (await page.locator(disc.expandedIndicatorSelector).first().isVisible().catch(() => false))) {
          return;
        }
        await trigger.click();
      },
      prepare: async screen => {
        await this.assertPageLandmarks(page, profile, screen);
      },
      field: async (controlKey, operation) => {
        await checkForm();
        const spec = byoa.controls.find(c => c.key === controlKey);
        if (!spec) throw new Error(`Control "${controlKey}" is not declared in this BYOA workflow.`);
        await this.assertPageLandmarks(page, profile, spec.pageId);

        // Text & textarea controls go through shared WorkflowRecovery + SemanticGuardSession!
        if (operation === 'fill' && ['text', 'textarea', 'email', 'tel', 'date', 'number'].includes(spec.controlType)) {
          const semContract = semanticGuard.contractFor(controlKey);
          const intentType: 'text' | 'textarea' = spec.controlType === 'textarea' ? 'textarea' : 'text';
          const directLoc = form.locator(spec.selector).first();
          const directCount = await directLoc.count();
          const directVisible = directCount === 1 && (await directLoc.isVisible().catch(() => false));

          // For text/textarea controls, use WorkflowRecovery so renamed labels/IDs recover & reuse mappings!
          if (spec.controlType === 'text' || spec.controlType === 'textarea') {
            const access = await recovery.text(
              {
                field: controlKey,
                label: semContract?.businessName ?? spec.label,
                aliases: [...(spec.aliases ?? [])],
                ids: spec.ids ?? [],
                names: spec.names ?? [],
                meaning: semContract?.meaning ?? spec.label,
                otherNames: byoa.controls.filter(c => c.key !== controlKey).flatMap(c => c.names ?? []),
                type: intentType,
              },
              spec.pageId,
              page.url(),
              form.locator(candidateSelector),
              () => this.assertPageLandmarks(page, profile, spec.pageId),
              profile.origins[0]! + byoa.startPath,
            );
            return {
              ...access,
              normalize: v => v.trim(),
              write: async v => {
                await access.write(v);
                canonicalPayload[controlKey] = v;
                const writeFatal = fatalBlockedEvents(guard.blockedEvents);
                if (writeFatal.length > 0) {
                  throw new Error(`Unexpected autosave or blocked request during field entry: ${writeFatal[0]!.reason}`);
                }
              },
              report: matches => this.store.event(run.id, 'byoa-browser-action', { control: controlKey, op: operation, matches }),
            };
          }

          // email/tel/date/number direct qualified control with SemanticGuardSession!
          if (!directVisible) throw new Error(`Qualified control "${spec.label}" (${spec.selector}) is not visible.`);
          const handle = await directLoc.elementHandle();
          if (!handle) throw new Error(`Control handle unavailable for "${spec.label}".`);
          const preEv = await semanticGuard.checkControlBeforeAction({
            pageId: spec.pageId,
            fieldKey: controlKey,
            actionOp: operation,
            handle,
            linkedValues: inputs,
            phase: 'pre-action',
            page,
          });
          return {
            normalize: v => v.trim(),
            write: async v => {
              this.onFieldWrite?.({ field: controlKey, controlId: spec.selector, value: v });
              await directLoc.fill(v);
              canonicalPayload[controlKey] = v;
              await semanticGuard.verifyAfterAction({
                pageId: spec.pageId,
                fieldKey: controlKey,
                actionOp: operation,
                handle,
                preEvidence: preEv,
                expectedValue: v,
                linkedValues: inputs,
                page,
              });
              const directFatal = fatalBlockedEvents(guard.blockedEvents);
              if (directFatal.length > 0) {
                throw new Error(`Unexpected autosave or blocked request during field entry: ${directFatal[0]!.reason}`);
              }
            },
            read: () => directLoc.inputValue(),
            report: matches => this.store.event(run.id, 'byoa-browser-action', { control: controlKey, op: operation, matches }),
          };
        }

        // Native single-select (<select>) with value + label verification and semantic option checks!
        if (operation === 'choose' && spec.controlType === 'select') {
          const selectLoc = form.locator(spec.selector).first();
          if ((await selectLoc.count()) !== 1) throw new Error(`Native select "${spec.label}" was not uniquely matched.`);
          const handle = await selectLoc.elementHandle();
          if (!handle) throw new Error(`Select handle unavailable for "${spec.label}".`);
          return {
            normalize: v => v.trim(),
            write: async v => {
              const preEv = await semanticGuard.checkControlBeforeAction({
                pageId: spec.pageId,
                fieldKey: controlKey,
                actionOp: 'choose',
                handle,
                expectedValue: v,
                linkedValues: inputs,
                phase: 'pre-action',
                page,
              });
              // Match by value or visible label cleanly
              const matchedOpt = await selectLoc.evaluate((el, target) => {
                if (!(el instanceof HTMLSelectElement)) return null;
                const found = Array.from(el.options).find(
                  o => o.value === target || (o.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase() === target.toLowerCase(),
                );
                return found ? { value: found.value, label: (found.textContent ?? '').replace(/\s+/g, ' ').trim() } : null;
              }, v);
              if (!matchedOpt) throw new Error(`Option "${v}" is not available in select control "${spec.label}".`);
              this.onFieldWrite?.({ field: controlKey, controlId: spec.selector, value: matchedOpt.value });
              await selectLoc.selectOption(matchedOpt.value);
              canonicalPayload[controlKey] = matchedOpt.value;
              await semanticGuard.verifyAfterAction({
                pageId: spec.pageId,
                fieldKey: controlKey,
                actionOp: 'choose',
                handle,
                preEvidence: preEv,
                expectedValue: matchedOpt.value,
                linkedValues: inputs,
                page,
              });
              const selectFatal = fatalBlockedEvents(guard.blockedEvents);
              if (selectFatal.length > 0) {
                throw new Error(`Unexpected side effect after selecting "${spec.label}": ${selectFatal[0]!.reason}`);
              }
            },
            read: async () => {
              const actual = await selectLoc.evaluate(el => {
                if (!(el instanceof HTMLSelectElement)) return { value: '', label: '' };
                const sel = el.selectedOptions[0];
                return { value: el.value, label: (sel?.textContent ?? '').replace(/\s+/g, ' ').trim() };
              });
              return actual.value || actual.label;
            },
            matches: (observed, expected) => {
              if (observed === expected) return true;
              const opt = spec.options?.find(o => o.label.toLowerCase() === expected.toLowerCase() || o.value === expected);
              return Boolean(opt && (observed === opt.value || observed.toLowerCase() === opt.label.toLowerCase()));
            },
            report: matches => this.store.event(run.id, 'byoa-browser-action', { control: controlKey, op: operation, matches }),
          };
        }

        // Native checkbox (<input type="checkbox">) with explicit checked/unchecked semantics!
        if ((operation === 'check' || operation === 'uncheck') && spec.controlType === 'checkbox') {
          const cbLoc = form.locator(spec.selector).first();
          if ((await cbLoc.count()) !== 1) throw new Error(`Native checkbox "${spec.label}" was not uniquely matched.`);
          const handle = await cbLoc.elementHandle();
          if (!handle) throw new Error(`Checkbox handle unavailable for "${spec.label}".`);
          return {
            normalize: v => {
              const lower = v.trim().toLowerCase();
              if (['true', '1', 'yes', 'checked'].includes(lower)) return 'true';
              if (['false', '0', 'no', 'unchecked'].includes(lower)) return 'false';
              throw new Error('Checkbox binding must have a valid boolean value.');
            },
            write: async v => {
              const desired = v === 'true';
              const preEv = await semanticGuard.checkControlBeforeAction({
                pageId: spec.pageId,
                fieldKey: controlKey,
                actionOp: desired ? 'check' : 'uncheck',
                handle,
                expectedValue: v,
                linkedValues: inputs,
                phase: 'pre-action',
                page,
              });
              this.onFieldWrite?.({ field: controlKey, controlId: spec.selector, value: v });
              if (desired) await cbLoc.check();
              else await cbLoc.uncheck();
              canonicalPayload[controlKey] = v;
              await semanticGuard.verifyAfterAction({
                pageId: spec.pageId,
                fieldKey: controlKey,
                actionOp: desired ? 'check' : 'uncheck',
                handle,
                preEvidence: preEv,
                expectedValue: v,
                linkedValues: inputs,
                page,
              });
            },
            read: async () => {
              const state = await cbLoc.evaluate(el => {
                if (!(el instanceof HTMLInputElement) || el.type !== 'checkbox') throw new Error('Control is not a native checkbox.');
                if (el.indeterminate) throw new Error('Checkbox entered an unsupported indeterminate state.');
                return el.checked ? 'true' : 'false';
              });
              return state;
            },
            report: matches => this.store.event(run.id, 'byoa-browser-action', { control: controlKey, op: operation, matches }),
          };
        }

        throw new Error(`Unsupported BYOA operation "${operation}" for control "${controlKey}" (${spec.controlType}).`);
      },
      verify: async screen => {
        await checkForm();
        await this.assertPageLandmarks(page, profile, screen);
      },
      approval: async () => {
        // Individual human approval happens after enter() finishes!
      },
    });

    const endFatal = fatalBlockedEvents(guard.blockedEvents);
    if (endFatal.length > 0) {
      throw new Error(`Preparation encountered unexpected blocked side effects: ${endFatal[0]!.reason}`);
    }

    // Held consequential request verification (NEVER forwarded during preparation!)
    let heldRequest: ParsedHeldRequest | undefined;
    let forwarded = false;
    const boundary = verification?.consequentialBoundary;
    if (boundary) {
      await checkForm();
      if (context && boundary.triggerSelector !== context.submitSelector) {
        throw new Error('The held action differs from the reviewed dialog create control.');
      }
      const configuredTrigger = page.locator(boundary.triggerSelector);
      const trigger = context ? configuredTrigger.and(
        page.locator(context.dialogSelector).getByRole('button', {name:boundary.actionName,exact:true}),
      ) : configuredTrigger;
      if ((await trigger.count()) !== 1) {
        throw new Error(`Consequential action trigger "${boundary.actionName}" (${boundary.triggerSelector}) was not found.`);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const controller = new AbortController();
      const result = await new Promise<{ ok: boolean; parsed?: ParsedHeldRequest; reasons?: string[]; forwarded: boolean }>(resolve => {
        guard.setHeldGate({
          boundary,
          expectedCanonical: canonicalPayload,
          forward: forwardWrite,
          expectedPayloadHash: run.preparedEnvelope?.heldRequestSummary?.payloadHash,
          attemptToken: forwardWrite ? run.approval?.attempt : undefined,
          authorizeForward: params.authorizeForward,
          normalAcknowledgement: params.normalAcknowledgement,
          signal: controller.signal,
          settled: false,
          resolve,
        });
        timer = setTimeout(() => {
          controller.abort();
          guard.setHeldGate(undefined);
          resolve({ ok: false, reasons: ['Timed out waiting for the held consequential browser request.'], forwarded: false });
        }, 8_000);
        void trigger.click({ timeout: 6500 }).catch(() => {
          controller.abort();
          guard.setHeldGate(undefined);
          resolve({ ok: false, reasons: ['The configured create control could not be activated.'], forwarded: false });
        });
      }).finally(() => clearTimeout(timer));

      if (!result.ok || !result.parsed) {
        throw new Error(`Held consequential write validation failed: ${(result.reasons ?? ['Unknown payload mismatch']).join(' ')}`);
      }
      heldRequest = result.parsed;
      forwarded = result.forwarded;
    }

    return { canonicalPayload, heldRequest, forwarded };
  }

  /**
   * Executes BYOA preparation:
   * 1. Validates active profile, semantic policy, and authenticated sessions.
   * 2. Runs read-only duplicate absence check (when configured for verified submission).
   * 3. Prepares form via shared `executeActions` + `WorkflowRecovery` + `SemanticGuardSession`.
   * 4. Intercepts, validates, and HOLDS the consequential request without forwarding it!
   * 5. Promotes confirmed semantic attestations ONLY after independent verification passes.
   */
  async enter(run: Run): Promise<{
    preparedEnvelope: PreparedResultEnvelope;
    semanticEvidence: ReturnType<SemanticGuardSession['exportFieldEvidence']>;
    semanticPolicyHash: string;
    pending: Mapping[];
  }> {
    const { profile, byoa, verification } = this.resolveContracts(run);
    if (profile.supportTier === 'draft-only') throw new Error('This application is limited to preparation inside FormPilot.');
    const requiresQualification = verification?.mode === 'verified-submission' || !!verification?.assurance;
    const qualification = requiresQualification && !run.authored?.dryRun ? this.qualificationFor(run) : undefined;
    if (requiresQualification && !run.authored?.dryRun && !qualification) {
      throw new Error('Qualification is stale, incomplete or revoked for this application and workflow revision.');
    }
    const policy = run.authored?.workflow.semanticPolicy;
    if (!policy?.enabled || policy.fields.length === 0) {
      throw new Error('BYOA workflows require Semantic Drift Protection from first publication.');
    }
    const inputs = run.authored!.inputs;
    const businessKeyFields = verification?.businessKeyFields ?? [byoa.controls[0]!.key];
    const boundValues = Object.fromEntries(run.authored!.workflow.actions.flatMap(action => {
      if (!('control' in action)) return [];
      const value = 'input' in action.value ? inputs[action.value.input] : action.value.fixed;
      return value === undefined ? [] : [[action.control, value] as const];
    }));
    const businessKey = buildByoaBusinessKey(businessKeyFields, boundValues);

    // Check local submission reservation conflict before touching the target
    if (this.registry.findReservation(profile.id, profile.tenantMarker.expectedTenant, byoa.recordType, businessKey)) {
      throw new Error(`A submission attempt already exists for business key "${businessKey}". Reconcile the prior execution.`);
    }

    // Independent pre-preparation duplicate absence lookup in separate reader session
    let duplicateAbsentBeforeSave: boolean | undefined;
    if (verification?.duplicateLookup && (requiresQualification || verification.duplicateLookup.asyncSearch)) {
      const lookup = await this.executeDuplicateLookup(profile, verification.duplicateLookup, boundValues);
      if (!lookup.complete) {
        throw new Error(`Independent duplicate lookup incomplete: ${lookup.reason ?? 'unable to prove absence'}.`);
      }
      if (lookup.count > 0) {
        throw new Error(`Duplicate record already exists for "${businessKey}" (count=${lookup.count}, IDs: ${lookup.matchedIds.join(', ')}).`);
      }
      duplicateAbsentBeforeSave = true;
    }

    const semanticGuard = new SemanticGuardSession({
      runId: run.id,
      jobId: run.initiation?.jobId,
      appId: profile.id,
      tenant: profile.tenantMarker.expectedTenant,
      workflowId: run.workflowRef!.id,
      workflowVersion: run.workflowRef!.version,
      policy,
      store: this.store,
      semanticStore: this.semanticStore,
      advise: run.authored?.dryRun ? undefined : this.semanticAdvise,
      adviserSource: !run.authored?.dryRun && this.semanticAdvise ? 'injected' : 'paused',
      sensitiveValues: Object.values(inputs),
    });

    const recovery = new WorkflowRecovery(
      run,
      this.store,
      run.authored?.dryRun ? undefined : this.recoveryAdvise,
      'injected',
      semanticGuard,
      this.onFieldWrite,
    );

    const { canonicalPayload, heldRequest } = await this.sessions.withSession(profile.id, 'operator', session =>
      this.fillAndHoldOnOperatorSession({
        run,
        profile,
        byoa,
        verification,
        inputs,
        session,
        semanticGuard,
        recovery,
        forwardWrite: false, // NEVER forward during preparation!
      }),
    );
    if (qualification && this.qualificationFor(run)?.evidenceDigest !== qualification.evidenceDigest) {
      throw new Error('The qualification changed during preparation.');
    }

    const effectiveTier =
      profile.supportTier === 'verified-submission-eligible' &&
      verification?.mode === 'verified-submission' &&
      Boolean(heldRequest) &&
      duplicateAbsentBeforeSave === true &&
      Boolean(qualification)
        ? 'verified-submission-eligible'
        : 'preparation-only';

    const polHash = semanticPolicyHash(policy);
    const fieldEvidence = semanticGuard.exportFieldEvidence();
    const baseEnvelope: Omit<PreparedResultEnvelope, 'hash'> = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: randomUUID(),
      version: run.workflowRef!.version,
      profileId: profile.id,
      profileRevision: profile.revision,
      tenant: profile.tenantMarker.expectedTenant,
      workflowId: run.workflowRef!.id,
      workflowVersion: run.workflowRef!.version,
      definitionHash: run.authored!.definitionHash,
      semanticPolicyHash: polHash,
      supportTier: effectiveTier,
      ...(verification?.assurance ? { executionEnvironment: executionEnvironment(profile) } : {}),
      ...(qualification?.assurance && verification?.assurance ? { assurance: {
        version: 1, requested: verification.assurance.level,
        demonstrated: qualification.assurance.level, qualificationDigest: qualification.evidenceDigest,
      } } : {}),
      ...(!this.isDisposableFixture(profile) ? { approvalAvailable: false as const } : {}),
      businessKey,
      canonicalPayload,
      ...(heldRequest
        ? {
            heldRequestSummary: {
              method: heldRequest.method,
              path: heldRequest.pathname,
              payloadFormat: heldRequest.payloadFormat,
              payloadHash: heldRequest.payloadHash,
            },
          }
        : {}),
      duplicateAbsentBeforeSave,
      fieldEvidence,
      preparedAt: new Date().toISOString(),
    };
    const preparedEnvelope: PreparedResultEnvelope = {
      ...baseEnvelope,
      hash: computeByoaEnvelopeHash(run, baseEnvelope),
    };

    this.store.event(run.id, 'byoa-form-verified', {
      profileId: profile.id,
      tenant: profile.tenantMarker.expectedTenant,
      supportTier: effectiveTier,
      businessKey,
      heldWriteValidated: Boolean(heldRequest),
      forwarded: false,
      duplicateAbsentBeforeSave,
    });

    if (!run.authored?.dryRun) {
      semanticGuard.commitVerifiedAttestations();
    }

    return {
      preparedEnvelope,
      semanticEvidence: fieldEvidence,
      semanticPolicyHash: polHash,
      pending: recovery.pending,
    };
  }

  private assertApprovedEnvelope(run: Run) {
    const env = run.preparedEnvelope;
    const approval = run.approval;
    if (!env || !approval || run.authored?.dryRun) {
      throw new PostingRejected('No valid verified BYOA draft and individual approval exist.');
    }
    if (env.supportTier !== 'verified-submission-eligible') {
      throw new PostingRejected(`This BYOA workflow is "${env.supportTier}" and cannot submit consequential writes.`);
    }
    if (
      approval.runId !== run.id ||
      approval.draftId !== env.id ||
      approval.version !== env.version ||
      approval.hash !== env.hash
    ) {
      throw new PostingRejected('Approval does not match the exact verified BYOA draft ID, version, and hash.');
    }
    const { hash: _h, ...rest } = env;
    if (computeByoaEnvelopeHash(run, rest) !== env.hash) {
      throw new PostingRejected('Prepared BYOA envelope digest no longer matches its canonical payload.');
    }
    return { env, approval };
  }

  /**
   * Guarded BYOA submission boundary.
   * Under Stage 5M offline authorization, real target forwarding is hard-blocked;
   * only isolated disposable fault fixtures explicitly allowlisted in unit tests
   * can forward a synthetic write to prove reserve -> forward -> lose-response -> reconcile.
   */
  async post(run: Run, begin: () => Run): Promise<string> {
    const { env, approval } = this.assertApprovedEnvelope(run);
    const { profile, byoa, verification } = this.resolveContracts(run);
    const proof = this.qualificationFor(run);
    const held = env.heldRequestSummary;
    if (!this.isDisposableFixture(profile) || !proof || !held ||
      !verification?.consequentialBoundary || !verification.duplicateLookup || !verification.detailVerification) {
      throw new PostingRejected('Submission requires a current qualified workflow and an authorized disposable target.');
    }
    const level = verification.assurance?.level;
    const normal = level === 2 ? this.normalAuthority(profile, byoa, verification) : undefined;
    if (level === 2 && (!normal || !this.normalAuthorized(run, profile, byoa, proof.evidenceDigest))) {
      throw new PostingRejected('Current authorization for this exact normal-submission draft is required.');
    }

    const semanticGuard = new SemanticGuardSession({
      runId: run.id,
      appId: profile.id,
      tenant: profile.tenantMarker.expectedTenant,
      workflowId: run.workflowRef!.id,
      workflowVersion: run.workflowRef!.version,
      policy: run.authored!.workflow.semanticPolicy,
      store: this.store,
      semanticStore: this.semanticStore,
      adviserSource: 'paused',
      sensitiveValues: Object.values(env.canonicalPayload),
    });
    const recovery = new WorkflowRecovery(run, this.store, undefined, 'injected', semanticGuard, this.onFieldWrite);

    let reserved = false;
    try {
      this.store.event(run.id, 'submission-preparation-started', { attempt: approval.attempt });
      const preLookup = await this.executeDuplicateLookup(profile, verification.duplicateLookup, env.canonicalPayload);
      if (!preLookup.complete || preLookup.count !== 0) {
        throw new Error(preLookup.reason ?? 'The pre-submission lookup did not establish exact duplicate absence.');
      }
      await this.sessions.withSession(profile.id, 'operator', async session => {
        let capture: ReturnType<ByoaEgressProxy['captureAcknowledgement']> | undefined;
        try {
          await this.fillAndHoldOnOperatorSession({
            run, profile, byoa, verification, inputs: run.authored!.inputs, session, semanticGuard, recovery,
            forwardWrite: true,
            normalAcknowledgement: normal ? true : undefined,
            authorizeForward: (destination, method, parsed) => {
              const current = this.qualificationFor(run);
              if (!(session.proxy instanceof ByoaEgressProxy) || !this.isDisposableFixture(profile) ||
                current?.evidenceDigest !== proof.evidenceDigest ||
                (env.assurance && env.assurance.qualificationDigest !== current.evidenceDigest) ||
                (normal && (!this.normalAuthorized(run, profile, byoa, current.evidenceDigest) ||
                  destination !== profile.origins[0] + held.path || method !== held.method)) ||
                fatalBlockedEvents(session.guard.blockedEvents).length) return false;

              this.store.observeReleaseSemantics(run, semanticGuard.exportFieldEvidence());
              this.registry.reserveSubmission({
                profileId: profile.id, tenant: profile.tenantMarker.expectedTenant, recordType: byoa.recordType,
                businessKey: env.businessKey, runId: run.id, draftId: env.id, draftHash: env.hash, attempt: approval.attempt,
                evidence: {
                  version: 1, assurance: verification.assurance, qualificationDigest: current.evidenceDigest,
                  approvedOperation: { method: held.method, path: held.path, payloadHash: held.payloadHash, canonical: env.canonicalPayload,
                    heldFields: Object.fromEntries(Object.entries(parsed.fields).filter(([name]) =>
                      !verification.consequentialBoundary?.allowedEphemeralFields?.includes(name))),
                  },
                },
              });
              reserved = true;
              if (begin().approval?.attempt !== approval.attempt) throw new Error('Approval changed before forwarding.');
              if (normal) {
                capture = session.proxy.captureAcknowledgement(approval.attempt, destination, method, normal.acknowledgement, () =>
                  this.qualificationFor(run)?.evidenceDigest === proof.evidenceDigest &&
                  this.normalAuthorized(run, profile, byoa, proof.evidenceDigest));
              }
              return true;
            },
          });
          this.registry.updateReservationStatus(approval.attempt, 'forwarded');
        } finally {
          if (capture) {
            const timeout = setTimeout(capture.close, 9_000);
            try {
              const acknowledgement = await capture.result;
              if (acknowledgement) this.registry.updateSubmissionEvidence(approval.attempt, { acknowledgement });
            } finally {
              clearTimeout(timeout);
              capture.close();
            }
          }
        }
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'The target outcome could not be established.';
      if (!reserved) throw new PostingRejected(reason);
      this.registry.updateReservationStatus(approval.attempt, 'uncertain');
      this.registry.updateSubmissionEvidence(approval.attempt, { discrepancy: reason });
      this.store.event(run.id, 'byoa-submission-uncertain', { attempt: approval.attempt, reason });
    }

    return this.verifyAttempt(run, true);
  }

  async reconcile(run: Run): Promise<string> {
    return this.verifyAttempt(run, false);
  }

  async inspectHistoricalRecord(run: Run, recordId: string, approved: Record<string, string>, signal: AbortSignal) {
    signal.throwIfAborted();
    const { profile, byoa, verification } = this.resolveContracts(run);
    const reservation = this.registry.findReservationByRun(run.id);
    if (executionEnvironment(profile) !== 'trusted-local-attended' || !verification?.detailVerification ||
      !reservation || reservation.status !== 'verified' || reservation.storedRecordId !== recordId ||
      reservation.profileId !== profile.id || reservation.tenant !== profile.tenantMarker.expectedTenant ||
      reservation.recordType !== byoa.recordType || profile.readerRole?.canWrite !== false) {
      throw new Error('The exact historical record is unavailable to the current independent reader.');
    }
    const detail = verification.detailVerification;
    const result = await this.verifyStoredRecordDetail(profile, detail, recordId, approved);
    signal.throwIfAborted();
    const normalizedApproved = Object.fromEntries(detail.fields.filter(field => Object.hasOwn(approved, field.fieldKey))
      .map(field => [field.fieldKey, normalizeDetailValue(approved[field.fieldKey]!, field.normalization)]));
    return { recordId, complete: result.complete === true, values: result.observedFields,
      normalizedApproved, at: new Date().toISOString() };
  }

  private async verifyAttempt(run: Run, immediate: boolean): Promise<string> {
    const { env, approval } = this.assertApprovedEnvelope(run);
    const reservation = this.registry.findReservationByRun(run.id);
    if (!reservation || reservation.attempt !== approval.attempt || reservation.draftHash !== env.hash) {
      throw new Error('No matching durable BYOA submission reservation exists for reconciliation.');
    }
    const saved = this.registry.submissionEvidence(approval.attempt);
    const normal = saved?.assurance?.level === 2;
    try {
      const { profile, byoa, verification } = this.resolveContracts(run);
      if (reservation.profileId !== profile.id || reservation.tenant !== env.tenant ||
        reservation.recordType !== byoa.recordType || reservation.businessKey !== env.businessKey ||
        !verification?.duplicateLookup || !verification.detailVerification) {
        throw new Error('Independent reader verification does not match the approved target and operation.');
      }

      let lookup: DuplicateLookupResult;
      for (let pass = 0; ; pass++) {
        lookup = await this.executeDuplicateLookup(profile, verification.duplicateLookup, env.canonicalPayload);
        if (!lookup.complete || lookup.count !== 0 || pass === 2) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      this.registry.updateSubmissionEvidence(approval.attempt, { lookup, readback: undefined });
      if (!lookup.complete || lookup.count !== 1 || lookup.matchedIds.length !== 1) {
        throw new Error(lookup.reason ?? `Independent lookup returned ${lookup.count} exact matches. Outcome remains uncertain.`);
      }
      const recordId = lookup.matchedIds[0]!;
      const detail = await this.verifyStoredRecordDetail(profile, verification.detailVerification, recordId, env.canonicalPayload,
        normal ? undefined : approval.attempt);
      this.registry.updateSubmissionEvidence(approval.attempt, { readback: detail });
      if (!detail.matched) throw new Error(`Stored record differs from the approved operation: ${detail.mismatches.join(' ')}`);
      if (normal && (!immediate || saved.acknowledgement?.recordId !== recordId)) {
        throw new Error(saved.acknowledgement?.discrepancy ?? (immediate && saved.acknowledgement?.recordId
          ? 'The stored record ID differs from the qualified acknowledgement.'
          : 'The attempt remains uncertain. The independent lookup is available for human reconciliation.'));
      }
      const outcome = normal ? 'verified-normal' : 'verified-correlated';
      this.registry.updateSubmissionEvidence(approval.attempt, { outcome, discrepancy: undefined });
      this.registry.updateReservationStatus(approval.attempt, 'verified', recordId);
      this.store.event(run.id, 'byoa-record-verified', {
        profileId: profile.id, recordId, businessKey: env.businessKey, attempt: approval.attempt, outcome,
      });
      return recordId;
    } catch (error) {
      const discrepancy = error instanceof Error ? error.message : 'Independent verification was unavailable.';
      this.registry.updateSubmissionEvidence(approval.attempt, { discrepancy });
      this.registry.updateReservationStatus(approval.attempt, 'uncertain');
      throw error;
    }
  }

}

export function byoaWorkflowKey(run: Run): string {
  return run.workflowRef ? workflowKey(run.workflowRef) : 'byoa:1';
}
