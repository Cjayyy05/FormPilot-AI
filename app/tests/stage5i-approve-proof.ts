import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openBrowser } from '../../prototype/browser.ts';
import { startApplication } from '../src/server.ts';
import { snipeConfig } from '../src/snipe.ts';
import { matchesAsset, snipeOrigin, tagRoute } from '../src/snipe-contract.ts';
import { sqlite } from '../src/store.ts';
import { assetCatalog } from '../src/workflows.ts';
import type { AssetInput } from '../src/workflows.ts';
import { awaitRun, call, root } from './driver.ts';
import type { Detail } from './driver.ts';

const EXPECTED_RUN_ID = 'd0f0edff-ce07-407e-b162-a4752c2f692e';
const EXPECTED_DRAFT_ID = 'f550ca24-d3c8-48b2-9a61-ba066f870824';
const EXPECTED_DRAFT_VERSION = 1;
const EXPECTED_DRAFT_HASH = 'c26415a69f878429820f0e77a340eec5fd126cf726c30949130d6419ce1d334a';
const EXPECTED_WORKFLOW_ID = 'd098688e-812a-46a4-a8e7-8e42170ab347';
const EXPECTED_PAYLOAD: AssetInput = {
  assetTag: 'FP-5I-LIVE-PROOF-01',
  serial: '00918-SES-5I01',
  assetName: 'Stage 5I Live Proof Laptop',
  company: assetCatalog.company.name,
  model: assetCatalog.model.name,
  status: assetCatalog.status.name,
};

const dataDir = join(root, 'var', 'stage5i-live-validation');
const evidenceDir = join(root, 'evidence', 'stage5i', 'live-validation-2026-11-28T19-43-27-826Z');
const liveLedgerPath = join(root, 'evidence', 'stage5i', 'request-ledger.sqlite');
const configDir = process.env.FORMPILOT_SNIPEIT_CONFIG ?? join(root, '..', 'FormPilot AI Practical Experiments', 'continuation', 'docker');

const creds = await snipeConfig(configDir);
assert(creds, 'Qualified local Snipe-IT credentials are required.');

