import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Editor } from '../src/invoice.ts';
import type { Event, Layout, Run, Status } from '../src/store.ts';

export const root = resolve(import.meta.dirname, '../..');
export type Detail = { run: Run; events: Event[]; usage: { total: number; extraction: number; recovery: number; estimatedNanodollars: number }; erpOrigin: string };

export async function pdfFixture(data: Editor, pageCount = 1) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let index = 0; index < pageCount; index++) {
    const page = pdf.addPage([595, 842]);
    page.drawText('Supplier invoice', { x: 48, y: 775, font, size: 23 });
    for (const [offset, label] of [
      `Supplier: ${data.supplier}`, `Invoice reference: ${data.invoiceNumber}`, `Invoice date: ${data.invoiceDate}`,
      'Purchase order: PO-77831', `Invoice currency: ${data.currency}`, `Total payable: ${data.currency} ${data.total}`,
      'Synthetic local evaluation document',
    ].entries()) page.drawText(label, { x: 48, y: 720 - offset * 35, font, size: 15 });
  }
  return Buffer.from(await pdf.save());
}

export async function call<T>(origin: string, route: string, method = 'GET', payload?: unknown, pdfName = 'synthetic.pdf') {
  const request: RequestInit = payload instanceof Uint8Array ? { headers: { origin, 'content-type': 'application/pdf', 'x-document-name': pdfName }, body: Buffer.from(payload) } :
    { headers: { origin, 'content-type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload) };
  const response = await fetch(origin + route, { method, ...request });
  return { status: response.status, data: await response.json() as T };
}

export async function awaitRun(origin: string, id: string, status: Status | Status[]) {
  const expected = Array.isArray(status) ? status : [status];
  const end = Date.now() + 90_000;
  while (Date.now() < end) {
    const { data, status: responseStatus } = await call<Detail>(origin, `/api/runs/${id}`);
    if (responseStatus !== 200) throw new Error(`Run fetch failed (${responseStatus}).`);
    if (expected.includes(data.run.status)) return data;
    if (['needs-review', 'failed', 'submission-unknown'].includes(data.run.status)) {
      throw new Error(`Unexpected run status ${data.run.status}: ${data.run.failure}`);
    }
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${expected.join(' or ')}.`);
}

export function doApprove(origin: string, run: Run) {
  return call<Detail>(origin, `/api/runs/${run.id}/approve`, 'POST', { accept: true,
    draftId: run.draft?.id, version: run.draft?.version, hash: run.draft?.hash });
}

export function doStart(origin: string, id: string, layout: Layout, mode = 'baseline') {
  return call<Detail>(origin, `/api/runs/${id}/start`, 'POST', { layout, mode, cache: true });
}
