import { createServer } from 'node:http';
import { once } from 'node:events';
import { fields, slots, titles } from './fixtures.ts';
import type { Control, Fixture, Slot } from './fixtures.ts';

const styles = `
body{font:16px system-ui,sans-serif;color:#182e3b;background:#f2f6f7;margin:0}
header{padding:15px max(20px,calc((100vw - 860px)/2));background:#163c43;color:#fff;font-weight:700}
main{width:min(860px,calc(100% - 40px));margin:26px auto 40px}
h1{margin:0 0 8px;font-size:29px}p{margin:0 0 16px}fieldset,dl{border:1px solid #bdd0d4;background:white;border-radius:8px;margin:0 0 14px;padding:16px}
legend{font-weight:700;padding:0 6px}.controls{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px}
label{display:block;font-weight:600}input{display:block;box-sizing:border-box;width:100%;margin-top:6px;padding:8px;border:1px solid #64828a;border-radius:4px;font:inherit}
small{display:block;color:#384e56;margin-top:6px}button{padding:10px 15px;background:#185b63;color:white;font:inherit;border:0;border-radius:5px;cursor:pointer}
dialog{width:min(420px,calc(100vw - 60px));padding:24px;border:0;border-radius:10px;box-shadow:0 16px 50px #0019}dialog::backdrop{background:#142d36aa}
.row{padding:8px 0;border-bottom:1px solid #e2ebed;display:grid;grid-template-columns:1fr 1fr}.row:last-child{border:0}dt{font-weight:600}dd{margin:0}
`;
const escaped: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => escaped[character]);
const html = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} | Pilot ERP</title><style>${styles}</style></head><body><header>Pilot ERP · Accounts Payable</header><main id="workspace">${body}</main></body></html>`;

function renderControl(control: Control) {
  const id = escapeHtml(control.id);
  return `<div${control.hidden ? ' hidden' : ''}>
    ${control.label ? `<label for="${id}">${escapeHtml(control.label)}</label>` : ''}
    <input id="${id}" name="${control.binding}" type="${control.type}" ${control.type === 'number' ? 'step="0.01"' : ''}
      ${control.help ? `aria-describedby="help-${id}"` : ''} ${control.disabled ? 'disabled' : ''}
      ${control.prefill ? `value="${escapeHtml(control.prefill)}"` : ''} autocomplete="off">
    ${control.help ? `<small id="help-${id}">${escapeHtml(control.help)}</small>` : ''}</div>`;
}

function renderInvoice(fixture: Fixture) {
  const groups = new Map<string, Control[]>();
  for (const control of fixture.controls) {
    const group = groups.get(control.section) ?? [];
    group.push(control);
    groups.set(control.section, group);
  }
  const sections = [...groups].map(([section, controls]) => `<fieldset><legend>${escapeHtml(section)}</legend><div class="controls">${controls.map(renderControl).join('')}</div></fieldset>`).join('');
  const modal = fixture.modal;
  const dialog = modal ? `<dialog aria-labelledby="notice-title" aria-describedby="notice-description" data-dialog-kind="${modal.kind}">
    <h2 id="notice-title">${escapeHtml(modal.title)}</h2><p id="notice-description">${escapeHtml(modal.message)}</p>
    <button type="button" data-local-action="${modal.kind === 'information' ? 'dismiss-information' : 'unsupported'}">${escapeHtml(modal.dismiss)}</button>
    ${modal.alternative ? `<button type="button" data-local-action="show-information">${escapeHtml(modal.alternative)}</button>` : ''}
    </dialog><script>
      const dialog = document.querySelector('dialog');
      dialog.addEventListener('cancel', event => event.preventDefault());
      dialog.querySelector('[data-local-action="dismiss-information"]')?.addEventListener('click', () => dialog.close());
      dialog.querySelector('[data-local-action="show-information"]')?.addEventListener('click', () => {
        document.getElementById('notice-description').textContent = 'Invoice drafts are for review only.';
      });
      dialog.showModal();
    </script>` : '';
  return html('New supplier invoice', `<h1>New supplier invoice</h1><p>Enter invoice details. Amounts are in MYR.</p>
    <form id="invoice-form" method="post" action="/review" novalidate>${sections}
    <button id="review-draft" type="submit">Review draft</button></form>${dialog}`);
}

export function canonicalMoney(value: string): string | null {
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(value.trim());
  return match ? `${Number(match[1])}.${(match[2] ?? '').padEnd(2, '0')}` : null;
}

function renderDraft(fixture: Fixture, input: URLSearchParams) {
  const received = new Map<Slot, string>();
  for (const control of fixture.controls) {
    const supplied = input.getAll(control.binding);
    if (supplied.length > 1) throw new Error('Repeated control binding');
    const value = (supplied[0] ?? '').trim();
    const isMoney = control.slot === 'total' || control.slot === 'subtotal';
    received.set(control.slot, isMoney && value ? canonicalMoney(value) ?? 'Invalid amount' : value);
  }
  const rows = slots.map(slot => {
    const value = received.get(slot) ?? '';
    return `<div class="row"><dt>${titles[slot]}</dt><dd data-business-slot="${slot}">${escapeHtml(value)}</dd></div>`;
  }).join('');
  return html('Draft review', `<h1>Draft review</h1><p>Read-only review. Posting is disabled in this prototype.</p><dl id="draft-review">${rows}</dl>`);
}

export async function startPortal(fixture: Fixture, port = 0) {
  let origin = '';
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (request.url === '/invoice' && request.method === 'GET') {
      response.end(renderInvoice(fixture));
      return;
    }
    if (request.url === '/review' && request.method === 'POST' && request.headers.origin === origin &&
      request.headers['content-type'] === 'application/x-www-form-urlencoded') {
      let body = '';
      try {
        request.setEncoding('utf8');
        for await (const chunk of request) {
          body += String(chunk);
          if (body.length > 8192) throw new Error('Draft body too large');
        }
        const draft = renderDraft(fixture, new URLSearchParams(body));
        response.end(draft);
      } catch {
        response.writeHead(400).end('Invalid draft');
      }
      return;
    }
    response.writeHead(404).end('No such route');
  });
  server.requestTimeout = 5_000;
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback listener unavailable');
  origin = `http://127.0.0.1:${address.port}`;
  return { origin, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

export type CanonicalDraft = Record<Slot, string>;
export function verifyDraft(draft: CanonicalDraft, expected: Fixture['invoice']) {
  const mismatches: string[] = [];
  // Equal text values cannot establish which same-type business field was written.
  if (expected.supplier === expected.invoiceNumber) mismatches.push('insufficient distinct text-field values');
  for (const field of fields) {
    if (draft[field] !== expected[field]) mismatches.push(`${field}: missing or mismatched`);
  }
  for (const slot of slots) {
    if (!(fields as readonly Slot[]).includes(slot) && draft[slot] !== '') mismatches.push(`${slot}: unexpected write`);
  }
  return { ok: mismatches.length === 0, mismatches };
}
