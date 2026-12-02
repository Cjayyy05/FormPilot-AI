import type { Page } from 'playwright';
import type { WorkflowDraft } from './authoring-model.ts';
import type { ByoaRegistry, ByoaSessionManager, LiveByoaSession } from './byoa-registry.ts';
import {
  CONTRACT_SCHEMA_VERSION,
  SEMANTIC_POLICY_VERSION,
  type ByoaContextualForm,
  type ByoaControlSpec,
  type ByoaWorkflowConfig,
  type SemanticFieldContract,
} from './contracts.ts';
import { captureFieldEvidence, primaryObservedLabel } from './semantic-evidence.ts';
import type { WorkflowLibrary } from './workflow-library.ts';
import type { Action, InputField } from './workflows.ts';
import { fatalBlockedEvents, matchPathPattern } from './byoa-network.ts';
import { performContextStep, requireContextualForm } from './byoa-context.ts';

export type ByoaCapturedEvent = {
  index: number;
  kind: 'open' | 'input' | 'select' | 'checkbox' | 'disclose' | 'parent' | 'dialog' | 'blocked-submit' | 'unsupported';
  pageId: string;
  selector?: string;
  controlKey?: string;
  label?: string;
  controlType?: ByoaControlSpec['controlType'];
  id?: string;
  name?: string;
  value?: string;
  checked?: boolean;
  options?: { value: string; label: string }[];
  reason?: string;
};

export type ByoaRecordingStatus = {
  state: 'idle' | 'recording' | 'paused' | 'finishing' | 'cancelled';
  profileId?: string;
  workflowName?: string;
  events: Omit<ByoaCapturedEvent, 'value'>[];
  proposedSubmit?: { selector: string; actionName: string; method: string; path: string };
  message?: string;
};

type ActiveCapture = {
  profileId: string;
  profileRevision: number;
  workflowName: string;
  recordType: string;
  startPageId: string;
  startPath: string;
  formSelector: string;
  contextualForm?: ByoaContextualForm;
  fields: InputField[];
  sample: Record<string, string>;
  session: LiveByoaSession;
  state: ByoaRecordingStatus['state'];
  events: ByoaCapturedEvent[];
  capturedSemantics: Map<string, SemanticFieldContract>;
  proposedSubmit?: { selector: string; actionName: string; method: string; path: string };
  beforeFrame?: Buffer;
  nextIndex: number;
  message?: string;
  mergeInto?: { workflowId: string; revision: number };
};

const PRIVATE_CONTROL_SELECTOR =
  'input[type=password], input[type=hidden], input[type=file], [data-secret], [autocomplete*=password], [autocomplete=one-time-code]';

function sanitizeKey(raw: string, fallbackIndex: number): string {
  const clean = raw
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((part, idx) => (idx === 0 ? part.toLowerCase() : part[0]!.toUpperCase() + part.slice(1).toLowerCase()))
    .join('')
    .replace(/^[^A-Za-z]+/, '')
    .slice(0, 36);
  return clean || `field${fallbackIndex}`;
}

/**
 * Generalized no-code DOM recorder for ANY registered BYOA application profile.
 * - Requires an already manually authenticated session (disabled during sign-in).
 * - Captures text/textarea, native <select>, native checkbox, safe disclosures,
 *   and field-local semantic evidence without any target-specific selectors.
 * - Blocks and records the proposed consequential submit action without forwarding it!
 * - Never records passwords, hidden fields, file inputs, raw keystrokes, or unmasked values.
 */
export class ByoaRecorder {
  private capture?: ActiveCapture;
  private readonly registry: ByoaRegistry;
  private readonly sessions: ByoaSessionManager;
  private readonly library: WorkflowLibrary;

  constructor(registry: ByoaRegistry, sessions: ByoaSessionManager, library: WorkflowLibrary) {
    this.registry = registry;
    this.sessions = sessions;
    this.library = library;
  }

  status(): ByoaRecordingStatus {
    const c = this.capture;
    if (!c) return { state: 'idle', events: [] };
    return {
      state: c.state,
      profileId: c.profileId,
      workflowName: c.workflowName,
      events: c.events.map(({ value: _v, ...rest }) => rest),
      proposedSubmit: c.proposedSubmit,
      message: c.message,
    };
  }

