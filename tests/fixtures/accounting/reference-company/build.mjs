// The reference company: one invented Quebec restaurant over one quarter.
//
// This file writes the company (company.json) and, beside it, what its books
// must come to (worksheet.csv and expected.json). It uses nothing from the
// application: every figure below is plain arithmetic on the list of what
// happened, written out as a journal a bookkeeper can follow line by line. The
// test (src/__tests__/accounting/referenceCompany.test.js) then enters the same
// company through the application and compares.
//
//   node tests/fixtures/accounting/reference-company/build.mjs
//
// Every name is invented. No figure comes from a real business.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dollars = (cents) => Number((cents / 100).toFixed(2));
const money = (cents) => (cents / 100).toFixed(2);

// GST 5 %, QST 9.975 %, each rounded to the cent on its own.
const gstOn = (cents) => Math.round((cents * 5) / 100);
const qstOn = (cents) => Math.round((cents * 9975) / 100000);

// ── The worksheet: a journal, then what it adds up to ───────────────────────
const journal = [];
function post(date, ref, what, lines) {
  const kept = lines.filter(([, debit, credit]) => debit || credit);
  const gap = kept.reduce((s, [, debit, credit]) => s + debit - credit, 0);
  if (gap !== 0) throw new Error(`${ref} does not balance (${gap})`);
  for (const [account, debit, credit] of kept) journal.push({ date, ref, what, account, debit, credit });
}

// ── The days ────────────────────────────────────────────────────────────────
// Open Tuesday to Saturday, from Friday 2 January 2026: the first 60 open days.
const dates = [];
for (let d = new Date(Date.UTC(2026, 0, 2)); dates.length < 60; d = new Date(d.getTime() + 86400000)) {
  if (d.getUTCDay() === 0 || d.getUTCDay() === 1) continue;
  dates.push(d.toISOString().slice(0, 10));
}
const FLOAT = 20000;

// One register: what the POS reported and what was counted. `variance` is the
// money over (+) or short (-) against what the POS expects in the drawer.
function register({ gross, discounts = 0, refunds = 0, nonTaxable = 0, deliveries = 0, variance = 0 }) {
  const net = gross - discounts - refunds;
  const gst = gstOn(net - nonTaxable);
  const qst = qstOn(net - nonTaxable);
  const total = net + gst + qst;
  const cards = Math.round((total - deliveries) * 0.7);
  const cash = total - cards - deliveries + variance;
  const typed = { posVentes: dollars(gross), posTPS: dollars(gst), posTVQ: dollars(qst), interac: dollars(cards), finalCash: dollars(FLOAT + cash), float: dollars(FLOAT) };
  if (discounts) typed.posDiscounts = dollars(discounts);
  if (refunds) typed.posRefunds = dollars(refunds);
  if (nonTaxable) typed.posNonTaxable = dollars(nonTaxable);
  if (deliveries) typed.posLivraisons = dollars(deliveries);
  return { typed, gross, discounts, refunds, net, gst, qst, cards, cash, deliveries, variance };
}
// A register with no POS figures: only the money was counted. The tax is inside it.
function countedRegister(countedCash, cards) {
  const counted = countedCash + cards;
  const gst = Math.round((counted * 0.05) / 1.14975);
  const qst = Math.round((counted * 0.09975) / 1.14975);
  const net = counted - gst - qst;
  return {
    typed: { interac: dollars(cards), finalCash: dollars(FLOAT + countedCash), float: dollars(FLOAT) },
    gross: net, discounts: 0, refunds: 0, net, gst, qst, cards, cash: countedCash, deliveries: 0, variance: 0,
  };
}

