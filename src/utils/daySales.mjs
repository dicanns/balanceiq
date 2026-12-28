// One calculation of a day's sales, for every screen and report.
//
// The Daily tab, the monthly P&L, the year-end package, the network view and the
// GST/QST return each worked a day out their own way, so the same day could give
// five different sales figures:
//   - the return and the year-end package read `cashes` only, so a store closing
//     by shift (its registers are in `shiftCashes`) reported no sales at all;
//   - the return ignored discounts and refunds, the Daily tab subtracted them;
//   - with no POS figures, the Daily tab took the counted money (tax included,
//     float included) as sales before tax and added tax on top; the year-end
//     package took it as revenue, tax and all; the network view left out the
//     drops to the safe.
// Everything now goes through salesForDay. Amounts are integer cents.
//
// The rules, one register at a time:
//   POS figures typed or imported (posVentes is filled in):
//     net   = POS sales - discounts - refunds
//     taxes = the POS's own GST and QST when given; otherwise the rates applied
//             to the taxable part of net (net less non-taxable sales)
//   No POS figures, money counted:
//     counted = terminal total + cash counted + drops to the safe + deliveries - float
//     That money holds the tax, so the tax is taken out of it:
//     gst = counted x 5 / 114.975, qst = counted x 9.975 / 114.975, net = the rest.
//   Neither: the register adds nothing.

export const GST_RATE = 0.05;
export const QST_RATE = 0.09975;

const toCents = (v) => Math.round((Number(v) || 0) * 100);
const given = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

// The registers of a day: every shift's registers when the day was closed by
// shift, the day's own registers otherwise. Same rule as the Daily tab.
export function registersOfDay(day) {
  if (!day || typeof day !== 'object') return [];
  const shifts = day.shiftCashes && typeof day.shiftCashes === 'object'
    ? Object.values(day.shiftCashes).flatMap((list) => (Array.isArray(list) ? list : []))
    : [];
  if (shifts.length > 0) return shifts.filter(Boolean);
  return Array.isArray(day.cashes) ? day.cashes.filter(Boolean) : [];
}

const EMPTY = Object.freeze({
  source: null, gross: 0, discounts: 0, refunds: 0, net: 0, taxable: 0, nonTaxable: 0,
  gst: 0, qst: 0, total: 0, cards: 0, deliveries: 0,
});

// One register. `source` is 'pos', 'counted' or null (nothing to report).
export function salesForRegister(c) {
  if (!c || typeof c !== 'object') return { ...EMPTY };
  const cards = given(c.interac) ? toCents(c.interac) : 0;

  if (given(c.posVentes)) {
    const gross = toCents(c.posVentes);
    const discounts = given(c.posDiscounts) ? toCents(c.posDiscounts) : 0;
    const refunds = given(c.posRefunds) ? toCents(c.posRefunds) : 0;
    const net = gross - discounts - refunds;
    const nonTaxable = given(c.posNonTaxable) ? Math.min(Math.max(toCents(c.posNonTaxable), 0), Math.max(net, 0)) : 0;
    const taxable = net - nonTaxable;
    const gst = given(c.posTPS) ? toCents(c.posTPS) : Math.round(taxable * GST_RATE);
    const qst = given(c.posTVQ) ? toCents(c.posTVQ) : Math.round(taxable * QST_RATE);
    return {
      source: 'pos', gross, discounts, refunds, net, taxable, nonTaxable, gst, qst,
      // What the POS collected, tax included: the same figure the drawer is
      // checked against (posTotalCents in registerCash.mjs).
      total: net + gst + qst,
      cards,
      deliveries: given(c.posLivraisons) ? toCents(c.posLivraisons) : (given(c.livraisons) ? toCents(c.livraisons) : 0),
    };
  }

  // Counted money needs the cash count and at least the terminal total or the float.
  if (given(c.finalCash) && (given(c.interac) || given(c.float))) {
    const deliveries = given(c.livraisons) ? toCents(c.livraisons) : 0;
    const counted = cards + toCents(c.finalCash) + (given(c.deposits) ? toCents(c.deposits) : 0)
      + deliveries - (given(c.float) ? toCents(c.float) : 0);
    const divisor = 1 + GST_RATE + QST_RATE;
    const gst = Math.round(counted * GST_RATE / divisor);
    const qst = Math.round(counted * QST_RATE / divisor);
    const net = counted - gst - qst;
    return {
      source: 'counted', gross: net, discounts: 0, refunds: 0, net, taxable: net, nonTaxable: 0,
      gst, qst, total: counted, cards, deliveries,
    };
  }

  return { ...EMPTY, cards };
}

// The whole day, summed over its registers. `source` is 'pos' when every
// register that reported had POS figures, 'counted' when none had, 'mixed'
// otherwise, and null when the day has no sales figure at all.
export function salesForDay(day) {
  const out = { ...EMPTY, registers: 0 };
  let pos = 0, counted = 0;
  for (const c of registersOfDay(day)) {
    const r = salesForRegister(c);
    if (!r.source) continue;
    out.registers += 1;
    if (r.source === 'pos') pos += 1; else counted += 1;
    for (const k of ['gross', 'discounts', 'refunds', 'net', 'taxable', 'nonTaxable', 'gst', 'qst', 'total', 'cards', 'deliveries']) {
      out[k] += r[k];
    }
  }
  out.source = out.registers === 0 ? null : counted === 0 ? 'pos' : pos === 0 ? 'counted' : 'mixed';
  return out;
}

// The same figures in dollars, for the screens that still work in dollars.
export function salesForDayDollars(day) {
  const s = salesForDay(day);
  return {
    source: s.source, registers: s.registers,
    gross: s.gross / 100, discounts: s.discounts / 100, refunds: s.refunds / 100, net: s.net / 100,
    taxable: s.taxable / 100, nonTaxable: s.nonTaxable / 100, gst: s.gst / 100, qst: s.qst / 100,
    total: s.total / 100, cards: s.cards / 100, deliveries: s.deliveries / 100,
  };
}

// ── What the correction changed ──────────────────────────────────────────────
// True when a day's sales, as the Daily tab, the monthly P&L or the GST/QST
// return showed them before this single calculation, differ from what they show
// now. Used once, to tell the owner which months to look at again. (The year-end
// package is left out: it is produced on demand and changed for every day.)
export function dayChangedByCorrection(day) {
  if (!day || typeof day !== 'object') return false;
  const registers = registersOfDay(day);
  const reporting = registers.map(salesForRegister).filter((r) => r.source);
  if (reporting.length === 0) return false;
  // Closed by shift: the return and the year-end package saw no sales.
  const byShift = day.shiftCashes && typeof day.shiftCashes === 'object'
    && Object.values(day.shiftCashes).some((l) => Array.isArray(l) && l.length > 0);
  if (byShift) return true;
  // Discounts or refunds: the return did not subtract them.
  if (reporting.some((r) => r.discounts !== 0 || r.refunds !== 0)) return true;
  // Counted money with no POS figures: taken as sales before tax, or as revenue.
  if (reporting.some((r) => r.source === 'counted')) return true;
  // POS sales of zero beside counted money: the Daily tab fell back on the money.
  if (reporting.every((r) => r.source === 'pos' && r.gross === 0) && registers.some((c) => given(c.finalCash))) return true;
  return false;
}

// The months ("YYYY-MM") holding at least one such day, oldest first.
export function monthsChangedByCorrection(liveData) {
  const months = new Set();
  for (const [key, day] of Object.entries(liveData || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
    if (dayChangedByCorrection(day)) months.add(key.slice(0, 7));
  }
  return [...months].sort();
}
