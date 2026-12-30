// Shared rules of a GST/QST period, used by the calculation (database.js) and
// by the Taxes screen, so the two cannot drift apart.

const MONTH = /^(\d{4})-(\d{2})$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

const lastDayOfMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

// The first and last day a period covers, as YYYY-MM-DD.
//
// The Taxes screen picks months ("2026-07" to "2026-09"). Compared as text
// against a date, "2026-09" comes BEFORE every day of September, so a period
// end left in month form dropped the whole last month of invoices, bills and
// bank lines from the return. Every date filter goes through this first.
export function periodBounds(periodStart, periodEnd) {
  const s = String(periodStart || '');
  const e = String(periodEnd || '');
  let start, end;
  let m = MONTH.exec(s);
  if (m) start = `${m[1]}-${m[2]}-01`;
  else if (DAY.test(s)) start = s;
  m = MONTH.exec(e);
  if (m) end = `${m[1]}-${m[2]}-${String(lastDayOfMonth(Number(m[1]), Number(m[2]))).padStart(2, '0')}`;
  else if (DAY.test(e)) end = e;
  if (!start || !end) throw new Error(`Not a tax period: ${s} to ${e}`);
  if (start > end) throw new Error(`Tax period ends before it starts: ${s} to ${e}`);
  return { start, end, startMonth: start.slice(0, 7), endMonth: end.slice(0, 7) };
}

// True when two periods share at least one day.
export function periodsOverlap(aStart, aEnd, bStart, bEnd) {
  const a = periodBounds(aStart, aEnd);
  const b = periodBounds(bStart, bEnd);
  return a.start <= b.end && b.start <= a.end;
}

// The figures a saved period keeps, from a calculation. Boxes 105/205 are tax
// collected plus adjustments (a bad debt recovered, a change carried from a
// return already filed); 108/208 are credits plus adjustments (a bad debt
// written off), so the saved period and the printed sheet carry them inside
// those totals. The net is line 109/209: instalments and rebates (110, 111,
// 210, 211) come off it afterwards and are kept apart.
export function savedFiguresFrom(computed) {
  const c = computed || {};
  const n = (v) => Number(v) || 0;
  const carried = sumFigures((c.adjustments || []).filter((a) => a && a.included).map((a) => a.figures));
  const tpsCollected = n(c.tpsCollected) + n(c.tpsBadDebtRecovered) + carried.gstCollected / 100;
  const tvqCollected = n(c.tvqCollected) + n(c.tvqBadDebtRecovered) + carried.qstCollected / 100;
  const tpsCti = n(c.tpsCti) + n(c.tpsBadDebtWrittenOff) + carried.gstCredits / 100;
  const tvqRti = n(c.tvqRti) + n(c.tvqBadDebtWrittenOff) + carried.qstCredits / 100;
  return {
    tpsCollected, tvqCollected, tpsCti, tvqRti,
    netTpsOwed: n(c.netTpsOwed) + (carried.gstCollected - carried.gstCredits) / 100,
    netTvqOwed: n(c.netTvqOwed) + (carried.qstCollected - carried.qstCredits) / 100,
    supplies: n(c.supplies),
  };
}

// A difference under half a cent is rounding, not a change.
export const TAX_CHANGE_TOLERANCE = 0.005;

// How far today's calculation is from the figures a period was saved with.
// Null when nothing moved.
export function changeSinceSaved(row, computed) {
  if (!row || !computed) return null;
  const now = savedFiguresFrom(computed);
  const gst = now.netTpsOwed - (Number(row.net_tps_owed) || 0);
  const qst = now.netTvqOwed - (Number(row.net_tvq_owed) || 0);
  if (Math.abs(gst) < TAX_CHANGE_TOLERANCE && Math.abs(qst) < TAX_CHANGE_TOLERANCE) return null;
  return { gst: Math.round(gst * 100) / 100, qst: Math.round(qst * 100) / 100 };
}

// The same tax can reach the return twice: once from the daily close and once
// from a bank deposit of those same sales coded to a sales account with tax.
// The app cannot tell a till deposit from an unrelated sale, so it warns
// whenever a period holds both.
export function doubleCountRisk(computed) {
  const c = computed || {};
  const register = Math.abs(Number(c.tpsCollectedFromRegister) || 0) + Math.abs(Number(c.tvqCollectedFromRegister) || 0);
  const bank = Math.abs(Number(c.tpsCollectedFromBank) || 0) + Math.abs(Number(c.tvqCollectedFromBank) || 0);
  return register >= TAX_CHANGE_TOLERANCE && bank >= TAX_CHANGE_TOLERANCE;
}

// ── A return that ties to the ledger ─────────────────────────────────────────

// The calculation the figures of a period were worked out with. A return filed
// under another calculation can differ from today's for that reason alone, so a
// difference found on it is shown for the owner to judge and is never carried
// to the next return on its own. Change this whenever the calculation changes.
export const TAX_FORMULA = 'v2-2026-12';