const SPECIAL = { discounts: 7, refunds: 12, counted: 20, nonTaxable: 25, deliveries: 30, reopened: 40 };
function buildDay(i, extraGross = 0) {
  const gross = 120000 + ((i * 3700) % 40000) + ((i * 13) % 100) + extraGross;
  const variance = (i % 7 === 2 ? -325 : 0) + (i % 11 === 5 ? 110 : 0);
  if (i === SPECIAL.counted) {
    const r = countedRegister(34493, 80482);   // 1,149.75 counted: 1,000.00 + 50.00 + 99.75
    return { day: { cashes: [r.typed] }, registers: [r] };
  }
  if (i % 10 === 3) {
    // Closed by shift: a morning register and an evening one.
    const morning = register({ gross: Math.round(gross * 0.4), variance });
    const evening = register({ gross: gross - Math.round(gross * 0.4) });
    return { day: { shiftCashes: { morning: [morning.typed], evening: [evening.typed] } }, registers: [morning, evening] };
  }
  const r = register({
    gross, variance,
    discounts: i === SPECIAL.discounts ? 4500 : 0,
    refunds: i === SPECIAL.refunds ? 2350 : 0,
    nonTaxable: i === SPECIAL.nonTaxable ? 6000 : 0,
    deliveries: i === SPECIAL.deliveries ? 15000 : 0,
  });
  return { day: { cashes: [r.typed] }, registers: [r] };
}
const sumOf = (list, key) => list.reduce((s, r) => s + r[key], 0);
function closeLines(registers) {
  const over = sumOf(registers, 'variance');
  return [
    ['1060', sumOf(registers, 'cards'), 0],
    ['1050', sumOf(registers, 'cash'), 0],
    ['1070', sumOf(registers, 'deliveries'), 0],
    ['4100', sumOf(registers, 'discounts') + sumOf(registers, 'refunds'), 0],
    ['6440', over < 0 ? -over : 0, over > 0 ? over : 0],
    ['4000', 0, sumOf(registers, 'gross')],
    ['2100', 0, sumOf(registers, 'gst')],
    ['2110', 0, sumOf(registers, 'qst')],
  ];
}

const days = {};
const dayFigures = [];
let reopened = null;
dates.forEach((date, i) => {
  if (i === SPECIAL.reopened) {
    // Closed, then reopened the next morning: a $50.00 table had been left out.
    const before = buildDay(i);
    const after = buildDay(i, 5000);
    post(date, `CLOSE ${date}`, 'Daily close (as first closed)', closeLines(before.registers));
    post(date, `CLOSE ${date} R`, 'Day reopened: first close taken back', closeLines(before.registers).map(([a, d, c]) => [a, c, d]));
    post(date, `CLOSE ${date} 2`, 'Daily close (after the correction)', closeLines(after.registers));
    reopened = { date, before: before.day, reason: 'Table left out of the close' };
    days[date] = after.day;
    dayFigures.push({ date, i, registers: after.registers });
    return;
  }
  const built = buildDay(i);
  post(date, `CLOSE ${date}`, 'Daily close', closeLines(built.registers));
  days[date] = built.day;
  dayFigures.push({ date, i, registers: built.registers });
});

// ── Bank accounts ───────────────────────────────────────────────────────────
const bankAccounts = [
  { key: 'chequing', name: 'Compte chèques (fictif)', type: 'chequing', coa: '1010', opening: 15000.00, openingDate: '2026-01-01' },
  { key: 'savings', name: 'Compte épargne (fictif)', type: 'savings', coa: '1020', opening: 2000.00, openingDate: '2026-01-01' },
  { key: 'card', name: 'Carte de crédit (fictive)', type: 'credit_card', coa: '2210', opening: 0, openingDate: '2026-01-01' },
];
post('2026-01-01', 'OPEN chequing', 'Opening balance, chequing', [['1010', 1500000, 0], ['3400', 0, 1500000]]);
post('2026-01-01', 'OPEN savings', 'Opening balance, savings', [['1020', 200000, 0], ['3400', 0, 200000]]);

const bankLines = [];
let lineNo = 0;
const line = (account, date, description, cents, action) => {
  const key = `L${String(++lineNo).padStart(3, '0')}`;
  bankLines.push({ key, account, date, description, amount: dollars(cents), do: action });
  return key;
};
const coaOf = { chequing: '1010', savings: '1020', card: '2210' };
// A line put to an account, with the tax typed on it when there is any.
function coded(account, date, description, cents, target, { gst = 0, qst = 0, claim = 100 } = {}) {
  const key = line(account, date, description, cents, {
    type: 'categorize', account: target, ...(gst || qst ? { tax: { tpsPaid: dollars(gst), tvqPaid: dollars(qst) } } : {}),
  });
  const abs = Math.abs(cents);
  const g = Math.round((gst * claim) / 100), q = Math.round((qst * claim) / 100);
  if (cents > 0) post(date, key, description, [[coaOf[account], abs, 0], [target, 0, abs]]);
  else post(date, key, description, [[target, abs - g - q, 0], ['1400', g, 0], ['1410', q, 0], [coaOf[account], 0, abs]]);
  return key;
}

