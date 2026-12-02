import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openBrowser } from '../../prototype/browser.ts';
import { startApplication } from '../src/server.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const OUT = join(ROOT, 'evidence', 'stage5m', 'offline-acceptance');

async function req<T>(origin: string, path: string, method = 'GET', body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(origin + path, {
    method,
    headers: { Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: (await res.json()) as T };
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const dir = await mkdtemp(join(tmpdir(), 'fp-5m-ui-'));
  const doliCfg = JSON.parse(await readFile(join(ROOT, 'docs', 'configs', 'dolibarr-prospect-workflow.json'), 'utf8'));

  const app = await startApplication({
    dataDir: dir,
    adviser: {
      extract: async () => ({}),
      recommend: async () => ({ outcome: 'ambiguous', mappings: [], dismissalId: null, reason: 'offline-ui' }),
    },
    testLedger: join(dir, 'ledger.sqlite'),
    disableBackgroundTimers: true,
  });

  const browser = await openBrowser();
  try {
    // 1. Register two distinct BYOA profiles: one verified-submission-eligible loopback lab, one preparation-only hosted HTTPS
    const r1 = await req(app.origin, '/api/applications', 'POST', doliCfg.profile);
    assert.equal(r1.status, 201);

    const r2 = await req(app.origin, '/api/applications', 'POST', {
      id: 'byoa-hosted-sandbox',
      displayName: 'Hosted Support Portal · HTTPS Sandbox',
      deploymentMode: 'hosted-https',
      origins: ['https://sandbox.example.invalid'],
      allowedRoutes: [
        { id: 'auth', pathPattern: '/login', methods: ['GET', 'POST'], requestClass: 'auth', allowQuery: true, purpose: 'both' },
        { id: 'create-get', pathPattern: '/tickets/new', methods: ['GET'], requestClass: 'read-navigation', allowQuery: true, purpose: 'operator' },
        { id: 'create-post', pathPattern: '/tickets', methods: ['POST'], requestClass: 'consequential-write', allowQuery: false, purpose: 'operator' },
      ],
      tenantMarker: { expectedTenant: 'Synthetic Hosted Tenant' },
      pageLandmarks: [{ pageId: 'ticket-new', label: 'New Support Ticket', pathPattern: '/tickets/new', requiredSelectors: [] }],
      operatorRole: { roleName: 'fp-hosted-operator', canWrite: true },
      supportTier: 'preparation-only',
      qualificationStatus: 'unqualified',
    });
    assert.equal(r2.status, 201);

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const checks: { name: string; width: number; theme: string; overflow: number; ok: boolean }[] = [];

    const verifyViewport = async (name: string, width: number, theme: 'dark' | 'light', screenshotFile?: string) => {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(t => {
        document.documentElement.dataset.theme = t;
        localStorage.setItem('fp-theme', t);
      }, theme);
      await page.waitForTimeout(120);
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      const overflow = Math.max(0, metrics.scrollWidth - metrics.innerWidth);
      checks.push({ name, width, theme, overflow, ok: overflow <= 2 });
      assert.ok(overflow <= 2, `Horizontal overflow on ${name} (${width}px ${theme}): ${overflow}px`);
      if (screenshotFile) {
        await page.screenshot({ path: join(OUT, screenshotFile), fullPage: true });
      }
    };

    await page.goto(app.origin, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Applications/i }).first().click();
    await page.waitForSelector('text=Applications (BYOA)');
    await page.waitForSelector('text=Dolibarr 20.0.2');
    await page.waitForSelector('text=Workflow eligible for verified submission');
    await page.waitForSelector('text=Workflow preparation-only');
    await page.waitForSelector('text=Application not connected');

    await verifyViewport('applications-desktop-dark', 1440, 'dark', '01-applications-desktop-dark.png');
    await verifyViewport('applications-desktop-light', 1440, 'light', '02-applications-desktop-light.png');
    await verifyViewport('applications-narrow-dark', 720, 'dark', '03-applications-narrow-dark.png');
    await verifyViewport('applications-narrow-light', 720, 'light', '04-applications-narrow-light.png');

    // Open Registration form and verify desktop + narrow cleanly
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: /Register application/i }).click();
    await page.waitForSelector('text=Register authorized application');
    await verifyViewport('applications-register-desktop-light', 1440, 'light', '05-applications-register-light.png');
    await verifyViewport('applications-register-narrow-dark', 720, 'dark');

    await writeFile(join(OUT, 'ui-verification.json'), JSON.stringify({
      verifiedAt: new Date().toISOString(),
      checks,
      allPassed: checks.every(c => c.ok),
    }, null, 2));
    console.log(`Stage 5M dashboard UI acceptance passed (${checks.length}/${checks.length} responsive dark/light checks).`);
  } finally {
    await browser.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

void main();
