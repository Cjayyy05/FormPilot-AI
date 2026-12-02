import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readApproval } from '../browser-contract.ts';
import { amountText, currencies, digest, trim } from '../invoice.ts';
import { now, sqlite, transaction } from '../store.ts';
import { company, items, parseVisualInvoice, sameVisualInvoice, suppliers, taxes, workflow } from './invoice.ts';
import type { VisualInput, VisualInvoice } from './invoice.ts';
import { consumePermit, createSurface, mountScene } from './surface.ts';
import type { Control, Interaction, Scene, SurfacePermit } from './surface.ts';

export const columns = ['item', 'description', 'quantity', 'price', 'tax'] as const;
const headerRoles = ['supplier', 'invoice-reference', 'invoice-date', 'currency'] as const;
const caption = z.string().min(1).max(42);
export const visualLayoutSchema = z.strictObject({
  appearance: z.enum(['light', 'dark']).optional(),
  captions: z.partialRecord(z.enum([...columns, ...headerRoles, 'dismiss']), caption).optional(),
  headerOrder: z.array(z.enum(headerRoles)).length(4).refine(value => new Set(value).size === 4).optional(),
  columnOrder: z.array(z.enum(columns)).length(5).refine(value => new Set(value).size === 5).optional(),
  shift: z.int().min(-32).max(32).optional(),
  notice: z.enum(['information', 'unsupported']).optional(),
  ambiguous: z.enum(['reference', 'row']).optional(),
});
type Layout = z.infer<typeof visualLayoutSchema>;
export const visualPresets = {
  standard: {},
  changed: { appearance: 'dark', captions: { 'invoice-reference': 'Issuer document folio', description: 'Line narrative' },
    headerOrder: ['supplier', 'currency', 'invoice-date', 'invoice-reference'], columnOrder: ['tax', 'item', 'price', 'description', 'quantity'] },
  notice: { notice: 'information' },
  ambiguity: { ambiguous: 'reference' },
  'unknown-dialog': { notice: 'unsupported' },
} as const satisfies Record<string, unknown>;
export const presetSchema = z.enum(['standard', 'changed', 'notice', 'ambiguity', 'unknown-dialog']);
export type VisualPreset = z.infer<typeof presetSchema>;
export type VisualStep = 'menu' | 'header' | 'grid' | 'review';
type DraftState = { id: string; run: string; step: VisualStep; layout: Layout; rows: number; version: number; values: Record<string, string>; dismissed: boolean };
export type VerifiedCanvasDraft = { id: string; version: number; hash: string; invoice: VisualInvoice };
export type CanvasRecord = VerifiedCanvasDraft & { recordId: string; runId: string; attempt: string; at: string };
type Fault = 'omit-record' | 'alter-record' | 'lose-response';
const headerLabels = { supplier: 'Supplier account', 'invoice-reference': 'Invoice reference', 'invoice-date': 'Invoice date', currency: 'Currency' };
const columnLabels = { item: 'Stock item', description: 'Description', quantity: 'Quantity', price: 'Unit price', tax: 'Tax code' };
const widths = { item: 155, description: 245, quantity: 105, price: 120, tax: 125 };
const headerOptions = { supplier: suppliers, 'invoice-reference': undefined, 'invoice-date': undefined,
  currency: Object.fromEntries(currencies.map(code => [code, 'Invoice currency'])) };
const cellOptions = { item: items, description: undefined, quantity: undefined, price: undefined, tax: { STD: '6% tax', ZERO: 'Zero rated' } };
const control = (role: string, title: string, x: number, y: number, w: number, kind: Control['kind'], h = 34): Control => ({ role, title, x, y, w, h, kind });
const load = <T>(value: unknown) => JSON.parse(String(value)) as T;
const key = (role: string, row?: number) => row ? `${role}:${row}` : role;
const escaped = (value: string | number) => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);

function linesFrom(state: DraftState): VisualInput['lines'] {
  return Array.from({ length: state.rows }, (_, i) => ({ item: state.values[key('item', i + 1)] || '', description: state.values[key('description', i + 1)] || '',
    quantity: state.values[key('quantity', i + 1)] || '', price: state.values[key('price', i + 1)] || '', tax: state.values[key('tax', i + 1)] || '' }));
}

