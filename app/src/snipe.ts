import { randomUUID } from 'node:crypto';
import { legacyApplicationProfile, semanticPolicyHash } from './contracts.ts';
import type { PreparedFieldEvidenceRecord } from './contracts.ts';
import type { SemanticAssessAdvice } from './semantic-adviser.ts';
import { SemanticGuardSession } from './semantic-guard.ts';
import type { SemanticStore } from './semantic-store.ts';
import { WorkflowRecovery } from './workflow-recovery.ts';
import type { RecoveryAdvice } from './workflow-recovery.ts';
import { defaultExtractionField } from './authoring-model.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import type { Browser, BrowserContext, Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import { PostingRejected } from './automation.ts';
import { digest } from './invoice.ts';
import { assetInputSchema, assetReadbackRequirements, assetWorkflowKey, inspectAsset, matchesAsset, matchesSubmission, reconcileAsset, snipeInstance, snipeOrigin, tagRoute } from './snipe-contract.ts';
import { canonicalFields } from './investigation-provenance.ts';
import type { AssetDraft, SnipeConfig } from './snipe-contract.ts';
import type { Run, RunStore } from './store.ts';
import { assetCatalog, assetWorkflow, executeActions, workflowKey } from './workflows.ts';
import type { AssetInput } from './workflows.ts';

export async function snipeConfig(directory: string | undefined): Promise<SnipeConfig | undefined> {
  if (!directory) return undefined;
  try {
    const [app, verifier] = await Promise.all(['.app-local.env', '.verifier-local.env']
      .map(file => readFile(join(directory, file), 'utf8').then(parseEnv)));
    if (app.APP_URL !== snipeOrigin || !app.FP_OPERATOR_PASSWORD || !verifier.FP_VERIFIER_TOKEN) return undefined;
    return { operatorPassword: app.FP_OPERATOR_PASSWORD, readToken: verifier.FP_VERIFIER_TOKEN };
  } catch { return undefined; }
}

export const assetForm = (page: Page) => page.locator(`form[action="${snipeOrigin}/hardware"][method="POST" i]`);
export const textIds = { assetTag: 'asset_tag', serial: 'serial_1', assetName: 'name' } as const;
export const readyPath = '/hardware/create';
const navigation = /^(?:\/|\/login|\/hardware(?:\/create|\/\d+)?)$/;
const resources = /^\/(?:css\/|js\/|uploads\/(?:default\.png|[^/]+\.ico)$|vendor\/livewire\/|favicon\.ico$)/;
const reads = /^\/(?:api\/v1\/(?:calendar\/events|companies\/selectlist|dashboard\/(?:activity|categories|companies)|hardware|low-stock|models\/selectlist|saved-searches|statuslabels\/(?:assets\/name|\d+\/deployable))|models\/\d+\/custom_fields)$/;
const seed: AssetInput = {
  assetTag: 'FP-SNIPE-SEED-01', serial: 'FP-LAB-SN-SEED-01', assetName: 'FormPilot Seed Laptop',
  company: assetCatalog.company.name, model: assetCatalog.model.name, status: assetCatalog.status.name,
};

export function assetRunKey(run: Run) { return run.workflowRef ? workflowKey(run.workflowRef) : assetWorkflowKey; }
function fingerprint(run: Run, draft: Pick<AssetDraft, 'id' | 'version' | 'payload'>) {
  return digest({ runId: run.id, ...draft, workflow: assetRunKey(run), target: snipeOrigin, catalog: assetCatalog, assignment: null,
    ...(run.authored ? { definitionHash: run.authored.definitionHash } : {}) });
}
function preparedFingerprint(run: Run, draft: AssetDraft, payload: AssetInput) {
  return fingerprint(run, { id: draft.id, version: draft.version, payload });
}

export class AssetSession {
  permit: AssetInput | undefined;
  onSaveChecked?: (payloadHash: string) => void;
  saveForwarded = false;
  private loginPermitted = true;
  readonly context: BrowserContext;
  readonly page: Page;
  constructor(context: BrowserContext, page: Page) {
    this.context = context;
    this.page = page;
  }

