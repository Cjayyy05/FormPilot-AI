import type { Browser, Page } from 'playwright';
import { EspoAutomation, LeadSession, leadSelectors } from './espocrm.ts';
import { leadUrl } from './lead-contract.ts';
import { assetForm, readyPath, textIds } from './snipe.ts';
import type { AssetSession, SnipeAutomation } from './snipe.ts';
import { snipeOrigin } from './snipe-contract.ts';
import { assetCatalog } from './workflows.ts';
import type { InputField } from './workflows.ts';
import { authoringTargets } from './authoring-model.ts';
import type { RecordingEvent, RecordingStatus } from './authoring-model.ts';
import { compileRecording } from './authoring-validation.ts';
import type { WorkflowLibrary } from './workflow-library.ts';

const assetControls = Object.fromEntries(authoringTargets['snipe-it'].controls.map(field => [field.key, {
  label: field.label, id: field.type === 'choice' ? assetCatalog[field.key as keyof typeof assetCatalog].control : textIds[field.key as keyof typeof textIds],
  role: field.type === 'choice' ? 'combobox' as const : 'textbox' as const,
}]));
const privateFields = 'input[type=password],input[type=hidden],input[type=file],[data-secret],[autocomplete*=password],[autocomplete=one-time-code]';
const leadControls = Object.fromEntries(authoringTargets.espocrm.controls.map(field => [field.key,
  { label:field.label, id:leadSelectors[field.key as keyof typeof leadSelectors], role:'textbox' as const }]));
type RecordTarget = 'snipe-it' | 'espocrm';
const onScreen = (target:RecordTarget) => ({screen:target==='espocrm' ? 'lead-create' as const : 'asset-create' as const, frame:'main' as const});
const url = snipeOrigin + readyPath;
type RawEvent = RecordingEvent & { value?: string; choiceId?: string };
type Capture = { target: RecordTarget; name: string; fields: InputField[]; sample: Record<string, string>; state: RecordingStatus['state'];
  events: RawEvent[]; next: number; message?: string; browser?: Browser; session?: AssetSession | LeadSession; before?: Buffer; expiry: NodeJS.Timeout;
  mergeInto?: { workflowId: string; revision: number } };

export class BrowserRecorder {
  private capture?: Capture;
  private opening?: Promise<void>;
  private readonly snipe: SnipeAutomation | undefined;
  private readonly library: WorkflowLibrary;
  private readonly observeRecording?: (page: Page) => void;
  private readonly espo?: EspoAutomation;
  constructor(snipe: SnipeAutomation | undefined, library: WorkflowLibrary, observeRecording?: (page: Page) => void, espo?: EspoAutomation) {
    this.espo = espo;
    this.snipe = snipe;
    this.library = library;
    this.observeRecording = observeRecording;
  }

  status(): RecordingStatus {
    const current = this.capture;
    if (!current) return { state: 'idle', events: [] };
    return { state: current.state, message: current.message, events: current.events.map(({ value: _value, choiceId: _choiceId, ...event }) => event) };
  }

  private issue(current: Capture, reason: string) {
    if (current.events.some(event => event.kind === 'unsupported' && event.reason === reason)) return;
    current.events.push({ kind: 'unsupported', index: ++current.next, ...onScreen(current.target), reason });
  }

  private async end(current: Capture, state: 'cancelled' | 'interrupted', message?: string) {
    current.state = state;
    current.message = message;
    current.events = [];
    current.sample = {};
    current.before = undefined;
    clearTimeout(current.expiry);
    await current.browser?.close().catch(() => {});
  }

  async close() {
    if (this.capture) await this.end(this.capture, 'cancelled');
    await this.opening;
  }

  start(name: string, fields: InputField[], sample: Record<string, string>, target:RecordTarget = 'snipe-it', mergeInto?: { workflowId: string; revision: number }) {
    const adapter = target==='espocrm' ? this.espo : this.snipe;
    if (!adapter) throw new Error(`Configure the qualified local ${target === 'espocrm' ? 'EspoCRM' : 'Snipe-IT'} target before recording.`);
    if (this.opening || (this.capture && ['opening', 'recording', 'paused', 'finishing'].includes(this.capture.state))) throw new Error('A recording is already active.');
    const expiry = setTimeout(() => void this.end(current, 'interrupted', 'The recording expired. Start a new session.'), 30 * 60 * 1000).unref();
    const current: Capture = { target, name, fields, sample, state: 'opening', next: 0, events: [], expiry, ...(mergeInto ? { mergeInto } : {}) };
    this.capture = current;
    this.opening = this.open(current, adapter).catch(() => {
      if (current.state !== 'cancelled') return this.end(current, 'interrupted', 'The qualified form could not open. Check the target and credentials.');
    }).finally(() => { this.opening = undefined; });
    return this.status();
  }