// The takings reach the bank a week at a time: the cash is carried to the bank
// and the card processor pays, on the first open day of the next week. The last
// week of the quarter is still on its way on 31 March.
for (let week = 0; week < 11; week++) {
  const slice = dayFigures.slice(week * 5, week * 5 + 5).flatMap((d) => d.registers);
  const when = dates[(week + 1) * 5];
  coded('chequing', when, `DEPOT COMPTANT SEM ${week + 1}`, sumOf(slice, 'cash'), '1050');
  coded('chequing', when, `REGLEMENT CARTES SEM ${week + 1}`, sumOf(slice, 'cards'), '1060');
}
coded('chequing', dates[38], 'PLATEFORME LIVRAISON VERSEMENT', 15000, '1070');

for (const date of ['2026-01-06', '2026-02-03', '2026-03-03']) {
  coded('chequing', date, 'LOYER LOCAL COMMERCIAL', -(250000 + 12500 + 24938), '6100', { gst: 12500, qst: 24938 });
}
for (const date of ['2026-01-30', '2026-02-27', '2026-03-31']) coded('chequing', date, 'FRAIS BANCAIRES', -1895, '6400');
[['2026-01-31', 41237], ['2026-02-28', 39820], ['2026-03-31', 42105]].forEach(([date, fee]) => coded('chequing', date, 'FRAIS MARCHAND CARTES', -fee, '6410'));
for (const date of ['2026-01-15', '2026-01-29', '2026-02-12', '2026-02-26', '2026-03-12', '2026-03-26']) {
  coded('chequing', date, 'PAIE NETTE EMPLOYES', -620000, '6000');
}
// Money moved between the company's own accounts: seen on two statements, booked once.
coded('chequing', '2026-02-10', 'VIREMENT VERS EPARGNE', -500000, '1020');
line('savings', '2026-02-10', 'VIREMENT DU COMPTE CHEQUES', 500000, { type: 'categorize', account: '1010', sameMoney: true });
coded('chequing', '2026-02-20', 'PAIEMENT CARTE DE CREDIT', -30000, '2210');
line('card', '2026-02-20', 'PAIEMENT RECU MERCI', 30000, { type: 'categorize', account: '1010', sameMoney: true });
// Bought on the card.
coded('card', '2026-01-13', 'FOURNITURES DE CUISINE', -(20000 + 1000 + 1995), '6610', { gst: 1000, qst: 1995 });
coded('card', '2026-01-20', 'REPAS AVEC UN FOURNISSEUR', -(8000 + 400 + 798), '6810', { gst: 400, qst: 798, claim: 50 });
coded('card', '2026-02-05', 'LOGICIEL DE RESERVATION (HORS CANADA)', -4500, '6530');

