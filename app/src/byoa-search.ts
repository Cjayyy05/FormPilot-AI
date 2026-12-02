import type { Page, Request } from 'playwright';
import type { DuplicateLookupContract } from './contracts.ts';

type Search = NonNullable<DuplicateLookupContract['asyncSearch']>;

export function matchesExactSearch(req: Request, destination: URL, search: Search, key: string) {
  const url = new URL(req.url());
  if (url.origin !== destination.origin || url.pathname !== search.requestPath || url.search ||
    req.method() !== 'POST' || !req.headers()['content-type']?.startsWith('application/x-www-form-urlencoded')) return false;
  const params = new URLSearchParams(req.postData() ?? '');
  const values = params.getAll(search.filterParameter);
  if (values.length !== 1) return false;
  try {
    const expected = [search.filterField, '=', key];
    if (search.filterScope) expected.unshift(search.filterScope);
    return JSON.stringify(JSON.parse(values[0]!)) === JSON.stringify([expected]);
  } catch { return false; }
}

/** Wait for the result of the same browser request as the reviewed search, then observe rendered cardinality. */
export async function navigateExactAsyncSearch(page: Page, target: URL, lookup: DuplicateLookupContract, key: string) {
  const search = lookup.asyncSearch!;
  if (lookup.completenessMode !== 'exact-filter' || !lookup.queryParamName || lookup.searchInputSelector || lookup.paginationNextSelector) {
    throw new Error('Asynchronous search requires a fresh exact filter URL and a single complete result page.');
  }
  await page.goto('about:blank');
  const [reply, navigation] = await Promise.all([
    page.waitForResponse(res => matchesExactSearch(res.request(), target, search, key) &&
      res.request().frame() === page.mainFrame(), {timeout:8000}),
    page.goto(target.href, {waitUntil:'domcontentloaded'}),
  ]);
  if (!reply.ok() || !navigation?.ok() || await reply.finished()) {
    throw new Error('The correlated reader search failed.');
  }
  const body: unknown = await reply.json();
  const select = (path:string) => path.split('.').reduce<unknown>((value,part) =>
    value && typeof value === 'object' && Object.hasOwn(value,part) ? (value as Record<string,unknown>)[part] : undefined, body);
  const data = select(search.resultArrayPath);
  if (data === undefined && search.emptyArrayPath) {
    const empty = select(search.emptyArrayPath);
    if (Array.isArray(empty) && empty.length === 0) return 0;
  }
  if (!Array.isArray(data) || data.length > 1000) throw new Error('The reader response did not contain a bounded result array.');
  return data.length;
}

export async function waitForSettledCount(page: Page, lookup: DuplicateLookupContract, expected: number) {
  await page.waitForFunction(({ ready, count, row, loading, empty, emptyText, emptyStateShowsZero, expected }) => {
    const visible = (selector?: string) => selector ? [...document.querySelectorAll(selector)].filter(element =>
      element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible') : [];
    const emptyState = visible(empty);
    const explicitZero = emptyStateShowsZero && expected === 0 && !!emptyText &&
      emptyState.length === 1 && emptyState[0]!.textContent?.replace(/\s+/g,' ').trim() === emptyText;
    const totals = explicitZero && count ? [...document.querySelectorAll(count)] : visible(count);
    if ((!explicitZero && visible(ready).length !== 1) || totals.length !== 1 || visible(loading).length) return false;
    const parsed = /^(\d+)\s+of\s+(\d+)$/i.exec(totals[0]!.textContent?.trim() ?? '');
    return !!parsed && Number(parsed[1]) === expected && Number(parsed[2]) === expected && visible(row).length === expected;
  }, { ready:lookup.resultReadySelector, count:lookup.totalCountSelector, row:lookup.resultRowSelector,
    loading:lookup.loadingSelector, empty:lookup.emptyStateSelector, emptyText:lookup.emptyStateText,
    emptyStateShowsZero:lookup.asyncSearch?.emptyStateShowsZero, expected }, { timeout:6000 });
}