  private async open(current: Capture, adapter: SnipeAutomation | EspoAutomation) {
    const crm = current.target === 'espocrm';
    const context = onScreen(current.target);
    const controls = crm ? leadControls : assetControls;
    const targetUrl = crm ? leadUrl : url;
    const { browser, session } = await adapter.openRecording(reason => {
      if (['recording', 'paused', 'finishing'].includes(current.state)) this.issue(current, reason);
    });
    if (current.state !== 'opening') { await browser.close(); return; }
    current.browser = browser;
    current.session = session;
    const { page } = session;
    const interrupted = () => {
      if (['opening', 'recording', 'paused'].includes(current.state)) void this.end(current, 'interrupted', 'The recording browser closed or left Create Asset. Start a new session.');
    };
    page.on('close', interrupted);
    page.on('crash', interrupted);
    if (!crm) await page.goto(url);
    await session.assertForm();
    current.before = await screenshot(page, crm);
    current.events.push({ kind: 'open', index: ++current.next, ...context });
    await page.exposeBinding('formPilotCapture', ({ page: source, frame }, raw) => {
      if (source !== page || frame !== page.mainFrame() || frame.url() !== targetUrl || !raw || typeof raw !== 'object') return;
      const active = current.state === 'recording';
      if (!active && current.state !== 'paused') return;
      if (raw.kind === 'write') { this.issue(current, 'Unapproved Save was blocked.'); return; }
      if (!active) return;
      if (raw.kind === 'canvas') { this.issue(current, 'Canvas actions have no qualified DOM controls.'); return; }
      if (raw.kind === 'unknown') { this.issue(current, 'A control outside single-asset registration was used.'); return; }
      if (raw.kind === 'disclosure' && !current.events.some(event => event.kind === 'disclosure')) {
        current.events.push({ kind: 'disclosure', index: ++current.next, ...context });
      }
      if (raw.kind === 'keyboard' && (raw.key === 'Enter' || raw.key === 'Escape') && current.events.filter(event => event.kind === 'keyboard').length < 20) {
        current.events.push({ kind: 'keyboard', key: raw.key, index: ++current.next, ...context });
      }
      if (raw.kind !== 'input' || !Object.hasOwn(controls, raw.control) || typeof raw.value !== 'string') return;
      if (raw.value.length > 160) { this.issue(current, 'A field exceeded the supported value length.'); return; }
      const control = String(raw.control);
      const spec = controls[control];
      if (current.next >= 900) { this.issue(current, 'The recording exceeded the supported activity limit.'); return; }
      const selection = spec.role === 'combobox';
      const option = assetCatalog[control as keyof typeof assetCatalog];
      if (selection && (!option || String(option.id) !== raw.choiceId || (raw.value !== option.name &&
        !('rendered' in option && raw.value === option.rendered)))) {
        this.issue(current, 'A selection was outside the qualified catalog.'); return;
      }
      const last = current.events.findIndex(event => event.kind === 'input' && event.control === control);
      const value = selection ? option.name : raw.value.trim();
      if (last >= 0) {
        if (current.events[last].value === value) return;
        current.events.splice(last, 1);
      }
      current.events.push({ kind: 'input', index: ++current.next, ...context, control, label: spec.label, role: spec.role,
        locator: spec.id, method: selection ? 'selection' : 'text edit', value, ...(selection ? { choiceId: raw.choiceId } : {}) });
    });
    if (crm) await installLeadCapture(page);
    else await installCapture(page);
    if (current.state !== 'opening') return;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) interrupted(); });
    page.on('frameattached', () => this.issue(current, 'An embedded frame is outside recording scope.'));
    current.state = 'recording';
    this.observeRecording?.(page);
  }

  async command(command: 'pause' | 'resume' | 'stop' | 'cancel') {
    const current = this.capture;
    const session = current?.session;
    if (!current) throw new Error('Start a recording first.');
    if (command === 'cancel' && ['opening', 'recording', 'paused'].includes(current.state)) {
      await this.end(current, 'cancelled', 'Recording cancelled. No workflow was created.');
    } else if (command === 'pause' && current.state === 'recording') {
      current.state = 'paused';
    } else if (command === 'resume' && current.state === 'paused') {
      current.state = 'recording';
    } else if (command === 'stop' && session && ['recording', 'paused'].includes(current.state)) {
      current.state = 'finishing';
      clearTimeout(current.expiry);
      try {
        await session.assertForm();
        const crm = current.target === 'espocrm';
        const observed = crm ? Object.fromEntries(await Promise.all(Object.entries(leadSelectors).map(async ([key,selector]) => {
          const v = await session.page.locator('#main').locator(selector).inputValue();
          return [key,key==='phoneNumber' ? '+1'+v.replace(/\D/g,'') : v.trim()];
        }))) : await session.page.evaluate(ids => Object.fromEntries(Object.entries(ids).map(([control, { id }]) => {
          const field = document.getElementById(id);
          return [control, field instanceof HTMLInputElement || field instanceof HTMLSelectElement ? field.value.trim() : null];
        })), assetControls);
        for (const event of current.events) {
          if (event.kind === 'input' && observed[event.control] !== (event.choiceId ?? event.value)) {
            this.issue(current, 'Final form values disagreed with captured edits. Make the edits while recording is active.');
            break;
          }
        }
        const after = await screenshot(session.page, crm);
        const actions = current.events.filter((event): event is Extract<RawEvent, { kind: 'open' | 'input' | 'disclosure' }> =>
          event.kind === 'open' || event.kind === 'input' || event.kind === 'disclosure');
        const draft = compileRecording(current.name, current.fields, current.sample, actions, current.target);
        const evidence = { events: this.status().events, frames: ['before', 'after'] as const };
        let entry;
        if (current.mergeInto) {
          const existing = this.library.editable(current.mergeInto.workflowId, current.mergeInto.revision);
          const prior = existing.draft ?? existing.published;
          const merged = {
            ...draft,
            ...(prior?.extraction ? { extraction: prior.extraction } : {}),
            ...(prior?.semanticPolicy ? { semanticPolicy: prior.semanticPolicy } : {}),
          };
          entry = this.library.saveRecording(current.mergeInto.workflowId, current.mergeInto.revision, merged,
            { evidence: { ...evidence, frames: [...evidence.frames] }, frames: { before: current.before, after } });
        } else {
          entry = this.library.create(draft, { evidence: { ...evidence, frames: [...evidence.frames] }, frames: { before: current.before, after } });
        }
        this.capture = undefined;
        await this.end(current, 'cancelled');
        return { status: this.status(), entry };
      } catch {
        await this.end(current, 'interrupted', 'Recording could not be finalized after the form changed or closed. Start a new session.');
      }
    } else {
      throw new Error('This action is unavailable in the current recording state.');
    }
    return { status: this.status() };
  }
}

