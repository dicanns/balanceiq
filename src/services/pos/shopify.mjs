// Shopify POS: one day's totals from its orders.
//
// What Shopify's Admin REST API documents (shopify.dev, read 2026-12-28):
//   - subtotal_price is the price "after discounts but before shipping, duties,
//     taxes, and tips"; total_discounts is the discounts applied; total_tax and
//     tax_lines[] (title, rate, price) are the tax of the original sale.
//   - GET orders.json takes status, created_at_min/max, updated_at_min, limit
//     (250 at most) and fields. source_name is NOT a filter: point-of-sale
//     orders are picked out here, on the reply.
//   - The next page is the URL in the Link header marked rel="next"; it is used
//     exactly as given.
//   - A refund lives inside its order (refunds[], each with created_at and
//     refund_line_items[].subtotal / .total_tax). No list of refunds by date
//     exists, so the orders changed since the start of the day are read as well
//     and their refunds made that day are kept.
//   - A version of the API that has been retired is answered with the oldest
//     one still served, so the version is pinned to a current one in one place.
//
// Sales are the orders CREATED that day at their original amounts; a refund
// counts on the day it was made, whichever day the sale was.

import { addTax, addHourly, addPayment } from './posTotals.mjs';
import { posDateOf } from '../../utils/posDay.mjs';
import { GST_RATE, QST_RATE } from '../../utils/daySales.mjs';

export const SHOPIFY_API_VERSION = '2026-10';
export const SHOPIFY_PAGE_SIZE = 250;
export const SHOPIFY_POS_SOURCE = 'pos';

// An order that took money. Pending, authorized and voided orders are not sales.
const PAID_STATES = ['paid', 'partially_paid', 'partially_refunded', 'refunded'];

const cents = (v) => Math.round((parseFloat(v) || 0) * 100);

const ORDER_FIELDS = [
  'id', 'source_name', 'financial_status', 'cancelled_at', 'created_at', 'taxes_included',
  'subtotal_price', 'total_discounts', 'total_tax', 'tax_lines', 'total_tip_received',
  'line_items', 'payment_gateway_names', 'refunds',
].join(',');

// Path and query of the first page of the day's orders.
export function shopifySalesPath({ begin, end }) {
  const p = new URLSearchParams({ status: 'any', created_at_min: begin, created_at_max: end, limit: String(SHOPIFY_PAGE_SIZE), fields: ORDER_FIELDS });
  return `/admin/api/${SHOPIFY_API_VERSION}/orders.json?${p}`;
}

// Orders made before the day and changed since it began: where a refund made
// that day on an earlier sale is found.
export function shopifyRefundScanPath({ begin }) {
  const p = new URLSearchParams({ status: 'any', updated_at_min: begin, created_at_max: begin, limit: String(SHOPIFY_PAGE_SIZE), fields: 'id,source_name,created_at,taxes_included,refunds' });
  return `/admin/api/${SHOPIFY_API_VERSION}/orders.json?${p}`;
}

// The next page's URL from a Link header, or null. Only a URL on the same shop
// and the same orders list is followed: the access token is sent with it.
export function shopifyNextUrl(linkHeader, shop) {
  const raw = Array.isArray(linkHeader) ? linkHeader.join(',') : String(linkHeader || '');
  for (const part of raw.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(part);
    if (!m) continue;
    let url;
    try { url = new URL(m[1]); } catch (_) { return null; }
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== String(shop || '').toLowerCase()) return null;
    if (!/^\/admin\/api\/[0-9]{4}-[0-9]{2}\/orders\.json$/.test(url.pathname)) return null;
    return url.toString();
  }
  return null;
}

export const shopifyOrderCounts = (o) => !!o && o.source_name === SHOPIFY_POS_SOURCE && PAID_STATES.includes(o.financial_status);

// Adds an order created on the day at its original amounts.
export function addShopifyOrder(totals, o) {
  if (!shopifyOrderCounts(o)) return false;
  const tax = cents(o.total_tax);
  const discounts = cents(o.total_discounts);
  // With prices that include tax, the subtotal holds the tax: take it out.
  const beforeTax = cents(o.subtotal_price) - (o.taxes_included ? tax : 0);
  totals.grossCents += beforeTax + discounts;
  totals.discountCents += discounts;
  totals.tipCents += cents(o.total_tip_received);
  addTax(totals, (o.tax_lines || []).map(l => ({ name: l?.title, rate: Number(l?.rate), cents: cents(l?.price) })), tax);

  // The part of the sale that carries no tax: lines marked not taxable, at
  // their price less the discounts given on them.
  let nonTaxable = 0;
  for (const item of (o.line_items || [])) {
    if (item?.taxable !== false) continue;
    const full = cents(item.price) * (parseInt(item.quantity, 10) || 0);
    const off = (item.discount_allocations || []).reduce((s, d) => s + cents(d?.amount), 0);
    nonTaxable += Math.max(0, full - off);
  }
  totals.taxableCents += Math.max(0, beforeTax - nonTaxable);

  const gateways = o.payment_gateway_names || [];
  addPayment(totals, gateways.length === 1 && String(gateways[0]).toLowerCase() === 'cash' ? 'cash' : 'other', beforeTax + tax);
  addHourly(totals, o.created_at, beforeTax);
  totals.saleCount += 1;
  return true;
}

// Adds the refunds of an order that were made on `day` (YYYY-MM-DD, store clock).
// Returns how many were added.
export function addShopifyRefunds(totals, o, day) {
  if (!o || o.source_name !== SHOPIFY_POS_SOURCE) return 0;
  let n = 0;
  for (const r of (o.refunds || [])) {
    if (posDateOf(r?.created_at) !== day) continue;
    const lines = r.refund_line_items || [];
    let beforeTax = 0, tax = 0;
    if (lines.length) {
      for (const l of lines) {
        const t = cents(l?.total_tax);
        tax += t;
        beforeTax += cents(l?.subtotal) - (o.taxes_included ? t : 0);
      }
    } else {
      // A refund of an amount with no items on it: Shopify gives the money
      // paid back and nothing else, so the tax in it is taken at the Quebec rates.
      const paid = (r.transactions || []).filter(t => t?.kind === 'refund' && (t.status == null || t.status === 'success')).reduce((s, t) => s + cents(t.amount), 0);
      if (paid === 0) continue;
      beforeTax = Math.round(paid / (1 + GST_RATE + QST_RATE));
      tax = paid - beforeTax;
    }
    if (beforeTax === 0 && tax === 0) continue;
    totals.refundCents += beforeTax;
    totals.taxableCents -= beforeTax;
    addTax(totals, [], tax, -1);
    totals.refundCount += 1;
    n += 1;
  }
  return n;
}