// Where the figures of a period come from.
//   books   the daily closes, the bank lines and the monthly P&L as the screens
//           hold them, plus the ledger for invoices and supplier bills (the
//           method used before the daily closes reached the ledger)
//   ledger  the ledger only
//   mixed   the ledger start date falls inside the period: the days before it
//           by the books, the days from it by the ledger
export const TAX_BASIS = { BOOKS: 'books', LEDGER: 'ledger', MIXED: 'mixed' };

// The ledger entry that closes a filed return, and the accounts it uses. The
// first four are the standard chart's; the last is added by migration 57 and is
// found by its key (chart_of_accounts.system_key).
export const TAX_FILING_SOURCE = 'tax_filing';
export const TAX_ACCOUNTS = {
  gstPayable: { number: '2100', key: 'gst_payable' },
  qstPayable: { number: '2110', key: 'qst_payable' },
  gstItc:     { number: '1400' },
  qstItr:     { number: '1410' },
  netPayable: { number: '2150', key: 'sales_tax_payable', fr: 'Taxes de vente nettes à payer', en: 'Net sales tax payable' },
};

// Ledger sources whose lines on 2100/2110 are tax collected on a sale, and on
// 1400/1410 tax paid on a purchase. A reversal is judged by the entry it reverses.
export const TAX_SALE_SOURCES = ['invoice', 'credit_note', 'cheque'];
export const TAX_PURCHASE_SOURCES = ['supplier_bill', 'cheque'];
export const TAX_CLOSE_SOURCE = 'daily_close';
export const TAX_BANK_SOURCE = 'bank_tx';

const FIGURE_KEYS = ['gstCollected', 'qstCollected', 'gstCredits', 'qstCredits'];
const ACCOUNT_KEYS = ['gstPayable', 'qstPayable', 'gstItc', 'qstItr'];
const cents = (v) => Math.round((Number(v) || 0) * 100);
const whole = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);

export const emptyFigures = () => ({ gstCollected: 0, qstCollected: 0, gstCredits: 0, qstCredits: 0, accounts: null });

// A period's own figures, in cents: boxes 105, 205, 108 and 208 before anything
// carried from another return. `accounts` is what those figures are in the
// ledger, account by account (2100 and 2110 as credits, 1400 and 1410 as
// debits); null when part of the period is not from the ledger.
export function ownFigures(computed) {
  const c = computed || {};
  const n = (v) => Number(v) || 0;
  // Each box is rounded once, as the saved period rounds it.
  const f = {
    gstCollected: cents(n(c.tpsCollected) + n(c.tpsBadDebtRecovered)),
    qstCollected: cents(n(c.tvqCollected) + n(c.tvqBadDebtRecovered)),
    gstCredits: cents(n(c.tpsCti) + n(c.tpsBadDebtWrittenOff)),
    qstCredits: cents(n(c.tvqRti) + n(c.tvqBadDebtWrittenOff)),
    accounts: null,
  };
  if (c.basis === TAX_BASIS.LEDGER) {
    // A bad debt written off is a debit to the tax collected account: it is on
    // the credits side of the return and on the payable account in the ledger.
    f.accounts = {
      gstPayable: f.gstCollected - cents(c.tpsBadDebtWrittenOff),
      qstPayable: f.qstCollected - cents(c.tvqBadDebtWrittenOff),
      gstItc: f.gstCredits - cents(c.tpsBadDebtWrittenOff),
      qstItr: f.qstCredits - cents(c.tvqBadDebtWrittenOff),
    };
  }
  return f;
}

function normalFigures(f) {
  const out = emptyFigures();
  if (!f || typeof f !== 'object') return out;
  for (const k of FIGURE_KEYS) out[k] = whole(f[k]);
  if (f.accounts && typeof f.accounts === 'object') {
    out.accounts = {};
    for (const k of ACCOUNT_KEYS) out.accounts[k] = whole(f.accounts[k]);
  }
  return out;
}

// a - b. The account side is kept only when both have one.
export function diffFigures(a, b) {
  const x = normalFigures(a), y = normalFigures(b);
  const out = emptyFigures();
  for (const k of FIGURE_KEYS) out[k] = x[k] - y[k];
  if (x.accounts && y.accounts) {
    out.accounts = {};
    for (const k of ACCOUNT_KEYS) out.accounts[k] = x.accounts[k] - y.accounts[k];
  }
  return out;
}

// The sum of a list. The account side is kept only when every one has it.
export function sumFigures(list) {
  const out = emptyFigures();
  const all = (list || []).map(normalFigures);
  for (const f of all) for (const k of FIGURE_KEYS) out[k] += f[k];
  if (all.length && all.every((f) => f.accounts)) {
    out.accounts = { gstPayable: 0, qstPayable: 0, gstItc: 0, qstItr: 0 };
    for (const f of all) for (const k of ACCOUNT_KEYS) out.accounts[k] += f.accounts[k];
  }
  return out;
}

