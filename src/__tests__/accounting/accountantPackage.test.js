/**
 * The package for the accountant, built on the reference company.
 *
 * The reference company's books are worked out without the application
 * (tests/fixtures/accounting/reference-company). Here the package is built
 * from them and every report is held to the same figures: the trial balance to
 * the cent, each report against the trial balance, the GIFI summary in whole
 * dollars, the files a spreadsheet and a ZIP reader open.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadReferenceCompany } from './helpers/referenceCompany.js';
import { buildAccountingDb } from './helpers/testSchema.js';
import {
  buildPackage, trialBalanceOf, receivablesAt, ageBucket, csvOf, packageFiles, workbookSheets, packageName,
  readAdjustingEntries, PRIOR_RESULTS_KEY,
} from '../../utils/accountantPackage.mjs';
import { gifiStatement, gifiSection, gifiName, isAssignableGifi, gifiFitsType, wholeDollars, GIFI_TOTALS, GIFI_MAPPING_REVIEWED } from '../../utils/gifi.mjs';
import { GIFI_CODES } from '../../utils/gifiCodes.mjs';
import { zipFiles, unzipFiles, crc32, safeZipName } from '../../utils/zipStore.mjs';
import { parseCsvLines } from '../../utils/importParse.mjs';
import { ADJUSTING_KIND, sourceLabel } from '../../utils/journalSources.mjs';

const require = createRequire(import.meta.url);
const {
  accountantPackageData, adjustingEntriesDraft, coaSetGifi, coaSuggestGifi, glPostEntry, glDraftEntry, glReverseEntry, trialBalance,
} = require('../../db/database.js');
const { MIGRATIONS, GIFI_STANDARD } = require('../../db/migrations.js');

const { company, expected } = loadReferenceCompany.files();
const START = expected.period.firstDay, END = expected.period.lastDay;
// The fixture's invoices in the shape the application keeps them.
const invoiceDocs = () => company.invoices.map((inv) => ({
  numero: inv.id, date: inv.date, clientId: inv.customer, statut: 'Envoyée', totalCents: inv.totalCents,
  paiements: [
    ...company.payments.filter((p) => p.invoiceId === inv.id).map((p) => ({ date: p.date, montant: p.amountCents / 100 })),
    ...(company.badDebt.invoiceId === inv.id ? [{ date: company.badDebt.date, montant: company.badDebt.amountCents / 100, badDebt: true }] : []),
  ],
}));
const receivables = (end = END) => receivablesAt(invoiceDocs(), { end, totalOf: (f) => f.totalCents / 100, customerName: (id) => id });
const pkgOf = (db, lang = 'en', range = { start: START, end: END }) => buildPackage(accountantPackageData(range, db), {
  lang, company: company.name, appVersion: 'test', madeOn: '2026-04-02', receivables: receivables(range.end), sourceLabel,
});
const checkOf = (pkg, key) => pkg.checks.find((c) => c.key === key);
const sheetOf = (pkg, key) => pkg.sheets.find((s) => s.key === key).rows;

let db;
beforeAll(() => { ({ db } = loadReferenceCompany()); });
afterAll(() => { db?.close(); db = null; });

describe('PKG-001 the figures come from the ledger', () => {
  it('holds every account at the balance worked out by hand', () => {
    const data = accountantPackageData({ start: START, end: END }, db);
    expect(data.ok).toBe(true);
    const closing = Object.fromEntries(trialBalanceOf(data).filter((r) => r.closing !== 0).map((r) => [r.number, r.closing]));
    expect(closing).toEqual(expected.trialBalance);
    // An account that moved and came back to nothing is still on the trial balance.
    const emptied = trialBalanceOf(data).filter((r) => r.closing === 0);
    expect(emptied.every((r) => r.debit > 0 && r.debit === r.credit)).toBe(true);
  });

  it('agrees with the trial balance the Ledger screen shows', () => {
    const data = accountantPackageData({ start: START, end: END }, db);
    const shown = Object.fromEntries(trialBalance(END, { _db: db }).filter((r) => r.balance_cents !== 0).map((r) => [r.account_number, r.balance_cents]));
    expect(Object.fromEntries(trialBalanceOf(data).filter((r) => r.closing !== 0).map((r) => [r.number, r.closing]))).toEqual(shown);
  });

  it('refuses dates it cannot read', () => {
    expect(accountantPackageData({ start: '2026-01-01', end: '2025-12-31' }, db)).toEqual({ ok: false, error: 'invalid_dates' });
    expect(accountantPackageData({ start: 'janvier', end: END }, db).ok).toBe(false);
    expect(accountantPackageData({}, db).ok).toBe(false);
  });

  it('leaves drafts out and says how many there are', () => {
    const data = accountantPackageData({ start: START, end: END }, db);
    expect(data.drafts).toBe(0);
    expect(data.lines.every((l) => l.status === 'posted' || l.status === 'reversed')).toBe(true);
  });
});

describe('PKG-002 every report agrees with the trial balance', () => {
  it.each(['fr', 'en'])('passes every check (%s)', (lang) => {
    const pkg = pkgOf(db, lang);
    expect(pkg.ok).toBe(true);
    for (const key of ['tbOpening', 'tbMovement', 'tbClosing', 'ledger', 'income', 'balance', 'gifi', 'adjusting']) {
      expect(checkOf(pkg, key), key).toMatchObject({ ok: true, differenceCents: 0 });
    }
  });

  it('comes to the net income and balances worked out by hand', () => {
    const { summary } = pkgOf(db);
    expect(summary.revenue).toBe(expected.income.revenue);
    expect(summary.costOfSales).toBe(expected.income.costOfSales);
    expect(summary.expenses).toBe(expected.income.expenses);
    expect(summary.netIncome).toBe(expected.income.netIncome);
    expect(summary.assets).toBe(summary.liabilities + summary.equity);
  });

  it('lists the unpaid invoices and they come to account 1100', () => {
    const pkg = pkgOf(db);
    expect(checkOf(pkg, 'receivables')).toMatchObject({ ok: true });
    expect(receivables().reduce((s, r) => s + r.amount_cents, 0)).toBe(expected.balances.receivable);
  });

  it('shows the payables against account 2010 and says what they differ by', () => {
    // The bill paid in two parts is still listed whole: a bill is settled in
    // full or not at all (plan item 4.3). The package says so, it does not hide it.
    const pkg = pkgOf(db);
    const c = checkOf(pkg, 'payables');
    expect(c.strict).toBe(false);
    expect(c.ok).toBe(false);
    const parts = company.bankLines.filter((l) => l.do.account === '2010');
    expect(parts.length).toBeGreaterThan(0);
    expect(c.differenceCents).toBe(parts.reduce((sum, l) => sum + Math.round(Math.abs(l.amount) * 100), 0));
    expect(pkg.notes.join(' ')).toMatch(/2010/);
    expect(pkg.ok).toBe(true);
  });

  it('fails its own check when a report is given a wrong figure', () => {
    const data = accountantPackageData({ start: START, end: END }, db);
    const broken = { ...data, lines: data.lines.slice(1) };
    const pkg = buildPackage(broken, { lang: 'en', receivables: receivables() });
    expect(checkOf(pkg, 'ledger').ok).toBe(false);
    expect(pkg.ok).toBe(false);
    const tilted = { ...data, accounts: data.accounts.map((a) => (a.account_number === '1010' ? { ...a, debit_cents: a.debit_cents + 1 } : a)) };
    const off = buildPackage(tilted, { lang: 'en', receivables: receivables() });
    expect(checkOf(off, 'tbClosing').differenceCents).toBe(1);
    expect(checkOf(off, 'balance').ok).toBe(false);
    expect(checkOf(off, 'gifi').ok).toBe(false);
    expect(off.readme).toMatch(/DIFFERENCE 0\.01/);
  });

  it('carries earlier results on their own line when the year starts later', () => {
    const range = { start: '2026-03-01', end: END };
    const data = accountantPackageData(range, db);
    const tb = trialBalanceOf(data);
    const prior = tb.find((r) => r.key === PRIOR_RESULTS_KEY);
    expect(prior).toBeTruthy();
    expect(tb.filter((r) => ['revenue', 'cogs', 'expense'].includes(r.type)).every((r) => r.opening === 0)).toBe(true);
    const pkg = pkgOf(db, 'en', range);
    expect(pkg.ok).toBe(true);
    // The whole quarter's result is the earlier result plus this month's.
    expect(-prior.closing + pkg.summary.netIncome).toBe(expected.income.netIncome);
    expect(pkg.notes.join(' ')).toMatch(/earlier years/);
  });

  it('lists the day that was reopened, with the reason given', () => {
    const rows = sheetOf(pkgOf(db, 'en'), 'reopened');
    expect(rows).toHaveLength(2);
    expect(rows[1].slice(0, 3)).toEqual(['Day', company.reopened.date, company.reopened.date]);
    expect(rows[1][5]).toBe(company.reopened.reason);
  });

  it('says when till sales are not in the ledger for the whole period', () => {
    const data = accountantPackageData({ start: START, end: END }, db);
    expect(buildPackage(data, { lang: 'en' }).notes.join(' ')).not.toMatch(/Daily closes/);
    expect(buildPackage({ ...data, closesInLedgerFrom: null }, { lang: 'en' }).notes.join(' ')).toMatch(/Daily closes are not posted/);
    expect(buildPackage({ ...data, closesInLedgerFrom: '2026-02-01' }, { lang: 'fr' }).notes.join(' ')).toMatch(/depuis le 2026-02-01/);
  });
});

describe('PKG-003 GIFI', () => {
  it('gives every account of the reference company a code and balances in whole dollars', () => {
    const { gifi } = pkgOf(db);
    expect(gifi.withoutCode).toEqual([]);
    expect(gifi.differenceCents).toBe(0);
    const T = gifi.totals;
    expect(T.assets).toBe(T.liabilities + T.equity);
    expect(T.liabilitiesAndEquity).toBe(T.assets);
    expect(T.totalExpenses).toBe(T.costOfSales + T.operating);
    expect(T.netNonFarming).toBe(T.revenue - T.totalExpenses);
    expect(T.retainedEnd).toBe(T.retainedStart + T.netIncome + T.retainedMoves + gifi.rounding);
    // Rounding can move half a dollar a line, never more.
    expect(Math.abs(gifi.rounding)).toBeLessThanOrEqual(Math.ceil(gifi.lineCount / 2));
    expect(Math.abs(T.netIncome - expected.income.netIncome / 100)).toBeLessThanOrEqual(Math.ceil(gifi.lineCount / 2));
  });

  it('puts the mandatory totals on the sheet under their official names', () => {
    const rows = sheetOf(pkgOf(db, 'en'), 'gifi');
    const codes = rows.map((r) => r[0]);
    for (const code of ['2599', '3499', '3620', '3640', '3660', '3680', '3849', '8089', '8299', '8518', '9367', '9368', '9369', '9999']) expect(codes, code).toContain(code);
    expect(rows.find((r) => r[0] === '2599')[1]).toBe('Total assets');
    expect(sheetOf(pkgOf(db, 'fr'), 'gifi').find((r) => r[0] === '2599')[1]).toBe("Total de l'actif");
    expect(rows.find((r) => r[0] === '3849')[2]).toBe(rows.find((r) => r[0] === '3600')[2]);
    expect(rows.slice(1).every((r) => r[2] === '' || Number.isInteger(r[2]))).toBe(true);
  });

  it('nets returns into sales and shows accumulated amortization as a negative', () => {
    const s = gifiStatement([
      { number: '4000', gifi: '8000', type: 'revenue', opening: 0, closing: -1000000 },
      { number: '4100', gifi: '8000', type: 'revenue', opening: 0, closing: 25000 },
      { number: '1500', gifi: '1740', type: 'asset', opening: 500000, closing: 500000 },
      { number: '1510', gifi: '1741', type: 'asset', opening: 0, closing: -100000 },
      { number: '6700', gifi: '8670', type: 'expense', opening: 0, closing: 100000 },
      { number: '1010', gifi: '1002', type: 'asset', opening: 0, closing: 975000 },
      { number: '3000', gifi: '3500', type: 'equity', opening: -500000, closing: -500000 },
    ]);
    expect(s.totals.sales).toBe(9750);
    expect(s.sections.asset.find((l) => l.code === '1741').dollars).toBe(-1000);
    expect(s.totals).toMatchObject({ assets: 13750, liabilities: 0, otherEquity: 5000, retainedEnd: 8750, netIncome: 8750 });
    expect(s.rounding).toBe(0);
    expect(s.differenceCents).toBe(0);
  });

  it('counts an account without a code on the side of its own type, and names it', () => {
    const s = gifiStatement([
      { number: '1010', gifi: '1002', type: 'asset', opening: 0, closing: 5000 },
      { number: '3200', gifi: '', type: 'equity', opening: 0, closing: 2000 },
      { number: '4000', gifi: '8000', type: 'revenue', opening: 0, closing: -7000 },
    ]);
    expect(s.withoutCode).toEqual(['3200']);
    expect(s.totals).toMatchObject({ assets: 50, otherEquity: -20, retainedEnd: 70, netIncome: 70 });
    expect(s.differenceCents).toBe(0);
  });

  it('follows the code, not the account type, when they sit on different sides', () => {
    // Money the owner lent the company, kept in an equity account, is a liability to the CRA.
    const s = gifiStatement([
      { number: '1010', gifi: '1002', type: 'asset', opening: 100000, closing: 100000 },
      { number: '3300', gifi: '3260', type: 'equity', opening: -100000, closing: -100000 },
    ]);
    expect(s.totals).toMatchObject({ assets: 1000, liabilities: 1000, equity: 0 });
  });

  it('treats what retained earnings held at the start as the opening figure, and an entry to it as another item', () => {
    const s = gifiStatement([
      { number: '1010', gifi: '1002', type: 'asset', opening: 300000, closing: 250000 },
      { number: '3100', gifi: '3600', type: 'equity', opening: -300000, closing: -250000 },
    ]);
    expect(s.totals.retainedStart).toBe(3000);
    expect(s.sections.retained).toEqual([expect.objectContaining({ code: GIFI_TOTALS.otherRetained, dollars: -500 })]);
    expect(s.totals.retainedEnd).toBe(2500);
    expect(s.rounding).toBe(0);
  });

  it('rounds half a dollar the same way on both sides', () => {
    expect(wholeDollars(150)).toBe(2);
    expect(wholeDollars(-150)).toBe(-2);
    expect(wholeDollars(149)).toBe(1);
    expect(wholeDollars(-49)).toBe(-0);
  });

  it('knows the list of the guide and refuses a total or an unknown code on an account', () => {
    expect(Object.keys(GIFI_CODES).length).toBeGreaterThan(700);
    expect(gifiName('1001', 'en')).toBe('Cash');
    expect(gifiName('1001', 'fr')).toBe('Encaisse');
    expect(gifiName('9271', 'fr')).toBe('Écarts de caisse');
    expect(isAssignableGifi('1002')).toBe(true);
    expect(isAssignableGifi('3600')).toBe(true);
    for (const code of ['2599', '3499', '3620', '3849', '8299', '9368', '9999', '1234', '', 'abcd', '9370', '7000']) expect(isAssignableGifi(code), code).toBe(false);
    expect(gifiSection('8320')).toBe('costOfSales');
    expect(gifiSection('9270')).toBe('expense');
    expect(gifiFitsType('2680', 'liability')).toBe(true);
    expect(gifiFitsType('2680', 'asset')).toBe(false);
    for (const names of Object.values(GIFI_CODES)) { expect(names[0]).toBeTruthy(); expect(names[1]).toBeTruthy(); }
  });

  it('says the suggested codes have not been reviewed until an accountant has signed them off', () => {
    expect(GIFI_MAPPING_REVIEWED).toBe(false);
    expect(pkgOf(db, 'en').notes.join(' ')).toMatch(/have not been reviewed by an accountant/);
    expect(pkgOf(db, 'fr').notes.join(' ')).toMatch(/n'ont pas été revus par un comptable/);
  });
});

describe('PKG-004 the standard codes', () => {
  it('names only codes of the guide that fit the account they go on', () => {
    const fresh = buildAccountingDb();
    for (const [number, name, code] of GIFI_STANDARD) {
      const acct = fresh.prepare(`SELECT name_fr, type, gifi_code FROM chart_of_accounts WHERE account_number=?`).get(number);
      expect(acct, number).toBeTruthy();
      expect(acct.name_fr, number).toBe(name);
      expect(acct.gifi_code, number).toBe(code);
      expect(isAssignableGifi(code), `${number} ${code}`).toBe(true);
      expect(gifiFitsType(code, acct.type), `${number} ${code}`).toBe(true);
    }
    const without = fresh.prepare(`SELECT account_number FROM chart_of_accounts WHERE gifi_code IS NULL ORDER BY account_number`).all().map((r) => r.account_number);
    // Drawings, contributions and the inventory change wait for an accountant.
    expect(without).toEqual(['3200', '3300', '5100']);
    fresh.close();
  });

  it('seeds a code only where the account still carries its standard name', () => {
    const fresh = buildAccountingDb();
    fresh.prepare(`UPDATE chart_of_accounts SET gifi_code=NULL`).run();
    fresh.prepare(`UPDATE chart_of_accounts SET name_fr='Machines de production' WHERE account_number='1500'`).run();
    fresh.prepare(`UPDATE chart_of_accounts SET gifi_code='9270' WHERE account_number='6900'`).run();
    fresh.prepare(`UPDATE chart_of_accounts SET gifi_code='8230' WHERE account_number='4000'`).run();
    MIGRATIONS.find((m) => m.version === 58).up(fresh);
    const code = (n) => fresh.prepare(`SELECT gifi_code FROM chart_of_accounts WHERE account_number=?`).get(n).gifi_code;
    expect(code('1500')).toBeNull();
    expect(code('1010')).toBe('1002');
    expect(code('4000')).toBe('8230');   // a code already chosen is kept

    // "Suggest codes" fills the renamed account, and only what is empty.
    const r = coaSuggestGifi(fresh);
    expect(r.filled).toEqual([{ account_number: '1500', gifi_code: '1740' }]);
    expect(code('4000')).toBe('8230');
    expect(coaSuggestGifi(fresh).filled).toEqual([]);
    fresh.close();
  });

  it('keeps only a code an account may carry', () => {
    const fresh = buildAccountingDb();
    const id = fresh.prepare(`SELECT id FROM chart_of_accounts WHERE account_number='3200'`).get().id;
    expect(coaSetGifi(id, '3701', fresh)).toEqual({ ok: true, gifi_code: '3701' });
    expect(coaSetGifi(id, '3620', fresh)).toEqual({ ok: false, error: 'unknown_gifi' });
    expect(coaSetGifi(id, '12', fresh)).toEqual({ ok: false, error: 'unknown_gifi' });
    expect(fresh.prepare(`SELECT gifi_code FROM chart_of_accounts WHERE id=?`).get(id).gifi_code).toBe('3701');
    expect(coaSetGifi(id, ' ', fresh)).toEqual({ ok: true, gifi_code: null });
    expect(coaSetGifi(999999, '1001', fresh)).toEqual({ ok: false, error: 'not_found' });
    fresh.close();
  });

  it('is a migration a backup from before it can be restored over', () => {
    const m = MIGRATIONS.find((x) => x.version === 58);
    expect(m.restoreSafe).toBe(true);
    // Additive only: it creates and drops nothing.
    expect(String(m.up)).not.toMatch(/DROP |DELETE FROM|CREATE TABLE/);
  });
});

describe('PKG-005 the files', () => {
  const read = (pkg, key) => parseCsvLines(packageFiles(pkg).find((f) => f.name === pkg.words.files[key]).data).rows;

  it('writes one file per report, an index and a template, named in the language asked', () => {
    const fr = packageFiles(pkgOf(db, 'fr')).map((f) => f.name);
    const en = packageFiles(pkgOf(db, 'en')).map((f) => f.name);
    expect(fr).toHaveLength(14);
    expect(en).toHaveLength(14);
    expect(fr[0]).toBe('00_LISEZ-MOI.txt');
    expect(en[0]).toBe('00_READ-ME.txt');
    expect(en).toContain('01_trial_balance.csv');
    expect(fr).toContain('01_balance_de_verification.csv');
    expect(new Set(fr).size).toBe(14);
  });

  it('writes a trial balance a spreadsheet reads back to the same totals', () => {
    const rows = read(pkgOf(db, 'en'), 'tb');
    expect(rows[0].slice(0, 4)).toEqual(['Account', 'Name', 'Type', 'GIFI code']);
    const body = rows.slice(1, -1);
    const sum = (col) => body.reduce((s, r) => s + Math.round(Number(r[col] || 0) * 100), 0);
    expect(sum(8)).toBe(sum(9));
    expect(sum(6)).toBe(sum(7));
    const cash = body.find((r) => r[0] === '1010');
    expect(cash[8]).toBe((expected.trialBalance['1010'] / 100).toFixed(2));
    expect(cash[3]).toBe('1002');
    const total = rows[rows.length - 1];
    expect(Math.round(Number(total[8]) * 100)).toBe(sum(8));
  });

  it('writes every ledger line with the document it came from', () => {
    const data = accountantPackageData({ start: START, end: END }, db);
    const rows = read(pkgOf(db, 'en'), 'ledger');
    expect(rows.length).toBe(data.lines.length + 1);
    expect(rows[0]).toEqual(['Date', 'Entry', 'Kind', 'Source', 'Document', 'Description', 'Account', 'Name', 'Debit', 'Credit', 'Memo', 'Status', 'Reverses']);
    const close = rows.find((r) => r[4].startsWith('daily_close:'));
    expect(close[3]).toBe('Daily close');
    expect(close[4]).toMatch(/^daily_close:2026-\d\d-\d\d$/);
    // The reopened day shows its reversal and the entry it reverses.
    expect(rows.some((r) => r[11] === 'Reversed')).toBe(true);
    expect(rows.some((r) => r[12])).toBe(true);
  });

  it('starts with a byte order mark, uses a point for decimals and never lets a cell run as a formula', () => {
    const csv = csvOf([['Name', 'Amount'], ['=HYPERLINK("http://x")', { c: 123456 }], ['Dupont, Jean "JD"', { c: -5 }], ['+1 514', 7]]);
    expect(csv.charCodeAt(0)).toBe(0xFEFF);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[1]).toMatch(/^"?'=HYPERLINK/);
    expect(lines[1].endsWith(',1234.56')).toBe(true);
    expect(lines[2]).toBe('"Dupont, Jean ""JD""",-0.05');
    expect(lines[3]).toMatch(/^"?'\+1 514"?,7$/);
  });

  it('gives the workbook numbers, not text, and a sheet per report with a short name', () => {
    const sheets = workbookSheets(pkgOf(db, 'fr'));
    expect(sheets).toHaveLength(12);
    for (const s of sheets) expect(s.name.length).toBeLessThanOrEqual(31);
    expect(new Set(sheets.map((s) => s.name)).size).toBe(12);
    const tb = sheets[0].rows;
    const cash = tb.find((r) => r[0] === '1010');
    expect(cash[8]).toBe(expected.trialBalance['1010'] / 100);
  });

  it('puts the checks and the warning in the index', () => {
    const pkg = pkgOf(db, 'en');
    expect(pkg.readme).toContain('Package for your accountant');
    expect(pkg.readme).toContain(company.name);
    expect(pkg.readme).toContain(`Fiscal period from ${START} to ${END}`);
    expect(pkg.readme).toContain('This package holds the full books of the period');
    expect(pkg.readme).toMatch(/\[OK\] Trial balance: the closing balances/);
    expect(pkg.readme).toMatch(/\[DIFFERENCE -?\d+\.\d\d\] Payables aging and account 2010/);
    expect(pkgOf(db, 'fr').readme).toContain('Dossier pour votre comptable');
  });

  it('names the ZIP after the company and the last day, with nothing a file system refuses', () => {
    expect(packageName('Resto Référence inc.', '2026-03-31')).toBe('BalanceIQ_Resto_Reference_inc_2026-03-31.zip');
    expect(packageName('../..', '2026-03-31')).toBe('BalanceIQ_books_2026-03-31.zip');
    expect(packageName('', '2026-03-31')).toBe('BalanceIQ_books_2026-03-31.zip');
  });
});

describe('PKG-006 the ZIP', () => {
  it('gives back every file byte for byte', () => {
    const files = [...packageFiles(pkgOf(db, 'fr')), { name: 'classeur.xlsx', data: Buffer.from([0, 1, 2, 255, 254]) }];
    const back = unzipFiles(zipFiles(files));
    expect(back.map((f) => f.name)).toEqual(files.map((f) => f.name));
    for (let i = 0; i < files.length; i++) expect(back[i].data.equals(Buffer.isBuffer(files[i].data) ? files[i].data : Buffer.from(files[i].data, 'utf8'))).toBe(true);
  });

  it('is read by the system unzip', () => {
    let hasUnzip = true;
    try { execFileSync('unzip', ['-v'], { stdio: 'ignore' }); } catch (_) { hasUnzip = false; }
    if (!hasUnzip) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biq-pkg-'));
    try {
      const zip = path.join(dir, 'p.zip');
      fs.writeFileSync(zip, zipFiles(packageFiles(pkgOf(db, 'en'))));
      expect(execFileSync('unzip', ['-tq', zip]).toString()).toMatch(/No errors detected/);
      execFileSync('unzip', ['-q', zip, '-d', path.join(dir, 'out')]);
      expect(fs.readFileSync(path.join(dir, 'out', '00_READ-ME.txt'), 'utf8')).toContain('Package for your accountant');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('computes the standard CRC-32', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xCBF43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);
  });

  it('refuses a name that would leave the folder, and the same name twice', () => {
    for (const bad of ['../x.csv', 'a/../../x', '', '/', 'a//b', 'a/./b']) expect(() => safeZipName(bad), bad).toThrow('ERR_ZIP_NAME');
    expect(safeZipName('\\a\\b.csv')).toBe('a/b.csv');
    expect(() => zipFiles([{ name: 'a.csv', data: '' }, { name: 'A.csv', data: '' }])).toThrow('ERR_ZIP_DUPLICATE');
  });
});

describe('PKG-007 adjusting entries', () => {
  let own;
  beforeAll(() => { ({ db: own } = loadReferenceCompany()); });
  afterAll(() => { own?.close(); own = null; });
  const balances = () => Object.fromEntries(trialBalanceOf(accountantPackageData({ start: START, end: END }, own)).map((r) => [r.number, r.closing]));
  const FILE = [
    'Entry,Date,Description,Account,Debit,Credit,Memo',
    '1,2026-03-31,One line per account. Same entry number for the lines of one entry.,,,,',
    'AJ1,2026-03-31,Depreciation for the quarter,6700,"1,250.00",,Kitchen equipment',
    'AJ1,2026-03-31,,1510,,1250.00,',
    'AJ2,2026-03-31,Accrued accounting fees,6520,800,,',
    'AJ2,,,2010,,800,',
  ].join('\r\n');

  it('reads the accountant file into entries, skipping the header and the note', () => {
    const { entries, problems } = readAdjustingEntries('\uFEFF' + FILE);
    expect(problems).toEqual([]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ ref: 'AJ1', date: '2026-03-31', description: 'Depreciation for the quarter' });
    expect(entries[0].lines).toEqual([
      { account_number: '6700', debit_cents: 125000, credit_cents: 0, memo: 'Kitchen equipment' },
      { account_number: '1510', debit_cents: 0, credit_cents: 125000, memo: '' },
    ]);
    expect(entries[1].date).toBe('2026-03-31');
  });

  it('reads the template the package itself writes, and finds nothing to enter in it', () => {
    const pkg = pkgOf(own, 'fr');
    const template = packageFiles(pkg).find((f) => f.name === pkg.words.files.template).data;
    expect(readAdjustingEntries(template)).toEqual({ entries: [], problems: [] });
  });

  it('refuses the whole file when one entry is wrong, and writes nothing', () => {
    const before = own.prepare(`SELECT COUNT(*) AS n FROM journal_entries`).get().n;
    const { entries } = readAdjustingEntries(FILE);
    const unknown = structuredClone(entries); unknown[1].lines[1].account_number = '9999';
    expect(adjustingEntriesDraft(unknown, own)).toEqual({ ok: false, error: 'refused', problems: [{ ref: 'AJ2', error: 'unknown_account', account: '9999' }] });
    const tilted = structuredClone(entries); tilted[0].lines[1].credit_cents = 124900;
    expect(adjustingEntriesDraft(tilted, own)).toEqual({ ok: false, error: 'refused', problems: [{ ref: 'AJ1', error: 'unbalanced', differenceCents: 100 }] });
    const both = structuredClone(entries); both[0].lines[0].credit_cents = 5;
    expect(adjustingEntriesDraft(both, own).problems[0]).toMatchObject({ ref: 'AJ1', error: 'bad_amount', account: '6700' });
    const undated = structuredClone(entries); undated[0].date = null;
    expect(adjustingEntriesDraft(undated, own).problems[0]).toEqual({ ref: 'AJ1', error: 'bad_date' });
    expect(adjustingEntriesDraft([], own)).toMatchObject({ ok: false, error: 'empty' });
    expect(own.prepare(`SELECT COUNT(*) AS n FROM journal_entries`).get().n).toBe(before);
  });

  it('writes them as drafts that change nothing until the owner posts them', () => {
    const before = balances();
    const r = adjustingEntriesDraft(readAdjustingEntries(FILE).entries, own);
    expect(r.ok).toBe(true);
    expect(r.created.map((c) => c.ref)).toEqual(['AJ1', 'AJ2']);
    const drafts = own.prepare(`SELECT id, status, entry_kind, source_type FROM journal_entries WHERE entry_kind=?`).all(ADJUSTING_KIND);
    expect(drafts).toHaveLength(2);
    expect(drafts.every((d) => d.status === 'draft' && d.source_type === 'manual')).toBe(true);
    expect(balances()).toEqual(before);
    const data = accountantPackageData({ start: START, end: END }, own);
    expect(data.drafts).toBe(2);
    expect(buildPackage(data, { lang: 'en' }).notes.join(' ')).toMatch(/2 draft entries in the period are not in this package/);

    for (const d of drafts) glPostEntry(d.id, own);
    const after = balances();
    expect(after['6700']).toBe((before['6700'] || 0) + 125000);
    expect(after['1510']).toBe(-125000);
    expect(after['2010']).toBe(before['2010'] - 80000);
  });

  it('lists them on their own sheet, each one balanced, and the books still agree', () => {
    const pkg = pkgOf(own, 'en');
    const rows = sheetOf(pkg, 'adjusting');
    expect(rows).toHaveLength(5);
    expect(rows.slice(1).every((r) => r[2] === 'Adjusting entry')).toBe(true);
    expect(checkOf(pkg, 'adjusting').ok).toBe(true);
    expect(pkg.ok).toBe(true);
    expect(pkg.summary.netIncome).toBe(expected.income.netIncome - 125000 - 80000);
    // Accumulated depreciation is an asset code shown as a negative.
    expect(pkg.gifi.sections.asset.find((l) => l.code === '1741').dollars).toBe(-1250);
    expect(pkg.notes.join(' ')).not.toMatch(/other side/);
  });

  it('keeps the kind when an adjusting entry is reversed, and a typed entry is normal unless said', () => {
    const adj = own.prepare(`SELECT id FROM journal_entries WHERE entry_kind=? ORDER BY id LIMIT 1`).get(ADJUSTING_KIND);
    const rev = glReverseEntry(adj.id, 'test', own);
    const revId = rev.reversalId ?? rev.entryId ?? rev.id;
    expect(own.prepare(`SELECT entry_kind FROM journal_entries WHERE id=?`).get(revId).entry_kind).toBe(ADJUSTING_KIND);
    const cash = own.prepare(`SELECT id FROM chart_of_accounts WHERE account_number='1010'`).get().id;
    const fees = own.prepare(`SELECT id FROM chart_of_accounts WHERE account_number='6400'`).get().id;
    const lines = [{ account_id: fees, debit_cents: 100, credit_cents: 0 }, { account_id: cash, debit_cents: 0, credit_cents: 100 }];
    const plain = glDraftEntry({ entry_date: '2026-03-15', description: 'x', lines }, own);
    const odd = glDraftEntry({ entry_date: '2026-03-15', description: 'x', lines, entry_kind: 'whatever' }, own);
    const said = glDraftEntry({ entry_date: '2026-03-15', description: 'x', lines, entry_kind: ADJUSTING_KIND }, own);
    const kind = (id) => own.prepare(`SELECT entry_kind FROM journal_entries WHERE id=?`).get(id).entry_kind;
    expect([kind(plain.entryId), kind(odd.entryId), kind(said.entryId)]).toEqual(['normal', 'normal', ADJUSTING_KIND]);
  });
});

describe('PKG-008 ages', () => {
  it('ages by the due date when there is one, by the document date otherwise', () => {
    const end = '2026-03-31';
    expect(ageBucket({ date: '2026-03-01', due: '2026-03-31' }, end)).toBe('current');
    expect(ageBucket({ date: '2026-03-01', due: '2026-04-15' }, end)).toBe('current');
    expect(ageBucket({ date: '2026-02-01', due: '2026-03-01' }, end)).toBe('d30');
    expect(ageBucket({ date: '2026-01-01', due: '2026-01-30' }, end)).toBe('d60');
    expect(ageBucket({ date: '2025-12-01', due: '2025-12-31' }, end)).toBe('d90');
    expect(ageBucket({ date: '2025-10-01', due: '2025-10-31' }, end)).toBe('over');
    expect(ageBucket({ date: '2026-03-31' }, end)).toBe('current');
    expect(ageBucket({ date: '2026-03-01' }, end)).toBe('d30');
    expect(ageBucket({}, end)).toBe('current');
  });

  it('counts what was owed on the last day, not what is owed today', () => {
    const docs = [
      { numero: 'A', date: '2026-01-10', statut: 'Payée', clientId: 'c', total: 100, paiements: [{ date: '2026-04-05', montant: 100 }] },
      { numero: 'B', date: '2026-01-10', statut: 'Payée', clientId: 'c', total: 100, paiements: [{ date: '2026-02-05', montant: 100 }] },
      { numero: 'C', date: '2026-04-02', statut: 'Envoyée', clientId: 'c', total: 100, paiements: [] },
      { numero: 'D', date: '2026-03-02', statut: 'Brouillon', clientId: 'c', total: 100, paiements: [] },
      { numero: 'E', date: '2026-03-02', statut: 'Annulée', clientId: 'c', total: 100, paiements: [] },
      { numero: 'F', date: '2026-03-02', statut: 'Envoyée', documentType: 'proforma', clientId: 'c', total: 100, paiements: [] },
      { numero: 'G', date: '2026-03-02', statut: 'Envoyée', clientId: 'c', total: 100, paiements: [{ date: '2026-03-20', montant: '40.10' }] },
    ];
    const open = receivablesAt(docs, { end: '2026-03-31', totalOf: (f) => f.total, customerName: () => 'Client' });
    expect(open.map((r) => [r.number, r.amount_cents])).toEqual([['A', 10000], ['G', 5990]]);
  });
});

describe('PKG-009 the ZIP the app writes, and how it is reached', () => {
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../..', rel), 'utf8');

  it('holds the workbook with the same figures as the CSV files', async () => {
    const { packageZip, receivablesFromBooks } = await import('../../utils/accountantPackageFile.mjs');
    const ExcelJS = (await import('exceljs')).default;
    const pkg = pkgOf(db, 'en');
    const files = unzipFiles(await packageZip(pkg));
    expect(files).toHaveLength(15);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(files.find((f) => f.name === 'accountant_package.xlsx').data);
    expect(book.worksheets.map((w) => w.name)).toEqual(['Trial balance', 'Ledger', 'GIFI', 'Adjusting', 'Income', 'Balance sheet', 'Receivables', 'Payables', 'Bank', 'GST-QST', 'Fixed assets', 'Reopened']);
    const tb = book.getWorksheet('Trial balance');
    let cash = null;
    tb.eachRow((row) => { if (String(row.getCell(1).value) === '1010') cash = row.getCell(9).value; });
    expect(cash).toBe(expected.trialBalance['1010'] / 100);
    const net = book.getWorksheet('Income');
    expect(net.getRow(net.rowCount).getCell(3).value).toBe(expected.income.netIncome / 100);

    // Receivables from invoices in the shape the app keeps them.
    const open = receivablesFromBooks([
      { numero: 'F-1', date: '2026-03-01', statut: 'Envoyée', clientId: 'c1', lignes: [], sousTotal: 100, total: 100, paiements: [] },
    ], [{ id: 'c1', entreprise: 'Client inventé' }], END);
    expect(open.every((r) => r.customer === 'Client inventé')).toBe(true);
  });

  it('is reached from the Year end screen, writes where the owner chooses and sends nothing', () => {
    const main = read('main.js');
    const handler = main.slice(main.indexOf("ipcMain.handle('accountant:package'"), main.indexOf("ipcMain.handle('accountant:adjustingDraft'"));
    expect(handler).toMatch(/accountantPackageData\(\{ start: opts\.start, end: opts\.end \}\)/);
    expect(handler).toMatch(/if \(!opts\.save\) return result;/);
    expect(handler).toMatch(/dialog\.showSaveDialog/);
    expect(handler).not.toMatch(/fetch\(|net\.|https?:\/\//);
    expect(main).toMatch(/ipcMain\.handle\('accountant:adjustingDraft', \(_e, entries\) => adjustingEntriesDraft\(entries\)\);/);
    const preload = read('preload.js');
    for (const ch of ['accountant:package', 'accountant:adjustingDraft', 'coa:setGifi', 'coa:suggestGifi']) {
      expect(main, ch).toContain(`'${ch}'`);
      expect(preload, ch).toContain(`'${ch}'`);
    }
    expect(read('src/components/YearEndTab.jsx')).toContain('<AccountantPackageCard lang={lang} years={years} />');
    const cardSrc = read('src/components/AccountantPackageCard.jsx');
    expect(cardSrc).toContain('Dossier pour votre comptable');
    expect(cardSrc).toContain('Package for your accountant');
  });

  it('only ever drafts the accountant entries: nothing in that path posts', () => {
    const dbSrc = read('src/db/database.js');
    const fn = dbSrc.slice(dbSrc.indexOf('function adjustingEntriesDraft('), dbSrc.indexOf('function _netIncomeBetween('));
    expect(fn).toContain('glDraftEntry(');
    expect(fn).not.toContain('glPostEntry(');
  });
});
