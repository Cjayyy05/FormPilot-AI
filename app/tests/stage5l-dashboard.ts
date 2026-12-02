import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openBrowser } from '../../prototype/browser.ts';
import { draftFor } from '../src/authoring-model.ts';
import { defaultSemanticPolicyFor } from '../src/contracts.ts';
import type { Adviser } from '../src/gemini.ts';
import { startApplication } from '../src/server.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const OUT = join(ROOT, 'evidence', 'stage5l', 'offline-acceptance');

async function req<T>(origin: string, path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(origin + path, {
    method,
    headers: { Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as T;
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data;
}

async function waitStatus(origin: string, runId: string, states: string[]) {
  for (let i = 0; i < 200; i++) {
    const d = await req<{ run: { status: string }; semanticReviews: { id: string }[] }>(origin, `/api/runs/${runId}`);
    if (states.includes(d.run.status)) return d;
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Run ${runId} did not settle`);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const dir = await mkdtemp(join(tmpdir(), 'fp-5l-ui-'));
  let mode: 'none' | 'usd-conflict' | 'novel-remittance' = 'none';
  const adviser: Adviser = {
    extract: async () => ({}),
    recommend: async () => ({ status: 'ambiguous', mappings: [] }),
    assessSemantics: async (_runId, input) => ({
      outcome: 'equivalent',
      reasonCode: 'synonym_or_paraphrase',
      evidenceIds: [input.evidenceItems[0]?.id ?? 'ev-1'],
      summary: 'Remittance Sum matches the published Total Amount contract.',
    }),
  };

  const app = await startApplication({
    dataDir: dir,
    adviser,
    testLedger: join(dir, 'ledger.sqlite'),
    disableBackgroundTimers: true,
    erpPresentation: async (page, step) => {
      if (step !== 'financial') return;
      if (mode === 'usd-conflict') {
        await page.evaluate(() => {
          const lbl = document.querySelector('label[for="invoice-total"]');
          if (lbl) lbl.textContent = 'Total amount (USD)';
        });
      }
      if (mode === 'novel-remittance') {
        await page.evaluate(() => {
          const lbl = document.querySelector('label[for="invoice-total"]');
          if (lbl) lbl.textContent = 'Remittance Sum (MYR)';
        });
      }
    },
  });

  const browser = await openBrowser();
  const overflowResults: { view: string; theme: string; viewport: string; scrollWidth: number; innerWidth: number; pass: boolean }[] = [];

  try {
    // Seed one legacy workflow and one semantic-protected workflow
    const legacy = await req<{ id: string }>(app.origin, '/api/workflows', 'POST', {
      name: 'Legacy Supplier Invoice',
      target: 'simulated-erp',
      scaffold: true,
    });
    const semWf = await req<{ id: string; revision: number }>(app.origin, '/api/workflows', 'POST', {
      name: 'Protected Supplier Invoice',
      target: 'simulated-erp',
      scaffold: true,
    });
    const base = draftFor('Protected Supplier Invoice', 'simulated-erp', true);
    const saved = await req<{ revision: number }>(app.origin, `/api/workflows/${semWf.id}`, 'PUT', {
      revision: semWf.revision,
      draft: { ...base, semanticPolicy: defaultSemanticPolicyFor('simulated-erp', base.fields, base.actions) },
    });
    const input = { supplier: 'Meranti Lab', invoiceNumber: 'INV-5L-UI-01', invoiceDate: '2026-05-05', currency: 'MYR', total: '980.00' };
    const dry = await req<{ id: string; entry: { revision: number } }>(app.origin, `/api/workflows/${semWf.id}/test`, 'POST', {
      revision: saved.revision,
      input,
    });
    await waitStatus(app.origin, dry.id, ['prepared']);
    await req(app.origin, `/api/workflows/${semWf.id}/publish`, 'POST', {
      revision: dry.entry.revision,
      reviewed: true,
      testRunId: dry.id,
    });

    // Run 1: USD conflict (hard block)
    mode = 'usd-conflict';
    const blocked = await req<{ id: string }>(app.origin, `/api/workflows/${semWf.id}/execute`, 'POST', { version: 1, input });
    await waitStatus(app.origin, blocked.id, ['needs-review']);

    // Run 2: Novel equivalence (human confirmation required)
    mode = 'novel-remittance';
    const novel = await req<{ id: string }>(app.origin, `/api/workflows/${semWf.id}/execute`, 'POST', { version: 1, input: { ...input, invoiceNumber: 'INV-5L-UI-02' } });
    const novelData = await waitStatus(app.origin, novel.id, ['needs-review']);

    // Run 3: Confirm equivalence -> verified attestation in Mappings view!
    await req(app.origin, `/api/runs/${novel.id}/semantic-confirm`, 'POST', {
      reviewId: novelData.semanticReviews[0]!.id,
      confirmEquivalence: true,
      reason: 'Confirmed equivalent wording in UI verification.',
    });
    await waitStatus(app.origin, novel.id, ['awaiting-approval']);

    // Run 4: Create another novel review run so we can screenshot the active pending confirmation UI too
    const semWf2 = await req<{ id: string; revision: number }>(app.origin, '/api/workflows', 'POST', {
      name: 'Protected Invoice Review Demo',
      target: 'simulated-erp',
      scaffold: true,
    });
    const base2 = draftFor('Protected Invoice Review Demo', 'simulated-erp', true);
    const saved2 = await req<{ revision: number }>(app.origin, `/api/workflows/${semWf2.id}`, 'PUT', {
      revision: semWf2.revision,
      draft: { ...base2, semanticPolicy: defaultSemanticPolicyFor('simulated-erp', base2.fields, base2.actions) },
    });
    mode = 'none';
    const dry2 = await req<{ id: string; entry: { revision: number } }>(app.origin, `/api/workflows/${semWf2.id}/test`, 'POST', { revision: saved2.revision, input });
    await waitStatus(app.origin, dry2.id, ['prepared']);
    await req(app.origin, `/api/workflows/${semWf2.id}/publish`, 'POST', { revision: dry2.entry.revision, reviewed: true, testRunId: dry2.id });
    mode = 'novel-remittance';
    const novelPending = await req<{ id: string }>(app.origin, `/api/workflows/${semWf2.id}/execute`, 'POST', { version: 1, input: { ...input, invoiceNumber: 'INV-5L-UI-03' } });
    await waitStatus(app.origin, novelPending.id, ['needs-review']);

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const checkOverflow = async (view: string, theme: string, width: number, height: number) => {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      overflowResults.push({ view, theme, viewport: `${width}x${height}`, ...metrics, pass: metrics.scrollWidth <= metrics.innerWidth + 2 });
    };

    // 1. Workflows library (Legacy vs Semantic protected badges) + Semantic Contracts editor (dark)
    await page.goto(app.origin, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Workflows', exact: true }).click();
    await page.getByText('Protected Supplier Invoice').waitFor();
    await page.getByText('Legacy contract').first().waitFor();
    await page.getByText('Semantic protected').first().waitFor();
    await page.screenshot({ path: join(OUT, '01-workflows-protection-dark.png'), fullPage: true });
    await checkOverflow('workflows-library', 'dark', 1440, 900);
    await checkOverflow('workflows-library', 'dark', 720, 900);

    // Open editor for semantic workflow and capture Semantic field contracts section
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('.workflow-library-row', { hasText: 'Protected Supplier Invoice' }).getByRole('button', { name: 'Open' }).click();
    await page.locator('#workflow-semantics').waitFor();
    await page.locator('#workflow-semantics').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(OUT, '02-semantic-contracts-editor-dark.png') });

    // 2. Hard-blocked USD semantic drift review (dark)
    await page.goto(`${app.origin}/?run=${blocked.id}`, { waitUntil: 'networkidle' });
    await page.getByText('Unsafe change blocked').waitFor();
    await page.screenshot({ path: join(OUT, '03-semantic-hard-block-dark.png'), fullPage: true });
    await checkOverflow('semantic-hard-block', 'dark', 1440, 900);
    await checkOverflow('semantic-hard-block', 'dark', 720, 900);

    // 3. Novel equivalence confirmation review (light theme!)
    await page.goto(`${app.origin}/?run=${novelPending.id}`, { waitUntil: 'networkidle' });
    await page.getByText('Semantic change detected').waitFor();
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(OUT, '04-semantic-novel-confirm-light.png'), fullPage: true });
    await checkOverflow('semantic-novel-confirm', 'light', 1440, 900);
    await checkOverflow('semantic-novel-confirm', 'light', 720, 900);

    // 4. Mappings -> Semantic attestations tab (light & dark)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: /Mappings/i }).click();
    await page.getByRole('tab', { name: /Semantic attestations/i }).click();
    await page.getByText('Verified · Reusable').waitFor();
    await page.screenshot({ path: join(OUT, '05-semantic-attestations-light.png'), fullPage: true });
    await checkOverflow('semantic-attestations', 'light', 1440, 900);
    await checkOverflow('semantic-attestations', 'light', 720, 900);

    await context.close();
    assert.ok(overflowResults.every(r => r.pass), `Overflow failure detected: ${JSON.stringify(overflowResults.filter(r => !r.pass))}`);
    await writeFile(join(OUT, 'ui-verification.json'), JSON.stringify({
      verifiedAt: new Date().toISOString(),
      legacyWorkflowId: legacy.id,
      protectedWorkflowId: semWf.id,
      blockedRunId: blocked.id,
      confirmedRunId: novel.id,
      pendingNovelRunId: novelPending.id,
      erpRecordCount: app.erpRecordCount(),
      overflowChecks: overflowResults,
    }, null, 2));
    console.log(`Stage 5L dashboard UI acceptance PASSED (${overflowResults.length}/${overflowResults.length} responsive checks, 5 screenshots).`);
  } finally {
    await browser.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

void main();
