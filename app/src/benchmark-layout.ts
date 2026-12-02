import { z } from 'zod';
import { distractors } from './browser-contract.ts';
import { invoiceKeys } from './invoice.ts';

const label = z.string().trim().min(1).max(120);
const optionalLabel = z.string().trim().max(120).transform(value => value || undefined).optional();
const noticeMessage = z.string().trim().min(1).max(300);
const control = z.strictObject({ slot: z.enum([...invoiceKeys, ...distractors]), id: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/),
  label: optionalLabel, type: z.enum(['text', 'date', 'number']), help: label.optional() });
export const benchmarkLayout = z.strictObject({ supplier: z.array(control).min(3).max(10), financial: z.array(control).min(2).max(10),
  notice: z.strictObject({ title: label, message: noticeMessage, dismiss: label }).optional(),
}).superRefine((value, ctx) => {
  for (const [step, required] of [['supplier', ['supplier', 'invoiceNumber', 'invoiceDate']], ['financial', ['currency', 'total']]] as const) {
    const allowed: string[] = step === 'supplier' ? [...required, 'customerReference', 'purchaseOrder'] : [...required, 'subtotal', 'remittance'];
    const controls = value[step];
    if (new Set(controls.map(field => field.id)).size !== controls.length || new Set(controls.map(field => field.slot)).size !== controls.length ||
      required.some(slot => !controls.some(field => field.slot === slot)) || controls.some(field => !allowed.includes(field.slot) ||
        ['invoice-form', 'workspace'].includes(field.id) || field.id.startsWith('help-') ||
        (field.slot === 'currency' && !field.label))) ctx.addIssue({ code: 'custom', path: [step], message: 'Invalid step controls' });
  }
});
export type BenchmarkLayout = z.infer<typeof benchmarkLayout>;
