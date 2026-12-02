import { performance } from 'node:perf_hooks';
import type { Browser, BrowserContext, Page } from 'playwright';
import { fields, slots } from './fixtures.ts';
import type { Field, Invoice } from './fixtures.ts';
import { assertCurrent, capture, compatible, normalizeLabel, publicCandidates } from './candidates.ts';
import type { Candidate, Snapshot } from './candidates.ts';
import { canonicalMoney, verifyDraft } from './portal.ts';
import type { CanonicalDraft } from './portal.ts';
import { recoveryInput, validateProposal } from './recovery.ts';
import type { Adviser } from './recovery.ts';

export const ACTION_TIMEOUT_MS = 2_500;
const NAVIGATION_TIMEOUT_MS = 5_000;
const locatorRules: Record<Field, { labels: string[]; stableId: string; sections: string[] }> = {
  supplier: { labels: ['Supplier name', 'Supplier', 'Vendor name', 'Vendor'], stableId: 'supplier-name', sections: ['Vendor details', 'Supplier details'] },
  invoiceNumber: { labels: ['Invoice number', 'Invoice no', 'Invoice #', 'Invoice reference', 'Invoice ID'], stableId: 'invoice-number', sections: ['Invoice details', 'Invoice header'] },
  invoiceDate: { labels: ['Invoice date', 'Invoice issue date', 'Date of invoice', 'Issued on'], stableId: 'invoice-date', sections: ['Invoice details', 'Invoice header'] },
  total: { labels: ['Total amount', 'Invoice total', 'Grand total', 'Amount due', 'Amount payable'], stableId: 'invoice-total', sections: ['Amounts', 'Amounts MYR', 'Totals'] },
};
export const conventionalStableId = (field: Field) => locatorRules[field].stableId;

export type RunEvent = { elapsedMs: number; kind: string; detail?: unknown };
export type BrowserRun = {
  mode: 'baseline' | 'hybrid' | 'test-only'; outcome: 'verified-draft' | 'escalated'; reason?: string;
  events: RunEvent[]; writes: { field: Field; binding: string; readback: boolean }[];
  canonical?: CanonicalDraft; verification?: ReturnType<typeof verifyDraft>;
  liveInvocations: number; validatedAiAction: boolean; durationMs: number; recoveryMs?: number;
  posted: false;
};

export async function openBrowser(): Promise<Browser> {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0';
  const { chromium } = await import('playwright');
  return chromium.launch({ headless: false });
}

