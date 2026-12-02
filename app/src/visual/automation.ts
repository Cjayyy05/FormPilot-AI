import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Browser } from 'playwright';
import { openBrowser } from '../../../prototype/browser.ts';
import { PostingRejected } from '../automation.ts';
import { signApproval } from '../browser-contract.ts';
import { canonicalFields } from '../investigation-provenance.ts';
import { digest } from '../invoice.ts';
import type { Run, RunStore } from '../store.ts';
import type { GroundingInput, Purpose, VisualAdviser } from './adviser.ts';
import { company, sameVisualInvoice, toVisualInput, workflow } from './invoice.ts';
import { opticalRead } from './pixels.ts';
import { acceptGrounding, CanvasClickVetoBeforeRequest, CanvasSession, pointInFrame, StaleCanvasFrame } from './session.ts';
import type { Frame, Point } from './session.ts';
import { permitFor } from './surface.ts';
import { columns, visualPresets } from './target.ts';
import type { VisualStep, VisualTarget } from './target.ts';

const rules: Record<string, { labels: string[]; context: string }> = {
  new: { labels: ['New supplier invoice', 'New invoice'], context: 'Open a new supplier invoice.' },
  supplier: { labels: ['Supplier account', 'Supplier', 'Vendor', 'Vendor account'], context: 'Supplier account selector for the invoice issuer.' },
  'invoice-reference': { labels: ['Invoice reference', 'Invoice number', 'Invoice ref.', 'Vendor invoice no.'], context: 'Issuer-assigned invoice reference. Exclude any customer, buyer, or purchase-order reference. If two reference fields are indistinguishable, return ambiguous.' },
  'invoice-date': { labels: ['Invoice date', 'Issue date', 'Date issued'], context: 'Invoice issue date. Exclude due date.' },
  currency: { labels: ['Currency', 'Currency code', 'Invoice currency'], context: 'Invoice currency selector.' },
  lines: { labels: ['Continue to line items', 'Line items'], context: 'Continue to the line item grid.' },
  dismiss: { labels: ['Return to invoice', 'Close notice', 'Dismiss'], context: 'Reversible dismissal of an informational notice. If this is a confirmation that changes, deletes or replaces business data, return unsupported.' },
  add: { labels: ['Add line', 'Add row'], context: 'Add an empty invoice line.' },
  item: { labels: ['Stock item', 'Item', 'Item code', 'SKU'], context: 'Stock item picker in the requested row.' },
  description: { labels: ['Description', 'Item description', 'Line description'], context: 'Editable line item description, the narrative for the item, in the requested row.' },
  quantity: { labels: ['Quantity', 'Qty'], context: 'Quantity in the requested row.' },
  price: { labels: ['Unit price', 'Unit cost', 'Price / unit'], context: 'Price per unit in the requested row. Exclude extended totals and taxes.' },
  tax: { labels: ['Tax code', 'Tax'], context: 'Tax code selector in the requested row.' },
  review: { labels: ['Review invoice draft', 'Review draft'], context: 'Open read-only review of the current synthetic draft.' },
  post: { labels: ['Post invoice'], context: '' },
};

type Execution = { run: Run; id: string; session: CanvasSession; attempts: number; checkpoint: Map<string, number>;
  stamps: Map<string, { signature: string; viewport: string }>; evidenceCount: number; purpose: Purpose;
  progress: number; progressAtRequest: number; recoveredVetoes: Set<string> };

function viewportKey(frame: Frame) {
  const { x, y, width, height, vw, vh, dpr } = frame.geometry;
  return JSON.stringify([x, y, width, height, vw, vh, dpr]);
}

export function mayRequestVisualRecovery(attempts: number, checkpointAttempts: number, verifiedProgress: boolean) {
  return attempts < 8 && checkpointAttempts < 2 && (attempts < 4 || verifiedProgress);
}

export class VisualAutomation {
  private browser: Browser | undefined;
  private session: CanvasSession | undefined;
  private readonly origin: string;
  private readonly target: VisualTarget;
  private readonly store: RunStore;
  private readonly adviser?: VisualAdviser;
  private readonly signingKey: Buffer;
  private readonly evidenceRoot: string;