  async guard(onBlockedNavigation?: (reason: string) => void) {
    await this.context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const navigationRequest = req.isNavigationRequest();
      const restrictedNavigation = onBlockedNavigation && !this.loginPermitted &&
        ![readyPath, '/'].includes(url.pathname) && !(url.pathname === '/login' && this.page.url().endsWith('/login'));
      const blocked = () => {
        if (onBlockedNavigation && (navigationRequest || url.pathname === '/hardware' && req.method() !== 'GET')) {
          onBlockedNavigation(url.origin === snipeOrigin && req.method() === 'POST' && url.pathname === '/hardware'
            ? 'Unapproved Save was blocked.' : 'Navigation or frame outside the qualified form was blocked.');
        }
        return route.abort('blockedbyclient');
      };
      if (url.origin !== snipeOrigin) return blocked();
      if (req.method() === 'GET' && (req.isNavigationRequest()
        ? req.frame() === this.page.mainFrame() && navigation.test(url.pathname) && !url.search && !restrictedNavigation
        : resources.test(url.pathname) || reads.test(url.pathname))) return route.continue();
      if (req.method() !== 'POST' || url.search || !navigationRequest || req.frame() !== this.page.mainFrame()) return blocked();
      if (url.pathname === '/login' && this.loginPermitted) {
        this.loginPermitted = false;
        return route.continue();
      }
      if (url.pathname === '/hardware' && this.permit && !this.saveForwarded) {
        const expected = this.permit;
        this.permit = undefined;
        try {
          const data = req.postDataBuffer();
          if (!data) return route.abort('blockedbyclient');
          const form = await new Response(new Uint8Array(data), { headers: { 'Content-Type': req.headers()['content-type'] } }).formData();
          if (!matchesSubmission(form, expected)) return route.abort('blockedbyclient');
          this.onSaveChecked?.(digest([...form].filter(([key, value]) => key !== '_token' && typeof value === 'string')));
        } catch { return route.abort('blockedbyclient'); }
        this.saveForwarded = true;
        return route.continue();
      }
      return blocked();
    });
    await this.context.routeWebSocket('**/*', socket => void socket.close());
    this.context.on('page', page => void page.close().catch(() => {}));
    this.page.on('dialog', dialog => void dialog.dismiss().catch(() => {}));
  }

  async login(password: string) {
    try {
      await this.page.goto(snipeOrigin + '/login');
      await this.page.locator('input[name=username]').fill('fp-operator');
      await this.page.locator('input[name=password]').fill(password);
      await this.page.locator('form button[type=submit],form input[type=submit]').first().click();
      await this.page.waitForURL(url => url.origin === snipeOrigin && url.pathname !== '/login');
    } catch { throw new Error('Could not sign in to the configured Snipe-IT operator account. Check the local target and credentials.'); }
  }

  async assertForm() {
    if (this.page.url() !== snipeOrigin + readyPath || this.page.frames().length !== 1 ||
      await this.page.title() !== `Create Asset :: ${snipeInstance}` || await assetForm(this.page).count() !== 1) {
      throw new Error('Snipe-IT create form or instance does not match the qualified target.');
    }
  }

  async prepare(input: AssetInput, onAction: (control: string, op: string, matches: boolean) => void, authored?: Run['authored'],
    recovery?: WorkflowRecovery, presentation?: (page: Page) => Promise<void>, semanticGuard?: SemanticGuardSession) {
    const form = assetForm(this.page);
    let verified = false;
    await executeActions(authored?.workflow.actions ?? assetWorkflow.actions, authored?.inputs ?? input, {
      open: async screen => {
        if (screen !== 'asset-create') throw new Error('Unsupported Snipe-IT screen.');
        await this.page.goto(snipeOrigin + readyPath);
        await this.assertForm();
        await presentation?.(this.page);
      },
      prepare: async screen => {
        if (screen !== 'optional-information') throw new Error('Unsupported Snipe-IT disclosure.');
        await this.assertForm();
        if (!await form.locator('[name=name], #name').first().isVisible() && await form.locator('#optional_info').getAttribute('aria-expanded') !== 'true')
          await form.locator('#optional_info').click();
      },
      field: async (control, operation) => {
        await this.assertForm();
        const report = (matches: boolean) => onAction(control, operation, matches);
        if (operation === 'fill' && Object.hasOwn(textIds, control)) {
          const field = form.locator('#' + textIds[control as keyof typeof textIds]);
          if (control === 'assetName' && !await form.locator('[name=name],#name').first().isVisible() &&
            !await form.locator('[name=order_number]').isVisible()) await form.locator('#optional_info').click();
          if (recovery) {
            const spec = assetWorkflow.fields.find(f => f.key === control)!;
            const semantic = defaultExtractionField(spec);
            const names = { assetTag: 'asset_tags[1]', serial: 'serials[1]', assetName: 'name' };
            const access = await recovery.text({ field: control, label: spec.label, aliases: semantic.aliases ?? [],
              meaning: semantic.meaning ?? spec.label, ids: [textIds[control as keyof typeof textIds]], names: [names[control as keyof typeof names]],
              otherNames: Object.entries(names).filter(([key]) => key !== control).map(([,name])=>name) },
              'asset-create', snipeOrigin + readyPath, form.locator('input:is([type=text],:not([type])):is([name="asset_tags[1]"],[name="serials[1]"],[name=name],:not([name])):visible:not([readonly]):not([disabled])'),
              () => this.assertForm());
            const canonicalName = names[control as keyof typeof names];
            return { ...access, normalize: value => value.trim(), report, read: async () => {
              const observed = await access.read();
              const matches = await form.evaluate((el, {canonicalName, observed}) => {
                const values = new FormData(el as HTMLFormElement).getAll(canonicalName);
                return values.length === 1 && values[0] === observed;
              }, {canonicalName, observed});
              if (!matches) throw new Error('Independent asset field verification failed for ' + spec.label + '.');
              return observed;
            } };
          }
          return { write: value => field.fill(value), read: () => field.inputValue(), normalize: value => value.trim(), report };
        }
        if (operation !== 'choose' || !Object.hasOwn(assetCatalog, control)) throw new Error('Unsupported asset control.');
        const option = assetCatalog[control as keyof typeof assetCatalog];
        const field = form.locator('#' + option.control);
        let preChoiceEvidence: Awaited<ReturnType<SemanticGuardSession['checkControlBeforeAction']>>;
        if (semanticGuard?.enabled) {
          const handle = await field.elementHandle();
          if (handle) {
            preChoiceEvidence = await semanticGuard.checkControlBeforeAction({
              pageId: 'asset-create',
              fieldKey: control,
              actionOp: 'choose',
              handle,
              expectedValue: input[control as keyof AssetInput],
              linkedValues: authored?.inputs ?? input,
              phase: 'pre-action',
              page: this.page,
            });
          }
        }
        return {
          normalize: value => value.trim(),
          write: async value => {
            if (value !== option.name) throw new Error('Asset catalog selection is outside the qualified company.');
            const widget = this.page.locator(`[aria-labelledby="select2-${option.control}-container"]:visible`).first();
            await widget.click();
            await this.page.locator('.select2-container--open input.select2-search__field:visible').last().fill(value);
            await this.page.getByRole('option', { name: 'rendered' in option ? option.rendered : option.name, exact: true }).click();
            if (semanticGuard?.enabled) {
              const handle = await field.elementHandle();
              if (handle) {
                await semanticGuard.verifyAfterAction({
                  pageId: 'asset-create',
                  fieldKey: control,
                  actionOp: 'choose',
                  handle,
                  preEvidence: preChoiceEvidence,
                  expectedValue: value,
                  linkedValues: authored?.inputs ?? input,
                  page: this.page,
                });
              }
            }
          },
          read: async () => {
            const selected = (await field.locator('option:checked').textContent())?.trim();
            return await field.inputValue() === String(option.id) &&
              (selected === option.name || ('rendered' in option && selected === option.rendered)) ? option.name : '';
          },
          report,
        };
      },
      verify: async screen => {
        if (screen !== 'asset-create') throw new Error('Unsupported asset verification checkpoint.');
        await this.assertPrepared(input);
        verified = true;
      },
      approval: async screen => {
        if (screen !== 'asset-create' || !verified) throw new Error('Asset approval requires the verified create form.');
      },
    });
    if (!verified) await this.assertPrepared(input);
  }

  async assertPrepared(input: AssetInput) {
    await this.assertForm();
    const entries = await assetForm(this.page).evaluate(form => {
      if (!(form instanceof HTMLFormElement) || !form.checkValidity()) throw new Error('The asset form is invalid.');
      return [...new FormData(form)].map(([key, value]) => [key,
        typeof value === 'string' ? (key === '_token' && value ? 'present' : value) : { fileSize: value.size }] as const);
    });
    const data = new FormData();
    for (const [key, value] of entries) {
      if (typeof value === 'string') data.append(key, value);
      else if (value.fileSize === 0) data.append(key, new File([], ''));
      else throw new Error('Asset form contains an unapproved file.');
    }
    if (!matchesSubmission(data, input)) throw new Error('The prepared form differs from the exact approved asset fields or includes unsupported data.');
  }
}

