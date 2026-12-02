import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { Browser, Page } from 'playwright';
import { openBrowser } from '../../prototype/browser.ts';

const LABS = {
  dolibarr: { origin: 'http://127.0.0.1:8189', loginPath: '/index.php', acceptedAuthPost: ['/', '/index.php'] },
  erpnext: { origin: 'http://127.0.0.1:8190', loginPath: '/login', acceptedAuthPost: ['/', '/login', '/api/method/login'] },
} as const;

async function session(browser: Browser, lab: keyof typeof LABS, role: 'operator' | 'reader') {
  const { origin, loginPath, acceptedAuthPost } = LABS[lab];
  const env = parseEnv(await readFile(resolve('..', `stage5m-${lab}`, '.env'), 'utf8'));
  const pass = env[lab === 'dolibarr' ? `FP_DOLI_${role.toUpperCase()}` : `FP_ERPNEXT_${role.toUpperCase()}`];
  assert.ok(pass, 'Existing lab credential is unavailable.');
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.routeWebSocket('**/*', ws => ws.close());
  const page = await context.newPage();
  const requests = new Set<string>();
  const held: Array<{ path: string; format: string; values: Record<string, string> }> = [];
  let sessionEstablished = false;
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    requests.add([req.method(), req.resourceType(), url.pathname].join(' '));
    if (req.method() === 'GET' || req.method() === 'HEAD') return route.continue();
    if (!sessionEstablished && acceptedAuthPost.some(path => path === url.pathname)) return route.continue();
    if (lab === 'dolibarr' && role === 'operator' && req.method() === 'POST' && url.pathname === '/societe/card.php') {
      const contentType = req.headers()['content-type'] ?? '';
      const raw = req.postDataBuffer();
      await route.abort();
      if (raw && contentType.startsWith('multipart/form-data')) {
        const form = await new Response(new Uint8Array(raw), { headers: { 'Content-Type':contentType } }).formData();
        held.push({ path: url.pathname + url.search, format: 'multipart/form-data',
          values: Object.fromEntries([...form].map(([key, value]) => [
            key, key === 'token' ? '[redacted]' : typeof value === 'string' ? value : `[file size=${value.size}]`,
          ])) });
      }
      return;
    }
    // The Desk inventory reads metadata and tree children through POST. No write RPC is forwarded.
    if (lab === 'erpnext' && req.method() === 'POST') {
      if (url.pathname === '/api/method/frappe.desk.treeview.add_node') {
        const keys = ['doctype', 'parent', 'item_group_name', 'is_group', 'parent_item_group', 'is_root'];
        const form = new URLSearchParams(req.postData() ?? '');
        await route.abort();
        held.push({ path: url.pathname, format: req.headers()['content-type']?.split(';')[0] ?? '',
          values: Object.fromEntries([...form].map(([key, value]) => [key, keys.includes(key) ? value : '[redacted]'])) });
        assert.equal([...form.keys()].length, new Set(form.keys()).size, 'The held request contains a duplicate parameter.');
        return;
      }
      const reads = ['/api/method/frappe.desk.desktop.get_workspace_sidebar_items',
        '/api/method/frappe.desk.desktop.get_desktop_page', '/api/method/frappe.desk.treeview.get_children',
        '/api/method/frappe.desk.reportview.get', '/api/method/frappe.desk.reportview.get_list',
        '/api/method/frappe.desk.reportview.get_count', '/api/method/frappe.desk.listview.get_list_settings',
        '/api/method/frappe.desk.form.load.getdoctype', '/api/method/frappe.desk.form.load.getdoc',
        '/api/method/frappe.desk.doctype.notification_log.notification_log.get_notification_logs'];
      if (reads.includes(url.pathname)) return route.continue();
    }
    return route.abort();
  });
  await page.goto(origin + loginPath);
  if (lab === 'dolibarr') {
    await page.locator('#username').fill(`fp-doli-${role}`);
    await page.locator('#password').fill(pass);
    await Promise.all([page.waitForNavigation({waitUntil:'domcontentloaded'}), page.locator('input[type=submit],button[type=submit]').click()]);
    await page.locator('#topmenulogincompanyinfo').waitFor({ state:'attached' });
  } else {
    await page.locator('#login_email').fill(`fp-erp-${role}@example.invalid`);
    await page.locator('#login_password').fill(pass);
    await page.locator('button.btn-login').click();
    await page.waitForURL(url => url.pathname.startsWith('/app'));
  }
  sessionEstablished = true;
  return { page, context, requests, held, origin };
}

