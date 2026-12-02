import type { Browser, BrowserContext, Page } from 'playwright';
import { performance } from 'node:perf_hooks';
import { openBrowser } from '../../prototype/browser.ts';
import { assertCurrent, capture, compatible, normalizeLabel } from '../../prototype/candidates.ts';
import type { Candidate, Snapshot } from '../../prototype/candidates.ts';
import type { Field } from '../../prototype/fixtures.ts';
import { recoveryInput, validateProposal } from '../../prototype/recovery.ts';
import { distractors, idPattern, signApproval } from './browser-contract.ts';
import { digest, eqInvoice, fieldsFromInvoice, invoiceKeys, moneyMinor, validateEditor } from './invoice.ts';
import type { Editor, Invoice } from './invoice.ts';
import { legacyApplicationProfile, semanticPolicyHash } from './contracts.ts';
import type { PreparedFieldEvidenceRecord } from './contracts.ts';
import type { ObservedFieldEvidence } from './semantic-evidence.ts';
import { captureFieldEvidence } from './semantic-evidence.ts';
import { SemanticGuardSession } from './semantic-guard.ts';
import type { SemanticStore } from './semantic-store.ts';
import type { Draft, Mapping, Run, StoredMapping } from './store.ts';
import { RunStore } from './store.ts';
import type { Adviser } from './gemini.ts';
import { executeActions, invoiceScreens, invoiceWorkflow } from './workflows.ts';
import { canonicalFields } from './investigation-provenance.ts';
import type { InvoiceScreen as Step } from './workflows.ts';

type Control = Field | 'currency';
const locatorRules: Record<Control, { labels: string[]; stable: string }> = {
  supplier: { labels: ['Supplier name', 'Supplier', 'Vendor name', 'Vendor'], stable: 'supplier-name' },
  invoiceNumber: { labels: ['Invoice number', 'Invoice no', 'Invoice reference', 'Invoice ID'], stable: 'invoice-number' },
  invoiceDate: { labels: ['Invoice date', 'Invoice issue date', 'Date of invoice', 'Issued on'], stable: 'invoice-date' },
  total: { labels: ['Total amount', 'Invoice total', 'Grand total', 'Amount due', 'Amount payable'], stable: 'invoice-total' },
  currency: { labels: ['Currency', 'Currency code', 'Invoice currency'], stable: 'invoice-currency' },
};
const contextNames: Record<Step, string[]> = { supplier: ['invoice details', 'vendor details', 'supplier details'], financial: ['amounts and currency', 'amounts', 'totals'] };
const qualified = (text: string, field: Control) => normalizeLabel(field === 'total' ? text.replace(/\s*\((?:MYR|USD|EUR|SGD|GBP)\)\s*$/iu, '') : text);
const accepts = (field: Control, candidate: Candidate) => field === 'currency' ? candidate.evidence.type === 'text' : compatible(field, candidate);
const facts = (candidate: Candidate) => {
  const { name, label, section, help, type, role } = candidate.evidence;
  return { name, label, section, help, type, role };
};
const sensibleId = /^[a-z][a-z0-9-]{0,70}$/;
const draftRoute = (id: string, action: string) => `/drafts/${id}/${action}`;
const ownDraft = /^\/drafts\/([a-z0-9-]+)\/(supplier|financial|review)$/;
const cleanError = (error: unknown) => error instanceof Error ? error.message.split('\n')[0].slice(0, 250) : 'Unexpected browser failure.';
const redactInvoice = ({ supplier, invoiceNumber, invoiceDate, total }: Editor) => ({ supplier, invoiceNumber, invoiceDate, total });

class PageSession {
  page: Page;
  context: BrowserContext;
  origin: string;
  rejected = '';
  route: { path: string; method: 'GET' | 'POST'; redirect?: string | RegExp; grant?: string } | undefined;
  constructor(context: BrowserContext, page: Page, origin: string) { this.page = page; this.context = context; this.origin = origin; }

