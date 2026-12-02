import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import type { Request } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';
import { performContextStep, requireContextualForm } from '../src/byoa-context.ts';
import { fatalBlockedEvents, installByoaPageGuard, validateHeldPayload } from '../src/byoa-network.ts';
import { matchesExactSearch, navigateExactAsyncSearch, waitForSettledCount } from '../src/byoa-search.ts';
import { applicationProfileSchema, type ByoaContextualForm, type DuplicateLookupContract } from '../src/contracts.ts';

const search: DuplicateLookupContract = {
  routeId:'lookup',searchPath:'/list',queryParamName:'q',
  asyncSearch:{requestPath:'/results',filterParameter:'filters',filterField:'name',filterScope:'Records',resultArrayPath:'data.rows'},
  businessKeyFields:['name'],resultRowSelector:'.row',resultReadySelector:'#total',totalCountSelector:'#total',
  loadingSelector:'#loading',emptyStateSelector:'#empty',idLinkSelector:'a',idPattern:'/records/([^/]+)',
  maxPages:1,completenessMode:'exact-filter',
};
const form: ByoaContextualForm = {
  parent:{
    role:'anchor',target:{selector:'.parent',text:'Synthetic parent'},
    before:{selector:'#page-title',text:'Select a parent'},
    after:{selector:'#selected',text:'Synthetic parent'},
  },
  dialog:{
    role:'button',target:{selector:'#new',text:'New'},before:{selector:'#selected',text:'Synthetic parent'},
    after:{selector:'h2',text:'New synthetic record'},
  },
  dialogSelector:'#editor',submitSelector:'#submit',
};
const bodyFor = (key:string) => new URLSearchParams({filters:JSON.stringify([['Records','name','=',key]])}).toString();

test('Stage 5M-F exact asynchronous search binds scope, filter, key, method and reviewed route', () => {
  const origin = new URL('http://127.0.0.1:6000');
  const make = (body:string, url=origin.origin+'/results', method='POST') => ({
    url:() => url, method:() => method, postData:() => body,
    headers:() => ({'content-type':'application/x-www-form-urlencoded; charset=UTF-8'}),
  }) as unknown as Request;
  const match = (req:Request) => matchesExactSearch(req,origin,search.asyncSearch!,'Current');
  assert.equal(match(make(bodyFor('Current'))),true);
  assert.equal(match(make(bodyFor('Previous'))),false);
  assert.equal(match(make(bodyFor('Current') + '&' + bodyFor('Current'))),false);
  assert.equal(match(make(bodyFor('Current'),origin.origin + '/other')),false);
  assert.equal(match(make(bodyFor('Current'),origin.origin + '/results','GET')),false);
  assert.equal(match(make('filters=%5Bmalformed')),false);
});

