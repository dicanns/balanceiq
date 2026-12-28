// Clover: one day's totals from its payments and refunds.
//
// What Clover's REST API v3 documents (docs.clover.com, read 2026-12-28):
//   - An order has no tax, tip or discount amount of its own: only `total`.
//     Tax and tip sit on each payment.
//   - payment.amount is the amount paid, tax included, tip NOT included;
//     payment.taxAmount and payment.tipAmount are separate; amounts are cents.
//   - payment.taxRates[] gives each tax's name, rate (100% = 10 000 000),
//     taxableAmount and taxAmount. The name is the merchant's own wording, so
//     the rate is what tells GST from QST.
//   - refund.amount is the amount refunded "including tax and tip", with
//     taxAmount, tipAmount and taxableAmountRates[] beside it.
//   - Lists take repeated filter= parameters (joined with AND), at most 1000
//     rows a page, read on with offset. Times are epoch milliseconds.
//
// So the day is read from /payments and /refunds by createdTime, which puts a
// refund on the day it was made. A discount has already been taken off the
// amount paid, and Clover does not report it on a payment: the sales figure is
// the amount after discounts and the discount field stays at zero.

import { addTax, addHourly, addPayment } from './posTotals.mjs';

export const CLOVER_PAGE_SIZE = 1000;
const CLOVER_RATE_UNIT = 10000000; // rate value that means 100%

const cents = (v) => Math.round(Number(v) || 0);

// Path and query of one page of a list for a day. `list` is 'payments' or 'refunds'.
export function cloverListPath(merchantId, list, { beginMs, endMs }, offset = 0) {
  const expand = list === 'payments' ? 'tender,cardTransaction,taxRates' : '';
  const q = [
    `filter=${encodeURIComponent(`createdTime>=${beginMs}`)}`,
    `filter=${encodeURIComponent(`createdTime<=${endMs}`)}`,
    `limit=${CLOVER_PAGE_SIZE}`,
    `offset=${offset}`,
  ];
  if (expand) q.push(`expand=${encodeURIComponent(expand)}`);
  return `/v3/merchants/${encodeURIComponent(merchantId)}/${list}?${q.join('&')}`;
}

// The offset of the next page, or null on the last one: a page that is not
// full is the last.
export function cloverNextOffset(elements, offset) {
  return Array.isArray(elements) && elements.length >= CLOVER_PAGE_SIZE ? offset + CLOVER_PAGE_SIZE : null;
}

const taxLines = (rates) => (Array.isArray(rates) ? rates : (rates?.elements || []))
  .map(r => ({ name: r?.name, rate: Number(r?.rate) / CLOVER_RATE_UNIT, cents: cents(r?.taxAmount), taxableCents: cents(r?.taxableAmount) }));

function bucketOf(payment) {
  const key = String(payment?.tender?.labelKey || '').toLowerCase();
  if (key === 'com.clover.tender.cash') return 'cash';
  const card = String(payment?.cardTransaction?.cardType || '').toUpperCase();
  if (card === 'VISA') return 'visa';
  if (card === 'MC') return 'mastercard';
  if (card === 'AMEX') return 'amex';
  if (card === 'INTERAC') return 'debit';
  if (key === 'com.clover.tender.debit_card') return 'debit';
  return 'other';
}

// A payment that took money: a failed, voided or still-pending one is not a sale.
export const cloverPaymentCounts = (p) => !!p && p.result === 'SUCCESS' && !p.voided;
export const cloverRefundCounts = (r) => !!r && !r.voided && (r.status == null || r.status === 'SUCCESS');

export function addCloverPayment(totals, p) {
  if (!cloverPaymentCounts(p)) return false;
  const amount = cents(p.amount);
  const tax = cents(p.taxAmount);
  const beforeTax = amount - tax;
  totals.grossCents += beforeTax;
  totals.tipCents += cents(p.tipAmount);
  const lines = taxLines(p.taxRates);
  addTax(totals, lines, tax);
  // The taxable part is known only when Clover lists the rates: the largest
  // taxable amount among them (GST and QST apply to the same sales).
  // A payment with tax and no rates listed: its taxable part is not known.
  if (lines.length) totals.taxableCents += Math.min(beforeTax, Math.max(0, ...lines.map(l => l.taxableCents)));
  else if (tax !== 0) totals.taxableKnown = false;
  addPayment(totals, bucketOf(p), amount);
  addHourly(totals, Number(p.createdTime), beforeTax);
  totals.saleCount += 1;
  return true;
}

export function addCloverRefund(totals, r) {
  if (!cloverRefundCounts(r)) return false;
  const tax = cents(r.taxAmount);
  const tip = cents(r.tipAmount);
  const beforeTax = cents(r.amount) - tax - tip;
  totals.refundCents += beforeTax;
  totals.tipCents -= tip;
  const lines = taxLines(r.taxableAmountRates);
  addTax(totals, lines, tax, -1);
  if (lines.length) totals.taxableCents -= Math.min(beforeTax, Math.max(0, ...lines.map(l => l.taxableCents)));
  totals.refundCount += 1;
  return true;
}
