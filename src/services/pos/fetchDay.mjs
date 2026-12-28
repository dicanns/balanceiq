// Fetches one day of sales from a POS and returns the registers for the Daily tab.
//
// The main process calls this with its own HTTP function, so the access token
// never leaves it; the tests call it with recorded replies. Rules:
//   - the day runs midnight to midnight on the store's clock (posDay.mjs)
//   - every page is read; a page that fails stops the import with an error,
//     so a day is never imported in part and a failure is never "no sales"
//   - requests go only to the POS's own host, and no reply is logged

import { posDayBounds } from '../../utils/posDay.mjs';
import { emptyTotals, registerFromTotals, fetchAllPages } from './posTotals.mjs';
import { SQUARE_VERSION, SQUARE_SEARCH_PATH, squareSearchBody, addSquareOrder } from './square.mjs';
import { cloverListPath, cloverNextOffset, addCloverPayment, addCloverRefund } from './clover.mjs';
import { shopifySalesPath, shopifyRefundScanPath, shopifyNextUrl, addShopifyOrder, addShopifyRefunds } from './shopify.mjs';

// The POS systems a day can be fetched from. The settings screen offers these
// and no other (POS_WITH_IMPORT in App.jsx is checked against it by a test).
export const POS_FETCHERS = ['square', 'clover', 'shopify'];

const fail = (error, status) => ({ error, ...(status != null ? { status } : {}) });
const httpFail = (res) => fail(res?.status === 401 || res?.status === 403 ? 'pos_auth_failed' : 'pos_request_failed', res?.status ?? 0);

async function squareDay({ cred, dateStr, request, baseUrl, importedAt }) {
  const day = posDayBounds(dateStr);
  const bounds = { begin: day.begin, end: day.endLast };
  const headers = { Authorization: `Bearer ${cred.accessToken}`, 'Square-Version': SQUARE_VERSION, 'Content-Type': 'application/json' };

  let locations = (cred.locations || []).filter(l => l?.id);
  if (!locations.length) {
    const res = await request({ method: 'GET', url: `${baseUrl}/v2/locations`, headers });
    if (res.status !== 200) return httpFail(res);
    locations = (res.body?.locations || []).filter(l => l?.id).map(l => ({ id: l.id, name: l.name }));
    if (!locations.length) return fail('pos_no_location');
  }

  const registers = [];
  for (const loc of locations) {
    const pages = await fetchAllPages(async (cursor) => {
      const res = await request({ method: 'POST', url: `${baseUrl}${SQUARE_SEARCH_PATH}`, headers, data: JSON.stringify(squareSearchBody([loc.id], bounds, cursor)) });
      if (res.status !== 200) return { ok: false, status: res.status };
      return { ok: true, items: res.body?.orders || [], next: res.body?.cursor || null };
    });
    if (!pages.ok) return pages.error === 'too_many_pages' ? fail('pos_too_many_pages') : httpFail(pages);
    const totals = emptyTotals();
    for (const order of pages.items) addSquareOrder(totals, order);
    registers.push(registerFromTotals(loc.name || cred.merchantName || 'Square', totals, { source: 'square', importedAt, day: dateStr }));
  }
  return { registers };
}

async function cloverDay({ cred, dateStr, request, baseUrl, importedAt }) {
  if (!cred.merchantId) return fail('pos_no_location');
  const day = posDayBounds(dateStr);
  const range = { beginMs: day.beginMs, endMs: day.endLastMs };
  const headers = { Authorization: `Bearer ${cred.accessToken}` };
  const readList = (list) => fetchAllPages(async (cursor) => {
    const offset = cursor || 0;
    const res = await request({ method: 'GET', url: `${baseUrl}${cloverListPath(cred.merchantId, list, range, offset)}`, headers });
    if (res.status !== 200) return { ok: false, status: res.status };
    const elements = res.body?.elements || [];
    return { ok: true, items: elements, next: cloverNextOffset(elements, offset) };
  });

  const payments = await readList('payments');
  if (!payments.ok) return payments.error === 'too_many_pages' ? fail('pos_too_many_pages') : httpFail(payments);
  const refunds = await readList('refunds');
  if (!refunds.ok) return refunds.error === 'too_many_pages' ? fail('pos_too_many_pages') : httpFail(refunds);

  const totals = emptyTotals();
  for (const p of payments.items) addCloverPayment(totals, p);
  for (const r of refunds.items) addCloverRefund(totals, r);
  return { registers: [registerFromTotals(cred.merchantName || 'Clover', totals, { source: 'clover', importedAt, day: dateStr })] };
}

async function shopifyDay({ cred, dateStr, request, shop, importedAt }) {
  if (!shop) return fail('pos_no_location');
  const day = posDayBounds(dateStr);
  const headers = { 'X-Shopify-Access-Token': cred.accessToken };
  const readList = (path) => fetchAllPages(async (cursor) => {
    const res = await request({ method: 'GET', url: cursor || `https://${shop}${path}`, headers });
    if (res.status !== 200) return { ok: false, status: res.status };
    const link = res.headers?.link ?? res.headers?.Link;
    return { ok: true, items: res.body?.orders || [], next: shopifyNextUrl(link, shop) };
  });

  const sales = await readList(shopifySalesPath({ begin: day.begin, end: day.endLast }));
  if (!sales.ok) return sales.error === 'too_many_pages' ? fail('pos_too_many_pages') : httpFail(sales);
  const older = await readList(shopifyRefundScanPath({ begin: day.begin }));
  if (!older.ok) return older.error === 'too_many_pages' ? fail('pos_too_many_pages') : httpFail(older);

  const totals = emptyTotals();
  const seen = new Set();
  for (const o of sales.items) {
    if (seen.has(o?.id)) continue;
    seen.add(o?.id);
    addShopifyOrder(totals, o);
    addShopifyRefunds(totals, o, dateStr);
  }
  for (const o of older.items) {
    if (seen.has(o?.id)) continue;
    seen.add(o?.id);
    addShopifyRefunds(totals, o, dateStr);
  }
  return { registers: [registerFromTotals(cred.shopName || 'Shopify POS', totals, { source: 'shopify', importedAt, day: dateStr })] };
}

// posType: one of POS_FETCHERS. cred: the stored credentials of that POS.
// request({ method, url, headers, data }) resolves to { status, headers, body }.
// baseUrl: the API host of Square or Clover; shop: the checked Shopify domain.
export async function fetchPosDay({ posType, cred, dateStr, request, baseUrl = '', shop = null, now = new Date() }) {
  if (!cred?.accessToken) return fail('pos_not_connected');
  if (!POS_FETCHERS.includes(posType)) return fail('pos_unknown');
  const args = { cred, dateStr, request, baseUrl, shop, importedAt: now.toISOString() };
  try {
    if (posType === 'square') return await squareDay(args);
    if (posType === 'clover') return await cloverDay(args);
    return await shopifyDay(args);
  } catch (_) {
    // The message of an error can hold a URL: none of it is passed on.
    return fail('pos_request_failed');
  }
}