  constructor(options: { origin: string; target: VisualTarget; store: RunStore; adviser?: VisualAdviser; signingKey: Buffer; evidenceRoot: string }) {
    this.origin = options.origin;
    this.target = options.target;
    this.store = options.store;
    this.adviser = options.adviser;
    this.signingKey = options.signingKey;
    this.evidenceRoot = options.evidenceRoot;
  }

  async close() { await this.browser?.close(); this.browser = undefined; this.session = undefined; }

  private async open(geometry?: { width: number; height: number; dpr: number; zoom?: number }) {
    if (!this.browser?.isConnected()) this.browser = await openBrowser();
    const previous = this.session;
    this.session = await CanvasSession.open(this.browser, this.origin, geometry);
    await previous?.context.close().catch(() => {});
    return this.session;
  }

  private event(execution: Execution, kind: string, detail?: unknown) { this.store.event(execution.run.id, kind, detail); }

  private async evidence(execution: Execution, frame: Frame) {
    if (execution.evidenceCount >= 24 || frame.png.length > 2 * 1024 * 1024) return false;
    const folder = resolve(this.evidenceRoot, execution.run.id);
    await mkdir(folder, { recursive: true });
    await writeFile(resolve(folder, `${frame.id}.png`), frame.png, { flag: 'wx' });
    execution.evidenceCount += 1;
    return true;
  }

  private async action(execution: Execution, frame: Frame, role: string, kind: 'click' | 'edit' | 'scroll',
    options: { row?: number; point?: Point; value?: string; delta?: number; grant?: string; source?: 'visual-model' | 'pixels' }) {
    const permit = permitFor(role, options.row);
    this.target.arm(execution.id, permit);
    try {
      const applied = await execution.session.act(frame, permit, kind, options);
      this.event(execution, 'visual-action', { role, row: options.row, action: kind, source: options.source,
        before: frame.id, after: applied.after.id, status: applied.status, point: options.point });
      return applied;
    } catch (error) {
      this.event(execution, 'visual-action-stopped', { role, row: options.row, action: kind, source: options.source,
        frame: frame.id, point: options.point, beforeRequest: error instanceof CanvasClickVetoBeforeRequest,
        reason: error instanceof Error ? error.message.split('\n')[0] : 'Unexpected action failure' });
      throw error;
    } finally { this.target.clear(execution.id); }
  }

  private async find(execution: Execution, frame: Frame, role: string, kind: 'input' | 'button' | 'cell', row?: number,
    conventionalOnly = false, step?: VisualStep, afterVeto = false) {
    const rule = rules[role]!;
    if (!afterVeto) {
      const anchor = execution.stamps.get(role);
      const stamp = anchor?.viewport === viewportKey(frame) ? anchor.signature : undefined;
      if (anchor && !stamp) execution.stamps.delete(role);
      const optical = await opticalRead(execution.session.page, frame, { labels: rule.labels, kind, row, stamp });
      if (optical.length === 1) {
        if (stamp && optical[0]!.matchedAnchor) this.event(execution, 'visual-anchor-reused', { role, row, frame: frame.id });
        return { point: optical[0]!.point, source: 'pixels' as const };
      }
      this.event(execution, 'visual-conventional-miss', { role, row, frame: frame.id, candidates: optical.length });
    }
    if (conventionalOnly || execution.run.mode !== 'hybrid' || !this.adviser) {
      const saved = await this.evidence(execution, frame);
      this.event(execution, 'visual-match-stopped', { role, row, evidence: saved ? frame.id : undefined });
      throw new Error(`Conventional visual automation could not uniquely resolve ${role}${row ? ` on line ${row}` : ''}.`);
    }
    const checkpoint = `${step ?? 'canvas'}:${role}`;
    const count = execution.checkpoint.get(checkpoint) ?? 0;
    if (!mayRequestVisualRecovery(execution.attempts, count, execution.progress > execution.progressAtRequest)) {
      throw new Error('Visual recovery limit reached.');
    }
    if (execution.attempts >= 4) this.event(execution, 'visual-recovery-allowance-extended', { role, row, attempt: execution.attempts + 1 });
    execution.attempts += 1;
    execution.progressAtRequest = execution.progress;
    execution.checkpoint.set(checkpoint, count + 1);
    const input: GroundingInput = { frame: frame.id, role, kind, row, context: rule.context +
      (row ? ' Use the visible # row marker. If the marker is repeated without distinguishing evidence, return ambiguous.' : '') };
    const saved = await this.evidence(execution, frame);
    this.event(execution, 'visual-recovery-request', { input, imageHash: frame.hash, evidence: saved ? frame.id : undefined,
      width: frame.width, height: frame.height, crop: frame.geometry });
    this.store.update(execution.run.id, ['automating'], { status: 'recovering' }, 'visual-recovery-started');
    const raw = await this.adviser.locate(execution.run.id, execution.purpose, input, frame);
    let proposal;
    try { proposal = acceptGrounding(raw, input); }
    catch (error) {
      this.event(execution, 'visual-proposal-rejected', { role, row, frame: frame.id, reason: error instanceof Error ? error.message : 'Unknown proposal error' });
      throw error;
    }
    this.event(execution, 'visual-proposal', { ...proposal, row, evidenceFrame: saved ? frame.id : undefined });
    if (proposal.status !== 'found' || !proposal.box) throw new Error(`Visual adviser stopped on ${role}: ${proposal.status}.`);
    const point = pointInFrame(frame, proposal.box);
    this.store.update(execution.run.id, ['recovering'], { status: 'automating' }, 'visual-recovery-dispatch');
    return { source: 'visual-model' as const, point };
  }