async function identity(page: Page) {
  return page.evaluate(() => ({
    title: document.title,
    dolibarr: [...document.querySelectorAll('#topmenulogincompanyinfo,.login_block_user,.login_block_user [title], .login_block_user [aria-label]')]
      .map(el => ({ tag: el.tagName, id: el.id, classes: el.getAttribute('class'),
        text: el.textContent?.trim().slice(0, 120), title: el.getAttribute('title') })),
  }));
}

async function observeDolibarr(browser: Browser) {
  for (const role of ['operator','reader'] as const) {
    const s = await session(browser, 'dolibarr', role);
    try {
      const auth = { path: new URL(s.page.url()).pathname, ...(await identity(s.page)) };
      const create = await s.page.goto(s.origin + '/societe/card.php?action=create&type=p');
      const createPage = await s.page.evaluate(() => ({
        title: document.title,
        forms: [...document.forms].map(f => ({ name: f.getAttribute('name'), id: f.id,
          businessFields: [...f.querySelectorAll('input[id],textarea[id],select[id]')].map(e => e.id) })),
      }));
      if (role === 'operator') {
        await s.page.locator('#name').fill('Synthetic held observation');
        await s.page.locator('#customer_code').fill('FP-5MF-OBSERVE-ONLY');
        await s.page.locator('input[name=save][type=submit]').click();
        await s.page.waitForTimeout(500);
      }
      const lookups = [];
      if (role === 'reader') {
        for (const key of ['FP-DOLI-SEED-01','FP-5MF-ABSENT-01']) {
          await s.page.goto(s.origin + '/societe/list.php?search_customer_code=' + key);
          lookups.push({ key, ...(await s.page.evaluate(() => ({
            title: document.title,
            resultTitles: [...document.querySelectorAll('.titre, .divsearchfieldfilter')].map(el => el.textContent?.trim().slice(0, 140)),
            rows: [...document.querySelectorAll('tr.oddeven')].map(row => [...row.children].slice(0, 6).map(cell => cell.textContent?.trim())),
            empty: [...document.querySelectorAll('td')].filter(cell => cell.textContent?.trim().startsWith('No record')).map(cell => cell.className),
          }))) });
        }
        await s.page.goto(s.origin + '/societe/card.php?socid=1');
      }
      const detail = role === 'reader' ? await s.page.evaluate(() => ({
        title: document.title, header: document.querySelector('.arearef')?.textContent?.trim().slice(0, 220),
        headerBindings: [...document.querySelectorAll('.arearef *')].filter(el =>
          [...el.childNodes].some(child => child.nodeType === 3 && /Meridian Synthetic Optics|14 Lab Crescent|meridian.seed@/.test(child.textContent ?? '')))
          .map(el => ({tag:el.tagName, classes:el.className, id:el.id, text:el.textContent?.trim().slice(0,180)})),
        fields: [...document.querySelectorAll('table.border tr')].map(row => [...row.children].map(cell => cell.textContent?.trim())).slice(0, 22),
      })) : undefined;
      console.log(JSON.stringify({ lab:'dolibarr', role, auth, createStatus: create?.status(), createPage, lookups, detail, held:s.held, forwards:0, requests:[...s.requests] }));
    } finally { await s.context.close(); }
  }
}