// ── Supplier bills ──────────────────────────────────────────────────────────
const SUPPLIERS = {
  A: { name: 'Fournisseur A (aliments)', account: '5000', taxable: false },   // basic groceries: zero-rated
  B: { name: 'Fournisseur B (boissons)', account: '5010', taxable: true },
  C: { name: 'Fournisseur C (emballages)', account: '5030', taxable: true },
  H: { name: 'Fournisseur H (électricité)', account: '6110', taxable: true },
  T: { name: 'Fournisseur T (téléphone)', account: '6130', taxable: true },
  R: { name: 'Fournisseur R (réparation)', account: '6200', taxable: true },
  S: { name: 'Fournisseur S (assurance)', account: '6500', taxable: false },
  P: { name: 'Fournisseur P (comptable)', account: '6520', taxable: true },
  M: { name: "Fournisseur M (repas d'affaires)", account: '6810', taxable: true, claim: 50 },
};
const ORDER = 'ABACAHTABAMCAHTRABSACHTBP'.split('');
const NET = {
  A: (j) => 150000 + j * 2317, B: (j) => 42000 + j * 1100, C: (j) => 31040 + j * 500,
  H: (j) => 59080 + j * 310, T: () => 14500, R: () => 30000, S: () => 125000, P: () => 90000, M: () => 16000,
};
const PAID_TOGETHER = [2, 4];   // two bills of one supplier settled by one payment
const PAID_BY_CARD = 15;
const PAID_IN_TWO_PARTS = 12;
const FIRST_UNPAID = 21;        // the last four are still owed on 31 March
const bills = ORDER.map((code, j) => {
  const s = SUPPLIERS[code];
  const net = NET[code](j);
  const gst = s.taxable ? gstOn(net) : 0;
  const qst = s.taxable ? qstOn(net) : 0;
  const claim = s.claim ?? 100;
  const claimGst = Math.round((gst * claim) / 100), claimQst = Math.round((qst * claim) / 100);
  const total = net + gst + qst;
  const date = dates[j * 2 + 1];
  const key = `B${String(j + 1).padStart(2, '0')}`;
  post(date, key, `Bill, ${s.name}`, [[s.account, total - claimGst - claimQst, 0], ['1400', claimGst, 0], ['1410', claimQst, 0], ['2010', 0, total]]);
  return {
    key, j, supplier: s.name, account: s.account, date, invoiceNumber: `${code}-${1000 + j}`,
    amount: dollars(total), beforeTax: dollars(net), tps: dollars(gst), tvq: dollars(qst),
    total, net, gst, qst, claimGst, claimQst,
  };
});
const settle = (account, date, description, list) => {
  const cents = list.reduce((s, b) => s + b.total, 0);
  const key = line(account, date, description, -cents, { type: 'payBills', bills: list.map((b) => b.key) });
  post(date, key, description, [['2010', cents, 0], [coaOf[account], 0, cents]]);
};
for (const b of bills) {
  if (b.j >= FIRST_UNPAID || b.j === PAID_TOGETHER[0]) continue;
  const when = dates[b.j * 2 + 6];
  if (b.j === PAID_TOGETHER[1]) settle('chequing', when, 'PAIEMENT FOURNISSEUR A (2 FACTURES)', [bills[PAID_TOGETHER[0]], b]);
  else if (b.j === PAID_BY_CARD) settle('card', when, 'FOURNISSEUR R REPARATION', [b]);
  else if (b.j === PAID_IN_TWO_PARTS) {
    // Paid in two parts. The application settles a bill in full or not at all,
    // so each part is put to Accounts payable by hand.
    coded('chequing', when, 'PAIEMENT FOURNISSEUR A (ACOMPTE)', -100000, '2010');
    coded('chequing', dates[b.j * 2 + 9], 'PAIEMENT FOURNISSEUR A (SOLDE)', -(b.total - 100000), '2010');
  } else settle('chequing', when, `PAIEMENT ${b.supplier.toUpperCase()}`, [b]);
}

