/**
 * TAXL: a GST/QST return that ties to the ledger.
 *   TAXL-001  where the figures come from: the books before the start date, the ledger from it
 *   TAXL-002  what the books hold and the ledger does not is left off the return, and said
 *   TAXL-003  the return against the ledger, line by line
 *   TAXL-004  instalments and rebates
 *   TAXL-005  filing closes the period to "Net sales tax payable"
 *   TAXL-006  a change in a filed period goes on the next return, once
 *   TAXL-007  a difference reported another way is no longer offered
 *   TAXL-008  the database keeps what was filed
 *   TAXL-009  wiring and wording in both languages
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';
import { buildAccountingDb } from '../helpers/testSchema.js';
import {
  savedFiguresFrom, returnBoxes, filingEntryLines, ownFigures, outstandingOf, figuresNet,
  TAX_FORMULA, TAX_BASIS, TAX_FILING_SOURCE, TAX_ACCOUNTS,
} from '../../../utils/taxPeriod.mjs';

const require = createRequire(import.meta.url);
const {
  taxPeriodCompute, taxPeriodSave, taxPeriodMarkFiled, taxPeriodSettleDifference, taxPeriodList,
  glDraftEntry, glPostEntry, glReverseEntry, bankTransactionCategorize,
  ledgerSalesStartSet, dailyClosePost,
} = require('../../../db/database.js');
const { MIGRATIONS, ensureTaxAccounts } = require('../../../db/migrations.js');
const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../../../', rel), 'utf8');

let db;
beforeEach(() => { db = buildAccountingDb(); });
afterEach(() => { db?.close(); db = null; });

const acc = (n) => db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(n);
const keyed = (k) => db.prepare(`SELECT * FROM chart_of_accounts WHERE system_key=?`).get(k);
const balance = (id, asOf = '2099-12-31') => db.prepare(
  `SELECT COALESCE(SUM(jl.credit_cents - jl.debit_cents), 0) AS net FROM journal_lines jl
   JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
   WHERE jl.account_id=? AND je.entry_date <= ?`).get(id, asOf).net;

function post(date, source_type, source_id, lines) {
  const { entryId } = glDraftEntry({
    entry_date: date, description: source_type, source_type, source_id,
    lines: lines.map(([n, debit, credit]) => ({ account_id: acc(n).id, debit_cents: debit, credit_cents: credit })),
  }, db);
  glPostEntry(entryId, db);
  return entryId;
}
// A $100 invoice with $5.00 GST and $9.98 QST.
const postInvoice = (date, id = `F-${date}`) => post(date, 'invoice', id, [['1100', 11498, 0], ['4000', 0, 10000], ['2100', 0, 500], ['2110', 0, 998]]);
// A $200 supplier bill with $10.00 GST and $19.95 QST.
const postBill = (date, id = `B-${date}`) => post(date, 'supplier_bill', id, [['5000', 20000, 0], ['1400', 1000, 0], ['1410', 1995, 0], ['2010', 0, 22995]]);

const setDays = (days) => db.prepare(`INSERT OR REPLACE INTO kv_store (key, value) VALUES ('dicann-v7', ?)`).run(JSON.stringify(days));
// A day rung at `net` before tax, taxes as the POS gave them.
const posDay = (net) => ({ cashes: [{ posVentes: net, posTPS: Math.round(net * 5) / 100, posTVQ: Math.round(net * 9.975) / 100 }] });
const setPl = (month, data) => db.prepare(`INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)`).run(`dicann-pl-${month}`, JSON.stringify(data));

let bankId = null;
function bankLine(date, amount, accountNumber, tax = null) {
  if (!bankId) {
    bankId = db.prepare(
      `INSERT INTO bank_accounts (name, account_type, coa_account_id, opening_balance, opening_date) VALUES ('Chequing','chequing',?,0,'2026-01-01')`
    ).run(acc('1010').id).lastInsertRowid;
  }
  const tx = db.prepare(
    `INSERT INTO bank_transactions (bank_account_id, transaction_date, description, amount) VALUES (?,?,?,?)`
  ).run(bankId, date, 'LINE', amount).lastInsertRowid;
  bankTransactionCategorize(tx, acc(accountNumber).id, null, tax, db);
  return tx;
}
beforeEach(() => { bankId = null; });

const compute = (a, b, opts = {}) => taxPeriodCompute(a, b, db, { log: false, ...opts });
const save = (a, b, extra = {}) => {
  const c = compute(a, b, { adjustFrom: extra.adjustFrom ?? null });
  return taxPeriodSave({ periodType: 'quarterly', periodStart: a, periodEnd: b, ...savedFiguresFrom(c), ...extra }, db);
};
const cents = (v) => Math.round(v * 100);

describe('TAXL-001 where the figures come from', () => {
  it('reads the books while no start date is set, as before', () => {
    setDays({ '2026-07-10': posDay(1000) });
    postInvoice('2026-08-05');
    const c = compute('2026-07', '2026-09');
    expect(c.basis).toBe(TAX_BASIS.BOOKS);
    expect(c.ledgerStart).toBeNull();
    expect(cents(c.tpsCollectedFromRegister)).toBe(5000);
    expect(cents(c.tpsCollected)).toBe(5500);
    expect(c.notInLedger).toEqual([]);
    expect(ownFigures(c).accounts).toBeNull();
  });

  it('reads a closed day from the ledger once the start date is passed', () => {
    setDays({ '2026-07-10': posDay(1000) });
    ledgerSalesStartSet('2026-07-01', db);
    // The day holds sales in the Daily tab and is not posted: it is not on the return.
    let c = compute('2026-07', '2026-09');
    expect(c.basis).toBe(TAX_BASIS.LEDGER);
    expect(cents(c.tpsCollectedFromRegister)).toBe(0);
    expect(c.notInLedger).toEqual([{ type: 'closes', gstCents: 5000, qstCents: 9975, days: 1 }]);

    expect(dailyClosePost('2026-07-10', db).ok).toBe(true);
    c = compute('2026-07', '2026-09');
    expect(cents(c.tpsCollectedFromRegister)).toBe(5000);
    expect(cents(c.tvqCollectedFromRegister)).toBe(9975);
    expect(cents(c.plRevenue)).toBe(100000);
    expect(c.notInLedger).toEqual([]);
    expect(ownFigures(c).accounts).toEqual({ gstPayable: 5000, qstPayable: 9975, gstItc: 0, qstItr: 0 });
  });

  it('a day changed after it was posted counts for what the ledger holds, and is flagged', () => {
    setDays({ '2026-07-10': posDay(1000) });
    ledgerSalesStartSet('2026-07-01', db);
    dailyClosePost('2026-07-10', db);
    setDays({ '2026-07-10': posDay(1200) });
    const c = compute('2026-07', '2026-09');
    expect(cents(c.tpsCollectedFromRegister)).toBe(5000);
    expect(c.notInLedger[0]).toMatchObject({ type: 'closes', gstCents: 1000, days: 0 });
  });

  it('a period that holds the start date reads each side for its own days', () => {
    setDays({ '2026-07-10': posDay(1000), '2026-08-20': posDay(400) });
    ledgerSalesStartSet('2026-08-01', db);
    dailyClosePost('2026-08-20', db);
    const c = compute('2026-07', '2026-09');
    expect(c.basis).toBe(TAX_BASIS.MIXED);
    expect(cents(c.tpsCollectedFromRegister)).toBe(5000 + 2000);
    expect(cents(c.plRevenue)).toBe(140000);
    expect(ownFigures(c).accounts).toBeNull();
    // July is not counted a second time from the ledger side, nor August from the books.
    expect(compute('2026-08', '2026-09').basis).toBe(TAX_BASIS.LEDGER);
    expect(cents(compute('2026-08', '2026-09').tpsCollectedFromRegister)).toBe(2000);
    expect(compute('2026-04', '2026-06').basis).toBe(TAX_BASIS.BOOKS);
  });

  it('a revenue typed over a month no longer counts once the closes are in the ledger', () => {
    setPl('2026-07', { _revenueOverride: 5000 });
    expect(cents(compute('2026-07', '2026-09').tpsCollectedFromRegister)).toBe(25000);
    ledgerSalesStartSet('2026-07-01', db);
    const c = compute('2026-07', '2026-09');
    expect(cents(c.tpsCollectedFromRegister)).toBe(0);
    expect(c.notInLedger[0]).toMatchObject({ type: 'closes', gstCents: 25000 });
  });
});

describe('TAXL-002 what is not in the ledger', () => {
  it('a bill typed in the monthly P&L is on a books return and off a ledger one, with its amount', () => {
    setPl('2026-07', { loyer_bills: [{ id: 'b1', amount: 1000, tps_paid: 50, tvq_paid: 99.75 }] });
    let c = compute('2026-07', '2026-09');
    expect(cents(c.tpsCti)).toBe(5000);
    ledgerSalesStartSet('2026-07-01', db);
    c = compute('2026-07', '2026-09');
    expect(cents(c.tpsCti)).toBe(0);
    expect(c.notInLedger).toEqual([{ type: 'plBills', gstCents: 5000, qstCents: 9975, count: 1 }]);
  });

  it('a bank purchase with tax counts for what it posted', () => {
    ledgerSalesStartSet('2026-07-01', db);
    bankLine('2026-07-15', -114.98, '6000', { tpsPaid: 5, tvqPaid: 9.98 });
    const c = compute('2026-07', '2026-09');
    expect(cents(c.tpsCtiFromBank)).toBe(500);
    expect(cents(c.tvqCtiFromBank)).toBe(998);
    expect(c.bankTxCount).toBe(1);
    expect(c.notInLedger).toEqual([]);
  });

  it('a deposit coded as a sale on top of the daily close still raises the double-count warning', () => {
    setDays({ '2026-07-10': posDay(1000) });
    ledgerSalesStartSet('2026-07-01', db);
    dailyClosePost('2026-07-10', db);
    bankLine('2026-07-12', 1149.75, '4000', { tpsPaid: 50, tvqPaid: 99.75 });
    const c = compute('2026-07', '2026-09');
    expect(c.doubleCountRisk).toBe(true);
    expect(cents(c.tpsCollected)).toBe(10000);
    expect(c.bankSaleCount).toBe(1);
  });
});

describe('TAXL-003 the return against the ledger', () => {
  const row = (c, key, side) => c.tieOut.rows.find((r) => r.key === key && (!side || r.side === side));

  it('agrees line by line when everything on the return is in the ledger', () => {
    setDays({ '2026-07-10': posDay(1000) });
    ledgerSalesStartSet('2026-07-01', db);
    dailyClosePost('2026-07-10', db);
    postInvoice('2026-08-05');
    postBill('2026-08-06');
    const c = compute('2026-07', '2026-09');
    expect(row(c, 'closes')).toMatchObject({ gstReturn: 5000, gstLedger: 5000, qstReturn: 9975, qstLedger: 9975 });
    expect(row(c, 'invoices')).toMatchObject({ gstReturn: 500, gstLedger: 500 });
    expect(row(c, 'supplierBills')).toMatchObject({ gstReturn: 1000, gstLedger: 1000, qstReturn: 1995, qstLedger: 1995 });
    expect(c.tieOut.gstDifference).toBe(0);
    expect(c.tieOut.qstDifference).toBe(0);
    expect(c.tieOut.gstReturn).toBe(cents(c.netTpsOwed));
    expect(c.tieOut.balances).toMatchObject({ gstPayable: 5500, qstPayable: 10973, gstItc: 1000, qstItr: 1995, netPayable: 0 });
  });

  it('lists an entry on a tax account that the return does not count', () => {
    ledgerSalesStartSet('2026-07-01', db);
    postInvoice('2026-08-05');
    post('2026-08-10', 'manual', null, [['6000', 700, 0], ['2100', 0, 700]]);
    const c = compute('2026-07', '2026-09');
    expect(row(c, 'other', 'collected')).toMatchObject({ source: 'manual', gstReturn: 0, gstLedger: 700 });
    expect(c.tieOut.gstDifference).toBe(-700);
    expect(cents(c.tpsCollected)).toBe(500);
  });

  it('a payment to Revenu Quebec coded to the tax account is not taken for a sale', () => {
    ledgerSalesStartSet('2026-07-01', db);
    postInvoice('2026-08-05');
    bankLine('2026-08-20', -5, '2100');
    const c = compute('2026-07', '2026-09');
    expect(cents(c.tpsCollected)).toBe(500);
    expect(row(c, 'other', 'collected')).toMatchObject({ source: 'bank_tx', gstLedger: -500 });
  });

  it('shows on a books return what the ledger does not hold', () => {
    setDays({ '2026-07-10': posDay(1000) });
    const c = compute('2026-07', '2026-09');
    expect(row(c, 'closes')).toMatchObject({ gstReturn: 5000, gstLedger: 0 });
    expect(c.tieOut.gstDifference).toBe(5000);
  });
});

describe('TAXL-004 instalments and rebates', () => {
  it('are kept with the period, in cents, and come off the balance', () => {
    postInvoice('2026-08-05');
    const saved = save('2026-07', '2026-09', { instalmentGstCents: 200, rebateQstCents: 98.4, instalmentQstCents: -50 });
    expect(saved).toMatchObject({ instalment_gst_cents: 200, instalment_qst_cents: 0, rebate_gst_cents: 0, rebate_qst_cents: 98 });
    const b = returnBoxes(saved);
    expect(b).toMatchObject({ 105: 500, 108: 0, 109: 500, 110: 200, 113: 300, 205: 998, 211: 98, 213: 900, balance: 1200 });
  });

  it('a refund on one side comes off the other', () => {
    expect(returnBoxes({ tps_collected: 10, tps_cti: 25, tvq_collected: 40, tvq_rti: 5 })).toMatchObject({ 113: -1500, 213: 3500, balance: 2000 });
  });
});

describe('TAXL-005 filing closes the period in the ledger', () => {
  function ledgerQuarter() {
    setDays({ '2026-07-10': posDay(1000) });
    ledgerSalesStartSet('2026-07-01', db);
    dailyClosePost('2026-07-10', db);
    postInvoice('2026-08-05');
    postBill('2026-08-06');
    return save('2026-07', '2026-09');
  }

  it('moves what the return reported to Net sales tax payable, dated the last day', () => {
    const saved = ledgerQuarter();
    expect(saved).toMatchObject({ basis: TAX_BASIS.LEDGER, formula: TAX_FORMULA });
    const filed = taxPeriodMarkFiled(saved.id, 'RQ-1', null, db);
    expect(filed.ok).toBe(true);
    const entry = db.prepare(`SELECT * FROM journal_entries WHERE id=?`).get(filed.journal_entry_id);
    expect(entry).toMatchObject({ source_type: TAX_FILING_SOURCE, entry_date: '2026-09-30', status: 'posted' });
    expect(String(entry.source_id)).toBe(String(saved.id));
    for (const n of ['2100', '2110', '1400', '1410']) expect(balance(acc(n).id), n).toBe(0);
    const net = keyed(TAX_ACCOUNTS.netPayable.key);
    expect(net.account_number).toBe('2150');
    expect(balance(net.id)).toBe(5500 + 10973 - 1000 - 1995);
    expect(balance(net.id)).toBe(returnBoxes(filed).balance);
  });

  it('the closing entry is not tax collected: a later look at the period finds nothing changed', () => {
    const saved = ledgerQuarter();
    taxPeriodMarkFiled(saved.id, null, null, db);
    const [p] = taxPeriodList(db);
    expect(p.changed).toBeNull();
    const c = compute('2026-07', '2026-09');
    expect(cents(c.tpsCollected)).toBe(5500);
    expect(c.tieOut.gstClosed).toBe(5500 - 1000);
    expect(c.tieOut.gstDifference).toBe(0);
  });

  it('posts nothing for a period read from the books', () => {
    setDays({ '2026-07-10': posDay(1000) });
    postInvoice('2026-08-05');
    const filed = taxPeriodMarkFiled(save('2026-07', '2026-09').id, null, null, db);
    expect(filed).toMatchObject({ ok: true, status: 'filed', basis: TAX_BASIS.BOOKS, journal_entry_id: null });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM journal_entries WHERE source_type=?`).get(TAX_FILING_SOURCE).n).toBe(0);
  });

  it('a closed month refuses the filing whole: the period stays open and says why', () => {
    const saved = ledgerQuarter();
    db.prepare(`UPDATE accounting_periods SET status='closed' WHERE start_date='2026-09-01'`).run();
    if (!db.prepare(`SELECT 1 FROM accounting_periods WHERE start_date='2026-09-01'`).get()) {
      db.prepare(`INSERT INTO accounting_periods (period_type, fiscal_year, start_date, end_date, status) VALUES ('month', 2026, '2026-09-01', '2026-09-30', 'closed')`).run();
    }
    const r = taxPeriodMarkFiled(saved.id, null, null, db);
    expect(r).toMatchObject({ ok: false, code: 'month_closed', date: '2026-09-30' });
    expect(db.prepare(`SELECT status, journal_entry_id FROM tax_periods WHERE id=?`).get(saved.id)).toEqual({ status: 'open', journal_entry_id: null });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM journal_entries WHERE source_type=?`).get(TAX_FILING_SOURCE).n).toBe(0);
  });

  it('a missing closing account refuses the filing with its number', () => {
    const saved = ledgerQuarter();
    db.prepare(`UPDATE chart_of_accounts SET is_archived=1 WHERE system_key=?`).run(TAX_ACCOUNTS.netPayable.key);
    expect(taxPeriodMarkFiled(saved.id, null, null, db)).toMatchObject({ ok: false, code: 'account_missing', detail: '2150' });
    expect(db.prepare(`SELECT status FROM tax_periods WHERE id=?`).get(saved.id).status).toBe('open');
  });

  it('the lines of a closing entry always balance, refund or not', () => {
    for (const a of [
      { gstPayable: 500, qstPayable: 998, gstItc: 100, qstItr: 200 },
      { gstPayable: 100, qstPayable: 0, gstItc: 900, qstItr: 1800 },
      { gstPayable: -50, qstPayable: -100, gstItc: 0, qstItr: 0 },
    ]) expect(filingEntryLines(a).reduce((s, l) => s + l.cents, 0)).toBe(0);
    expect(filingEntryLines(null)).toEqual([]);
    expect(filingEntryLines({ gstPayable: 0, qstPayable: 0, gstItc: 0, qstItr: 0 })).toEqual([]);
  });
});

describe('TAXL-006 a change in a filed period', () => {
  function fileQ3() {
    ledgerSalesStartSet('2026-07-01', db);
    postInvoice('2026-08-05');
    const saved = save('2026-07', '2026-09');
    taxPeriodMarkFiled(saved.id, null, null, db);
    return saved.id;
  }

  it('leaves the filed return as it is and goes on the next one, named', () => {
    const q3 = fileQ3();
    postBill('2026-09-12', 'B-late');
    postInvoice('2026-11-03');

    const filed = taxPeriodList(db).find((p) => p.id === q3);
    expect(filed).toMatchObject({ tps_collected: 5, tps_cti: 0, changed: { gst: -10, qst: -19.95 }, carries: true });

    const c = compute('2026-10', '2026-12');
    expect(c.adjustments).toHaveLength(1);
    expect(c.adjustments[0]).toMatchObject({ periodId: q3, periodStart: '2026-07', periodEnd: '2026-09', included: true, byDefault: true });
    expect(c.adjustments[0].figures).toMatchObject({ gstCollected: 0, gstCredits: 1000, qstCredits: 1995 });
    // The period's own figures do not hold it; the figures it is saved with do.
    expect(cents(c.tpsCti)).toBe(0);
    expect(cents(savedFiguresFrom(c).tpsCti)).toBe(1000);
    expect(cents(savedFiguresFrom(c).netTpsOwed)).toBe(500 - 1000);
    expect(c.tieOut.rows.find((r) => r.key === 'carried' && r.side === 'credits')).toMatchObject({ gstReturn: 1000, gstLedger: 0 });
  });

  it('is carried once: filing the next return settles it, in the ledger too', () => {
    const q3 = fileQ3();
    postBill('2026-09-12', 'B-late');
    postInvoice('2026-11-03');
    const q4 = save('2026-10', '2026-12');
    expect(q4).toMatchObject({ tps_cti: 10, net_tps_owed: -5 });
    expect(JSON.parse(q4.adjust_json)).toHaveLength(1);
    // Saved and still open: nothing has moved since.
    expect(taxPeriodList(db).find((p) => p.id === q4.id).changed).toBeNull();

    expect(taxPeriodMarkFiled(q4.id, null, null, db).ok).toBe(true);
    const list = taxPeriodList(db);
    expect(list.find((p) => p.id === q3).changed).toBeNull();
    expect(list.find((p) => p.id === q4.id).changed).toBeNull();
    expect(compute('2027-01', '2027-03').adjustments).toEqual([]);
    // Both returns are closed: the four tax accounts are empty.
    for (const n of ['2100', '2110', '1400', '1410']) expect(balance(acc(n).id), n).toBe(0);
    expect(balance(keyed(TAX_ACCOUNTS.netPayable.key).id)).toBe((500 + 998) + (500 + 998 - 1000 - 1995));
  });

  it('can be left off a return, and is then offered again', () => {
    const q3 = fileQ3();
    postBill('2026-09-12', 'B-late');
    const c = compute('2026-10', '2026-12', { adjustFrom: [] });
    expect(c.adjustments[0]).toMatchObject({ periodId: q3, included: false });
    expect(cents(savedFiguresFrom(c).tpsCti)).toBe(0);
    const q4 = save('2026-10', '2026-12', { adjustFrom: [] });
    taxPeriodMarkFiled(q4.id, null, null, db);
    expect(compute('2027-01', '2027-03').adjustments[0]).toMatchObject({ periodId: q3, included: true });
  });

  it('a reversed invoice of a filed period takes its tax back on the next return', () => {
    const q3 = fileQ3();
    const entry = db.prepare(`SELECT id FROM journal_entries WHERE source_type='invoice'`).get();
    glReverseEntry(entry.id, 'cancelled', db);
    const c = compute('2026-10', '2026-12');
    expect(c.adjustments[0].figures).toMatchObject({ gstCollected: -500, qstCollected: -998 });
    expect(c.adjustments[0].figures.accounts).toMatchObject({ gstPayable: -500, qstPayable: -998 });
    expect(figuresNet(c.adjustments[0].figures)).toEqual({ gst: -500, qst: -998 });
    void q3;
  });

  it('a return filed under another calculation is shown, and carried only if the owner asks', () => {
    postInvoice('2026-08-05');
    const saved = save('2026-07', '2026-09', { tpsCollected: 3, netTpsOwed: 3 });
    db.prepare(`UPDATE tax_periods SET formula=NULL, own_json=NULL, basis=NULL WHERE id=?`).run(saved.id);
    taxPeriodMarkFiled(saved.id, null, null, db);
    const filed = taxPeriodList(db).find((p) => p.id === saved.id);
    expect(filed).toMatchObject({ changed: { gst: 2, qst: 0 }, carries: false });
    let c = compute('2026-10', '2026-12');
    expect(c.adjustments[0]).toMatchObject({ byDefault: false, included: false });
    expect(cents(savedFiguresFrom(c).netTpsOwed)).toBe(0);
    c = compute('2026-10', '2026-12', { adjustFrom: [saved.id] });
    expect(c.adjustments[0].included).toBe(true);
    expect(cents(savedFiguresFrom(c).netTpsOwed)).toBe(200);
  });

  it('moving the start date does not turn an old return into a change to carry', () => {
    setDays({ '2026-07-10': posDay(1000) });
    const saved = save('2026-07', '2026-09');
    taxPeriodMarkFiled(saved.id, null, null, db);
    ledgerSalesStartSet('2026-07-01', db);
    const c = compute('2026-10', '2026-12');
    expect(c.adjustments[0]).toMatchObject({ byDefault: false, included: false });
    expect(taxPeriodList(db).find((p) => p.id === saved.id).carries).toBe(false);
  });

  it('what is left of a filed return is today less filed, less carried, less settled', () => {
    const row = { id: 1, status: 'filed', tps_collected: 5, tvq_collected: 9.98, tps_cti: 0, tvq_rti: 0 };
    const now = { gstCollected: 700, qstCollected: 1397, gstCredits: 0, qstCredits: 0, accounts: null };
    expect(outstandingOf(row, now, [row])).toMatchObject({ gstCollected: 200, qstCollected: 399 });
    const later = { id: 2, status: 'filed', adjust_json: JSON.stringify([{ periodId: 1, figures: { gstCollected: 200, qstCollected: 399, gstCredits: 0, qstCredits: 0 } }]) };
    expect(outstandingOf(row, now, [row, later])).toMatchObject({ gstCollected: 0, qstCollected: 0 });
    // An open return has carried nothing yet.
    expect(outstandingOf(row, now, [row, { ...later, status: 'open' }]).gstCollected).toBe(200);
    // A cent either way on figures read from the books is rounding.
    expect(outstandingOf(row, { ...now, gstCollected: 501, qstCollected: 997 }, [row])).toMatchObject({ gstCollected: 0, qstCollected: 0 });
  });
});

describe('TAXL-007 a difference reported another way', () => {
  it('is no longer offered, and what the ledger holds for it goes to Net sales tax payable', () => {
    ledgerSalesStartSet('2026-07-01', db);
    postInvoice('2026-08-05');
    const q3 = save('2026-07', '2026-09');
    taxPeriodMarkFiled(q3.id, null, null, db);
    postInvoice('2026-09-20', 'F-late');

    expect(compute('2026-10', '2026-12').adjustments).toHaveLength(1);
    const r = taxPeriodSettleDifference(q3.id, 'Amended return sent', db);
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.settled_json)[0]).toMatchObject({ note: 'Amended return sent', figures: { gstCollected: 500, qstCollected: 998 } });
    expect(compute('2026-10', '2026-12').adjustments).toEqual([]);
    expect(taxPeriodList(db).find((p) => p.id === q3.id).changed).toBeNull();
    expect(balance(acc('2100').id)).toBe(0);
    expect(balance(keyed(TAX_ACCOUNTS.netPayable.key).id)).toBe(2 * (500 + 998));
    expect(db.prepare(`SELECT action FROM audit_log WHERE module='tax' ORDER BY id DESC`).get().action).toBe('difference_settled');
    // Nothing left: a second time is refused.
    expect(taxPeriodSettleDifference(q3.id, null, db)).toMatchObject({ ok: false, code: 'nothing_left' });
  });

  it('is refused on a period that is not filed', () => {
    postInvoice('2026-08-05');
    expect(taxPeriodSettleDifference(save('2026-07', '2026-09').id, null, db)).toMatchObject({ ok: false, code: 'not_filed' });
    expect(taxPeriodSettleDifference(999, null, db)).toMatchObject({ ok: false, code: 'not_found' });
  });
});

describe('TAXL-008 the database keeps what was filed', () => {
  it('refuses a change to the new columns of a filed period', () => {
    ledgerSalesStartSet('2026-07-01', db);
    postInvoice('2026-08-05');
    const saved = save('2026-07', '2026-09', { instalmentGstCents: 100 });
    taxPeriodMarkFiled(saved.id, null, null, db);
    for (const sql of [
      `UPDATE tax_periods SET instalment_gst_cents=0 WHERE id=?`,
      `UPDATE tax_periods SET rebate_qst_cents=5 WHERE id=?`,
      `UPDATE tax_periods SET adjust_json='[]x' WHERE id=?`,
      `UPDATE tax_periods SET own_json=NULL WHERE id=?`,
      `UPDATE tax_periods SET basis='books' WHERE id=?`,
      `UPDATE tax_periods SET formula='x' WHERE id=?`,
      `UPDATE tax_periods SET journal_entry_id=NULL WHERE id=?`,
    ]) expect(() => db.prepare(sql).run(saved.id), sql).toThrow(/filed tax period/);
    // What can still be written: the note that a difference was reported another way.
    expect(() => db.prepare(`UPDATE tax_periods SET settled_json='[]' WHERE id=?`).run(saved.id)).not.toThrow();
  });

  it('migration 57 adds only what is missing and can be restored over', () => {
    expect(MIGRATIONS.find((m) => m.version === 57)).toMatchObject({ restoreSafe: true });
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(57);
    expect(keyed('sales_tax_payable')).toMatchObject({ account_number: '2150', type: 'liability', is_system: 1 });
    ensureTaxAccounts(db);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM chart_of_accounts WHERE system_key='sales_tax_payable'`).get().n).toBe(1);
  });

  it('a number the owner already uses is left alone: the account takes the next free one', () => {
    db.prepare(`DELETE FROM chart_of_accounts WHERE system_key='sales_tax_payable'`).run();
    db.prepare(`INSERT INTO chart_of_accounts (account_number, name_fr, name_en, type) VALUES ('2150', 'Autre', 'Other', 'liability')`).run();
    ensureTaxAccounts(db);
    expect(keyed('sales_tax_payable').account_number).toBe('2151');
    expect(acc('2150').name_en).toBe('Other');
  });
});

describe('TAXL-009 wiring and wording', () => {
  it('the screen reaches the main process for each action', () => {
    const main = read('main.js');
    const preload = read('preload.js');
    for (const ch of ['tax:period:compute', 'tax:period:save', 'tax:period:markFiled', 'tax:period:settleDifference', 'tax:period:list']) {
      expect(main, ch).toContain(`'${ch}'`);
      expect(preload, ch).toContain(`'${ch}'`);
    }
    expect(preload).toMatch(/settleDifference:/);
  });

  it('the Journal names the closing entry in both languages', () => {
    const src = read('src/utils/journalSources.mjs');
    expect(src).toMatch(/tax_filing:\s+\{ fr: 'Déclaration TPS\/TVQ',\s+en: 'GST\/QST return' \}/);
  });

  it('every new line of the Taxes screen exists in French and in English', () => {
    const src = read('src/components/TaxPeriodTab.jsx');
    const block = (lang) => {
      const start = src.indexOf(`  ${lang}: {`);
      return src.slice(start, src.indexOf('\n  },\n', start));
    };
    const keysOf = (text) => new Set([...text.matchAll(/^\s{4}(\w+):/gm)].map((m) => m[1]));
    const fr = keysOf(block('fr')), en = keysOf(block('en'));
    expect([...fr].filter((k) => !en.has(k))).toEqual([]);
    expect([...en].filter((k) => !fr.has(k))).toEqual([]);
    for (const k of ['prepares', 'fileAndLock', 'tieDifference', 'adjTitle', 'instalmentGst', 'refusedMonthClosed', 'settle', 'basisLedger']) expect(fr.has(k), k).toBe(true);
    expect(src).toContain('Produire et verrouiller la période');
    expect(src).toContain('File and lock the period');
    expect(src).toContain('BalanceIQ prépare les cases. Vous transmettez la déclaration à Revenu Québec.');
    expect(src).toContain('BalanceIQ prepares the boxes. You send the return to Revenu Québec.');
  });

  it('the assistant is told where the figures were read from', () => {
    expect(read('src/connector/tools/jobs.mjs')).toMatch(/figures_read_from: r\.basis/);
  });
});
