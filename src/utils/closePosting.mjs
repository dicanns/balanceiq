// A closed day, as one balanced ledger entry.
//
// Till sales never reached the general ledger: the income statement and the
// balance sheet missed them unless the owner coded bank deposits as revenue,
// which then counted the same tax twice on the GST/QST return. A closed day is
// now posted as one entry dated that day. Sales and taxes come from the one
// calculation of a day's sales (daySales.mjs); the money comes from the same
// figures the drawer check reads (registerCash.mjs), so the amount booked to
// "Cash over and short" is the variance the close showed.
//
//   Debit   Card receipts in transit        the terminal total (card tips included)
//   Debit   Undeposited funds               cash counted + drops, less the float
//   Debit   Delivery platforms receivable   what the delivery platforms collected
//   Debit   Sales returns and allowances    discounts and refunds
//   Dr/Cr   Till movements to classify      paid-outs, paid-ins, cash tips, till transfers
//   Dr/Cr   Cash over and short             the variance
//   Credit  Sales                           sales before discounts and refunds
//   Credit  GST payable, QST payable        the taxes
//
// A tip left on a card is inside the terminal total and is handed over in cash
// from the drawer, so it adds to the cards and comes off the cash: no line.
// A bank deposit is then matched to the three "in transit" accounts, not to
// revenue. Amounts are integer cents.

import { salesForRegister } from './daySales.mjs';
import { posTotalCents } from './registerCash.mjs';
import { SHIFT_KEYS } from './shiftOrder.mjs';

export const CLOSE_SOURCE = 'daily_close';

// The accounts an entry uses, by the key the chart keeps for them
// (chart_of_accounts.system_key), so a posting never depends on a number the
// owner may have given to something else. `number` is where the account sits in
// the standard chart; the last four are added by migration 55.
export const CLOSE_ACCOUNTS = {
  sales:               { number: '4000' },
  sales_returns:       { number: '4100' },
  gst_payable:         { number: '2100' },
  qst_payable:         { number: '2110' },
  undeposited:         { number: '1050' },
  card_clearing:       { number: '1060', type: 'asset',   fr: 'Cartes à recevoir de la banque',      en: 'Card receipts in transit' },
  delivery_receivable: { number: '1070', type: 'asset',   fr: 'Plateformes de livraison à recevoir', en: 'Delivery platforms receivable' },
  till_to_classify:    { number: '1080', type: 'asset',   fr: 'Mouvements de caisse à classer',      en: 'Till movements to classify' },
  cash_over_short:     { number: '6440', type: 'expense', fr: 'Écarts de caisse',                    en: 'Cash over and short' },
};

// The accounts a bank deposit of the day's takings is matched to.
export const CLOSE_CLEARING_KEYS = ['undeposited', 'card_clearing', 'delivery_receivable'];

const toCents = (v) => Math.round((Number(v) || 0) * 100);
const given = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const whole = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);

// The registers of a day with the shift each belongs to, shifts in the order
// they are worked. Same rule as registersOfDay: every shift's registers when
// the day was closed by shift, the day's own registers otherwise.
export function registersWithShift(day) {
  if (!day || typeof day !== 'object') return [];
  const out = [];
  if (day.shiftCashes && typeof day.shiftCashes === 'object') {
    const keys = Object.keys(day.shiftCashes).sort((a, b) => {
      const ia = SHIFT_KEYS.indexOf(a), ib = SHIFT_KEYS.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    });
    for (const shiftKey of keys) {
      const list = Array.isArray(day.shiftCashes[shiftKey]) ? day.shiftCashes[shiftKey] : [];
      list.forEach((cash, index) => { if (cash) out.push({ shiftKey, index, cash }); });
    }
  }
  if (out.length > 0) return out;
  (Array.isArray(day.cashes) ? day.cashes : []).forEach((cash, index) => { if (cash) out.push({ shiftKey: null, index, cash }); });
  return out;
}

