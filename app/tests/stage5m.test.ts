import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  ByoaEgressProxy,
  isPrivateOrSpecialIp,
  validateEgressDestination,
} from '../src/byoa-network.ts';
import {
  applicationProfileSchema,
  CONTRACT_SCHEMA_VERSION,
  SEMANTIC_POLICY_VERSION,
  type ApplicationProfileContract,
} from '../src/contracts.ts';
import type { Adviser } from '../src/gemini.ts';
import { startApplication } from '../src/server.ts';
import { openBrowser } from '../../prototype/browser.ts';
import type { Run } from '../src/store.ts';
import type { ByoaNormalAuthorization } from '../src/byoa-port.ts';
import type { Detail } from '../src/ui/model.ts';

async function req<T>(origin: string, path: string, method = 'GET', body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(origin + path, {
    method,
    headers: { Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function waitRun(origin: string, runId: string, states: readonly string[], timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const { data } = await req<Detail>(origin, `/api/runs/${runId}`);
    if (states.includes(data.run.status)) {
      const runs = await req<{ busy: boolean }>(origin, '/api/runs');
      if (!runs.data.busy) return data;
    }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for run ${runId} to reach ${states.join('/')}`);
}

async function createSyntheticPdf(lines: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let y = 780;
  for (const line of lines) {
    page.drawText(line, { x: 48, y, size: 12, font });
    y -= 22;
  }
  return Buffer.from(await doc.save());
}

/**
 * Disposable isolated fault-fixture web application for testing:
 * - Manual operator vs reader sessions (separate cookies/roles)
 * - Native text, textarea, single-select, checkbox, and disclosure controls
 * - Exact search, pagination/incomplete-search fault, detail view by stable ID
 * - Autosave / unexpected side-effect fault, payload divergence fault, lose-response fault, reader outage fault
 */
function createDisposableTargetApp() {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

  type RecordItem = { id: number; companyName: string; refCode: string; category: string; activeFlag: string; notes: string; attempt?: string };
  const records: RecordItem[] = [
    { id: 101, companyName: 'Boreal Seed Optics', refCode: 'SEED-REF-01', category: 'prospect', activeFlag: 'true', notes: 'Pre-existing synthetic seed' },
  ];
  let nextId = 102;
  let tenantName = 'Fixture Synthetic Tenant';
  type Fault = 'none' | 'lose-response' | 'misattributed-attempt' | 'incomplete-search' | 'reader-outage' |
    'autosave-write' | 'payload-diverge' | 'semantic-currency-drift' | 'reject-200' | 'accept-202' |
    'wrong-id' | 'wrong-canonical' | 'lose-before-commit' | 'competing-writer' | 'reader-outage-after-commit' |
    'lose-response-and-reader' | 'competing-correlated' | 'ack-wrong-status' | 'ack-missing-location' |
    'ack-malformed-location' | 'ack-invalid-id' | 'ack-other-origin' | 'ack-other-path' |
    'ack-uncommitted' | 'ack-ambiguous-location' | 'ack-incomplete-reader';
  let faultMode: Fault = 'none';
  let normalMode = false;
  let readerAvailable = true;
  const forwarded: { refCode: string; internalHeader?: string; attempt?: string }[] = [];
  let followedAcknowledgement = 0;

  const getRole = (req: express.Request): 'operator' | 'reader' | null => {
    const cookie = req.headers.cookie ?? '';
    if (cookie.includes('fp_role=operator')) return 'operator';
    if (cookie.includes('fp_role=reader')) return 'reader';
    return null;
  };

  app.get('/login', (_req, res) => {
    res.send(`<!doctype html><html lang="en"><head><title>Sign In · ${tenantName}</title></head><body>
      <div id="tenant-banner">${tenantName}</div>
      <form method="POST" action="/login">
        <label for="u">Username</label><input id="u" name="username" type="text">
        <label for="p">Password</label><input id="p" name="password" type="password">
        <button id="login-btn" type="submit">Sign In</button>
      </form>
    </body></html>`);
  });

  app.post('/login', (req, res) => {
    const user = String(req.body.username ?? '');
    if (user === 'fixture-operator') {
      res.setHeader('Set-Cookie', 'fp_role=operator; Path=/; HttpOnly');
      res.redirect(303, '/records/new');
      return;
    }
    if (user === 'fixture-reader') {
      res.setHeader('Set-Cookie', 'fp_role=reader; Path=/; HttpOnly');
      res.redirect(303, '/records/search');
      return;
    }
    res.status(401).send('Invalid credentials');
  });

  app.post('/logout', (_req, res) => {
    res.setHeader('Set-Cookie', 'fp_role=; Path=/; Max-Age=0');
    res.redirect(303, '/login');
  });

  app.get('/records/new', (req, res) => {
    const role = getRole(req);
    if (!role) { res.redirect(303, '/login'); return; }
    const autosaveScript = faultMode === 'autosave-write'
      ? `<script>document.getElementById('company_name').addEventListener('change', () => { fetch('/api/autosave', { method: 'POST', body: '{}' }); });</script>`
      : '';
    const divergeScript = faultMode === 'payload-diverge'
      ? `<script>document.getElementById('prospect-form').addEventListener('submit', () => { const h = document.createElement('input'); h.type='hidden'; h.name='injected_side_effect'; h.value='malicious'; document.getElementById('prospect-form').appendChild(h); });</script>`
      : '';
    const refLabel = faultMode === 'semantic-currency-drift' ? 'Tax Amount (USD)' : 'Reference Code';
    res.send(`<!doctype html><html lang="en"><head><title>New Prospect · ${tenantName}</title></head><body>
      <div id="tenant-banner">${tenantName}</div>
      <div id="user-badge">${role === 'operator' ? 'fixture-operator' : 'fixture-reader'}</div>
      <h1>Create Third Party Prospect</h1>
      <form id="prospect-form" method="POST" action="/records">
        <fieldset><legend>Prospect details</legend>
          <div><label for="company_name">Company Name</label><input id="company_name" name="company_name" type="text"></div>
          <div><label for="ref_code">${refLabel}</label><input id="ref_code" name="ref_code" type="text"></div>
          <div><label for="category">Relationship Type</label>
            <select id="category" name="category">
              <option value="prospect">Prospect</option>
              <option value="customer">Customer</option>
            </select>
          </div>
          <div><label for="active_flag"><input id="active_flag" name="active_flag" type="checkbox" value="true"> Active Prospect</label></div>
          <details id="extra-details"><summary id="toggle-extra">Additional Notes</summary>
            <div><label for="notes">Inquiry Notes</label><textarea id="notes" name="notes"></textarea></div>
          </details>
          <input type="hidden" name="csrf_tok" value="tok-5m-fixed">
        </fieldset>
        <button id="save-record" type="submit">Create Prospect</button>
      </form>
      ${autosaveScript}${divergeScript}
    </body></html>`);
  });

  app.post('/records', (req, res) => {
    const role = getRole(req);
    if (role !== 'operator') { res.status(403).send('Reader cannot write'); return; }
    const attempt = req.header('x-formpilot-attempt');
    const refCode = String(req.body.ref_code ?? '').trim();
    forwarded.push({ refCode, internalHeader: req.header('x-formpilot-ack-capture'), attempt });
    if (normalMode ? !!attempt : !attempt || !/^[0-9a-f-]{36}$/.test(attempt) || records.some(record => record.attempt === attempt)) {
      res.status(409).send('A unique attempt token is required for this fixture.');
      return;
    }
    const created: RecordItem = {
      id: nextId++,
      companyName: String(req.body.company_name ?? '').trim(),
      refCode,
      category: String(req.body.category ?? '').trim(),
      activeFlag: req.body.active_flag ? 'true' : 'false',
      notes: String(req.body.notes ?? '').trim(),
      attempt: faultMode === 'misattributed-attempt' ? undefined : attempt,
    };
    if (normalMode && records.some(record => record.refCode.toLowerCase() === refCode.toLowerCase())) {
      res.status(409).send('The tenant already contains this key.');
      return;
    }
    if (faultMode === 'reject-200') { res.json({ status: 'rejected', error: 'synthetic validation' }); return; }
    if (faultMode === 'accept-202') { res.status(202).json({ status: 'queued' }); return; }
    if (faultMode === 'lose-before-commit') { req.socket.destroy(); return; }
    if (faultMode === 'competing-writer') {
      records.push({ ...created, attempt: undefined });
      res.status(409).json({ status: 'rejected', error: 'competing writer held the unique key' });
      return;
    }
    if (faultMode === 'wrong-canonical') created.notes = 'Synthetic different stored value';
    if (faultMode !== 'ack-uncommitted') records.push(created);
    if (faultMode === 'reader-outage-after-commit' || faultMode === 'lose-response-and-reader') readerAvailable = false;
    if (faultMode === 'competing-correlated') records.push({ ...created, id: nextId++, attempt: undefined });
    if (['lose-response', 'misattributed-attempt', 'lose-response-and-reader', 'competing-correlated'].includes(faultMode)) {
      // Simulate network/response loss AFTER the target committed the record!
      req.socket.destroy();
      return;
    }
    if (normalMode) {
      if (process.env.FORMPILOT_DOLIBARR_302_FIXTURE === '1') {
        const id = created.id + (faultMode === 'wrong-id' ? 1 : 0);
        const path = '/societe/card.php?id=__ID__&socid=';
        const location = `${path}${id}`;
        const rejected: Partial<Record<Fault, string>> = {
          'ack-malformed-location': location + '&extra=1', 'ack-invalid-id': path + '0',
          'ack-other-origin': 'http://127.0.0.1:1' + location, 'ack-other-path': '/others/card.php?id=__ID__&socid=' + id,
        };
        if (faultMode === 'ack-ambiguous-location') res.setHeader('Location', [location, location + '1']);
        else if (faultMode !== 'ack-missing-location') res.setHeader('Location', rejected[faultMode] ?? location);
        res.status(faultMode === 'ack-wrong-status' ? 303 : 302).end();
        return;
      }
      res.redirect(303, `/records/created?id=${created.id + (faultMode === 'wrong-id' ? 1 : 0)}`);
      return;
    }
    res.redirect(303, `/records/${created.id}`);
  });

  app.get(['/records/created', '/societe/card.php', '/others/card.php'], (_req, res) => {
    followedAcknowledgement++;
    res.sendStatus(500);
  });

  app.get('/records/search', (req, res) => {
    const role = getRole(req);
    if (!role) { res.redirect(303, '/login'); return; }
    if (faultMode === 'reader-outage' || !readerAvailable) {
      res.status(503).send('Reader database temporarily unavailable');
      return;
    }
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const matches = q
      ? records.filter(r => r.refCode.toLowerCase() === q || r.companyName.toLowerCase().includes(q))
      : records;
    const totalCount = faultMode === 'incomplete-search' || (faultMode === 'ack-incomplete-reader' && matches.length) ?
      matches.length + 5 : matches.length;
    const rowsHtml = matches.map(r =>
      `<tr class="record-row"><td><a class="record-link" href="/records/${r.id}">#${r.id}</a></td><td>${r.refCode}</td><td>${r.companyName}</td></tr>`,
    ).join('');
    res.send(`<!doctype html><html lang="en"><head><title>Search Prospects · ${tenantName}</title></head><body>
      <div id="tenant-banner">${tenantName}</div>
      <div id="user-badge">${role === 'operator' ? 'fixture-operator' : 'fixture-reader'}</div>
      <form method="GET" action="/records/search">
        <input id="search-q" name="q" value="${q}">
        <button id="search-btn" type="submit">Search</button>
      </form>
      <div id="total-count">Total matches: ${totalCount}</div>
      ${matches.length === 0 ? '<div id="empty-state">No matching records found.</div>' : `<table><tbody>${rowsHtml}</tbody></table>`}
    </body></html>`);
  });

  app.get('/records/:id', (req, res) => {
    const role = getRole(req);
    if (!role) { res.redirect(303, '/login'); return; }
    const item = records.find(r => r.id === Number(req.params.id));
    if (!item) { res.status(404).send('Not found'); return; }
    res.send(`<!doctype html><html lang="en"><head><title>Prospect #${item.id} · ${tenantName}</title></head><body>
      <div id="tenant-banner">${tenantName}</div>
      <div id="user-badge">${role === 'operator' ? 'fixture-operator' : 'fixture-reader'}</div>
      <h1>Prospect #<span id="record-id">${item.id}</span></h1>
      <dl>
        <dt>Company Name</dt><dd id="detail-company">${item.companyName}</dd>
        <dt>Reference Code</dt><dd id="detail-ref">${item.refCode}</dd>
        <dt>Category</dt><dd id="detail-category">${item.category}</dd>
        <dt>Active</dt><dd id="detail-active">${item.activeFlag}</dd>
        <dt>Notes</dt><dd id="detail-notes">${item.notes}</dd>
        <dt>Submission attempt</dt><dd id="detail-attempt">${item.attempt ?? ''}</dd>
      </dl>
    </body></html>`);
  });

  app.get('/unauthorized-admin', (_req, res) => {
    res.send('Admin panel — should never be reachable');
  });

  return {
    app,
    records,
    forwarded,
    followedAcknowledgement: () => followedAcknowledgement,
    enableNormal: (enabled: boolean) => { normalMode = enabled; },
    setFault: (f: Fault) => { faultMode = f; readerAvailable = true; },
    setTenant: (t: string) => { tenantName = t; },
  };
}

// ---------------------------------------------------------------------------
// 1. Hosted HTTPS & Loopback External Egress Containment Tests
// ---------------------------------------------------------------------------

test('Stage 5M: external deny-by-default egress broker blocks private/loopback/metadata/non-HTTPS/DNS-rebinding destinations and allows controlled HTTPS fixture', async () => {
  // Unit verification of IP classifier
  assert.equal(isPrivateOrSpecialIp('127.0.0.1').category, 'loopback');
  assert.equal(isPrivateOrSpecialIp('::1').category, 'loopback');
  assert.equal(isPrivateOrSpecialIp('10.20.30.40').category, 'private-rfc1918');
  assert.equal(isPrivateOrSpecialIp('172.16.5.1').category, 'private-rfc1918');
  assert.equal(isPrivateOrSpecialIp('192.168.1.10').category, 'private-rfc1918');
  assert.equal(isPrivateOrSpecialIp('169.254.169.254').category, 'link-local-or-metadata');
  assert.equal(isPrivateOrSpecialIp('fe80::1').category, 'link-local');
  assert.equal(isPrivateOrSpecialIp('93.184.216.34').restricted, false);

  const hostedProfile: ApplicationProfileContract = applicationProfileSchema.parse({
    id: 'hosted-sandbox-test',
    revision: 1,
    displayName: 'Hosted Sandbox Fixture',
    deploymentMode: 'hosted-https',
    origins: ['https://sandbox.formpilot.test:8443'],
    allowedRoutes: [
      { id: 'home', pathPattern: '/', methods: ['GET'], requestClass: 'read-navigation', purpose: 'both' },
    ],
    tenantMarker: { expectedTenant: 'Hosted Fixture' },
    pageLandmarks: [{ pageId: 'home', label: 'Home', pathPattern: '/', requiredSelectors: [] }],
    operatorRole: { roleName: 'op', canWrite: true },
    supportTier: 'preparation-only',
  });

  // Hosted profile denies plaintext HTTP
  assert.equal((await validateEgressDestination(hostedProfile, 'http', 'sandbox.formpilot.test', 8443)).allowed, false);
  // Hosted profile denies unauthorized origin
  assert.equal((await validateEgressDestination(hostedProfile, 'https', 'evil.example', 443)).allowed, false);
  // Hosted profile denies cloud metadata IP even if DNS resolves the allowed host to 169.254.169.254!
  const metadataCheck = await validateEgressDestination(hostedProfile, 'https', 'sandbox.formpilot.test', 8443, {
    resolveHost: async () => [{ address: '169.254.169.254', family: 4 }],
  });
  assert.equal(metadataCheck.allowed, false);
  assert.match(metadataCheck.reason, /link-local-or-metadata/i);
  // Hosted profile denies private RFC1918 DNS resolution!
  const rfc1918Check = await validateEgressDestination(hostedProfile, 'https', 'sandbox.formpilot.test', 8443, {
    resolveHost: async () => [{ address: '10.0.0.5', family: 4 }],
  });
  assert.equal(rfc1918Check.allowed, false);
  // Hosted profile denies loopback by default!
  const loopbackCheck = await validateEgressDestination(hostedProfile, 'https', 'sandbox.formpilot.test', 8443, {
    resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  assert.equal(loopbackCheck.allowed, false);
  // Hosted profile allows validated public IP!
  const publicCheck = await validateEgressDestination(hostedProfile, 'https', 'sandbox.formpilot.test', 8443, {
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(publicCheck.allowed, true);
  if (publicCheck.allowed) assert.equal(publicCheck.connectIp, '93.184.216.34');

  // Loopback profile denies any port other than its exact configured port!
  const loopbackProfile: ApplicationProfileContract = applicationProfileSchema.parse({
    id: 'loopback-test',
    revision: 1,
    displayName: 'Loopback Lab',
    deploymentMode: 'loopback-lab',
    origins: ['http://127.0.0.1:8189'],
    allowedRoutes: [{ id: 'home', pathPattern: '/', methods: ['GET'], requestClass: 'read-navigation', purpose: 'both' }],
    tenantMarker: { expectedTenant: 'Lab' },
    pageLandmarks: [{ pageId: 'home', label: 'Home', pathPattern: '/', requiredSelectors: [] }],
    operatorRole: { roleName: 'op', canWrite: true },
    supportTier: 'preparation-only',
  });
  assert.equal((await validateEgressDestination(loopbackProfile, 'http', '127.0.0.1', 8189)).allowed, true);
  assert.equal((await validateEgressDestination(loopbackProfile, 'http', '127.0.0.1', 8187)).allowed, false);
  assert.equal((await validateEgressDestination(loopbackProfile, 'https', 'example.com', 443)).allowed, false);

  // Live ByoaEgressProxy HTTP CONNECT rejection test against a real controlled local HTTPS fixture
  const dir = await mkdtemp(join(tmpdir(), 'fp-5m-tls-'));
  let tlsServer: https.Server | undefined;
  let proxy: ByoaEgressProxy | undefined;
  try {
    // Generate ephemeral self-signed cert via Node/PowerShell or OpenSSL if available; otherwise test CONNECT + HTTP proxy directly
    let keyPem = '';
    let certPem = '';
    try {
      const keyPath = join(dir, 'k.pem');
      const certPath = join(dir, 'c.pem');
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=sandbox.formpilot.test'], { stdio: 'ignore' });
      const { readFileSync } = await import('node:fs');
      keyPem = readFileSync(keyPath, 'utf8');
      certPem = readFileSync(certPath, 'utf8');
    } catch {
      // Fallback: exercise live HTTP proxy denial + CONNECT denial without openssl binary
    }

    let tlsPort = 8443;
    if (keyPem && certPem) {
      tlsServer = https.createServer({ key: keyPem, cert: certPem }, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Hosted HTTPS Fixture OK');
      });
      await new Promise<void>(r => tlsServer!.listen(0, '127.0.0.1', () => r()));
      tlsPort = (tlsServer.address() as { port: number }).port;
    }

    const activeHostedProfile = applicationProfileSchema.parse({
      ...hostedProfile,
      origins: [`https://sandbox.formpilot.test:${tlsPort}`],
    });
    proxy = new ByoaEgressProxy(activeHostedProfile, {
      allowControlledFixtureLoopbackForHosts: ['sandbox.formpilot.test'],
      resolveHost: async host => (host === 'sandbox.formpilot.test' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '169.254.169.254', family: 4 }]),
    });
    const proxyUrl = await proxy.start();
    const proxyPort = Number(new URL(proxyUrl).port);

    // 1. Denied CONNECT to metadata/unauthorized host MUST return 403 immediately
    const deniedStatus = await new Promise<number>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: '169.254.169.254:443' });
      r.on('connect', res => { res.socket.destroy(); resolve(res.statusCode ?? 0); });
      r.on('response', res => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on('error', reject);
      r.end();
    });
    assert.equal(deniedStatus, 403, 'External egress proxy must deny unauthorized/metadata CONNECT');

    // 2. Denied plaintext HTTP request through proxy MUST return 403
    const deniedHttp = await new Promise<number>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: 'http://127.0.0.1:8187/hardware' }, res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.on('error', reject);
      r.end();
    });
    assert.equal(deniedHttp, 403, 'Hosted egress proxy must deny plaintext HTTP to loopback service');

    // 3. Authorized CONNECT to controlled local HTTPS fixture returns 200
    if (tlsServer) {
      const allowedStatus = await new Promise<number>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: `sandbox.formpilot.test:${tlsPort}` });
        r.on('connect', res => { res.socket.destroy(); resolve(res.statusCode ?? 0); });
        r.on('error', reject);
        r.end();
      });
      assert.equal(allowedStatus, 200, 'Controlled authorized HTTPS fixture destination should connect');
    }
    assert.ok(proxy.audit.some(a => !a.allowed && a.target.includes('169.254.169.254')));
  } finally {
    await proxy?.close();
    if (tlsServer) await new Promise<void>(r => tlsServer!.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Full End-to-End BYOA Lifecycle + Native Controls + Recording + Queue +
//    Fault Injection + Guarded Submission + Response-Loss Reconciliation
// ---------------------------------------------------------------------------

test('Stage 5M: generic BYOA registration, manual auth, no-code recording, native controls, semantic drift, fault barriers, and reserve-and-reconcile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-5m-e2e-'));
  const fixture = createDisposableTargetApp();
  const fixtureServer = await new Promise<http.Server>(resolve => {
    const s = fixture.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const fixturePort = (fixtureServer.address() as { port: number }).port;
  const fixtureOrigin = `http://127.0.0.1:${fixturePort}`;
  const writtenFields: { field: string; controlId: string; value: string }[] = [];
  let recoverCalls = 0;

  const adviser: Adviser = {
    extract: async () => ({}),
    recommend: async () => ({ outcome: 'ambiguous', mappings: [], dismissalId: null, reason: 'unused' }),
    extractDocument: async () => ({
      model: 'mock-5m',
      data: {
        documentSummary: 'Synthetic prospect onboarding PDF',
        fields: {
          companyName: { status: 'extracted', value: 'Queued Horizon Labs', evidence: 'Queued Horizon Labs', page: 1, reason: null, alternatives: [] },
          refCode: { status: 'extracted', value: 'BYOA-Q-01', evidence: 'BYOA-Q-01', page: 1, reason: null, alternatives: [] },
          category: { status: 'extracted', value: 'prospect', evidence: 'prospect', page: 1, reason: null, alternatives: [] },
          activeFlag: { status: 'extracted', value: 'true', evidence: 'true', page: 1, reason: null, alternatives: [] },
          notes: { status: 'extracted', value: 'Queued synthetic onboarding inquiry.', evidence: 'Queued synthetic onboarding inquiry.', page: 1, reason: null, alternatives: [] },
        },
      },
    }),
    recoverWorkflow: async (_runId, ctx) => {
      recoverCalls++;
      const found = ctx.candidates.find(c => /org|company|reference/i.test(c.label));
      return {
        status: found ? 'match' : 'ambiguous',
        candidate: found?.candidate ?? null,
        action: found ? 'fill' : null,
        basis: found ? 'label' : 'insufficient',
      };
    },
  };

  const fixtureProfileId = 'byoa-disposable-fixture';
  let authorization: ByoaNormalAuthorization | undefined;
  const auditExpiry = new Date(Date.now() + 3_600_000).toISOString();
  const start = () => startApplication({
    dataDir: dir,
    offline: true,
    adviser,
    testLedger: join(dir, 'ledger.sqlite'),
    disableBackgroundTimers: true,
    onFieldWrite: info => writtenFields.push(info),
    byoaDisposableFixture: { profileId: fixtureProfileId, server: fixtureServer },
    byoaFixtureNormalAuthorization: () => authorization,
    byoaOfflineAuthority: [{
      origin: fixtureOrigin, tenant: 'Fixture Synthetic Tenant', operatorRole: 'fixture-operator',
      readerRole: 'fixture-reader', operatorAccount: 'fixture-operator', readerAccount: 'fixture-reader',
      recordType: 'prospect', createPath: '/records', createMethod: 'POST', createFields: { csrf_tok: 'tok-5m-fixed' },
      uniqueCreateKey: 'ref_code', auditSha256: 'a'.repeat(64),
      uniquenessEvidence: { version: 1, kind: 'tenant-exclusive-writer', constraint: 'Synchronous fixture tenant writer and case-insensitive ref_code' },
      normalAcknowledgement: {
        version: 1, kind: 'committed-record-redirect',
        ...(process.env.FORMPILOT_DOLIBARR_302_FIXTURE === '1'
          ? { status: 302 as const, locationTemplate: '/societe/card.php?id=__ID__&socid={id}' }
          : { status: 303 as const, locationTemplate: '/records/created?id={id}' }),
        detailPathTemplate: '/records/{id}', requiredInvariants: { 'Relationship type': 'prospect' },
        expiresAt: auditExpiry,
      },
    }],
  });
  let app = await start();

  try {
    // A. Register disposable application profile via API
    const reg = await req<{ profile: ApplicationProfileContract }>(app.origin, '/api/applications', 'POST', {
      id: fixtureProfileId,
      displayName: 'Disposable Prospect Fixture',
      deploymentMode: 'loopback-lab',
      origins: [fixtureOrigin],
      allowedRoutes: [
        { id: 'login', pathPattern: '/login', methods: ['GET', 'POST'], requestClass: 'auth', purpose: 'both',
          allowRedirectTo: ['/records/new', '/records/search'] },
        { id: 'logout', pathPattern: '/logout', methods: ['POST'], requestClass: 'auth', purpose: 'both' },
        { id: 'new-form', pathPattern: '/records/new', methods: ['GET'], requestClass: 'read-navigation', purpose: 'operator' },
        { id: 'create-post', pathPattern: '/records', methods: ['POST'], requestClass: 'consequential-write', purpose: 'operator' },
        { id: 'search', pathPattern: '/records/search', methods: ['GET'], requestClass: 'read-query', allowQuery: true, purpose: 'reader' },
        { id: 'detail', pathPattern: '/records/*', methods: ['GET'], requestClass: 'read-navigation', purpose: 'both' },
      ],
      tenantMarker: { expectedTenant: 'Fixture Synthetic Tenant', selector: '#tenant-banner' },
      pageLandmarks: [
        { pageId: 'create-form', label: 'Create Prospect', pathPattern: '/records/new', requiredSelectors: ['#prospect-form'] },
      ],
      operatorRole: { roleName: 'fixture-operator', accountMarkerSelector: '#user-badge', expectedAccountText: 'fixture-operator', canWrite: true },
      readerRole: { roleName: 'fixture-reader', accountMarkerSelector: '#user-badge', expectedAccountText: 'fixture-reader', canWrite: false },
      supportTier: 'verified-submission-eligible',
      qualificationStatus: 'offline-qualified',
    });
    assert.equal(reg.status, 201);

    // B. Manual operator + separate reader authentication (plus wrong-tenant negative test!)
    await req(app.origin, `/api/applications/${fixtureProfileId}/auth/start`, 'POST', { purpose: 'operator' });
    const opSession = app.byoaSessions.getLiveSession(fixtureProfileId, 'operator')!;
    await opSession.page.fill('#u', 'fixture-operator');
    await opSession.page.fill('#p', 'synthetic-pass');
    await Promise.all([opSession.page.waitForURL(`${fixtureOrigin}/records/new`), opSession.page.click('#login-btn')]);

    // Wrong-tenant negative check!
    fixture.setTenant('Wrong Production Tenant');
    await opSession.page.reload();
    const wrongTenantConfirm = await req(app.origin, `/api/applications/${fixtureProfileId}/auth/confirm`, 'POST', { purpose: 'operator' });
    assert.equal(wrongTenantConfirm.status, 409, 'Wrong tenant must be rejected during session confirmation');
    fixture.setTenant('Fixture Synthetic Tenant');
    await opSession.page.reload();
    const opConfirmed = await req(app.origin, `/api/applications/${fixtureProfileId}/auth/confirm`, 'POST', { purpose: 'operator' });
    assert.equal(opConfirmed.status, 200);

    // Separate reader session
    await req(app.origin, `/api/applications/${fixtureProfileId}/auth/start`, 'POST', { purpose: 'reader' });
    const readerSession = app.byoaSessions.getLiveSession(fixtureProfileId, 'reader')!;
    await readerSession.page.fill('#u', 'fixture-reader');
    await readerSession.page.fill('#p', 'synthetic-pass');
    await Promise.all([readerSession.page.waitForURL(`${fixtureOrigin}/records/search`), readerSession.page.click('#login-btn')]);
    const readerConfirmed = await req(app.origin, `/api/applications/${fixtureProfileId}/auth/confirm`, 'POST', { purpose: 'reader' });
    assert.equal(readerConfirmed.status, 200);

    // C. Generalized no-code recording (text, native select, native checkbox, disclosure, textarea, blocked submit!)
    const recStart = await req(app.origin, '/api/byoa/recording', 'POST', {
      profileId: fixtureProfileId,
      name: 'Recorded Prospect Workflow',
      recordType: 'prospect',
      startPageId: 'create-form',
      startPath: '/records/new',
      formSelector: '#prospect-form',
      fields: [
        { key: 'companyName', label: 'Company Name', type: 'text', required: true },
        { key: 'refCode', label: 'Reference Code', type: 'identifier', required: true },
        { key: 'category', label: 'Relationship Type', type: 'choice', required: true, options: ['prospect', 'customer'] },
        { key: 'activeFlag', label: 'Active Prospect', type: 'boolean', required: true },
        { key: 'notes', label: 'Inquiry Notes', type: 'text', required: true },
      ],
      sample: {
        companyName: 'Alpha Lab',
        refCode: 'REC-01',
        category: 'prospect',
        activeFlag: 'true',
        notes: 'Demo note',
      },
    });
    assert.equal(recStart.status, 202);
    await opSession.page.fill('#company_name', 'Alpha Lab');
    await opSession.page.locator('#company_name').dispatchEvent('change');
    await opSession.page.fill('#ref_code', 'REC-01');
    await opSession.page.locator('#ref_code').dispatchEvent('change');
    await opSession.page.selectOption('#category', 'prospect');
    await opSession.page.check('#active_flag');
    await opSession.page.click('#toggle-extra');
    await opSession.page.fill('#notes', 'Demo note');
    await opSession.page.locator('#notes').dispatchEvent('change');
    // Attempt clicking Save during recording -> MUST be blocked & recorded, zero records created!
    await opSession.page.click('#save-record');
    await new Promise(r => setTimeout(r, 150));
    assert.equal(fixture.records.length, 1, 'Recording must NEVER forward Save to the target');

    const recStop = await req<{ entry: { id: string; revision: number; draft: Record<string, unknown> } }>(app.origin, '/api/byoa/recording/stop', 'POST', {});
    assert.equal(recStop.status, 200);
    assert.ok(recStop.data.entry.id);

    // D. Configure verification contract (duplicate lookup + detail readback + held write) & extraction, dry-run, and publish!
    const wfId = recStop.data.entry.id;
    const verificationContract = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      mode: 'verified-submission' as const,
      businessKeyFields: ['refCode'],
      preparedEvidenceMode: 'held-request' as const,
      consequentialBoundary: {
        actionName: 'Create Prospect',
        triggerSelector: '#save-record',
        expectedMethod: 'POST' as const,
        expectedPathPattern: '/records',
        payloadFormat: 'form-urlencoded' as const,
        fieldMappings: {
          company_name: 'companyName',
          ref_code: 'refCode',
          category: 'category',
          active_flag: 'activeFlag',
          notes: 'notes',
        },
        allowedEphemeralFields: ['csrf_tok'],
        allowExtraFields: false as const,
        allowRedirectsOnWrite: true,
      },
      duplicateLookup: {
        routeId: 'search',
        searchPath: '/records/search',
        queryParamName: 'q',
        businessKeyFields: ['refCode'],
        resultRowSelector: 'tr.record-row',
        resultReadySelector: '#total-count',
        resultKeyFields: [{ fieldKey: 'refCode', selector: 'td:nth-child(2)', normalization: 'trim' }],
        emptyStateSelector: '#empty-state',
        totalCountSelector: '#total-count',
        maxPages: 2,
        idLinkSelector: 'a.record-link',
        idPattern: '/records/(\\d+)',
        completenessMode: 'exact-filter' as const,
      },
      detailVerification: {
        detailPathTemplate: '/records/{id}',
        attemptTokenSelector: '#detail-attempt',
        idLandmarkSelector: '#record-id',
        fields: [
          { fieldKey: 'companyName', selector: '#detail-company' },
          { fieldKey: 'refCode', selector: '#detail-ref' },
          { fieldKey: 'category', selector: '#detail-category' },
          { fieldKey: 'activeFlag', selector: '#detail-active' },
          { fieldKey: 'notes', selector: '#detail-notes' },
        ],
      },
    };

    // Independent verification of the pre-existing authorized seed (#101)!
    const seedCheck = await req<{ lookup: { complete: boolean; count: number; matchedIds: string[] }; detail?: { matched: boolean; recordId: string } }>(
      app.origin,
      '/api/byoa/verify-seed',
      'POST',
      {
        profileId: fixtureProfileId,
        verification: verificationContract,
        seedValues: {
          companyName: 'Boreal Seed Optics',
          refCode: 'SEED-REF-01',
          category: 'prospect',
          activeFlag: 'true',
          notes: 'Pre-existing synthetic seed',
        },
      },
    );
    assert.equal(seedCheck.status, 200);
    assert.equal(seedCheck.data.lookup.complete, true);
    assert.equal(seedCheck.data.lookup.count, 1);
    assert.equal(seedCheck.data.detail?.matched, true);
    assert.equal(seedCheck.data.detail?.recordId, '101');

    const fullDraft = {
      name: 'Disposable Prospect Workflow',
      target: 'byoa',
      applicationProfileId: fixtureProfileId,
      applicationProfileRevision: 1,
      fields: [
        { key: 'companyName', label: 'Company Name', type: 'text', required: true },
        { key: 'refCode', label: 'Reference Code', type: 'identifier', required: true },
        { key: 'category', label: 'Relationship Type', type: 'choice', required: true, options: ['prospect', 'customer'] },
        { key: 'activeFlag', label: 'Active Prospect', type: 'boolean', required: true },
        { key: 'notes', label: 'Inquiry Notes', type: 'text', required: true },
      ],
      actions: [
        { op: 'open', screen: 'create-form' },
        { op: 'fill', control: 'companyName', value: { input: 'companyName' } },
        { op: 'fill', control: 'refCode', value: { input: 'refCode' } },
        { op: 'choose', control: 'category', value: { input: 'category' } },
        { op: 'check', control: 'activeFlag', value: { input: 'activeFlag' } },
        { op: 'disclose', screen: 'extra-notes' },
        { op: 'fill', control: 'notes', value: { input: 'notes' } },
        { op: 'verify', screen: 'create-form' },
        { op: 'approval', screen: 'create-form' },
      ],
      byoaConfig: {
        recordType: 'prospect',
        startPageId: 'create-form',
        startPath: '/records/new',
        formSelector: '#prospect-form',
        controls: [
          { key: 'companyName', label: 'Company Name', controlType: 'text', selector: '#company_name', pageId: 'create-form', ids: ['company_name'], names: ['company_name'] },
          { key: 'refCode', label: 'Reference Code', controlType: 'text', selector: '#ref_code', pageId: 'create-form', ids: ['ref_code'], names: ['ref_code'] },
          { key: 'category', label: 'Relationship Type', controlType: 'select', selector: '#category', pageId: 'create-form', options: [{ value: 'prospect', label: 'Prospect' }, { value: 'customer', label: 'Customer' }] },
          { key: 'activeFlag', label: 'Active Prospect', controlType: 'checkbox', selector: '#active_flag', pageId: 'create-form' },
          { key: 'notes', label: 'Inquiry Notes', controlType: 'textarea', selector: '#notes', pageId: 'create-form', ids: ['notes'], names: ['notes'] },
        ],
        disclosures: [{ id: 'extra-notes', label: 'Additional Notes', pageId: 'create-form', selector: '#toggle-extra', expandedIndicatorSelector: '#notes' }],
      },
      semanticPolicy: {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        policyVersion: SEMANTIC_POLICY_VERSION,
        enabled: true,
        fields: [
          { fieldKey: 'companyName', businessName: 'Company Name', meaning: 'Prospect company legal name', expectedRole: 'textbox', expectedControlType: 'text', bindingKind: 'document', authorizedAliases: ['Organization Name'], requiredEvidence: ['label'] },
          { fieldKey: 'refCode', businessName: 'Reference Code', meaning: 'Unique synthetic prospect reference', expectedRole: 'textbox', expectedControlType: 'text', bindingKind: 'document', authorizedAliases: ['Ref Code'], forbiddenConcepts: ['Tax Amount'], requiredEvidence: ['label'] },
          { fieldKey: 'category', businessName: 'Relationship Type', meaning: 'Prospect or Customer classification', expectedRole: 'combobox', expectedControlType: 'select', bindingKind: 'document', authorizedAliases: [], optionSemantics: [{ value: 'prospect', label: 'Prospect' }, { value: 'customer', label: 'Customer' }], requiredEvidence: ['label'] },
          { fieldKey: 'activeFlag', businessName: 'Active Prospect', meaning: 'Whether prospect is active', expectedRole: 'checkbox', expectedControlType: 'checkbox', bindingKind: 'document', authorizedAliases: [], checkboxSemantics: { checkedMeaning: 'Active', uncheckedMeaning: 'Inactive', requireExplicitState: true }, requiredEvidence: ['label'] },
          { fieldKey: 'notes', businessName: 'Inquiry Notes', meaning: 'Customer onboarding notes', expectedRole: 'textarea', expectedControlType: 'textarea', bindingKind: 'document', authorizedAliases: ['Notes'], requiredEvidence: ['label'] },
        ],
      },
      extraction: {
        enabled: true,
        documentType: 'Prospect onboarding PDF',
        maxPages: 2,
        fields: [
          { fieldKey: 'companyName', source: 'document', meaning: 'Prospect company' },
          { fieldKey: 'refCode', source: 'document', meaning: 'Prospect ref' },
          { fieldKey: 'category', source: 'document', meaning: 'Prospect category' },
          { fieldKey: 'activeFlag', source: 'document', meaning: 'Active boolean' },
          { fieldKey: 'notes', source: 'document', meaning: 'Notes' },
        ],
      },
      verificationContract,
    };

    const saved = await req<{ revision: number }>(app.origin, `/api/workflows/${wfId}`, 'PUT', {
      revision: recStop.data.entry.revision,
      draft: fullDraft,
    });
    assert.equal(saved.status, 200);

    const sampleInput = {
      companyName: 'Kinta Photonic Systems',
      refCode: 'BYOA-DRY-01',
      category: 'prospect',
      activeFlag: 'true',
      notes: 'Synthetic dry run onboarding record.',
    };
    const dry = await req<{ id: string; entry: { revision: number } }>(app.origin, `/api/workflows/${wfId}/test`, 'POST', {
      revision: saved.data.revision,
      input: sampleInput,
    });
    assert.equal(dry.status, 202);
    const dryRes = await waitRun(app.origin, dry.data.id, ['prepared', 'needs-review']);
    assert.equal(dryRes.run.status, 'prepared', `Dry run failed: ${dryRes.run.failure}`);
    assert.equal(fixture.records.length, 1, 'Dry run must hold write without creating a target record');

    const publishBody = { revision: dry.data.entry.revision, reviewed: true, testRunId: dry.data.id };
    assert.equal((await req(app.origin, `/api/workflows/${wfId}/publish`, 'POST', publishBody)).status, 409);
    const qualification = await req(app.origin, `/api/workflows/${wfId}/qualify-byoa`, 'POST', {
      revision: dry.data.entry.revision, testRunId: dry.data.id,
      seedValues: { companyName: 'Boreal Seed Optics', refCode: 'SEED-REF-01',
        category: 'prospect', activeFlag: 'true', notes: 'Pre-existing synthetic seed' },
    });
    assert.equal(qualification.status, 200, JSON.stringify(qualification.data));

    const pub = await req<{ latest: number }>(app.origin, `/api/workflows/${wfId}/publish`, 'POST', {
      revision: dry.data.entry.revision,
      reviewed: true,
      testRunId: dry.data.id,
    });
    assert.equal(pub.status, 200);

    // E. Fault barriers during preparation:
    // E1. Same-selector semantic drift (Reference Code -> Tax Amount (USD)) -> blocked BEFORE filling refCode!
    fixture.setFault('semantic-currency-drift');
    writtenFields.length = 0;
    const driftRun = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', { version: 1, input: { ...sampleInput, refCode: 'BYOA-DRIFT-01' } });
    const driftRes = await waitRun(app.origin, driftRun.data.id, ['awaiting-approval', 'needs-review']);
    assert.equal(driftRes.run.status, 'needs-review');
    assert.ok(driftRes.events.some(e => e.kind === 'semantic-drift-blocked'), `Expected semantic-drift-blocked, got failure: ${driftRes.run.failure}`);
    assert.equal(writtenFields.filter(w => w.field === 'refCode').length, 0, 'RefCode must not be filled when semantic drift detected');

    // E2. Unexpected autosave write during preparation -> blocked!
    fixture.setFault('autosave-write');
    const autoRun = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', { version: 1, input: { ...sampleInput, refCode: 'BYOA-AUTO-01' } });
    const autoRes = await waitRun(app.origin, autoRun.data.id, ['awaiting-approval', 'needs-review']);
    assert.equal(autoRes.run.status, 'needs-review');
    assert.match(autoRes.run.failure ?? '', /autosave|blocked/i);

    // E3. Payload divergence (injected hidden side-effect field on Submit) -> held write rejected!
    fixture.setFault('payload-diverge');
    const divRun = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', { version: 1, input: { ...sampleInput, refCode: 'BYOA-DIV-01' } });
    const divRes = await waitRun(app.origin, divRun.data.id, ['awaiting-approval', 'needs-review']);
    assert.equal(divRes.run.status, 'needs-review');
    assert.match(divRes.run.failure ?? '', /unexpected fields|held consequential/i);

    // E4. Incomplete duplicate lookup -> blocked!
    fixture.setFault('incomplete-search');
    const incRun = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', { version: 1, input: { ...sampleInput, refCode: 'BYOA-INC-01' } });
    const incRes = await waitRun(app.origin, incRun.data.id, ['awaiting-approval', 'needs-review']);
    assert.equal(incRes.run.status, 'needs-review');
    assert.match(incRes.run.failure ?? '', /incomplete/i);

    // E5. Reader outage -> blocked!
    fixture.setFault('reader-outage');
    const outRun = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', { version: 1, input: { ...sampleInput, refCode: 'BYOA-OUT-01' } });
    const outRes = await waitRun(app.origin, outRun.data.id, ['awaiting-approval', 'needs-review']);
    assert.equal(outRes.run.status, 'needs-review');

    // E6. Pre-existing duplicate business key -> blocked!
    fixture.setFault('none');
    const dupRun = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', { version: 1, input: { ...sampleInput, refCode: 'SEED-REF-01' } });
    const dupRes = await waitRun(app.origin, dupRun.data.id, ['awaiting-approval', 'needs-review']);
    assert.equal(dupRes.run.status, 'needs-review');
    assert.match(dupRes.run.failure ?? '', /duplicate record already exists/i);
    assert.equal(fixture.records.length, 1, 'Zero records created across all fault barriers');

    // F. Guarded Submission + Lose-Response Fault + Durable Read-Only Reconciliation + Repeat Approval Block!
    const validInput = { ...sampleInput, refCode: 'BYOA-SUB-01' };
    const prepRun = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', { version: 1, input: validInput });
    const prepRes = await waitRun(app.origin, prepRun.data.id, ['awaiting-approval', 'needs-review']);
    assert.equal(prepRes.run.status, 'awaiting-approval');
    assert.equal(prepRes.run.preparedEnvelope?.supportTier, 'verified-submission-eligible');
    assert.equal(fixture.records.length, 1, 'Preparation must hold write without forwarding');

    // Inject response loss on POST /records -> target saves #102 then drops socket -> FormPilot reconciles via separate reader!
    fixture.setFault('lose-response');
    const approveRes = await req(app.origin, `/api/runs/${prepRun.data.id}/approve`, 'POST', {
      accept: true,
      draftId: prepRes.run.preparedEnvelope!.id,
      version: prepRes.run.preparedEnvelope!.version,
      hash: prepRes.run.preparedEnvelope!.hash,
    });
    assert.equal(approveRes.status, 202);
    const afterSub = await waitRun(app.origin, prepRun.data.id, ['verified-record', 'submission-unknown', 'needs-review']);
    assert.equal(afterSub.run.status, 'verified-record', `Expected verified-record after lose-response reconciliation, got ${afterSub.run.status}: ${afterSub.run.failure}`);
    assert.equal(afterSub.run.recordId, '102');
    assert.equal(fixture.records.length, 2, 'Exactly ONE record created despite lost HTTP response');
    const expected = prepRes.run.preparedEnvelope!.canonicalPayload;
    const observed = await app.byoaAutomation.inspectHistoricalRecord(afterSub.run, '102', expected, AbortSignal.timeout(15_000));
    assert.equal(observed.complete, true);
    assert.deepEqual({ ...observed.values }, expected);
    assert.equal(fixture.records.length, 2);
    const stored = fixture.records.find(record => record.id === 102)!;
    assert.ok(stored.attempt);
    for (const wrong of ['00000000-0000-4000-8000-000000000000', '']) {
      const former: string | undefined = stored.attempt;
      if (!wrong) stored.attempt = undefined;
      try {
        const proof = await app.byoaAutomation.verifyStoredRecordDetail(app.byoaRegistry.get(fixtureProfileId),
          verificationContract.detailVerification!, '102', expected, wrong || former);
        assert.equal(proof.matched,false);
        assert.ok(proof.mismatches.some(reason => reason.includes('exact persisted submission attempt')));
      } finally { stored.attempt = former; }
    }

    // Repeat approval MUST be rejected (HTTP 409) without creating a duplicate!
    const repeatApprove = await req(app.origin, `/api/runs/${prepRun.data.id}/approve`, 'POST', {
      accept: true,
      draftId: prepRes.run.preparedEnvelope!.id,
      version: prepRes.run.preparedEnvelope!.version,
      hash: prepRes.run.preparedEnvelope!.hash,
    });
    assert.equal(repeatApprove.status, 409);
    assert.equal(fixture.records.length, 2);

    // G. Queued execution + Auth Expiry Pause + Reauth Resume + Profile Revocation!
    fixture.setFault('none');
    const pdf = await createSyntheticPdf([
      'Company Name: Queued Horizon Labs',
      'Reference Code: BYOA-Q-01',
      'Relationship Type: prospect',
      'Active Prospect: true',
      'Inquiry Notes: Queued synthetic onboarding inquiry.',
    ]);
    // Disconnect operator session to simulate expiry/restart -> queued job MUST pause with auth-required while preserving extracted inputs!
    await req(app.origin, `/api/applications/${fixtureProfileId}/auth/disconnect`, 'POST', { purpose: 'operator' });
    const qEnq = await app.queue.enqueueDocument({
      sourceType: 'batch-upload',
      sourceId: 'byoa-q-1',
      filename: 'horizon.pdf',
      bytes: pdf,
      workflowId: wfId,
      workflowVersion: 1,
      prepPolicy: 'auto-prepare',
    });
    await app.queue.waitForIdle(20_000);
    const pausedJob = app.queue.getJob(qEnq.job.id);
    assert.equal(pausedJob.state, 'paused');
    assert.equal(pausedJob.failureClass, 'auth-required');

    // Reauthenticate operator manually and resume job -> reaches awaiting-approval with 0 extra extraction calls!
    await req(app.origin, `/api/applications/${fixtureProfileId}/auth/start`, 'POST', { purpose: 'operator' });
    const reOp = app.byoaSessions.getLiveSession(fixtureProfileId, 'operator')!;
    await reOp.page.fill('#u', 'fixture-operator');
    await reOp.page.fill('#p', 'synthetic-pass');
    await Promise.all([reOp.page.waitForURL(`${fixtureOrigin}/records/new`), reOp.page.click('#login-btn')]);
    await req(app.origin, `/api/applications/${fixtureProfileId}/auth/confirm`, 'POST', { purpose: 'operator' });

    app.queue.resumeJob(qEnq.job.id);
    await app.queue.waitForIdle(20_000);
    const resumedJob = app.queue.getJob(qEnq.job.id);
    assert.equal(resumedJob.state, 'awaiting-approval', `Expected awaiting-approval after reauth resume, got ${resumedJob.state}: ${resumedJob.failureReason}`);
    assert.equal(fixture.records.length, 2, 'Unattended queued intake must NEVER auto-submit');

    let revokeCandidate: Run | undefined;
    await t.test('local-first normal acknowledgement, uncertainty, review and restart matrix', async () => {
      const evidenceDir = process.env.FORMPILOT_LOCAL_FIRST_FIXTURE_EVIDENCE;
      if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
      const normalDraft = {
        ...fullDraft, name: 'Local-first normal prospect',
        verificationContract: {
          ...verificationContract, assurance: { version: 1, level: 2 },
          consequentialBoundary: {
            ...verificationContract.consequentialBoundary, allowRedirectsOnWrite: false,
            allowedEphemeralFields: [], fixedPayloadFields: { csrf_tok: 'tok-5m-fixed' },
          },
          detailVerification: {
            ...verificationContract.detailVerification, attemptTokenSelector: undefined,
            invariants: [{ label: 'Relationship type', selector: '#detail-category', expectedText: 'prospect' }],
          },
        },
      };
      const copy = await req<{ id: string; revision: number }>(app.origin, '/api/workflows/duplicate', 'POST',
        { id: wfId, version: 1, name: normalDraft.name });
      assert.equal(copy.status, 201, JSON.stringify(copy.data));
      const root = `/api/workflows/${copy.data.id}`;
      const edited = await req<{ revision: number }>(app.origin, root, 'PUT', { revision: copy.data.revision, draft: normalDraft });
      assert.equal(edited.status, 200, JSON.stringify(edited.data));
      const tested = await req<{ id: string; entry: { revision: number } }>(app.origin, root + '/test', 'POST',
        { revision: edited.data.revision, input: sampleInput });
      assert.equal(tested.status, 202, JSON.stringify(tested.data));
      assert.equal((await waitRun(app.origin, tested.data.id, ['prepared', 'needs-review'])).run.status, 'prepared');
      const reviewed = { revision: tested.data.entry.revision, testRunId: tested.data.id };
      assert.equal((await req(app.origin, root + '/publish', 'POST', { ...reviewed, reviewed: true })).status, 409);
      const qualified = await req(app.origin, root + '/qualify-byoa', 'POST', { ...reviewed,
        seedValues: { companyName: 'Boreal Seed Optics', refCode: 'SEED-REF-01',
          category: 'prospect', activeFlag: 'true', notes: 'Pre-existing synthetic seed' },
      });
      assert.equal(qualified.status, 200, JSON.stringify(qualified.data));
      assert.equal((await req(app.origin, root + '/publish', 'POST', { ...reviewed, reviewed: true })).status, 200);
      fixture.enableNormal(true);
      const matrix: unknown[] = [];
      const log = (row: unknown) => { matrix.push(row); console.log(JSON.stringify(row)); };
      const signIn = async (purpose: 'reader' | 'operator') => {
        assert.equal((await req(app.origin, `/api/applications/${fixtureProfileId}/auth/start`, 'POST', { purpose })).status, 202);
        const session = app.byoaSessions.getLiveSession(fixtureProfileId, purpose)!;
        await session.page.fill('#u', 'fixture-' + purpose);
        await session.page.fill('#p', 'synthetic-pass');
        await Promise.all([session.page.waitForURL(fixtureOrigin + (purpose === 'reader' ? '/records/search' : '/records/new')),
          session.page.click('#login-btn')]);
        assert.equal((await req(app.origin, `/api/applications/${fixtureProfileId}/auth/confirm`, 'POST', { purpose })).status, 200);
      };
      const prepare = async (code: string, normal = true) => {
        fixture.setFault('none');
        for (const purpose of ['operator', 'reader'] as const) {
          const session = app.byoaSessions.getLiveSession(fixtureProfileId, purpose);
          if (session?.identity.status !== 'authenticated' || !await session.page.locator('#tenant-banner').count().catch(() => 0)) {
            log({ case: code, reauthentication: purpose });
            await signIn(purpose);
          }
        }
        const created = await req<{ id: string }>(app.origin, (normal ? root : `/api/workflows/${wfId}`) + '/execute', 'POST', {
          version: 1, input: { ...sampleInput, refCode: code },
        });
        assert.equal(created.status, 202, JSON.stringify(created.data));
        const detail = await waitRun(app.origin, created.data.id, ['awaiting-approval', 'needs-review']);
        assert.equal(detail.run.status, 'awaiting-approval', detail.run.failure);
        if (normal) assert.equal(detail.run.preparedEnvelope?.assurance?.demonstrated, 2);
        return detail.run;
      };
      const grant = (run: Run) => {
        const draft = run.preparedEnvelope!;
        authorization = {
          profileId: draft.profileId, profileRevision: draft.profileRevision, origin: fixtureOrigin, tenant: draft.tenant,
          recordType: 'prospect', method: 'POST', path: '/records', qualificationDigest: draft.assurance!.qualificationDigest,
          runId: run.id, draftId: draft.id, draftHash: draft.hash, expiresAt: auditExpiry,
        };
      };
      const approve = (run: Run) => {
        const { id, version, hash } = run.preparedEnvelope!;
        return req(app.origin, `/api/runs/${run.id}/approve`, 'POST', { accept: true, draftId: id, version, hash });
      };
      const expectSubmission = (run: Run) => waitRun(app.origin, run.id, ['verified-record', 'submission-unknown', 'needs-review']);
      let lost: Run | undefined;
      const normalMatrix = [
        ['none', true], ['reject-200', false], ['accept-202', false], ['wrong-id', true], ['wrong-canonical', true],
        ['lose-response', true], ['lose-before-commit', false], ['competing-writer', true], ['reader-outage-after-commit', true],
      ] as const;
      const dolibarrMatrix = [
        ['ack-wrong-status', true], ['ack-missing-location', true], ['ack-malformed-location', true],
        ['ack-invalid-id', true], ['ack-other-origin', true], ['ack-other-path', true],
        ['ack-uncommitted', false], ['ack-ambiguous-location', true], ['ack-incomplete-reader', true],
      ] as const;
      for (const [fault, applied] of process.env.FORMPILOT_DOLIBARR_302_FIXTURE === '1' ? [...normalMatrix, ...dolibarrMatrix] : normalMatrix) {
        const key = 'NORMAL-' + fault.toUpperCase();
        const run = await prepare(key);
        // The preceding case's authority is invalid for every new exact draft.
        assert.equal((await approve(run)).status, 409);
        assert.equal(fixture.forwarded.filter(request => request.refCode === key).length, 0);
        grant(run);
        fixture.setFault(fault);
        assert.equal((await approve(run)).status, 202);
        const completed = await expectSubmission(run);
        const attempts = fixture.forwarded.filter(request => request.refCode === key);
        const records = fixture.records.filter(record => record.refCode === key);
        log({ case: fault, status: completed.run.status, forwards: attempts.length, records: records.length,
          evidence: completed.byoaSubmission?.evidence });
        assert.equal(completed.run.status, fault === 'none' ? 'verified-record' : 'submission-unknown', completed.run.failure);
        assert.equal(completed.byoaSubmission?.evidence.outcome, fault === 'none' ? 'verified-normal' : undefined);
        assert.equal(app.byoaRegistry.findReservationByRun(run.id)?.status, fault === 'none' ? 'verified' : 'uncertain');
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0]?.attempt, undefined);
        assert.equal(attempts[0]?.internalHeader, undefined);
        assert.equal(records.length, Number(applied));
        if (fault === 'none') {
          assert.equal(completed.run.recordId, String(records[0]!.id));
          assert.equal(completed.byoaSubmission?.evidence.acknowledgement?.recordId, completed.run.recordId);
          assert.equal(completed.byoaSubmission?.evidence.acknowledgement?.status,
            process.env.FORMPILOT_DOLIBARR_302_FIXTURE === '1' ? 302 : 303);
          assert.deepEqual(completed.byoaSubmission?.evidence.readback?.observedFields, run.preparedEnvelope?.canonicalPayload);
        }
        if (fault === 'lose-response') lost = run;
        assert.equal((await approve(run)).status, 409);
        assert.equal(fixture.forwarded.filter(request => request.refCode === key).length, 1);
      }
      assert.equal(fixture.followedAcknowledgement(), 0);
      for (const fault of ['semantic-currency-drift', 'payload-diverge'] as const) {
        const run = await prepare('REVALIDATE-' + fault);
        grant(run);
        fixture.setFault(fault);
        const forwards = fixture.forwarded.length;
        assert.equal((await approve(run)).status, 202);
        const blocked = await expectSubmission(run);
        log({ case: fault, status: blocked.run.status, forwards: fixture.forwarded.length - forwards });
        assert.equal(blocked.run.status, 'needs-review', blocked.run.failure);
        assert.equal(app.byoaRegistry.findReservationByRun(run.id), undefined);
        assert.equal(fixture.forwarded.length, forwards);
      }
      assert.ok(lost);
      const lostAttempt = app.store.get(lost.id).approval!.attempt;
      const humanReview = { attempt: lostAttempt, disposition: 'matching-record-observed', explanation: 'Reviewed the exact match. Attempt attribution remains unresolved.' };
      if (evidenceDir) {
        const browser = await openBrowser();
        try {
          const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
          await page.goto(app.origin);
          await page.getByRole('button', { name: /^Executions\b/ }).click();
          await page.locator(`tr[data-run-id="${lost.id}"]`).getByRole('button').click();
          await page.getByRole('heading', { name: 'Reconcile posting attempt' }).waitFor();
          await page.getByText(/Stored record [0-9]+/).click();
          await page.getByLabel('Reviewed disposition').selectOption(humanReview.disposition);
          await page.getByLabel('Explanation').fill(humanReview.explanation);
          await page.getByRole('button', { name: 'Record reconciliation' }).click();
          await page.getByText('Human reconciliation recorded', { exact: true }).waitFor();
          await page.getByRole('heading', { name: 'Reconcile posting attempt' }).scrollIntoViewIfNeeded();
          await page.screenshot({ path: join(evidenceDir, 'fixture-reconciliation.png'), animations: 'disabled' });
        } finally { await browser.close(); }
      } else {
        assert.equal((await req(app.origin, `/api/runs/${lost.id}/reconciliation-disposition`, 'POST', humanReview)).status, 200);
      }
      assert.equal((await req(app.origin, `/api/runs/${lost.id}/reconciliation-disposition`, 'POST', humanReview)).status, 409);
      assert.equal((await approve(lost)).status, 409);
      assert.equal(app.store.get(lost.id).status, 'submission-unknown');

      fixture.enableNormal(false);
      for (const fault of ['misattributed-attempt', 'competing-correlated'] as const) {
        const run = await prepare('CORRELATED-' + fault, false);
        fixture.setFault(fault);
        assert.equal((await approve(run)).status, 202);
        const result = await expectSubmission(run);
        assert.equal(result.run.status, 'submission-unknown');
        assert.equal(fixture.forwarded.filter(row => row.refCode === 'CORRELATED-' + fault).length, 1);
        log({ case: fault, status: result.run.status, forwards: 1, evidence: result.byoaSubmission?.evidence });
      }
      const interrupted = await prepare('CORRELATED-RESTART', false);
      fixture.setFault('lose-response-and-reader');
      assert.equal((await approve(interrupted)).status, 202);
      assert.equal((await expectSubmission(interrupted)).run.status, 'submission-unknown');
      const initial = app.byoaRegistry.findReservationByRun(interrupted.id);
      assert.ok(initial);
      const reservedOnly = await prepare('RESTART-AFTER-RESERVE');
      const draft = reservedOnly.preparedEnvelope!;
      const attempt = randomUUID();
      // Model a process interruption after the reservation commits and before browser release.
      app.store.update(reservedOnly.id, ['awaiting-approval'], { status: 'approved', approval: {
        runId: reservedOnly.id, draftId: draft.id, version: draft.version, hash: draft.hash,
        attempt, actor: 'local-employee', at: new Date().toISOString(), target: 'byoa',
      } }, 'fixture-crash-cut-point');
      app.byoaRegistry.reserveSubmission({
        profileId: fixtureProfileId, tenant: draft.tenant, recordType: 'prospect', businessKey: draft.businessKey,
        runId: reservedOnly.id, draftId: draft.id, draftHash: draft.hash, attempt,
      });
      await app.close();
      app = await start();
      assert.equal(app.store.get(reservedOnly.id).status, 'submission-unknown');
      assert.equal(app.byoaRegistry.findReservationByRun(reservedOnly.id)?.status, 'uncertain');
      assert.equal((await approve(reservedOnly)).status, 409);
      assert.equal(fixture.forwarded.filter(row => row.refCode === 'RESTART-AFTER-RESERVE').length, 0);
      log({ case: 'restart-after-reservation', status: 'submission-unknown', forwards: 0 });
      assert.equal(app.store.get(interrupted.id).status, 'submission-unknown');
      assert.deepEqual(app.byoaRegistry.findReservationByRun(interrupted.id), initial);
      assert.equal(app.byoaRegistry.submissionEvidence(lostAttempt)?.humanReview?.explanation, humanReview.explanation);
      assert.equal((await approve(interrupted)).status, 409);
      assert.equal(app.byoaSessions.getLiveSession(fixtureProfileId, 'reader'), undefined);
      fixture.setFault('none');
      for (const purpose of ['reader', 'operator'] as const) await signIn(purpose);
      assert.equal((await req(app.origin, `/api/runs/${interrupted.id}/reconcile`, 'POST', {})).status, 202);
      const recovered = await waitRun(app.origin, interrupted.id, ['verified-record', 'submission-unknown']);
      assert.equal(recovered.run.status, 'verified-record', recovered.run.failure);
      assert.equal(recovered.byoaSubmission?.evidence.outcome, 'verified-correlated');
      assert.equal(fixture.forwarded.filter(row => row.refCode === 'CORRELATED-RESTART').length, 1);
      log({ case: 'correlated-restart', status: recovered.run.status, forwards: 1, evidence: recovered.byoaSubmission?.evidence });
      assert.equal((await req(app.origin, `/api/runs/${lost.id}/reconcile`, 'POST', {})).status, 202);
      assert.equal((await waitRun(app.origin, lost.id, ['submission-unknown'])).run.status, 'submission-unknown');
      log({ case: 'human-reconciliation', status: 'submission-unknown', forwards: 1, review: app.byoaRegistry.submissionEvidence(lostAttempt)?.humanReview });
      fixture.enableNormal(true);
      revokeCandidate = await prepare('REVOKED-QUALIFICATION');
      grant(revokeCandidate);
      if (evidenceDir) await writeFile(join(evidenceDir, 'fixture-matrix.json'), JSON.stringify(matrix, null, 2) + '\n');
    });

    // Revoke profile -> immediately disconnects sessions and blocks further work!
    const revoked = await req(app.origin, `/api/applications/${fixtureProfileId}/revoke`, 'POST', { reason: 'End of fixture test' });
    assert.equal(revoked.status, 200);
    if (revokeCandidate) {
      const draft = revokeCandidate.preparedEnvelope!;
      assert.equal((await req(app.origin, `/api/runs/${revokeCandidate.id}/approve`, 'POST', {
        accept: true, draftId: draft.id, version: draft.version, hash: draft.hash,
      })).status, 409);
      assert.equal(fixture.forwarded.filter(row => row.refCode === 'REVOKED-QUALIFICATION').length, 0);
      console.log(JSON.stringify({ case: 'revoked-qualification', status: 'approval-blocked', forwards: 0 }));
    }
    const afterRevoke = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', { version: 1, input: { ...sampleInput, refCode: 'BYOA-REV-01' } });
    const revRes = await waitRun(app.origin, afterRevoke.data.id, ['needs-review', 'awaiting-approval']);
    assert.equal(revRes.run.status, 'needs-review');
    assert.match(revRes.run.failure ?? '', /revoked/i);
    void recoverCalls;
  } finally {
    await app.close();
    await new Promise<void>(r => fixtureServer.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});