function readBusinessDraft(state: DraftState): VerifiedCanvasDraft {
  if (state.step !== 'review') throw new Error('Canvas draft has not reached canonical review.');
  const expectedKeys = new Set([...headerRoles, ...Array.from({ length: state.rows }, (_, i) => columns.map(role => key(role, i + 1))).flat()]);
  if (Object.keys(state.values).some(role => !expectedKeys.has(role) && !!state.values[role])) throw new Error('An unexpected business field was populated.');
  const invoice = parseVisualInvoice({ supplier: state.values.supplier || '', invoiceNumber: state.values['invoice-reference'] || '',
    invoiceDate: state.values['invoice-date'] || '', currency: state.values.currency || '', total: '', lines: linesFrom(state) }, false);
  const { id, version } = state;
  return { id, version, invoice, hash: digest({ id, version, workflow, invoice }) };
}

function draw(state: DraftState): Scene {
  const { step, layout, values } = state;
  const shift = layout.shift ?? 0;
  const appearance = layout.appearance ?? 'light';
  const label = (role: keyof NonNullable<Layout['captions']>, fallback: string) => layout.captions?.[role] ?? fallback;
  if (step === 'menu') return { title: 'Supplier invoices', appearance, items: [control('new', 'New supplier invoice', 72 + shift, 195, 290, 'button')] };
  if (step === 'header') {
    const positions = [[64, 180], [535, 220], [64, 325], [535, 358]];
    const ambiguousPositions = { supplier: [64, 170], 'invoice-reference': [535, 255], 'invoice-date': [64, 365], currency: [535, 365] };
    const controls = (layout.headerOrder ?? [...headerRoles]).map((role, i) => {
      const [x, y] = layout.ambiguous === 'reference' ? ambiguousPositions[role] : positions[i]!;
      const title = role === 'invoice-reference' && layout.ambiguous === 'reference' ? 'Document reference' : label(role, headerLabels[role]);
      return { ...control(role, title, x! + shift, y!, 310, 'input'), options: headerOptions[role] };
    });
    const decoy = layout.ambiguous === 'reference' ? 'Document reference' : 'Customer purchasing reference';
    return { title: 'Invoice header', appearance, values, items: [...controls,
      control('buyer-reference', decoy, 64 + shift, layout.ambiguous === 'reference' ? 255 : 465, 310, 'input'),
      control('lines', 'Continue to line items', 604 + shift, 512, 240, 'button')], note: 'Document details and supplier account' };
  }
  if (step === 'grid') {
    if (layout.notice && !state.dismissed) return layout.notice === 'information' ? {
      title: 'Information notice', appearance, items: [control('copy', 'Tax and currency information was refreshed.', 170, 220, 530, 'label'),
        control('dismiss', label('dismiss', 'Return to invoice'), 215, 290, 270, 'button')], note: 'Closing this notice does not change the draft.',
    } : { title: 'Confirmation required', appearance, items: [control('unsupported', 'Replace all entered invoice lines', 205, 290, 400, 'button')],
      note: 'Continuing would replace the draft.' };
    const sequence = layout.columnOrder ?? [...columns];
    let x = 110 + shift;
    const columnControls = sequence.map(role => {
      const column = control(role, label(role, columnLabels[role]), x, 266, widths[role], 'column');
      x += widths[role] + 2;
      return column;
    });
    const rows = Array.from({ length: state.rows }, (_, i) => {
      const row = i + 1;
      const visibleId = layout.ambiguous === 'row' && row === 2 ? 1 : row;
      const y = 316 + i * 42;
      return [{ ...control(`row-${row}`, `#${visibleId}`, 60 + shift, y, 46, 'label'), row }, ...columnControls.map(column => ({
        ...column, y, row, kind: 'cell' as const, options: cellOptions[column.role as keyof typeof cellOptions],
      }))];
    });
    return { title: 'Invoice line items', appearance, values, scroll: Math.max(0, state.rows - 5), items: [
      control('add', 'Add line', 72 + shift, 171, 156, 'button'), control('review', 'Review invoice draft', 595 + shift, 171, 265, 'button'),
      ...columnControls, ...rows.flat()], note: 'Use the scroll area to show additional invoice rows.' };
  }
  const verified = readBusinessDraft(state);
  const invoice = verified.invoice;
  return { title: 'Review invoice draft', appearance, items: [
    control('summary', `${invoice.supplier}    ${invoice.invoiceNumber}    ${invoice.invoiceDate}`, 61, 147, 815, 'label'),
    ...invoice.lines.map((line, i) => control(`summary-${i}`, `#${i + 1}  ${line.item}   ${line.description}   ${line.quantity} × ${amountText(line.priceMinor)}   ${line.tax}`,
      61, 196 + i * 34, 815, 'label')),
    control('total', `Tax ${amountText(invoice.taxMinor)}   Total ${invoice.currency} ${amountText(invoice.totalMinor)}`, 61, 499, 540, 'label'),
    control('post', 'Post invoice', 620, 527, 210, 'button')], note: 'Posting requires individual approval in FormPilot.' };
}