async function snipeRead(path: string) {
  const response = await fetch(snipeOrigin + '/api/v1/hardware' + path, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${creds!.readToken}` },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
  });
  const body = await response.json();
  return { status: response.status, ok: response.ok, body };
}

function ledgerCount(file: string) {
  const db = sqlite(file);
  try {
    const rows = db.prepare('SELECT status, estimated FROM requests').all();
    return {
      total: rows.length,
      inflight: rows.filter(r => r.status === 'in-flight').length,
      estimatedNanodollars: rows.reduce((acc, r) => acc + Number(r.estimated ?? 0), 0),
    };
  } finally {
    db.close();
  }
}

// 1. Verify Stage 5I live ledger before starting
const ledgerBefore = ledgerCount(liveLedgerPath);
assert.deepEqual(ledgerBefore, { total: 9, inflight: 0, estimatedNanodollars: 15383250 }, 'Unexpected Stage 5I ledger state before approval.');

// 2. Independently verify asset is ABSENT before submission
const preCheck = await snipeRead(tagRoute(EXPECTED_PAYLOAD.assetTag));
const isAbsentBefore = preCheck.status === 404 ||
  (preCheck.ok && preCheck.body?.status === 'error' && /not found|does not exist/i.test(String(preCheck.body?.messages)));
assert(isAbsentBefore, `Asset ${EXPECTED_PAYLOAD.assetTag} already exists before submission: ${JSON.stringify(preCheck)}`);

// 3. Start FormPilot on var/stage5i-live-validation with live Gemini DISABLED (offline: true)
const app = await startApplication({
  dataDir,
  offline: true,
  visual: false,
  snipeDirectory: configDir,
});
const browser = await openBrowser();

try {
  // Verify exact persisted draft via API
  const initial = (await call<Detail>(app.origin, `/api/runs/${EXPECTED_RUN_ID}`)).data;
  assert.equal(initial.run.status, 'awaiting-approval', `Expected awaiting-approval, got ${initial.run.status}`);
  assert.equal(initial.run.approval, undefined, 'Run already has an approval object.');
  assert.equal(initial.run.workflowRef?.id, EXPECTED_WORKFLOW_ID);
  assert.equal(initial.run.workflowRef?.version, 1);
  assert(initial.run.assetDraft, 'Missing assetDraft on run.');
  assert.equal(initial.run.assetDraft.id, EXPECTED_DRAFT_ID, 'Draft ID mismatch.');
  assert.equal(initial.run.assetDraft.version, EXPECTED_DRAFT_VERSION, 'Draft version mismatch.');
  assert.equal(initial.run.assetDraft.hash, EXPECTED_DRAFT_HASH, 'Draft hash mismatch.');
  assert.deepEqual(initial.run.assetDraft.payload, EXPECTED_PAYLOAD, 'Draft payload mismatch.');

  // 4. Open FormPilot dashboard to exact run and submit ONCE via guarded browser approval
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(20_000);
  await page.goto(`${app.origin}/?run=${EXPECTED_RUN_ID}`);
  await page.getByRole('heading', { name: 'Review exact asset', exact: true }).waitFor();

  const approveBtn = page.getByRole('button', { name: 'Approve and save asset', exact: true });
  assert.equal(await approveBtn.isDisabled(), true, 'Approve button must be disabled before exact-record attestation.');

  await page.getByLabel(/I approve saving this exact unassigned asset to Snipe-IT/).check();
  assert.equal(await approveBtn.isDisabled(), false, 'Approve button should enable after attestation.');

  const approveResponsePromise = page.waitForResponse(
    r => new URL(r.url()).pathname === `/api/runs/${EXPECTED_RUN_ID}/approve` && r.request().method() === 'POST',
  );
  await approveBtn.click();
  const approveRes = await approveResponsePromise;
  assert.equal(approveRes.status(), 202, `Expected 202 from /approve, got ${approveRes.status()}`);

  // Wait for FormPilot's guarded browser Save + reconciliation to reach verified-record
  const verified = await awaitRun(app.origin, EXPECTED_RUN_ID, 'verified-record');
  assert(verified.run.recordId, 'Expected stable recordId on verified run.');
  const recordId = Number(verified.run.recordId);
  assert(Number.isSafeInteger(recordId) && recordId > 0, `Invalid recordId: ${verified.run.recordId}`);

  // Wait for dashboard UI to reflect Saved & verified and capture screenshot
  await page.getByRole('heading', { name: 'Verified asset', exact: true }).waitFor();
  await page.getByText('Saved & verified', { exact: true }).first().waitFor();
  await page.screenshot({ path: join(evidenceDir, 'screenshots', 'owner-verified-record.png'), fullPage: true });

  // Verify repeat approval is blocked (single-use approval consumed)
  const repeatAttempt = await call(app.origin, `/api/runs/${EXPECTED_RUN_ID}/approve`, 'POST', {
    accept: true,
    draftId: EXPECTED_DRAFT_ID,
    version: EXPECTED_DRAFT_VERSION,
    hash: EXPECTED_DRAFT_HASH,
  });
  assert.equal(repeatAttempt.status, 409, `Repeat approval must be rejected with 409, got ${repeatAttempt.status}`);

  // 5. Independent read-only verification by tag, stable ID, and inventory search
  const byTag = await snipeRead(tagRoute(EXPECTED_PAYLOAD.assetTag));
  assert.equal(byTag.status, 200, `Tag read failed: ${JSON.stringify(byTag)}`);
  assert.equal(matchesAsset(byTag.body, EXPECTED_PAYLOAD, recordId), true, 'By-tag read did not match exact approved payload.');

  const byId = await snipeRead(`/${recordId}`);
  assert.equal(byId.status, 200, `ID read failed: ${JSON.stringify(byId)}`);
  assert.equal(matchesAsset(byId.body, EXPECTED_PAYLOAD, recordId), true, 'By-ID read did not match exact approved payload.');

  const search = await snipeRead(`?limit=50&search=${encodeURIComponent(EXPECTED_PAYLOAD.assetTag)}`);
  assert.equal(search.status, 200, `Inventory search failed: ${JSON.stringify(search)}`);
  const exactTagRows = (search.body?.rows ?? []).filter(
    (row: { asset_tag?: string }) => String(row.asset_tag ?? '').toUpperCase() === EXPECTED_PAYLOAD.assetTag.toUpperCase(),
  );
  assert.equal(exactTagRows.length, 1, `Expected exactly 1 record with tag ${EXPECTED_PAYLOAD.assetTag}, found ${exactTagRows.length}`);
  assert.equal(exactTagRows[0].id, recordId);

  // 6. Verify zero new Gemini calls in both Stage 5I ledger and paused ledger
  const ledgerAfter = ledgerCount(liveLedgerPath);
  assert.deepEqual(ledgerAfter, ledgerBefore, 'Stage 5I live ledger changed unexpectedly during approval/verification.');
  const pausedLedger = ledgerCount(join(dataDir, 'paused-requests.sqlite'));
  assert.equal(pausedLedger.total, 0, 'Paused ledger must have 0 requests.');

  const report = {
    verifiedAt: new Date().toISOString(),
    authorization: 'Individual owner approval in chat for exact Stage 5I Case G synthetic proof asset',
    operator: 'Scripted Playwright clicking FormPilot guarded approval UI (live Gemini disabled / offline: true)',
    runId: EXPECTED_RUN_ID,
    workflowId: EXPECTED_WORKFLOW_ID,
    workflowVersion: 1,
    draftId: EXPECTED_DRAFT_ID,
    draftVersion: EXPECTED_DRAFT_VERSION,
    draftHash: EXPECTED_DRAFT_HASH,
    approvedPayload: EXPECTED_PAYLOAD,
    preSaveAbsentCheck: { status: preCheck.status, absent: isAbsentBefore },
    approvalConsumed: verified.run.approval,
    repeatApprovalBlockedStatus: repeatAttempt.status,
    verifiedStatus: verified.run.status,
    stableRecordId: recordId,
    independentReadback: {
      byTagMatches: true,
      byIdMatches: true,
      exactTagSearchCount: exactTagRows.length,
      record: {
        id: byId.body.id,
        asset_tag: byId.body.asset_tag,
        serial: byId.body.serial,
        name: byId.body.name,
        company: { id: byId.body.company?.id, name: byId.body.company?.name },
        model: { id: byId.body.model?.id, name: byId.body.model?.name },
        status_label: { id: byId.body.status_label?.id, name: byId.body.status_label?.name },
        assigned_to: byId.body.assigned_to,
      },
    },
    apiAccounting: {
      stage5iLiveLedger: ledgerAfter,
      pausedWorkspaceLedger: pausedLedger,
      newGeminiCallsUsed: 0,
    },
    events: verified.events,
  };

  const outPath = join(evidenceDir, 'owner-approved-verification.json');
  await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log('=== STAGE 5I FINAL PROOF APPROVED & INDEPENDENTLY VERIFIED ===');
  console.log(JSON.stringify({
    recordId,
    assetTag: report.independentReadback.record.asset_tag,
    serial: report.independentReadback.record.serial,
    name: report.independentReadback.record.name,
    company: report.independentReadback.record.company,
    model: report.independentReadback.record.model,
    status: report.independentReadback.record.status_label,
    assignedTo: report.independentReadback.record.assigned_to,
    exactTagSearchCount: exactTagRows.length,
    repeatApprovalBlockedStatus: repeatAttempt.status,
    newGeminiCallsUsed: 0,
    evidenceFile: outPath,
  }, null, 2));
} finally {
  await browser.close();
  await app.close();
}
