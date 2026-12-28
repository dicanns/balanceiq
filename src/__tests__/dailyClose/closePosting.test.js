/**
 * DCLOSE: a closed day in the general ledger.
 *   DCLOSE-001  the entry of a day: lines, and they balance
 *   DCLOSE-002  the variance booked is the variance the close shows
 *   DCLOSE-003  posting: once, in step, replaced when the day changes
 *   DCLOSE-004  reopening takes the day back out
 *   DCLOSE-005  refusals: closed period, missing account
 *   DCLOSE-006  the start date, and the month-by-month catch-up
 *   DCLOSE-007  the ledger and the one sales calculation agree over a quarter
 *   DCLOSE-008  migration 55: account keys and numbers already taken
 *   DCLOSE-009  wiring and wording in both languages
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createRequire } from 'module';
import { buildAccountingDb } from '../accounting/helpers/testSchema.js';
import {
  CLOSE_SOURCE, CLOSE_ACCOUNTS, closeFigures, closeEntryLines, linesBalance, registersWithShift,
} from '../../utils/closePosting.mjs';
import { salesForDay } from '../../utils/daySales.mjs';
import { registerCashBreakdown } from '../../utils/registerCash.mjs';
import { computeRegisterVariance, computeAdvancedRegisterVariance } from '../../services/registerVariance.js';

const require = createRequire(import.meta.url);
const {
  ledgerSalesStartGet, ledgerSalesStartSet, dailyClosePreview, dailyClosePost, dailyCloseUnpost, dailyCloseStatus,
  dailyCloseMonth, dailyClosePostMonth, dailyCloseDepositHint, taxPeriodCompute, closePolicySave, closePolicyGet,
  closeSessionCreateOrLoad, closeSessionTransition, closeSessionGet,
} = require('../../db/database.js');
const { MIGRATIONS } = require('../../db/migrations.js');
const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../../', rel), 'utf8');

let db;
beforeEach(() => { db = buildAccountingDb(); });
afterEach(() => { db?.close(); db = null; });

const setKv = (key, value) => db.prepare(
  `INSERT INTO kv_store (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`
).run(key, JSON.stringify(value));
const setDays = (days) => setKv('dicann-v7', days);
const byKey = (key) => db.prepare(`SELECT * FROM chart_of_accounts WHERE system_key=?`).get(key);
const entries = (date) => db.prepare(
  `SELECT * FROM journal_entries WHERE source_id=? ORDER BY id`
).all(date);
const balanceOf = (key) => db.prepare(
  `SELECT COALESCE(SUM(jl.debit_cents - jl.credit_cents), 0) AS c
   FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
   WHERE jl.account_id=? AND je.status IN ('posted','reversed')`
).get(byKey(key).id).c;

// $1,000.00 rung, $30.00 of discounts, $20.00 refunded, taxes on $950.00.
// $700.00 on the terminal ($40.00 of it card tips), $60.00 by a delivery
// platform, float of $200.00. Expected cash: 200 + (1092.26 - 60 - 700) = 532.26.
const register = (over = {}) => ({
  posVentes: 1000, posDiscounts: 30, posRefunds: 20, posTPS: 47.5, posTVQ: 94.76,
  posLivraisons: 60, interac: 700, pmtTips: 40, float: 200, finalCash: 432.26, deposits: 100,
  ...over,
});

describe('DCLOSE-001 the entry of a day', () => {
  it('a balanced day: cards, cash, deliveries, returns, sales and taxes', () => {
    const f = closeFigures({ cashes: [register()] });
    expect(f).toMatchObject({
      registers: 1, uncounted: 0, gross: 100000, discounts: 3000, refunds: 2000, gst: 4750, qst: 9476,
      total: 109226, cards: 70000, deliveries: 6000, cash: 33226, overShort: 0,
    });
    const lines = closeEntryLines(f);
    expect(linesBalance(lines)).toBe(0);
    expect(lines).toEqual([
      { key: 'card_clearing', cents: 70000, memo: null },
      { key: 'undeposited', cents: 33226, memo: null },
      { key: 'delivery_receivable', cents: 6000, memo: null },
      { key: 'sales_returns', cents: 3000, memo: 'discounts' },
      { key: 'sales_returns', cents: 2000, memo: 'refunds' },
      { key: 'sales', cents: -100000, memo: null },
      { key: 'gst_payable', cents: -4750, memo: null },
      { key: 'qst_payable', cents: -9476, memo: null },
    ]);
  });

  it('a short drawer is a debit to cash over and short, an over is a credit', () => {
    const short = closeEntryLines(closeFigures({ cashes: [register({ finalCash: 422.26 })] }));
    expect(short.find(l => l.key === 'cash_over_short')).toEqual({ key: 'cash_over_short', cents: 1000, memo: null });
    expect(linesBalance(short)).toBe(0);
    const over = closeEntryLines(closeFigures({ cashes: [register({ finalCash: 437.26 })] }));
    expect(over.find(l => l.key === 'cash_over_short').cents).toBe(-500);
    expect(linesBalance(over)).toBe(0);
  });

  it('every shift of a day closed by shift is in the entry, in order', () => {
    const day = { cashes: [register({ posVentes: 1 })], shiftCashes: { evening: [register()], morning: [register(), register()] } };
    expect(registersWithShift(day).map(r => `${r.shiftKey}:${r.index}`)).toEqual(['morning:0', 'morning:1', 'evening:0']);
    const f = closeFigures(day);
    expect(f.registers).toBe(3);
    expect(f.gross).toBe(300000);
    expect(linesBalance(closeEntryLines(f))).toBe(0);
  });

  it('a register closed without a cash count takes the cash the POS expects, and says so', () => {
    const f = closeFigures({ cashes: [register({ finalCash: null, deposits: null })] });
    expect(f).toMatchObject({ uncounted: 1, cash: 33226, overShort: 0 });
    expect(linesBalance(closeEntryLines(f))).toBe(0);
  });

  it('no POS figures: the counted money is the sales, with no variance', () => {
    const day = { cashes: [{ interac: 500, finalCash: 350, deposits: 50, float: 200 }] };
    const f = closeFigures(day);
    const s = salesForDay(day);
    expect(f).toMatchObject({ total: 70000, cards: 50000, cash: 20000, overShort: 0, gross: s.net, gst: s.gst, qst: s.qst });
    expect(linesBalance(closeEntryLines(f))).toBe(0);
  });

  it('a day of refunds only posts the other way round and still balances', () => {
    const f = closeFigures({ cashes: [{ posVentes: 0, posRefunds: 50, posTPS: -2.5, posTVQ: -4.99, interac: -57.49, float: 100, finalCash: 100 }] });
    const lines = closeEntryLines(f);
    expect(linesBalance(lines)).toBe(0);
    expect(lines.find(l => l.key === 'card_clearing').cents).toBe(-5749);
    expect(lines.find(l => l.key === 'gst_payable').cents).toBe(250);
  });

  it('an empty day posts nothing', () => {
    expect(closeEntryLines(closeFigures({ cashes: [{}] }))).toEqual([]);
    expect(closeEntryLines(closeFigures(null))).toEqual([]);
  });

  it('random days always balance', () => {
    let seed = 7;
    const rnd = (max) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.round((seed / 2147483648) * max * 100) / 100; };
    for (let i = 0; i < 300; i++) {
      const cash = {
        posVentes: rnd(3000), posDiscounts: rnd(80), posRefunds: rnd(60), posTPS: rnd(150), posTVQ: rnd(300),
        posLivraisons: rnd(200), interac: rnd(2500), float: rnd(300), finalCash: rnd(900), deposits: rnd(400),
        paid_outs_cents: Math.round(rnd(50) * 100), paid_ins_cents: Math.round(rnd(20) * 100),
        cash_tips_paid_cents: Math.round(rnd(30) * 100), till_transfers_out_cents: Math.round(rnd(10) * 100),
      };
      for (const advanced of [false, true]) {
        expect(linesBalance(closeEntryLines(closeFigures({ cashes: [cash] }, { advanced, dropCentsFor: () => 12345 })))).toBe(0);
      }
    }
  });
});

describe('DCLOSE-002 the variance booked is the one the close shows', () => {
  it('the simple drawer check', () => {
    for (const finalCash of [432.26, 400, 500.5]) {
      const cash = register({ finalCash });
      const f = closeFigures({ cashes: [cash] });
      expect(f.overShort).toBe(Math.round(computeRegisterVariance(cash) * 100));
      expect(f.overShort).toBe(Math.round(registerCashBreakdown(cash, cash.float).cashVariance * 100));
    }
  });

  it('the detailed drawer check: paid-outs, paid-ins, cash tips, till transfers and drops each have their line', () => {
    const cash = register({
      finalCash: 300, deposits: 0,
      paid_outs_cents: 4500, paid_ins_cents: 1000, cash_tips_paid_cents: 2000, till_transfers_out_cents: 5000, till_transfers_in_cents: 500,
    });
    const f = closeFigures({ cashes: [cash] }, { advanced: true, dropCentsFor: () => 8000 });
    expect(f.overShort).toBe(Math.round(computeAdvancedRegisterVariance(cash, cash, 8000, 20000) * 100));
    const lines = closeEntryLines(f);
    expect(linesBalance(lines)).toBe(0);
    expect(lines.filter(l => l.key === 'till_to_classify')).toEqual([
      { key: 'till_to_classify', cents: 4500, memo: 'paid_outs' },
      { key: 'till_to_classify', cents: 2000, memo: 'cash_tips' },
      { key: 'till_to_classify', cents: 5000, memo: 'till_out' },
      { key: 'till_to_classify', cents: -1000, memo: 'paid_ins' },
      { key: 'till_to_classify', cents: -500, memo: 'till_in' },
    ]);
    // The drop is still the business's cash.
    expect(lines.find(l => l.key === 'undeposited').cents).toBe(30000 - 20000 + 8000);
  });

  it('a register closed without a cash count takes no drop and no variance, whatever was dropped', () => {
    const f = closeFigures({ cashes: [register({ finalCash: null, deposits: null })] }, { advanced: true, dropCentsFor: () => 30000 });
    expect(f).toMatchObject({ uncounted: 1, cash: 33226, overShort: 0, drops: 0 });
    expect(linesBalance(closeEntryLines(f))).toBe(0);
  });

  it('a tax field left blank is flagged: the sales calculation and the drawer check no longer agree', () => {
    // $1,000.00 typed with no taxes, $600.00 on the terminal, float $200.00, $600.00 counted: the screen shows no variance.
    const cash = { posVentes: 1000, interac: 600, float: 200, finalCash: 600 };
    expect(computeRegisterVariance(cash)).toBe(0);
    expect(closeFigures({ cashes: [cash] }).taxBlank).toBe(1);
    expect(closeFigures({ cashes: [{ ...cash, posTPS: 50 }] }).taxBlank).toBe(1);
    // Typed, even as zero, the two agree and the variance booked is the screen's.
    for (const taxes of [{ posTPS: 0, posTVQ: 0 }, { posTPS: 50, posTVQ: 99.75 }]) {
      const typed = { ...cash, ...taxes };
      const f = closeFigures({ cashes: [typed] });
      expect(f.taxBlank).toBe(0);
      expect(f.overShort).toBe(Math.round(computeRegisterVariance(typed) * 100));
    }
    // Sales that carry no tax at all leave nothing to work out: not flagged.
    expect(closeFigures({ cashes: [{ ...cash, posNonTaxable: 1000 }] }).taxBlank).toBe(0);
    expect(closeFigures({ cashes: [register()] }).taxBlank).toBe(0);
  });

  it('the detailed fields are ignored when the store uses the simple check', () => {
    const cash = register({ paid_outs_cents: 4500 });
    expect(closeFigures({ cashes: [cash] }).paidOuts).toBe(0);
    expect(closeFigures({ cashes: [cash] }, { safeDropCents: 9000 }).cash).toBe(33226);
  });
});

describe('DCLOSE-003 posting', () => {
  beforeEach(() => { ledgerSalesStartSet('2026-01-01', db); });

  it('one balanced entry dated the day, on the keyed accounts', () => {
    setDays({ '2026-07-15': { cashes: [register()] } });
    const r = dailyClosePost('2026-07-15', db, { lang: 'en' });
    expect(r).toMatchObject({ ok: true, date: '2026-07-15' });
    const [e] = entries('2026-07-15');
    expect(e).toMatchObject({ source_type: CLOSE_SOURCE, source_id: '2026-07-15', entry_date: '2026-07-15', status: 'posted', description: 'Daily close of 2026-07-15' });
    const lines = db.prepare(`SELECT ca.system_key AS k, jl.debit_cents AS d, jl.credit_cents AS c, jl.memo FROM journal_lines jl JOIN chart_of_accounts ca ON ca.id=jl.account_id WHERE jl.entry_id=? ORDER BY jl.line_number`).all(e.id);
    expect(lines.reduce((s, l) => s + l.d, 0)).toBe(lines.reduce((s, l) => s + l.c, 0));
    expect(lines.map(l => [l.k, l.d, l.c])).toEqual([
      ['card_clearing', 70000, 0], ['undeposited', 33226, 0], ['delivery_receivable', 6000, 0],
      ['sales_returns', 3000, 0], ['sales_returns', 2000, 0],
      ['sales', 0, 100000], ['gst_payable', 0, 4750], ['qst_payable', 0, 9476],
    ]);
    expect(lines.filter(l => l.k === 'sales_returns').map(l => l.memo)).toEqual(['Discounts', 'Refunds']);
  });

  it('closing twice posts once', () => {
    setDays({ '2026-07-15': { cashes: [register()] } });
    const first = dailyClosePost('2026-07-15', db);
    const again = dailyClosePost('2026-07-15', db);
    expect(again).toMatchObject({ ok: true, unchanged: true, entryNumber: first.entryNumber });
    expect(entries('2026-07-15')).toHaveLength(1);
    expect(dailyCloseStatus('2026-07-15', db)).toMatchObject({ on: true, state: 'posted' });
  });

  it('a day changed after its close is flagged, then replaced: original, reversal, new entry', () => {
    setDays({ '2026-07-15': { cashes: [register()] } });
    dailyClosePost('2026-07-15', db);
    setDays({ '2026-07-15': { cashes: [register({ posVentes: 1100, finalCash: 532.26 })] } });
    expect(dailyCloseStatus('2026-07-15', db).state).toBe('changed');
    const r = dailyClosePost('2026-07-15', db);
    expect(r.ok).toBe(true);
    expect(r.replaced).toBeTruthy();
    const all = entries('2026-07-15');
    expect(all.map(e => [e.source_type, e.status])).toEqual([[CLOSE_SOURCE, 'reversed'], ['reversal', 'posted'], [CLOSE_SOURCE, 'posted']]);
    expect(balanceOf('sales')).toBe(-110000);
    expect(dailyCloseStatus('2026-07-15', db).state).toBe('posted');
  });

  it('a day emptied after its close has its entry reversed and nothing new', () => {
    setDays({ '2026-07-15': { cashes: [register()] } });
    dailyClosePost('2026-07-15', db);
    setDays({ '2026-07-15': { cashes: [{}] } });
    expect(dailyClosePost('2026-07-15', db)).toMatchObject({ ok: true, reversed: true });
    expect(balanceOf('sales')).toBe(0);
    expect(dailyCloseStatus('2026-07-15', db).state).toBe('nothing');
  });

  it('a shift opened with the float carried from the shift before uses that float, as the close screen does', () => {
    setDays({ '2026-07-15': { shiftCashes: { morning: [register()], afternoon: [register({ float: null })] } } });
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO close_sessions (date_key, shift_key, status, carry_forward_float_cents, created_at, updated_at) VALUES ('2026-07-15', 'morning', 'finalized', 20000, ?, ?)`).run(now, now);
    const p = dailyClosePreview('2026-07-15', db);
    expect(p.figures).toMatchObject({ registers: 2, overShort: 0, cash: 66452 });
  });

  it('the detailed check and the drops to the safe are read from the store policy', () => {
    closePolicySave({ ...closePolicyGet(null, db), tender_mode_enabled: 1 }, db);
    setKv('dicann-roster', [{ id: 'c1', name: 'Alex' }, { id: 'c2', name: 'Sam' }]);
    db.prepare(`INSERT INTO safe_drop_events (date_key, amount_cents, dropped_by) VALUES ('2026-07-15', 8000, 'Alex')`).run();
    const cash = register({ cashierId: 'c1', finalCash: 352.26, paid_outs_cents: 0 });
    setDays({ '2026-07-15': { cashes: [cash] } });
    const p = dailyClosePreview('2026-07-15', db);
    expect(p.figures).toMatchObject({ cash: 33226, overShort: 0, drops: 8000 });
    expect(p.dropsUnassigned).toBe(0);
    expect(p.figures.overShort).toBe(Math.round(computeAdvancedRegisterVariance(cash, cash, 8000, 20000) * 100));
  });

  it('a drop made under a name that is no register\'s cashier is left out, as on the close screen, and said', () => {
    closePolicySave({ ...closePolicyGet(null, db), tender_mode_enabled: 1 }, db);
    setKv('dicann-roster', [{ id: 'c1', name: 'Alex' }]);
    db.prepare(`INSERT INTO safe_drop_events (date_key, amount_cents, dropped_by) VALUES ('2026-07-15', 8000, 'Manager')`).run();
    for (const cash of [register({ cashierId: 'c1', finalCash: 352.26 }), register({ finalCash: 352.26 })]) {
      setDays({ '2026-07-15': { cashes: [cash] } });
      const p = dailyClosePreview('2026-07-15', db);
      // The screen gives this register no drop: it shows the drawer $80.00 short.
      expect(p.figures.overShort).toBe(Math.round(computeAdvancedRegisterVariance(cash, cash, 0, 20000) * 100));
      expect(p.figures.overShort).toBe(-8000);
      expect(p.dropsUnassigned).toBe(8000);
    }
    setKv('balanceiq-closed-days', { '2026-07-15': { closedAt: 'x' } });
    expect(dailyCloseMonth('2026-07', db, { today: '2026-08-01' }).counts.dropsUnassigned).toBe(1);
  });

  it('the float the close screen used is kept on the register and read first', () => {
    // Carried from the morning: $300.00. The operator typed $250.00 over it for the afternoon.
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO close_sessions (date_key, shift_key, status, carry_forward_float_cents, created_at, updated_at) VALUES ('2026-07-15', 'morning', 'finalized', 30000, ?, ?)`).run(now, now);
    const afternoon = register({ float: null, finalCash: 482.26, opening_float_cents: 25000 });
    setDays({ '2026-07-15': { shiftCashes: { morning: [register()], afternoon: [afternoon] } } });
    const p = dailyClosePreview('2026-07-15', db);
    expect(p.figures.overShort).toBe(Math.round(computeRegisterVariance(afternoon, 25000) * 100));
    expect(p.figures.overShort).toBe(0);
    // Without the kept float (a day closed before this version) the carried amount is used.
    setDays({ '2026-07-15': { shiftCashes: { morning: [register()], afternoon: [{ ...afternoon, opening_float_cents: null }] } } });
    expect(dailyClosePreview('2026-07-15', db).figures.overShort).toBe(-5000);
  });

  it('a day with a blank tax field is not posted, and is once the taxes are typed', () => {
    const blank = { posVentes: 1000, interac: 600, float: 200, finalCash: 600 };
    setDays({ '2026-07-15': { cashes: [blank] } });
    expect(dailyClosePreview('2026-07-15', db)).toMatchObject({ state: 'to_post', blocked: 'taxes_blank' });
    expect(dailyClosePost('2026-07-15', db)).toEqual({ ok: false, date: '2026-07-15', error: 'ERR_CLOSE_TAXES_BLANK' });
    expect(entries('2026-07-15')).toHaveLength(0);
    expect(dailyCloseStatus('2026-07-15', db)).toMatchObject({ state: 'to_post', blocked: 'taxes_blank' });
    setDays({ '2026-07-15': { cashes: [{ ...blank, posTPS: 0, posTVQ: 0 }] } });
    expect(dailyCloseStatus('2026-07-15', db).blocked).toBe(null);
    expect(dailyClosePost('2026-07-15', db).entryNumber).toBeTruthy();
    expect(balanceOf('cash_over_short')).toBe(0);
    expect(balanceOf('gst_payable')).toBe(0);
    // A posted day whose taxes are later blanked keeps its entry until they are typed again.
    setDays({ '2026-07-15': { cashes: [blank] } });
    expect(dailyClosePost('2026-07-15', db).error).toBe('ERR_CLOSE_TAXES_BLANK');
    expect(entries('2026-07-15').filter(e => e.status === 'posted')).toHaveLength(1);
  });

  it('a bad date is refused without touching anything', () => {
    expect(dailyClosePost('2026-7-15', db)).toEqual({ ok: false, error: 'invalid_date' });
    expect(dailyCloseUnpost('nope', null, db)).toEqual({ ok: false, error: 'invalid_date' });
  });
});

describe('DCLOSE-004 reopening', () => {
  it('takes the day back out, and closing again posts a new entry', () => {
    ledgerSalesStartSet('2026-01-01', db);
    setDays({ '2026-07-15': { cashes: [register()] } });
    const first = dailyClosePost('2026-07-15', db);
    const un = dailyCloseUnpost('2026-07-15', 'Wrong count', db);
    expect(un).toMatchObject({ ok: true, reversed: true, entryNumber: first.entryNumber });
    expect(balanceOf('sales')).toBe(0);
    expect(balanceOf('card_clearing')).toBe(0);
    dailyClosePost('2026-07-15', db);
    expect(entries('2026-07-15').map(e => [e.source_type, e.status])).toEqual([[CLOSE_SOURCE, 'reversed'], ['reversal', 'posted'], [CLOSE_SOURCE, 'posted']]);
    expect(balanceOf('sales')).toBe(-100000);
  });

  const finalizedSession = (date) => {
    const session = closeSessionCreateOrLoad({ date_key: date }, db);
    closeSessionTransition({ id: session.id, to: 'submitted' }, db);
    closeSessionTransition({ id: session.id, to: 'finalized', actor_name: 'Manager', actor_role: 'manager' }, db);
    return session.id;
  };

  it('reopening the day on the close screen reverses its entry in the same step', () => {
    ledgerSalesStartSet('2026-01-01', db);
    setDays({ '2026-07-15': { cashes: [register()] } });
    dailyClosePost('2026-07-15', db);
    const id = finalizedSession('2026-07-15');
    const after = closeSessionTransition({ id, to: 'reopened', actor_name: 'Manager', actor_role: 'manager', reason: 'Wrong count' }, db);
    expect(after.status).toBe('reopened');
    expect(entries('2026-07-15').map(e => e.status)).toEqual(['reversed', 'posted']);
    expect(balanceOf('sales')).toBe(0);
  });

  it('when the month is closed the day stays closed and its entry stays', () => {
    ledgerSalesStartSet('2026-01-01', db);
    setDays({ '2026-07-15': { cashes: [register()] } });
    dailyClosePost('2026-07-15', db);
    const id = finalizedSession('2026-07-15');
    db.prepare(`UPDATE accounting_periods SET status='closed' WHERE start_date <= '2026-07-15' AND end_date >= '2026-07-15'`).run();
    expect(() => closeSessionTransition({ id, to: 'reopened', actor_name: 'Manager', actor_role: 'manager', reason: 'Wrong count' }, db))
      .toThrow('ERR_PERIOD_CLOSED_REVERSE');
    expect(closeSessionGet(id, db).status).toBe('finalized');
    expect(entries('2026-07-15').map(e => e.status)).toEqual(['posted']);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM close_approvals WHERE close_session_id=? AND stage='reopened'`).get(id).n).toBe(0);
  });

  it('a day that was never posted reopens with nothing to undo', () => {
    expect(dailyCloseUnpost('2026-07-15', 'x', db)).toEqual({ ok: true, date: '2026-07-15', reversed: false });
  });
});

describe('DCLOSE-005 refusals', () => {
  beforeEach(() => {
    ledgerSalesStartSet('2026-01-01', db);
    setDays({ '2026-07-15': { cashes: [register()] } });
  });

  const closePeriodOf = (date) => db.prepare(`UPDATE accounting_periods SET status='closed' WHERE start_date <= ? AND end_date >= ?`).run(date, date);

  it('a close in a closed period is refused, and so is taking one out', () => {
    dailyClosePost('2026-07-15', db);
    setDays({ '2026-07-15': { cashes: [register({ posVentes: 1200 })] }, '2026-07-16': { cashes: [register()] } });
    closePeriodOf('2026-07-15');
    expect(dailyClosePost('2026-07-16', db)).toEqual({ ok: false, date: '2026-07-16', error: 'ERR_PERIOD_CLOSED_POST' });
    expect(dailyClosePost('2026-07-15', db)).toEqual({ ok: false, date: '2026-07-15', error: 'ERR_PERIOD_CLOSED_POST' });
    expect(dailyCloseUnpost('2026-07-15', 'x', db)).toEqual({ ok: false, date: '2026-07-15', error: 'ERR_PERIOD_CLOSED_REVERSE' });
    expect(entries('2026-07-15')).toHaveLength(1);
    expect(entries('2026-07-16')).toHaveLength(0);
  });

  it('an account that was archived is named, and nothing is posted', () => {
    db.prepare(`UPDATE chart_of_accounts SET is_archived=1 WHERE system_key='card_clearing'`).run();
    const r = dailyClosePost('2026-07-15', db);
    expect(r).toMatchObject({ ok: false, error: 'ERR_CLOSE_ACCOUNT_MISSING' });
    expect(r.detail).toContain(byKey('card_clearing').account_number);
    expect(entries('2026-07-15')).toHaveLength(0);
  });

  it('a refusal half-way leaves the old entry standing', () => {
    dailyClosePost('2026-07-15', db);
    setDays({ '2026-07-15': { cashes: [register({ posVentes: 1200 })] } });
    db.prepare(`UPDATE chart_of_accounts SET is_archived=1 WHERE system_key='sales'`).run();
    expect(dailyClosePost('2026-07-15', db).ok).toBe(false);
    expect(entries('2026-07-15').map(e => e.status)).toEqual(['posted']);
  });
});

describe('DCLOSE-006 the start date and the catch-up', () => {
  const days = {
    '2026-06-29': { cashes: [register()] },
    '2026-06-30': { cashes: [register({ finalCash: 422.26 })] },
    '2026-07-01': { cashes: [register()] },
    '2026-07-02': { cashes: [{}] },
    '2026-07-03': { cashes: [register({ finalCash: null })] },
  };

  it('nothing is posted until the owner starts, nor for a day before the start', () => {
    setDays(days);
    ledgerSalesStartSet(null, db);   // a company that already had days: not started
    expect(ledgerSalesStartGet(db)).toBe(null);
    expect(dailyClosePost('2026-07-01', db)).toEqual({ ok: true, date: '2026-07-01', skipped: 'not_started' });
    expect(dailyCloseStatus('2026-07-01', db)).toMatchObject({ on: false, state: 'to_post' });
    expect(ledgerSalesStartSet('07/01/2026', db)).toEqual({ ok: false, error: 'invalid_date' });
    expect(ledgerSalesStartSet('2026-07-01', db)).toEqual({ ok: true, start: '2026-07-01' });
    expect(dailyClosePost('2026-06-30', db).skipped).toBe('not_started');
    expect(dailyClosePost('2026-07-01', db).entryNumber).toBeTruthy();
    expect(ledgerSalesStartSet(null, db)).toEqual({ ok: true, start: null });
    expect(dailyClosePost('2026-07-03', db).skipped).toBe('not_started');
    // A day already in the ledger is still kept in step once posting is stopped.
    setDays({ ...days, '2026-07-01': { cashes: [register({ posVentes: 1100, finalCash: 532.26 })] } });
    expect(dailyClosePost('2026-07-01', db).replaced).toBeTruthy();
  });

  it('a company closing its very first day starts there on its own', () => {
    setDays({ '2026-07-01': { cashes: [register()] }, '2026-06-30': { cashes: [{}] } });
    expect(ledgerSalesStartGet(db)).toBe(null);
    expect(dailyClosePost('2026-07-01', db).entryNumber).toBeTruthy();
    expect(ledgerSalesStartGet(db)).toBe('2026-07-01');
  });

  it('a company that already has days does not start on its own', () => {
    setDays(days);
    expect(dailyClosePost('2026-07-03', db).skipped).toBe('not_started');
    expect(ledgerSalesStartGet(db)).toBe(null);
  });

  it('nor when the day closed is earlier than every day it already has', () => {
    setDays({ ...days, '2026-06-01': { cashes: [register()] } });
    expect(dailyClosePost('2026-06-01', db).skipped).toBe('not_started');
    expect(ledgerSalesStartGet(db)).toBe(null);
  });

  it('a day with a blank tax field is shown in the month and left out of the catch-up, without a refusal', () => {
    setDays({ ...days, '2026-07-04': { cashes: [{ posVentes: 1000, interac: 600, float: 200, finalCash: 600 }] } });
    const m = dailyCloseMonth('2026-07', db, { today: '2026-08-01' });
    expect(m.counts.taxesBlank).toBe(1);
    expect(m.days.find(d => d.date === '2026-07-04')).toMatchObject({ state: 'to_post', blocked: 'taxes_blank' });
    const r = dailyClosePostMonth('2026-07', db, { today: '2026-08-01' });
    expect(r).toMatchObject({ ok: true, posted: 2, blocked: 1, refused: [] });
    expect(entries('2026-07-04')).toHaveLength(0);
  });

  it('a month is previewed day by day before anything is posted', () => {
    setDays(days);
    setKv('balanceiq-closed-days', { '2026-06-29': { closedAt: 'x' } });
    const m = dailyCloseMonth('2026-06', db, { today: '2026-07-10' });
    expect(m.days.map(d => [d.date, d.state, d.closed, d.overShort])).toEqual([
      ['2026-06-29', 'to_post', true, 0], ['2026-06-30', 'to_post', false, -1000],
    ]);
    expect(m.counts).toMatchObject({ to_post: 2, posted: 0, notClosed: 1 });
    expect(m.totals).toMatchObject({ gross: 200000, returns: 10000, gst: 9500, qst: 18952, overShort: -1000 });
    expect(entries('2026-06-29')).toHaveLength(0);
    expect(dailyCloseMonth('2026-6', db).ok).toBe(false);
  });

  it('today and later are left out; an empty day is not listed; an uncounted register is counted', () => {
    setDays(days);
    const m = dailyCloseMonth('2026-07', db, { today: '2026-07-03' });
    expect(m.days.map(d => d.date)).toEqual(['2026-07-01']);
    const later = dailyCloseMonth('2026-07', db, { today: '2026-07-10' });
    expect(later.days.map(d => d.date)).toEqual(['2026-07-01', '2026-07-03']);
    expect(later.counts.uncounted).toBe(1);
  });

  it('posting the month posts each day once, whatever the start date', () => {
    setDays(days);
    expect(dailyClosePostMonth('2026-06', db, { today: '2026-07-10' })).toMatchObject({ ok: true, posted: 2, updated: 0, unchanged: 0, refused: [] });
    expect(dailyClosePostMonth('2026-06', db, { today: '2026-07-10' })).toMatchObject({ ok: true, posted: 0, unchanged: 2 });
    expect(dailyCloseMonth('2026-06', db, { today: '2026-07-10' }).counts).toMatchObject({ to_post: 0, posted: 2 });
    expect(balanceOf('cash_over_short')).toBe(1000);
  });

  it('a month in a closed period is refused day by day and says which', () => {
    setDays(days);
    dailyClosePost('2026-07-01', db, { force: true });
    db.prepare(`UPDATE accounting_periods SET status='closed' WHERE start_date <= '2026-07-01' AND end_date >= '2026-07-01'`).run();
    expect(dailyCloseMonth('2026-07', db, { today: '2026-07-10' }).counts.periodClosed).toBe(1);
    const r = dailyClosePostMonth('2026-07', db, { today: '2026-07-10' });
    expect(r).toMatchObject({ ok: false, unchanged: 1, posted: 0, error: 'ERR_PERIOD_CLOSED_POST' });
    expect(r.refused.map(x => x.date)).toEqual(['2026-07-03']);
    expect(entries('2026-07-03')).toHaveLength(0);
  });

  it('bank deposits already booked as sales in the month are counted for the warning', () => {
    setDays(days);
    const acct = db.prepare(`INSERT INTO bank_accounts (name, coa_account_id, opening_date) VALUES ('Op', ?, '2026-01-01')`).run(db.prepare(`SELECT id FROM chart_of_accounts WHERE account_number='1010'`).get().id).lastInsertRowid;
    db.prepare(`INSERT INTO bank_transactions (bank_account_id, transaction_date, description, amount, coa_account_id) VALUES (?, '2026-06-30', 'DEPOT', 1092.26, ?)`).run(acct, byKey('sales').id);
    const m = dailyCloseMonth('2026-06', db, { today: '2026-07-10' });
    expect(m.bankSalesCount).toBe(1);
    expect(m.bankSalesTotal).toBeCloseTo(1092.26, 2);
  });

  it('the bank screen is told which closes are in the ledger and where their money sits', () => {
    setDays(days);
    expect(dailyCloseDepositHint('2026-07-02', db)).toMatchObject({ days: 0, accounts: [] });
    dailyClosePostMonth('2026-06', db, { today: '2026-07-10' });
    const h = dailyCloseDepositHint('2026-07-02', db);
    expect(h).toMatchObject({ days: 2, from: '2026-06-29', to: '2026-06-30' });
    expect(h.accounts.map(a => a.key)).toEqual(['undeposited', 'card_clearing', 'delivery_receivable']);
    expect(dailyCloseDepositHint('2026-07-20', db).days).toBe(0);
  });
});

describe('DCLOSE-007 the ledger agrees with the one sales calculation', () => {
  it('a quarter of days: ledger sales, returns and taxes equal salesForDay; the return does not count them twice', () => {
    const days = {};
    let seed = 3;
    const rnd = (max) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.round((seed / 2147483648) * max * 100) / 100; };
    for (let m = 7; m <= 9; m++) {
      for (let d = 1; d <= 28; d++) {
        const net = 500 + rnd(2000);
        const disc = rnd(40), ref = rnd(25);
        const gst = Math.round((net - disc - ref) * 5) / 100;
        const qst = Math.round((net - disc - ref) * 9.975) / 100;
        days[`2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`] = { cashes: [{
          posVentes: net, posDiscounts: disc, posRefunds: ref, posTPS: gst, posTVQ: qst,
          interac: Math.round(net * 60) / 100, float: 200, finalCash: 200 + rnd(600), deposits: rnd(300), posLivraisons: rnd(90),
        }] };
      }
    }
    setDays(days);
    for (const month of ['2026-07', '2026-08', '2026-09']) {
      expect(dailyClosePostMonth(month, db, { today: '2026-12-01' }).ok).toBe(true);
    }
    const want = { gross: 0, returns: 0, gst: 0, qst: 0, total: 0 };
    for (const day of Object.values(days)) {
      const s = salesForDay(day);
      want.gross += s.gross; want.returns += s.discounts + s.refunds; want.gst += s.gst; want.qst += s.qst; want.total += s.total;
    }
    expect(balanceOf('sales')).toBe(-want.gross);
    expect(balanceOf('sales_returns')).toBe(want.returns);
    expect(balanceOf('gst_payable')).toBe(-want.gst);
    expect(balanceOf('qst_payable')).toBe(-want.qst);
    // Every dollar the POS collected is in transit, or over/short.
    expect(balanceOf('card_clearing') + balanceOf('undeposited') + balanceOf('delivery_receivable') + balanceOf('cash_over_short')).toBe(want.total);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM journal_entries WHERE source_type=?`).get(CLOSE_SOURCE).n).toBe(84);

    const ret = taxPeriodCompute('2026-07', '2026-09', db, { log: false });
    expect(Math.round(ret.tpsCollected * 100)).toBe(want.gst);
    expect(Math.round(ret.tvqCollected * 100)).toBe(want.qst);
  });
});

describe('DCLOSE-008 migration 55', () => {
  it('the accounts of the entry are keyed, and the new ones match the list the posting uses', () => {
    for (const [key, def] of Object.entries(CLOSE_ACCOUNTS)) {
      const row = byKey(key);
      expect(row, key).toBeTruthy();
      expect(row.account_number, key).toBe(def.number);
      if (def.fr) expect([row.name_fr, row.name_en, row.type], key).toEqual([def.fr, def.en, def.type]);
    }
  });

  it('a number the owner already uses is left alone: the new account takes the next free one', () => {
    const fresh = new Database(':memory:');
    fresh.exec(`CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE chart_of_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, account_number TEXT UNIQUE NOT NULL, name_fr TEXT NOT NULL,
        name_en TEXT NOT NULL, type TEXT NOT NULL, is_contra INTEGER DEFAULT 0, is_archived INTEGER DEFAULT 0, is_system INTEGER DEFAULT 0,
        is_simplified INTEGER DEFAULT 0, tax_hint TEXT);
      INSERT INTO chart_of_accounts (account_number, name_fr, name_en, type) VALUES
        ('4000','Ventes','Sales','revenue'), ('1060','Placement','Investment','asset'), ('1061','Autre','Other','asset');
      INSERT INTO kv_store (key, value) VALUES ('dicann-v7', '{"2026-01-05":{"cashes":[]}}');`);
    const m55 = MIGRATIONS.find(m => m.version === 55);
    m55.up(fresh);
    m55.up(fresh);   // running it again changes nothing
    const rows = fresh.prepare(`SELECT account_number, name_en, system_key FROM chart_of_accounts ORDER BY account_number`).all();
    expect(rows.find(r => r.account_number === '1060')).toMatchObject({ name_en: 'Investment', system_key: null });
    expect(rows.find(r => r.system_key === 'card_clearing').account_number).toBe('1062');
    expect(rows.find(r => r.system_key === 'sales').account_number).toBe('4000');
    expect(rows.filter(r => r.system_key).length).toBe(5);
    // A company that already has days decides itself when to start.
    expect(fresh.prepare(`SELECT 1 FROM kv_store WHERE key='balanceiq-ledger-sales-start'`).get()).toBeUndefined();
    fresh.close();
  });

  it('a standard number the owner gave to another kind of account gets no key, and the close is refused', () => {
    db.prepare(`UPDATE chart_of_accounts SET system_key=NULL, type='expense', name_en='Petty expenses' WHERE system_key='undeposited'`).run();
    setDays({ '2026-07-15': { cashes: [register()] } });
    const r = dailyClosePost('2026-07-15', db);
    expect(r).toMatchObject({ ok: false, error: 'ERR_CLOSE_ACCOUNT_MISSING' });
    expect(r.detail).toContain('1050');
    expect(byKey('undeposited')).toBeUndefined();
    expect(entries('2026-07-15')).toHaveLength(0);
  });

  it('a chart brought back by an older backup has no keys: they are put back at the next posting', () => {
    db.prepare(`DELETE FROM chart_of_accounts WHERE system_key IN ('card_clearing','delivery_receivable','till_to_classify','cash_over_short')`).run();
    db.prepare(`UPDATE chart_of_accounts SET system_key=NULL`).run();
    ledgerSalesStartSet('2026-01-01', db);
    setDays({ '2026-07-15': { cashes: [register({ finalCash: 422.26 })] } });
    expect(dailyClosePost('2026-07-15', db).ok).toBe(true);
    expect(balanceOf('cash_over_short')).toBe(1000);
    expect(byKey('sales').account_number).toBe('4000');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM chart_of_accounts WHERE system_key IS NOT NULL`).get().n).toBe(Object.keys(CLOSE_ACCOUNTS).length);
  });

  it('the migration adds nothing to the stored settings', () => {
    expect(db.prepare(`SELECT COUNT(*) AS n FROM kv_store WHERE key='balanceiq-ledger-sales-start'`).get().n).toBe(0);
  });
});

describe('DCLOSE-009 wiring and wording', () => {
  const MAIN = read('main.js');
  const PRELOAD = read('preload.js');
  const APP = read('src/App.jsx');
  const TR = read('src/i18n/translations.js');
  const BANK = read('src/components/BanqueTab.jsx');
  const PANEL = read('src/components/DailyCloseLedgerPanel.jsx');
  const GL = read('src/components/GrandLivreTab.jsx');
  const SOURCES = read('src/utils/journalSources.mjs');

  it('posting, undoing and the month catch-up go through the handler that shows a refusal', () => {
    for (const ch of ['post', 'reverse', 'postMonth']) {
      expect(MAIN, ch).toMatch(new RegExp(`ledgerHandle\\('ledger:dailyClose:${ch}'`));
    }
    for (const ch of ['post', 'reverse', 'preview', 'status', 'month', 'postMonth', 'startGet', 'startSet', 'depositHint']) {
      expect(MAIN, ch).toContain(`'ledger:dailyClose:${ch}'`);
      expect(PRELOAD, ch).toContain(`ipcRenderer.invoke('ledger:dailyClose:${ch}'`);
    }
    // A reopen the ledger refuses is told to the operator, in words.
    expect(MAIN).toMatch(/verified\?\.to !== 'reopened'[\s\S]{0,200}notifyLedgerFailure\(/);
  });

  it('the day is saved, then posted, when it is locked; no figure is worked out on the screen', () => {
    expect(APP).toMatch(/if\(liveDataRef\.current\?\.\[key\]\)await window\.api\.storage\.set\("dicann-v7",JSON\.stringify\(liveDataRef\.current\)\);\s*const r=await window\.api\.ledger\.dailyClose\.post\(key\);/);
    expect(APP).toMatch(/"balanceiq-closed-days",JSON\.stringify\(next\)\)\.catch\(saveFailed\("balanceiq-closed-days"\)\);\s*\/\/ The day is locked: its sales go to the general ledger\.\s*postCloseToLedger\(key\);/);
    expect(PANEL).not.toMatch(/posVentes|salesForDay|closeFigures/);
  });

  it('the registers as closed are in the stored day before it is posted, with the float the screen used', () => {
    const close = APP.slice(APP.indexOf('const closeDay=useCallback('), APP.indexOf("logUpdate('daily','jour',key,'fermeture'"));
    expect(close).toMatch(/const _openedCents=_closeCfCents>0\?_closeCfCents:null;/);
    expect(close).toMatch(/opening_float_cents:_openedCents/);
    expect(close.indexOf('liveDataRef.current={...liveDataRef.current,[key]:')).toBeGreaterThan(close.indexOf('opening_float_cents:_openedCents'));
    expect(close.indexOf('postCloseToLedger(key)')).toBeGreaterThan(close.indexOf('liveDataRef.current={...liveDataRef.current,[key]:'));
  });

  it('a shift reopened after the day was complete locks and posts the day again when it is closed again', () => {
    expect(APP).toMatch(/const _dayWasFinal=sessionsForDay\.some\(s=>s\.is_final_shift\)&&sessionsForDay\.every\(s=>s\.shift_key===currentShiftKey\|\|\(s\.status!=='draft'&&s\.status!=='reopened'\)\);/);
    expect(APP).toMatch(/if\(!closePolicy\?\.shift_mode_enabled\|\|shiftIsFinal\|\|currentShiftKey==='final'\|\|_dayWasFinal\)\{/);
    // Closing the final shift again does not take its "final" mark away.
    expect(APP).toMatch(/is_final_shift:_isFinalShift\?1:0,/);
  });

  it('a blank tax field has its own message, on the Daily tab and when the posting is refused', () => {
    expect(APP).toMatch(/closeLedger\.blocked==='taxes_blank'\?T\.closeLedgerTaxesBlank:/);
    expect(MAIN).toMatch(/taxesBlank \? 'ledgerCloseTaxesBlank'/);
    const strings = read('src/services/mainStrings.cjs');
    expect((strings.match(/ledgerCloseTaxesBlank:/g) || []).length).toBe(2);
  });

  it('the journal names the source and says where it is undone', () => {
    expect(SOURCES).toMatch(/daily_close:\s+\{ fr: 'Fermeture de journée',\s+en: 'Daily close' \}/);
    expect(SOURCES).toMatch(/daily_close:\s+\{ fr: 'la journée \(la rouvrir\)'/);
    expect(GL).toMatch(/subTab === 'closes'\s+&& <DailyCloseLedgerPanel lang=\{lang\} \/>/);
    expect((GL.match(/tabCloses:/g) || []).length).toBe(2);
  });

  it('every string exists in French and in English', () => {
    for (const key of ['closeLedgerPosted', 'closeLedgerChanged', 'closeLedgerMissing', 'closeLedgerTaxesBlank', 'closeLedgerUpdateBtn', 'closeLedgerPostBtn']) {
      expect((TR.match(new RegExp(`\\n\\s+${key}:`, 'g')) || []).length, key).toBe(2);
    }
    expect(TR).toContain('Fermeture du ${date} inscrite au grand livre');
    expect(TR).toContain('Close of ${date} posted to the ledger');
    for (const key of ['depositCloseHint', 'depositCloseAccount']) {
      expect((BANK.match(new RegExp(`\\n\\s+${key}:`, 'g')) || []).length, key).toBe(2);
    }
    expect(BANK).toContain("L'associer évite de compter la vente deux fois.");
    expect(BANK).toContain('Matching it avoids counting the sale twice.');
    const fr = PANEL.slice(PANEL.indexOf('  fr: {'), PANEL.indexOf('  en: {'));
    const en = PANEL.slice(PANEL.indexOf('  en: {'), PANEL.indexOf('const todayKey'));
    const keys = (block) => [...block.matchAll(/^    (\w+):/gm)].map(m => m[1]).sort();
    expect(keys(fr).length).toBeGreaterThan(20);
    expect(keys(en)).toEqual(keys(fr));
  });

  it('the names of the new accounts are the ones agreed', () => {
    expect([CLOSE_ACCOUNTS.cash_over_short.fr, CLOSE_ACCOUNTS.cash_over_short.en]).toEqual(['Écarts de caisse', 'Cash over and short']);
    expect([CLOSE_ACCOUNTS.card_clearing.fr, CLOSE_ACCOUNTS.card_clearing.en]).toEqual(['Cartes à recevoir de la banque', 'Card receipts in transit']);
    expect([CLOSE_ACCOUNTS.delivery_receivable.fr, CLOSE_ACCOUNTS.delivery_receivable.en]).toEqual(['Plateformes de livraison à recevoir', 'Delivery platforms receivable']);
  });
});
