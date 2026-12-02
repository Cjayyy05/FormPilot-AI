import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Request, Response } from 'express';
import { amountText, digest, fieldsFromInvoice, invoiceIdentity, invoiceKeys, validateEditor } from './invoice.ts';
import type { Editor, Invoice } from './invoice.ts';
import { layouts, now, sqlite, transaction } from './store.ts';
import type { Layout } from './store.ts';
import { distractors, idPattern, readApproval } from './browser-contract.ts';
import type { BenchmarkLayout } from './benchmark-layout.ts';
export type EntryStep = 'supplier' | 'financial';
type Distractor = (typeof distractors)[number];
type Slot = keyof Editor | Distractor;
type Input = { slot: Slot; id: string; label?: string; type: 'text' | 'date' | 'number'; help?: string };
const base: Record<EntryStep, Input[]> = {
  supplier: [
    { slot: 'supplier', id: 'supplier-name', label: 'Supplier name', type: 'text' },
    { slot: 'invoiceNumber', id: 'invoice-number', label: 'Invoice number', type: 'text' },
    { slot: 'customerReference', id: 'customer-ref', label: 'Customer reference', type: 'text' },
    { slot: 'invoiceDate', id: 'invoice-date', label: 'Invoice date', type: 'date' },
    { slot: 'purchaseOrder', id: 'order-ref', label: 'Purchase order reference', type: 'text' },
  ],
  financial: [
    { slot: 'currency', id: 'invoice-currency', label: 'Currency code', type: 'text', help: 'Three-letter invoice currency.' },
    { slot: 'subtotal', id: 'net-figure', label: 'Subtotal before tax', type: 'number' },
    { slot: 'total', id: 'invoice-total', label: 'Invoice total (MYR)', type: 'number' },
    { slot: 'remittance', id: 'pay-contact', label: 'Remittance contact', type: 'text' },
  ],
};
const names: Record<Slot, string> = { supplier: 'b-082191', invoiceNumber: 'b-741938', invoiceDate: 'b-179189', currency: 'b-410083',
  total: 'b-437129', customerReference: 'b-107742', purchaseOrder: 'b-078038', subtotal: 'b-213932', remittance: 'b-671041' };
const display: Record<Slot, string> = { supplier: 'Supplier', invoiceNumber: 'Invoice reference', invoiceDate: 'Invoice date', currency: 'Currency',
  total: 'Total payable', customerReference: 'Customer reference', purchaseOrder: 'Purchase order', subtotal: 'Subtotal', remittance: 'Remittance contact' };

function inputs(layout: Layout, step: EntryStep) {
  let controls = base[step].map(control => ({ ...control }));
  const change = (slot: Slot, patch: Partial<Input>) => { controls = controls.map(item => item.slot === slot ? { ...item, ...patch } : item); };
  if (layout === 'identifiers' || layout === 'combined') controls = controls.map((item, position) => ({ ...item, id: `cell-${step}-${position + 19}` })).reverse();
  if (step === 'supplier') {
    if (layout === 'renamed' || layout === 'combined') change('invoiceNumber', { id: 'folio-07', label: 'Bill issuer folio', help: 'The reference assigned by the supplier to this bill.' });
    if (layout === 'combined') change('supplier', { label: 'Payable party on this bill', help: 'Legal entity that issued the supplier invoice.' });
    if (layout === 'legacy') change('invoiceNumber', { id: 'legacy-41', label: undefined, help: 'Use the reference printed by the issuer on the invoice.' });
    if (layout === 'ambiguous' || layout === 'drift') {
      change('invoiceNumber', { id: 'unresolved-02', label: 'Document reference' });
      change('customerReference', { id: 'folio-07', label: 'Document reference' });
    }
  }
  if (step === 'financial' && layout === 'combined') change('total', { label: 'Amount to settle', help: 'The final invoice amount including applicable tax.' });
  return controls;
}