  private async click(execution: Execution, frame: Frame, role: string, kind: 'input' | 'button' | 'cell', step: VisualStep, row?: number) {
    const checkpoint = this.target.checkpoint(execution.id, execution.run.id, role, row);
    const selected = await this.find(execution, frame, role, kind, row, false, step);
    try {
      const applied = await this.action(execution, frame, role, 'click', { ...selected, row });
      return { current: frame, found: selected, focused: applied, checkpoint };
    } catch (error) {
      const key = `${step}:${role}:${row ?? ''}`;
      if (!(error instanceof CanvasClickVetoBeforeRequest) || selected.source !== 'pixels' || execution.run.mode !== 'hybrid' ||
          !this.adviser || execution.recoveredVetoes.has(key)) throw error;
      const fresh = await execution.session.capture();
      const still = this.target.checkpoint(execution.id, execution.run.id, role, row);
      if (checkpoint.stateHash !== still.stateHash || frame.hash !== fresh.hash || viewportKey(frame) !== viewportKey(fresh)) throw error;
      if (step === 'grid') {
        const correctScene = role === 'dismiss' ? await this.isNotice(execution, fresh) : await this.isGrid(execution, fresh);
        if (!correctScene) throw error;
      }
      execution.recoveredVetoes.add(key);
      execution.stamps.delete(role);
      this.event(execution, 'visual-veto-recovery-authorized', { role, row, frame: fresh.id, unchanged: true });
      const found = await this.find(execution, fresh, role, kind, row, false, step, true);
      const focused = await this.action(execution, fresh, role, 'click', { ...found, row });
      return { current: fresh, found, focused, checkpoint };
    }
  }

  private async field(execution: Execution, step: VisualStep, role: string, value: string, row?: number) {
    const locateAndFocus = async () => {
      const current = await execution.session.capture();
      return this.click(execution, current, role, row ? 'cell' : 'input', step, row);
    };
    const { current, found, focused, checkpoint } = await locateAndFocus().catch(error => {
      if (!(error instanceof StaleCanvasFrame) || execution.recoveredVetoes.has(`${step}:${role}:${row ?? ''}`)) throw error;
      this.event(execution, 'visual-frame-recaptured', { role, row, reason: error.message });
      return locateAndFocus();
    });
    if (!focused.after.geometry.focused || focused.after.hash === current.hash) throw new Error(`Canvas focus was not verified for ${role}.`);
    const response = await this.action(execution, focused.after, role, 'edit', { value, row, source: found.source });
    if (response.status !== 200) throw new Error(`Canvas did not accept ${role}.`);
    const after = this.target.checkpoint(execution.id, execution.run.id, role, row);
    if (after.version !== checkpoint.version + 1 || after.step !== step || after.rows !== checkpoint.rows ||
        after.dismissed !== checkpoint.dismissed || after.otherValuesHash !== checkpoint.otherValuesHash || after.valueHash !== digest(value)) {
      throw new Error(`Independent edit verification failed for ${role}.`);
    }
    execution.progress += 1;
    if (found.source === 'visual-model') {
      this.event(execution, 'visual-grounding-executed', { role, row, frame: current.id });
      if (row) {
        const headings = await opticalRead(execution.session.page, current, { labels: [], kind: 'column', all: true });
        const relativeX = (found.point.x - current.geometry.x) * 960 / current.geometry.width;
        const relevant = headings.filter(item => relativeX > item.bounds.x + 2 && relativeX < item.bounds.x + item.bounds.w - 2);
        if (relevant.length === 1 && relevant[0]?.stamp) {
          execution.stamps.set(role, { signature: relevant[0].stamp, viewport: viewportKey(current) });
        }
      }
    }
  }