async function installCapture(page: Page) {
  await page.evaluate(({ specs, privateFields }) => {
    const win = window as Window & {
      formPilotCapture?: (event: unknown) => Promise<void>;
      jQuery?: (selector: string) => { on: (name: string, callback: (event: { target: HTMLSelectElement }) => void) => void };
    };
    const send = (event: unknown) => { void win.formPilotCapture?.(event).catch(() => {}); };
    const known = new Map<string, string>(Object.entries(specs).map(([control, spec]) => [spec.id, control]));
    const form = document.querySelector('form[action$="/hardware"]');
    if (!(form instanceof HTMLFormElement) || !win.jQuery || [...known.keys()].some(id => !form.querySelector(`#${id}`))) {
      throw new Error('Qualified recording controls are unavailable.');
    }
    const input = (node: HTMLInputElement | HTMLSelectElement) => {
      if (!form.contains(node)) return;
      if (node.closest(privateFields)) return;
      const control = known.get(node.id);
      if (!control) { send({ kind: 'unknown' }); return; }
      if (node instanceof HTMLSelectElement) {
        send({ kind: 'input', control, value: node.selectedOptions[0]?.textContent?.trim(), choiceId: node.value });
      } else if (node.type === 'text') send({ kind: 'input', control, value: node.value });
    };
    win.jQuery('select').on('select2:select', event => input(event.target));
    document.addEventListener('keydown', event => {
      if ((event.key === 'Enter' || event.key === 'Escape') && event.target instanceof Element &&
        event.target.matches('.select2-search__field') && form.querySelector('.select2-container--open')) send({ kind: 'keyboard', key: event.key });
    }, true);
    form.addEventListener('input', event => {
      if (event.target instanceof HTMLInputElement && !event.target.matches('.select2-search__field')) input(event.target);
    }, true);
    form.addEventListener('change', event => {
      const node = event.target;
      if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement) input(node);
      if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement && node.type === 'file') send({ kind: 'unknown' });
    }, true);
    const blockWrite = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      send({ kind: 'write' });
    };
    form.addEventListener('submit', blockWrite, true);
    form.addEventListener('click', event => {
      const node = event.target;
      if (!(node instanceof Element)) return;
      if (node.closest('canvas')) { send({ kind: 'canvas' }); return; }
      if (node.closest('#optional_info')) { send({ kind: 'disclosure' }); return; }
      if (node.closest('button[type=submit], input[type=submit], #submit_button')) { blockWrite(event); return; }
      if (node.closest('input[type=file], a, button, [contenteditable], [role=button]') &&
        !node.closest('.select2-container')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        send({ kind: 'unknown' });
      }
    }, true);
  }, { specs: assetControls, privateFields });
}

