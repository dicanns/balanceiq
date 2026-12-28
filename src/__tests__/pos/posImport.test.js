/**
 * POSIMP: a day of sales read from Square, Clover and Shopify.
 *
 * The replies below are built from each POS's published reply format, not
 * recorded from a live account.
 *
 *   POSIMP-001  the shared totals and the register they become
 *   POSIMP-002  Square orders
 *   POSIMP-003  Clover payments and refunds
 *   POSIMP-004  Shopify orders and refunds
 *   POSIMP-005  every page is read; a failure imports nothing
 *   POSIMP-006  the day is the store's day
 *   POSIMP-007  the drawer and the sales figure agree with the import
 *   POSIMP-008  wiring
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  emptyTotals, taxKind, splitTaxCents, addTax, registerFromTotals, totalsAreEmpty, fetchAllPages, MAX_POS_PAGES,
} from '../../services/pos/posTotals.mjs';
import {
  SQUARE_VERSION, SQUARE_PAGE_SIZE, squareSearchBody, squareLocationGroups, addSquareOrder,
} from '../../services/pos/square.mjs';
import {
  CLOVER_PAGE_SIZE, cloverListPath, cloverNextOffset, addCloverPayment, addCloverRefund,
} from '../../services/pos/clover.mjs';
import {
  SHOPIFY_API_VERSION, shopifySalesPath, shopifyRefundScanPath, shopifyNextUrl, addShopifyOrder, addShopifyRefunds,
} from '../../services/pos/shopify.mjs';
import { fetchPosDay, POS_FETCHERS } from '../../services/pos/fetchDay.mjs';
import { salesForRegister } from '../../utils/daySales.mjs';
import { posTotalCents, registerCashBreakdown } from '../../utils/registerCash.mjs';
import { posDayBounds, posHourOf, posDateOf } from '../../utils/posDay.mjs';

const root = path.resolve(__dirname, '../../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const M = (amount) => ({ amount, currency: 'CAD' });

// A Square order: $100.00 of food, $10.00 off, GST and QST on $90.00, a $5.00 tip.
const squareOrder = (over = {}) => ({
  id: 'o1', state: 'COMPLETED', closed_at: '2026-07-16T03:30:00Z',
  line_items: [{ gross_sales_money: M(10000), total_discount_money: M(1000), total_tax_money: M(1348), total_money: M(10348) }],
  taxes: [{ name: 'GST', percentage: '5', applied_money: M(450) }, { name: 'QST', percentage: '9.975', applied_money: M(898) }],
  total_discount_money: M(1000), total_tax_money: M(1348), total_tip_money: M(500), total_money: M(10848),
  tenders: [{ type: 'CARD', amount_money: M(10848), tip_money: M(500), card_details: { card: { card_brand: 'VISA' } } }],
  ...over,
});
// A Square return order: $20.00 of the sale refunded, with its tax.
const squareReturn = () => ({
  id: 'r1', state: 'COMPLETED', closed_at: '2026-07-15T18:00:00Z', total_money: M(0),
  returns: [{ source_order_id: 'o0', return_taxes: [{ name: 'TPS', percentage: '5', applied_money: M(100) }, { name: 'TVQ', percentage: '9.975', applied_money: M(200) }],
    return_amounts: { total_money: M(2300), tax_money: M(300), discount_money: M(0), tip_money: M(0) } }],
});

const cloverPayment = (over = {}) => ({
  id: 'p1', result: 'SUCCESS', amount: 11498, taxAmount: 1498, tipAmount: 200, createdTime: Date.parse('2026-07-15T16:10:00Z'),
  tender: { labelKey: 'com.clover.tender.credit_card' }, cardTransaction: { cardType: 'MC' },
  taxRates: { elements: [
    { name: 'Federal', rate: 500000, taxableAmount: 10000, taxAmount: 500 },
    { name: 'Provincial', rate: 997500, taxableAmount: 10000, taxAmount: 998 },
  ] },
  ...over,
});

const shopifyOrder = (over = {}) => ({
  id: 1, source_name: 'pos', financial_status: 'paid', cancelled_at: null, created_at: '2026-07-15T14:05:00-04:00',
  taxes_included: false, subtotal_price: '90.00', total_discounts: '10.00', total_tax: '13.48', total_tip_received: '5.00',
  tax_lines: [{ title: 'GST', rate: 0.05, price: '4.50' }, { title: 'QST', rate: 0.09975, price: '8.98' }],
  line_items: [{ price: '100.00', quantity: 1, taxable: true, discount_allocations: [{ amount: '10.00' }] }],
  payment_gateway_names: ['cash'], refunds: [],
  ...over,
});

describe('POSIMP-001 shared totals', () => {
  it('a tax is told by its name, then by its rate', () => {
    expect(taxKind('GST', null)).toBe('gst');
    expect(taxKind('TPS 5%', null)).toBe('gst');
    expect(taxKind('TVQ', null)).toBe('qst');
    expect(taxKind('Quebec QST', null)).toBe('qst');
    expect(taxKind('Federal', 0.05)).toBe('gst');
    expect(taxKind('Provincial', 0.09975)).toBe('qst');
    expect(taxKind('Tax', 0.13)).toBe('other');
    expect(taxKind('', null)).toBe('other');
  });

  it('a tax with no breakdown is shared by the rates and adds back to the cent', () => {
    for (const c of [0, 1, 2, 1498, 1499, 99999, -1498]) {
      const { gst, qst } = splitTaxCents(c);
      expect(gst + qst).toBe(c);
    }
    expect(splitTaxCents(1498)).toEqual({ gst: 500, qst: 998 });
  });

  it('the tax kept always equals the tax the POS reported', () => {
    const t = emptyTotals();
    addTax(t, [{ name: 'GST', cents: 450 }, { name: 'Eco fee', cents: 30 }], 1378);
    expect(t.gstCents + t.qstCents).toBe(1378);
    expect(t.gstCents).toBeGreaterThanOrEqual(450);
    addTax(t, [], 300, -1);
    expect(t.gstCents + t.qstCents).toBe(1078);
  });

  it('the register keeps gross sales, with discounts and refunds beside it', () => {
    const t = emptyTotals();
    Object.assign(t, { grossCents: 100000, discountCents: 3000, refundCents: 2000, gstCents: 4750, qstCents: 9476, taxableCents: 95000, tipCents: 1200, saleCount: 40, refundCount: 1 });
    const r = registerFromTotals('Front', t, { source: 'square', importedAt: '2026-07-16T12:00:00.000Z', day: '2026-07-15' });
    expect(r).toMatchObject({
      name: 'Front', posVentes: 1000, grossSales: 1000, discounts: 30, refunds: 20, netSales: 950,
      posTPS: 47.5, posTVQ: 94.76, taxableSales: 950, nonTaxableSales: 0, tips: 12,
      transactionCount: 40, refundCount: 1, importedFrom: 'square', importedAt: '2026-07-16T12:00:00.000Z',
    });
    expect(r.raw).toMatchObject({ grossCents: 100000, sales: 40, refunds: 1 });
    expect(totalsAreEmpty(t)).toBe(false);
    expect(totalsAreEmpty(emptyTotals())).toBe(true);
  });
});

describe('POSIMP-002 Square', () => {
  it('the search asks for completed orders closed that day, sorted on the same field', () => {
    const b = squareSearchBody(['L1'], { begin: 'A', end: 'B' }, 'CUR');
    expect(b).toMatchObject({ location_ids: ['L1'], limit: SQUARE_PAGE_SIZE, cursor: 'CUR' });
    expect(b.query.filter.state_filter.states).toEqual(['COMPLETED']);
    expect(b.query.filter.date_time_filter.closed_at).toEqual({ start_at: 'A', end_at: 'B' });
    expect(b.query.sort.sort_field).toBe('CLOSED_AT');
    expect(squareSearchBody(['L1'], { begin: 'A', end: 'B' })).not.toHaveProperty('cursor');
    expect(squareLocationGroups(Array.from({ length: 23 }, (_, i) => `L${i}`)).map(g => g.length)).toEqual([10, 10, 3]);
  });

  it('sales are before tax and before the discount; the tip is not a sale; taxes are Square own', () => {
    const t = emptyTotals();
    addSquareOrder(t, squareOrder());
    expect(t).toMatchObject({ grossCents: 10000, discountCents: 1000, gstCents: 450, qstCents: 898, tipCents: 500, taxableCents: 9000, saleCount: 1 });
    // The card took $108.48 with the tip; the payment kept is without it.
    expect(t.payments.visa).toBe(10348);
    expect(t.hourly[23]).toEqual({ cents: 9000, transactions: 1 });
  });

  it('a return order takes the refund and its tax back off, on its own day', () => {
    const t = emptyTotals();
    addSquareOrder(t, squareOrder());
    addSquareOrder(t, squareReturn());
    expect(t).toMatchObject({ refundCents: 2000, gstCents: 350, qstCents: 698, saleCount: 1, refundCount: 1 });
    const r = registerFromTotals('Sq', t);
    expect(r.netSales).toBe(70);
  });

  it('an order that is not completed is left out; cash, debit and delivery are recognised', () => {
    const t = emptyTotals();
    expect(addSquareOrder(t, squareOrder({ state: 'OPEN' }))).toBe(false);
    addSquareOrder(t, squareOrder({ total_tip_money: M(0), total_money: M(10348), tenders: [{ type: 'CASH', amount_money: M(10348) }] }));
    addSquareOrder(t, squareOrder({ total_tip_money: M(0), total_money: M(10348), tenders: [{ type: 'CARD', amount_money: M(10348), card_details: { card: { card_brand: 'INTERAC' } } }] }));
    addSquareOrder(t, squareOrder({ total_tip_money: M(0), total_money: M(10348), tenders: [{ type: 'OTHER', amount_money: M(10348) }], source: { name: 'DoorDash' } }));
    expect(t.saleCount).toBe(3);
    expect(t.payments).toMatchObject({ cash: 10348, debit: 10348, other: 10348 });
    expect(t.deliveryCents).toBe(10348);
  });

  it('a line with no tax is the non-taxable part', () => {
    const t = emptyTotals();
    addSquareOrder(t, squareOrder({
      line_items: [
        { gross_sales_money: M(10000), total_discount_money: M(0), total_tax_money: M(1498) },
        { gross_sales_money: M(2500), total_discount_money: M(0), total_tax_money: M(0) },
      ],
      taxes: [{ name: 'GST', percentage: '5', applied_money: M(500) }, { name: 'QST', percentage: '9.975', applied_money: M(998) }],
      total_discount_money: M(0), total_tax_money: M(1498), total_tip_money: M(0), total_money: M(13998), tenders: [],
    }));
    const r = registerFromTotals('Sq', t);
    expect(r).toMatchObject({ posVentes: 125, taxableSales: 100, nonTaxableSales: 25, posTPS: 5, posTVQ: 9.98 });
  });
});

describe('POSIMP-003 Clover', () => {
  it('the list is asked with both ends of the day, joined as two filters', () => {
    const p = cloverListPath('M1', 'payments', { beginMs: 100, endMs: 200 }, 1000);
    expect(p.startsWith('/v3/merchants/M1/payments?')).toBe(true);
    expect((p.match(/filter=/g) || []).length).toBe(2);
    expect(decodeURIComponent(p)).toContain('filter=createdTime>=100');
    expect(decodeURIComponent(p)).toContain('filter=createdTime<=200');
    expect(p).toContain(`limit=${CLOVER_PAGE_SIZE}`);
    expect(p).toContain('offset=1000');
    expect(decodeURIComponent(p)).toContain('expand=tender,cardTransaction,taxRates');
    expect(cloverListPath('M1', 'refunds', { beginMs: 1, endMs: 2 })).not.toContain('expand=');
  });

  it('a full page means there is another; a short one is the last', () => {
    expect(cloverNextOffset(new Array(CLOVER_PAGE_SIZE), 0)).toBe(CLOVER_PAGE_SIZE);
    expect(cloverNextOffset(new Array(12), 2000)).toBe(null);
    expect(cloverNextOffset([], 0)).toBe(null);
  });

  it('the amount paid holds the tax and not the tip; the rate tells GST from QST', () => {
    const t = emptyTotals();
    addCloverPayment(t, cloverPayment());
    expect(t).toMatchObject({ grossCents: 10000, discountCents: 0, gstCents: 500, qstCents: 998, tipCents: 200, taxableCents: 10000, saleCount: 1 });
    expect(t.payments.mastercard).toBe(11498);
  });

  it('a payment that failed or was voided is not a sale', () => {
    const t = emptyTotals();
    expect(addCloverPayment(t, cloverPayment({ result: 'FAIL' }))).toBe(false);
    expect(addCloverPayment(t, cloverPayment({ voided: true }))).toBe(false);
    expect(addCloverPayment(t, cloverPayment({ result: 'AUTH' }))).toBe(false);
    expect(t.saleCount).toBe(0);
  });

  it('with no rates listed the tax is still the tax Clover gave', () => {
    const t = emptyTotals();
    addCloverPayment(t, cloverPayment({ taxRates: undefined, tender: { labelKey: 'com.clover.tender.cash' }, cardTransaction: undefined }));
    expect(t.gstCents + t.qstCents).toBe(1498);
    expect(t.payments.cash).toBe(11498);
    expect(t.taxableKnown).toBe(false);
    expect(registerFromTotals('C', t).nonTaxableSales).toBe(0);
  });

  it('a refund comes off with its tax and its tip', () => {
    const t = emptyTotals();
    addCloverPayment(t, cloverPayment());
    addCloverRefund(t, { amount: 5949, taxAmount: 749, tipAmount: 200, status: 'SUCCESS', taxableAmountRates: { elements: [
      { name: 'Federal', rate: 500000, taxableAmount: 5000, taxAmount: 250 },
      { name: 'Provincial', rate: 997500, taxableAmount: 5000, taxAmount: 499 },
    ] } });
    expect(addCloverRefund(t, { amount: 100, status: 'FAIL' })).toBe(false);
    expect(t).toMatchObject({ refundCents: 5000, gstCents: 250, qstCents: 499, tipCents: 0, refundCount: 1 });
    expect(registerFromTotals('C', t)).toMatchObject({ posVentes: 100, refunds: 50, netSales: 50, posTPS: 2.5, posTVQ: 4.99 });
  });
});

describe('POSIMP-004 Shopify', () => {
  it('asks for the day by creation time on a current version, and for no retired one', () => {
    const p = shopifySalesPath({ begin: 'A', end: 'B' });
    expect(p.startsWith(`/admin/api/${SHOPIFY_API_VERSION}/orders.json?`)).toBe(true);
    expect(SHOPIFY_API_VERSION >= '2026-01').toBe(true);
    const q = new URLSearchParams(p.split('?')[1]);
    expect(q.get('status')).toBe('any');
    expect(q.get('created_at_min')).toBe('A');
    expect(q.get('created_at_max')).toBe('B');
    expect(q.get('limit')).toBe('250');
    // Not documented filters: checked on the reply instead.
    expect(q.has('source_name')).toBe(false);
    expect(q.has('financial_status')).toBe(false);
    const scan = new URLSearchParams(shopifyRefundScanPath({ begin: 'A' }).split('?')[1]);
    expect(scan.get('updated_at_min')).toBe('A');
    expect(scan.get('created_at_max')).toBe('A');
  });

  it('the subtotal is already after discounts: the discount is taken off once', () => {
    const t = emptyTotals();
    addShopifyOrder(t, shopifyOrder());
    expect(t).toMatchObject({ grossCents: 10000, discountCents: 1000, gstCents: 450, qstCents: 898, tipCents: 500, taxableCents: 9000, saleCount: 1 });
    const r = registerFromTotals('Shop', t);
    expect(r).toMatchObject({ posVentes: 100, discounts: 10, netSales: 90 });
    // Before the fix the register held 90 as sales AND 10 as a discount: net sales of 80.
    expect(salesForRegister({ posVentes: r.posVentes, posTPS: r.posTPS, posTVQ: r.posTVQ, posDiscounts: r.discounts, posRefunds: r.refunds }).net).toBe(9000);
    expect(t.payments.cash).toBe(10348);
  });

  it('only paid point-of-sale orders count', () => {
    const t = emptyTotals();
    expect(addShopifyOrder(t, shopifyOrder({ source_name: 'web' }))).toBe(false);
    expect(addShopifyOrder(t, shopifyOrder({ financial_status: 'pending' }))).toBe(false);
    expect(addShopifyOrder(t, shopifyOrder({ financial_status: 'voided' }))).toBe(false);
    expect(addShopifyOrder(t, shopifyOrder({ financial_status: 'partially_refunded' }))).toBe(true);
    expect(t.saleCount).toBe(1);
  });

  it('a line that is not taxable is the non-taxable part, after its own discount', () => {
    const t = emptyTotals();
    addShopifyOrder(t, shopifyOrder({
      subtotal_price: '120.00', total_discounts: '5.00', total_tax: '14.98',
      tax_lines: [{ title: 'GST', rate: 0.05, price: '5.00' }, { title: 'QST', rate: 0.09975, price: '9.98' }],
      line_items: [
        { price: '100.00', quantity: 1, taxable: true },
        { price: '12.50', quantity: 2, taxable: false, discount_allocations: [{ amount: '5.00' }] },
      ],
    }));
    expect(registerFromTotals('Shop', t)).toMatchObject({ posVentes: 125, discounts: 5, netSales: 120, taxableSales: 100, nonTaxableSales: 20 });
  });

  it('a refund counts on the day it was made, whichever day the sale was', () => {
    const older = shopifyOrder({ id: 9, created_at: '2026-07-10T12:00:00-04:00', refunds: [
      { created_at: '2026-07-15T23:40:00-04:00', refund_line_items: [{ subtotal: '20.00', total_tax: '3.00' }] },
      { created_at: '2026-07-12T10:00:00-04:00', refund_line_items: [{ subtotal: '50.00', total_tax: '7.49' }] },
    ] });
    const t = emptyTotals();
    expect(addShopifyRefunds(t, older, '2026-07-15')).toBe(1);
    expect(t).toMatchObject({ refundCents: 2000, refundCount: 1, saleCount: 0 });
    expect(t.gstCents + t.qstCents).toBe(-300);
    expect(addShopifyRefunds(emptyTotals(), { ...older, source_name: 'web' }, '2026-07-15')).toBe(0);
  });

  it('a refund of an amount with no items takes the tax out at the Quebec rates', () => {
    const t = emptyTotals();
    addShopifyRefunds(t, shopifyOrder({ refunds: [{ created_at: '2026-07-15T12:00:00-04:00', refund_line_items: [], transactions: [{ kind: 'refund', status: 'success', amount: '114.98' }] }] }), '2026-07-15');
    expect(t.refundCents).toBe(10000);
    expect(t.gstCents + t.qstCents).toBe(-1498);
  });

  it('the next page is followed only on the same shop and the same list', () => {
    const shop = 'demo.myshopify.com';
    const next = `https://${shop}/admin/api/${SHOPIFY_API_VERSION}/orders.json?limit=250&page_info=abc`;
    expect(shopifyNextUrl(`<https://${shop}/admin/api/${SHOPIFY_API_VERSION}/orders.json?page_info=prev>; rel="previous", <${next}>; rel="next"`, shop)).toBe(next);
    expect(shopifyNextUrl([`<${next}>; rel="next"`], shop)).toBe(next);
    expect(shopifyNextUrl(`<${next}>; rel="previous"`, shop)).toBe(null);
    expect(shopifyNextUrl('<https://evil.example/admin/api/2026-10/orders.json?page_info=x>; rel="next"', shop)).toBe(null);
    expect(shopifyNextUrl(`<http://${shop}/admin/api/2026-10/orders.json?page_info=x>; rel="next"`, shop)).toBe(null);
    expect(shopifyNextUrl(`<https://${shop}/admin/api/2026-10/customers.json?page_info=x>; rel="next"`, shop)).toBe(null);
    expect(shopifyNextUrl(undefined, shop)).toBe(null);
  });
});

describe('POSIMP-005 every page, or nothing', () => {
  const cred = { accessToken: 'test-token', merchantId: 'M1', merchantName: 'Resto', locations: [{ id: 'L1', name: 'Front' }], shopDomain: 'demo.myshopify.com' };
  const now = new Date('2026-07-16T12:00:00Z');

  it('Square: 450 orders over three pages import whole', async () => {
    const orders = Array.from({ length: 450 }, (_, i) => squareOrder({ id: `o${i}` }));
    const calls = [];
    const request = async ({ method, url, headers, data }) => {
      calls.push({ method, url, headers });
      const body = JSON.parse(data);
      const start = body.cursor ? Number(body.cursor) : 0;
      const page = orders.slice(start, start + 200);
      return { status: 200, headers: {}, body: { orders: page, ...(start + 200 < orders.length ? { cursor: String(start + 200) } : {}) } };
    };
    const r = await fetchPosDay({ posType: 'square', cred, dateStr: '2026-07-15', request, baseUrl: 'https://connect.squareup.com', now });
    expect(calls).toHaveLength(3);
    expect(calls.every(c => c.method === 'POST' && c.url === 'https://connect.squareup.com/v2/orders/search' && c.headers['Square-Version'] === SQUARE_VERSION)).toBe(true);
    expect(r.registers).toHaveLength(1);
    expect(r.registers[0]).toMatchObject({ name: 'Front', transactionCount: 450, posVentes: 45000, discounts: 4500, posTPS: 2025, posTVQ: 4041, tips: 2250, importedFrom: 'square', importedAt: now.toISOString() });
  });

  it('Square: with no saved location the account locations are read first', async () => {
    const request = async ({ url }) => url.endsWith('/v2/locations')
      ? { status: 200, headers: {}, body: { locations: [{ id: 'LA', name: 'A' }, { id: 'LB', name: 'B' }] } }
      : { status: 200, headers: {}, body: { orders: [squareOrder()] } };
    const r = await fetchPosDay({ posType: 'square', cred: { accessToken: 'test-token' }, dateStr: '2026-07-15', request, baseUrl: 'https://x', now });
    expect(r.registers.map(x => x.name)).toEqual(['A', 'B']);
  });

  it('Clover: 1,250 payments over two pages, and the refunds, import whole', async () => {
    const payments = Array.from({ length: 1250 }, (_, i) => cloverPayment({ id: `p${i}` }));
    const urls = [];
    const request = async ({ url }) => {
      urls.push(url);
      const offset = Number(new URL(url).searchParams.get('offset'));
      if (url.includes('/payments?')) return { status: 200, headers: {}, body: { elements: payments.slice(offset, offset + 1000) } };
      return { status: 200, headers: {}, body: { elements: [{ amount: 1150, taxAmount: 150, status: 'SUCCESS' }] } };
    };
    const r = await fetchPosDay({ posType: 'clover', cred, dateStr: '2026-07-15', request, baseUrl: 'https://api.clover.com', now });
    expect(urls.filter(u => u.includes('/payments?'))).toHaveLength(2);
    expect(urls.filter(u => u.includes('/refunds?'))).toHaveLength(1);
    expect(r.registers[0]).toMatchObject({ transactionCount: 1250, refundCount: 1, posVentes: 125000, refunds: 10, netSales: 124990 });
  });

  it('Shopify: pages are followed by the Link header, and older orders are read for refunds', async () => {
    const shop = 'demo.myshopify.com';
    const p2 = `https://${shop}/admin/api/${SHOPIFY_API_VERSION}/orders.json?limit=250&page_info=two`;
    const seen = [];
    const request = async ({ url, headers }) => {
      seen.push(url);
      expect(headers['X-Shopify-Access-Token']).toBe('test-token');
      if (url === p2) return { status: 200, headers: {}, body: { orders: [shopifyOrder({ id: 2 }), shopifyOrder({ id: 3, source_name: 'web' })] } };
      if (url.includes('updated_at_min')) return { status: 200, headers: {}, body: { orders: [shopifyOrder({ id: 99, created_at: '2026-07-01T12:00:00-04:00', refunds: [{ created_at: '2026-07-15T10:00:00-04:00', refund_line_items: [{ subtotal: '20.00', total_tax: '3.00' }] }] })] } };
      return { status: 200, headers: { link: [`<${p2}>; rel="next"`] }, body: { orders: [shopifyOrder({ id: 1 })] } };
    };
    const r = await fetchPosDay({ posType: 'shopify', cred, dateStr: '2026-07-15', request, shop, now });
    expect(seen).toHaveLength(3);
    expect(r.registers[0]).toMatchObject({ transactionCount: 2, refundCount: 1, posVentes: 200, discounts: 20, refunds: 20, netSales: 160 });
  });

  it('a page that fails imports nothing and says why', async () => {
    let n = 0;
    const flaky = async () => (++n === 1 ? { status: 200, headers: {}, body: { orders: [squareOrder()], cursor: 'next' } } : { status: 500, headers: {}, body: {} });
    expect(await fetchPosDay({ posType: 'square', cred, dateStr: '2026-07-15', request: flaky, baseUrl: 'https://x', now })).toEqual({ error: 'pos_request_failed', status: 500 });
    const denied = async () => ({ status: 401, headers: {}, body: {} });
    for (const posType of POS_FETCHERS) {
      const r = await fetchPosDay({ posType, cred, dateStr: '2026-07-15', request: denied, baseUrl: 'https://x', shop: 'demo.myshopify.com', now });
      expect(r, posType).toEqual({ error: 'pos_auth_failed', status: 401 });
    }
    const dead = async () => ({ status: 0, body: {} });
    expect((await fetchPosDay({ posType: 'clover', cred, dateStr: '2026-07-15', request: dead, baseUrl: 'https://x', now })).error).toBe('pos_request_failed');
    const thrower = async () => { throw new Error('https://secret.example/?token=abc'); };
    expect(await fetchPosDay({ posType: 'clover', cred, dateStr: '2026-07-15', request: thrower, baseUrl: 'https://x', now })).toEqual({ error: 'pos_request_failed' });
  });

  it('refuses what it cannot read', async () => {
    const ok = async () => ({ status: 200, headers: {}, body: {} });
    expect((await fetchPosDay({ posType: 'square', cred: {}, dateStr: '2026-07-15', request: ok })).error).toBe('pos_not_connected');
    expect((await fetchPosDay({ posType: 'maitred', cred, dateStr: '2026-07-15', request: ok })).error).toBe('pos_unknown');
    expect((await fetchPosDay({ posType: 'clover', cred: { accessToken: 't' }, dateStr: '2026-07-15', request: ok })).error).toBe('pos_no_location');
    expect((await fetchPosDay({ posType: 'shopify', cred, dateStr: '2026-07-15', request: ok, shop: null })).error).toBe('pos_no_location');
  });

  it('a list that never ends is stopped', async () => {
    const r = await fetchAllPages(async () => ({ ok: true, items: [1], next: 'again' }));
    expect(r).toEqual({ ok: false, error: 'too_many_pages' });
    let calls = 0;
    await fetchAllPages(async () => { calls++; return { ok: true, items: [], next: 'again' }; });
    expect(calls).toBe(MAX_POS_PAGES);
  });
});

describe('POSIMP-006 the store day', () => {
  it('a sale at 23:30 on July 15 is inside July 15, in summer and in winter', () => {
    const july = posDayBounds('2026-07-15');
    const sale = Date.parse('2026-07-15T23:30:00-04:00');
    expect(sale >= july.beginMs && sale <= july.endLastMs).toBe(true);
    expect(posDateOf('2026-07-16T03:30:00Z')).toBe('2026-07-15');
    expect(posHourOf('2026-07-16T03:30:00Z')).toBe(23);
    const jan = posDayBounds('2026-01-15');
    expect(jan.begin.endsWith('-05:00')).toBe(true);
    expect(july.begin.endsWith('-04:00')).toBe(true);
  });

  it('the last second of the day is in the range asked', async () => {
    const d = posDayBounds('2026-07-15');
    expect(d.endLast).toBe('2026-07-15T23:59:59.999-04:00');
    expect(d.endLastMs).toBe(Date.parse(d.endLast));
    let asked;
    const request = async ({ data }) => { asked = JSON.parse(data); return { status: 200, headers: {}, body: { orders: [] } }; };
    await fetchPosDay({ posType: 'square', cred: { accessToken: 't', locations: [{ id: 'L1' }] }, dateStr: '2026-07-15', request, baseUrl: 'https://x' });
    expect(asked.query.filter.date_time_filter.closed_at).toEqual({ start_at: '2026-07-15T00:00:00-04:00', end_at: '2026-07-15T23:59:59.999-04:00' });
  });
});

describe('POSIMP-007 the import and the rest of the app agree', () => {
  it('net sales and the money collected come out of the register as the POS had them', () => {
    const t = emptyTotals();
    addSquareOrder(t, squareOrder());
    addSquareOrder(t, squareReturn());
    const r = registerFromTotals('Sq', t);
    const cash = { posVentes: r.posVentes, posTPS: r.posTPS, posTVQ: r.posTVQ, posDiscounts: r.discounts, posRefunds: r.refunds };
    // Sold $100.00, $10.00 off, $20.00 refunded: $70.00 of net sales.
    expect(salesForRegister(cash)).toMatchObject({ net: 7000, gst: 350, qst: 698 });
    // Collected: $103.48 charged (tip aside) less $23.00 paid back.
    expect(posTotalCents(cash)).toBe(10348 - 2300);
    expect(salesForRegister(cash).total).toBe(posTotalCents(cash));
  });

  it('a discount no longer shows as cash missing from the drawer', () => {
    // $100.00 rung, $10.00 off, taxes on $90.00, all paid in cash, $200.00 float.
    const cash = { posVentes: 100, posDiscounts: 10, posTPS: 4.5, posTVQ: 8.98, interac: 0, float: 200, finalCash: 303.48 };
    const d = registerCashBreakdown(cash, 200);
    expect(d.expectedCash).toBe(303.48);
    expect(d.cashVariance).toBe(0);
  });

  it('without a discount or a refund nothing changes', () => {
    const cash = { posVentes: 750, posTPS: 37.5, posTVQ: 74.81 };
    expect(posTotalCents(cash)).toBe(86231);
  });
});

describe('POSIMP-008 wiring', () => {
  const MAIN = read('main.js');
  const APP = read('src/App.jsx');
  const TR = read('src/i18n/translations.js');

  it('the main process holds no reading of its own, and no old version date', () => {
    expect(MAIN).not.toMatch(/amount_money|subtotal_price|o\.taxAmount|\/v2\/payments/);
    expect(MAIN).not.toMatch(/2024-02-28|2024-01/);
    expect(MAIN).toMatch(/request: netRequest/);
    // The reply of a POS is never written to the log.
    const handler = MAIN.slice(MAIN.indexOf("ipcMain.handle('pos:fetchDailySales'"), MAIN.indexOf('DELIVERY PAYOUT WATCHER'));
    expect(handler).not.toMatch(/result\.registers|JSON\.stringify/);
  });

  it('the second copy of the parsers is gone', () => {
    for (const f of ['square.js', 'clover.js', 'shopify.js', 'posInterface.js']) {
      expect(fs.existsSync(path.join(root, 'src/services/pos', f)), f).toBe(false);
    }
  });

  it('no file adds the register sales and taxes on its own any more', () => {
    for (const f of ['src/App.jsx', 'src/services/registerVariance.js', 'src/services/flashReport.js', 'src/components/RegisterCloseCard.jsx']) {
      const src = read(f);
      expect(src, f).not.toMatch(/posVentes\s*(\|\||\?\?)\s*0\)\s*\+\s*\(\s*(c|cash)\??\.posTPS/);
      expect(src, f).toMatch(/posTotal(Of|Cents)\(/);
    }
  });

  it('the screen keeps where the figures came from, fills the shift on screen and names every error', () => {
    expect(APP).toMatch(/posImportedFrom:s\.importedFrom,posImportedAt:s\.importedAt,posImportRaw:s\.raw/);
    expect(APP).toMatch(/byShift\?updShiftCash\(selectedDate,currentShiftKey,i,c\):updCash\(selectedDate,i,c\)/);
    expect(APP).toMatch(/T\.posImportErrors\?\.\[result\.error\]/);
    for (const key of ['posImportedDetail', 'posShiftWholeDay', 'posImportErrors']) {
      expect((TR.match(new RegExp(`\\n\\s+${key}:`, 'g')) || []).length, key).toBe(2);
    }
    for (const code of ['pos_not_connected', 'pos_auth_failed', 'pos_request_failed', 'pos_too_many_pages', 'pos_no_location', 'pos_unknown']) {
      expect((TR.match(new RegExp(`\\n\\s+${code}:`, 'g')) || []).length, code).toBe(2);
    }
    expect(TR).toMatch(/Importé de \$\{pos\} le \$\{date\}\./);
    expect(TR).toMatch(/Imported from \$\{pos\} on \$\{date\}\./);
  });

  it('the franchise screens read sales from the one calculation', () => {
    expect(APP).toMatch(/const vn=salesForDayDollars\(day\)\.net;/);
    expect(APP).toMatch(/reduce\(\(sum,\[,v\]\)=>sum\+salesForDayDollars\(v\)\.net,0\)/);
    expect(APP).not.toMatch(/day\.caisses/);
  });
});
