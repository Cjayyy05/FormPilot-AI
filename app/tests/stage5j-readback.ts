import assert from 'node:assert/strict';
import { writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { espoCredentials } from '../src/espocrm.ts';
import { espoOrigin } from '../src/lead-contract.ts';
import { snipeConfig } from '../src/snipe.ts';
import { matchesAsset, snipeOrigin } from '../src/snipe-contract.ts';
import { root } from './driver.ts';
const espo = await espoCredentials(join(root, 'var/stage5j-espocrm'));
const snipe = await snipeConfig(join(root, '../FormPilot AI Practical Experiments/continuation/docker'));
assert(espo && snipe);
const inventory = async (path:string) => {
  const result = await fetch(snipeOrigin + '/api/v1/hardware' + path, { redirect:'error', cache:'no-store',
    headers:{Authorization:'Bearer ' + snipe.readToken, Accept:'application/json'} });
  assert(result.ok); return result.json();
};
const closed = {assetTag:'FP-5I-LIVE-PROOF-01',serial:'00918-SES-5I01',assetName:'Stage 5I Live Proof Laptop',
  company:'FormPilot Synthetic',model:'FP Synthetic Laptop',status:'FP Ready'};
assert(matchesAsset(await inventory('/5'),closed,5));
assert(matchesAsset(await inventory('/bytag/'+closed.assetTag),closed,5));
const found=await inventory('?limit=50&search='+closed.assetTag);
assert.equal(found.total,1);assert.equal(found.rows[0].id,5);
const assets=await inventory('?limit=50&search=FP-5J-');
const leads=await fetch(espoOrigin+'/api/v1/Lead?maxSize=1&select=id',{redirect:'error',cache:'no-store',
  headers:{Authorization:'Basic '+Buffer.from('fp-lead-reader:'+espo.reader).toString('base64')}});
assert(leads.ok);const {total}=await leads.json();
assert.equal(assets.total,0);assert.equal(total,0);
const report={time:new Date().toISOString(),stage5I:{record:5,unassigned:true,matchedByTagAndId:true,exactTagCount:found.total},
  stage5J:{matchingAssetTags:assets.total,allCRMLeads:total},source:'Independent read-only identities on the two qualified applications'};
await mkdir(join(root,'evidence/stage5j'),{recursive:true});
const dir=await mkdtemp(join(root,'evidence/stage5j/readback-'));
await writeFile(join(dir,'summary.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