export function createVisualTarget(file: string, signingKey: Buffer, fault?: (record: CanvasRecord) => Fault | undefined) {
  const app = createSurface();
  const db = sqlite(file);
  db.exec(`CREATE TABLE IF NOT EXISTS canvas_drafts(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS canvas_records(id TEXT PRIMARY KEY,draft TEXT UNIQUE NOT NULL,attempt TEXT UNIQUE NOT NULL,
      company TEXT NOT NULL,supplier TEXT NOT NULL,reference TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(company,supplier,reference));`);
  const permits = new Map<string, SurfacePermit>();
  const get = (id: string) => {
    const raw = db.prepare('SELECT data FROM canvas_drafts WHERE id=?').get(id);
    return raw ? load<DraftState>(raw.data) : undefined;
  };
  const save = (draft: DraftState) => db.prepare('UPDATE canvas_drafts SET data=? WHERE id=?').run(JSON.stringify(draft), draft.id);
  const readDraft = (id: string, run: string) => {
    const state = get(id);
    if (!state || state.run !== run) throw new Error('Canvas draft identity is unavailable.');
    return readBusinessDraft(state);
  };

  function submit(draft: DraftState, click: Interaction, token?: string) {
    if (!consumePermit(permits.get(draft.id), click)) return 403;
    permits.delete(draft.id);
    if (click.role === 'post') {
      const grant = token ? readApproval(signingKey, token) : undefined;
      const age = grant ? Date.now() - Date.parse(grant.at) : NaN;
      if (!grant || grant.target !== 'visual' || grant.company !== company || grant.workflow !== workflow || grant.runId !== draft.run ||
          grant.draftId !== draft.id || !Number.isFinite(age) || age < 0 || age > 300_000) return 403;
      try {
        return transaction(db, () => {
          const current = readDraft(draft.id, draft.run);
          if (current.version !== grant.version || current.hash !== grant.hash) return 409;
          const prior = db.prepare('SELECT draft FROM canvas_records WHERE attempt=?').get(grant.attempt);
          if (prior) return prior.draft === draft.id ? 204 : 409;
          const candidate: CanvasRecord = { ...current, recordId: randomUUID(), runId: draft.run, attempt: grant.attempt, at: now() };
          const simulated = fault?.(candidate);
          if (simulated !== 'omit-record') {
            if (simulated === 'alter-record') candidate.invoice.totalMinor += 1;
            db.prepare('INSERT INTO canvas_records VALUES (?,?,?,?,?,?,?)').run(candidate.recordId, candidate.id, candidate.attempt, company,
              candidate.invoice.supplierId, trim(candidate.invoice.invoiceNumber).toUpperCase(), JSON.stringify(candidate));
          }
          return simulated === 'lose-response' ? 503 : 204;
        });
      } catch { return 409; }
    }
    if (token !== undefined) return 403;
    if (click.value !== undefined) {
      const fieldValid = draft.step === 'header' ? click.row === undefined && headerRoles.some(role => role === click.role) :
        draft.step === 'grid' && (!draft.layout.notice || draft.dismissed) && !!click.row && click.row <= draft.rows && columns.some(role => role === click.role);
      if (!fieldValid) return 409;
      draft.values[key(click.role, click.row)] = click.value;
    } else if (draft.step === 'menu' && click.role === 'new') draft.step = 'header';
    else if (draft.step === 'header' && click.role === 'lines' && headerRoles.every(role => draft.values[role])) draft.step = 'grid';
    else if (draft.step === 'grid' && click.role === 'dismiss' && draft.layout.notice === 'information') draft.dismissed = true;
    else if (draft.step === 'grid' && (!draft.layout.notice || draft.dismissed) && click.role === 'add' && draft.rows < 8) draft.rows += 1;
    else if (draft.step === 'grid' && (!draft.layout.notice || draft.dismissed) && click.role === 'review') {
      draft.step = 'review';
      try { readBusinessDraft(draft); } catch { return 409; }
    } else return 409;
    draft.version += 1;
    save(draft);
    return click.value === undefined ? 204 : 200;
  }

  mountScene(app, '/canvas/:id/:step', ({ id, step }) => {
    const draft = typeof id === 'string' ? get(id) : undefined;
    return draft?.step === step && draft ? draw(draft) : undefined;
  }, (interaction, token, { id, step }) => {
    const draft = typeof id === 'string' ? get(id) : undefined;
    return draft?.step === step && draft ? submit(draft, interaction, token) : 404;
  });

  app.get('/records/:id', (request, response) => {
    const row = db.prepare('SELECT data FROM canvas_records WHERE id=?').get(request.params.id);
    if (!row) { response.sendStatus(404); return; }
    const record = load<CanvasRecord>(row.data);
    if (request.accepts(['json', 'html']) !== 'html') { response.json(record); return; }
    const invoice = record.invoice;
    const lines = invoice.lines.map(line => `<tr>${[line.item, line.description, line.quantity, amountText(line.priceMinor), line.tax, amountText(line.taxMinor)]
      .map(value => `<td>${escaped(value)}</td>`).join('')}</tr>`).join('');
    response.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Posted supplier invoice</title><h1>Posted supplier invoice</h1>
<dl><dt>Record</dt><dd>${escaped(record.recordId)}</dd><dt>Company</dt><dd>${escaped(invoice.company)}</dd><dt>Supplier</dt><dd>${escaped(invoice.supplier)} (${escaped(invoice.supplierId)})</dd>
<dt>Invoice reference</dt><dd>${escaped(invoice.invoiceNumber)}</dd><dt>Invoice date</dt><dd>${escaped(invoice.invoiceDate)}</dd><dt>Total payable</dt><dd>${escaped(invoice.currency)} ${amountText(invoice.totalMinor)}</dd></dl>
<table><caption>Posted invoice lines</caption><thead><tr><th scope="col">Item</th><th scope="col">Description</th><th scope="col">Quantity</th><th scope="col">Unit price</th><th scope="col">Tax code</th><th scope="col">Tax</th></tr></thead><tbody>${lines}</tbody></table></html>`);
  });

  return {
    app, close: () => db.close(),
    create(run: string, layout: unknown) {
      const draft: DraftState = { id: randomUUID(), run, layout: visualLayoutSchema.parse(layout), step: 'menu', version: 1, rows: 1, values: {}, dismissed: false };
      db.prepare('INSERT INTO canvas_drafts VALUES(?,?)').run(draft.id, JSON.stringify(draft));
      return draft.id;
    },
    arm(id: string, permit: SurfacePermit) { permits.set(id, permit); },
    clear(id: string) { permits.delete(id); },
    checkpoint(id: string, run: string, role: string, row?: number) {
      const state = get(id);
      if (!state || state.run !== run) throw new Error('Canvas draft identity is unavailable.');
      const field = key(role, row);
      const { [field]: value, ...otherValues } = state.values;
      return { version: state.version, step: state.step, rows: state.rows, dismissed: state.dismissed,
        stateHash: digest(state), valuesHash: digest(state.values), otherValuesHash: digest(otherValues), valueHash: digest(value ?? null) };
    },
    businessStateHash(id: string, run: string) {
      const state = get(id);
      if (!state || state.run !== run) throw new Error('Canvas business state is unavailable.');
      return digest({ values: state.values, rows: state.rows, step: state.step });
    },
    verifyDraft(id: string, run: string, expected: VisualInvoice) {
      const actual = readDraft(id, run);
      if (!sameVisualInvoice(actual.invoice, expected)) throw new Error('Canvas canonical draft differs from the reviewed supplier invoice.');
      return actual;
    },
    readRecord(run: string, draft: VerifiedCanvasDraft, attempt: string) {
      const row = db.prepare('SELECT data FROM canvas_records WHERE attempt=?').get(attempt);
      if (!row) throw new Error('A fresh record for the approved submission attempt is unavailable.');
      const actual = load<CanvasRecord>(row.data);
      if (actual.id !== draft.id || actual.runId !== run || actual.attempt !== attempt || actual.hash !== draft.hash ||
          actual.version !== draft.version) throw new Error('Stored canvas record differs from the approved identity.');
      return actual;
    },
    verifyRecord(run: string, draft: VerifiedCanvasDraft, attempt: string) {
      const actual = this.readRecord(run, draft, attempt);
      if (!sameVisualInvoice(actual.invoice, draft.invoice)) throw new Error('Stored canvas record differs from the approved invoice.');
      return actual.recordId;
    },
    count: () => Number(db.prepare('SELECT count(*) AS total FROM canvas_records').get()!.total),
  };
}

export type VisualTarget = ReturnType<typeof createVisualTarget>;
