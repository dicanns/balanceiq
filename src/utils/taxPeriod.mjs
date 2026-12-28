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
// collected plus adjustments (a bad debt recovered); 108/208 are credits plus
// adjustments (a bad debt written off), so the saved period and the printed
// sheet carry them inside those totals.
export function savedFiguresFrom(computed) {
  const c = computed || {};
  const n = (v) => Number(v) || 0;
  return {
    tpsCollected: n(c.tpsCollected) + n(c.tpsBadDebtRecovered),
    tvqCollected: n(c.tvqCollected) + n(c.tvqBadDebtRecovered),
    tpsCti: n(c.tpsCti) + n(c.tpsBadDebtWrittenOff),
    tvqRti: n(c.tvqRti) + n(c.tvqBadDebtWrittenOff),
    netTpsOwed: n(c.netTpsOwed),
    netTvqOwed: n(c.netTvqOwed),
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
