import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { z } from 'zod';

export const maxPdfBytes = 5 * 1024 * 1024;
export const invoiceKeys = ['supplier', 'invoiceNumber', 'invoiceDate', 'currency', 'total'] as const;
export const currencies = ['MYR', 'USD', 'EUR', 'SGD', 'GBP'] as const;
export const editorSchema = z.strictObject(Object.fromEntries(invoiceKeys.map(key => [key, z.string().max(160)])) as Record<(typeof invoiceKeys)[number], z.ZodString>);
export type Editor = z.infer<typeof editorSchema>;
export const rawExtractionSchema = z.strictObject(Object.fromEntries(invoiceKeys.map(key => [key, z.string().max(160).nullable()])) as Record<(typeof invoiceKeys)[number], z.ZodNullable<z.ZodString>>);
export const invoiceSchema = z.strictObject({
  supplier: z.string().min(1).max(160), invoiceNumber: z.string().min(1).max(160), invoiceDate: z.iso.date(),
  currency: z.enum(currencies), totalMinor: z.int().positive().max(99_999_999_999),
});
export type Invoice = z.infer<typeof invoiceSchema>;
export function editorFromExtraction(raw: z.infer<typeof rawExtractionSchema>): Editor {
  return editorSchema.parse(Object.fromEntries(invoiceKeys.map(key => [key, raw[key] ?? ''])));
}

export const trim = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
export const amountText = (minor: number) => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
export const fieldsFromInvoice = (invoice: Invoice): Editor => ({ supplier: invoice.supplier, invoiceNumber: invoice.invoiceNumber,
  invoiceDate: invoice.invoiceDate, currency: invoice.currency, total: amountText(invoice.totalMinor) });

export function moneyMinor(value: string): number | undefined {
  const match = /^(\d{1,9}|\d{1,3}(?:,\d{3}){1,2})(?:\.(\d{1,2}))?$/.exec(trim(value));
  if (!match) return undefined;
  return Number(match[1].replaceAll(',', '')) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

export function validateEditor(input: Editor) {
  const supplier = trim(input.supplier);
  const invoiceNumber = trim(input.invoiceNumber);
  const invoiceDate = trim(input.invoiceDate).replace(/^(\d{4})\/(\d{2})\/(\d{2})$/, '$1-$2-$3');
  const enteredCurrency = trim(input.currency).toUpperCase();
  const currency = enteredCurrency === 'RM' ? 'MYR' : enteredCurrency;
  const totalMinor = moneyMinor(input.total);
  const parsed = invoiceSchema.safeParse({ supplier, invoiceNumber, invoiceDate, currency, totalMinor });
  const errors: Partial<Record<keyof Editor, string>> = {};
  if (!parsed.success) {
    const messages = { supplier: 'Enter supplier name.', invoiceNumber: 'Enter invoice reference.', invoiceDate: 'Enter a valid date (YYYY-MM-DD).',
      currency: `Select a supported currency (${currencies.join(', ')}).`, totalMinor: 'Enter a positive amount with up to two decimal places.' };
    for (const issue of parsed.error.issues) {
      const field = issue.path[0] as keyof typeof messages;
      errors[field === 'totalMinor' ? 'total' : field] = messages[field];
    }
  }
  if (supplier && supplier.toLowerCase() === invoiceNumber.toLowerCase()) errors.invoiceNumber = 'Supplier and reference require distinct business values.';
  return { errors, invoice: parsed.success && !Object.keys(errors).length ? parsed.data : undefined };
}

export async function pdfPages(bytes: Buffer) {
  if (!bytes.length || bytes.length > maxPdfBytes) throw new Error('Upload a PDF of at most 5 MB.');
  if (!/^%PDF-\d\.\d/.test(bytes.subarray(0, 12).toString('ascii')) || !/%%EOF\s*$/.test(bytes.subarray(-1024).toString('latin1'))) {
    throw new Error('The uploaded file is not a complete PDF.');
  }
  let pages: number;
  try {
    const document = await PDFDocument.load(bytes, { throwOnInvalidObject: true, updateMetadata: false });
    if (document.isEncrypted) throw new Error();
    pages = document.getPageCount();
  } catch {
    throw new Error('The PDF is corrupt, encrypted or unsupported.');
  }
  if (pages < 1 || pages > 3) throw new Error('Use a PDF containing one to three pages.');
  return pages;
}

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const invoiceIdentity = (invoice: Invoice) => [invoice.supplier, invoice.invoiceNumber].map(value => trim(value).toUpperCase());
export const eqInvoice = (actual: Invoice, expected: Invoice) => digest(fieldsFromInvoice(actual)) === digest(fieldsFromInvoice(expected));
