import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Locator, Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import { startApplication } from '../src/server.ts';

const evidence = resolve('evidence/stage5m-f');
const localFirst = process.argv.includes('--local-first');
const results = resolve(process.env.FORMPILOT_DOLIBARR_EVIDENCE_DIR ??
  (localFirst ? 'evidence/stage5m-f-local-first' : evidence));
const lab = 'http://127.0.0.1:8189';
const dir = await mkdtemp(resolve(tmpdir(), 'fp-5mf-dolibarr-ui-'));
const credentials = parseEnv(await readFile(resolve('../stage5m-dolibarr/.env'), 'utf8'));
const audit = await readFile(resolve(localFirst ? results : evidence, 'dolibarr-target-authority.txt'), 'utf8');
const index = await readFile(resolve(localFirst ? results : evidence, 'dolibarr-unique-key.txt'), 'utf8');
const sourceAudit = localFirst ? await readFile(resolve(results, 'dolibarr-native-acknowledgement.txt'), 'utf8') : '';
const documentValues = {
  name:'Dashboard Prepared Prospect', customerCode:'FP-5MF-DASH-PDF', email:'dashboard.pdf@example.invalid', address:'19 Synthetic Lane',
};
let extractionCalls = 0;
let extractionValues = documentValues;
assert.match(audit, /fp-doli-operator\s+0\s+1\s+societe\s+creer/);
assert.match(audit, /fp-doli-reader\s+0\s+1\s+societe\s+lire/);
assert.doesNotMatch(audit, /fp-doli-reader[^\r\n]+\b(?:creer|supprimer)\b/);
assert.match(audit, /group_memberships\s+0/);
assert.match(index, /0\s+uk_societe_code_client\s+1\s+code_client/);
assert.match(index, /0\s+uk_societe_code_client\s+2\s+entity/);

// The reviewed target-side rights and uniqueness facts are separate from dashboard authoring.
const app = await startApplication({ dataDir:dir, offline:true, workerIntervalMs:250, adviser: {
  extract: async () => ({}),
  recommend: async () => ({ outcome:'ambiguous', mappings:[], dismissalId:null, reason:'Local fixture only' }),
  extractDocument: async () => {
    extractionCalls++;
    return { model:'stage5mf-injected', data: {
      documentSummary:'Synthetic prospect onboarding',
      fields: Object.fromEntries(Object.entries(extractionValues).map(([key,value]) => [key, {
        status:'extracted', value, evidence:value, page:1, reason:null, alternatives:[],
      }])),
    } };
  },
}, byoaOfflineAuthority:[{
  origin:lab, tenant:'FormPilot Dolibarr Lab', operatorRole:'fp-doli-operator', readerRole:'fp-doli-reader',
  operatorAccount:'DoliOp', readerAccount:'DoliRead', recordType:'third-party-prospect', createPath:'/societe/card.php',
  createMethod:'POST', createFields:{action:'add',type:'p',client:'2', ...(localFirst ? {
    backtopage:'/societe/card.php?id=__ID__', backtopagejsfields:'', dol_openinpopup:'', private:'0', status:'1', photo:'',
  } : {})},
  uniqueCreateKey:'customer_code', auditSha256:createHash('sha256').update(audit).update(index).update(sourceAudit).digest('hex'),
  ...(localFirst ? {uniquenessEvidence:{version:1,kind:'tenant-scoped-unique-index',constraint:'llx_societe.uk_societe_code_client (code_client, entity)'},
    normalAcknowledgement:{
    version:1, kind:'committed-record-redirect', status:302,
    locationTemplate:'/societe/card.php?id=__ID__&socid={id}', detailPathTemplate:'/societe/card.php?socid={id}',
    requiredInvariants:{'Prospect relationship':'P'}, expiresAt:'2026-12-08T00:00:00.000Z',
  }} : {}),
}] });
const browser = await openBrowser();
const page = await browser.newPage({viewport:{width:1440,height:920}});
page.setDefaultTimeout(6500);
const snap = async (name:string) => page.screenshot({
  path: resolve(results, 'dolibarr-dashboard', name + '.png'),
  animations: 'disabled',
});
const button = (label:string) => page.getByRole('button',{name:label,exact:true});
const fill = (label:string, value:string) => page.getByLabel(label,{exact:true}).fill(value);
const step = (label:string) => console.log(JSON.stringify({step:label}));
async function syntheticPdf(name: string, values: typeof documentValues) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const sheet = pdf.addPage();
  for (const [i,value] of Object.values(values).entries()) sheet.drawText(value,{x:55,y:750-i*28,font,size:12});
  return {name, mimeType:'application/pdf', buffer:Buffer.from(await pdf.save())};
}

