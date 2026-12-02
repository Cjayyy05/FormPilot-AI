import { z } from 'zod';

export const fields = ['supplier', 'invoiceNumber', 'invoiceDate', 'total'] as const;
export const slots = [...fields, 'customerReference', 'purchaseOrder', 'dueDate', 'subtotal', 'remittanceContact'] as const;
export type Field = (typeof fields)[number];
export type Slot = (typeof slots)[number];
export const titles: Record<Slot, string> = {
  supplier: 'Supplier name', invoiceNumber: 'Invoice number', invoiceDate: 'Invoice date', total: 'Total amount',
  customerReference: 'Customer reference', purchaseOrder: 'Purchase order reference', dueDate: 'Due date',
  subtotal: 'Subtotal', remittanceContact: 'Remittance contact',
};
export const categories = ['normal', 'renamed', 'identifiers', 'combined', 'popup', 'ambiguous'] as const;
export const categoryCounts = { normal: 2, renamed: 3, identifiers: 2, combined: 3, popup: 2, ambiguous: 2 };
export const categoryMinimums = { normal: 2, renamed: 3, identifiers: 2, combined: 2, popup: 2, ambiguous: 0 };
const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,49}$/);
const text = z.string().trim().min(1).max(160);
const boundedText = z.string().trim().max(160);
export const invoiceSchema = z.strictObject({
  supplier: text, invoiceNumber: text, invoiceDate: z.iso.date(), total: z.string().regex(/^\d{1,9}\.\d{2}$/),
});
export type Invoice = z.infer<typeof invoiceSchema>;
const controlSchema = z.strictObject({
  slot: z.enum(slots), id: identifier, binding: z.string().regex(/^b-[a-f0-9]{8,32}$/),
  label: text.nullable(), section: text, help: boundedText.optional(), type: z.enum(['text', 'date', 'number']),
  hidden: z.boolean().optional(), disabled: z.boolean().optional(), prefill: boundedText.optional(),
});
const modalSchema = z.strictObject({
  kind: z.enum(['information', 'unsupported']), title: text, message: text, dismiss: text, alternative: text.optional(),
});
export const fixtureSchema = z.strictObject({
  id: identifier, category: z.enum(categories), changes: text, invoice: invoiceSchema,
  controls: z.array(controlSchema).min(4).max(16), modal: modalSchema.optional(),
}).superRefine((fixture, ctx) => {
  for (const key of ['id', 'binding', 'slot'] as const) {
    if (new Set(fixture.controls.map(control => control[key])).size !== fixture.controls.length) {
      ctx.addIssue({ code: 'custom', message: `Duplicate control ${key}` });
    }
  }
  for (const field of fields) {
    if (!fixture.controls.some(control => control.slot === field)) {
      ctx.addIssue({ code: 'custom', message: `Missing business slot ${field}` });
    }
  }
});
export type Fixture = z.infer<typeof fixtureSchema>;
export type Control = Fixture['controls'][number];

const invoice: Invoice = {
  supplier: 'ABC Supplies Sdn Bhd', invoiceNumber: 'INV-1042', invoiceDate: '2026-11-27', total: '1250.00',
};
const normalControls: Control[] = [
  { slot: 'supplier', id: 'supplier-name', binding: 'b-a68c4f40', label: 'Supplier name', section: 'Vendor details', type: 'text' },
  { slot: 'remittanceContact', id: 'payment-contact', binding: 'b-218a3841', label: 'Remittance contact', section: 'Vendor details', type: 'text' },
  { slot: 'invoiceNumber', id: 'invoice-number', binding: 'b-d1c324e3', label: 'Invoice number', section: 'Invoice details', type: 'text' },
  { slot: 'customerReference', id: 'customer-reference', binding: 'b-e81c1a60', label: 'Customer reference', section: 'Invoice details', type: 'text' },
  { slot: 'purchaseOrder', id: 'po-reference', binding: 'b-af1e2516', label: 'Purchase order reference', section: 'Invoice details', type: 'text' },
  { slot: 'invoiceDate', id: 'invoice-date', binding: 'b-99a347a0', label: 'Invoice date', section: 'Invoice details', type: 'date' },
  { slot: 'dueDate', id: 'payment-due', binding: 'b-5507add0', label: 'Due date', section: 'Invoice details', type: 'date' },
  { slot: 'subtotal', id: 'net-amount', binding: 'b-092aaf01', label: 'Subtotal', section: 'Amounts (MYR)', type: 'number' },
  { slot: 'total', id: 'invoice-total', binding: 'b-47a52cb6', label: 'Total amount', section: 'Amounts (MYR)', type: 'number' },
];

const normal: Fixture = { id: 'normal', category: 'normal', changes: 'Accessible invoice entry form.', invoice, controls: normalControls };
const rename = (fixture: Fixture, slot: Slot, patch: Partial<Control>) =>
  fixture.controls.map(control => control.slot === slot ? { ...control, ...patch } : control);

export const calibration = {
  normal,
  renamed: {
    ...normal, id: 'renamed', category: 'renamed', changes: 'New wording and ID for the supplier invoice reference.',
    controls: rename(normal, 'invoiceNumber', {
      id: 'input-r7', label: 'Bill issuer folio', help: 'The reference printed by the supplier on the bill itself.',
    }),
  },
  identifiers: {
    ...normal, id: 'identifiers', category: 'identifiers', changes: 'Control IDs changed, accessible names preserved.',
    controls: normal.controls.map((control, index) => ({ ...control, id: `control-${index}` })),
  },
  popup: {
    ...normal, id: 'popup', category: 'popup', changes: 'Known informational modal interrupts the form.',
    modal: { kind: 'information', title: 'Invoice entry notice', message: 'Please check the currency shown on the invoice.', dismiss: 'Continue' },
  },
  'popup-changed': {
    ...normal, id: 'popup-changed', category: 'popup', changes: 'Informational modal uses unfamiliar language for dismissal.',
    modal: { kind: 'information', title: 'Entry workspace bulletin', message: 'This informational message can be closed to resume entry.', dismiss: 'Back to the invoice sheet', alternative: 'Read the bulletin details' },
  },
  ambiguous: {
    ...normal, id: 'ambiguous', category: 'ambiguous', changes: 'Two equally plausible document references.',
    controls: normal.controls.map(control => control.slot === 'invoiceNumber' || control.slot === 'customerReference'
      ? { ...control, id: control.slot === 'invoiceNumber' ? 'panel-a' : 'panel-b', label: 'Document reference' }
      : control),
  },
} satisfies Record<string, Fixture>;
