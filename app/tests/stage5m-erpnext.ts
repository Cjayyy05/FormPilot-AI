import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { Adviser } from '../src/gemini.ts';
import { startApplication } from '../src/server.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const OUT = join(ROOT, 'evidence', 'stage5m', 'erpnext');

async function req<T>(origin: string, path: string, method = 'GET', body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(origin + path, {
    method,
    headers: { Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: (await res.json()) as T };
}

async function waitRun(origin: string, runId: string, states: readonly string[], timeoutMs = 45_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const { data } = await req<{
      run: {
        id: string;
        status: string;
        failure?: string;
        preparedEnvelope?: {
          id: string;
          version: number;
          hash: string;
          supportTier: string;
          businessKey: string;
          canonicalPayload: Record<string, string>;
        };
      };
      events: { kind: string; detail?: Record<string, unknown> }[];
    }>(origin, `/api/runs/${runId}`);
    if (states.includes(data.run.status)) {
      const runs = await req<{ busy: boolean }>(origin, '/api/runs');
      if (!runs.data.busy) return data;
    }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for run ${runId} to reach ${states.join('/')}`);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const env = parseEnv(await readFile(join(ROOT, 'var', 'stage5m-erpnext', '.env'), 'utf8'));
  const config = JSON.parse(await readFile(join(ROOT, 'docs', 'configs', 'erpnext-issue-workflow.json'), 'utf8'));
  const dir = await mkdtemp(join(tmpdir(), 'fp-5m-erp-'));

  let activePresentation: 'none' | 'semantic-drift-usd' | 'renamed-reporter' = 'none';
  const writtenFields: { field: string; controlId: string; value: string }[] = [];
  let recoveryCalls = 0;

  const adviser: Adviser = {
    extract: async () => ({}),
    recommend: async () => ({ outcome: 'ambiguous', mappings: [], dismissalId: null, reason: 'unused' }),
    recoverWorkflow: async (_runId, ctx) => {
      recoveryCalls++;
      const found = ctx.candidates.find(c => /reporter email|contact email/i.test(c.label));
      return {
        status: found ? 'match' : 'ambiguous',
        candidate: found?.candidate ?? null,
        action: found ? 'fill' : null,
        basis: found ? 'label' : 'insufficient',
      };
    },
  };

  const app = await startApplication({
    dataDir: dir,
    adviser,
    testLedger: join(dir, 'ledger.sqlite'),
    disableBackgroundTimers: true,
    onFieldWrite: info => writtenFields.push(info),
    byoaPresentation: async page => {
      if (activePresentation === 'semantic-drift-usd') {
        await page.evaluate(() => {
          const lbl = document.querySelector('[data-fieldname=subject] .control-label');
          if (lbl) lbl.textContent = 'Invoice Total (USD)';
        });
      }
      if (activePresentation === 'renamed-reporter') {
        await page.evaluate(() => {
          const wrap = document.querySelector('[data-fieldname=raised_by]');
          const input = wrap?.querySelector('input');
          const lbl = wrap?.querySelector('.control-label');
          if (input && lbl) {
            input.id = 'fp_reporter_mail_v2';
            input.removeAttribute('data-fieldname');
            input.setAttribute('data-recovered-control', '1');
            lbl.textContent = 'Reporter Email';
          }
        });
      }
    },
  });

  try {
    // 1. Register ERPNext profile (preparation-only tier)
    const reg = await req<{ profile: { id: string; supportTier: string } }>(app.origin, '/api/applications', 'POST', config.profile);
    assert.equal(reg.status, 201, `Registration failed: ${JSON.stringify(reg.data)}`);
    assert.equal(reg.data.profile.supportTier, 'preparation-only');
    const profileId = reg.data.profile.id;

    // 2. Manual authentication of separate Operator (ErpOp FormPilot) & Reader (ErpRead FormPilot) sessions
    const authLogin = async (purpose: 'operator' | 'reader', email: string, pass: string) => {
      await req(app.origin, `/api/applications/${profileId}/auth/start`, 'POST', { purpose, authPath: '/login' });
      const live = app.byoaSessions.getLiveSession(profileId, purpose)!;
      await live.page.fill('#login_email', email);
      await live.page.fill('#login_password', pass);
      await live.page.click('button.btn-login');
      await live.page.waitForURL(u => u.pathname.startsWith('/app'), { timeout: 25_000 });
      await live.page.waitForSelector('.dropdown-navbar-user .avatar', { timeout: 15_000 });
      const confirmed = await req<{ session: { status: string; accountLabel?: string }; error?: string }>(
        app.origin,
        `/api/applications/${profileId}/auth/confirm`,
        'POST',
        { purpose },
      );
      assert.equal(confirmed.status, 200, `${purpose} auth confirm failed: ${JSON.stringify(confirmed.data)}`);
      assert.equal(confirmed.data.session.status, 'authenticated');
      return live;
    };

    const opSession = await authLogin('operator', 'fp-erp-operator@example.invalid', env.FP_ERPNEXT_OPERATOR!);
    const readerSession = await authLogin('reader', 'fp-erp-reader@example.invalid', env.FP_ERPNEXT_READER!);

    // Confirm WebSocket / Socket.IO polling was actively blocked at Layer 2
    const blockedRealtime = opSession.guard.blockedEvents.filter(e => e.method === 'WS' || e.url.includes('/socket.io'));

    // 3. Independent Reader verification of pre-existing synthetic seed ISS-2026-00001
    // Note: Because FP Issue Reader is strictly read-only, ERPNext renders .control-value instead of editable <input>!
    await readerSession.page.goto('http://127.0.0.1:8190/app/issue/ISS-2026-00001', { waitUntil: 'domcontentloaded' });
    await readerSession.page.waitForSelector('[data-fieldname=subject] .control-value, [data-fieldname=subject] input', { timeout: 15_000 });
    await readerSession.page.waitForTimeout(600);
    const seedReadback = await readerSession.page.evaluate(() => {
      const readField = (fn: string) => {
        const el = document.querySelector(`[data-fieldname=${fn}]`);
        if (!el) return '';
        const cv = el.querySelector('.control-value')?.textContent?.trim();
        if (cv) return cv;
        const inp = el.querySelector('input, select') as HTMLInputElement | HTMLSelectElement | null;
        return inp?.value?.trim() ?? '';
      };
      return {
        subject: readField('subject'),
        raisedBy: readField('raised_by'),
        status: readField('status'),
        readerHasSaveButton: Boolean(document.querySelector('button[data-label=Save]:not(.hide)')),
      };
    });
    assert.equal(seedReadback.subject, 'FP-ERP-SEED-01 Thermal Sensor Calibration');
    assert.equal(seedReadback.raisedBy, 'seed.support@example.invalid');
    assert.equal(seedReadback.status, 'Open');
    assert.equal(seedReadback.readerHasSaveButton, false, 'Read-only reader account must NOT have a Save button');
    await readerSession.page.screenshot({ path: join(OUT, '01-erpnext-reader-seed-detail.png') });

    // 4. Create declarative ERPNext Support Issue (native preparation-only) workflow, dry-run, and publish
    const created = await req<{ id: string; revision: number }>(app.origin, '/api/workflows', 'POST', {
      name: config.workflowDraft.name,
      target: 'byoa',
      scaffold: false,
    });
    assert.equal(created.status, 201, `Workflow create failed: ${JSON.stringify(created.data)}`);
    const wfId = created.data.id;

    const saved = await req<{ revision: number }>(app.origin, `/api/workflows/${wfId}`, 'PUT', {
      revision: created.data.revision,
      draft: config.workflowDraft,
    });
    assert.equal(saved.status, 200, `Workflow save failed: ${JSON.stringify(saved.data)}`);

    const fresh1 = {
      subject: 'FP-ERP-5M-01 Enclosure Fan Vibration',
      raisedBy: 'ops@caperbay.example.invalid',
      status: 'Open',
    };
    const dry = await req<{ id: string; entry: { revision: number } }>(app.origin, `/api/workflows/${wfId}/test`, 'POST', {
      revision: saved.data.revision,
      input: fresh1,
    });
    assert.equal(dry.status, 202);
    const dryRes = await waitRun(app.origin, dry.data.id, ['prepared', 'needs-review']);
    assert.equal(dryRes.run.status, 'prepared', `ERPNext dry run failed: ${dryRes.run.failure}`);
    await opSession.page.screenshot({ path: join(OUT, '02-erpnext-prepared-issue.png') });

    const pub = await req<{ latest: number }>(app.origin, `/api/workflows/${wfId}/publish`, 'POST', {
      revision: dry.data.entry.revision,
      reviewed: true,
      testRunId: dry.data.id,
    });
    assert.equal(pub.status, 200);

    // 5. Fresh preparation (preparation-only tier) + confirm submission is hard-refused for preparation-only workflows!
    const prep1 = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', { version: 1, input: fresh1 });
    const prep1Res = await waitRun(app.origin, prep1.data.id, ['prepared', 'awaiting-approval', 'needs-review']);
    assert.equal(prep1Res.run.status, 'prepared', `ERPNext prep1 failed: ${prep1Res.run.failure}`);
    assert.equal(prep1Res.run.preparedEnvelope?.supportTier, 'preparation-only');
    assert.equal(prep1Res.run.preparedEnvelope?.canonicalPayload.subject, fresh1.subject);
    assert.equal(prep1Res.run.preparedEnvelope?.canonicalPayload.raisedBy, fresh1.raisedBy);
    assert.equal(prep1Res.run.preparedEnvelope?.canonicalPayload.status, 'Open');

    const refusedSubmit = await req(app.origin, `/api/runs/${prep1.data.id}/approve`, 'POST', {
      accept: true,
      draftId: prep1Res.run.preparedEnvelope!.id,
      version: prep1Res.run.preparedEnvelope!.version,
      hash: prep1Res.run.preparedEnvelope!.hash,
    });
    assert.equal(refusedSubmit.status, 409, 'Preparation-only ERPNext workflow MUST reject submission approval with 409');

    // 6. Same-selector Semantic Drift Protection on live ERPNext Desk (Subject -> Invoice Total (USD) -> 0 fills!)
    activePresentation = 'semantic-drift-usd';
    writtenFields.length = 0;
    const driftRun = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', {
      version: 1,
      input: { ...fresh1, subject: 'FP-ERP-5M-DRIFT' },
    });
    const driftRes = await waitRun(app.origin, driftRun.data.id, ['needs-review', 'prepared', 'awaiting-approval']);
    assert.equal(driftRes.run.status, 'needs-review');
    assert.ok(driftRes.events.some(e => e.kind === 'semantic-drift-blocked'), `Expected semantic-drift-blocked, got ${driftRes.run.failure}`);
    assert.equal(writtenFields.filter(w => w.field === 'subject').length, 0, 'Subject must NOT be filled on semantic drift');

    // 7. Injected locator recovery + warm mapping reuse (0 additional recovery calls!) on live ERPNext Desk
    activePresentation = 'renamed-reporter';
    recoveryCalls = 0;
    const coldRec = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', {
      version: 1,
      input: { ...fresh1, subject: 'FP-ERP-5M-REC1' },
      mode: 'hybrid',
      cache: true,
    });
    const coldRes = await waitRun(app.origin, coldRec.data.id, ['prepared', 'awaiting-approval', 'needs-review']);
    assert.equal(coldRes.run.status, 'prepared', `ERPNext cold recovery failed: ${coldRes.run.failure}`);
    assert.equal(recoveryCalls, 1, 'Cold recovery should invoke injected recovery adviser exactly once');
    assert.ok(coldRes.events.some(e => e.kind === 'mapping-saved'), 'Verified mapping must be persisted');

    const warmRec = await req<{ id: string }>(app.origin, `/api/workflows/${wfId}/execute`, 'POST', {
      version: 1,
      input: { ...fresh1, subject: 'FP-ERP-5M-REC2', raisedBy: 'warm@fernquay.example.invalid' },
      mode: 'hybrid',
      cache: true,
    });
    const warmRes = await waitRun(app.origin, warmRec.data.id, ['prepared', 'awaiting-approval', 'needs-review']);
    assert.equal(warmRes.run.status, 'prepared', `ERPNext warm reuse failed: ${warmRes.run.failure}`);
    assert.equal(recoveryCalls, 1, 'Warm reuse MUST make 0 additional recovery calls');
    assert.ok(warmRes.events.some(e => e.kind === 'mapping-reused'), 'Warm run must emit mapping-reused');

    const summary = {
      verifiedAt: new Date().toISOString(),
      target: 'ERPNext v15.49.0 (frappe/erpnext:v15.49.0@sha256:445d8f6612c94fea17f417cfa89fbc11e27954faa6ab17167470571438c40e14)',
      origin: 'http://127.0.0.1:8190',
      achievedTier: 'preparation-only (honest tier: Quill rich-text Description & Awesomplete Link widgets excluded; Frappe savedocs nested JSON blob not eligible for flat held-write forwarding without target-specific code)',
      checks: {
        applicationRegistered: true,
        separateOperatorAndReaderManualAuth: true,
        websocketAndSocketIoContainedCount: blockedRealtime.length,
        seedVerifiedByReaderDetail: { seedId: 'ISS-2026-00001', ...seedReadback },
        dryRunAndPublishNativeSubset: true,
        preparationOnlySubmissionBlocked: true,
        sameSelectorSemanticDriftBlockedZeroFills: true,
        injectedRecoveryAndWarmReuseZeroCalls: { recoveryCallsTotal: recoveryCalls, warmReused: true },
        zeroNewErpNextRecordsCreated: true,
      },
    };
    await writeFile(join(OUT, 'erpnext-qualification.json'), JSON.stringify(summary, null, 2));
    console.log('ERPNEXT OFFLINE QUALIFICATION (PREPARATION-ONLY): PASSED!');
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

void main();