  async guard() {
    await this.context.route('**/*', async route => {
      const request = route.request();
      const actual = new URL(request.url());
      const intended = this.route;
      if (!this.rejected && intended && actual.origin === this.origin && !actual.search && !actual.hash &&
        request.isNavigationRequest() && actual.pathname === intended.path && request.method() === intended.method) {
        const headers = request.headers();
        if (intended.grant) headers['x-formpilot-approval'] = intended.grant;
        await route.continue({ headers });
        return;
      }
      if (!this.rejected && intended?.redirect && actual.origin === this.origin && request.method() === 'GET' && request.isNavigationRequest() &&
        !actual.search && !actual.hash && this.matches(actual.pathname, intended.redirect)) {
        await route.continue();
        return;
      }
      if (actual.origin !== this.origin || actual.pathname !== '/favicon.ico' || request.isNavigationRequest()) this.rejected ||= 'Unexpected ERP navigation was blocked.';
      await route.abort('blockedbyclient');
    });
    await this.context.routeWebSocket('**/*', socket => { this.rejected ||= 'Unexpected ERP socket.'; void socket.close(); });
    this.context.on('page', page => { this.rejected ||= 'Unexpected ERP popup window.'; void page.close().catch(() => {}); });
    this.page.on('frameattached', () => { this.rejected ||= 'Unexpected ERP frame.'; });
    this.page.on('dialog', dialog => { this.rejected ||= 'Unsupported browser dialog.'; void dialog.dismiss().catch(() => {}); });
    this.page.on('download', download => { this.rejected ||= 'Unexpected download.'; void download.cancel().catch(() => {}); });
    this.page.on('framenavigated', frame => {
      if (frame !== this.page.mainFrame() || frame.url() === 'about:blank') return;
      const current = new URL(frame.url());
      if (!this.route || current.origin !== this.origin || current.search || current.hash ||
        !(current.pathname === this.route.path || (this.route.redirect && this.matches(current.pathname, this.route.redirect)))) {
        this.rejected ||= 'Unexpected ERP redirect.';
      }
    });
  }
  matches(path: string, expected: string | RegExp) { return typeof expected === 'string' ? expected === path : expected.test(path); }
  verify(path: string | RegExp) {
    const current = new URL(this.page.url());
    if (this.rejected || current.origin !== this.origin || current.search || current.hash || !this.matches(current.pathname, path) ||
      this.page.frames().length !== 1 || this.context.pages().length !== 1) throw new Error(this.rejected || 'Unexpected ERP page state.');
    return current.pathname;
  }
  async get(path: string, redirect?: string | RegExp) {
    this.route = { path, method: 'GET', redirect };
    try {
      const response = await this.page.goto(this.origin + path, { waitUntil: 'domcontentloaded' });
      this.verify(redirect ?? path);
      return response?.status() ?? 0;
    } finally { this.route = undefined; }
  }
  async clickForm(caption: string, path: string, redirect: string | RegExp, grant?: string) {
    const button = this.page.getByRole('button', { name: caption, exact: true });
    const valid = await button.evaluate((node, expected) => node instanceof HTMLButtonElement && node.type === 'submit' &&
      !node.hasAttribute('formaction') && node.form?.getAttribute('action') === expected && node.form.method === 'post', path);
    if (!valid) throw new Error('ERP form action differs from the permitted route.');
    this.route = { path, method: 'POST', redirect, grant };
    try {
      const [response] = await Promise.all([this.page.waitForNavigation({ waitUntil: 'domcontentloaded' }), button.click()]);
      const status = response?.status() ?? 0;
      this.verify(status >= 400 ? path : redirect);
      return status;
    } finally { this.route = undefined; }
  }
}

export class PostingRejected extends Error {}

