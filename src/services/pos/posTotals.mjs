// One day's totals from a POS, and the register figures the Daily tab keeps.
//
// Every POS parser (Square, Clover, Shopify) adds its sales and refunds to the
// same accumulator, in integer cents, and the register is built from it in one
// place. The rules the app's own arithmetic depends on:
//
//   posVentes    sales before tax, BEFORE discounts and refunds are taken off
//   posDiscounts discounts given
//   posRefunds   refunds paid back that day, before tax
//   posTPS/TVQ   tax collected less tax refunded, as the POS reports it
//
// so that net sales = posVentes - posDiscounts - posRefunds (daySales.mjs) and
// the money collected = net sales + taxes (posTotalCents in registerCash.mjs).
// Taxes are the POS's own amounts. They are never worked out again from a rate.

import { GST_RATE, QST_RATE } from '../../utils/daySales.mjs';
import { posHourOf } from '../../utils/posDay.mjs';

export const PAYMENT_BUCKETS = ['visa', 'mastercard', 'debit', 'amex', 'cash', 'other'];

export function emptyTotals() {
  return {
    grossCents: 0, discountCents: 0, refundCents: 0,
    gstCents: 0, qstCents: 0,
    taxableCents: 0, taxableKnown: true,
    tipCents: 0, deliveryCents: 0,
    payments: { visa: 0, mastercard: 0, debit: 0, amex: 0, cash: 0, other: 0 },
    saleCount: 0, refundCount: 0,
    hourly: {},
  };
}

// Which of the two Quebec taxes a tax line is. The name is tried first
// (GST/TPS, QST/TVQ), then the rate; `rate` is a fraction (0.05, 0.09975).
// Anything else is 'other' and is shared out by splitTaxCents.
export function taxKind(name, rate) {
  const n = String(name || '').toUpperCase();
  if (/\b(GST|TPS)\b/.test(n)) return 'gst';
  if (/\b(QST|TVQ|PST|TVP)\b/.test(n)) return 'qst';
  const r = Number(rate);
  if (Number.isFinite(r)) {
    if (Math.abs(r - GST_RATE) < 0.00005) return 'gst';
    if (Math.abs(r - QST_RATE) < 0.00005) return 'qst';
  }
  return 'other';
}

// A tax amount with no breakdown, shared between GST and QST in the proportion
// of their rates. The two parts always add back to the amount given.
export function splitTaxCents(cents) {
  const c = Math.round(Number(cents) || 0);
  const gst = Math.round(c * GST_RATE / (GST_RATE + QST_RATE));
  return { gst, qst: c - gst };
}

// Adds tax lines [{ name, rate, cents }] to the totals; `sign` is -1 for a
// refund. `totalCents` is the POS's own tax total for the sale: whatever the
// lines do not account for (no lines at all, or a tax under another name) is
// shared out, so the tax kept always equals the tax the POS reported.
export function addTax(totals, lines, totalCents, sign = 1) {
  let gst = 0, qst = 0, other = 0;
  for (const l of (lines || [])) {
    const c = Math.round(Number(l?.cents) || 0);
    const kind = taxKind(l?.name, l?.rate);
    if (kind === 'gst') gst += c; else if (kind === 'qst') qst += c; else other += c;
  }
  const total = Number.isFinite(Number(totalCents)) && totalCents != null ? Math.round(Number(totalCents)) : gst + qst + other;
  const rest = splitTaxCents(total - gst - qst);
  totals.gstCents += sign * (gst + rest.gst);
  totals.qstCents += sign * (qst + rest.qst);
}

// One sale in the hour-by-hour list, on the store's clock.
export function addHourly(totals, when, cents) {
  const hour = posHourOf(when);
  if (hour == null) return;
  const h = totals.hourly[hour] || (totals.hourly[hour] = { cents: 0, transactions: 0 });
  h.cents += cents;
  h.transactions += 1;
}

export function addPayment(totals, bucket, cents) {
  const key = PAYMENT_BUCKETS.includes(bucket) ? bucket : 'other';
  totals.payments[key] += Math.round(Number(cents) || 0);
}

const dollars = (cents) => Math.round(cents) / 100;

// The register the Daily tab receives. `source` is the POS id, `importedAt` an
// ISO time; the raw totals in cents are kept so a figure can be traced back.
export function registerFromTotals(name, totals, { source, importedAt, day } = {}) {
  const t = totals;
  const netCents = t.grossCents - t.discountCents - t.refundCents;
  const taxableCents = t.taxableKnown ? Math.max(0, Math.min(netCents, t.taxableCents)) : netCents;
  const nonTaxableCents = Math.max(0, netCents - taxableCents);
  const payments = {};
  for (const k of PAYMENT_BUCKETS) payments[k] = dollars(t.payments[k]);
  return {
    name,
    grossSales: dollars(t.grossCents), discounts: dollars(t.discountCents), refunds: dollars(t.refundCents),
    netSales: dollars(netCents),
    taxableSales: dollars(taxableCents), nonTaxableSales: dollars(nonTaxableCents),
    posVentes: dollars(t.grossCents), posTPS: dollars(t.gstCents), posTVQ: dollars(t.qstCents),
    payments,
    tips: dollars(t.tipCents),
    deliveryOrders: { doordash: 0, ubereats: 0, skip: 0, other: dollars(t.deliveryCents) },
    posLivraisons: dollars(t.deliveryCents),
    transactionCount: t.saleCount, refundCount: t.refundCount,
    hourlySales: Object.entries(t.hourly)
      .map(([h, d]) => ({ hour: parseInt(h, 10), sales: dollars(d.cents), transactions: d.transactions }))
      .sort((a, b) => a.hour - b.hour),
    importedFrom: source || null, importedAt: importedAt || null, importedDay: day || null,
    raw: {
      grossCents: t.grossCents, discountCents: t.discountCents, refundCents: t.refundCents,
      gstCents: t.gstCents, qstCents: t.qstCents, tipCents: t.tipCents,
      sales: t.saleCount, refunds: t.refundCount,
    },
  };
}

// True when the day holds nothing to import: no sale and no refund.
export const totalsAreEmpty = (t) => !t || (t.saleCount === 0 && t.refundCount === 0);

// Reads every page of a list. `fetchPage(cursor)` returns
// { ok, items, next } where `next` is the cursor of the following page or null.
// A failed page fails the whole import: a day is never imported in part.
export const MAX_POS_PAGES = 200;
export async function fetchAllPages(fetchPage) {
  const items = [];
  let cursor = null;
  for (let page = 0; page < MAX_POS_PAGES; page++) {
    const r = await fetchPage(cursor, page);
    if (!r || r.ok === false) return { ok: false, error: r?.error || 'request_failed', status: r?.status ?? 0 };
    for (const it of (r.items || [])) items.push(it);
    if (!r.next) return { ok: true, items };
    cursor = r.next;
  }
  return { ok: false, error: 'too_many_pages' };
}