try {
  await mkdir(resolve(results,'dolibarr-dashboard'), {recursive:true});
  await page.goto(app.origin);
  await button('Applications').click();
  await button('Register application').click();
  await fill('Application display name','Stage 5M-F Dolibarr');
  await fill('Exact authorized origin',lab);
  await fill('Expected tenant marker','FormPilot Dolibarr Lab');
  await fill('Sign-in route path','/index.php');
  await fill('Create record route path','/societe/card.php?action=create&type=p');
  await fill('Read-only search route path','/societe/list.php');
  await fill('Operator role name','fp-doli-operator');
  await fill('Independent reader role name','fp-doli-reader');
  await fill('Operator account label','DoliOp');
  await fill('Reader account label','DoliRead');
  await page.getByLabel('Intended support mode').selectOption('verified-submission-eligible');
  await page.getByText('Request and navigation policy',{exact:true}).click();
  await fill('Allowed sign-in redirect path','/index.php');
  await page.getByLabel('Sign-in redirect uses query parameters').check();
  await page.getByLabel('Sign-in submission uses query parameters').check();
  await fill('Independent detail path pattern','/societe/card.php');
  await fill('Held create request path','/societe/card.php');
  for (const [index, path] of ['/theme/**','/includes/**','/core/**','/public/theme/**','/theme/dolibarr_256x256_color.png'].entries()) {
    await button('Add allowed route').click();
    const group = page.getByLabel(`Path for rule ${index+1}`,{exact:true}).locator('../..');
    await group.getByRole('textbox').fill(path);
    await group.getByLabel('Request class').selectOption('static-resource');
    await group.getByLabel('Session').selectOption('both');
    await group.getByLabel('Allow query parameters').check();
    if (index === 4) await group.getByLabel('Browser favicon request only').check();
  }
  await snap('01-profile');
  const registered = page.waitForResponse(response =>
    response.url() === app.origin + '/api/applications' && response.request().method() === 'POST');
  await button('Save application profile').click();
  const registration = await registered;
  assert.equal(registration.status(),201);
  const {profile} = await registration.json();
  step('Registered through Applications in a fresh database');

  async function authenticate(role: 'operator' | 'reader') {
    await button(role === 'operator' ? 'Open manual sign-in' : 'Open reader sign-in').click();
    await button('Confirm signed in').waitFor();
    const session = app.byoaSessions.getLiveSession(profile.id,role);
    assert.ok(session);
    const target = session.page;
    await target.locator('#username').fill(`fp-doli-${role}`);
    await target.locator('#password').fill(credentials[`FP_DOLI_${role.toUpperCase()}`]!);
    try {
      await Promise.all([target.waitForNavigation({waitUntil:'domcontentloaded'}),target.locator('input[type=submit],button[type=submit]').click()]);
    } catch (error) {
      console.error(JSON.stringify({ localGuard:session.guard.blockedEvents, localBroker:session.proxy.audit.filter(entry => !entry.allowed) }));
      throw error;
    }
    await button('Confirm signed in').click();
    await page.getByText(role === 'operator' ? 'Operator session verified.' : 'Independent reader session verified.',{exact:true}).waitFor();
    step(`Authenticated and confirmed separate ${role} through Applications`);
    return target;
  }
  const operator = await authenticate('operator');
  const reader = await authenticate('reader');
  const operatorNonReads: string[] = [];
  operator.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === lab && !['GET','HEAD'].includes(request.method())) {
      operatorNonReads.push(`${request.method()} ${url.pathname}${url.search ? ' (query)' : ''}`);
    }
  });
  await snap('02-confirmed-sessions');
  await button('Workflows').click();
  await button('Record workflow').click();
  await page.getByLabel('Target application').selectOption('byoa');
  await page.getByLabel('Application',{exact:true}).selectOption(profile.id);
  await fill('Workflow name','Dolibarr prospect from the dashboard');
  await fill('Record type','third-party-prospect');
  await fill('Starting path','/societe/card.php?action=create&type=p');
  await page.getByLabel('I am authorized to record with synthetic values.').check();
  await button('Start recording').click();
  await button('Stop and generate draft').waitFor();
  for (const [selector,value] of [
    ['#name','Synthetic recorded prospect'],['#customer_code','FP-5MF-DASH-RECORD'],
    ['#email','stage5mf@example.invalid'],['#address','14 Synthetic Lane'],
  ]) await operator.locator(selector!).fill(value!);
  await operator.locator('#address').press('Tab');
  await operator.locator('input[name=save][type=submit]').click();
  await page.getByText(/Proposed submit/).waitFor();
  await snap('03-recording');
  await button('Stop and generate draft').click();
  await page.getByRole('heading',{name:'BYOA verification'}).waitFor();
  step('Recorded four native fields and marked the proposed Save through Workflows');
  await snap('04-generated-editor');

  const controls = ['Third party name', 'Prospect code', 'Business email', 'Street address'];
  for (let i=0; i<controls.length; i++) await fill(`Display label ${i+1}`,controls[i]!);
  await page.getByLabel('Enable AI document extraction').check();
  await fill('Extraction document type','Synthetic prospect onboarding');
  const verification = page.locator('#workflow-verification');
  await verification.getByLabel('Requested workflow mode').selectOption(localFirst ? '2' : 'verified-submission');
  await verification.getByLabel('Request path').fill('/societe/card.php');
  await verification.getByLabel('Request method').selectOption('POST');
  await verification.getByLabel('Payload format').selectOption('multipart-form');
  const mappings = verification.getByRole('textbox',{name:/request field$/i});
  assert.equal(await mappings.count(),4);
  for (const [i,key] of ['name','customer_code','email','address'].entries()) await mappings.nth(i).fill(key);
  await fill('Permitted transient field names','token');
  await verification.getByText('Fixed request values',{exact:true}).click();
  const observations = (await readFile(resolve(evidence,'dolibarr-held-observation.txt'),'utf8')).split(/\r?\n/)
    .filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const values = observations.find(item => item.role === 'operator')?.held?.[0]?.values;
  assert.ok(values);
  for (const [key,value] of Object.entries(values)) {
    if (['name','customer_code','email','address','token'].includes(key)) continue;
    await fill('Request field name',key);
    await fill('Expected fixed value',value === '[file size=0]' ? '' : String(value));
    await button('Set fixed value').click();
  }

  async function pick(label: string, locator: Locator, target: Page = reader, position?: {x:number;y:number}) {
    await button(label).click();
    await target.locator('html[data-formpilot-picking=true]').waitFor();
    await locator.click({position});
    await target.locator('html[data-formpilot-picking=true]').waitFor({state:'detached'});
    await page.getByText('Select the element in Chromium. Press Escape to cancel.', {exact:true}).waitFor({state:'hidden'});
    assert.equal(await verification.getByRole('alert').count(),0,await verification.getByRole('alert').allTextContents().then(v=>v.join(', ')));
  }
  await verification.getByText('Exact duplicate lookup',{exact:true}).click();
  await page.getByLabel('Business key field').selectOption({label: await page.getByLabel('Business key field').locator('option').nth(1).textContent() ?? ''});
  await fill('Search page path','/societe/list.php');
  await fill('Search query parameter','search_customer_code');
  await fill('Link path before the record ID','socid=');
  await fill('Exact empty result text','No record found');
  await reader.goto(lab + '/societe/list.php?search_customer_code=FP-DOLI-SEED-01');
  const keyCell = reader.getByText('FP-DOLI-SEED-01',{exact:true}).filter({visible:true});
  await pick('Select result row',keyCell);
  await pick('Select business key in the row',keyCell);
  await pick('Select record link in the row',reader.locator('tr.oddeven a[href*="socid="]').filter({hasText:'Meridian Synthetic Optics'}).first());
  const total = reader.locator('.titre .opacitymedium').filter({visible:true});
  await pick('Select completed result marker',total);
  await pick('Select result total',total);

  await verification.getByText('Independent record detail',{exact:true}).click();
  await fill('Detail path with {id}','/societe/card.php?socid={id}');
  await page.getByLabel('Verify the stable ID in the exact detail URL').check();
  await reader.goto(lab + '/societe/card.php?socid=1');
  const stored = ['Meridian Synthetic Optics','FP-DOLI-SEED-01','meridian.seed@example.invalid','14 Lab Crescent, Penang'];
  const labels = await verification.getByRole('button',{name:/^Select stored /}).allTextContents();
  const canonicalLabels = labels.filter(label => label !== 'Select stored record id');
  assert.equal(canonicalLabels.length, 4);
  await pick(canonicalLabels[0]!,reader.locator('.arearef .refid').filter({visible:true}),reader,{x:30,y:6});
  await verification.getByLabel(/Use only text directly in/).check();
  for (let i=1;i<stored.length;i++) {
    if (i === 2) {
      await pick(canonicalLabels[i]!,reader.locator('.arearef a[href^="mailto:"]').filter({visible:true}),reader,{x:45,y:7});
    } else await pick(canonicalLabels[i]!,reader.getByText(stored[i]!,{exact:true}).filter({visible:true}));
  }
  await verification.getByText('Required record conditions',{exact:true}).click();
  await fill('Condition name','Prospect relationship');
  await fill('Exact stored value','P');
  await pick('Select required condition',reader.getByText('P',{exact:true}).filter({visible:true}));
  const savedDraft = page.waitForResponse(response => response.url().includes('/api/workflows/') && response.request().method() === 'PUT');
  await button('Save draft').click();
  await page.getByText('Draft saved.',{exact:true}).waitFor();
  const saved = await (await savedDraft).json();
  console.log(JSON.stringify({ selectedReadback: saved.draft?.verificationContract?.detailVerification?.fields }));
  step('Configured extraction, exact search, independent readback and held request through the dashboard');
  await snap('05-verification-configured');

  const dryForm = button('Test draft').locator('xpath=ancestor::form');
  const draftValues = ['Stage 5M-F synthetic prospect','FP-5MF-DASH-DRY','stage5mf.dry@example.invalid','17 Synthetic Lane'];
  for (let i=0;i<controls.length;i++) await dryForm.getByLabel(controls[i]!,{exact:true}).fill(draftValues[i]!);
  await button('Test draft').click();
  const verified = page.getByText('Dry run verified',{exact:true});
  const stopped = page.getByText('Dry run stopped',{exact:true});
  await verified.or(stopped).waitFor({timeout:35000});
  if (await stopped.count()) {
    const selected = app.byoaSessions.getLiveSession(profile.id,'operator');
    console.error(JSON.stringify({ operatorNonReads, guard:selected?.guard.blockedEvents,
      broker:selected?.proxy.audit.filter(entry => !entry.allowed), location:new URL(operator.url()).pathname,
      submit:await operator.locator('input[name=save][type=submit]').count() }));
  }
  assert.equal(await stopped.count(),0,await page.locator('.workflow-test-result').innerText());
  step('Dry run independently proved no duplicate and held the actual write');
  await snap('06-held-dry-run');
  const seedForm = button('Verify the existing seed').locator('xpath=ancestor::form');
  const seedInputs = seedForm.getByRole('textbox');
  for (let i=0;i<stored.length;i++) await seedInputs.nth(i).fill(stored[i]!);
  await button('Verify the existing seed').click();
  const qualified = page.getByText('Offline evidence recorded for seed 1.',{exact:true});
  await qualified.or(page.getByRole('alert')).first().waitFor({timeout:35000});
  assert.equal(await qualified.count(),1,(await page.getByRole('alert').allTextContents()).join(' '));
  await page.getByLabel('I reviewed the verified test values and the approval policy.').check();
  await button('Publish version 1').click();
  await page.getByText('Version 1 published.',{exact:true}).waitFor();
  await snap('07-offline-qualification');
  step('Read the existing seed, qualified the workflow and published it through the dashboard');
  await button('Execute published v1').click();
  const directFile = 'stage5mf-synthetic-prospect.pdf';
  await page.locator('input[type=file]').setInputFiles(await syntheticPdf(directFile, documentValues));
  await button('Extract with AI').click();
  await page.getByRole('heading',{name:'Document extraction review'}).waitFor({timeout:22000});
  await page.getByRole('button',{name:/confirm.*inputs|save reviewed/i}).click();
  await button('Prepare in the registered application').click();
  await page.getByRole('heading',{name:'BYOA prepared action'}).waitFor({timeout:35000});
  const prepared = page.getByRole('heading',{name:'BYOA prepared action'}).locator('xpath=ancestor::section');
  for (const value of Object.values(documentValues)) await prepared.getByText(value,{exact:true}).waitFor();
  assert.equal(extractionCalls,1);
  assert.equal(await prepared.getByRole('button',{name:/approve/i}).count(),0);
  await snap('08-exact-pdf-preparation');
  step('Prepared exact independent PDF values with one injected adviser call and no approval control');

  await button('Switch to light mode').click();
  await snap('09-prepared-light-desktop');
  await page.setViewportSize({width:720,height:900});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await snap('10-prepared-light-narrow');
  await page.setViewportSize({width:1440,height:920});

  extractionValues = {name:'Queued Dashboard Prospect', customerCode:'FP-5MF-DASH-BATCH',
    email:'dashboard.batch@example.invalid', address:'21 Synthetic Lane'};
  const batchFile = 'stage5mf-synthetic-batch.pdf';
  await button('Batches').click();
  await page.getByLabel('Published workflow',{exact:true}).selectOption(`${saved.id}:1`);
  await fill('Batch label (optional)','Stage 5M-F offline preparation');
  await page.getByLabel('Preparation policy',{exact:true}).selectOption('auto-prepare');
  await page.locator('#batch-pdf-input').setInputFiles(await syntheticPdf(batchFile, extractionValues));
  await button('Start batch (1)').click();
  await page.getByText('Preparation complete. Submission is disabled.',{exact:true}).waitFor({timeout:50000});
  await snap('11-batch-prepared');
  assert.equal(extractionCalls,2);
  const direct = app.store.list().find(run => run.filename === directFile);
  const batch = app.store.list().find(run => run.filename === batchFile);
  assert.ok(direct && batch);
  const executions = [app.store.get(direct.id),app.store.get(batch.id)];
  const job = app.queue.findJobByRunId(batch.id);
  assert.equal(job?.state,'prepared-completed');
  for (const [i,run] of executions.entries()) {
    assert.deepEqual(run.preparedEnvelope?.canonicalPayload, i === 0 ? documentValues : extractionValues);
    assert.equal(run.preparedEnvelope?.approvalAvailable,false);
    assert.equal(run.preparedEnvelope?.supportTier,'verified-submission-eligible');
    if (localFirst) assert.equal(run.preparedEnvelope?.assurance?.demonstrated,2);
    assert.ok(app.byoaAutomation.qualificationFor(run));
    assert.throws(() => app.byoaAutomation.assertApprovalAllowed(run), /approval is unavailable/);
  }
  const realPostsForwarded = app.byoaSessions.getLiveSession(profile.id,'operator')!.proxy.audit
    .filter(event => event.allowed && event.method === 'POST' && event.target.endsWith('/societe/card.php')).length;
  assert.equal(realPostsForwarded,0);
  const summary = {
    workflowId:saved.id, profileId:profile.id, profileRevision:profile.revision, version:1, injectedExtractionCalls:extractionCalls,
    liveGeminiCalls:0, realPostsForwarded, queueState:job?.state,
    qualification:app.byoaAutomation.qualificationFor(executions[0]!),
    executions:executions.map(run => ({ runId:run.id, status:run.status, envelope:run.preparedEnvelope })),
  };
  await writeFile(resolve(results,'dolibarr-dashboard-qualification.json'),JSON.stringify(summary,null,2) + '\n');
  step('Queued the published workflow through Batches and finished prepared without offering or forwarding a real Save');
} catch (error) {
  console.error('Dashboard acceptance stopped:', error instanceof Error ? error.message : String(error));
  console.error('Visible dashboard messages:', await page.locator('[role=alert],[role=status]').allTextContents().catch(() => []));
  await snap('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
  await app.close();
  await rm(dir,{recursive:true,force:true});
}
