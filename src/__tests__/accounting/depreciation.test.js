/**
 * Book depreciation: the amount of a period for each asset, and the draft
 * entry that records it. The tax deduction (CCA) is a separate schedule and is
 * not touched here.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';
import { buildAccountingDb } from './helpers/testSchema.js';
import {
  STRAIGHT_LINE, DEPRECIATION_SOURCE, DEPRECIATION_EXPENSE, monthsInService, accumulatedAt, depreciationFor, depreciationEntryLines,
  notDepreciated, periodKey, periodOfKey, dayBefore,
} from '../../utils/depreciation.mjs';
import { ADJUSTING_KIND, reversibleInJournal } from '../../utils/journalSources.mjs';

const require = createRequire(import.meta.url);
const { depreciationPreview, depreciationDraft, glPostEntry, glReverseEntry, glDeleteDraft, accountantPackageData } = require('../../db/database.js');
const { MIGRATIONS } = require('../../db/migrations.js');

const oven = { id: 1, name: 'Four', acquisition_date: '2026-03-20', acquisition_cost: 12000, book_method: STRAIGHT_LINE, book_life_months: 60, accumulated_account_id: 9 };

describe('DEP-001 the amount', () => {
  it('counts the month of purchase and only months that have ended', () => {
    expect(monthsInService(oven, '2026-03-19')).toBe(0);
    expect(monthsInService(oven, '2026-03-30')).toBe(0);
    expect(monthsInService(oven, '2026-03-31')).toBe(1);
    expect(monthsInService(oven, '2026-12-31')).toBe(10);
    expect(monthsInService(oven, '2027-02-28')).toBe(12);
    expect(monthsInService(oven, '2028-02-28')).toBe(23);   // 2028 is a leap year: February has not ended
    expect(monthsInService(oven, '2028-02-29')).toBe(24);
  });

  it('spreads the cost evenly and stops at the end of the life', () => {
    expect(accumulatedAt(oven, '2026-12-31')).toBe(200000);
    expect(accumulatedAt(oven, '2031-02-28')).toBe(1200000);
    expect(accumulatedAt(oven, '2040-12-31')).toBe(1200000);
    expect(monthsInService(oven, '2040-12-31')).toBe(60);
  });

  it('comes to the same cent month by month or once for the year', () => {
    const odd = { ...oven, acquisition_cost: 1000, book_life_months: 36, acquisition_date: '2026-01-10' };
    const year = depreciationFor([odd], { start: '2026-01-01', end: '2026-12-31' }).totalCents;
    let byMonth = 0;
    for (let m = 1; m <= 12; m++) {
      const mm = String(m).padStart(2, '0');
      const last = new Date(Date.UTC(2026, m, 0)).getUTCDate();
      byMonth += depreciationFor([odd], { start: `2026-${mm}-01`, end: `2026-${mm}-${last}` }).totalCents;
    }
    expect(byMonth).toBe(year);
    expect(year).toBe(Math.round(100000 * 12 / 36));
    // Over the whole life it comes to the cost exactly.
    expect(depreciationFor([odd], { start: '2026-01-01', end: '2030-12-31' }).totalCents).toBe(100000);
  });

  it('stops the month an asset is disposed of', () => {
    const sold = { ...oven, disposal_date: '2026-09-15' };
    expect(monthsInService(sold, '2026-12-31')).toBe(6);
    const r = depreciationFor([sold], { start: '2026-01-01', end: '2026-12-31' }).rows[0];
    expect(r).toMatchObject({ months: 6, amount_cents: 120000, remaining_cents: 1080000 });
    expect(depreciationFor([sold], { start: '2027-01-01', end: '2027-12-31' }).totalCents).toBe(0);
  });

  it('leaves out an asset nobody has set up, and says why', () => {
    expect(notDepreciated({ ...oven, book_method: null })).toBe('no_method');
    expect(notDepreciated({ ...oven, book_method: 'declining' })).toBe('no_method');
    expect(notDepreciated({ ...oven, book_life_months: 0 })).toBe('no_life');
    expect(notDepreciated({ ...oven, accumulated_account_id: null })).toBe('no_account');
    expect(notDepreciated({ ...oven, acquisition_cost: 0 })).toBe('no_cost');
    expect(notDepreciated(oven)).toBeNull();
    const { rows, totalCents } = depreciationFor([{ ...oven, book_method: null }], { start: '2026-01-01', end: '2026-12-31' });
    expect(rows[0]).toMatchObject({ skipped: 'no_method', amount_cents: 0 });
    expect(totalCents).toBe(0);
  });

  it('writes the expense once and each accumulated account once', () => {
    const rows = depreciationFor([oven, { ...oven, id: 2, name: 'Friteuse', acquisition_cost: 6000 }, { ...oven, id: 3, name: 'Camion', accumulated_account_id: 11, acquisition_cost: 30000 }],
      { start: '2026-01-01', end: '2026-12-31' }).rows;
    const lines = depreciationEntryLines(rows, 77);
    expect(lines).toEqual([
      { account_id: 77, debit_cents: 800000, credit_cents: 0, memo: null },
      { account_id: 9, debit_cents: 0, credit_cents: 300000, memo: 'Four, Friteuse' },
      { account_id: 11, debit_cents: 0, credit_cents: 500000, memo: 'Camion' },
    ]);
    expect(depreciationEntryLines([], 77)).toEqual([]);
  });

  it('keeps a period under one key', () => {
    expect(periodOfKey(periodKey('2026-01-01', '2026-12-31'))).toEqual({ start: '2026-01-01', end: '2026-12-31' });
    expect(periodOfKey('42')).toBeNull();
    expect(dayBefore('2026-01-01')).toBe('2025-12-31');
  });
});

describe('DEP-002 the entry', () => {
  let db;
  const acct = (n) => db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(n);
  const addAsset = (over = {}) => db.prepare(
    `INSERT INTO assets (name, coa_account_id, cca_class, acquisition_date, acquisition_cost, book_method, book_life_months, accumulated_account_id)
     VALUES (@name, @coa, '8', @date, @cost, @method, @life, @acc)`
  ).run({ name: 'Four', coa: acct('1500').id, date: '2026-03-20', cost: 12000, method: STRAIGHT_LINE, life: 60, acc: acct('1510').id, ...over }).lastInsertRowid;
  const YEAR = { start: '2026-01-01', end: '2026-12-31' };
  beforeEach(() => { db = buildAccountingDb(); });
  afterEach(() => { db.close(); });

  it('finds the expense account by its key, and by its number when the key was lost', () => {
    expect(acct('6700').system_key).toBe(DEPRECIATION_EXPENSE.key);
    addAsset();
    expect(depreciationPreview(YEAR, db).expenseAccount.account_number).toBe('6700');
    db.prepare(`UPDATE chart_of_accounts SET system_key=NULL WHERE account_number='6700'`).run();
    expect(depreciationPreview(YEAR, db).expenseAccount.account_number).toBe('6700');
    db.prepare(`UPDATE chart_of_accounts SET is_archived=1 WHERE account_number='6700'`).run();
    expect(depreciationDraft(YEAR, db)).toEqual({ ok: false, error: 'account_missing' });
  });

  it('shows each asset before anything is written', () => {
    addAsset();
    addAsset({ name: 'Chaise', method: null, life: null, acc: null });
    const p = depreciationPreview(YEAR, db);
    expect(p).toMatchObject({ ok: true, totalCents: 200000, notSet: 1, existing: null });
    expect(p.rows.map((r) => [r.name, r.amount_cents, r.skipped])).toEqual([['Four', 200000, null], ['Chaise', 0, 'no_method']]);
    expect(p.rows[0].accumulated_account.account_number).toBe('1510');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM journal_entries`).get().n).toBe(0);
    expect(depreciationPreview({ start: '2026-12-31', end: '2026-01-01' }, db)).toEqual({ ok: false, error: 'invalid_dates' });
  });

  it('writes one draft adjusting entry, dated the last day, that the owner posts', () => {
    addAsset();
    addAsset({ name: 'Camion', coa: acct('1560').id, acc: acct('1570').id, cost: 30000, date: '2026-01-05', life: 60 });
    const r = depreciationDraft(YEAR, db);
    expect(r).toMatchObject({ ok: true, totalCents: 200000 + 600000 });
    const entry = db.prepare(`SELECT * FROM journal_entries WHERE id=?`).get(r.entryId);
    expect(entry).toMatchObject({ status: 'draft', entry_kind: ADJUSTING_KIND, source_type: DEPRECIATION_SOURCE, entry_date: '2026-12-31' });
    expect(String(entry.source_id)).toBe('2026-01-01:2026-12-31');
    const lines = db.prepare(`SELECT c.account_number n, l.debit_cents d, l.credit_cents c FROM journal_lines l JOIN chart_of_accounts c ON c.id=l.account_id WHERE l.entry_id=? ORDER BY l.line_number`).all(r.entryId);
    // Assets come in the order they were bought: the truck (January) before the oven (March).
    expect(lines).toEqual([{ n: '6700', d: 800000, c: 0 }, { n: '1570', d: 0, c: 600000 }, { n: '1510', d: 0, c: 200000 }]);
    // A draft is in no balance.
    expect(accountantPackageData(YEAR, db).accounts.find((a) => a.account_number === '6700').debit_cents).toBe(0);
    glPostEntry(r.entryId, db);
    const after = accountantPackageData(YEAR, db);
    expect(after.accounts.find((a) => a.account_number === '6700').debit_cents).toBe(800000);
    expect(after.lines.every((l) => l.entry_kind === ADJUSTING_KIND)).toBe(true);
  });

  it('never counts the same months twice', () => {
    addAsset();
    const first = depreciationDraft(YEAR, db);
    expect(depreciationDraft(YEAR, db)).toMatchObject({ ok: false, error: 'already_prepared', existing: { entryNumber: first.entryNumber, status: 'draft' } });
    // Any dates that touch the year are refused too, a later year is not.
    expect(depreciationDraft({ start: '2026-07-01', end: '2027-06-30' }, db).error).toBe('already_prepared');
    expect(depreciationPreview({ start: '2027-01-01', end: '2027-12-31' }, db).existing).toBeNull();
    glPostEntry(first.entryId, db);
    expect(depreciationDraft(YEAR, db).error).toBe('already_prepared');
    expect(depreciationDraft({ start: '2027-01-01', end: '2027-12-31' }, db)).toMatchObject({ ok: true, totalCents: 240000 });
  });

  it('can be prepared again once the entry was deleted or reversed', () => {
    addAsset();
    const draft = depreciationDraft(YEAR, db);
    glDeleteDraft(draft.entryId, db);
    const again = depreciationDraft(YEAR, db);
    expect(again.ok).toBe(true);
    glPostEntry(again.entryId, db);
    expect(reversibleInJournal(db.prepare(`SELECT * FROM journal_entries WHERE id=?`).get(again.entryId))).toBe(true);
    glReverseEntry(again.entryId, 'wrong life', db);
    expect(depreciationPreview(YEAR, db).existing).toBeNull();
    expect(depreciationDraft(YEAR, db).ok).toBe(true);
  });

  it('says so when there is nothing to depreciate, or the month is closed', () => {
    expect(depreciationDraft(YEAR, db)).toEqual({ ok: false, error: 'nothing' });
    addAsset({ method: null });
    expect(depreciationDraft(YEAR, db)).toEqual({ ok: false, error: 'nothing' });
    addAsset();
    const dec = db.prepare(`SELECT id FROM accounting_periods WHERE start_date <= '2026-12-31' AND end_date >= '2026-12-31'`).get();
    if (dec) db.prepare(`UPDATE accounting_periods SET status='closed' WHERE id=?`).run(dec.id);
    else {
      // The month is created on first use: make it, then close it.
      const probe = depreciationDraft({ start: '2026-12-01', end: '2026-12-31' }, db);
      glDeleteDraft(probe.entryId, db);
      db.prepare(`UPDATE accounting_periods SET status='closed' WHERE start_date <= '2026-12-31' AND end_date >= '2026-12-31'`).run();
    }
    expect(depreciationDraft(YEAR, db)).toEqual({ ok: false, error: 'month_closed' });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM journal_entries`).get().n).toBe(0);
  });
});

describe('DEP-003 the database and the wiring', () => {
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../..', rel), 'utf8');

  it('adds the columns as an additive migration and keys the expense account once', () => {
    const m = MIGRATIONS.find((x) => x.version === 59);
    expect(m.restoreSafe).toBe(true);
    expect(String(m.up)).not.toMatch(/DROP |DELETE FROM|CREATE TABLE/);
    const db = buildAccountingDb();
    const cols = db.prepare(`PRAGMA table_info(assets)`).all().map((c) => c.name);
    for (const c of ['book_method', 'book_life_months', 'accumulated_account_id']) expect(cols).toContain(c);
    m.up(db); m.up(db);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM chart_of_accounts WHERE system_key='depreciation_expense'`).get().n).toBe(1);
    db.close();
  });

  it('is offered on the fixed assets screen and only ever drafts', () => {
    const main = read('main.js'), preload = read('preload.js');
    for (const ch of ['depreciation:preview', 'depreciation:draft']) { expect(main).toContain(`'${ch}'`); expect(preload).toContain(`'${ch}'`); }
    const dbSrc = read('src/db/database.js');
    const fn = dbSrc.slice(dbSrc.indexOf('function depreciationDraft('), dbSrc.indexOf('function ccaClassesList('));
    expect(fn).toContain('glDraftEntry(');
    expect(fn).not.toContain('glPostEntry(');
    const screen = read('src/components/BookDepreciationCard.jsx');
    expect(screen).toContain("Préparer l'écriture d'amortissement");
    expect(screen).toContain('Prepare the depreciation entry');
    expect(read('src/components/ImmobilisationsTab.jsx')).toContain('<BookDepreciationCard');
  });
});