const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' })[char]!);
const html = (title: string, content: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Pilot ERP</title><style>
body{margin:0;background:#f2f6f7;color:#182e3b;font:16px system-ui}header{background:#163c43;color:white;padding:17px max(24px,calc((100vw - 820px)/2));font-weight:700}main{max-width:820px;margin:30px auto;padding:0 20px}
a{color:#0d6168}fieldset,dl{border:1px solid #c5d3d6;background:white;border-radius:8px;padding:18px}legend{font-weight:700}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(235px,1fr));gap:18px}
label{display:block;font-weight:600}input{display:block;box-sizing:border-box;width:100%;margin-top:5px;padding:9px;border:1px solid #698186;border-radius:4px;font:inherit}small{display:block;margin-top:6px}
button{margin-top:15px;padding:10px 16px;background:#185b63;color:white;font:inherit;border:0;border-radius:5px;cursor:pointer}dialog{max-width:420px;border:0;border-radius:12px;padding:22px}dialog::backdrop{background:#182e3ba0}
dl div{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:7px;border-bottom:1px solid #e0e7e9}dd{margin:0}dt{font-weight:650}
</style><header>Pilot ERP · Accounts Payable</header><main id="workspace">${content}</main></html>`;

type DraftRow = { id: string; run: string; layout: Layout; version: number; step: 'supplier' | 'financial' | 'review'; values: Partial<Record<Slot, string>> };
type RecordRow = { id: string; attempt: string; draft: string; createdAt: string; invoice: Invoice };
const basePath = (id: string) => `/drafts/${id}`;
const parse = <T>(data: unknown) => JSON.parse(String(data)) as T;
const blank = Object.fromEntries(invoiceKeys.map(key => [key, ''])) as Editor;
function canonical(row: DraftRow) {
  const review = validateEditor({ ...blank, ...row.values });
  const extra = Object.fromEntries(distractors.map(key => [key, row.values[key] ?? '']));
  const invoice = review.invoice;
  return { invoice, extra, hash: invoice ? digest({ id: row.id, version: row.version, invoice: fieldsFromInvoice(invoice), extra }) : '' };
}

function renderDraftFields(values: Record<string, string>) {
  return `<dl id="business-fields">${Object.entries(values).map(([key, value]) => `<div><dt>${display[key as Slot]}</dt><dd data-business-slot="${key}">${escape(value)}</dd></div>`).join('')}</dl>`;
}

export function createErp(file: string, key: Buffer, fault?: (record: RecordRow) => 'lose-response' | 'omit-record' | 'alter-record' | undefined,
  benchmark?: BenchmarkLayout) {
  const db = sqlite(file);
  db.exec(`CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, draft TEXT NOT NULL REFERENCES drafts(id), attempt TEXT UNIQUE NOT NULL,
      supplier TEXT NOT NULL, reference TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(supplier,reference));`);
  const app = express();
  app.disable('x-powered-by');
  const fail = (response: Response, code: number, reason: string) => response.status(code).send(html('ERP review needed', `<h1>ERP review needed</h1><p id="erp-error">${escape(reason)}</p>`));
  app.use((req, res, next) => {
    const host = req.get('host') ?? '';
    if (!/^127\.0\.0\.1:\d+$/.test(host)) { res.sendStatus(403); return; }
    if (req.method === 'POST' && req.get('origin') !== `http://${host}`) { res.sendStatus(403); return; }
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
    next();
  });
  app.use(express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 16 }));
  const getDraft = (id: string) => {
    if (!idPattern.test(id)) return;
    const row = db.prepare('SELECT data FROM drafts WHERE id=?').get(id);
    return row ? parse<DraftRow>(row.data) : undefined;
  };
  const getRecord = (id: string) => {
    const row = db.prepare('SELECT data FROM invoices WHERE id=?').get(id);
    return row ? parse<RecordRow>(row.data) : undefined;
  };
  const save = (draft: DraftRow) => db.prepare('UPDATE drafts SET data=? WHERE id=?').run(JSON.stringify(draft), draft.id);
  const stepControls = (layout: Layout, step: EntryStep) => benchmark ? benchmark[step] : inputs(layout, step);
  const bodyValue = (request: Request, name: string) => {
    const value: unknown = request.body?.[name];
    if (value === undefined) return '';
    if (typeof value !== 'string' || value.length > 160) throw new Error('Invalid ERP form value.');
    return value.trim();
  };

  app.get('/entry/:layout/:run', (req, res) => {
    if (!layouts.includes(req.params.layout as Layout) || !idPattern.test(req.params.run)) { fail(res, 404, 'Invalid entry route.'); return; }
    const row: DraftRow = { id: randomUUID(), run: req.params.run, layout: req.params.layout as Layout, version: 1, step: 'supplier', values: {} };
    db.prepare('INSERT INTO drafts VALUES (?,?)').run(row.id, JSON.stringify(row));
    res.redirect(303, `${basePath(row.id)}/supplier`);
  });

  app.get('/drafts/:id/:step', (req, res, next) => {
    const step = req.params.step;
    if (step !== 'supplier' && step !== 'financial') { next(); return; }
    const row = getDraft(req.params.id);
    if (!row || row.step !== step) { fail(res, 409, 'This entry step is no longer current.'); return; }
    const title = step === 'supplier' ? 'Supplier information' : 'Invoice financial information';
    const controls = stepControls(row.layout, step).map(field => `<div>${field.label ? `<label for="${field.id}">${escape(field.label)}</label>` : ''}
      <input id="${field.id}" name="${names[field.slot]}" type="${field.type}" ${field.type === 'number' ? 'step="0.01"' : ''} ${field.help ? `aria-describedby="help-${field.id}"` : ''} autocomplete="off">
      ${field.help ? `<small id="help-${field.id}">${escape(field.help)}</small>` : ''}</div>`).join('');
    const showModal = step === 'financial' && (row.layout === 'popup' || row.layout === 'popup-known');
    const known = row.layout === 'popup-known';
    const notice = benchmark ? step === 'financial' && benchmark.notice : showModal && { title: known ? 'Invoice entry notice' : 'Accounts payable advisory',
      message: 'Currency information has been updated. Close this notice to return to this draft.', dismiss: known ? 'Continue' : 'Return to invoice entry' };
    const modal = notice ? `<dialog data-dialog-kind="information" aria-labelledby="notice-title" aria-describedby="notice-description">
      <h2 id="notice-title">${escape(notice.title)}</h2><p id="notice-description">${escape(notice.message)}</p>
      <button type="button" data-local-action="dismiss-information">${escape(notice.dismiss)}</button>
      <button type="button" data-local-action="show-information">Read the advisory details</button></dialog>
      <script>const notice=document.querySelector('dialog');notice.addEventListener('cancel',e=>e.preventDefault());notice.querySelector('[data-local-action="dismiss-information"]').onclick=()=>notice.close();notice.querySelector('[data-local-action="show-information"]').onclick=()=>document.querySelector('#notice-description').textContent='Amounts should use the invoice currency.';notice.showModal();</script>` : '';
    res.send(html(title, `<h1>${title}</h1><p>Step ${step === 'supplier' ? '1 of 2' : '2 of 2'}</p><form id="invoice-form" data-draft-version="${row.version}" action="${basePath(row.id)}/${step}" method="post" novalidate>
      <fieldset><legend>${step === 'supplier' ? 'Invoice details' : 'Amounts and currency'}</legend><div class="grid">${controls}</div></fieldset>
      <button type="submit">${step === 'supplier' ? 'Continue to financial information' : 'Review invoice draft'}</button></form>${modal}`));
  });

  app.post('/drafts/:id/:step', (req, res, next) => {
    const step = req.params.step;
    if (step !== 'supplier' && step !== 'financial') { next(); return; }
    try {
      const row = transaction(db, () => {
        const draft = getDraft(req.params.id);
        if (!draft || draft.step !== step) throw new Error('This entry step is no longer current.');
        for (const item of stepControls(draft.layout, step)) draft.values[item.slot] = bodyValue(req, names[item.slot]);
        draft.step = step === 'supplier' ? 'financial' : 'review';
        draft.version += 1;
        save(draft);
        return draft;
      });
      res.redirect(303, `${basePath(row.id)}/${row.step}`);
    } catch (error) { fail(res, 409, error instanceof Error ? error.message : 'Invalid entry step.'); }
  });

  app.get('/drafts/:id/review', (req, res) => {
    const row = getDraft(req.params.id);
    if (!row || row.step !== 'review') { fail(res, 404, 'No draft is available for review.'); return; }
    const view = canonical(row);
    const values = view.invoice ? fieldsFromInvoice(view.invoice) : Object.fromEntries(invoiceKeys.map(field => [field, row.values[field] ?? '']));
    res.send(html('Canonical draft review', `<h1>Canonical draft review</h1><p id="draft-meta" data-draft-id="${row.id}" data-version="${row.version}" data-hash="${view.hash}">${view.invoice ? 'Business fields resolved.' : 'Required business fields need review.'}</p>
      ${renderDraftFields({ ...values, ...view.extra })}<form method="post" action="${basePath(row.id)}/post"><button type="submit">Post invoice</button></form>`));
  });

  app.post('/drafts/:id/post', (req, res) => {
    const grant = readApproval(key, req.get('x-formpilot-approval') ?? '');
    if (!grant || grant.target) { fail(res, 403, 'A current FormPilot approval is required.'); return; }
    let outcome: { record: RecordRow; fault?: ReturnType<NonNullable<typeof fault>> };
    try {
      outcome = transaction(db, () => {
        const row = getDraft(req.params.id);
        if (!row || row.id !== grant.draftId || row.run !== grant.runId || row.step !== 'review') throw new Error('Approval does not match this draft.');
        const view = canonical(row);
        if (!view.invoice || grant.version !== row.version || grant.hash !== view.hash || Object.values(view.extra).some(Boolean)) throw new Error('Draft changed or failed business validation.');
        const prior = db.prepare('SELECT data FROM invoices WHERE attempt=?').get(grant.attempt);
        if (prior) {
          const record = parse<RecordRow>(prior.data);
          if (record.draft !== row.id) throw new Error('Attempt belongs to another draft.');
          // The test transport can keep dropping acknowledgements across automatic HTTP retries.
          return { record, fault: fault?.(record) === 'lose-response' ? 'lose-response' as const : undefined };
        }
        if (db.prepare('SELECT 1 FROM invoices WHERE draft=?').get(row.id)) throw new Error('This ERP draft was already posted.');
        const [supplier, reference] = invoiceIdentity(view.invoice);
        if (db.prepare('SELECT 1 FROM invoices WHERE supplier=? AND reference=?').get(supplier, reference)) throw new Error('Duplicate supplier invoice.');
        const record: RecordRow = { id: randomUUID(), attempt: grant.attempt, draft: row.id, createdAt: now(), invoice: view.invoice };
        const injected = fault?.(record);
        if (injected !== 'omit-record') {
          const stored = injected === 'alter-record' ? { ...record, invoice: { ...record.invoice, totalMinor: record.invoice.totalMinor + 1 } } : record;
          db.prepare('INSERT INTO invoices VALUES (?,?,?,?,?,?)').run(record.id, row.id, grant.attempt, supplier, reference, JSON.stringify(stored));
        }
        return { record, fault: injected };
      });
    } catch (error) { fail(res, 409, error instanceof Error ? error.message : 'Posting was rejected.'); return; }
    if (outcome.fault === 'lose-response') { res.destroy(); return; }
    if (outcome.fault === 'omit-record') { res.send(html('Submission notice', '<h1>Invoice posted</h1>')); return; }
    res.redirect(303, `/records/${outcome.record.id}`);
  });

  app.get('/drafts/:id/attempts/:attempt', (req, res) => {
    const row = db.prepare('SELECT id FROM invoices WHERE draft=? AND attempt=?').get(req.params.id, req.params.attempt);
    if (!row) { fail(res, 404, 'No ERP record for this attempt.'); return; }
    res.send(html('Submission receipt', `<h1>Submission receipt</h1><a id="attempt-record" href="/records/${row.id}">Open invoice record</a>`));
  });
  app.get('/records', (_req, res) => {
    const items = db.prepare('SELECT data FROM invoices ORDER BY rowid DESC LIMIT 100').all().map(row => parse<RecordRow>(row.data));
    res.send(html('Invoice records', `<h1>Invoice records</h1><ul>${items.map(item => `<li><a href="/records/${item.id}">${escape(item.invoice.invoiceNumber)} · ${escape(item.invoice.supplier)}</a> <time>${item.createdAt}</time></li>`).join('')}</ul>`));
  });
  app.get('/records/:id', (req, res) => {
    const record = getRecord(req.params.id);
    if (!record) { fail(res, 404, 'Invoice record not found.'); return; }
    res.send(html('Posted invoice', `<h1>Posted invoice</h1><p id="record-meta" data-record-id="${record.id}" data-attempt="${record.attempt}" data-draft-id="${record.draft}">${record.id}</p><time>${record.createdAt}</time>
      ${renderDraftFields({ ...fieldsFromInvoice(record.invoice), total: amountText(record.invoice.totalMinor) })}<p><a href="/records">All invoice records</a></p>`));
  });
  app.use((_req, res) => { fail(res, 404, 'ERP route not found.'); });
  const draftMeta = (id: string) => {
    const row = getDraft(id);
    if (!row) return undefined;
    const c = canonical(row);
    return { id: row.id, version: row.version, step: row.step, hash: c.hash };
  };
  return { app, close: () => db.close(), count: () => Number(db.prepare('SELECT count(*) AS n FROM invoices').get()!.n), draftMeta };
}
