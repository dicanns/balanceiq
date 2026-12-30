/**
 * The reference company (tests/fixtures/accounting/reference-company), entered
 * through the application's own functions into an in-memory database. Used by
 * the reference test and by any test that needs a full, known set of books.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';
import { buildAccountingDb } from './testSchema.js';

const require = createRequire(import.meta.url);
const {
  ledgerSalesStartSet, dailyClosePost, dailyCloseUnpost, glDraftEntry, glPostEntry,
  bankAccountPostOpeningBalance, bankTransactionCategorize,
  supplierBillRecord, supplierBillPayByBankTransaction, invoiceBadDebtWriteOff,
} = require('../../../db/database.js');
const { ledgerSplit } = require('../../../services/ledgerSplit.js');

const DIR = path.resolve(__dirname, '../../../../tests/fixtures/accounting/reference-company');
const company = JSON.parse(fs.readFileSync(path.join(DIR, 'company.json'), 'utf8'));
const expected = JSON.parse(fs.readFileSync(path.join(DIR, 'expected.json'), 'utf8'));
const worksheet = fs.readFileSync(path.join(DIR, 'worksheet.csv'), 'utf8');

const files = () => ({ company, expected, worksheet });

export function loadReferenceCompany() {
  const refusals = [];
  const billIds = {};
  const lineIds = {};
  let db;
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

  return { db, company, expected, refusals, billIds, lineIds };
}
loadReferenceCompany.files = files;
