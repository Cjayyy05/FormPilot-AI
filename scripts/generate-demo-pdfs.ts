import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const requireFromApp = createRequire(join(ROOT, 'app', 'package.json'));
const { PDFDocument, StandardFonts, rgb } = requireFromApp('pdf-lib') as typeof import('../app/node_modules/pdf-lib/cjs/index.d.ts');
const DEMO_DIR = join(ROOT, 'demo-invoices');
const REPEAT_DIR = join(DEMO_DIR, 'repeat-pack');

type DemoInvoice = {
  folder: string;
  filename: string;
  scenario: string;
  supplier: string;
  supplierAddress: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string;
  poNumber: string;
  currency: 'MYR' | 'USD' | 'SGD';
  items: { desc: string; qty: number; unit: number }[];
  taxRate: number;
  total: string;
};

const invoices: DemoInvoice[] = [
  // Primary 4-scenario demonstration set
  {
    folder: DEMO_DIR,
    filename: '01-normal-meranti.pdf',
    scenario: 'A · Normal invoice processing',
    supplier: 'Meranti Office Supply Sdn Bhd',
    supplierAddress: '18 Jalan Ampang Hilir, 55000 Kuala Lumpur',
    invoiceNumber: 'DEMO-NRM-101',
    invoiceDate: '2026-11-20',
    dueDate: '2026-12-20',
    poNumber: 'PO-90114',
    currency: 'MYR',
    items: [
      { desc: 'A4 Recycled Copier Paper (Box of 5 Reams)', qty: 12, unit: 85.0 },
      { desc: 'Thermal Label Rolls 100x150mm (Pack of 4)', qty: 6, unit: 60.0 },
    ],
    taxRate: 0.08,
    total: '1490.40',
  },
  {
    folder: DEMO_DIR,
    filename: '02-cold-recovery-sungai.pdf',
    scenario: 'B · Cold live Gemini recovery (Renamed invoice reference)',
    supplier: 'Sungai Industrial Trading Sdn Bhd',
    supplierAddress: '42 Lorong Perusahaan 4, 13600 Perai, Penang',
    invoiceNumber: 'DEMO-REC-201',
    invoiceDate: '2026-11-22',
    dueDate: '2026-12-22',
    poNumber: 'PO-90248',
    currency: 'MYR',
    items: [
      { desc: 'Stainless Steel Flange Bolts M12 (Box of 50)', qty: 5, unit: 98.0 },
      { desc: 'Industrial Nitrile Gloves Size L (Case)', qty: 3, unit: 108.82 },
    ],
    taxRate: 0.0,
    total: '816.46',
  },
  {
    folder: DEMO_DIR,
    filename: '03-warm-reuse-kinta.pdf',
    scenario: 'C · Persistent mapping reuse after restart (Renamed invoice reference)',
    supplier: 'Kinta Precision Components Sdn Bhd',
    supplierAddress: '9 Jalan Lahat, 30200 Ipoh, Perak',
    invoiceNumber: 'DEMO-REU-301',
    invoiceDate: '2026-11-24',
    dueDate: '2026-12-24',
    poNumber: 'PO-90377',
    currency: 'MYR',
    items: [
      { desc: 'CNC Machined Aluminum Brackets Rev B', qty: 20, unit: 72.5 },
      { desc: 'Precision Ball Bearings 6204-2RS', qty: 35, unit: 25.44 },
    ],
    taxRate: 0.0,
    total: '2340.40',
  },
  {
    folder: DEMO_DIR,
    filename: '04-ambiguous-beringin.pdf',
    scenario: 'D · Safe ambiguity escalation (Ambiguous document references)',
    supplier: 'Beringin Workshop Supplies Sdn Bhd',
    supplierAddress: '27 Jalan Industri PBP 3, 47100 Puchong, Selangor',
    invoiceNumber: 'DEMO-AMB-401',
    invoiceDate: '2026-11-25',
    dueDate: '2026-12-25',
    poNumber: 'PO-90492',
    currency: 'MYR',
    items: [
      { desc: 'Calibration Torque Wrench 10-60 Nm', qty: 1, unit: 465.0 },
      { desc: 'Safety Goggles Anti-Fog (Pack of 10)', qty: 2, unit: 114.125 },
    ],
    taxRate: 0.0,
    total: '693.25',
  },
  // Repeat pack (unique references for repeated demos without resetting ERP records)
  {
    folder: REPEAT_DIR,
    filename: '01-normal-selangor.pdf',
    scenario: 'A · Repeat Normal invoice processing',
    supplier: 'Selangor Packaging Systems Bhd',
    supplierAddress: '11 Jalan Utarid U5/18, 40150 Shah Alam, Selangor',
    invoiceNumber: 'DEMO-NRM-102',
    invoiceDate: '2026-11-21',
    dueDate: '2026-12-21',
    poNumber: 'PO-91102',
    currency: 'MYR',
    items: [
      { desc: 'Corrugated Shipping Cartons 40x30x30cm (Bundle of 50)', qty: 8, unit: 115.0 },
    ],
    taxRate: 0.0,
    total: '920.00',
  },
  {
    folder: REPEAT_DIR,
    filename: '02-cold-recovery-penang.pdf',
    scenario: 'B · Repeat Cold live Gemini recovery',
    supplier: 'Penang Cleanlab Instruments Sdn Bhd',
    supplierAddress: '77 Bayan Lepas FIZ Phase 3, 11900 Penang',
    invoiceNumber: 'DEMO-REC-202',
    invoiceDate: '2026-11-23',
    dueDate: '2026-12-23',
    poNumber: 'PO-91205',
    currency: 'MYR',
    items: [
      { desc: 'Digital pH Calibration Buffer Kit', qty: 4, unit: 145.5 },
      { desc: 'Cleanroom Lint-Free Wipers (Pack)', qty: 6, unit: 48.0 },
    ],
    taxRate: 0.0,
    total: '870.00',
  },
  {
    folder: REPEAT_DIR,
    filename: '03-warm-reuse-johor.pdf',
    scenario: 'C · Repeat Persistent mapping reuse',
    supplier: 'Johor Logistics Hardware Sdn Bhd',
    supplierAddress: '5 Jalan Kempas Utama, 81300 Johor Bahru',
    invoiceNumber: 'DEMO-REU-302',
    invoiceDate: '2026-11-26',
    dueDate: '2026-12-26',
    poNumber: 'PO-91311',
    currency: 'MYR',
    items: [
      { desc: 'Heavy-Duty Pallet Strapping Coil 16mm', qty: 10, unit: 118.4 },
    ],
    taxRate: 0.0,
    total: '1184.00',
  },
  {
    folder: REPEAT_DIR,
    filename: '04-ambiguous-pahang.pdf',
    scenario: 'D · Repeat Safe ambiguity escalation',
    supplier: 'Pahang Electrical Controls Sdn Bhd',
    supplierAddress: '14 Kawasan Perindustrian Semambu, 25350 Kuantan',
    invoiceNumber: 'DEMO-AMB-402',
    invoiceDate: '2026-11-27',
    dueDate: '2026-12-27',
    poNumber: 'PO-91408',
    currency: 'MYR',
    items: [
      { desc: 'DIN Rail Power Supply 24V 5A', qty: 3, unit: 175.0 },
    ],
    taxRate: 0.0,
    total: '525.00',
  },
];

