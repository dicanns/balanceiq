/**
 * REF: the reference company.
 *
 * One invented Quebec restaurant over one quarter (tests/fixtures/accounting/
 * reference-company): 60 daily closes, two bank accounts and a card, 25 supplier
 * bills, 6 invoices, one bad debt, one reopened day. Its totals were worked out
 * beside it, without the application (worksheet.csv, expected.json). Here the
 * same company is entered through the application's own functions, and the
 * close, the bank, the bills, the invoices, the ledger and the GST/QST return
 * have to come to those totals, to the cent.
 *
 *   REF-001  the worksheet adds up to the expected totals
 *   REF-002  everything is entered without a refusal
 *   REF-003  trial balance
 *   REF-004  sales: the days, the income statement and the return agree
 *   REF-005  GST, QST, ITC, ITR, and the return against the ledger
 *   REF-006  net income
 *   REF-007  the bank statements and the ledger agree
 *   REF-008  filing the return closes the tax accounts
 *   REF-009  what the application does not do yet (it.fails, tied to the plan)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';
import { buildAccountingDb } from './helpers/testSchema.js';
import { salesForDay } from '../../utils/daySales.mjs';
import { savedFiguresFrom, returnBoxes, TAX_BASIS } from '../../utils/taxPeriod.mjs';

const require = createRequire(import.meta.url);
const {
  ledgerSalesStartSet, dailyClosePost, dailyCloseUnpost, glDraftEntry, glPostEntry,
  bankAccountPostOpeningBalance, bankTransactionCategorize,
  supplierBillRecord, supplierBillPayByBankTransaction, invoiceBadDebtWriteOff,
  trialBalance, incomeStatement, taxPeriodCompute, taxPeriodSave, taxPeriodMarkFiled,
} = require('../../db/database.js');
const { ledgerSplit } = require('../../services/ledgerSplit.js');

const DIR = path.resolve(__dirname, '../../../tests/fixtures/accounting/reference-company');
const company = JSON.parse(fs.readFileSync(path.join(DIR, 'company.json'), 'utf8'));
const expected = JSON.parse(fs.readFileSync(path.join(DIR, 'expected.json'), 'utf8'));
const worksheet = fs.readFileSync(path.join(DIR, 'worksheet.csv'), 'utf8');
const cents = (v) => Math.round(Number(v) * 100);

let db;
const refusals = [];
const billIds = {};
const lineIds = {};
const acc = (n) => db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(n);
const setDays = (days) => db.prepare(`INSERT OR REPLACE INTO kv_store (key, value) VALUES ('dicann-v7', ?)`).run(JSON.stringify(days));
const must = (what, r) => { if (!r || r.ok === false) refusals.push(`${what}: ${JSON.stringify(r)}`); return r; };
function entry(date, source_type, source_id, description, lines) {
  const { entryId } = glDraftEntry({
    entry_date: date, description, source_type, source_id,
    lines: lines.map(([n, debit, credit]) => ({ account_id: acc(n).id, debit_cents: debit, credit_cents: credit })),
  }, db);
  glPostEntry(entryId, db);
}

beforeAll(() => {
  db = buildAccountingDb();
  ledgerSalesStartSet(company.ledgerStart, db);

  // Bank accounts, with what they held on the first day.
  const bankIds = {};
  for (const a of company.bankAccounts) {
    bankIds[a.key] = db.prepare(
      `INSERT INTO bank_accounts (name, account_type, coa_account_id, opening_balance, opening_date) VALUES (?,?,?,?,?)`
    ).run(a.name, a.type, acc(a.coa).id, a.opening, a.openingDate).lastInsertRowid;
    if (a.opening) must(`opening ${a.key}`, bankAccountPostOpeningBalance(bankIds[a.key], db));
  }

  // The days, closed in order. One was closed, reopened and closed again.
  const { date: reopenedDay, before, reason } = company.reopened;
  setDays({ ...company.days, [reopenedDay]: before });
  for (const date of Object.keys(company.days).sort()) must(`close ${date}`, dailyClosePost(date, db));
  must('reopen', dailyCloseUnpost(reopenedDay, reason, db));
  setDays(company.days);
  must('close again', dailyClosePost(reopenedDay, db));

  // Supplier bills.
  for (const b of company.bills) {
    const r = must(`bill ${b.key}`, supplierBillRecord({
      month_key: b.date.slice(0, 7), supplier_name: b.supplier, amount: b.amount, bill_date: b.date,
      amount_before_tax: b.beforeTax, tps_paid: b.tps, tvq_paid: b.tvq, coa_account_id: acc(b.account).id, invoice_number: b.invoiceNumber,
    }, db));
    billIds[b.key] = r.id;
  }

  // Invoices and their payments, posted the way the main process posts them
  // (postInvoiceToLedger and postPaymentToLedger in main.js, which need Electron).
  for (const inv of company.invoices) {
    const split = ledgerSplit(inv);
    if (!split.ok) { refusals.push(`invoice ${inv.id}`); continue; }
    entry(inv.date, 'invoice', inv.id, `Facture ${inv.id}`, [
      ['1100', split.totalCents, 0], ['4000', 0, split.revenueCents], ['2100', 0, split.tpsCents], ['2110', 0, split.tvqCents],
    ]);
  }
  for (const p of company.payments) entry(p.date, 'payment', p.id, `Paiement ${p.invoiceId}`, [['1010', p.amountCents, 0], ['1100', 0, p.amountCents]]);
  const wo = company.badDebt;
  must('bad debt', invoiceBadDebtWriteOff({ writeOffId: wo.id, invoiceId: wo.invoiceId, invoiceNumber: wo.invoiceId, date: wo.date, amountCents: wo.amountCents, tpsCents: wo.tpsCents, tvqCents: wo.tvqCents }, db));

  // The bank and card statements, each line dealt with as the owner would.
  for (const l of company.bankLines) {
    const id = db.prepare(
      `INSERT INTO bank_transactions (bank_account_id, transaction_date, description, amount) VALUES (?,?,?,?)`
    ).run(bankIds[l.account], l.date, l.description, l.amount).lastInsertRowid;
    lineIds[l.key] = id;
    if (l.do.type === 'payBills') must(`line ${l.key}`, supplierBillPayByBankTransaction(id, l.do.bills.map((k) => billIds[k]), db));
    else if (!bankTransactionCategorize(id, acc(l.do.account).id, null, l.do.tax || null, db)) refusals.push(`line ${l.key}`);
  }
});
afterAll(() => { db?.close(); db = null; });

const net = (n, asOf = expected.period.lastDay) => db.prepare(
  `SELECT COALESCE(SUM(jl.debit_cents - jl.credit_cents), 0) AS v FROM journal_lines jl
   JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
   JOIN chart_of_accounts c ON c.id = jl.account_id
   WHERE c.account_number=? AND je.entry_date <= ?`).get(n, asOf).v;
const theReturn = () => taxPeriodCompute(expected.period.start, expected.period.end, db, { log: false });

describe('REF-001 the worksheet', () => {
  // A plain reader of the file: quoted cells may hold commas.
  const cells = (row) => (row.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
  const rows = worksheet.split('\n');
  const journal = rows.slice(1, rows.indexOf('')).map(cells);

  it('every entry in it balances, and its accounts add up to the expected trial balance', () => {
    const byRef = {}, byAccount = {};
    for (const [, , ref, , account, debit, credit] of journal) {
      const v = cents(debit || 0) - cents(credit || 0);
      byRef[ref] = (byRef[ref] || 0) + v;
      byAccount[account] = (byAccount[account] || 0) + v;
    }
    expect(journal.length).toBeGreaterThan(500);
    expect(Object.entries(byRef).filter(([, v]) => v !== 0)).toEqual([]);
    for (const k of Object.keys(byAccount)) if (byAccount[k] === 0) delete byAccount[k];
    expect(byAccount).toEqual(expected.trialBalance);
  });

  it('holds the company the plan asks for, under invented names', () => {
    expect(expected.counts).toMatchObject({ closes: 60, shiftDays: 6, bills: 25, invoices: 6 });
    expect(company.bankAccounts.map((a) => a.type)).toEqual(['chequing', 'savings', 'credit_card']);
    const all = Object.values(company.days).flatMap((d) => d.cashes || Object.values(d.shiftCashes).flat());
    expect(all.filter((c) => c.posDiscounts).length).toBe(1);
    expect(all.filter((c) => c.posRefunds).length).toBe(1);
    expect(all.filter((c) => c.posVentes === undefined).length).toBe(1);
    expect(company.bills.filter((b) => b.account === '6810').length).toBe(1);
    expect(company.bills.filter((b) => b.tps === 0 && b.account === '5000').length).toBeGreaterThan(0);
    expect(JSON.stringify(company)).not.toMatch(/dic ?ann|exxdon|grey ?quill|7 ?(&|and) ?7|chomedey/i);
  });
});

describe('REF-002 entering the company', () => {
  it('nothing is refused', () => {
    expect(refusals).toEqual([]);
  });

  it('each day is in the ledger once, the reopened day with its history', () => {
    const live = db.prepare(`SELECT COUNT(*) AS n FROM journal_entries WHERE source_type='daily_close' AND status='posted'`).get().n;
    expect(live).toBe(expected.counts.closes);
    const day = db.prepare(`SELECT status FROM journal_entries WHERE source_type='daily_close' AND source_id=? ORDER BY id`).all(company.reopened.date);
    expect(day.map((e) => e.status)).toEqual(['reversed', 'posted']);
  });
});

describe('REF-003 trial balance', () => {
  it('every account holds what the worksheet says, and the debits equal the credits', () => {
    const rows = trialBalance(expected.period.lastDay, { _db: db });
    const got = {};
    for (const r of rows) if (r.balance_cents !== 0) got[r.account_number] = r.balance_cents;
    expect(got).toEqual(expected.trialBalance);
    expect(rows.reduce((s, r) => s + r.balance_cents, 0)).toBe(0);
  });

  it('what is owed to and by the company, and the money still on its way to the bank', () => {
    expect(net('1100')).toBe(expected.balances.receivable);
    expect(-net('2010')).toBe(expected.balances.payable);
    expect(net('1050')).toBe(expected.balances.cashNotYetDeposited);
    expect(net('1060')).toBe(expected.balances.cardsNotYetPaidByTheBank);
    expect(net('1070')).toBe(0);
  });
});

describe('REF-004 sales', () => {
  it('the days, the income statement and the return give the same till sales', () => {
    const fromDays = Object.values(company.days).reduce((s, d) => s + salesForDay(d).net, 0);
    expect(fromDays).toBe(expected.sales.closes.net);
    expect(-net('4000') - net('4100') - expected.sales.invoiced.net).toBe(expected.sales.closes.net);
    expect(cents(theReturn().plRevenue)).toBe(expected.sales.closes.net);
    expect(cents(theReturn().invoicedRevenue)).toBe(expected.sales.invoiced.net);
  });

  it('the days give the taxes the till collected', () => {
    const days = Object.values(company.days).map(salesForDay);
    expect(days.reduce((s, d) => s + d.gst, 0)).toBe(expected.tax.bySource.closes.gst);
    expect(days.reduce((s, d) => s + d.qst, 0)).toBe(expected.tax.bySource.closes.qst);
  });
});

describe('REF-005 the GST/QST return', () => {
  it('GST and QST collected, ITC and ITR, the bad debt and the net', () => {
    const r = theReturn();
    expect(r.basis).toBe(TAX_BASIS.LEDGER);
    expect({
      gstCollected: cents(r.tpsCollected), qstCollected: cents(r.tvqCollected),
      gstCredits: cents(r.tpsCti), qstCredits: cents(r.tvqRti),
      gstBadDebt: cents(r.tpsBadDebtWrittenOff), qstBadDebt: cents(r.tvqBadDebtWrittenOff),
      gstNet: cents(r.netTpsOwed), qstNet: cents(r.netTvqOwed),
    }).toEqual({
      gstCollected: expected.tax.gstCollected, qstCollected: expected.tax.qstCollected,
      gstCredits: expected.tax.gstCredits, qstCredits: expected.tax.qstCredits,
      gstBadDebt: expected.tax.gstBadDebt, qstBadDebt: expected.tax.qstBadDebt,
      gstNet: expected.tax.gstNet, qstNet: expected.tax.qstNet,
    });
  });

  it('each source of tax, as the worksheet has it', () => {
    const r = theReturn();
    const s = expected.tax.bySource;
    expect([cents(r.tpsCollectedFromRegister), cents(r.tvqCollectedFromRegister)]).toEqual([s.closes.gst, s.closes.qst]);
    expect([cents(r.tpsCollectedFromInvoices), cents(r.tvqCollectedFromInvoices)]).toEqual([s.invoices.gst, s.invoices.qst]);
    expect([cents(r.tpsCtiFromSupplierBills), cents(r.tvqRtiFromSupplierBills)]).toEqual([s.supplierBills.gst, s.supplierBills.qst]);
    expect([cents(r.tpsCtiFromBank), cents(r.tvqCtiFromBank)]).toEqual([s.bankPurchases.gst, s.bankPurchases.qst]);
  });

  it('equals the ledger to the cent, with nothing left out and nothing counted twice', () => {
    const r = theReturn();
    expect(r.tieOut.gstDifference).toBe(0);
    expect(r.tieOut.qstDifference).toBe(0);
    expect(r.tieOut.rows.filter((x) => x.gstReturn !== x.gstLedger || x.qstReturn !== x.qstLedger)).toEqual([]);
    expect(r.tieOut.rows.filter((x) => x.key === 'other')).toEqual([]);
    expect(r.notInLedger).toEqual([]);
    expect(r.doubleCountRisk).toBe(false);
    expect(r.bankSaleCount).toBe(0);
    expect(r.adjustments).toEqual([]);
    // The same net, read off the four tax accounts.
    expect(-net('2100') - net('1400')).toBe(expected.tax.gstNet);
    expect(-net('2110') - net('1410')).toBe(expected.tax.qstNet);
  });
});

describe('REF-006 net income', () => {
  it('revenue, cost of sales, expenses and net income for the quarter', () => {
    const is = incomeStatement(expected.period.firstDay, expected.period.lastDay, { _db: db });
    expect({ revenue: is.revenueCents, costOfSales: is.cogsCents, expenses: is.expenseCents, netIncome: is.netIncomeCents }).toEqual(expected.income);
    expect(is.revenueCents).toBe(expected.sales.netRevenue);
  });
});

describe('REF-007 the bank', () => {
  it('each statement ends on the balance the ledger holds for that account', () => {
    for (const a of company.bankAccounts) {
      const onStatement = cents(a.opening) + company.bankLines.filter((l) => l.account === a.key).reduce((s, l) => s + cents(l.amount), 0);
      expect(net(a.coa), a.key).toBe(onStatement);
    }
    expect(net('1010')).toBe(expected.balances.chequing);
    expect(net('1020')).toBe(expected.balances.savings);
    expect(-net('2210')).toBe(expected.balances.card);
  });

  it('money seen on two statements is booked once', () => {
    const same = company.bankLines.filter((l) => l.do.sameMoney);
    expect(same.length).toBe(6);
    for (const l of same) {
      expect(db.prepare(`SELECT journal_entry_id FROM bank_transactions WHERE id=?`).get(lineIds[l.key]).journal_entry_id, l.key).toBeNull();
    }
  });

  it('every bill settled by a statement line shows as paid, the rest as owed', () => {
    const paid = new Set(company.bankLines.filter((l) => l.do.type === 'payBills').flatMap((l) => l.do.bills));
    for (const b of company.bills) {
      const row = db.prepare(`SELECT paid FROM supplier_bills WHERE id=?`).get(billIds[b.key]);
      if (b.key !== expected.twoPartBill) expect(!!row.paid, b.key).toBe(paid.has(b.key));
    }
    expect(paid.size).toBe(20);
  });
});

describe('REF-008 filing the return', () => {
  it('closes the four tax accounts to Net sales tax payable, for what the return says', () => {
    const c = taxPeriodCompute(expected.period.start, expected.period.end, db, { log: false });
    const saved = taxPeriodSave({ periodType: 'quarterly', periodStart: expected.period.start, periodEnd: expected.period.end, ...savedFiguresFrom(c) }, db);
    const filed = taxPeriodMarkFiled(saved.id, 'REF', null, db);
    expect(filed.ok).toBe(true);
    for (const n of ['2100', '2110', '1400', '1410']) expect(net(n), n).toBe(0);
    expect(-net('2150')).toBe(expected.tax.gstNet + expected.tax.qstNet);
    expect(returnBoxes(filed).balance).toBe(expected.tax.gstNet + expected.tax.qstNet);
    // The books still balance, and the income of the quarter did not move.
    expect(trialBalance(expected.period.lastDay, { _db: db }).reduce((s, r) => s + r.balance_cents, 0)).toBe(0);
    expect(incomeStatement(expected.period.firstDay, expected.period.lastDay, { _db: db }).netIncomeCents).toBe(expected.income.netIncome);
  });
});

describe('REF-009 not done yet', () => {
  // Plan 4.3 (supplier bills that fit real bills): partial payments. Today a
  // bill is settled in full or not at all, so the two payments of this bill were
  // put to Accounts payable by hand: the ledger is right, and the Bills screen
  // still shows the bill as owed.
  it.fails('a bill paid in two parts shows as paid once both payments are in (plan 4.3)', () => {
    const row = db.prepare(`SELECT paid FROM supplier_bills WHERE id=?`).get(billIds[expected.twoPartBill]);
    expect(row.paid).toBe(1);
  });
});