export class SnipeAutomation {
  private browser?: Browser;
  private session?: AssetSession;
  private readonly config: SnipeConfig;
  private readonly store: RunStore;
  private readonly observePrepared?: (page: Page) => void;
  private readonly recoveryOptions: {
    advise?: RecoveryAdvice;
    semanticAdvise?: SemanticAssessAdvice;
    semanticStore?: SemanticStore;
    presentation?: (page: Page) => Promise<void>;
    source?: 'injected' | 'gemini';
  };
  constructor(config: SnipeConfig, store: RunStore, observePrepared?: (page: Page) => void,
    recoveryOptions: SnipeAutomation['recoveryOptions'] = {}) {
    this.recoveryOptions = recoveryOptions;
    this.config = config;
    this.store = store;
    this.observePrepared = observePrepared;
  }

  read = async (path: string, signal?: AbortSignal) => {
    const response = await fetch(snipeOrigin + '/api/v1/hardware' + path, {
      headers: { Authorization: 'Bearer ' + this.config.readToken, Accept: 'application/json' },
      redirect: 'error', cache: 'no-store', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    }).catch(() => { throw new Error('Snipe-IT is unavailable. Check Docker Desktop and the isolated loopback target.'); });
    const data = await response.json().catch(() => { throw new Error('Snipe-IT verifier returned an unreadable response.'); });
    if (response.status === 404 || (response.ok && data?.status === 'error' && /not found|does not exist/i.test(String(data.messages)))) return undefined;
    if (!response.ok || data?.status === 'error') throw new Error('Snipe-IT read-only verification denied or unavailable.');
    return data;
  };