// ── Invoices (catering), their payments, one bad debt ───────────────────────
const invoices = [
  ['REF-0001', '2026-01-14', 'Client 1 (bureau fictif)', 85000],
  ['REF-0002', '2026-01-28', 'Client 2 (école fictive)', 124000],
  ['REF-0003', '2026-02-11', 'Client 3 (association fictive)', 61550],
  ['REF-0004', '2026-02-25', 'Client 4 (entreprise fictive)', 230000],
  ['REF-0005', '2026-03-04', 'Client 5 (organisateur fictif)', 48000],
  ['REF-0006', '2026-03-18', 'Client 6 (clinique fictive)', 99000],
].map(([id, date, customer, net]) => {
  const gst = gstOn(net), qst = qstOn(net);
  post(date, id, `Invoice, ${customer}`, [['1100', net + gst + qst, 0], ['4000', 0, net], ['2100', 0, gst], ['2110', 0, qst]]);
  return { id, date, customer, subtotalCents: net, tpsCents: gst, tvqCents: qst, totalCents: net + gst + qst };
});
const payments = [['REF-0001', '2026-02-03'], ['REF-0002', '2026-02-20'], ['REF-0003', '2026-02-24'], ['REF-0004', '2026-03-10']].map(([id, date]) => {
  const inv = invoices.find((x) => x.id === id);
  post(date, `PAY ${id}`, `Payment received, ${id}`, [['1010', inv.totalCents, 0], ['1100', 0, inv.totalCents]]);
  // The same money on the bank statement: it proves the payment, it books nothing.
  const lineKey = line('chequing', date, `VIREMENT RECU ${id}`, inv.totalCents, { type: 'categorize', account: '1100', sameMoney: true });
  return { id: `pay-${id}`, invoiceId: id, date, amountCents: inv.totalCents, mode: 'Virement/E-Transfer', line: lineKey };
});
const lost = invoices.find((x) => x.id === 'REF-0005');
const badDebt = { id: 'wo-REF-0005', invoiceId: lost.id, date: '2026-03-30', amountCents: lost.totalCents, tpsCents: lost.tpsCents, tvqCents: lost.tvqCents };
post(badDebt.date, badDebt.id, 'Bad debt written off, REF-0005', [
  ['6430', lost.subtotalCents, 0], ['2100', lost.tpsCents, 0], ['2110', lost.tvqCents, 0], ['1100', 0, lost.totalCents],
]);

// ── What it all comes to ────────────────────────────────────────────────────
const trialBalance = {};
for (const r of journal) trialBalance[r.account] = (trialBalance[r.account] || 0) + r.debit - r.credit;
for (const k of Object.keys(trialBalance)) if (trialBalance[k] === 0) delete trialBalance[k];
const credit = (account) => -(trialBalance[account] || 0);
const debit = (account) => trialBalance[account] || 0;
const typeTotal = (digit) => Object.keys(trialBalance).filter((a) => a[0] === digit).reduce((s, a) => s + trialBalance[a], 0);

const allRegisters = dayFigures.flatMap((d) => d.registers);
const closes = { gross: sumOf(allRegisters, 'gross'), discounts: sumOf(allRegisters, 'discounts'), refunds: sumOf(allRegisters, 'refunds'), gst: sumOf(allRegisters, 'gst'), qst: sumOf(allRegisters, 'qst') };
closes.net = closes.gross - closes.discounts - closes.refunds;
const invoiced = { net: sumOf(invoices, 'subtotalCents'), gst: sumOf(invoices, 'tpsCents'), qst: sumOf(invoices, 'tvqCents') };
const billTax = { gst: sumOf(bills, 'claimGst'), qst: sumOf(bills, 'claimQst') };
const bankTax = { gst: 3 * 12500 + 1000 + 200, qst: 3 * 24938 + 1995 + 399 };
const tax = {
  gstCollected: closes.gst + invoiced.gst, qstCollected: closes.qst + invoiced.qst,
  gstCredits: billTax.gst + bankTax.gst, qstCredits: billTax.qst + bankTax.qst,
  gstBadDebt: lost.tpsCents, qstBadDebt: lost.tvqCents,
  bySource: { closes: { gst: closes.gst, qst: closes.qst }, invoices: { gst: invoiced.gst, qst: invoiced.qst }, supplierBills: billTax, bankPurchases: bankTax },
};
tax.gstNet = tax.gstCollected - tax.gstCredits - tax.gstBadDebt;
tax.qstNet = tax.qstCollected - tax.qstCredits - tax.qstBadDebt;
// The same net, read off the ledger accounts.
if (tax.gstNet !== credit('2100') - debit('1400') || tax.qstNet !== credit('2110') - debit('1410')) throw new Error('The return and the tax accounts disagree in the worksheet itself');

const income = { revenue: -typeTotal('4'), costOfSales: typeTotal('5'), expenses: typeTotal('6') };
income.netIncome = income.revenue - income.costOfSales - income.expenses;

