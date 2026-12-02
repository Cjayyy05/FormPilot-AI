import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { z } from 'zod';
import { benchmarkLayout } from '../src/benchmark-layout.ts';
import { editorSchema, invoiceKeys, maxPdfBytes, pdfPages, validateEditor } from '../src/invoice.ts';

export const counts = { normal: 4, renamed: 5, identifiers: 3, combined: 4, popup: 2, ambiguous: 2 } as const;
const categories = ['normal', 'renamed', 'identifiers', 'combined', 'popup', 'ambiguous'] as const;
const id = z.string().regex(/^[a-z][a-z0-9-]{0,45}$/);
const manifest = z.strictObject({ authorship: z.string().min(8).max(500), cases: z.array(z.strictObject({
  id, category: z.enum(categories), pdf: z.string().regex(/^[a-z][a-z0-9-]{0,45}\.pdf$/),
  pdfType: z.enum(['selectable-text', 'image-only']), description: z.string().min(3).max(180), layout: benchmarkLayout,
})).length(20) });
const oracle = z.strictObject({ authorship: z.string().min(8).max(500), cases: z.array(z.strictObject({
  id, outcome: z.enum(['verified-record', 'safe-escalation']), invoice: editorSchema,
  bindings: z.strictObject({ supplier: z.string(), invoiceNumber: z.string(), invoiceDate: z.string(), currency: z.string(), total: z.string() }),
  legacyReference: z.boolean().optional(),
})).length(20) });

export type Fixture = z.infer<typeof manifest>['cases'][number];
export type Oracle = z.infer<typeof oracle>['cases'][number];
export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const json = (file: Buffer): unknown => JSON.parse(file.toString('utf8').replace(/^\uFEFF/, ''));

async function verifyPdfType(pdf: Buffer, fixture: Fixture) {
  const document = await PDFDocument.load(pdf, { throwOnInvalidObject: true, updateMetadata: false });
  const pages = document.getPages();
  const hasText = pages.some(page => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray().map(item => document.context.lookup(item)) : [contents];
    return streams.some(stream => stream instanceof PDFRawStream && /(?:^|\s)(?:Tj|TJ)(?:\s|$)/.test(
      Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1')));
  });
  const hasPageImage = pages.every(page => {
    const images = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    return images?.values().some(ref => {
      const object = document.context.lookup(ref);
      return object instanceof PDFRawStream && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image');
    });
  });
  if (fixture.pdfType === 'selectable-text' ? !hasText : hasText || !hasPageImage) throw new Error(`PDF does not match expected direct text or raster form: ${fixture.pdf}`);
}

export async function readPackage(directory: string) {
  const parent = await realpath(resolve(directory));
  const file = async (name: string) => {
    const path = join(parent, name);
    const info = await lstat(path);
    if (!info.isFile() || dirname(await realpath(path)) !== parent || info.size > maxPdfBytes) throw new Error(`Unsafe or oversized package entry: ${name}`);
    return readFile(path);
  };
  const record = new Map<string, string>();
  for (const line of (await file('SHA256SUMS.txt')).toString('utf8').split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
    const match = /^([a-f0-9]{64})\s+([a-z0-9.-]+)$/i.exec(line);
    if (!match || record.has(match[2])) throw new Error('Invalid or repeated SHA256 manifest entry');
    record.set(match[2], match[1].toLowerCase());
  }
  const checked = async (name: string) => {
    const bytes = await file(name);
    if (record.get(name) !== sha256(bytes)) throw new Error(`Missing or mismatched hash: ${name}`);
    return bytes;
  };
  const fixtures = manifest.parse(json(await checked('fixtures.json')));
  const answers = oracle.parse(json(await checked('oracle.json')));
  const expected = new Map(answers.cases.map(item => [item.id, item]));
  if (new Set(fixtures.cases.map(item => item.id)).size !== 20 || expected.size !== 20 || record.size !== 22) throw new Error('The package must contain 20 distinct cases and both manifests');
  for (const kind of categories) if (fixtures.cases.filter(item => item.category === kind).length !== counts[kind]) throw new Error(`Incorrect matrix count: ${kind}`);
  if (new Set(fixtures.cases.map(item => item.pdfType)).size !== 2) throw new Error('Both required PDF types must be represented');
  const input = [];
  const hashes = new Set<string>();
  const invoiceReferences = new Set<string>();
  let flaggedLegacy = 0;
  for (const fixture of fixtures.cases) {
    const truth = expected.get(fixture.id);
    if (!truth || (fixture.category === 'ambiguous') !== (truth.outcome === 'safe-escalation') ||
      (fixture.category === 'popup') !== Boolean(fixture.layout.notice)) throw new Error(`Incompatible category or outcome for ${fixture.id}`);
    const invoice = validateEditor(truth.invoice).invoice;
    const controls = [...fixture.layout.supplier, ...fixture.layout.financial];
    if (!invoice || invoiceReferences.has(invoice.invoiceNumber) || invoiceKeys.some(field =>
      !controls.some(control => control.id === truth.bindings[field] && control.slot === field))) throw new Error(`Inconsistent oracle for ${fixture.id}`);
    invoiceReferences.add(invoice.invoiceNumber);
    if (truth.legacyReference) {
      const ref = fixture.layout.supplier.find(item => item.slot === 'invoiceNumber')!;
      if (!['identifiers', 'combined'].includes(fixture.category) || ref.label || !ref.help || fixture.layout.supplier.some(item => item.id === 'invoice-number')) {
        throw new Error(`Incompatible legacy identifier control for ${fixture.id}`);
      }
      flaggedLegacy++;
    }
    const pdf = await checked(fixture.pdf);
    const pdfHash = sha256(pdf);
    if (hashes.has(pdfHash)) throw new Error(`Duplicate PDF bytes for ${fixture.id}`);
    hashes.add(pdfHash);
    await pdfPages(pdf);
    await verifyPdfType(pdf, fixture);
    input.push({ fixture, truth, pdf, pdfHash, fixtureHash: sha256(JSON.stringify(fixture)) });
  }
  if (!flaggedLegacy || !fixtures.cases.some(item => item.category === 'popup' && item.layout.notice?.title === 'Invoice entry notice' && item.layout.notice.dismiss === 'Continue') ||
    !fixtures.cases.some(item => item.category === 'popup' && item.layout.notice?.title !== 'Invoice entry notice')) throw new Error('Required legacy ID and familiar/unfamiliar popup cases are missing');
  return { cases: input, authorship: { fixtures: fixtures.authorship, oracle: answers.authorship }, fileHashes: Object.fromEntries(record) };
}