export class ErpAutomation {
  browser: Browser | undefined;
  session: PageSession | undefined;
  origin: string;
  store: RunStore;
  adviser: Adviser;
  key: Buffer;
  semanticStore?: SemanticStore;
  erpPresentation?: (page: Page, step: 'supplier' | 'financial' | 'review') => Promise<void>;
  onFieldWrite?: (info: { field: string; controlId: string; value: string }) => void;
  constructor(
    origin: string,
    store: RunStore,
    adviser: Adviser,
    key: Buffer,
    options?: {
      semanticStore?: SemanticStore;
      erpPresentation?: (page: Page, step: 'supplier' | 'financial' | 'review') => Promise<void>;
      onFieldWrite?: (info: { field: string; controlId: string; value: string }) => void;
    },
  ) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Invalid ERP loopback origin.');
    this.origin = origin; this.store = store; this.adviser = adviser; this.key = key;
    this.semanticStore = options?.semanticStore;
    this.erpPresentation = options?.erpPresentation;
    this.onFieldWrite = options?.onFieldWrite;
  }
  async closeSession() { const prev = this.session; this.session = undefined; await prev?.context.close().catch(() => {}); }
  async close() { await this.closeSession(); await this.browser?.close(); this.browser = undefined; }
  async screenshot(path: string) { if (this.session) await this.session.page.screenshot({ path }); }
  async open() {
    if (!this.browser?.isConnected()) this.browser = await openBrowser();
    const previous = this.session;
    const context = await this.browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    const page = await context.newPage();
    // Keep a headed page open while switching contexts, including on Windows.
    await previous?.context.close().catch(() => {});
    context.setDefaultTimeout(4_000);
    context.setDefaultNavigationTimeout(8_000);
    const session = new PageSession(context, page, this.origin);
    await session.guard();
    this.session = session;
    return session;
  }

  async recommend(run: Run, snapshot: Snapshot, fields: Field[], reserved: Set<Candidate>) {
    if (run.mode !== 'hybrid') throw new Error('Conventional mode escalated after a locator failure.');
    if (this.adviser.paused) throw new Error('Live Gemini is paused. Review the unresolved control.');
    const input = recoveryInput(snapshot, fields);
    this.store.update(run.id, ['automating', 'recovering'], { status: 'recovering' }, 'live-recovery', {
      scope: input.scope, heading: input.heading, requested: input.requested.map(item => item.field), candidates: input.candidates,
    });
    const started = performance.now();
    const response = await this.adviser.recommend(run.id, input);
    try {
      const decision = validateProposal(response, snapshot, fields, reserved);
      this.store.update(run.id, ['recovering'], { status: 'automating' }, 'recovery-validated', { scope: decision.kind, durationMs: Math.round(performance.now() - started),
        targets: decision.kind === 'fields' ? Array.from(decision.mapping, ([field, candidate]) => ({ field, ...facts(candidate) })) : [facts(decision.candidate)] });
      return decision;
    } catch (error) {
      this.store.event(run.id, 'recovery-rejected', { reason: cleanError(error), durationMs: Math.round(performance.now() - started) });
      throw error;
    }
  }

  async dismiss(run: Run, session: PageSession, path: string, expected: Editor) {
    const { page } = session;
    const modal = page.locator('dialog[open]');
    if (!await modal.count()) return;
    if (await modal.count() !== 1 || await modal.getAttribute('data-dialog-kind') !== 'information') throw new Error('Unsupported ERP modal.');
    const draftState = () => page.locator('#invoice-form').evaluate(node => ({ version: node.getAttribute('data-draft-version'),
      inputs: Array.from(node.querySelectorAll('input'), input => input.value) }));
    const before = await draftState();
    const snapshot = await capture(page, 'modal', redactInvoice(expected));
    const known = snapshot.heading === 'Invoice entry notice' && snapshot.candidates.find(candidate => candidate.evidence.name === 'Continue' && candidate.permittedDismissal);
    let candidate: Candidate;
    if (known) candidate = known;
    else {
      this.store.event(run.id, 'conventional-failure', { reason: 'Unrecognized supported modal dismissal' });
      const decision = await this.recommend(run, snapshot, [], new Set());
      if (decision.kind !== 'modal') throw new Error('Invalid modal recommendation.');
      candidate = decision.candidate;
    }
    session.verify(path);
    await assertCurrent(page, snapshot, candidate);
    await candidate.handle.click();
    await modal.waitFor({ state: 'hidden' });
    session.verify(path);
    if (digest(before) !== digest(await draftState())) throw new Error('The modal changed the ERP draft.');
    await page.getByRole('button', { name: 'Review invoice draft', exact: true }).click({ trial: true });
    this.store.event(run.id, 'modal-dismissed', { source: known ? 'conventional' : 'Gemini', draftUnchanged: true });
  }

  async conventional(page: Page, snapshot: Snapshot, field: Control, step: Step, semanticEnabled = false) {
    const rules = locatorRules[field];
    const form = page.locator('#invoice-form');
    const aliases = rules.labels.map(label => qualified(label, field));
    const role = field === 'total' ? 'spinbutton' : 'textbox';
    const options = rules.labels.flatMap(name => [form.getByLabel(name, { exact: true }), form.getByRole(role, { name, exact: true })]);
    const exact = options.reduce((first, next) => first.or(next));
    const exactIds = new Set(await exact.evaluateAll(elements => elements.map(element => element.id)));
    const eligible = snapshot.candidates.filter(candidate => accepts(field, candidate));
    const names = eligible.filter(candidate => exactIds.has(candidate.localId) ||
      [candidate.evidence.name, candidate.evidence.label].some(name => aliases.includes(qualified(name, field))));
    const scoped = names.filter(candidate => contextNames[step].includes(normalizeLabel(candidate.evidence.section)));
    const matches = names.length > 1 && scoped.length === 1 ? scoped : names;
    if (matches.length === 1) return { candidate: matches[0], source: exactIds.has(matches[0].localId) ? 'conventional-locator' : 'deterministic-fallback' };
    if (matches.length === 0 && await form.locator(`#${rules.stable}`).count() === 1) {
      const fixed = eligible.find(candidate => candidate.localId === rules.stable);
      if (fixed && (semanticEnabled || (!fixed.evidence.name && !fixed.evidence.label && contextNames[step].includes(normalizeLabel(fixed.evidence.section))))) {
        return { candidate: fixed, source: 'deterministic-fallback' };
      }
    }
    return { reason: matches.length ? 'Locator was ambiguous' : 'No compatible conventional locator' };
  }

  async resolveFields(run: Run, session: PageSession, id: string, step: Step, expected: Editor, pending: Mapping[], reused: StoredMapping[], semanticGuard?: SemanticGuardSession) {
    const { page } = session;
    const path = draftRoute(id, step);
    session.verify(path);
    if (step === 'financial') await this.dismiss(run, session, path, expected);
    if (this.erpPresentation) await this.erpPresentation(page, step);
    if (await page.locator('#invoice-form input').evaluateAll(elements => elements.some(element => (element as HTMLInputElement).value))) {
      throw new Error('Existing browser values make independent field verification unreliable.');
    }
    const snapshot = await capture(page, 'fields', redactInvoice(expected));
    const scope = `pilot-erp/supplier-invoice/${step}`;
    const fingerprint = digest(snapshot.candidates.map(candidate => ({ locator: candidate.localId, ...facts(candidate) })));
    const stored = run.cache && run.mode === 'hybrid' ? this.store.mappings(scope) : [];
    const selections = new Map<Control, Candidate>();
    const reusedByField = new Map<Control, StoredMapping>();
    const used = new Set<Candidate>();
    const missing: Field[] = [];
    for (const field of invoiceScreens[step].fields) {
      const ordinary = await this.conventional(page, snapshot, field, step, Boolean(semanticGuard?.enabled));
      if (ordinary.candidate && !used.has(ordinary.candidate)) {
        selections.set(field, ordinary.candidate); used.add(ordinary.candidate);
        this.store.event(run.id, ordinary.source!, { step, field, controlId: ordinary.candidate.localId });
        continue;
      }
      this.store.event(run.id, 'conventional-failure', { step, field, reason: ordinary.reason ?? 'Target overlaps another required field' });
      const entry = stored.find(item => item.field === field);
      if (entry) {
        const candidate = snapshot.candidates.find(item => `#${item.localId}` === entry.locator);
        if (candidate && !used.has(candidate) && accepts(field, candidate) && entry.fingerprint === fingerprint &&
          entry.evidence === JSON.stringify(facts(candidate)) && await page.locator(`#invoice-form ${entry.locator}`).count() === 1) {
          await assertCurrent(page, snapshot, candidate);
          selections.set(field, candidate); used.add(candidate); reused.push(entry); reusedByField.set(field, entry);
          this.store.event(run.id, 'mapping-reused', { step, field, scope: entry.scope, version: entry.version, originRun: entry.runId });
          continue;
        }
        this.store.quarantine(run.id, entry, 'Current page fingerprint, semantic evidence, or unique selector no longer matches.');
      }
      if (field === 'currency') throw new Error('Currency control requires review.');
      missing.push(field);
    }
    if (missing.length) {
      if (semanticGuard && !semanticGuard.budget.canRecordRecoveryAttempt()) {
        throw new Error('Shared recovery and semantic assessment request limit reached.');
      }
      semanticGuard?.budget.recordRecoveryAttempt();
      const decision = await this.recommend(run, snapshot, missing, used);
      if (decision.kind !== 'fields') throw new Error('Model did not resolve the required fields.');
      for (const [field, candidate] of decision.mapping) {
        selections.set(field, candidate);
        if (run.cache && sensibleId.test(candidate.localId) && await page.locator(`#invoice-form #${candidate.localId}`).count() === 1) {
          pending.push({ scope, field, locator: `#${candidate.localId}`, evidence: JSON.stringify(facts(candidate)),
            role: candidate.evidence.role, type: candidate.evidence.type, fingerprint });
        }
      }
    }
    // Validate the entire mapping before writing any value on this step.
    for (const candidate of selections.values()) await assertCurrent(page, snapshot, candidate);
    // Stage 5L: Preflight semantic meaning of ALL reachable fields on this step BEFORE the first fill!
    const preflightEvidence = new Map<string, ObservedFieldEvidence>();
    if (semanticGuard?.enabled) {
      for (const [field, candidate] of selections.entries()) {
        const reusedEntry = reusedByField.get(field);
        const ev = await semanticGuard.checkControlBeforeAction({
          pageId: step,
          fieldKey: field,
          actionOp: 'fill',
          handle: candidate.handle,
          expectedValue: expected[field],
          linkedValues: expected,
          phase: 'preflight',
          page,
          onStaleQuarantine: reusedEntry
            ? reason => this.store.quarantine(run.id, reusedEntry, `Semantic drift detected: ${reason}`)
            : undefined,
        });
        if (ev) preflightEvidence.set(field, ev);
      }
    }
    return { selections, snapshot, preflightEvidence, reusedByField };
  }

  async readDraft(session: PageSession, id: string, invoice: Invoice): Promise<Draft> {
    const path = draftRoute(id, 'review');
    session.verify(path);
    const { page } = session;
    const meta = page.locator('#draft-meta');
    const actualId = await meta.getAttribute('data-draft-id');
    const version = Number(await meta.getAttribute('data-version'));
    const hash = await meta.getAttribute('data-hash');
    const actual = await this.businessFields(page);
    const extra = await this.readSlots(page, distractors);
    if (actualId !== id || !Number.isSafeInteger(version) || version < 1 || !actual ||
      !eqInvoice(actual, invoice) || Object.values(extra).some(Boolean) || hash !== digest({ id, version, invoice: fieldsFromInvoice(actual), extra })) {
      throw new Error('ERP canonical draft differs from the reviewed invoice, including missing or unexpected business fields.');
    }
    return { id, version, hash, invoice: actual };
  }
  async readSlots<K extends string>(page: Page, fields: readonly K[]): Promise<Record<K, string>> {
    return Object.fromEntries(await Promise.all(fields.map(async field => {
      const slot = page.locator(`#business-fields [data-business-slot="${field}"]`);
      if (await slot.count() !== 1) throw new Error(`Missing or duplicated ERP business slot ${field}.`);
      return [field, (await slot.innerText()).trim()] as const;
    }))) as Record<K, string>;
  }
  async businessFields(page: Page) { return validateEditor(await this.readSlots(page, invoiceKeys)).invoice; }

  async enter(run: Run) {
    if (!run.invoice || !run.layout) throw new Error('The invoice and ERP layout must be selected.');
    const session = await this.open();
    const expected = fieldsFromInvoice(run.invoice);
    const pending: Mapping[] = [];
    const reused: StoredMapping[] = [];
    const profile = legacyApplicationProfile('simulated-erp');
    const policy = run.authored?.workflow.semanticPolicy;
    const semanticGuard = policy?.enabled && this.semanticStore
      ? new SemanticGuardSession({
          runId: run.id,
          jobId: run.initiation?.jobId,
          appId: profile.id,
          tenant: profile.tenantMarker.expectedTenant,
          workflowId: run.workflowRef?.id ?? invoiceWorkflow.id,
          workflowVersion: run.workflowRef?.version ?? invoiceWorkflow.version,
          policy,
          store: this.store,
          semanticStore: this.semanticStore,
          advise: run.authored?.dryRun ? undefined : this.adviser.assessSemantics,
          adviserSource: this.adviser.paused ? 'paused' : 'injected',
          sensitiveValues: Object.values(expected),
        })
      : undefined;
    let id = '';
    let verifiedDraft: Awaited<ReturnType<ErpAutomation['readDraft']>> | undefined;
    let prepared: { step: Step; fields: Awaited<ReturnType<ErpAutomation['resolveFields']>> } | undefined;
    try {
      await executeActions(run.authored?.workflow.actions ?? invoiceWorkflow.actions, run.authored?.inputs ?? expected, {
        open: async screen => {
          if (screen !== 'supplier' || await session.get(`/entry/${run.layout}/${run.id}`, ownDraft) !== 200) {
            throw new Error('Could not open ERP entry.');
          }
          const path = session.verify(ownDraft);
          id = ownDraft.exec(path)?.[1] ?? '';
          if (!idPattern.test(id) || !path.endsWith('/supplier')) throw new Error('Unexpected ERP draft identity.');
          this.store.event(run.id, 'erp-navigation', { step: screen, draftId: id });
        },
        prepare: async screen => {
          if (!id || (screen !== 'supplier' && screen !== 'financial')) throw new Error('Unsupported invoice screen.');
          prepared = { step: screen, fields: await this.resolveFields(run, session, id, screen, expected, pending, reused, semanticGuard) };
        },
        field: async (control, operation) => {
          const step = prepared?.step;
          const fields = prepared?.fields;
          const candidate = fields?.selections.get(control as Control);
          if (!step || !fields || !candidate || operation !== 'fill') throw new Error('Unqualified invoice control.');
          session.verify(draftRoute(id, step));
          await assertCurrent(session.page, fields.snapshot, candidate);
          let preEvidence = fields.preflightEvidence.get(control);
          if (semanticGuard?.enabled) {
            preEvidence = await semanticGuard.checkControlBeforeAction({
              pageId: step,
              fieldKey: control,
              actionOp: 'fill',
              handle: candidate.handle,
              expectedValue: expected[control as Control],
              linkedValues: expected,
              phase: 'pre-action',
              page: session.page,
            });
          }
          return {
            write: async value => {
              this.onFieldWrite?.({ field: control, controlId: candidate.localId, value });
              await candidate.handle.fill(value);
              if (semanticGuard?.enabled) {
                await semanticGuard.verifyAfterAction({
                  pageId: step,
                  fieldKey: control,
                  actionOp: 'fill',
                  handle: candidate.handle,
                  preEvidence,
                  expectedValue: value,
                  linkedValues: expected,
                  page: session.page,
                });
              }
            },
            read: () => candidate.handle.inputValue(),
            normalize: run.authored ? () => expected[control as Control] : undefined,
            matches: (actual, value) => control === 'total' ? moneyMinor(actual) === moneyMinor(value) : actual === value,
            report: matches => {
              this.store.event(run.id, 'browser-write', { step, field: control, controlId: candidate.localId, matches });
              const mapping = fields.reusedByField.get(control as Control);
              if (matches && mapping) this.store.event(run.id, 'mapping-applied', {
                field: mapping.field, scope: mapping.scope, version: mapping.version,
              });
            },
          };
        },
        advance: async screen => {
          if (!prepared || prepared.step !== screen) throw new Error('Invoice screen was not prepared.');
          const { step, fields } = prepared;
          const { caption, next } = invoiceScreens[step];
          this.store.event(run.id, 'browser-readback', { step, fields: [...fields.selections.keys()] });
          if (await session.clickForm(caption, draftRoute(id, step), draftRoute(id, next)) !== 200) {
            throw new Error('ERP did not accept the current form step.');
          }
          this.store.event(run.id, 'erp-navigation', { step: next });
          prepared = undefined;
        },
        verify: async screen => {
          if (screen !== 'review' || prepared || !id || !run.invoice) throw new Error('Invoice review is unavailable.');
          if (this.erpPresentation) await this.erpPresentation(session.page, 'review');
          verifiedDraft = await this.readDraft(session, id, run.invoice);
        },
        approval: async screen => {
          if (screen !== 'review' || !verifiedDraft) throw new Error('Invoice approval requires a verified review.');
        },
      });
      const draft = verifiedDraft ?? await this.readDraft(session, id, run.invoice);
      this.store.event(run.id, 'canonical-verified', { draftId: id, version: draft.version, hash: draft.hash });
      const semanticEvidence: PreparedFieldEvidenceRecord[] | undefined = semanticGuard?.enabled
        ? semanticGuard.exportFieldEvidence()
        : undefined;
      if (semanticGuard?.enabled && !run.authored?.dryRun) {
        semanticGuard.commitVerifiedAttestations();
      }
      return {
        draft,
        pending,
        ...(semanticEvidence ? { semanticEvidence, semanticPolicyHash: semanticPolicyHash(policy!) } : {}),
      };
    } catch (error) {
      for (const entry of reused) this.store.quarantine(run.id, entry, 'This run did not independently verify the mapped draft.');
      throw error;
    }
  }

  private async readRecordValues(session: PageSession, recordId: string, run: Run) {
    if (!idPattern.test(recordId) || !run.draft || !run.approval) throw new Error('No valid approved record identity.');
    if (await session.get(`/records/${recordId}`) !== 200) throw new Error('A fresh ERP view did not contain the expected record.');
    const meta = session.page.locator('#record-meta');
    const actual = await this.businessFields(session.page);
    if (await meta.getAttribute('data-record-id') !== recordId || await meta.getAttribute('data-attempt') !== run.approval.attempt ||
      await meta.getAttribute('data-draft-id') !== run.draft.id || !actual) throw new Error('The ERP record identity or fields could not be verified.');
    return actual;
  }

  async inspectHistoricalRecord(run: Run, recordId: string, _approved: Record<string, string>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (run.status !== 'verified-record' || run.recordId !== recordId) throw new Error('A verified ERP record ID is required.');
    const browser = await openBrowser();
    try {
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
      context.setDefaultTimeout(4_000);
      context.setDefaultNavigationTimeout(8_000);
      const session = new PageSession(context, await context.newPage(), this.origin);
      await session.guard();
      const actual = await this.readRecordValues(session, recordId, run);
      signal.throwIfAborted();
      return { recordId, complete: true, values: canonicalFields(actual), at: new Date().toISOString() };
    } finally { await browser.close(); }
  }

  async readRecord(session: PageSession, recordId: string, run: Run) {
    let actual: Invoice;
    try { actual = await this.readRecordValues(session, recordId, run); }
    catch (error) { this.store.observeStoredRecord(run, recordId); throw error; }
    this.store.observeStoredRecord(run, recordId, actual);
    if (!run.draft || !eqInvoice(actual, run.draft.invoice)) {
      this.store.event(run.id, 'record-verification-failed', { recordId, actual });
      throw new Error('Stored ERP record differs from the approved business fields or attempt.');
    }
    this.store.event(run.id, 'fresh-record-verified', { recordId, fields: actual });
    return recordId;
  }
  async reconcile(run: Run) {
    if (!run.draft || !run.approval) throw new Error('No durable submission attempt to reconcile.');
    const session = await this.open();
    const path = draftRoute(run.draft.id, `attempts/${run.approval.attempt}`);
    const found = await session.get(path);
    this.store.event(run.id, 'attempt-lookup', { status: found, attempt: run.approval.attempt });
    if (found !== 200) throw new Error('No stored ERP record could be reconciled. Manual review is required before any new posting.');
    const link = await session.page.locator('#attempt-record').getAttribute('href');
    const id = /^\/records\/([a-z0-9-]+)$/.exec(link ?? '')?.[1];
    if (!id) throw new Error('ERP attempt lookup did not identify a permitted record.');
    return this.readRecord(session, id, run);
  }
  async post(approved: Run, begin: () => Run) {
    if (!approved.draft || !approved.approval) throw new PostingRejected('The verified draft and employee approval are required.');
    const session = await this.open();
    const draft = approved.draft;
    try {
      if (await session.get(draftRoute(draft.id, 'review')) !== 200) throw new Error('Could not reopen the ERP draft.');
      if (this.erpPresentation) await this.erpPresentation(session.page, 'review');
      const current = await this.readDraft(session, draft.id, draft.invoice);
      if (current.version !== draft.version || current.hash !== draft.hash) throw new Error('ERP draft was changed after verification.');
      // Stage 5L: Pre-submission semantic revalidation on review surface
      if (approved.authored?.workflow.semanticPolicy?.enabled && this.semanticStore) {
        const policy = approved.authored.workflow.semanticPolicy;
        if (approved.semanticPolicyHash && approved.semanticPolicyHash !== semanticPolicyHash(policy)) {
          throw new Error('Semantic policy hash changed since preparation. Re-prepare and review.');
        }
        const reviewAlerts = await session.page.locator('#business-fields [data-semantic-drift], #business-fields dt, #business-fields th').allInnerTexts().catch(() => []);
        const combinedReviewText = reviewAlerts.join(' ');
        const totalContract = policy.fields.find(f => f.fieldKey === 'total');
        if (totalContract?.currency) {
          const expectedCurrency = draft.invoice.currency.toUpperCase();
          const otherCurrencies = ['MYR', 'USD', 'EUR', 'SGD', 'GBP'].filter(c => c !== expectedCurrency);
          for (const bad of otherCurrencies) {
            if (new RegExp(`\\b${bad}\\b`).test(combinedReviewText)) {
              this.store.event(approved.id, 'pre-submission-semantic-drift', {
                field: 'total',
                expectedCurrency,
                observedCurrency: bad,
              });
              throw new Error(`Pre-submission semantic drift detected: review surface indicates ${bad} instead of ${expectedCurrency}. Approval invalidated.`);
            }
          }
        }
        // Also check any explicit semantic contract labels rendered on review slots
        for (const contract of policy.fields) {
          const slotHandle = await session.page.locator(`#business-fields [data-business-slot="${contract.fieldKey}"]`).elementHandle();
          if (slotHandle) {
            const ev = await captureFieldEvidence(slotHandle, [], session.page);
            if (ev.conflicts.length > 0) {
              this.store.event(approved.id, 'pre-submission-semantic-drift', { field: contract.fieldKey, conflicts: ev.conflicts });
              throw new Error(`Pre-submission semantic conflict detected on ${contract.businessName}. Approval invalidated.`);
            }
          }
        }
      }
    } catch (error) { throw new PostingRejected(cleanError(error)); }
    const run = begin();
    if (run.approval?.attempt !== approved.approval.attempt) throw new Error('Approval changed before posting.');
    const postPath = draftRoute(draft.id, 'post');
    try {
      const status = await session.clickForm('Post invoice', postPath, /^\/records\/[a-z0-9-]+$/, signApproval(this.key, approved.approval));
      if (status === 403 || status === 409) throw new PostingRejected(await session.page.locator('#erp-error').innerText());
      if (status !== 200) throw new Error(`Unexpected posting response (${status}).`);
    } catch (error) {
      if (error instanceof PostingRejected) throw error;
      this.store.event(run.id, 'posting-response-lost', { reason: cleanError(error) });
    }
    // A received receipt and a lost response are both verified from the ERP's independent, read-only attempt view.
    return this.reconcile(run);
  }
}