const expected = {
  period: { start: '2026-01', end: '2026-03', firstDay: '2026-01-01', lastDay: '2026-03-31' },
  counts: { closes: dates.length, shiftDays: dayFigures.filter((d) => d.registers.length > 1).length, bills: bills.length, invoices: invoices.length, bankLines: bankLines.length },
  sales: { closes, invoiced, netRevenue: closes.net + invoiced.net },
  tax, income, trialBalance,
  balances: {
    receivable: debit('1100'), payable: credit('2010'), cashNotYetDeposited: debit('1050'), cardsNotYetPaidByTheBank: debit('1060'),
    chequing: debit('1010'), savings: debit('1020'), card: credit('2210'),
  },
  // Still owed on the bill paid in two parts, on the Bills screen: nothing.
  twoPartBill: bills[PAID_IN_TWO_PARTS].key,
};

// ── Write the files ─────────────────────────────────────────────────────────
const company = {
  name: 'Restaurant de référence (entreprise fictive)',
  note: 'Invented data for tests. No name or figure comes from a real business.',
  period: expected.period, ledgerStart: '2026-01-01',
  days, reopened, bankAccounts, bankLines,
  bills: bills.map(({ key, supplier, account, date, invoiceNumber, amount, beforeTax, tps, tvq }) => ({ key, supplier, account, date, invoiceNumber, amount, beforeTax, tps, tvq })),
  invoices, payments, badDebt,
};
const csv = (cells) => cells.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(',');
const out = [];
out.push(csv(['JOURNAL', 'date', 'reference', 'description', 'account', 'debit', 'credit']));
for (const r of journal) out.push(csv(['', r.date, r.ref, r.what, r.account, r.debit ? money(r.debit) : '', r.credit ? money(r.credit) : '']));
out.push('', csv(['TRIAL BALANCE at 2026-03-31', 'account', 'debit', 'credit']));
for (const a of Object.keys(trialBalance).sort()) out.push(csv(['', a, trialBalance[a] > 0 ? money(trialBalance[a]) : '', trialBalance[a] < 0 ? money(-trialBalance[a]) : '']));
out.push('', csv(['SALES', 'figure', 'amount']));
out.push(csv(['', 'Till sales before discounts and refunds', money(closes.gross)]), csv(['', 'Discounts', money(closes.discounts)]), csv(['', 'Refunds', money(closes.refunds)]),
  csv(['', 'Till sales, net', money(closes.net)]), csv(['', 'Invoiced (catering)', money(invoiced.net)]), csv(['', 'Net revenue', money(expected.sales.netRevenue)]));
out.push('', csv(['GST/QST RETURN', 'figure', 'GST', 'QST']));
out.push(csv(['', 'Collected at the till', money(closes.gst), money(closes.qst)]), csv(['', 'Collected on invoices', money(invoiced.gst), money(invoiced.qst)]),
  csv(['', 'Collected, total', money(tax.gstCollected), money(tax.qstCollected)]),
  csv(['', 'Credits on supplier bills', money(billTax.gst), money(billTax.qst)]), csv(['', 'Credits on bank and card purchases', money(bankTax.gst), money(bankTax.qst)]),
  csv(['', 'Credits, total', money(tax.gstCredits), money(tax.qstCredits)]), csv(['', 'Bad debt', money(tax.gstBadDebt), money(tax.qstBadDebt)]),
  csv(['', 'Net to remit', money(tax.gstNet), money(tax.qstNet)]));
out.push('', csv(['INCOME', 'figure', 'amount']));
out.push(csv(['', 'Revenue', money(income.revenue)]), csv(['', 'Cost of sales', money(income.costOfSales)]), csv(['', 'Expenses', money(income.expenses)]), csv(['', 'Net income', money(income.netIncome)]));

fs.writeFileSync(path.join(HERE, 'company.json'), `${JSON.stringify(company, null, 1)}\n`);
fs.writeFileSync(path.join(HERE, 'expected.json'), `${JSON.stringify(expected, null, 1)}\n`);
fs.writeFileSync(path.join(HERE, 'worksheet.csv'), `${out.join('\n')}\n`);
console.log(`days ${dates.length} (${dates[0]} to ${dates[59]}), bills ${bills.length}, invoices ${invoices.length}, bank lines ${bankLines.length}, journal rows ${journal.length}`);
console.log(`net revenue ${money(expected.sales.netRevenue)}, GST net ${money(tax.gstNet)}, QST net ${money(tax.qstNet)}, net income ${money(income.netIncome)}`);