  async start(params: {
    profileId: string;
    name: string;
    recordType: string;
    startPageId: string;
    startPath: string;
    formSelector?: string;
    contextualForm?: ByoaContextualForm;
    fields: InputField[];
    sample: Record<string, string>;
    mergeInto?: { workflowId: string; revision: number };
  }): Promise<ByoaRecordingStatus> {
    if (this.capture && ['recording', 'paused', 'finishing'].includes(this.capture.state)) {
      throw new Error('A BYOA recording session is already active.');
    }
    const profile = this.registry.get(params.profileId);
    if (profile.revokedAt) throw new Error('Cannot record against a revoked application profile.');

    const session = this.sessions.getLiveSession(profile.id, 'operator');
    if (!session || session.identity.status !== 'authenticated') {
      throw new Error(`Authenticate manually as operator on "${profile.displayName}" before starting BYOA recording.`);
    }
    await this.sessions.verifySessionMarkers(session, profile);
    const startPage = profile.pageLandmarks.find(landmark => landmark.pageId === params.startPageId);
    const starting = new URL(params.startPath, profile.origins[0]);
    if (!startPage || starting.origin !== new URL(profile.origins[0]!).origin ||
      !matchPathPattern(starting.pathname, startPage.pathPattern) || starting.hash) {
      throw new Error('Recording must start on a registered application page.');
    }

    session.guard.setMode('recording');
    session.guard.resetBlocked();
    const { page } = session;
    const response = await page.goto(starting.href, { waitUntil: 'domcontentloaded' });
    if (!response?.ok() || page.url() !== starting.href) throw new Error('The registered recording page did not open.');
    const context = params.contextualForm;
    const contextualSelector = context ? `${context.dialogSelector} form` : undefined;
    const formSelector = contextualSelector ?? params.formSelector ?? startPage.formSelector ?? await page.evaluate(() => {
      const forms = [...document.forms].filter(form => form.getClientRects().length &&
        form.querySelector('input:not([type=hidden]):not([type=password]), select, textarea'));
      if (forms.length !== 1) return undefined;
      const form = forms[0]!;
      if (form.id) return `form#${CSS.escape(form.id)}`;
      if (form.getAttribute('name')) return `form[name=${CSS.escape(form.getAttribute('name')!)}]`;
      return document.forms.length === 1 ? 'form' : undefined;
    });
    if (!formSelector || (!context && await page.locator(formSelector).count() !== 1)) {
      throw new Error('The starting page needs one identifiable business form.');
    }

    const beforeFrame = await this.captureMaskedScreenshot(page, formSelector);
    const events: ByoaCapturedEvent[] = [{ index: 1, kind: 'open', pageId: params.startPageId }];
    let actionPath: string | undefined;
    if (context) {
      const boundaries = profile.allowedRoutes.filter(route => route.requestClass === 'consequential-write' &&
        (route.purpose === 'operator' || route.purpose === 'both') && route.methods.includes('POST'));
      if (boundaries.length !== 1 || boundaries[0]!.pathPattern.includes('*')) throw new Error('Declare one exact held POST route before recording.');
      actionPath = boundaries[0]!.pathPattern;
      for (const phase of ['parent', 'dialog'] as const) {
        await performContextStep(page, session.guard, context, phase, starting.href, formSelector);
        events.push({ index: events.length + 1, kind: phase, pageId: params.startPageId,
          label: phase === 'parent' ? `Select parent ${context.parent.target.text}` : `Open dialog ${context.dialog.after.text}` });
      }
    }
    const active: ActiveCapture = {
      profileId: profile.id,
      profileRevision: profile.revision,
      workflowName: params.name,
      recordType: params.recordType,
      startPageId: params.startPageId,
      startPath: params.startPath,
      formSelector,
      contextualForm: context,
      fields: params.fields,
      sample: params.sample,
      session,
      state: 'recording',
      events,
      capturedSemantics: new Map(),
      nextIndex: events.length,
      beforeFrame,
      ...(params.mergeInto ? { mergeInto: params.mergeInto } : {}),
    };
    this.capture = active;

    // Bind generic DOM event receiver (safe across repeat starts on the same session)
    try {
      await page.exposeBinding('formPilotByoaCapture', async ({ frame }, raw: unknown) => {
        const capture = this.capture;
        if (frame !== page.mainFrame() || capture?.session.page !== page || capture.state !== 'recording') return;
        if (!raw || typeof raw !== 'object') return;
        await this.handleRawEvent(capture, raw as Record<string, unknown>);
      });
    } catch {
      // Binding already exposed on this page from an earlier recording session; update listener cleanly
    }

    await page.evaluate(
      ({ formSelector, privateSelector, modalSubmit }) => {
        const win = window as Window & {
          formPilotByoaCapture?: (e: unknown) => Promise<void>;
          __fpByoaCaptureInstalled?: boolean;
        };
        if (win.__fpByoaCaptureInstalled) return;
        win.__fpByoaCaptureInstalled = true;
        const emit = (payload: unknown) => void win.formPilotByoaCapture?.(payload).catch(() => {});
        const buildSelector = (el: HTMLElement): string => {
          if (el.id) return `#${CSS.escape(el.id)}`;
          const name = el.getAttribute('name');
          if (name) return `${el.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`;
          const dataName = el.getAttribute('data-name');
          if (dataName) return `${el.tagName.toLowerCase()}[data-name="${dataName.replace(/"/g, '\\"')}"]`;
          const fieldName = el.getAttribute('data-fieldname');
          if (fieldName) return `${el.localName}[data-fieldname="${CSS.escape(fieldName)}"]`;
          return el.tagName.toLowerCase();
        };

        document.addEventListener('change', event => {
          const el = event.target;
          if (!(el instanceof HTMLElement)) return;
          const form = document.querySelector(formSelector);
          if (!form?.contains(el)) return;
          if (el.matches(privateSelector) || el.closest(privateSelector)) return;
          const sel = buildSelector(el);
          if (el instanceof HTMLSelectElement) {
            emit({
              kind: 'select',
              selector: sel,
              id: el.id || '',
              name: el.name || el.getAttribute('data-fieldname') || '',
              value: el.value,
              options: Array.from(el.options).map(o => ({ value: o.value, label: (o.textContent ?? '').trim() })),
            });
          } else if (el instanceof HTMLInputElement && el.type === 'checkbox') {
            emit({
              kind: 'checkbox',
              selector: sel,
              id: el.id || '',
              name: el.name || el.getAttribute('data-fieldname') || '',
              checked: el.checked,
              value: el.checked ? 'true' : 'false',
            });
          } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            const type = el instanceof HTMLTextAreaElement ? 'textarea' : (el.type || 'text').toLowerCase();
            if (!['text', 'textarea', 'email', 'tel', 'number', 'date'].includes(type)) {
              emit({ kind: 'unsupported', reason: `Unsupported control type "${type}".` });
              return;
            }
            emit({
              kind: 'input',
              selector: sel,
              id: el.id || '',
              name: el.name || el.getAttribute('data-name') || el.getAttribute('data-fieldname') || '',
              controlType: type,
              value: el.value.trim(),
            });
          }
        }, true);

        document.addEventListener('submit', event => {
          const target = event.target;
          if (!(target instanceof HTMLFormElement)) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          const submitBtn = target.querySelector('button[type=submit], input[type=submit]');
          const sel = submitBtn instanceof HTMLElement ? buildSelector(submitBtn) : 'button[type=submit], input[type=submit]';
          emit({
            kind: 'blocked-submit',
            selector: sel,
            actionName: (submitBtn?.textContent || (submitBtn as HTMLInputElement | null)?.value || 'Submit').trim(),
            method: (target.method || 'POST').toUpperCase(),
            path: new URL(target.action || window.location.href, window.location.href).pathname,
          });
        }, true);

        document.addEventListener('click', event => {
          const target = event.target;
          if (!(target instanceof Element)) return;
          const form = document.querySelector(formSelector);
          if (modalSubmit) {
            const modal = document.querySelector(modalSubmit.dialog);
            const trigger = target.closest(modalSubmit.selector);
            if (trigger && modal?.contains(trigger)) {
              event.preventDefault();
              event.stopImmediatePropagation();
              if (document.querySelectorAll(modalSubmit.selector).length === 1) {
                emit({ kind:'blocked-submit', selector:modalSubmit.selector, actionName:trigger.textContent?.trim(),
                  method:'POST', path:modalSubmit.path });
              }
              return;
            }
          }
          if (!form?.contains(target)) return;
          const submitBtn = target.closest('button[type=submit], input[type=submit]');
          if (submitBtn instanceof HTMLElement) {
            event.preventDefault();
            event.stopImmediatePropagation();
            const parentForm = submitBtn.closest('form');
            emit({
              kind: 'blocked-submit',
              selector: buildSelector(submitBtn),
              actionName: (submitBtn.textContent || (submitBtn as HTMLInputElement).value || 'Submit').trim(),
              method: (parentForm?.method || 'POST').toUpperCase(),
              path: new URL(parentForm?.action || window.location.href, window.location.href).pathname,
            });
            return;
          }
          const disclosure = target.closest('summary, button[aria-expanded]');
          if (disclosure instanceof HTMLElement) {
            emit({
              kind: 'disclose',
              selector: buildSelector(disclosure),
              label: (disclosure.textContent ?? 'Toggle section').trim().slice(0, 80),
            });
          }
        }, true);
      },
      { formSelector, privateSelector: PRIVATE_CONTROL_SELECTOR, modalSubmit: context ? {
        dialog: context.dialogSelector, selector: context.submitSelector, path: actionPath,
      } : undefined },
    );

