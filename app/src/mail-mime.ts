import { createHash, randomUUID } from 'node:crypto';

export const MAX_MIME_MESSAGE_BYTES = 15 * 1024 * 1024; // 15 MB raw email safety ceiling
export const MAX_MIME_ATTACHMENTS = 16;
export const MAX_MIME_DEPTH = 8;

export type ParsedAttachment = {
  index: number;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  bytes: Buffer;
};

export type ParsedEmail = {
  messageId: string;
  from: string;
  fromAddress: string;
  to: string;
  subject: string;
  date: string;
  textBody: string;
  attachments: ParsedAttachment[];
  malformedReason?: string;
};

function decodeRfc2047Word(charset: string, encoding: string, text: string): string {
  try {
    let buf: Buffer;
    if (encoding.toUpperCase() === 'B') {
      buf = Buffer.from(text, 'base64');
    } else {
      const bytes: number[] = [];
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]!;
        if (ch === '_') {
          bytes.push(0x20);
        } else if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
          bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
          i += 2;
        } else {
          bytes.push(text.charCodeAt(i) & 0xff);
        }
      }
      buf = Buffer.from(bytes);
    }
    const lower = charset.toLowerCase();
    return lower === 'iso-8859-1' || lower === 'latin1' ? buf.toString('latin1') : buf.toString('utf8');
  } catch {
    return text;
  }
}

export function decodeHeaderValue(raw: string): string {
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ').trim();
  const collapsed = unfolded.replace(/\?=\s+=\?/g, '?==?');
  return collapsed.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_, cs: string, enc: string, body: string) =>
    decodeRfc2047Word(cs, enc, body),
  );
}

export function extractEmailAddress(fromHeader: string): string {
  const angle = /<([^<>\s@]+@[^<>\s@]+)>/.exec(fromHeader);
  if (angle) return angle[1]!.trim().toLowerCase();
  const bare = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+)/.exec(fromHeader);
  return (bare?.[1] ?? fromHeader).trim().toLowerCase();
}

function splitHeaderAndBody(raw: Buffer): { headerText: string; body: Buffer } {
  const crlfIdx = raw.indexOf('\r\n\r\n');
  const lfIdx = raw.indexOf('\n\n');
  let sepIdx = -1;
  let sepLen = 0;
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    sepIdx = crlfIdx;
    sepLen = 4;
  } else if (lfIdx !== -1) {
    sepIdx = lfIdx;
    sepLen = 2;
  }
  if (sepIdx === -1) {
    return { headerText: raw.toString('latin1'), body: Buffer.alloc(0) };
  }
  return {
    headerText: raw.subarray(0, sepIdx).toString('latin1'),
    body: raw.subarray(sepIdx + sepLen),
  };
}

function parseHeaders(headerText: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = headerText.split(/\r?\n/);
  let currentKey = '';
  let currentVal = '';
  const flush = () => {
    if (!currentKey) return;
    const key = currentKey.toLowerCase();
    if (!map.has(key)) map.set(key, decodeHeaderValue(currentVal));
  };
  for (const line of lines) {
    if (/^[ \t]/.test(line) && currentKey) {
      currentVal += ' ' + line.trim();
      continue;
    }
    flush();
    const colon = line.indexOf(':');
    if (colon <= 0) {
      currentKey = '';
      currentVal = '';
      continue;
    }
    currentKey = line.slice(0, colon).trim();
    currentVal = line.slice(colon + 1).trim();
  }
  flush();
  return map;
}

function parseParams(headerValue: string): { value: string; params: Record<string, string> } {
  const parts = headerValue.split(';');
  const value = (parts[0] ?? '').trim().toLowerCase();
  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!.trim();
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const k = seg.slice(0, eq).trim().toLowerCase();
    let v = seg.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    params[k] = decodeHeaderValue(v);
  }
  return { value, params };
}

function decodeBody(body: Buffer, transferEncoding: string): Buffer {
  const enc = transferEncoding.trim().toLowerCase();
  if (enc === 'base64') {
    const cleaned = body.toString('ascii').replace(/[^A-Za-z0-9+/=]/g, '');
    return Buffer.from(cleaned, 'base64');
  }
  if (enc === 'quoted-printable') {
    const text = body.toString('latin1').replace(/=\r?\n/g, '');
    const out: number[] = [];
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
        out.push(parseInt(text.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        out.push(text.charCodeAt(i) & 0xff);
      }
    }
    return Buffer.from(out);
  }
  return body;
}

function sanitizeAttachmentName(name: string, index: number, contentType: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? '';
  const cleaned = base.replace(/[^a-zA-Z0-9_. -]/g, '_').trim().slice(0, 120);
  if (cleaned) return cleaned;
  const ext = contentType === 'application/pdf' ? '.pdf' : '.bin';
  return `attachment-${index + 1}${ext}`;
}

