// Square: one day's totals from its orders.
//
// What Square documents (developer.squareup.com, read 2026-12-28):
//   - A payment's amount_money is "the amount processed for this payment, not
//     including tip_money". It is the money taken, so it holds the sales tax.
//     The import used to read payments, treat that amount as sales before tax,
//     take the tip off a second time and add tax on top. Orders carry the
//     figures needed, so orders are read instead.
//   - POST /v2/orders/search: location_ids (10 at most), a state filter, a
//     closed_at range (both ends included) and sort_field CLOSED_AT, which is
//     required with that range. 1000 orders a page at most; the reply's cursor
//     reads the next page and its absence marks the last one.
//   - An order holds total_money, total_tax_money, total_discount_money and
//     total_tip_money, each tax in taxes[] (name, percentage, applied_money),
//     and its tenders[] (amount_money "including tip_money").
//   - A refund creates a return order: an order whose returns[] point at the
//     original sale, with return_amounts (total, tax, discount, tip).
//
// Not confirmed by the documentation, to be checked on a real account: that a
// return order comes back from a closed_at search on the day of the refund.

import { addTax, addHourly, addPayment } from './posTotals.mjs';

export const SQUARE_VERSION = '2026-11-18';
export const SQUARE_PAGE_SIZE = 1000;
export const SQUARE_MAX_LOCATIONS = 10;
export const SQUARE_SEARCH_PATH = '/v2/orders/search';

const money = (m) => Math.round(Number(m?.amount) || 0);

// The body of one page of the day's completed orders.
export function squareSearchBody(locationIds, { begin, end }, cursor = null) {
  const body = {
    location_ids: locationIds,
    limit: SQUARE_PAGE_SIZE,
    return_entries: false,
    query: {
      filter: {
        state_filter: { states: ['COMPLETED'] },
        date_time_filter: { closed_at: { start_at: begin, end_at: end } },
      },
      sort: { sort_field: 'CLOSED_AT', sort_order: 'ASC' },
    },
  };
  if (cursor) body.cursor = cursor;
  return body;
}

// Location ids in groups the search accepts.
export function squareLocationGroups(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += SQUARE_MAX_LOCATIONS) out.push(ids.slice(i, i + SQUARE_MAX_LOCATIONS));
  return out;
}

const taxLines = (taxes) => (taxes || []).map(t => ({ name: t?.name, rate: parseFloat(t?.percentage) / 100, cents: money(t?.applied_money) }));

function bucketOf(tender) {
  if (tender?.type === 'CASH') return 'cash';
  if (tender?.type === 'CARD') {
    const brand = tender.card_details?.card?.card_brand || '';
    if (brand === 'VISA') return 'visa';
    if (brand === 'MASTERCARD') return 'mastercard';
    if (brand === 'INTERAC') return 'debit';
    if (brand === 'AMERICAN_EXPRESS') return 'amex';
  }
  return 'other';
}

// An order sent in by a delivery platform: its money comes from the platform,
// not from the drawer or the terminal. Square names where an order came from.
const DELIVERY_SOURCE = /door\s*dash|uber|skip\s*the\s*dishes|skip/i;
export const squareIsDelivery = (order) => DELIVERY_SOURCE.test(String(order?.source?.name || ''));

// Adds one completed order: its sale, and any return it carries.
export function addSquareOrder(totals, order) {
  if (!order || order.state !== 'COMPLETED') return false;
  const total = money(order.total_money);
  const tax = money(order.total_tax_money);
  const tip = money(order.total_tip_money);
  const discount = money(order.total_discount_money);
  const hasSale = (order.line_items || []).length > 0 || total !== 0;

  if (hasSale) {
    // Sales before tax and before discounts: the order's total is what was
    // charged (sales less discounts, plus tax and tip).
    const beforeTax = total - tax - tip;
    totals.grossCents += beforeTax + discount;
    totals.discountCents += discount;
    totals.tipCents += tip;
    addTax(totals, taxLines(order.taxes), tax);
    // The taxable part: the lines that carry tax, at their price less their
    // discount. An order with no lines is taxable when it carries tax.
    const lines = order.line_items || [];
    if (lines.length) {
      for (const li of lines) {
        if (money(li?.total_tax_money) !== 0) totals.taxableCents += money(li.gross_sales_money) - money(li.total_discount_money);
      }
    } else if (tax !== 0) {
      totals.taxableCents += beforeTax;
    }
    for (const t of (order.tenders || [])) addPayment(totals, bucketOf(t), money(t.amount_money) - money(t.tip_money));
    if (squareIsDelivery(order)) totals.deliveryCents += total - tip;
    addHourly(totals, order.closed_at || order.created_at, beforeTax);
    totals.saleCount += 1;
  }

  for (const ret of (order.returns || [])) {
    const a = ret?.return_amounts || {};
    const rTax = money(a.tax_money);
    const rTip = money(a.tip_money);
    const rBeforeTax = money(a.total_money) - rTax - rTip;
    if (rBeforeTax === 0 && rTax === 0 && rTip === 0) continue;
    totals.refundCents += rBeforeTax;
    totals.tipCents -= rTip;
    addTax(totals, taxLines(ret.return_taxes), rTax, -1);
    if (rTax !== 0) totals.taxableCents -= rBeforeTax;
    totals.refundCount += 1;
  }
  return true;
}
