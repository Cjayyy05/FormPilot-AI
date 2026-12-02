import { deflateSync } from 'node:zlib';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export type DeliveryDocSpec = {
  title: string;
  vendor: string;
  deliveryRef: string;
  deliveryDate: string;
  lines: { label: string; value: string }[];
  footerNote?: string;
  secondPageText?: string;
};

export async function createTextPdf(spec: DeliveryDocSpec): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([595, 842]);
  page.drawText(spec.title, { x: 48, y: 780, font: fontBold, size: 20, color: rgb(0.1, 0.14, 0.22) });
  page.drawText(`Issuer: ${spec.vendor}`, { x: 48, y: 748, font, size: 12 });
  page.drawText(`Delivery Reference: ${spec.deliveryRef}`, { x: 48, y: 728, font, size: 12 });
  page.drawText(`Delivery Date: ${spec.deliveryDate}`, { x: 48, y: 708, font, size: 12 });

  let y = 665;
  for (const row of spec.lines) {
    page.drawText(`${row.label}: ${row.value}`, { x: 48, y, font, size: 13 });
    y -= 28;
  }
  if (spec.footerNote) {
    page.drawText(spec.footerNote, { x: 48, y: Math.max(90, y - 30), font, size: 10, color: rgb(0.35, 0.35, 0.35) });
  }
  if (spec.secondPageText) {
    const p2 = pdf.addPage([595, 842]);
    p2.drawText('Additional Document Notes (Page 2)', { x: 48, y: 780, font: fontBold, size: 16 });
    p2.drawText(spec.secondPageText, { x: 48, y: 740, font, size: 12 });
  }
  return Buffer.from(await pdf.save());
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

export function minimalSolidPng(width = 64, height = 64): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0;
    for (let x = 0; x < width; x++) {
      const idx = y * rowSize + 1 + x * 3;
      raw[idx] = 244;
      raw[idx + 1] = 246;
      raw[idx + 2] = 250;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

export async function createRasterizedPdfFromPng(pngBytes: Buffer): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const image = await pdf.embedPng(pngBytes);
  const page = pdf.addPage([595, 842]);
  const scale = Math.min(540 / image.width, 780 / image.height);
  const w = image.width * scale;
  const h = image.height * scale;
  page.drawImage(image, { x: (595 - w) / 2, y: 842 - h - 30, width: w, height: h });
  return Buffer.from(await pdf.save());
}