  private async button(execution: Execution, role: string, step: VisualStep) {
    const frame = await execution.session.capture();
    const { current, found, focused, checkpoint } = await this.click(execution, frame, role, 'button', step);
    if (focused.status !== 204) throw new Error(`Canvas did not accept ${role}.`);
    const after = this.target.checkpoint(execution.id, execution.run.id, role);
    const nextStep = role === 'new' ? 'header' : role === 'lines' ? 'grid' : role === 'review' ? 'review' : step;
    if (after.version !== checkpoint.version + 1 || after.step !== nextStep || after.valuesHash !== checkpoint.valuesHash ||
        after.rows !== checkpoint.rows + Number(role === 'add') || after.dismissed !== (role === 'dismiss' || checkpoint.dismissed)) {
      throw new Error(`Independent transition verification failed for ${role}.`);
    }
    execution.progress += 1;
    if (found.source === 'visual-model') this.event(execution, 'visual-grounding-executed', { role, frame: current.id });
  }

  private async isGrid(execution: Execution, frame: Frame) {
    return (await opticalRead(execution.session.page, frame, { labels: [], kind: 'grid' })).length === 1;
  }

  private async isNotice(execution: Execution, frame: Frame) {
    return (await opticalRead(execution.session.page, frame, { labels: ['Information notice'], kind: 'title' })).length === 1;
  }

  private async scene(execution: Execution, step: VisualStep) {
    await execution.session.go(`/canvas/${execution.id}/${step}`);
    this.event(execution, 'visual-navigation', { step });
  }

  async enter(run: Run, options: { layout?: unknown; purpose?: Purpose; geometry?: { width: number; height: number; dpr: number; zoom?: number } } = {}) {
    if (!run.visualInvoice) throw new Error('A reviewed supplier invoice and its lines are required.');
    const session = await this.open(options.geometry);
    const id = this.target.create(run.id, options.layout ?? visualPresets[run.visualPreset ?? 'standard']);
    const execution: Execution = { id, run, session, attempts: 0, checkpoint: new Map(), stamps: new Map(), evidenceCount: 0,
      progress: 0, progressAtRequest: 0, recoveredVetoes: new Set(), purpose: options.purpose ?? 'demo' };
    const input = toVisualInput(run.visualInvoice);
    await this.scene(execution, 'menu');
    await this.button(execution, 'new', 'menu');
    await this.scene(execution, 'header');
    await this.field(execution, 'header', 'supplier', input.supplier);
    await this.field(execution, 'header', 'invoice-reference', input.invoiceNumber);
    await this.field(execution, 'header', 'invoice-date', input.invoiceDate);
    await this.field(execution, 'header', 'currency', input.currency);
    await this.button(execution, 'lines', 'header');
    await this.scene(execution, 'grid');
    const gridFrame = await session.capture();
    if (!(await this.isGrid(execution, gridFrame))) {
      if (!(await this.isNotice(execution, gridFrame))) {
        const saved = await this.evidence(execution, gridFrame);
        this.event(execution, 'visual-grid-scene-stopped', { frame: gridFrame.id, evidence: saved ? gridFrame.id : undefined });
        throw new Error('Canvas scene is unsupported or unrecognized.');
      }
      const before = this.target.businessStateHash(id, run.id);
      await this.button(execution, 'dismiss', 'grid');
      if (this.target.businessStateHash(id, run.id) !== before) throw new Error('Canvas notice changed the business draft.');
      this.event(execution, 'visual-notice-dismissed', { draftUnchanged: true });
      await this.scene(execution, 'grid');
      if (!(await this.isGrid(execution, await session.capture()))) throw new Error('Canvas grid was not verified after notice dismissal.');
    }
    for (let i = 1; i < input.lines.length; i += 1) {
      await this.button(execution, 'add', 'grid');
      await this.scene(execution, 'grid');
    }
    for (const [index, line] of input.lines.entries()) {
      if (index >= 5) {
        const frame = await session.capture();
        const { x, y, width, height } = frame.geometry;
        await this.action(execution, frame, 'scroll', 'scroll', { point: { x: x + width * 0.5, y: y + height * 0.70 }, delta: 400, source: 'pixels' });
      }
      for (const role of columns) await this.field(execution, 'grid', role, line[role], index + 1);
    }
    await this.button(execution, 'review', 'grid');
    await this.scene(execution, 'review');
    try {
      const verified = this.target.verifyDraft(id, run.id, run.visualInvoice);
      const frame = await session.capture();
      const saved = await this.evidence(execution, frame);
      this.event(execution, 'visual-draft-verified', { id, version: verified.version, hash: verified.hash, rows: verified.invoice.lines.length,
        evidence: saved ? frame.id : undefined });
      return { draft: { id, version: verified.version, hash: verified.hash, invoice: verified.invoice, visual: verified.invoice }, pending: [] };
    } catch (error) {
      this.event(execution, 'visual-verification-failed', { id, reason: error instanceof Error ? error.message : 'Independent verification failed.' });
      throw error;
    }
  }