async function installLeadCapture(page:Page) {
  // Bind after authentication. Only these six visible inputs may supply recording values.
  const selectors={...leadSelectors,phoneNumber:'.cell[data-name=phoneNumber] input[placeholder]'};
  await page.evaluate(specs=>{
    const main=document.querySelector('#main')!;
    const emit=(event:object)=>void (window as Window & {formPilotCapture?:(e:object)=>Promise<void>}).formPilotCapture?.(event);
    main.addEventListener('change',event=>{
      const node=event.target;
      if(!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement))return;
      const item=Object.entries(specs).find(([,selector])=>node.matches(selector));
      if(!item){ emit({kind:'unknown'});return; }
      const [control]=item;
      emit({kind:'input',control,value:control==='phoneNumber'?'+1'+node.value.replace(/\D/g,''):node.value});
    },true);
    main.addEventListener('click',event=>{
      if(event.target instanceof Element && event.target.closest('[data-action=save]')){
        event.preventDefault();event.stopImmediatePropagation();emit({kind:'write'});
      }
    },true);
  },selectors);
}
async function screenshot(page: Page, crm=false) {
  if(crm) {
    if(page.url()!==leadUrl || page.frames().length!==1)throw new Error('Lead recording left its qualified form.');
    const main=page.locator('#main');
    return main.screenshot({ mask:[main.locator('input,textarea,select,.field,.selectize-control')],maskColor:'#CCD6E3' });
  }
  const controls=assetControls;
  if (page.url() !== url || page.frames().length !== 1) throw new Error('Recording screenshot is outside the qualified form.');
  const form = assetForm(page);
  const ids = Object.values(controls).map(({ id }) => `#${id}`).join(', ');
  const widgets = Object.values(assetCatalog).map(({ control }) => `[aria-labelledby="select2-${control}-container"]`).join(', ');
  const labels = [...Object.values(controls).map(({ id }) => id), 'serial', 'model_id', 'status_id']
    .map(id => `label[for="${id}"]`).join(', ');
  // Show the qualified form structure, with all value-bearing controls masked by Chromium before the frame is returned.
  return form.screenshot({ timeout: 4000, mask: [form.locator(`${ids}, ${widgets}`)], maskColor: '#CCD6E3', style: `
    body * { visibility: hidden !important; }
    form[action$="/hardware"] .form-group:not(:has(${ids}, #optional_info)) { display: none !important; }
    form[action$="/hardware"], form[action$="/hardware"] :is(${labels}, ${ids}, ${widgets}, #optional_info) { visibility: visible !important; }
  ` });
}