async function renderInvoicePdf(inv: DemoInvoice) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const ink = rgb(0.1, 0.12, 0.16);
  const muted = rgb(0.38, 0.42, 0.48);
  const line = rgb(0.84, 0.86, 0.89);

  // Header
  page.drawText('SUPPLIER TAX INVOICE', { x: 48, y: 780, font: bold, size: 18, color: ink });
  page.drawText('SYNTHETIC DEMONSTRATION DOCUMENT — NOT A REAL BILL', { x: 48, y: 760, font: regular, size: 9, color: muted });

  // Supplier block
  page.drawText(inv.supplier, { x: 48, y: 722, font: bold, size: 13, color: ink });
  page.drawText(inv.supplierAddress, { x: 48, y: 705, font: regular, size: 10, color: muted });

  // Bill-to block (buyer distractor to test supplier vs buyer extraction)
  page.drawText('Bill To:', { x: 48, y: 670, font: bold, size: 10, color: muted });
  page.drawText('FormPilot Demo Manufacturing Sdn Bhd (Buyer)', { x: 48, y: 655, font: regular, size: 10, color: ink });
  page.drawText('Accounts Payable Department · Kuala Lumpur', { x: 48, y: 641, font: regular, size: 9.5, color: muted });

  // Invoice metadata right column
  const metaRows: [string, string][] = [
    ['Invoice Reference:', inv.invoiceNumber],
    ['Invoice Date:', inv.invoiceDate],
    ['Payment Due Date:', inv.dueDate],
    ['Purchase Order:', inv.poNumber],
    ['Currency:', inv.currency],
  ];
  let my = 722;
  for (const [label, val] of metaRows) {
    page.drawText(label, { x: 355, y: my, font: regular, size: 10, color: muted });
    page.drawText(val, { x: 455, y: my, font: bold, size: 10, color: ink });
    my -= 18;
  }

  // Table header
  const tableTop = 595;
  page.drawLine({ start: { x: 48, y: tableTop }, end: { x: 547, y: tableTop }, thickness: 1, color: line });
  page.drawText('Description', { x: 48, y: tableTop - 16, font: bold, size: 10, color: muted });
  page.drawText('Qty', { x: 365, y: tableTop - 16, font: bold, size: 10, color: muted });
  page.drawText('Unit Price', { x: 410, y: tableTop - 16, font: bold, size: 10, color: muted });
  page.drawText('Line Total', { x: 482, y: tableTop - 16, font: bold, size: 10, color: muted });
  page.drawLine({ start: { x: 48, y: tableTop - 24 }, end: { x: 547, y: tableTop - 24 }, thickness: 1, color: line });

  let y = tableTop - 44;
  let subtotal = 0;
  for (const item of inv.items) {
    const lineTotal = item.qty * item.unit;
    subtotal += lineTotal;
    page.drawText(item.desc, { x: 48, y, font: regular, size: 10, color: ink });
    page.drawText(String(item.qty), { x: 365, y, font: regular, size: 10, color: ink });
    page.drawText(`${inv.currency} ${item.unit.toFixed(2)}`, { x: 410, y, font: regular, size: 10, color: ink });
    page.drawText(`${inv.currency} ${lineTotal.toFixed(2)}`, { x: 482, y, font: regular, size: 10, color: ink });
    y -= 24;
  }

  const tax = subtotal * inv.taxRate;
  const computedTotal = Number((subtotal + tax).toFixed(2));
  if (computedTotal.toFixed(2) !== inv.total) {
    throw new Error(`Total mismatch for ${inv.filename}: computed ${computedTotal.toFixed(2)} vs expected ${inv.total}`);
  }

  // Totals block
  const totalsY = y - 16;
  page.drawLine({ start: { x: 350, y: totalsY + 14 }, end: { x: 547, y: totalsY + 14 }, thickness: 1, color: line });
  page.drawText('Subtotal before tax:', { x: 355, y: totalsY - 4, font: regular, size: 10, color: muted });
  page.drawText(`${inv.currency} ${subtotal.toFixed(2)}`, { x: 472, y: totalsY - 4, font: regular, size: 10, color: ink });

  page.drawText(`Tax (${Math.round(inv.taxRate * 100)}%):`, { x: 355, y: totalsY - 22, font: regular, size: 10, color: muted });
  page.drawText(`${inv.currency} ${tax.toFixed(2)}`, { x: 472, y: totalsY - 22, font: regular, size: 10, color: ink });

  page.drawLine({ start: { x: 350, y: totalsY - 32 }, end: { x: 547, y: totalsY - 32 }, thickness: 1.2, color: ink });
  page.drawText('Total Payable:', { x: 355, y: totalsY - 50, font: bold, size: 11.5, color: ink });
  page.drawText(`${inv.currency} ${inv.total}`, { x: 465, y: totalsY - 50, font: bold, size: 11.5, color: ink });

  // Footer
  page.drawText(`FormPilot Stage 5 Synthetic Fixture · ${inv.scenario}`, { x: 48, y: 64, font: regular, size: 8.5, color: muted });

  return Buffer.from(await pdf.save());
}

await mkdir(DEMO_DIR, { recursive: true });
await mkdir(REPEAT_DIR, { recursive: true });

for (const inv of invoices) {
  const bytes = await renderInvoicePdf(inv);
  await writeFile(join(inv.folder, inv.filename), bytes);
  console.log(`Generated ${join(inv.folder, inv.filename)} (${bytes.length} bytes) — ${inv.supplier} · ${inv.invoiceNumber} · ${inv.currency} ${inv.total}`);
}