export function isZeroFigures(f) {
  const x = normalFigures(f);
  return FIGURE_KEYS.every((k) => x[k] === 0) && (!x.accounts || ACCOUNT_KEYS.every((k) => x.accounts[k] === 0));
}

// What a change is worth on the return: more tax to remit when positive.
export const figuresNet = (f) => {
  const x = normalFigures(f);
  return { gst: x.gstCollected - x.gstCredits, qst: x.qstCollected - x.qstCredits };
};

const parseList = (text) => {
  try { const v = JSON.parse(text || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; }
};
const parseObject = (text) => {
  try { const v = JSON.parse(text || 'null'); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch (_) { return null; }
};

// What a saved period carried from returns already filed: [{ periodId, periodStart, periodEnd, figures }].
export const carriedOf = (row) => parseList(row && row.adjust_json).filter((a) => a && a.periodId != null);
// Differences of a filed return the owner reported another way: [{ at, note, figures }].
export const settledOf = (row) => parseList(row && row.settled_json).filter((a) => a && a.figures);
// A saved period's own figures: what its row holds (the figures that were
// filed), less what it carried from other returns. The account side is the one
// kept when the period was saved (own_json); a period saved before this version
// has none.
export function ownOfRow(row) {
  const r = row || {};
  const own = {
    gstCollected: cents(r.tps_collected), qstCollected: cents(r.tvq_collected),
    gstCredits: cents(r.tps_cti), qstCredits: cents(r.tvq_rti), accounts: null,
  };
  for (const a of carriedOf(r)) {
    const f = normalFigures(a.figures);
    for (const k of FIGURE_KEYS) own[k] -= f[k];
  }
  const kept = parseObject(r.own_json);
  if (kept && kept.accounts) own.accounts = normalFigures(kept).accounts;
  return own;
}

// What is left to report of a filed return: today's figures for its months,
// less what was filed, less what later returns already carried, less what the
// owner reported another way. All zero when nothing is left.
//   filedRow   the filed period
//   ownNow     its own figures as the books stand today (ownFigures)
//   allRows    every saved period, to find what was already carried
export function outstandingOf(filedRow, ownNow, allRows) {
  let left = diffFigures(ownNow, ownOfRow(filedRow));
  for (const row of allRows || []) {
    if (!row || row.status !== 'filed' || row.id === filedRow.id) continue;
    for (const a of carriedOf(row)) {
      if (String(a.periodId) === String(filedRow.id)) left = diffFigures(left, a.figures);
    }
  }
  for (const s of settledOf(filedRow)) left = diffFigures(left, s.figures);
  // Figures read from the books are not whole cents (a rate applied to a typed
  // revenue): a cent either way there is rounding, not a change.
  if (!left.accounts) for (const k of FIGURE_KEYS) if (Math.abs(left[k]) <= 1) left[k] = 0;
  return left;
}

// A change found on a filed return is carried to the next one on its own only
// when that return was worked out with today's calculation. Otherwise the
// difference may come from the calculation and not from the books: it is shown,
// and the owner decides.
export const carriesByDefault = (filedRow) => !!filedRow && filedRow.formula === TAX_FORMULA;

// The lines of a return, in cents, from what a saved period holds.
//   105/205  tax collected and adjustments     108/208  credits and adjustments
//   109/209  net tax                           110/210  instalments
//   111/211  rebates                           113/213  balance (negative: refund)
export function returnBoxes(row) {
  const r = row || {};
  const b = {
    101: cents(r.supplies),
    105: cents(r.tps_collected), 108: cents(r.tps_cti),
    110: whole(r.instalment_gst_cents), 111: whole(r.rebate_gst_cents),
    205: cents(r.tvq_collected), 208: cents(r.tvq_rti),
    210: whole(r.instalment_qst_cents), 211: whole(r.rebate_qst_cents),
  };
  b[109] = b[105] - b[108];
  b[113] = b[109] - b[110] - b[111];
  b[209] = b[205] - b[208];
  b[213] = b[209] - b[210] - b[211];
  // One return, one figure: a GST refund comes off the QST owing and the other way round.
  b.balance = b[113] + b[213];
  return b;
}

// The lines of the entry that closes a filed return to "Net sales tax payable":
// { key, cents }, cents positive for a debit. They add up to zero. Empty when
// the figures are not in the ledger (no account side) or come to nothing.
export function filingEntryLines(accounts) {
  if (!accounts) return [];
  const a = {};
  for (const k of ACCOUNT_KEYS) a[k] = whole(accounts[k]);
  const lines = [];
  const add = (key, c) => { if (c) lines.push({ key, cents: c }); };
  add('gstPayable', a.gstPayable);
  add('qstPayable', a.qstPayable);
  add('gstItc', -a.gstItc);
  add('qstItr', -a.qstItr);
  add('netPayable', -(a.gstPayable + a.qstPayable - a.gstItc - a.qstItr));
  return lines;
}