export async function openInvoice(browser: Browser, origin: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Expected a fixed loopback origin');
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  let violation = '';
  let reviewAllowed = false;
  context.setDefaultTimeout(ACTION_TIMEOUT_MS);
  context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.isNavigationRequest() && url.origin === origin && !url.search && !url.hash) {
      if (url.pathname === '/invoice' && request.method() === 'GET') return route.continue();
      if (url.pathname === '/review' && request.method() === 'POST' && reviewAllowed) {
        reviewAllowed = false;
        return route.continue();
      }
    }
    if (url.origin !== origin || url.pathname !== '/favicon.ico' || request.isNavigationRequest()) {
      violation ||= 'Blocked unexpected browser request';
    }
    await route.abort('blockedbyclient');
  });
  await context.routeWebSocket('**/*', socket => {
    violation ||= 'Blocked WebSocket';
    void socket.close();
  });
  const page = await context.newPage();
  context.on('page', extra => {
    violation ||= 'Unexpected browser page';
    void extra.close().catch(() => {});
  });
  page.on('frameattached', () => { violation ||= 'Unexpected iframe'; });
  page.on('download', download => {
    violation ||= 'Unexpected download';
    void download.cancel().catch(() => {});
  });
  page.on('dialog', dialog => {
    violation ||= 'Unexpected browser-native dialog';
    void dialog.dismiss().catch(() => {});
  });
  const assertRoute = (path: '/invoice' | '/review') => {
    if (violation) throw new Error(violation);
    if (page.url() !== origin + path || page.frames().length !== 1 || context.pages().length !== 1) {
      throw new Error('Unexpected page state');
    }
  };
  try {
    const response = await page.goto(`${origin}/invoice`, { waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Error('ERP invoice route failed');
    assertRoute('/invoice');
    return { context, page, assertRoute, allowReview: () => { reviewAllowed = true; } };
  } catch (error) {
    await context.close();
    throw error;
  }
}

type InvoicePage = Awaited<ReturnType<typeof openInvoice>>;
type RecordEvent = (kind: string, detail?: unknown) => void;

async function conventionalFields(page: Page, snapshot: Snapshot, record: RecordEvent) {
  const mapping = new Map<Field, Candidate>();
  const missing: Field[] = [];
  const form = page.locator('#invoice-form');
  for (const field of fields) {
    const rule = locatorRules[field];
    const normalizedAliases = rule.labels.map(normalizeLabel);
    const eligible = snapshot.candidates.filter(candidate => compatible(field, candidate));
    const exactLocators = rule.labels.flatMap(name => [form.getByLabel(name, { exact: true }),
      form.getByRole(field === 'total' ? 'spinbutton' : 'textbox', { name, exact: true })]);
    const exact = exactLocators.reduce((combined, locator) => combined.or(locator));
    const exactIds = new Set(await exact.evaluateAll(elements => elements.map(element => element.id)));
    const named = eligible.filter(candidate => exactIds.has(candidate.localId) ||
      [candidate.evidence.name, candidate.evidence.label].some(name => normalizedAliases.includes(normalizeLabel(name))));
    const knownSections = rule.sections.map(normalizeLabel);
    const scoped = named.filter(candidate => knownSections.includes(normalizeLabel(candidate.evidence.section)));
    const stable = eligible.find(candidate => candidate.localId === rule.stableId);
    const available = named.length > 1 && scoped.length === 1 ? scoped : named;
    if (available.length === 0 && stable && !stable.evidence.name && !stable.evidence.label &&
      knownSections.includes(normalizeLabel(stable.evidence.section))) available.push(stable);
    const candidate = available.length === 1 ? available[0] : undefined;
    const overlap = candidate && [...mapping.values()].includes(candidate);
    const reason = available.length > 1 ? 'locator not unique' : overlap ? 'semantic evidence inconsistent' :
      !candidate && stable ? 'stable selector semantic evidence inconsistent' : !candidate ? 'locator not found' : undefined;
    record('conventional-field', { field, methods: ['role', 'label', 'normalized name with section', 'known stable ID'],
      matches: available.length, stableSelectorPresent: !!stable, reason });
    if (candidate && !overlap) mapping.set(field, candidate);
    else missing.push(field);
  }
  return { mapping, missing };
}

async function formValues(page: Page) {
  return page.locator('#invoice-form input').evaluateAll(elements => elements.map(element => (element as HTMLInputElement).value));
}

async function dismissModal(session: InvoicePage, snapshot: Snapshot, candidate: Candidate) {
  const { page, assertRoute } = session;
  assertRoute('/invoice');
  await assertCurrent(page, snapshot, candidate);
  const before = await formValues(page);
  await candidate.handle.click({ timeout: ACTION_TIMEOUT_MS });
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  assertRoute('/invoice');
  if (JSON.stringify(before) !== JSON.stringify(await formValues(page))) throw new Error('Modal altered draft data');
  await page.locator('#invoice-form').waitFor({ state: 'visible' });
  await page.locator('#review-draft').click({ trial: true });
}

export async function writeFields(session: InvoicePage, snapshot: Snapshot, mapping: Map<Field, Candidate>, invoice: Invoice, writes: BrowserRun['writes']) {
  for (const candidate of mapping.values()) await assertCurrent(session.page, snapshot, candidate);
  for (const [field, candidate] of mapping) {
    session.assertRoute('/invoice');
    await assertCurrent(session.page, snapshot, candidate);
    const binding = await candidate.handle.getAttribute('name');
    if (!binding || !/^b-[a-f0-9]{8,32}$/.test(binding)) throw new Error('Invalid local binding');
    await candidate.handle.fill(invoice[field], { timeout: ACTION_TIMEOUT_MS });
    const observed = await candidate.handle.inputValue();
    const readback = (field === 'total' ? canonicalMoney(observed) : observed) === invoice[field];
    writes.push({ field, binding, readback });
    if (!readback) throw new Error(`Browser readback failed for ${field}`);
  }
}

export async function readCanonicalReview(session: InvoicePage, invoice: Invoice) {
  session.assertRoute('/invoice');
  const { page } = session;
  session.allowReview();
  const [response] = await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.getByRole('button', { name: 'Review draft', exact: true }).click(),
  ]);
  session.assertRoute('/review');
  if (!response?.ok()) throw new Error('ERP draft review failed');
  const review = page.locator('#draft-review');
  const values = await Promise.all(slots.map(async slot => [slot,
    (await review.locator(`[data-business-slot="${slot}"]`).innerText()).trim(),
  ] as const));
  const canonical = Object.fromEntries(values) as CanonicalDraft;
  return { canonical, verification: verifyDraft(canonical, invoice) };
}