export function parseMimeMessage(raw: Buffer): ParsedEmail {
  if (!raw.length || raw.length > MAX_MIME_MESSAGE_BYTES) {
    return {
      messageId: '',
      from: '',
      fromAddress: '',
      to: '',
      subject: '',
      date: '',
      textBody: '',
      attachments: [],
      malformedReason: !raw.length ? 'Empty email message.' : 'Email exceeds the 15 MB size limit.',
    };
  }

  const { headerText, body } = splitHeaderAndBody(raw);
  const headers = parseHeaders(headerText);
  const from = headers.get('from') ?? '';
  const to = headers.get('to') ?? '';
  const subject = headers.get('subject') ?? '';
  const date = headers.get('date') ?? '';
  const rawMessageId = headers.get('message-id') ?? '';
  const messageId = rawMessageId || `sha256:${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;

  const attachments: ParsedAttachment[] = [];
  const textParts: string[] = [];
  let malformedReason: string | undefined;

  function walk(partHeaders: Map<string, string>, partBody: Buffer, depth: number) {
    if (depth > MAX_MIME_DEPTH) {
      malformedReason ??= 'MIME nesting depth exceeded limit.';
      return;
    }
    const ct = parseParams(partHeaders.get('content-type') ?? 'text/plain; charset=utf-8');
    const cd = parseParams(partHeaders.get('content-disposition') ?? '');
    const cte = partHeaders.get('content-transfer-encoding') ?? '7bit';

    if (ct.value.startsWith('multipart/')) {
      const boundary = ct.params.boundary;
      if (!boundary) {
        malformedReason ??= 'Multipart MIME section is missing a boundary parameter.';
        return;
      }
      const marker = Buffer.from(`--${boundary}`, 'latin1');
      let pos = partBody.indexOf(marker);
      if (pos === -1) {
        malformedReason ??= 'Multipart MIME boundary not found in body.';
        return;
      }
      while (pos !== -1) {
        let start = pos + marker.length;
        if (partBody[start] === 0x2d && partBody[start + 1] === 0x2d) break; // closing --boundary--
        if (partBody[start] === 0x0d && partBody[start + 1] === 0x0a) start += 2;
        else if (partBody[start] === 0x0a) start += 1;
        const next = partBody.indexOf(marker, start);
        if (next === -1) {
          malformedReason ??= 'Multipart MIME message was truncated before closing boundary.';
          break;
        }
        let end = next;
        if (end >= 2 && partBody[end - 2] === 0x0d && partBody[end - 1] === 0x0a) end -= 2;
        else if (end >= 1 && partBody[end - 1] === 0x0a) end -= 1;
        const sub = partBody.subarray(start, Math.max(start, end));
        const subSplit = splitHeaderAndBody(sub);
        walk(parseHeaders(subSplit.headerText), subSplit.body, depth + 1);
        pos = next;
      }
      return;
    }

    const filename = cd.params.filename || ct.params.name || '';
    const isAttachment =
      cd.value === 'attachment' ||
      Boolean(filename) ||
      ct.value === 'application/pdf' ||
      (ct.value !== 'text/plain' && ct.value !== 'text/html');

    const decoded = decodeBody(partBody, cte);
    if (isAttachment) {
      if (attachments.length >= MAX_MIME_ATTACHMENTS) {
        malformedReason ??= `Email exceeded maximum of ${MAX_MIME_ATTACHMENTS} attachments.`;
        return;
      }
      const index = attachments.length;
      attachments.push({
        index,
        filename: sanitizeAttachmentName(filename, index, ct.value),
        contentType: ct.value || 'application/octet-stream',
        size: decoded.length,
        sha256: createHash('sha256').update(decoded).digest('hex'),
        bytes: decoded,
      });
    } else if (ct.value === 'text/plain') {
      textParts.push(decoded.toString('utf8').slice(0, 8000));
    }
  }

  walk(headers, body, 0);

  return {
    messageId,
    from,
    fromAddress: extractEmailAddress(from),
    to,
    subject,
    date,
    textBody: textParts.join('\n').trim(),
    attachments,
    ...(malformedReason ? { malformedReason } : {}),
  };
}

export function buildMimeEmail(params: {
  from: string;
  to: string;
  subject: string;
  text: string;
  messageId?: string;
  date?: string;
  attachments?: { filename: string; contentType: string; bytes: Buffer }[];
}): Buffer {
  const msgId = params.messageId ?? `<${randomUUID()}@formpilot.local>`;
  const date = params.date ?? new Date().toUTCString();
  const safeSubject = params.subject.replace(/[\r\n]+/g, ' ').trim();
  const safeFrom = params.from.replace(/[\r\n]+/g, ' ').trim();
  const safeTo = params.to.replace(/[\r\n]+/g, ' ').trim();

  if (!params.attachments?.length) {
    const raw = [
      `From: ${safeFrom}`,
      `To: ${safeTo}`,
      `Subject: ${safeSubject}`,
      `Date: ${date}`,
      `Message-ID: ${msgId}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="utf-8"',
      'Content-Transfer-Encoding: 8bit',
      '',
      params.text.replace(/\r?\n/g, '\r\n'),
      '',
    ].join('\r\n');
    return Buffer.from(raw, 'utf8');
  }

  const boundary = `fp_mime_${randomUUID().replace(/-/g, '')}`;
  const chunks: string[] = [
    `From: ${safeFrom}`,
    `To: ${safeTo}`,
    `Subject: ${safeSubject}`,
    `Date: ${date}`,
    `Message-ID: ${msgId}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    params.text.replace(/\r?\n/g, '\r\n'),
  ];

  for (const att of params.attachments) {
    const cleanName = att.filename.replace(/["\\\r\n]/g, '_');
    const b64 = att.bytes.toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd();
    chunks.push(
      `--${boundary}`,
      `Content-Type: ${att.contentType}; name="${cleanName}"`,
      `Content-Disposition: attachment; filename="${cleanName}"`,
      'Content-Transfer-Encoding: base64',
      '',
      b64,
    );
  }
  chunks.push(`--${boundary}--`, '');
  return Buffer.from(chunks.join('\r\n'), 'utf8');
}