  async post(run: Run, begin: () => Run) {
    const draft = run.draft;
    const approval = run.approval;
    if (!draft?.visual || !approval || approval.target !== 'visual' || approval.company !== company || approval.workflow !== workflow) {
      throw new PostingRejected('A current visual invoice approval is required.');
    }
    const session = await this.open();
    const execution: Execution = { id: draft.id, run, session, attempts: 0, checkpoint: new Map(), stamps: new Map(), evidenceCount: 0,
      progress: 0, progressAtRequest: 0, recoveredVetoes: new Set(), purpose: 'demo' };
    let frame: Frame;
    let point: Point;
    try {
      const current = this.target.verifyDraft(draft.id, run.id, draft.visual);
      if (current.hash !== draft.hash || current.version !== draft.version) throw new Error('Canvas draft changed after verification.');
      await this.scene(execution, 'review');
      frame = await session.capture();
      point = (await this.find(execution, frame, 'post', 'button', undefined, true)).point;
    } catch (error) { throw new PostingRejected(error instanceof Error ? error.message : 'Fresh canvas draft verification failed.'); }
    if (begin().approval?.attempt !== approval.attempt) throw new Error('Approval changed before posting.');
    try {
      const { status } = await this.action(execution, frame, 'post', 'click', { point, source: 'pixels', grant: signApproval(this.signingKey, approval) });
      if (status === 403 || status === 409) throw new PostingRejected('Canvas target rejected the grant, stale draft, or duplicate invoice.');
    } catch (error) {
      if (error instanceof PostingRejected) throw error;
      this.event(execution, 'visual-post-response-uncertain');
    }
    return this.reconcile(run);
  }

  async reconcile(run: Run) {
    if (!run.draft?.visual || !run.approval) throw new Error('No approved canvas record is available to reconcile.');
    try {
      const actual = this.target.readRecord(run.id, { ...run.draft, invoice: run.draft.visual }, run.approval.attempt);
      const id = actual.recordId;
      this.store.observeStoredRecord(run, id, actual.invoice);
      if (!sameVisualInvoice(actual.invoice, run.draft.visual)) throw new Error('Stored canvas record differs from the approved invoice.');
      this.store.event(run.id, 'fresh-record-verified', { recordId: id, target: 'visual' });
      return id;
    } catch (error) {
      this.store.event(run.id, 'visual-record-verification-failed', { reason: error instanceof Error ? error.message : 'Fresh record read failed.' });
      throw error;
    }
  }

  async inspectHistoricalRecord(run: Run, recordId: string, _approved: Record<string, string>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (run.status !== 'verified-record' || run.recordId !== recordId || !run.draft?.visual || !run.approval) {
      throw new Error('A verified canvas record ID is required.');
    }
    const actual = this.target.readRecord(run.id, { ...run.draft, invoice: run.draft.visual }, run.approval.attempt);
    if (actual.recordId !== recordId) throw new Error('Stored canvas record identity changed.');
    return { recordId, values: canonicalFields(actual.invoice), complete: true, at: new Date().toISOString() };
  }
}