    return this.status();
  }

  private async handleRawEvent(active: ActiveCapture, raw: Record<string, unknown>): Promise<void> {
    const kind = String(raw.kind ?? '');
    if (kind === 'blocked-submit') {
      active.proposedSubmit = {
        selector: String(raw.selector ?? 'button[type=submit]'),
        actionName: String(raw.actionName ?? 'Submit'),
        method: String(raw.method ?? 'POST'),
        path: String(raw.path ?? active.startPath),
      };
      active.events.push({
        index: ++active.nextIndex,
        kind: 'blocked-submit',
        pageId: active.startPageId,
        selector: active.proposedSubmit.selector,
        label: `Proposed submit "${active.proposedSubmit.actionName}" held (not forwarded)`,
      });
      return;
    }
    if (kind === 'unsupported') {
      active.events.push({
        index: ++active.nextIndex,
        kind: 'unsupported',
        pageId: active.startPageId,
        reason: String(raw.reason ?? 'Unsupported control interaction.'),
      });
      return;
    }
    if (kind === 'disclose') {
      active.events.push({
        index: ++active.nextIndex,
        kind: 'disclose',
        pageId: active.startPageId,
        selector: String(raw.selector ?? ''),
        label: String(raw.label ?? 'Disclosure'),
      });
      return;
    }
    if (!['input', 'select', 'checkbox'].includes(kind)) return;

    if (active.contextualForm) {
      await requireContextualForm(active.session.page, active.contextualForm, active.formSelector,
        new URL(active.startPath, active.session.profile.origins[0]).href);
    }

    const selector = String(raw.selector ?? '');
    const controlType: ByoaControlSpec['controlType'] =
      kind === 'select'
        ? 'select'
        : kind === 'checkbox'
          ? 'checkbox'
          : (String(raw.controlType ?? 'text') as ByoaControlSpec['controlType']);

    // Capture live field-local semantic evidence immediately!
    let observedLabel = String(raw.name || raw.id || selector);
    const loc = active.session.page.locator(active.formSelector).locator(selector);
    const handle = await loc.count() === 1 ? await loc.elementHandle().catch(() => null) : null;
    let semanticContract: SemanticFieldContract | undefined;
    if (handle) {
      const ev = await captureFieldEvidence(handle, Object.values(active.sample), active.session.page);
      const primary = primaryObservedLabel(ev);
      if (primary) observedLabel = primary;
      const key = sanitizeKey(String(raw.name || raw.id || primary || selector), active.nextIndex);
      semanticContract = {
        fieldKey: key,
        businessName: primary || observedLabel,
        meaning: `Recorded field "${primary || observedLabel}" on ${active.recordType}.`,
        expectedRole:
          controlType === 'select'
            ? 'combobox'
            : controlType === 'checkbox'
              ? 'checkbox'
              : controlType === 'textarea'
                ? 'textarea'
                : controlType === 'date'
                  ? 'date'
                  : controlType === 'number'
                    ? 'spinbutton'
                    : 'textbox',
        expectedControlType: controlType,
        bindingKind: 'document',
        authorizedAliases: [],
        ...(ev.detectedCurrencies[0] && !ev.detectedCurrencies[0].ambiguous
          ? { currency: { code: ev.detectedCurrencies[0].value, precision: 2 } }
          : {}),
        ...(ev.detectedUnits[0]
          ? { unit: { code: ev.detectedUnits[0].value, dimension: ev.detectedUnits[0].dimension } }
          : {}),
        ...(ev.groupLegend ? { groupContext: { allowedGroups: [ev.groupLegend] } } : {}),
        ...(ev.options?.length ? { optionSemantics: ev.options.filter(o => o.label).map(o => ({ value: o.value, label: o.label })) } : {}),
        ...(controlType === 'checkbox'
          ? { checkboxSemantics: { checkedMeaning: `${primary || observedLabel} checked`, uncheckedMeaning: `${primary || observedLabel} unchecked`, requireExplicitState: true } }
          : {}),
        requiredEvidence: ['label'],
      };
      active.capturedSemantics.set(key, semanticContract);
    }

    const controlKey = semanticContract?.fieldKey ?? sanitizeKey(String(raw.name || raw.id || selector), active.nextIndex);
    // Replace prior edit on same control so final value wins cleanly
    const priorIdx = active.events.findIndex(e => e.controlKey === controlKey);
    if (priorIdx >= 0) active.events.splice(priorIdx, 1);

    active.events.push({
      index: ++active.nextIndex,
      kind: kind as 'input' | 'select' | 'checkbox',
      pageId: active.startPageId,
      selector,
      controlKey,
      label: observedLabel,
      controlType,
      id: raw.id ? String(raw.id) : undefined,
      name: raw.name ? String(raw.name) : undefined,
      value: raw.value !== undefined ? String(raw.value) : undefined,
      checked: typeof raw.checked === 'boolean' ? raw.checked : undefined,
      options: Array.isArray(raw.options) ? (raw.options as { value: string; label: string }[]) : undefined,
    });
  }

  async command(cmd: 'pause' | 'resume' | 'stop' | 'cancel') {
    const active = this.capture;
    if (!active) throw new Error('Start a BYOA recording session first.');
    if (cmd === 'pause' && active.state === 'recording') {
      active.state = 'paused';
      return { status: this.status() };
    }
    if (cmd === 'resume' && active.state === 'paused') {
      active.state = 'recording';
      return { status: this.status() };
    }
    if (cmd === 'cancel') {
      this.capture = undefined;
      return { status: { state: 'cancelled' as const, events: [], message: 'BYOA recording cancelled.' } };
    }
    if (cmd === 'stop' && ['recording', 'paused'].includes(active.state)) {
      if (active.contextualForm && (!active.proposedSubmit || fatalBlockedEvents(active.session.guard.blockedEvents).length)) {
        throw new Error('Record the reviewed create control with no unexpected network side effects before finishing.');
      }
      active.state = 'finishing';
      const afterFrame = await this.captureMaskedScreenshot(active.session.page, active.formSelector).catch(() => undefined);
      const draft = this.compileDraft(active);
      const unsupportedEvents = active.events
        .filter(e => e.kind === 'unsupported')
        .map(e => ({ kind: 'unsupported' as const, index: e.index, screen: 'asset-create' as const, frame: 'main' as const, reason: e.reason ?? 'Unsupported control interaction.' }));
      const recEvidence = { events: unsupportedEvents, frames: ['before', 'after'] as ('before' | 'after')[] };
      let entry;
      if (active.mergeInto) {
        const existing = this.library.editable(active.mergeInto.workflowId, active.mergeInto.revision);
        const prior = existing.draft ?? existing.published;
        const merged: WorkflowDraft = {
          ...draft,
          ...(prior?.extraction ? { extraction: prior.extraction } : {}),
          ...(prior?.verificationContract && !draft.verificationContract ? { verificationContract: prior.verificationContract } : {}),
        };
        entry = this.library.saveRecording(active.mergeInto.workflowId, active.mergeInto.revision, merged, {
          evidence: recEvidence,
          frames: { before: active.beforeFrame, after: afterFrame },
        });
      } else {
        entry = this.library.create(draft, {
          evidence: recEvidence,
          frames: { before: active.beforeFrame, after: afterFrame },
        });
      }
      this.capture = undefined;
      return { status: this.status(), entry };
    }
    throw new Error('Action unavailable in current BYOA recording state.');
  }

  private compileDraft(active: ActiveCapture): WorkflowDraft {
    const controls: ByoaControlSpec[] = [];
    const actions: Action[] = [{ op: 'open', screen: active.startPageId, recordedAt: 1 }];
    const disclosures: NonNullable<ByoaWorkflowConfig['disclosures']> = [];
    const semanticFields: SemanticFieldContract[] = [];

    for (const ev of active.events) {
      if (ev.kind === 'parent' || ev.kind === 'dialog') {
        actions.push({ op: 'disclose', screen: `context-${ev.kind}`, label: ev.label, recordedAt: ev.index });
        continue;
      }
      if (ev.kind === 'disclose' && ev.selector) {
        const id = `disc-${ev.index}`;
        disclosures.push({ id, label: ev.label ?? 'Toggle', pageId: ev.pageId, selector: ev.selector });
        actions.push({ op: 'disclose', screen: id, label: ev.label, recordedAt: ev.index });
        continue;
      }
      if (!['input', 'select', 'checkbox'].includes(ev.kind) || !ev.controlKey || !ev.selector) continue;
      controls.push({
        key: ev.controlKey,
        label: ev.label ?? ev.controlKey,
        controlType: ev.controlType ?? 'text',
        selector: ev.selector,
        pageId: ev.pageId,
        ...(ev.id ? { ids: [ev.id] } : {}),
        ...(ev.name ? { names: [ev.name] } : {}),
        ...(ev.options ? { options: ev.options.filter(option => option.label.trim() !== '').slice(0, 30) } : {}),
      });
      const sem = active.capturedSemantics.get(ev.controlKey);
      if (sem) semanticFields.push(sem);

      const matchedInputs = active.fields
        .filter(f => Object.hasOwn(active.sample, f.key) && active.sample[f.key]!.trim().toLowerCase() === (ev.value ?? '').trim().toLowerCase())
        .map(f => f.key);
      const op: 'fill' | 'choose' | 'check' | 'uncheck' =
        ev.kind === 'select'
          ? 'choose'
          : ev.kind === 'checkbox'
            ? (ev.checked ? 'check' : 'uncheck')
            : 'fill';
      const value =
        active.fields.length === 0
          ? { input: ev.controlKey }
          : matchedInputs.length === 1
          ? { input: matchedInputs[0]! }
          : ev.kind === 'checkbox' || ev.kind === 'select'
            ? { fixed: ev.value ?? '' }
            : { input: '' };
      actions.push({
        op,
        control: ev.controlKey,
        value,
        label: ev.label,
        recordedAt: ev.index,
        ...('input' in value && !value.input ? { review: { candidates: matchedInputs } } : {}),
      });
    }

    actions.push({ op: 'verify', screen: active.startPageId });
    actions.push({ op: 'approval', screen: active.startPageId });

    const byoaConfig: ByoaWorkflowConfig = {
      recordType: active.recordType,
      startPageId: active.startPageId,
      startPath: active.startPath,
      formSelector: active.formSelector,
      controls,
      ...(disclosures.length ? { disclosures } : {}),
      ...(active.contextualForm ? { contextualForm: active.contextualForm } : {}),
    };

    const payloadMappings: Record<string, string> = {};
    for (const c of controls) {
      if (c.names?.[0]) payloadMappings[c.names[0]] = c.key;
    }

    return {
      name: active.workflowName,
      target: 'byoa',
      applicationProfileId: active.profileId,
      applicationProfileRevision: active.profileRevision,
      fields: active.fields.length ? active.fields : controls.map(c => ({
        key: c.key,
        label: c.label,
        type: c.controlType === 'select' ? 'choice' : c.controlType === 'checkbox' ? 'boolean' : c.controlType === 'date' ? 'date' : c.controlType === 'number' ? 'decimal' : 'text',
        required: true,
        ...(c.options?.length ? { options: c.options.filter(o => o.label).map(o => o.label) } : {}),
      })),
      actions,
      byoaConfig,
      semanticPolicy: {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        policyVersion: SEMANTIC_POLICY_VERSION,
        enabled: true,
        fields: semanticFields,
      },
      ...(active.proposedSubmit
        ? {
            verificationContract: {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              mode: 'preparation-only',
              businessKeyFields: [controls[0]?.key ?? active.fields[0]?.key ?? 'id'],
              preparedEvidenceMode: 'held-request',
              consequentialBoundary: {
                actionName: active.proposedSubmit.actionName,
                triggerSelector: active.proposedSubmit.selector,
                expectedMethod: active.proposedSubmit.method === 'PUT' ? 'PUT' : 'POST',
                expectedPathPattern: active.proposedSubmit.path,
                payloadFormat: 'form-urlencoded',
                fieldMappings: payloadMappings,
                allowExtraFields: false,
                allowRedirectsOnWrite: true,
              },
            },
          }
        : {}),
    };
  }

  private async captureMaskedScreenshot(page: Page, formSelector: string): Promise<Buffer> {
    const loc = page.locator(formSelector).first();
    const target = (await loc.count()) === 1 ? loc : page.locator('body');
    return target.screenshot({
      timeout: 5_000,
      mask: [page.locator('input, textarea, select')],
      maskColor: '#CCD6E3',
    });
  }
}