  async closeSession() {
    const prev = this.session;
    this.session = undefined;
    await prev?.context.close().catch(() => {});
  }

  async close() { await this.closeSession(); await this.browser?.close(); this.browser = undefined; }

  private async assertTarget(signal?: AbortSignal) {
    const known = await this.read('/1', signal);
    try {
      if (!matchesAsset(known, seed, 1)) throw new Error();
    } catch { throw new Error('Snipe-IT target identity differs from the qualified instance and company.'); }
  }

  async openRecording(onBlockedNavigation: (reason: string) => void) {
    await this.assertTarget();
    const browser = await openBrowser();
    try {
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, viewport: { width: 1280, height: 900 } });
      context.setDefaultTimeout(8_000);
      context.setDefaultNavigationTimeout(10_000);
      const session = new AssetSession(context, await context.newPage());
      await session.guard(onBlockedNavigation);
      await session.login(this.config.operatorPassword);
      return { browser, session };
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }

  private async stage(runId: string, input: AssetInput, authored?: Run['authored'], recovery?: WorkflowRecovery, semanticGuard?: SemanticGuardSession) {
    const deadline = Date.now() + 90_000;
    await this.assertTarget();
    if (this.store.assetAttempt(input.assetTag)) throw new Error('A submission already exists for this asset tag. Inspect the previous execution.');
    if (await this.read(tagRoute(input.assetTag))) throw new Error('An asset with this tag already exists in Snipe-IT.');
    if (!this.browser?.isConnected()) this.browser = await openBrowser();
    const context = await this.browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, viewport: { width: 1280, height: 900 } });
    const previous = this.session;
    const timer = setTimeout(() => void context.close().catch(() => {}), Math.max(1, deadline-Date.now()));
    try {
      context.setDefaultTimeout(8_000);
      context.setDefaultNavigationTimeout(10_000);
      const session = new AssetSession(context, await context.newPage());
      await previous?.context.close().catch(() => {});
      this.session = session;
      await session.guard();
      await session.login(this.config.operatorPassword);
      await session.prepare(input, (control, op, matches) => this.store.event(runId, 'asset-browser-action', { control, op, matches }), authored, recovery, this.recoveryOptions.presentation, semanticGuard);
      if (await this.read(tagRoute(input.assetTag))) throw new Error('Asset was found before approved submission. Review the duplicate identity.');
      this.store.event(runId, 'asset-form-verified', { target: snipeOrigin, company: input.company, absentBeforeSave: true });
      this.observePrepared?.(session.page);
      return session;
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    } finally { clearTimeout(timer); }
  }

  private buildSemanticGuard(run: Run, input: AssetInput, allowAdvise: boolean): SemanticGuardSession | undefined {
    const policy = run.authored?.workflow.semanticPolicy;
    if (!policy?.enabled || !this.recoveryOptions.semanticStore) return undefined;
    const profile = legacyApplicationProfile('snipe-it');
    return new SemanticGuardSession({
      runId: run.id,
      jobId: run.initiation?.jobId,
      appId: profile.id,
      tenant: profile.tenantMarker.expectedTenant,
      workflowId: run.workflowRef?.id ?? assetWorkflow.id,
      workflowVersion: run.workflowRef?.version ?? assetWorkflow.version,
      policy,
      store: this.store,
      semanticStore: this.recoveryOptions.semanticStore,
      advise: allowAdvise ? this.recoveryOptions.semanticAdvise : undefined,
      adviserSource: allowAdvise && this.recoveryOptions.semanticAdvise ? 'injected' : 'paused',
      sensitiveValues: Object.values(input),
    });
  }

  async enter(run: Run) {
    if (run.workflowRef?.target !== assetWorkflow.target || (run.authored ? assetRunKey(run) !== workflowKey(run.authored.workflow)
      : assetRunKey(run) !== assetWorkflowKey)) {
      throw new Error('This asset workflow version is unavailable.');
    }
    const input = assetInputSchema.parse(run.assetInput);
    const semanticGuard = this.buildSemanticGuard(run, input, !run.authored?.dryRun);
    const recovery = run.authored && new WorkflowRecovery(run, this.store, run.authored.dryRun ? undefined : this.recoveryOptions.advise, this.recoveryOptions.source, semanticGuard);
    await this.stage(run.id, input, run.authored, recovery, semanticGuard);
    const prepared = { id: randomUUID(), version: run.workflowRef.version, payload: input };
    const assetDraft = { ...prepared, hash: fingerprint(run, prepared) };
    const semanticEvidence: PreparedFieldEvidenceRecord[] | undefined = semanticGuard?.enabled
      ? semanticGuard.exportFieldEvidence()
      : undefined;
    if (semanticGuard?.enabled && !run.authored?.dryRun) {
      semanticGuard.commitVerifiedAttestations();
    }
    return {
      assetDraft,
      pending: recovery?.pending ?? [],
      ...(semanticEvidence && run.authored?.workflow.semanticPolicy
        ? { semanticEvidence, semanticPolicyHash: semanticPolicyHash(run.authored.workflow.semanticPolicy) }
        : {}),
    };
  }

  private approved(run: Run) {
    const { assetDraft: draft, approval } = run;
    if (!draft || !approval || run.authored?.dryRun || run.workflowRef?.target !== assetWorkflow.target ||
      draft.version !== run.workflowRef.version || (run.authored ? assetRunKey(run) !== workflowKey(run.authored.workflow) : assetRunKey(run) !== assetWorkflowKey) ||
      approval.runId !== run.id || approval.target !== 'snipe-it' || approval.company !== assetCatalog.company.name ||
      approval.workflow !== assetRunKey(run) || approval.draftId !== draft.id || approval.version !== draft.version ||
      approval.hash !== draft.hash || preparedFingerprint(run, draft, assetInputSchema.parse(run.assetInput)) !== draft.hash ||
      preparedFingerprint(run, draft, draft.payload) !== draft.hash) throw new PostingRejected('The individual asset approval is stale or belongs to a different target.');
    return { draft, approval };
  }

  async post(run: Run, begin: () => Run) {
    const { draft, approval } = this.approved(run);
    let session: AssetSession;
    try {
      const semanticGuard = this.buildSemanticGuard(run, draft.payload, false);
      const recovery = run.authored && new WorkflowRecovery(run, this.store, undefined, this.recoveryOptions.source, semanticGuard);
      this.store.event(run.id, 'submission-preparation-started', { attempt: approval.attempt });
      session = await this.stage(run.id, draft.payload, run.authored, recovery, semanticGuard);
      await session.assertPrepared(draft.payload);
      const save = assetForm(session.page).locator('#submit_button');
      if (await save.count() !== 1 || !await save.isEnabled()) throw new Error('Snipe-IT Save is unavailable.');
      if (semanticGuard?.enabled) this.store.observeReleaseSemantics(run, semanticGuard.exportFieldEvidence());
      if (begin().approval?.attempt !== approval.attempt) throw new Error('Asset approval changed before submission.');
      session.onSaveChecked = payloadHash => this.store.event(run.id, 'held-operation-checked', {
        attempt: approval.attempt, method: 'POST', path: '/hardware', payloadHash, phase: 'release',
      });
      session.permit = draft.payload;
      try { await save.click({ timeout: 6_000 }); }
      catch { this.store.event(run.id, 'asset-post-response-uncertain', { forwarded: session.saveForwarded }); }
      finally {
        session.permit = undefined;
        session.onSaveChecked = undefined;
        await session.context.close().catch(() => {});
      }
    } catch (error) {
      if (this.store.get(run.id).status === 'submitting') throw error;
      throw new PostingRejected(error instanceof Error ? error.message : 'The asset could not be prepared for authorized Save.');
    }
    return this.reconcile(run);
  }

  async reconcile(run: Run) {
    const { draft, approval } = this.approved(run);
    const reservation = this.store.assetAttempt(draft.payload.assetTag);
    if (reservation?.runId !== run.id || reservation.attempt !== approval.attempt) throw new Error('No matching asset submission attempt is reserved.');
    await this.assertTarget();
    for (let pass = 0; pass < 3; pass++) {
      const outcome = await reconcileAsset(this.read, draft.payload, (id, fields) => this.store.observeStoredRecord(run, String(id), fields,
        true, { ...draft.payload, ...assetReadbackRequirements }));
      if (outcome.kind === 'confirmed') {
        this.store.event(run.id, 'fresh-asset-record-verified', { id: outcome.id, assetTag: draft.payload.assetTag, sources: ['asset-tag', 'id'] });
        return String(outcome.id);
      }
      if (outcome.kind !== 'absent' || pass === 2) {
        this.store.event(run.id, 'asset-reconciliation', { outcome: outcome.kind, attempt: approval.attempt });
        throw new Error(`Snipe-IT reconciliation is ${outcome.kind}. The existing attempt remains blocked from repeat Save.`);
      }
      await new Promise(resolve => setTimeout(resolve, 350));
    }
    throw new Error('Snipe-IT submission remains uncertain.');
  }

  async inspectHistoricalRecord(run: Run, recordId: string, approved: Record<string, string>, signal: AbortSignal) {
    if (run.status !== 'verified-record' || run.recordId !== recordId || !/^[1-9]\d{0,14}$/.test(recordId) ||
      run.approval?.company !== assetCatalog.company.name) throw new Error('A verified asset in the qualified company is required.');
    await this.assertTarget(signal);
    const fields = await inspectAsset(path => this.read(path, signal), Number(recordId));
    if (fields.assetTag !== approved.assetTag) throw new Error('The stored ID no longer has the qualified asset tag.');
    return { recordId, values: canonicalFields(fields), normalizedApproved: { ...approved, ...assetReadbackRequirements },
      complete: true, at: new Date().toISOString() };
  }
}