export async function runBrowser(browser: Browser, origin: string, invoice: Invoice, options: {
  adviser?: Adviser; screenshot?: string; holdMs?: number; log?: RecordEvent;
} = {}): Promise<BrowserRun> {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const result: BrowserRun = {
    mode: options.adviser ? options.adviser.mode === 'live' ? 'hybrid' : 'test-only' : 'baseline',
    outcome: 'escalated', events: [], writes: [], liveInvocations: 0, validatedAiAction: false, durationMs: 0, posted: false,
  };
  const record: RecordEvent = (kind, detail) => {
    result.events.push({ elapsedMs: elapsed(), kind, detail });
    options.log?.(kind, detail);
  };
  let recoveryStarted: number | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;

  const ask = async (snapshot: Snapshot, missing: Field[], reserved: Set<Candidate>) => {
    recoveryStarted ??= elapsed();
    record('candidate-snapshot', { id: snapshot.id, scope: snapshot.kind, heading: snapshot.heading, detail: snapshot.detail, candidates: publicCandidates(snapshot) });
    if (!options.adviser) throw new Error('Conventional automation could not safely resolve the page');
    if (options.adviser.mode === 'live') result.liveInvocations += 1;
    record(options.adviser.mode === 'live' ? 'live-adviser-invoked' : 'test-adviser-invoked');
    const proposal = await options.adviser.recommend(recoveryInput(snapshot, missing));
    record('structured-recommendation', proposal);
    const decision = validateProposal(proposal, snapshot, missing, reserved);
    record('validated-recommendation', { scope: decision.kind });
    return decision;
  };

  try {
    const session = await openInvoice(browser, origin);
    ({ context, page } = session);
    record('portal-opened');
    const modal = page.locator('dialog[open]');
    if (await modal.count()) {
      if (await modal.count() !== 1 || await modal.getAttribute('data-dialog-kind') !== 'information') {
        record('conventional-failure', 'Unsupported blocking modal');
        throw new Error('Unsupported blocking modal');
      }
      const snapshot = await capture(page, 'modal', invoice);
      const known = snapshot.heading === 'Invoice entry notice' && snapshot.candidates.filter(candidate => candidate.evidence.name === 'Continue');
      if (known && known.length === 1 && known[0].permittedDismissal) {
        await dismissModal(session, snapshot, known[0]);
        record('conventional-modal-dismissed');
      } else {
        record('conventional-failure', 'Unrecognized informational modal dismissal');
        const decision = await ask(snapshot, [], new Set());
        if (decision.kind !== 'modal') throw new Error('Modal action was not validated');
        await dismissModal(session, snapshot, decision.candidate);
        result.validatedAiAction = options.adviser?.mode === 'live';
        record('playwright-modal-dismissed', { candidateId: decision.candidate.evidence.id });
      }
    }
    if ((await formValues(page)).some(Boolean)) throw new Error('Existing values prevent independent write verification');
    session.assertRoute('/invoice');
    await page.locator('#invoice-form').waitFor({ state: 'visible' });
    const snapshot = await capture(page, 'fields', invoice);
    const { mapping, missing } = await conventionalFields(page, snapshot, record);
    if (missing.length) {
      record('conventional-failure', { unresolved: missing });
      const decision = await ask(snapshot, missing, new Set(mapping.values()));
      if (decision.kind !== 'fields') throw new Error('Field actions were not validated');
      for (const [field, candidate] of decision.mapping) mapping.set(field, candidate);
    }
    await writeFields(session, snapshot, mapping, invoice, result.writes);
    if (missing.length && options.adviser?.mode === 'live') result.validatedAiAction = true;
    record('playwright-fields-filled', result.writes.map(({ field, readback }) => ({ field, readback })));
    const review = await readCanonicalReview(session, invoice);
    Object.assign(result, review);
    record('canonical-verification', review.verification);
    if (!review.verification.ok) throw new Error('Canonical draft disagrees with the intended business fields');
    result.outcome = 'verified-draft';
  } catch (error) {
    result.reason = error instanceof Error ? error.message.split('\n')[0].slice(0, 240) : 'Unexpected browser error';
    record('escalated', result.reason);
  } finally {
    result.durationMs = elapsed();
    if (recoveryStarted !== undefined) result.recoveryMs = result.durationMs - recoveryStarted;
    record('final-outcome', result.outcome);
    try {
      if (page && options.screenshot) await page.screenshot({ path: options.screenshot, timeout: ACTION_TIMEOUT_MS });
      if (page && options.holdMs) await new Promise(resolve => setTimeout(resolve, options.holdMs));
    } finally {
      await context?.close();
    }
  }
  return result;
}
