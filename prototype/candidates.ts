import { randomUUID } from 'node:crypto';
import type { ElementHandle, Page } from 'playwright';
import type { Field, Invoice } from './fixtures.ts';

export type CandidateEvidence = {
  id: string; name: string; label: string; role: string; type: string;
  section: string; help: string; visible: true; interactable: true;
};
export type Candidate = {
  evidence: CandidateEvidence;
  handle: ElementHandle<Node>;
  localId: string;
  permittedDismissal: boolean;
};
type GuardWindow = Window & { formpilotSnapshot?: { epoch: string; generation: number } };
export type Snapshot = {
  id: string; url: string; generation: string; kind: 'fields' | 'modal';
  heading: string; detail: string; candidates: Candidate[];
};

export function normalizeLabel(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function redact(text: string, invoice: Invoice) {
  let result = text.replace(/\s+/g, ' ').trim();
  for (const value of Object.values(invoice).sort((first, second) => second.length - first.length)) {
    result = result.replaceAll(value, '[redacted]');
  }
  return result.slice(0, 160);
}

export async function generation(page: Page) {
  return page.evaluate(epoch => {
    const guardedWindow = window as GuardWindow;
    if (!guardedWindow.formpilotSnapshot) {
      const workspace = document.querySelector('#workspace');
      if (!workspace) throw new Error('Workspace missing');
      const state = { epoch, generation: 0 };
      new MutationObserver(records => { state.generation += records.length; })
        .observe(workspace, { subtree: true, attributes: true, childList: true, characterData: true });
      guardedWindow.formpilotSnapshot = state;
    }
    const state = guardedWindow.formpilotSnapshot;
    return `${state.epoch}:${state.generation}`;
  }, randomUUID());
}

export async function capture(page: Page, kind: Snapshot['kind'], invoice: Invoice): Promise<Snapshot> {
  const url = page.url();
  const epoch = await generation(page);
  const modal = page.locator('dialog[open]');
  const inputs = page.locator('#invoice-form input');
  const controls = await (kind === 'modal' ? modal.locator('button[type="button"]') : inputs).elementHandles();
  const candidates: Candidate[] = [];
  for (const handle of controls) {
    if (!await handle.isVisible() || !await handle.isEnabled()) continue;
    if (kind === 'fields' && !await handle.isEditable()) continue;
    const raw = await handle.evaluate(node => {
      const element = node as HTMLInputElement | HTMLButtonElement;
      const visibleText = (node: Element | null | undefined) => {
        if (!(node instanceof HTMLElement) || !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return '';
        return node.innerText;
      };
      const referencedText = (attribute: string) => (element.getAttribute(attribute) ?? '').split(/\s+/)
        .map(id => visibleText(document.getElementById(id))).filter(Boolean).join(' ');
      const label = Array.from(element.labels ?? []).map(visibleText).filter(Boolean).join(' ');
      const accessibleName = referencedText('aria-labelledby') || element.getAttribute('aria-label') || label ||
        (element instanceof HTMLButtonElement ? visibleText(element) : '');
      const type = element.type;
      const role = element instanceof HTMLButtonElement ? 'button' : type === 'number' ? 'spinbutton' : type === 'date' ? 'date' : 'textbox';
      return {
        name: accessibleName, label, type, role, localId: element.id,
        section: visibleText(element.closest('fieldset')?.querySelector('legend')),
        help: referencedText('aria-describedby'),
        permittedDismissal: element.closest('dialog[open][data-dialog-kind="information"]') !== null &&
          element.getAttribute('data-local-action') === 'dismiss-information' && !element.getAttribute('formaction'),
      };
    });
    if (kind === 'fields' && !['text', 'date', 'number'].includes(raw.type)) continue;
    candidates.push({
      evidence: {
        id: `element-${randomUUID().slice(0, 8)}`, name: redact(raw.name, invoice), label: redact(raw.label, invoice),
        role: raw.role, type: raw.type, section: redact(raw.section, invoice), help: redact(raw.help, invoice),
        visible: true, interactable: true,
      },
      handle, localId: raw.localId, permittedDismissal: raw.permittedDismissal,
    });
    if (candidates.length > 20) throw new Error('Candidate limit exceeded');
  }
  const heading = await (kind === 'modal' ? modal.locator('h2') : page.locator('h1')).innerText();
  const detail = kind === 'modal' ? await modal.locator('#notice-description').innerText() : '';
  if (page.url() !== url || await generation(page) !== epoch) throw new Error('Page changed during candidate collection');
  return { id: randomUUID(), url, generation: epoch, kind, heading: redact(heading, invoice), detail: redact(detail, invoice), candidates };
}

export async function assertCurrent(page: Page, snapshot: Snapshot, candidate: Candidate) {
  if (page.url() !== snapshot.url || await generation(page) !== snapshot.generation ||
      !await candidate.handle.evaluate(node => node.isConnected) || !await candidate.handle.isVisible() ||
      !await candidate.handle.isEnabled()) throw new Error('Stale or unavailable candidate');
  const applicable = await candidate.handle.evaluate((node, kind) => {
    if (kind === 'fields') {
      return node instanceof HTMLInputElement && !node.readOnly && ['text', 'date', 'number'].includes(node.type) &&
        !!node.closest('#invoice-form') && !document.querySelector('dialog[open]');
    }
    return node instanceof HTMLButtonElement && node.type === 'button' &&
      !!node.closest('dialog[open][data-dialog-kind="information"]') &&
      node.getAttribute('data-local-action') === 'dismiss-information' && !node.getAttribute('formaction');
  }, snapshot.kind);
  if (!applicable) throw new Error('Candidate action is outside the active form or modal policy');
}

export function compatible(field: Field, candidate: Candidate) {
  return field === 'invoiceDate' ? ['date', 'text'].includes(candidate.evidence.type)
    : field === 'total' ? ['number', 'text'].includes(candidate.evidence.type)
      : candidate.evidence.type === 'text';
}

export function publicCandidates(snapshot: Snapshot) {
  // Encode only display evidence. Handles, HTML attributes and ERP bindings stay local.
  return snapshot.candidates.map(candidate => candidate.evidence);
}
