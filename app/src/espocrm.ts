import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import { PostingRejected } from './automation.ts';
import { legacyApplicationProfile, semanticPolicyHash } from './contracts.ts';
import type { PreparedFieldEvidenceRecord } from './contracts.ts';
import { canonicalFields } from './investigation-provenance.ts';
import { digest } from './invoice.ts';
import { espoOrigin, expectedEnvelope, leadIdentity, leadSchema, leadUrl } from './lead-contract.ts';
import type { Lead, LeadDraft } from './lead-contract.ts';
import type { SemanticAssessAdvice } from './semantic-adviser.ts';
import { SemanticGuardSession } from './semantic-guard.ts';
import type { SemanticStore } from './semantic-store.ts';
import type { Run, RunStore } from './store.ts';
import { executeActions, leadFields, workflowKey } from './workflows.ts';
import { WorkflowRecovery } from './workflow-recovery.ts';
import type { RecoveryAdvice } from './workflow-recovery.ts';

const readers =
  /^\/api\/v1\/(?:App\/user|Activities\/upcoming|I18n|Lead\/layout\/(?:bottomPanelsEdit|defaultSidePanel|detail|sidePanelsEdit)|Metadata|Notification\/action\/notReadCount|PopupNotification\/action\/grouped|Settings|Stream)?$/;
