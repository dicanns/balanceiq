/**
 * TAXP: the GST/QST period.
 *   TAXP-001  the months the screen picks cover their last day
 *   TAXP-002  the same tax reported by the daily close and by a bank deposit is flagged
 *   TAXP-003  saving: one row per open period, nothing over a filed one
 *   TAXP-004  filing freezes the figures
 *   TAXP-005  the list says when the books moved since
 *   TAXP-006  the bank screen is told when the daily close already reports the sales
 *   TAXP-007  wiring and wording in both languages
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';
import { buildAccountingDb } from '../helpers/testSchema.js';
import {
  periodBounds, periodsOverlap, savedFiguresFrom, changeSinceSaved, doubleCountRisk,
} from '../../../utils/taxPeriod.mjs';

const require = createRequire(import.meta.url);
const {
  taxPeriodCompute, taxPeriodSave, taxPeriodMarkFiled, taxPeriodList, registerSalesNear,
  glDraftEntry, glPostEntry, bankTransactionCategorize,
} = require('../../../db/database.js');
const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../../../', rel), 'utf8');

let db;
beforeEach(() => { db = buildAccountingDb(); });
afterEach(() => { db?.close(); db = null; });

const acc = (n) => db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(n);

// A $100 invoice with $5.00 GST and $9.98 QST, posted on `date`.
function postInvoice(date) {
  const { entryId } = glDraftEntry({
    entry_date: date, description: 'Invoice', source_type: 'invoice', source_id: `F-${date}`,
    lines: [
      { account_id: acc('1100').id, debit_cents: 11498, credit_cents: 0 },
      { account_id: acc('4000').id, debit_cents: 0, credit_cents: 10000 },
      { account_id: acc('2100').id, debit_cents: 0, credit_cents: 500 },
      { account_id: acc('2110').id, debit_cents: 0, credit_cents: 998 },
    ],
  }, db);
  glPostEntry(entryId, db);
}
const setDays = (days) => db.prepare(`INSERT OR REPLACE INTO kv_store (key, value) VALUES ('dicann-v7', ?)`).run(JSON.stringify(days));
const posDay = (net) => ({ cashes: [{ posVentes: net, posTPS: net * 0.05, posTVQ: Math.round(net * 9.975) / 100 }] });
function depositAsSale(date, amount, tps, tvq) {
  const bank = db.prepare(
    `INSERT INTO bank_accounts (name, account_type, coa_account_id, opening_balance, opening_date) VALUES ('Chequing','chequing',?,0,'2026-01-01')`
  ).run(acc('1010').id).lastInsertRowid;
  const tx = db.prepare(
    `INSERT INTO bank_transactions (bank_account_id, transaction_date, description, amount) VALUES (?,?,?,?)`
  ).run(bank, date, 'DEPOSIT', amount).lastInsertRowid;
  bankTransactionCategorize(tx, acc('4000').id, null, { tpsPaid: tps, tvqPaid: tvq }, db);
  return tx;
}
const saveQ3 = (extra = {}) => taxPeriodSave({
  periodType: 'quarterly', periodStart: '2026-07', periodEnd: '2026-09',
  ...savedFiguresFrom(taxPeriodCompute('2026-07', '2026-09', db, { log: false })), ...extra,
}, db);

describe('TAXP-001 the months of a period', () => {
  it('a month becomes its first and its last day', () => {
    expect(periodBounds('2026-07', '2026-09')).toMatchObject({ start: '2026-07-01', end: '2026-09-30' });
    expect(periodBounds('2028-02', '2028-02')).toMatchObject({ start: '2028-02-01', end: '2028-02-29' });
    expect(periodBounds('2027-02', '2027-02').end).toBe('2027-02-28');
    expect(periodBounds('2026-10', '2026-12').end).toBe('2026-12-31');
  });

  it('a full date is kept, and nonsense is refused', () => {
    expect(periodBounds('2026-07-01', '2026-09-30')).toMatchObject({ start: '2026-07-01', end: '2026-09-30' });
    expect(() => periodBounds('', '2026-09')).toThrow();
    expect(() => periodBounds('2026-09', '2026-07')).toThrow();
    expect(() => periodBounds('July', 'September')).toThrow();
  });

  it('the last month of the period is on the return when the screen sends months', () => {
    for (const d of ['2026-07-15', '2026-08-15', '2026-09-15', '2026-09-30', '2026-10-01']) postInvoice(d);
    const asDays = taxPeriodCompute('2026-07-01', '2026-09-30', db, { log: false });
    const asMonths = taxPeriodCompute('2026-07', '2026-09', db, { log: false });
    expect(asDays.tpsCollectedFromInvoices).toBeCloseTo(20, 2);
    // Before the fix this was 10: September was left out.
    expect(asMonths.tpsCollectedFromInvoices).toBeCloseTo(20, 2);
    expect(asMonths.tvqCollectedFromInvoices).toBeCloseTo(39.92, 2);
    expect(asMonths.invoicedRevenue).toBeCloseTo(400, 2);
    expect(asMonths).toMatchObject({ periodStart: '2026-07-01', periodEnd: '2026-09-30' });
  });

  it('overlap is judged on days', () => {
    expect(periodsOverlap('2026-07', '2026-09', '2026-09', '2026-09')).toBe(true);
    expect(periodsOverlap('2026-07', '2026-09', '2026-10', '2026-12')).toBe(false);
    expect(periodsOverlap('2026-01', '2026-12', '2026-07', '2026-09')).toBe(true);
  });
});

describe('TAXP-002 the same tax twice', () => {
  it('is flagged when the daily close and a deposit coded as a sale both carry tax', () => {
    setDays({ '2026-07-10': posDay(1000) });
    depositAsSale('2026-07-12', 1149.75, 50, 99.75);
    const r = taxPeriodCompute('2026-07', '2026-09', db, { log: false });
    expect(r.tpsCollectedFromRegister).toBeCloseTo(50, 2);
    expect(r.tpsCollectedFromBank).toBeCloseTo(50, 2);
    expect(r.bankSaleCount).toBe(1);
    expect(r.doubleCountRisk).toBe(true);
    // The warning does not change the figure: the owner decides which line is right.
    expect(r.tpsCollected).toBeCloseTo(100, 2);
  });

  it('is not flagged for a till alone, or for a deposit alone', () => {
    setDays({ '2026-07-10': posDay(1000) });
    expect(taxPeriodCompute('2026-07', '2026-09', db, { log: false }).doubleCountRisk).toBe(false);
    setDays({});
    depositAsSale('2026-07-12', 1149.75, 50, 99.75);
    expect(taxPeriodCompute('2026-07', '2026-09', db, { log: false }).doubleCountRisk).toBe(false);
  });

  it('a deposit coded as a sale with no tax is not a risk', () => {
    setDays({ '2026-07-10': posDay(1000) });
    depositAsSale('2026-07-12', 1149.75, 0, 0);
    const r = taxPeriodCompute('2026-07', '2026-09', db, { log: false });
    expect(r.doubleCountRisk).toBe(false);
    expect(r.tpsCollected).toBeCloseTo(50, 2);
  });

  it('the rule itself', () => {
    expect(doubleCountRisk({ tpsCollectedFromRegister: 5, tpsCollectedFromBank: 5 })).toBe(true);
    expect(doubleCountRisk({ tvqCollectedFromRegister: 5, tvqCollectedFromBank: 0 })).toBe(false);
    expect(doubleCountRisk(null)).toBe(false);
  });
});

describe('TAXP-003 saving a period', () => {
  it('saving the same open period again replaces its figures: one row', () => {
    postInvoice('2026-07-15');
    const a = saveQ3();
    postInvoice('2026-08-15');
    const b = saveQ3();
    expect(a.ok).toBe(true);
    expect(b.id).toBe(a.id);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM tax_periods`).get().n).toBe(1);
    expect(b.tps_collected).toBeCloseTo(10, 2);
  });

  it('nothing is saved over a filed period, by id or by its months', () => {
    postInvoice('2026-07-15');
    const a = saveQ3();
    expect(taxPeriodMarkFiled(a.id, 'RQ-123', null, db).ok).toBe(true);
    const before = db.prepare(`SELECT * FROM tax_periods`).all();

    expect(taxPeriodSave({ id: a.id, tpsCollected: 999 }, db)).toMatchObject({ ok: false, code: 'period_filed' });
    expect(saveQ3()).toMatchObject({ ok: false, code: 'overlaps_filed', periodStart: '2026-07', periodEnd: '2026-09' });
    // One month of the filed quarter, and a year that contains it.
    expect(taxPeriodSave({ periodType: 'monthly', periodStart: '2026-09', periodEnd: '2026-09' }, db).code).toBe('overlaps_filed');
    expect(taxPeriodSave({ periodType: 'annual', periodStart: '2026-01', periodEnd: '2026-12' }, db).code).toBe('overlaps_filed');
    expect(db.prepare(`SELECT * FROM tax_periods`).all()).toEqual(before);

    // The next quarter is free.
    expect(taxPeriodSave({ periodStart: '2026-10', periodEnd: '2026-12' }, db).ok).toBe(true);
  });

  it('refuses a period that is not one, and an id that does not exist', () => {
    expect(taxPeriodSave({ periodStart: 'x', periodEnd: 'y' }, db)).toMatchObject({ ok: false, code: 'bad_period' });
    expect(taxPeriodSave({ id: 999, tpsCollected: 1 }, db)).toMatchObject({ ok: false, code: 'not_found' });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM tax_periods`).get().n).toBe(0);
  });
});

describe('TAXP-004 filing freezes the period', () => {
  it('keeps what was filed and what the books said that day', () => {
    postInvoice('2026-07-15');
    const a = saveQ3();
    const f = taxPeriodMarkFiled(a.id, 'RQ-123', null, db);
    expect(f).toMatchObject({ ok: true, status: 'filed', confirmation_number: 'RQ-123' });
    const snap = JSON.parse(f.snapshot_json);
    expect(snap.filed.netTpsOwed).toBeCloseTo(5, 2);
    expect(snap.booksAtFiling.netTpsOwed).toBeCloseTo(5, 2);
    expect(snap.filedAt).toBe(f.filed_at);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action='period_filed'`).get().n).toBe(1);
  });

  it('filing twice is refused and writes nothing', () => {
    const a = saveQ3();
    taxPeriodMarkFiled(a.id, 'RQ-1', null, db);
    const before = db.prepare(`SELECT * FROM tax_periods`).all();
    expect(taxPeriodMarkFiled(a.id, 'RQ-2', null, db)).toMatchObject({ ok: false, code: 'already_filed' });
    expect(taxPeriodMarkFiled(999, 'RQ-2', null, db)).toMatchObject({ ok: false, code: 'not_found' });
    expect(db.prepare(`SELECT * FROM tax_periods`).all()).toEqual(before);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action='period_filed'`).get().n).toBe(1);
  });

  it('the database itself refuses a change to a filed figure, date or status', () => {
    const a = saveQ3();
    taxPeriodMarkFiled(a.id, null, null, db);
    for (const sql of [
      `UPDATE tax_periods SET tps_collected = 1`,
      `UPDATE tax_periods SET net_tvq_owed = 1`,
      `UPDATE tax_periods SET supplies = 1`,
      `UPDATE tax_periods SET period_end = '2026-12'`,
      `UPDATE tax_periods SET status = 'open'`,
      `UPDATE tax_periods SET snapshot_json = NULL`,
      `UPDATE tax_periods SET filed_at = NULL`,
    ]) {
      expect(() => db.prepare(sql).run(), sql).toThrow(/filed tax period cannot be changed/);
    }
  });

  it('the confirmation number and a note can still be added afterwards', () => {
    const a = saveQ3();
    taxPeriodMarkFiled(a.id, null, null, db);
    db.prepare(`UPDATE tax_periods SET confirmation_number='RQ-9', notes='paid by cheque', paid_at='2026-10-31' WHERE id=?`).run(a.id);
    expect(db.prepare(`SELECT confirmation_number FROM tax_periods WHERE id=?`).get(a.id).confirmation_number).toBe('RQ-9');
  });

  it('an open period is not frozen', () => {
    const a = saveQ3();
    expect(() => db.prepare(`UPDATE tax_periods SET tps_collected = 1 WHERE id=?`).run(a.id)).not.toThrow();
  });
});

describe('TAXP-005 the books moved since', () => {
  it('nothing is reported while the books agree with the period', () => {
    postInvoice('2026-07-15');
    saveQ3();
    expect(taxPeriodList(db)[0].changed).toBe(null);
  });

  it('an invoice added to a filed month shows as a difference; the filed figures stay', () => {
    postInvoice('2026-07-15');
    const a = saveQ3();
    taxPeriodMarkFiled(a.id, null, null, db);
    postInvoice('2026-09-20');
    const [p] = taxPeriodList(db);
    expect(p.status).toBe('filed');
    expect(p.net_tps_owed).toBeCloseTo(5, 2);
    expect(p.changed).toEqual({ gst: 5, qst: 9.98 });
  });

  it('an open period saved before a change says so too', () => {
    postInvoice('2026-07-15');
    saveQ3();
    postInvoice('2026-08-15');
    expect(taxPeriodList(db)[0].changed).toEqual({ gst: 5, qst: 9.98 });
    saveQ3();
    expect(taxPeriodList(db)[0].changed).toBe(null);
  });

  it('listing computes without writing the calculation log', () => {
    saveQ3();
    const n = () => db.prepare(`SELECT COUNT(*) AS n FROM tax_calc_log`).get().n;
    const before = n();
    taxPeriodList(db);
    expect(n()).toBe(before);
  });

  it('the comparison itself', () => {
    expect(changeSinceSaved({ net_tps_owed: 5, net_tvq_owed: 9.98 }, { netTpsOwed: 5.004, netTvqOwed: 9.98 })).toBe(null);
    expect(changeSinceSaved({ net_tps_owed: 5, net_tvq_owed: 9.98 }, { netTpsOwed: 3, netTvqOwed: 9.98 })).toEqual({ gst: -2, qst: 0 });
    expect(changeSinceSaved(null, {})).toBe(null);
  });
});

describe('TAXP-006 the daily close near a deposit', () => {
  it('reports the days with sales in the week up to the deposit', () => {
    setDays({ '2026-07-01': posDay(100), '2026-07-08': posDay(100), '2026-07-10': posDay(200), '2026-07-13': posDay(100) });
    const r = registerSalesNear('2026-07-12', db);
    expect(r).toMatchObject({ days: 2, from: '2026-07-08', to: '2026-07-10' });
    expect(r.gst).toBeCloseTo(15, 2);
    expect(r.qst).toBeCloseTo(29.93, 2);
  });

  it('says nothing for a business with no daily close, or a date that is not one', () => {
    expect(registerSalesNear('2026-07-12', db).days).toBe(0);
    setDays({ '2026-07-10': posDay(200) });
    expect(registerSalesNear('', db).days).toBe(0);
    expect(registerSalesNear('12/07/2026', db).days).toBe(0);
    expect(registerSalesNear('2026-08-30', db).days).toBe(0);
  });
});

describe('TAXP-007 wiring', () => {
  const TAXES = read('src/components/TaxPeriodTab.jsx');
  const BANK = read('src/components/BanqueTab.jsx');
  const MAIN = read('main.js');
  const PRELOAD = read('preload.js');

  it('every new line of the Taxes screen exists in French and in English', () => {
    for (const key of ['collectedSources', 'doubleCountTitle', 'doubleCount', 'filedFrozen', 'refusedFiled', 'refusedOverlap', 'refusedOther', 'changedOpen', 'changedFiled']) {
      expect((TAXES.match(new RegExp(`\\n    ${key}:`, 'g')) || []).length, key).toBe(2);
    }
    expect((BANK.match(/\n    taxSaleRegisterWarn:/g) || []).length).toBe(2);
  });

  it('the screen shows a refusal instead of "saved"', () => {
    expect(TAXES).toMatch(/saved && saved\.ok === false/);
    expect(TAXES).toMatch(/filed && filed\.ok === false/);
    expect(TAXES).toMatch(/computed\.doubleCountRisk &&/);
    expect(TAXES).toMatch(/\.\.\.savedFiguresFrom\(computed\)/);
    // The old silent catch on "Mark as filed" is gone.
    expect(TAXES).not.toMatch(/catch \(e\) \{\}/);
  });

  it('the bank screen asks before a deposit is coded as a sale', () => {
    expect(BANK).toMatch(/window\.api\.tax\.registerSalesNear\(/);
    expect(MAIN).toMatch(/ipcMain\.handle\('tax:registerSalesNear'/);
    expect(PRELOAD).toMatch(/registerSalesNear: \(date\)\s+=> ipcRenderer\.invoke\('tax:registerSalesNear', date\)/);
  });
});