// The figures of a day's entry.
//   advanced        the store uses the detailed drawer check (paid-outs, paid-ins,
//                   cash tips, till transfers, drops to the safe)
//   dropCentsFor    ({ shiftKey, index, cash }) => the drops to the safe the close
//                   screen gives that register, in cents (advanced only)
//   floatCentsFor   ({ shiftKey, index, cash }) => the float a register opened
//                   with, in cents; the float typed on the register by default
// `overShort` is positive when there is more money than the POS explains.
// `uncounted` is the number of registers closed without a cash count: their
// cash is taken as what the POS expects, so they add no variance.
// `taxBlank` is the number of registers with POS sales and a tax field left
// blank: the sales calculation works the tax out from the rate while the drawer
// check counts none, so the two cannot both be booked. Such a day is not posted
// until the taxes are typed (0 when the sales carried none).
export function closeFigures(day, { advanced = false, dropCentsFor = null, floatCentsFor = null } = {}) {
  const f = {
    registers: 0, uncounted: 0, taxBlank: 0,
    gross: 0, discounts: 0, refunds: 0, net: 0, gst: 0, qst: 0, total: 0,
    cards: 0, deliveries: 0, cash: 0,
    paidOuts: 0, paidIns: 0, cashTips: 0, tillOut: 0, tillIn: 0, drops: 0,
    overShort: 0,
  };
  for (const reg of registersWithShift(day)) {
    const c = reg.cash;
    const r = salesForRegister(c);
    if (!r.source) continue;
    f.registers += 1;
    for (const k of ['gross', 'discounts', 'refunds', 'net', 'gst', 'qst', 'total', 'cards', 'deliveries']) f[k] += r[k];

    if (r.source === 'counted') {
      // The sales were worked out from this money, with the float typed on the
      // register: the money is the sales, to the cent.
      f.cash += r.total - r.cards - r.deliveries;
      continue;
    }

    // The drawer is checked against posTotalCents; the entry must be too.
    if (r.total !== posTotalCents(c)) f.taxBlank += 1;

    const adv = advanced ? {
      paidOuts: whole(c.paid_outs_cents), paidIns: whole(c.paid_ins_cents), cashTips: whole(c.cash_tips_paid_cents),
      tillOut: whole(c.till_transfers_out_cents), tillIn: whole(c.till_transfers_in_cents),
    } : { paidOuts: 0, paidIns: 0, cashTips: 0, tillOut: 0, tillIn: 0 };
    for (const k of Object.keys(adv)) f[k] += adv[k];
    const left = adv.paidOuts + adv.cashTips + adv.tillOut - adv.paidIns - adv.tillIn;
    const expected = r.total - r.cards - r.deliveries - left;

    if (given(c.finalCash)) {
      const opened = floatCentsFor ? whole(floatCentsFor(reg)) : (given(c.float) ? toCents(c.float) : 0);
      // A drop to the safe left the drawer but not the business. In the simple
      // check the close screen carries the drops into the register's deposits.
      const drops = advanced && dropCentsFor ? whole(dropCentsFor(reg)) : 0;
      const cash = toCents(c.finalCash) + (given(c.deposits) ? toCents(c.deposits) : 0) - opened + drops;
      f.drops += drops;
      f.cash += cash;
      f.overShort += cash - expected;
    } else {
      f.uncounted += 1;
      f.cash += expected;
    }
  }
  return f;
}

// The lines of the entry: { key, cents, memo }, cents positive for a debit and
// negative for a credit. They always add up to zero. An empty list means the
// day has nothing to post.
export function closeEntryLines(figures) {
  const f = figures || {};
  if (!f.registers) return [];
  const lines = [];
  const add = (key, cents, memo = null) => { if (cents) lines.push({ key, cents, memo }); };
  add('card_clearing', f.cards);
  add('undeposited', f.cash);
  add('delivery_receivable', f.deliveries);
  add('till_to_classify', f.paidOuts, 'paid_outs');
  add('till_to_classify', f.cashTips, 'cash_tips');
  add('till_to_classify', f.tillOut, 'till_out');
  add('till_to_classify', -f.paidIns, 'paid_ins');
  add('till_to_classify', -f.tillIn, 'till_in');
  add('sales_returns', f.discounts, 'discounts');
  add('sales_returns', f.refunds, 'refunds');
  add('cash_over_short', -f.overShort);
  add('sales', -f.gross);
  add('gst_payable', -f.gst);
  add('qst_payable', -f.qst);
  return lines;
}

export const linesBalance = (lines) => (lines || []).reduce((s, l) => s + l.cents, 0);

// What a list of lines comes to, account by account: { [accountId]: cents }.
// Used to tell whether the entry in the ledger still says what the day says.
export function netByAccount(lines, idOf = (l) => l.account_id, centsOf = (l) => l.cents) {
  const out = {};
  for (const l of lines || []) {
    const id = idOf(l);
    const cents = centsOf(l);
    if (!cents) continue;
    out[id] = (out[id] || 0) + cents;
    if (out[id] === 0) delete out[id];
  }
  return out;
}

export function sameNet(a, b) {
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
}

// The words on a line, in the language of the books.
export const CLOSE_MEMOS = {
  paid_outs: { fr: 'Sorties de caisse', en: 'Paid-outs' },
  paid_ins:  { fr: 'Entrées de caisse', en: 'Paid-ins' },
  cash_tips: { fr: 'Pourboires payés en argent', en: 'Tips paid in cash' },
  till_out:  { fr: 'Transferts vers une autre caisse', en: 'Transfers to another till' },
  till_in:   { fr: "Transferts d'une autre caisse", en: 'Transfers from another till' },
  discounts: { fr: 'Rabais', en: 'Discounts' },
  refunds:   { fr: 'Remboursements', en: 'Refunds' },
};

export const closeDescription = (dateKey, lang) => (lang === 'en'
  ? `Daily close of ${dateKey}`
  : `Fermeture du ${dateKey}`);