async function observeErpnext(browser: Browser) {
  const operator = await session(browser, 'erpnext', 'operator');
  const reader = await session(browser, 'erpnext', 'reader');
  try {
    if (process.env.FORMPILOT_ITEM_GROUP_DIAGNOSTICS) {
      for (const [role, {page}] of [['operator',operator],['reader',reader]] as const) {
        const markers = await page.locator('header .avatar, header .avatar-frame, header .navbar-brand, header .app-logo').evaluateAll(elements =>
          elements.map(el => ({tag:el.tagName, cls:el.className, title:el.getAttribute('title'), alt:el.getAttribute('alt'),
            aria:el.getAttribute('aria-label'), text:el.textContent?.trim().slice(0,70)})));
        console.log(JSON.stringify({ lab:'erpnext', role, phase:'identity', path:new URL(page.url()).pathname, markers }));
      }
    }
    const resource = '/api/resource/Item%20Group';
    const get = async (path: string) => {
      const response = await reader.context.request.get(reader.origin + path, { maxRedirects:0 });
      assert.equal(response.status(), 200);
      return (await response.json()).data;
    };
    const lookup = (name: string) => get(resource + '?' + new URLSearchParams({
      filters: JSON.stringify([['item_group_name', '=', name]]),
      fields: JSON.stringify(['name','item_group_name','parent_item_group','is_group']), limit_page_length:'2',
    }));
    const present = await lookup('Products');
    const absent = await lookup('FP5MF-UNSAVED-ITEM-GROUP');
    assert.equal(present.length, 1);
    assert.equal(absent.length, 0);
    const record = await get(resource + '/Products');
    assert.deepEqual(present[0], { name:record.name, item_group_name:record.item_group_name,
      parent_item_group:record.parent_item_group, is_group:record.is_group });
    console.log(JSON.stringify({ lab:'erpnext', independentReader:{ present, absent:absent.length, agreesWithStableId:true } }));
    await operator.page.goto(operator.origin + '/app/item-group/view/tree');
    const describe = (page: Page) => page.evaluate(() => ({
      title: document.title,
      items: [...document.querySelectorAll('.tree-link,.page-title,.modal.show,.modal-title,.btn-primary,.list-count,.list-row,.no-result')]
        .filter(el => el.getClientRects().length)
        .slice(0, 16)
        .map(el => ({tag:el.tagName, cls:el.className, id:el.id, href:el.getAttribute('href'),
          text:(el.textContent ?? '').trim().slice(0, 100)})),
    }));
    const parent = operator.page.getByText('All Item Groups', { exact:true }).filter({ visible:true }).first();
    await parent.waitFor();
    const visibleForms = await operator.page.locator('form:visible').count();
    const controlShape = (locator: ReturnType<Page['locator']>) => locator.evaluate(el => ({
      tag: el.tagName, role: el.getAttribute('role'), ariaExpanded: el.getAttribute('aria-expanded'),
      inDisclosure: !!el.closest('summary, button[aria-expanded]'),
    }));
    const parentShape = await controlShape(parent);
    if (process.env.FORMPILOT_ITEM_GROUP_DIAGNOSTICS) {
      console.log(JSON.stringify({ phase: 'tree target', tag:await parent.evaluate(el => el.outerHTML) }));
    }
    await parent.click();
    if (process.env.FORMPILOT_ITEM_GROUP_DIAGNOSTICS) {
      console.log(JSON.stringify({ phase: 'parent selected', ...(await describe(operator.page)) }));
    }
    const add = operator.page.getByText('Add Child', { exact:true }).filter({ visible:true }).first();
    const dialogTrigger = await add.isVisible() ? add :
      operator.page.getByRole('button',{name:'New',exact:true}).filter({visible:true}).first();
    const actionShape = { ...(await controlShape(dialogTrigger)), label: (await dialogTrigger.innerText()).trim() };
    await dialogTrigger.click();
    const dialog = operator.page.locator('.modal:visible').last();
    const name = dialog.locator('input[data-fieldname=item_group_name], [data-fieldname=item_group_name] input').first();
    await name.fill('FP5MF-UNSAVED-ITEM-GROUP');
    const groupFlag = dialog.locator('input[type=checkbox][data-fieldname=is_group], [data-fieldname=is_group] input[type=checkbox]').first();
    await groupFlag.check();
    if (process.env.FORMPILOT_ITEM_GROUP_DIAGNOSTICS) {
      console.log(JSON.stringify({ phase: 'creation modal', ...(await describe(operator.page)),
        fields: await dialog.locator('input:not([type=hidden])').evaluateAll(elements =>
          elements.map(el => ({tag:el.tagName, id:el.id, name:el.getAttribute('name'), field:el.getAttribute('data-fieldname'), type:el.getAttribute('type')}))) }));
    }
    const widgetFacts = { treeVisibleForms:visibleForms, parentShape, actionShape, dialogNativeForms:await dialog.locator('form').count(),
      nameType:await name.getAttribute('type'), groupType:await groupFlag.getAttribute('type') };
    await dialog.getByText('Create New', { exact:true }).click();
    await operator.page.waitForTimeout(700);
    assert.equal(operator.held.length, 1);
    assert.deepEqual(operator.held[0], { path: '/api/method/frappe.desk.treeview.add_node',
      format: 'application/x-www-form-urlencoded', values: {
        doctype: 'Item Group', parent: 'All Item Groups', item_group_name: 'FP5MF-UNSAVED-ITEM-GROUP',
        is_group: '1', is_root: 'true',
      } });
    assert.equal((await lookup('FP5MF-UNSAVED-ITEM-GROUP')).length, 0);
    console.log(JSON.stringify({ lab:'erpnext', widgetFacts, held:operator.held, forwards:0, readerAbsentAfterHold:true }));
    for (const key of ['Products', 'FP5MF-UNSAVED-ITEM-GROUP']) {
      const searchRequest = reader.page.waitForRequest(req => req.url().includes('frappe.desk.reportview.get') &&
        req.method() === 'POST', {timeout:7000}).then(req => ({path:new URL(req.url()).pathname,
          body:req.postData(), media:req.headers()['content-type']})).catch(() => undefined);
      await reader.page.goto(reader.origin + '/app/item-group/view/list?' + new URLSearchParams({item_group_name:key}));
      await reader.page.locator('.list-row,.no-result').filter({visible:true}).first().waitFor({timeout:10000}).catch(() => {});
      const domResult = await reader.page.evaluate(() => ({
        path: location.pathname,
        query: new URLSearchParams(location.search).get('item_group_name'),
        counts: [...document.querySelectorAll('.list-count')].map(el => el.textContent?.trim()),
        rows: [...document.querySelectorAll('.list-row')].map(row =>
          [...row.querySelectorAll('a')].map(a => ({text:a.textContent?.trim(), href:a.getAttribute('href')})).slice(0,4)),
        empty: [...document.querySelectorAll('.no-result')].filter(el=>el.getClientRects().length).map(el => el.textContent?.trim().slice(0,160)),
      }));
      if (process.env.FORMPILOT_ITEM_GROUP_DIAGNOSTICS) {
        console.log(JSON.stringify({key,completion:await reader.page.locator('.list-count, .no-result, .list-row, .result').evaluateAll(elements =>
          elements.map(el => ({ tag:el.tagName, cls:el.className, visible:!!el.getClientRects().length,
            cssVisibility:getComputedStyle(el).visibility, parent:el.parentElement?.className,
            text:el.textContent?.trim().slice(0,120) }))) }));
      }
      console.log(JSON.stringify({lab:'erpnext', deskList:{key,...domResult},
        ...(process.env.FORMPILOT_ITEM_GROUP_DIAGNOSTICS ? { searchRequest:await searchRequest } : {})}));
    }
    if (process.env.FORMPILOT_ITEM_GROUP_DIAGNOSTICS) {
      await reader.page.goto(reader.origin + '/app/item-group/Products');
      await reader.page.locator('[data-fieldname=item_group_name]').first().waitFor({timeout:7000}).catch(() => {});
      console.log(JSON.stringify({phase: 'stored detail', ...(await describe(reader.page)),
        fields: await reader.page.locator('[data-fieldname="item_group_name"],[data-fieldname="parent_item_group"],[data-fieldname="is_group"]')
          .evaluateAll(elements => elements.map(el => ({tag:el.tagName, cls:el.className, field:el.getAttribute('data-fieldname'),
            value: el instanceof HTMLInputElement ? el.type === 'checkbox' ? el.checked : el.value : undefined,
            text:el.textContent?.trim().slice(0,90)}))),
        operatorRequests:[...operator.requests], readerRequests:[...reader.requests] }));
    }
  } finally {
    await operator.context.close();
    await reader.context.close();
  }
}

const browser = await openBrowser();
try {
  if (process.argv[2] === 'erpnext') await observeErpnext(browser);
  else await observeDolibarr(browser);
} finally { await browser.close(); }
