// GIFI codes (IGRF in French): the index of financial statement items the CRA
// asks for with a corporate return (guide RC4088). An account of the chart
// carries one code; the package for the accountant adds the accounts up by code.
//
// The list of items is in gifiCodes.mjs, taken from the guide. The codes the
// standard chart starts with are GIFI_STANDARD in src/db/migrations.js. That
// choice has not been reviewed by an accountant: GIFI_MAPPING_REVIEWED says so
// wherever the codes are shown, and changes only when one has signed it off.
import { GIFI_CODES } from './gifiCodes.mjs';

export const GIFI_MAPPING_REVIEWED = false;

// Totals and items worked out from the others: never put on an account.
export const GIFI_TOTALS = {
  totalAssets: '2599', totalLiabilities: '3499', retainedEarnings: '3600', totalEquity: '3620', totalLiabilitiesAndEquity: '3640',
  retainedStart: '3660', netIncomeRetained: '3680', otherRetained: '3740', retainedEnd: '3849',
  totalSales: '8089', totalRevenue: '8299', costOfSales: '8518', grossProfit: '8519',
  operatingExpenses: '9367', totalExpenses: '9368', netNonFarming: '9369', beforeTaxes: '9970', netIncome: '9999',
};
const COMPUTED = new Set(['1599', '2008', '2009', '2178', '2179', '2589', '2599', '3139', '3450', '3499', '3620', '3640', '3660', '3680', '3849',
  '8089', '8299', '8518', '8519', '9367', '9368', '9369', '9659', '9898', '9899', '9970', '9999']);

export const gifiName = (code, lang) => { const n = GIFI_CODES[String(code || '')]; return n ? n[lang === 'en' ? 0 : 1] : ''; };

// Where a code sits on the statements. Farming (9370 to 9899) and the items of
// other comprehensive income (7000s) are not handled: no section.
export function gifiSection(code) {
  const c = String(code || '');
  if (!/^\d{4}$/.test(c)) return null;
  if (c >= '1000' && c <= '2598') return 'asset';
  if (c >= '2600' && c <= '3498') return 'liability';
  if (c >= '3500' && c <= '3619') return 'equity';
  if (c >= '3661' && c <= '3848') return 'retained';
  if (c >= '8000' && c <= '8298') return 'revenue';
  if (c >= '8300' && c <= '8517') return 'costOfSales';
  if (c >= '8520' && c <= '9366') return 'expense';
  if (c >= '9975' && c <= '9998') return 'after';
  return null;
}
// A code an account may carry: in the guide's list, in a section handled here, and not a total.
export const isAssignableGifi = (code) => !!GIFI_CODES[String(code || '')] && !COMPUTED.has(String(code)) && gifiSection(code) !== null;

const SECTION_OF_TYPE = { asset: 'asset', liability: 'liability', equity: 'equity', revenue: 'revenue', cogs: 'costOfSales', expense: 'expense' };
// Whether a code sits on the same side of the statements as an account of that
// type. A code from another side is allowed (an owner's loan kept in an equity
// account is a liability to the CRA) but is never suggested.
export const gifiFitsType = (code, type) => {
  const section = gifiSection(code);
  return !!section && (section === SECTION_OF_TYPE[type] || (section === 'retained' && type === 'equity'));
};
const CREDIT_SIDE = new Set(['liability', 'equity', 'retained', 'revenue']);
// Half a dollar rounds away from zero on both sides, so a debit and its credit round alike.
export const wholeDollars = (cents) => (cents < 0 ? -1 : 1) * Math.round(Math.abs(cents) / 100);

// The statements by GIFI code, in whole dollars.
//   rows: [{ number, gifi, type, opening, closing }] in cents, a debit positive
//         (an income account's closing is what the year moved).
// An account without a code is counted in the section of its own type, on a
// line of its own with an empty code. Retained earnings (3600) is what is left
// of the rounded assets after the rounded liabilities and the other equity, so
// the balance sheet balances; `rounding` is how many dollars that moved, and
// `differenceCents` is the same identity before any rounding: it must be 0.
export function gifiStatement(rows) {
  const lines = new Map();
  const cents = { asset: 0, liability: 0, equity: 0, retained: 0, revenue: 0, costOfSales: 0, expense: 0, after: 0 };
  const withoutCode = [];
  let startCents = 0;
  const add = (section, code, amount, account) => {
    const key = `${section}|${code}`;
    const line = lines.get(key) || { section, code, cents: 0, accounts: [] };
    line.cents += amount;
    if (account && !line.accounts.includes(account)) line.accounts.push(account);
    lines.set(key, line);
    cents[section] += amount;
  };
  for (const r of rows || []) {
    const code = isAssignableGifi(r.gifi) || r.gifi === GIFI_TOTALS.retainedEarnings ? r.gifi : '';
    const label = r.number || '';
    if (!code && label) withoutCode.push(label);
    if (code === GIFI_TOTALS.retainedEarnings) {
      // What it held at the start is the opening retained earnings; an entry
      // made to it during the year is an "other item" of the statement.
      startCents += -r.opening;
      if (r.closing !== r.opening) add('retained', GIFI_TOTALS.otherRetained, -(r.closing - r.opening), label);
      continue;
    }
    const section = code ? gifiSection(code) : (SECTION_OF_TYPE[r.type] || 'expense');
    add(section, code, CREDIT_SIDE.has(section) ? -r.closing : r.closing, label);
  }
  const list = [...lines.values()].filter((l) => l.cents !== 0).map((l) => ({ ...l, dollars: wholeDollars(l.cents) }))
    .sort((a, b) => (a.code || 'zzzz').localeCompare(b.code || 'zzzz'));
  const of = (section) => list.filter((l) => l.section === section);
  const sum = (ls) => ls.reduce((s, l) => s + l.dollars, 0);
  const assets = sum(of('asset')), liabilities = sum(of('liability')), otherEquity = sum(of('equity'));
  const revenue = sum(of('revenue')), sales = sum(of('revenue').filter((l) => l.code && l.code < GIFI_TOTALS.totalSales));
  const costOfSales = sum(of('costOfSales')), operating = sum(of('expense')), after = sum(of('after'));
  const totalExpenses = costOfSales + operating;
  const netNonFarming = revenue - totalExpenses;
  const netIncome = netNonFarming - after;
  const retainedStart = wholeDollars(startCents);
  const retainedMoves = sum(of('retained'));
  const retainedEnd = assets - liabilities - otherEquity;
  const netIncomeCents = cents.revenue - cents.costOfSales - cents.expense - cents.after;
  return {
    sections: { asset: of('asset'), liability: of('liability'), equity: of('equity'), retained: of('retained'), revenue: of('revenue'), costOfSales: of('costOfSales'), expense: of('expense'), after: of('after') },
    totals: {
      assets, liabilities, otherEquity, retainedEnd, equity: otherEquity + retainedEnd, liabilitiesAndEquity: liabilities + otherEquity + retainedEnd,
      retainedStart, retainedMoves, sales, revenue, costOfSales, grossProfit: sales - costOfSales, operating, totalExpenses, netNonFarming, after, netIncome,
    },
    rounding: retainedEnd - retainedStart - netIncome - retainedMoves,
    differenceCents: cents.asset - cents.liability - cents.equity - cents.retained - startCents - netIncomeCents,
    lineCount: list.length,
    withoutCode,
  };
}