const leadReadbackRequirements = { status: 'New', assignedUserName: 'FormPilot fp-lead-operator' };
export const leadSelectors = {
  firstName: 'input[data-name=firstName]',
  lastName: 'input[data-name=lastName]',
  accountName: 'input[data-name=accountName]',
  emailAddress: '.cell[data-name=emailAddress] input[type=email]',
  phoneNumber: '.cell[data-name=phoneNumber] input[placeholder]:visible',
  description: 'textarea[data-name=description]',
};
export async function espoCredentials(dir?: string) {
  if (!dir) return;
  try {
    const values = parseEnv(await readFile(join(dir, '.identities.env'), 'utf8'));
    if (values.OPERATOR && values.VERIFIER) return { operator: values.OPERATOR, reader: values.VERIFIER };
  } catch {
    return;
  }
}
type Credentials = NonNullable<Awaited<ReturnType<typeof espoCredentials>>>;
export class LeadSession {
  readonly page: Page;
  private readonly password: string;
  private readonly operatorId: string;
  constructor(page: Page, password: string, operatorId: string) {
    this.page = page;
    this.password = password;
    this.operatorId = operatorId;
  }
  private intercept?: { expected: Lead; forward: boolean; settle: (ok: boolean) => void; observe?: (payloadHash: string) => void };
  async open(onBlocked?: (reason: string) => void) {
    const page = this.page,
      context = page.context();
    context.setDefaultTimeout(8000);
    context.setDefaultNavigationTimeout(10_000);
    await context.routeWebSocket('**/*', (ws) => void ws.close());
    context.on('page', (p) => void p.close().catch(() => {}));
    await context.route('**/*', async (route) => {
      const req = route.request(),
        url = new URL(req.url());
      if (url.origin !== espoOrigin || req.frame() !== page.mainFrame()) return route.abort();
      if (
        req.method() === 'GET' &&
        (req.isNavigationRequest()
          ? url.pathname === '/' && !url.search
          : readers.test(url.pathname) || /^\/(?:client\/|api\/v1\/favicon\.ico$|favicon\.ico$)/.test(url.pathname))
      )
        return route.continue();
      const permit = this.intercept;
      if (
        req.method() === 'POST' &&
        url.pathname === '/api/v1/Lead' &&
        !url.search &&
        !req.isNavigationRequest() &&
        page.url() === leadUrl &&
        permit
      ) {
        this.intercept = undefined;
        let ok = false;
        try {
          const expected = expectedEnvelope(permit.expected, this.operatorId);
          if (isDeepStrictEqual(req.postDataJSON(), expected)) {
            permit.observe?.(digest(expected));
            ok = true;
          }
        } catch {}
        permit.settle(ok);
        return ok && permit.forward ? route.continue() : route.abort();
      }
      if (req.method() !== 'GET') onBlocked?.('A write outside the qualified recording was blocked.');
      return route.abort();
    });
    await page.goto(espoOrigin);
    if ((await page.title()) !== 'FormPilot Lead Lab') throw new Error('Unexpected CRM instance.');
    await page.locator('#field-userName').fill('fp-lead-operator');
    await page.locator('#field-password').fill(this.password);
    await page.locator('#btn-login').click();
    await page.locator('#field-password').waitFor({ state: 'detached' });
    await page.goto(leadUrl);
    await page.locator('#main input[data-name=lastName]').waitFor();
    await this.assertForm();
  }
  async assertForm() {
    if (
      this.page.url() !== leadUrl ||
      this.page.frames().length !== 1 ||
      (await this.page.locator('#main [data-action=save]:visible').count()) !== 1
    )
      throw new Error('The qualified CRM lead screen changed.');
  }
  async envelope(expected: Lead, forward: boolean, observe?: (payloadHash: string) => void) {
    await this.assertForm();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const boundary = new Promise<boolean>((resolve) => {
      this.intercept = { expected, forward, settle: resolve, observe };
      timer = setTimeout(() => resolve(false), 6000);
    });
    try {
      await this.page.locator('#main [data-action=save]:visible').click();
      if (!(await boundary)) throw new Error('Lead preparation disagrees with the canonical browser request.');
    } finally {
      clearTimeout(timer);
      this.intercept = undefined;
    }
  }
}
export class EspoAutomation {
  private readonly credentials: Credentials;
  private readonly store: RunStore;
  private readonly advise?: RecoveryAdvice;
  private readonly presentation?: (page: Page) => Promise<void>;
  private readonly source: 'injected' | 'gemini';
  private readonly semanticStore?: SemanticStore;
  private readonly semanticAdvise?: SemanticAssessAdvice;
  constructor(
    credentials: Credentials,
    store: RunStore,
    advise?: RecoveryAdvice,
    presentation?: (page: Page) => Promise<void>,
    source: 'injected' | 'gemini' = 'injected',
    semanticOptions?: { semanticStore?: SemanticStore; semanticAdvise?: SemanticAssessAdvice },
  ) {
    this.source = source;
    this.credentials = credentials;
    this.store = store;
    this.advise = advise;
    this.presentation = presentation;
    this.semanticStore = semanticOptions?.semanticStore;
    this.semanticAdvise = semanticOptions?.semanticAdvise;
  }
  private async read(path: string, operator = false, signal?: AbortSignal) {
    const user = operator ? 'fp-lead-operator' : 'fp-lead-reader';
    const password = operator ? this.credentials.operator : this.credentials.reader;
    const r = await fetch(espoOrigin + '/api/v1/' + path, {
      headers: { Authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64') },
      redirect: 'error',
      cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error('EspoCRM read-only qualification or record retrieval failed.');
    return r.json();
  }
  async openRecording(onBlocked?: (reason: string) => void) {
    const [operator, reader] = await Promise.all([this.read('App/user', true), this.read('App/user')]);
    for (const [me, name, create] of [
      [operator, 'fp-lead-operator', 'yes'],
      [reader, 'fp-lead-reader', 'no'],
    ]) {
      const acl = me.acl?.table?.Lead;
      if (
        me.user?.userName !== name ||
        me.user.type !== 'regular' ||
        acl?.create !== create ||
        acl.read !== 'all' ||
        acl.edit !== 'no' ||
        acl.delete !== 'no'
      )
        throw new Error('The qualified CRM identities or permissions changed.');
    }
    const browser = await openBrowser();
    try {
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
      const session = new LeadSession(await context.newPage(), this.credentials.operator, operator.user.id);
      await session.open(onBlocked);
      return { browser, session };
    } catch (error) {
      await browser.close();
      throw error;
    }
  }
  private async lookup(input: Lead) {
    const q = new URLSearchParams({
      maxSize: '50',
      'where[0][type]': 'equals',
      'where[0][attribute]': 'lastName',
      'where[0][value]': input.lastName,
      select: 'id,firstName,lastName,accountName,emailAddress,phoneNumber,description,status,assignedUserName',
    });
    const data = await this.read('Lead?' + q);
    if (!Array.isArray(data.list) || data.list.length !== data.total)
      throw new Error('Lead identity search is incomplete.');
    return data.list.filter((r: Lead) => leadIdentity(r) === leadIdentity(input));
  }
  private async prepare(run: Run, recovery: WorkflowRecovery, preview: boolean, semanticGuard?: SemanticGuardSession) {
    const deadline = Date.now() + 90_000;
    const input = leadSchema.parse(run.leadInput);
    if (
      run.workflowRef?.target !== 'espocrm' ||
      !run.authored ||
      (await this.lookup(input)).length ||
      this.store.leadAttempt(leadIdentity(input))
    )
      throw new Error('Lead identity already exists, is reserved or the workflow is incompatible.');
    const { browser, session } = await this.openRecording();
    const { page } = session;
    const timer = setTimeout(() => void browser.close().catch(() => {}), Math.max(1, deadline - Date.now()));
    try {
      await this.presentation?.(page);
      const main = page.locator('#main');
      const boxes = main
        .locator(
          'input[data-name=firstName],input[data-name=lastName],input[data-name=accountName],.cell[data-name=name] input[placeholder]:not([readonly]),.cell[data-name=accountName] input.form-control,textarea[data-name=description],.cell[data-name=description] textarea',
        )
        .filter({ visible: true });
      await executeActions(run.authored.workflow.actions, run.authored.inputs, {
        open: async (screen) => {
          if (screen !== 'lead-create') throw new Error('Unsupported CRM screen.');
          await session.assertForm();
        },
        field: async (key, op) => {
          const spec = leadFields.find((f) => f.key === key);
          if (!spec || op !== 'fill') throw new Error('Unsupported CRM action.');
          await session.assertForm();
          const locator = main.locator(leadSelectors[key as keyof Lead]);
          if (key === 'phoneNumber' || key === 'emailAddress') {
            let preEv: Awaited<ReturnType<SemanticGuardSession['checkControlBeforeAction']>>;
            if (semanticGuard?.enabled) {
              const handle = await locator.elementHandle();
              if (handle) {
                preEv = await semanticGuard.checkControlBeforeAction({
                  pageId: 'lead-create',
                  fieldKey: key,
                  actionOp: 'fill',
                  handle,
                  expectedValue: input[key],
                  linkedValues: run.authored?.inputs,
                  phase: 'pre-action',
                  page,
                });
              }
            }
            return {
              write: async (v: string) => {
                await locator.fill(key === 'phoneNumber' ? v.slice(2) : v);
                if (semanticGuard?.enabled) {
                  const handle = await locator.elementHandle();
                  if (handle) {
                    await semanticGuard.verifyAfterAction({
                      pageId: 'lead-create',
                      fieldKey: key,
                      actionOp: 'fill',
                      handle,
                      preEvidence: preEv,
                      expectedValue: v,
                      linkedValues: run.authored?.inputs,
                      page,
                    });
                  }
                }
              },
              read: async () =>
                key === 'phoneNumber'
                  ? '+1' + (await locator.inputValue()).replace(/\D/g, '')
                  : locator.inputValue(),
            };
          }
          return recovery.text(
            {
              field: key,
              label: spec.label,
              meaning: spec.meaning,
              aliases: spec.aliases,
              ids: [],
              names: [key],
              otherNames: leadFields.filter((f) => f.key !== key).map((f) => f.key),
              type: key === 'description' ? 'textarea' : 'text',
            },
            'lead-create',
            leadUrl,
            boxes,
            () => session.assertForm(),
          );
        },
        verify: async (screen) => {
          if (screen !== 'lead-create') throw new Error('Invalid lead checkpoint.');
          await session.assertForm();
        },
        approval: async (screen) => {
          if (screen !== 'lead-create') throw new Error('Invalid lead approval boundary.');
        },
      });
      if (preview) await session.envelope(input, false, payloadHash => this.store.event(run.id, 'held-operation-checked', {
        method: 'POST', path: '/api/v1/Lead', payloadHash, phase: 'preparation',
      }));
      if ((await this.lookup(input)).length) throw new Error('Lead already exists before submission.');
      return { browser, session, input };
    } catch (error) {
      await browser.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  private hash(run: Run, draft: Omit<LeadDraft, 'hash'>) {
    return digest({
      run: run.id,
      workflow: workflowKey(run.workflowRef!),
      definition: run.authored!.definitionHash,
      target: leadUrl,
      ...draft,
    });
  }
  private buildSemanticGuard(run: Run, allowAdvise: boolean): SemanticGuardSession | undefined {
    const policy = run.authored?.workflow.semanticPolicy;
    if (!policy?.enabled || !this.semanticStore) return undefined;
    const profile = legacyApplicationProfile('espocrm');
    return new SemanticGuardSession({
      runId: run.id,
      jobId: run.initiation?.jobId,
      appId: profile.id,
      tenant: profile.tenantMarker.expectedTenant,
      workflowId: run.workflowRef?.id ?? 'lead-registration',
      workflowVersion: run.workflowRef?.version ?? 1,
      policy,
      store: this.store,
      semanticStore: this.semanticStore,
      advise: allowAdvise ? this.semanticAdvise : undefined,
      adviserSource: allowAdvise && this.semanticAdvise ? 'injected' : 'paused',
      sensitiveValues: Object.values(run.leadInput ?? {}),
    });
  }
  async enter(run: Run) {
    const semanticGuard = this.buildSemanticGuard(run, !run.authored?.dryRun);
    const recovery = new WorkflowRecovery(run, this.store, run.authored?.dryRun ? undefined : this.advise, this.source, semanticGuard);
    const { browser, input } = await this.prepare(run, recovery, true, semanticGuard);
    await browser.close();
    const draft = { id: randomUUID(), version: run.workflowRef!.version, payload: input };
    this.store.event(run.id, 'lead-form-verified', { boundary: 'POST /api/v1/Lead', forwarded: false, absent: true });
    const semanticEvidence: PreparedFieldEvidenceRecord[] | undefined = semanticGuard?.enabled
      ? semanticGuard.exportFieldEvidence()
      : undefined;
    if (semanticGuard?.enabled && !run.authored?.dryRun) {
      semanticGuard.commitVerifiedAttestations();
    }
    return {
      leadDraft: { ...draft, hash: this.hash(run, draft) },
      pending: recovery.pending,
      ...(semanticEvidence && run.authored?.workflow.semanticPolicy
        ? { semanticEvidence, semanticPolicyHash: semanticPolicyHash(run.authored.workflow.semanticPolicy) }
        : {}),
    };
  }
  private approved(run: Run) {
    const d = run.leadDraft,
      a = run.approval;
    if (
      !d ||
      !a ||
      run.authored?.dryRun ||
      run.workflowRef?.target !== 'espocrm' ||
      a.target !== 'espocrm' ||
      a.workflow !== workflowKey(run.workflowRef) ||
      a.runId !== run.id ||
      d.id !== a.draftId ||
      d.version !== a.version ||
      d.version !== run.workflowRef.version ||
      d.hash !== a.hash ||
      this.hash(run, { id: d.id, version: d.version, payload: d.payload }) !== a.hash ||
      !isDeepStrictEqual(run.leadInput, d.payload)
    )
      throw new PostingRejected('The exact lead approval is stale.');
    return d.payload;
  }
  async post(run: Run, begin: () => Run) {
    const input = this.approved(run);
    let browser: Browser | undefined;
    try {
      const semanticGuard = this.buildSemanticGuard(run, false);
      this.store.event(run.id, 'submission-preparation-started', { attempt: run.approval!.attempt });
      const prepared = await this.prepare(run, new WorkflowRecovery(run, this.store, undefined, this.source, semanticGuard), false, semanticGuard);
      browser = prepared.browser;
      if (semanticGuard?.enabled) this.store.observeReleaseSemantics(run, semanticGuard.exportFieldEvidence());
      if (begin().approval?.attempt !== run.approval!.attempt) throw new Error('Lead approval changed.');
      await prepared.session.envelope(input, true, payloadHash => this.store.event(run.id, 'held-operation-checked', {
        attempt: run.approval!.attempt, method: 'POST', path: '/api/v1/Lead', payloadHash, phase: 'release',
      }));
      await prepared.session.page.waitForURL(/#Lead\/view\//, { timeout: 6000 }).catch(() => {});
    } catch (error) {
      if (this.store.get(run.id).status !== 'submitting')
        throw new PostingRejected('Lead could not be prepared for the approved Save.');
      throw error;
    } finally {
      await browser?.close();
    }
    return this.reconcile(run);
  }
  async reconcile(run: Run) {
    const input = this.approved(run);
    const attempt = this.store.leadAttempt(leadIdentity(input));
    if (attempt?.attempt !== run.approval!.attempt || attempt?.runId !== run.id)
      throw new Error('No matching lead submission reservation.');
    const rows = await this.lookup(input);
    if (rows.length !== 1 || !/^[a-zA-Z0-9]+$/.test(rows[0].id))
      throw new Error('Lead reconciliation is absent or ambiguous.');
    const byId = await this.read('Lead/' + rows[0].id);
    if (byId.id === rows[0].id) {
      const fields = this.readerFields(input, byId);
      this.store.observeStoredRecord(run, String(byId.id), fields, Object.values(fields).every(value => typeof value === 'string'),
        { ...input, ...leadReadbackRequirements });
    }
    if (
      byId.id !== rows[0].id ||
      byId.status !== 'New' ||
      byId.assignedUserName !== 'FormPilot fp-lead-operator' ||
      Object.entries(input).some(([key, value]) => byId[key] !== value || rows[0][key] !== value)
    )
      throw new Error('Stored lead differs from the approved lead.');
    return String(byId.id);
  }

  private readerFields(input: Lead, result: Record<string, unknown>) {
    return Object.fromEntries([...Object.keys(input), 'status', 'assignedUserName'].map(key => [key, result[key]]));
  }

  async inspectHistoricalRecord(run: Run, recordId: string, approved: Record<string, string>, signal: AbortSignal) {
    if (run.status !== 'verified-record' || run.recordId !== recordId || !/^[a-zA-Z0-9]{1,80}$/.test(recordId)) {
      throw new Error('A verified lead ID is required.');
    }
    const input = this.approved(run);
    const me = await this.read('App/user', false, signal);
    const acl = me.acl?.table?.Lead;
    if (me.user?.userName !== 'fp-lead-reader' || me.user.type !== 'regular' || acl?.read !== 'all' ||
      acl.create !== 'no' || acl.edit !== 'no' || acl.delete !== 'no') throw new Error('The qualified CRM reader changed.');
    const record = await this.read('Lead/' + recordId, false, signal);
    if (record.id !== recordId) throw new Error('Stored lead identity changed.');
    const fields = this.readerFields(input, record);
    const businessKey = ['firstName', 'lastName', 'accountName', 'emailAddress'] as const;
    if (businessKey.some(key => typeof fields[key] !== 'string' || fields[key].trim().toLowerCase() !== input[key].trim().toLowerCase())) {
      throw new Error('The stored ID no longer has the qualified lead identity.');
    }
    return { recordId, values: canonicalFields(fields), complete: Object.values(fields).every(value => typeof value === 'string'),
      normalizedApproved: { ...approved, ...leadReadbackRequirements }, at: new Date().toISOString() };
  }
}