test('Stage 5M-F bounded browser context stops ambiguous parents, wrong identity, missing dialogs and blocked writes', async () => {
  let writes = 0;
  const server = createServer((req,res) => {
    if (req.method === 'POST') { writes++; res.end(); return; }
    res.setHeader('Content-Type','text/html');
    const mode = new URL(req.url ?? '/', 'http://localhost').searchParams.get('mode');
    const open = mode === 'missing' ? '' :
      mode === 'write' ? "editor.showModal(); fetch('/write', {method:'POST'});" :
      mode === 'wrong-dialog' ? "wrong.showModal();" : 'editor.showModal();';
    res.end(`<!doctype html><h1 id=page-title>Select a parent</h1>
      <a class=parent onclick="selected.hidden=false">${mode === 'wrong-parent' ? 'Other parent' : 'Synthetic parent'}</a>
      ${mode === 'ambiguous' ? '<a class=parent>Synthetic parent</a>' : ''}
      <span id=selected hidden>Synthetic parent</span><button id=new onclick="${open}">New</button>
      <dialog id=editor><h2>New synthetic record</h2><form><input name=name></form><button id=submit>Create</button></dialog>
      <dialog id=wrong><h2>Wrong dialog</h2></dialog>`);
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:' + (server.address() as {port:number}).port;
  const browser = await openBrowser();
  try {
    const context = await browser.newContext({serviceWorkers:'block'});
    const page = await context.newPage();
    const profile = applicationProfileSchema.parse({
      id:'context-fixture',displayName:'Context fixture',deploymentMode:'loopback-lab',origins:[origin],
      allowedRoutes:[{id:'start',pathPattern:'/',methods:['GET'],requestClass:'read-navigation',allowQuery:true,purpose:'both'}],
      tenantMarker:{expectedTenant:'Fixture'},operatorRole:{roleName:'synthetic',canWrite:true},
      pageLandmarks:[{pageId:'start',label:'Start',pathPattern:'/'}],supportTier:'preparation-only',
    });
    const guard = await installByoaPageGuard(context,page,profile,'operator');
    guard.setMode('prepare');
    const navigate = async (mode:string) => {
      const url = origin + '/?mode=' + mode;
      guard.resetBlocked();
      await page.goto(url);
      return url;
    };
    const selector = '#editor form';
    for (const mode of ['ambiguous','wrong-parent']) {
      const url = await navigate(mode);
      await assert.rejects(performContextStep(page,guard,form,'parent',url,selector), /missing or ambiguous/);
      assert.equal(await page.locator('#selected').isVisible(),false);
    }
    for (const mode of ['missing','wrong-dialog']) {
      const url = await navigate(mode);
      await assert.rejects(requireContextualForm(page,form,selector,url),/dialog/);
      await performContextStep(page,guard,form,'parent',url,selector);
      await assert.rejects(performContextStep(page,guard,form,'dialog',url,selector));
    }
    const good = await navigate('good');
    await performContextStep(page,guard,form,'parent',good,selector);
    await performContextStep(page,guard,form,'dialog',good,selector);
    assert.equal(await (await requireContextualForm(page,form,selector,good)).locator('input').count(),1);
    const blocked = await navigate('write');
    await performContextStep(page,guard,form,'parent',blocked,selector);
    const deniedRequest = page.waitForEvent('requestfailed',{predicate:req => new URL(req.url()).pathname === '/write'});
    await performContextStep(page,guard,form,'dialog',blocked,selector).catch(() => {});
    await deniedRequest;
    assert.equal(writes,0);
    assert.ok(fatalBlockedEvents(guard.blockedEvents).some(item => item.method === 'POST'));
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Stage 5M-F asynchronous lookup rejects stale, partial and failed results and waits for settled positive and empty searches', async () => {
  const server = createServer((req,res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/results') {
      let body = '';
      req.on('data',chunk => {body += String(chunk);});
      req.on('end',() => {
        const filter = JSON.parse(new URLSearchParams(body).get('filters')!);
        const value = filter[0][3];
        res.setHeader('Content-Type','application/json');
        if (value === 'Error') res.statusCode = 500;
        res.end(JSON.stringify({data:value === 'HiddenZero' ? [] : {rows:value === 'Empty' ? [] : [value]}}));
      });
      return;
    }
    const key = url.searchParams.get('q') ?? '';
    const sent = key === 'Stale' ? 'Previous' : key;
    res.setHeader('Content-Type','text/html');
    res.end(`<!doctype html><div id=loading>Refreshing</div><div id=total>0 of 0</div><div id=results><p class=row>Previous</p></div>
      <script>fetch('/results',{method:'POST',body:new URLSearchParams(${JSON.stringify(bodyFor(sent))})}).then(res=>res.json())
      .then(data=>setTimeout(()=>{const rows=data.data.rows || data.data;loading.hidden=true;total.hidden=${key === 'HiddenZero'};
      total.textContent=${key === 'Partial' ? "'1 of 2'" : "rows.length + ' of ' + rows.length"};
      results.innerHTML=rows.length?'<p class="row">Current</p>':'<p id="empty">No matches</p>';},350));</script>`);
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:' + (server.address() as {port:number}).port;
  const browser = await openBrowser();
  try {
    const page = await browser.newPage();
    for (const [key,expected] of [['Current',1],['Empty',0]] as const) {
      const count = await navigateExactAsyncSearch(page,new URL(origin + '/list?q=' + key),search,key);
      assert.equal(count,expected);
      await waitForSettledCount(page,search,count);
      assert.equal(await page.locator('.row').count(),expected);
    }
    const hidden = {...search,emptyStateText:'No matches',
      asyncSearch:{...search.asyncSearch!,emptyArrayPath:'data',emptyStateShowsZero:true as const}};
    assert.equal(await navigateExactAsyncSearch(page,new URL(origin + '/list?q=HiddenZero'),hidden,'HiddenZero'),0);
    await waitForSettledCount(page,hidden,0);
    assert.equal(await page.locator('#total').isVisible(),false);
    assert.equal(await page.locator('#empty').isVisible(),true);
    const partial = await navigateExactAsyncSearch(page,new URL(origin + '/list?q=Partial'),search,'Partial');
    await assert.rejects(waitForSettledCount(page,search,partial));
    for (const key of ['Stale','Error']) {
      await assert.rejects(navigateExactAsyncSearch(page,new URL(origin + '/list?q=' + key),search,key));
    }
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Stage 5M-F checkbox wire encoding requires exact 1 or 0 when explicitly declared', () => {
  const boundary = {actionName:'Create',triggerSelector:'#save',expectedPathPattern:'/create',expectedMethod:'POST' as const,
    payloadFormat:'form-urlencoded' as const,fieldMappings:{flag:'group'},booleanPayloadFields:['flag'],
    allowExtraFields:false as const,allowRedirectsOnWrite:false};
  const base = {method:'POST',pathname:'/create',payloadFormat:'form-urlencoded' as const,extraFields:[],duplicateKeys:[],payloadHash:'fixture'};
  assert.equal(validateHeldPayload({...base,fields:{flag:'1'}},boundary,{group:'true'}).ok,true);
  assert.equal(validateHeldPayload({...base,fields:{flag:'0'}},boundary,{group:'false'}).ok,true);
  assert.equal(validateHeldPayload({...base,fields:{flag:'true'}},boundary,{group:'true'}).ok,false);
  assert.equal(validateHeldPayload({...base,fields:{flag:'0'}},boundary,{group:'true'}).ok,false);
});
