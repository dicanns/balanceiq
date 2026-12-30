// The package for the accountant: the reports, and the checks that each one
// agrees with the trial balance.
//
// Built from what accountantPackageData (database.js) read from the ledger. No
// database and no file is touched here: the main process hands the result to
// the workbook and ZIP writers, and the tests run the same functions on the
// reference company.
//
// Money in a row is { c: cents }: the CSV prints it with two decimals and a
// point, the workbook gets a number. Everything else is text or a count.
import { csvField } from './csvSafe.mjs';
import { TAX_ACCOUNTS } from './taxPeriod.mjs';
import { GIFI_TOTALS, GIFI_MAPPING_REVIEWED, gifiName, gifiStatement } from './gifi.mjs';
import { ADJUSTING_KIND, ENTRY_KIND_LABELS, entryKindOf } from './journalSources.mjs';
import { parseCsvLines, parseStatementAmount, normalizeStatementDate } from './importParse.mjs';
const PROFIT_AND_LOSS = new Set(['revenue', 'cogs', 'expense']);
const CREDIT_NATURED = new Set(['liability', 'equity', 'revenue']);
// Where earlier years' results sit until an accountant closes them to retained
// earnings: worked out, never posted (see buildBalanceSheet in database.js).
export const PRIOR_RESULTS_KEY = 'prior_results';
export const AGE_BUCKETS = ['current', 'd30', 'd60', 'd90', 'over'];
// GIFI items that are negative by nature.
const CONTRA_NAME = /^(Accumulated|Allowance)/;

const m = (cents) => ({ c: Math.round(cents || 0) });
const isMoney = (v) => v && typeof v === 'object' && typeof v.c === 'number';
const DAY = 86400000;
const daysBetween = (from, to) => Math.floor((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY);

const L = {
  fr: {
    files: {
      index: '00_LISEZ-MOI.txt', tb: '01_balance_de_verification.csv', ledger: '02_grand_livre_detail.csv', gifi: '03_sommaire_IGRF.csv',
      adjusting: '04_ecritures_de_regularisation.csv', income: '05_etat_des_resultats.csv', balance: '06_bilan.csv',
      receivables: '07_comptes_clients_ages.csv', payables: '08_comptes_fournisseurs_ages.csv', bank: '09_banque.csv',
      tax: '10_TPS_TVQ.csv', assets: '11_immobilisations.csv', reopened: '12_periodes_rouvertes.csv',
      template: '13_modele_ecritures_de_regularisation.csv', workbook: 'dossier_comptable.xlsx',
    },
    sheets: { tb: 'Balance', ledger: 'Grand livre', gifi: 'IGRF', adjusting: 'Régularisations', income: 'Résultats', balance: 'Bilan', receivables: 'Clients', payables: 'Fournisseurs', bank: 'Banque', tax: 'TPS-TVQ', assets: 'Immobilisations', reopened: 'Rouvertes' },
    title: 'Dossier pour votre comptable',
    account: 'Compte', name: 'Nom', type: 'Type', gifi: 'Code IGRF',
    openingDebit: 'Ouverture débit', openingCredit: 'Ouverture crédit', debit: 'Débit', credit: 'Crédit', closingDebit: 'Clôture débit', closingCredit: 'Clôture crédit',
    total: 'Total', date: 'Date', entry: 'Écriture', kind: 'Nature', source: 'Provenance', document: 'Pièce', description: 'Description', memo: 'Note', status: 'État', reverses: 'Renverse',
    statuses: { posted: 'Inscrite', reversed: 'Renversée' },
    types: { asset: 'Actif', liability: 'Passif', equity: 'Capitaux propres', revenue: 'Produits', cogs: 'Coût des ventes', expense: 'Charges' },
    priorResults: "Résultats des exercices antérieurs (non virés aux bénéfices non répartis)",
    amount: 'Montant', code: 'Code', noCode: '(sans code IGRF)', rounding: 'Arrondi au dollar', wholeDollars: 'Montants en dollars entiers',
    gifiBalance: 'Bilan', gifiRetained: 'Bénéfices non répartis', gifiIncome: 'État des résultats',
    revenue: 'Produits', costOfSales: 'Coût des ventes', grossProfit: 'Marge brute', expenses: 'Charges', netIncome: 'Résultat net',
    assets: 'Actif', liabilities: 'Passif', equity: 'Capitaux propres', netIncomeYear: "Résultat net de l'exercice", totalAssets: "Total de l'actif", totalLiabilities: 'Total du passif', totalEquity: 'Total des capitaux propres', totalBoth: 'Total du passif et des capitaux propres',
    customer: 'Client', supplier: 'Fournisseur', number: 'Numéro', due: 'Échéance', invoiced: 'Facturé', paid: 'Reçu', balance: 'Solde',
    buckets: { current: 'Non échu', d30: '1 à 30 jours', d60: '31 à 60 jours', d90: '61 à 90 jours', over: 'Plus de 90 jours' },
    ledgerBalance: (n) => `Solde du compte ${n} au grand livre`, difference: 'Écart',
    bankAccount: 'Compte bancaire', ledgerAt: 'Solde au grand livre', reconciledTo: "Rapproché jusqu'au", statementBalance: 'Solde du relevé rapproché', notReconciled: 'Lignes non rapprochées', notCoded: 'Lignes non classées',
    period: 'Période', filed: 'Produite', open: 'Ouverte', filedOn: 'Produite le', confirmation: 'Confirmation', inLedger: 'Fermée au grand livre', yes: 'Oui', no: 'Non',
    gstCollected: 'TPS perçue (105)', gstCredits: 'CTI (108)', gstNet: 'TPS nette (109)', gstBalance: 'TPS solde (113)', qstCollected: 'TVQ perçue (205)', qstCredits: 'RTI (208)', qstNet: 'TVQ nette (209)', qstBalance: 'TVQ solde (213)',
    taxAccounts: 'Comptes de taxes au grand livre', opening: 'Ouverture', movement: 'Mouvement', closing: 'Clôture',
    asset: 'Immobilisation', ccaClass: 'Catégorie DPA', acquired: 'Acquise le', cost: 'Coût', personalUse: 'Usage personnel %', disposed: 'Cédée le', proceeds: 'Produit de cession',
    assetsByAccount: 'Coût par compte, liste et grand livre', listCost: 'Coût selon la liste', what: 'Quoi', from: 'Du', to: 'Au', reopenedAt: 'Rouvert le', by: 'Par', reason: 'Raison',
    reopenedKinds: { period: 'Mois comptable', year: 'Exercice', day: 'Journée' }, nothing: 'Rien à signaler',
    templateNote: "Une ligne par compte. Même numéro d'écriture pour les lignes d'une même écriture. Débit ou crédit, jamais les deux.",
    readme: {
      company: 'Entreprise', periodLine: (a, b) => `Exercice du ${a} au ${b}`, made: (d, v) => `Préparé le ${d} avec BalanceIQ ${v}`,
      warning: 'Ce dossier contient tous les livres de la période. Transmettez-le seulement à votre comptable.',
      filesTitle: 'Fichiers', checksTitle: 'Vérifications', notesTitle: 'À savoir', ok: 'OK', notOk: 'ÉCART',
      workbook: 'Tous les rapports dans un classeur, une feuille par rapport (à ouvrir dans Excel).',
      csv: 'Les mêmes rapports en fichiers CSV (virgule, point décimal, UTF-8), pour importation dans un logiciel.',
    },
    fileNotes: {
      tb: "Balance de vérification : ouverture, mouvement et clôture de chaque compte.", ledger: 'Chaque ligne du grand livre de la période, avec la pièce d\'origine.',
      gifi: 'Sommaire par code IGRF, en dollars entiers.', adjusting: 'Écritures de régularisation de la période.', income: 'État des résultats.', balance: 'Bilan à la fin de la période.',
      receivables: 'Factures clients impayées à la fin de la période, par âge.', payables: 'Factures fournisseurs impayées à la fin de la période, par âge.',
      bank: 'Comptes bancaires : solde au grand livre et dernier rapprochement.', tax: 'Déclarations de TPS/TVQ de la période et comptes de taxes.',
      assets: 'Immobilisations et leur coût.', reopened: 'Mois, exercices et journées rouverts.', template: 'Modèle pour vos écritures de régularisation.',
    },
    checks: {
      tbOpening: "Balance : l'ouverture est équilibrée", tbMovement: 'Balance : débits et crédits du mouvement égaux', tbClosing: 'Balance : la clôture est équilibrée',
      ledger: 'Grand livre détaillé : chaque compte égale le mouvement de la balance', income: 'État des résultats : égal aux comptes de résultats de la balance',
      balance: "Bilan : l'actif égale le passif et les capitaux propres", gifi: "IGRF : les totaux s'équilibrent avant l'arrondi au dollar",
      receivables: 'Comptes clients âgés et compte 1100', payables: 'Comptes fournisseurs âgés et compte 2010', assets: 'Coût des immobilisations et comptes du grand livre',
      adjusting: 'Régularisations : chaque écriture est équilibrée',
    },
    notes: {
      closes: (d) => (d ? `Les fermetures de journée sont au grand livre depuis le ${d}. Les ventes au comptoir d'avant cette date n'y sont pas, donc pas dans ce dossier.`
        : "Les fermetures de journée ne sont pas inscrites au grand livre : les ventes au comptoir ne sont pas dans ce dossier."),
      noGifi: (n) => `${n} compte${n > 1 ? 's' : ''} sans code IGRF`,
      gifiUnreviewed: "Les codes IGRF proposés viennent du guide RC4088 de l'ARC et n'ont pas été revus par un comptable. Vérifiez-les.",
      priorResults: "Les comptes de résultats ne sont pas fermés en fin d'exercice : le résultat des exercices antérieurs est présenté sur sa propre ligne, dans les capitaux propres.",
      gifiRounding: (n) => `IGRF : l'arrondi au dollar déplace ${n} $ ; ils sont dans les bénéfices non répartis (3600) et montrés sur leur propre ligne.`,
      gifiSides: "IGRF : un code dont le solde est du côté opposé (une banque à découvert, des taxes à recevoir dans un compte à payer) est montré en négatif, pas déplacé vers un autre code.",
      receivables: "La liste des comptes clients ne montre pas les notes de crédit ni les crédits clients non appliqués : ils peuvent expliquer un écart avec le compte 1100.",
      payables: "Une facture fournisseur est réglée en entier ou pas du tout : un paiement partiel passé directement au compte 2010 explique un écart.",
      drafts: (n) => `${n} écriture${n > 1 ? 's' : ''} en brouillon dans la période ${n > 1 ? 'ne sont' : "n'est"} pas dans ce dossier.`,
    },
  },
  en: {
    files: {
      index: '00_READ-ME.txt', tb: '01_trial_balance.csv', ledger: '02_general_ledger_detail.csv', gifi: '03_GIFI_summary.csv',
      adjusting: '04_adjusting_entries.csv', income: '05_income_statement.csv', balance: '06_balance_sheet.csv',
      receivables: '07_receivables_aging.csv', payables: '08_payables_aging.csv', bank: '09_bank.csv',
      tax: '10_GST_QST.csv', assets: '11_fixed_assets.csv', reopened: '12_reopened_periods.csv',
      template: '13_adjusting_entries_template.csv', workbook: 'accountant_package.xlsx',
    },
    sheets: { tb: 'Trial balance', ledger: 'Ledger', gifi: 'GIFI', adjusting: 'Adjusting', income: 'Income', balance: 'Balance sheet', receivables: 'Receivables', payables: 'Payables', bank: 'Bank', tax: 'GST-QST', assets: 'Fixed assets', reopened: 'Reopened' },
    title: 'Package for your accountant',
    account: 'Account', name: 'Name', type: 'Type', gifi: 'GIFI code',
    openingDebit: 'Opening debit', openingCredit: 'Opening credit', debit: 'Debit', credit: 'Credit', closingDebit: 'Closing debit', closingCredit: 'Closing credit',
    total: 'Total', date: 'Date', entry: 'Entry', kind: 'Kind', source: 'Source', document: 'Document', description: 'Description', memo: 'Memo', status: 'Status', reverses: 'Reverses',
    statuses: { posted: 'Posted', reversed: 'Reversed' },
    types: { asset: 'Asset', liability: 'Liability', equity: 'Equity', revenue: 'Revenue', cogs: 'Cost of sales', expense: 'Expense' },
    priorResults: 'Results of earlier years (not closed to retained earnings)',
    amount: 'Amount', code: 'Code', noCode: '(no GIFI code)', rounding: 'Rounding to the dollar', wholeDollars: 'Amounts in whole dollars',
    gifiBalance: 'Balance sheet', gifiRetained: 'Retained earnings', gifiIncome: 'Income statement',
    revenue: 'Revenue', costOfSales: 'Cost of sales', grossProfit: 'Gross profit', expenses: 'Expenses', netIncome: 'Net income',
    assets: 'Assets', liabilities: 'Liabilities', equity: 'Equity', netIncomeYear: 'Net income for the year', totalAssets: 'Total assets', totalLiabilities: 'Total liabilities', totalEquity: 'Total equity', totalBoth: 'Total liabilities and equity',
    customer: 'Customer', supplier: 'Supplier', number: 'Number', due: 'Due', invoiced: 'Invoiced', paid: 'Received', balance: 'Balance',
    buckets: { current: 'Not due', d30: '1 to 30 days', d60: '31 to 60 days', d90: '61 to 90 days', over: 'Over 90 days' },
    ledgerBalance: (n) => `Balance of account ${n} in the ledger`, difference: 'Difference',
    bankAccount: 'Bank account', ledgerAt: 'Ledger balance', reconciledTo: 'Reconciled to', statementBalance: 'Reconciled statement balance', notReconciled: 'Lines not reconciled', notCoded: 'Lines not coded',
    period: 'Period', filed: 'Filed', open: 'Open', filedOn: 'Filed on', confirmation: 'Confirmation', inLedger: 'Closed in the ledger', yes: 'Yes', no: 'No',
    gstCollected: 'GST collected (105)', gstCredits: 'ITC (108)', gstNet: 'Net GST (109)', gstBalance: 'GST balance (113)', qstCollected: 'QST collected (205)', qstCredits: 'ITR (208)', qstNet: 'Net QST (209)', qstBalance: 'QST balance (213)',
    taxAccounts: 'Tax accounts in the ledger', opening: 'Opening', movement: 'Movement', closing: 'Closing',
    asset: 'Asset', ccaClass: 'CCA class', acquired: 'Acquired', cost: 'Cost', personalUse: 'Personal use %', disposed: 'Disposed', proceeds: 'Proceeds',
    assetsByAccount: 'Cost by account, list and ledger', listCost: 'Cost per the list', what: 'What', from: 'From', to: 'To', reopenedAt: 'Reopened on', by: 'By', reason: 'Reason',
    reopenedKinds: { period: 'Accounting month', year: 'Fiscal year', day: 'Day' }, nothing: 'Nothing to report',
    templateNote: 'One line per account. Same entry number for the lines of one entry. Debit or credit, never both.',
    readme: {
      company: 'Company', periodLine: (a, b) => `Fiscal period from ${a} to ${b}`, made: (d, v) => `Prepared on ${d} with BalanceIQ ${v}`,
      warning: 'This package holds the full books of the period. Send it to your accountant only.',
      filesTitle: 'Files', checksTitle: 'Checks', notesTitle: 'Good to know', ok: 'OK', notOk: 'DIFFERENCE',
      workbook: 'Every report in one workbook, one sheet per report (open it in Excel).',
      csv: 'The same reports as CSV files (comma, decimal point, UTF-8), for import into other software.',
    },
    fileNotes: {
      tb: 'Trial balance: opening, movement and closing of every account.', ledger: 'Every ledger line of the period, with the document it came from.',
      gifi: 'Summary by GIFI code, in whole dollars.', adjusting: 'Adjusting entries of the period.', income: 'Income statement.', balance: 'Balance sheet at the end of the period.',
      receivables: 'Customer invoices unpaid at the end of the period, by age.', payables: 'Supplier bills unpaid at the end of the period, by age.',
      bank: 'Bank accounts: ledger balance and last reconciliation.', tax: 'GST/QST returns of the period and the tax accounts.',
      assets: 'Fixed assets and their cost.', reopened: 'Months, fiscal years and days that were reopened.', template: 'Template for your adjusting entries.',
    },
    checks: {
      tbOpening: 'Trial balance: the opening balances', tbMovement: 'Trial balance: debits and credits of the movement are equal', tbClosing: 'Trial balance: the closing balances',
      ledger: 'Ledger detail: every account equals the movement of the trial balance', income: 'Income statement: equal to the income accounts of the trial balance',
      balance: 'Balance sheet: assets equal liabilities and equity', gifi: 'GIFI: the totals balance before rounding to the dollar',
      receivables: 'Receivables aging and account 1100', payables: 'Payables aging and account 2010', assets: 'Cost of fixed assets and the ledger accounts',
      adjusting: 'Adjusting entries: every entry balances',
    },
    notes: {
      closes: (d) => (d ? `Daily closes are in the ledger from ${d}. Till sales before that date are not, so they are not in this package.`
        : 'Daily closes are not posted to the ledger: till sales are not in this package.'),
      noGifi: (n) => `${n} account${n > 1 ? 's' : ''} without a GIFI code`,
      gifiUnreviewed: 'The suggested GIFI codes come from CRA guide RC4088 and have not been reviewed by an accountant. Check them.',
      priorResults: 'Income accounts are not closed at year end: the result of earlier years is shown on its own line, in equity.',
      gifiRounding: (n) => `GIFI: rounding to the dollar moves $${n}; they are in retained earnings (3600) and shown on their own line.`,
      gifiSides: 'GIFI: a code whose balance is on the other side (an overdrawn bank, tax receivable in a payable account) is shown as a negative, not moved to another code.',
      receivables: 'The receivables list does not show credit notes or customer credits not yet applied: they can explain a difference with account 1100.',
      payables: 'A supplier bill is settled in full or not at all: a part payment put straight to account 2010 explains a difference.',
      drafts: (n) => `${n} draft entr${n > 1 ? 'ies' : 'y'} in the period ${n > 1 ? 'are' : 'is'} not in this package.`,
    },
  },
};
export const packageWords = (lang) => L[lang === 'en' ? 'en' : 'fr'];

// ── The figures ─────────────────────────────────────────────────────────────
// One row per account that held or moved anything. Income accounts start the
// year at zero; what they held before is the one line of earlier results.
export function trialBalanceOf(data) {
  const rows = [];
  let prior = 0;
  for (const a of data.accounts || []) {
    const pl = PROFIT_AND_LOSS.has(a.type);
    if (pl) prior += a.opening_cents;
    const opening = pl ? 0 : a.opening_cents;
    if (!opening && !a.debit_cents && !a.credit_cents) continue;
    rows.push({
      key: a.account_number, number: a.account_number, name_fr: a.name_fr, name_en: a.name_en, type: a.type,
      gifi: a.gifi_code || '', system_key: a.system_key || null,
      opening, debit: a.debit_cents, credit: a.credit_cents, closing: opening + a.debit_cents - a.credit_cents,
    });
  }
  if (prior) rows.push({ key: PRIOR_RESULTS_KEY, number: '', name_fr: L.fr.priorResults, name_en: L.en.priorResults, type: 'equity', gifi: GIFI_TOTALS.retainedEarnings, opening: prior, debit: 0, credit: 0, closing: prior });
  return rows;
}

// A figure as it reads on a statement: credit-natured accounts turned positive.
const natural = (row, cents) => (CREDIT_NATURED.has(row.type) ? -cents : cents);

export function statementsOf(tb) {
  const sum = (type, field) => tb.filter((r) => r.type === type).reduce((s, r) => s + natural(r, r[field]), 0);
  const revenue = sum('revenue', 'closing'), costOfSales = sum('cogs', 'closing'), expenses = sum('expense', 'closing');
  const netIncome = revenue - costOfSales - expenses;
  const assets = sum('asset', 'closing'), liabilities = sum('liability', 'closing'), equityAccounts = sum('equity', 'closing');
  return { revenue, costOfSales, grossProfit: revenue - costOfSales, expenses, netIncome, assets, liabilities, equityAccounts, equity: equityAccounts + netIncome };
}

// Which age an unpaid document falls in at the end of the period: by its due
// date when it has one, by its own date otherwise.
export function ageBucket(doc, end) {
  const from = doc.due || doc.date;
  if (!from) return 'current';
  const late = daysBetween(from, end);
  if (late <= 0) return 'current';
  if (late <= 30) return 'd30';
  if (late <= 60) return 'd60';
  if (late <= 90) return 'd90';
  return 'over';
}

// Customer invoices still unpaid on the last day: each invoice dated by then,
// less what was received on it by then.
//   totalOf(invoice) -> its total in dollars, as the rest of the app works it out
const NEVER_OWED = new Set(['Brouillon', 'Annulée']);
export function receivablesAt(invoices, { end, totalOf, customerName }) {
  const out = [];
  for (const f of invoices || []) {
    if (!f || f.documentType === 'proforma' || NEVER_OWED.has(f.statut) || !f.date || f.date > end) continue;
    const total = Math.round((Number(totalOf(f)) || 0) * 100);
    const paid = (f.paiements || []).filter((p) => p && (!p.date || p.date <= end))
      .reduce((s, p) => s + Math.round((parseFloat(p.montant) || 0) * 100), 0);
    if (total - paid <= 0) continue;
    out.push({ customer: customerName(f.clientId) || '', number: f.numero || '', date: f.date, due: f.dateEcheance || null, total_cents: total, paid_cents: paid, amount_cents: total - paid });
  }
  return out.sort((a, b) => a.customer.localeCompare(b.customer) || a.date.localeCompare(b.date));
}

// ── The package ─────────────────────────────────────────────────────────────
//   data          what accountantPackageData returned
//   receivables   receivablesAt(...) (the invoices live outside the ledger tables)
//   drafts        number of draft entries in the period
export function buildPackage(data, { lang = 'fr', company = '', appVersion = '', madeOn = '', receivables = [], sourceLabel = (s) => s } = {}) {
  const t = packageWords(lang);
  const en = lang === 'en';
  const nameOf = (r) => (en ? (r.name_en || r.name_fr) : (r.name_fr || r.name_en)) || '';
  const tb = trialBalanceOf(data);
  const st = statementsOf(tb);
  const closingOf = (number) => (tb.find((r) => r.number === number)?.closing) || 0;
  const checks = [];
  const check = (key, gotCents, expectedCents = 0, { strict = true } = {}) => checks.push({ key, label: t.checks[key], ok: gotCents === expectedCents, differenceCents: gotCents - expectedCents, strict });
  const sheets = [];
  const dr = (c) => (c > 0 ? m(c) : ''), cr = (c) => (c < 0 ? m(-c) : '');

  // 1. Trial balance
  {
    const rows = [[t.account, t.name, t.type, t.gifi, t.openingDebit, t.openingCredit, t.debit, t.credit, t.closingDebit, t.closingCredit]];
    for (const r of tb) rows.push([r.number, nameOf(r), t.types[r.type] || r.type, r.gifi, dr(r.opening), cr(r.opening), r.debit ? m(r.debit) : '', r.credit ? m(r.credit) : '', dr(r.closing), cr(r.closing)]);
    const pos = (f) => tb.reduce((s, r) => s + Math.max(r[f], 0), 0), neg = (f) => tb.reduce((s, r) => s + Math.max(-r[f], 0), 0);
    const debit = tb.reduce((s, r) => s + r.debit, 0), credit = tb.reduce((s, r) => s + r.credit, 0);
    rows.push([t.total, '', '', '', m(pos('opening')), m(neg('opening')), m(debit), m(credit), m(pos('closing')), m(neg('closing'))]);
    sheets.push({ key: 'tb', rows });
    check('tbOpening', pos('opening'), neg('opening'));
    check('tbMovement', debit, credit);
    check('tbClosing', pos('closing'), neg('closing'));
  }

  // 2. Ledger detail, and 4. the adjusting entries among it
  {
    const head = [t.date, t.entry, t.kind, t.source, t.document, t.description, t.account, t.name, t.debit, t.credit, t.memo, t.status, t.reverses];
    const row = (l) => [l.entry_date, l.entry_number, ENTRY_KIND_LABELS[entryKindOf(l.entry_kind)][en ? 'en' : 'fr'], sourceLabel(l.source_type, lang), l.source_id == null ? '' : `${l.source_type}:${l.source_id}`,
      l.description || '', l.account_number, en ? (l.account_name_en || l.account_name_fr) : l.account_name_fr, l.debit_cents ? m(l.debit_cents) : '', l.credit_cents ? m(l.credit_cents) : '',
      l.memo || '', t.statuses[l.status] || l.status, l.reverses_entry_number || ''];
    const lines = data.lines || [];
    sheets.push({ key: 'ledger', rows: [head, ...lines.map(row)] });
    const moved = new Map();
    for (const l of lines) moved.set(l.account_number, (moved.get(l.account_number) || 0) + l.debit_cents - l.credit_cents);
    let off = 0;
    for (const a of data.accounts || []) off += Math.abs((moved.get(a.account_number) || 0) - (a.debit_cents - a.credit_cents));
    check('ledger', off);
    const adjusting = lines.filter((l) => l.entry_kind === ADJUSTING_KIND);
    sheets.push({ key: 'adjusting', rows: [head, ...adjusting.map(row)], empty: adjusting.length === 0 });
    const perEntry = new Map();
    for (const l of adjusting) perEntry.set(l.entry_number, (perEntry.get(l.entry_number) || 0) + l.debit_cents - l.credit_cents);
    check('adjusting', [...perEntry.values()].reduce((s, v) => s + Math.abs(v), 0));
  }

  // 3. GIFI
  const gifi = gifiStatement(tb.map((r) => ({ number: r.number || nameOf(r), gifi: r.gifi, type: r.type, opening: r.opening, closing: r.closing })));
  {
    const G = GIFI_TOTALS, T = gifi.totals, S = gifi.sections;
    const name = (code) => (code ? gifiName(code, lang) : t.noCode);
    const rows = [[t.code, t.name, t.amount, t.account], [t.wholeDollars, '', '', '']];
    const part = (lines) => { for (const l of lines) rows.push([l.code, name(l.code), l.dollars, l.accounts.join(' ')]); };
    const total = (code, amount) => rows.push([code, name(code), amount, '']);
    rows.push([t.gifiBalance, '', '', '']);
    part(S.asset); total(G.totalAssets, T.assets);
    part(S.liability); total(G.totalLiabilities, T.liabilities);
    part(S.equity); total(G.retainedEarnings, T.retainedEnd); total(G.totalEquity, T.equity); total(G.totalLiabilitiesAndEquity, T.liabilitiesAndEquity);
    rows.push([t.gifiRetained, '', '', '']);
    total(G.retainedStart, T.retainedStart); total(G.netIncomeRetained, T.netIncome); part(S.retained);
    if (gifi.rounding) rows.push(['', t.rounding, gifi.rounding, '']);
    total(G.retainedEnd, T.retainedEnd);
    rows.push([t.gifiIncome, '', '', '']);
    part(S.revenue); total(G.totalSales, T.sales); total(G.totalRevenue, T.revenue);
    part(S.costOfSales); total(G.costOfSales, T.costOfSales); total(G.grossProfit, T.grossProfit);
    part(S.expense); total(G.operatingExpenses, T.operating); total(G.totalExpenses, T.totalExpenses);
    total(G.netNonFarming, T.netNonFarming); total(G.beforeTaxes, T.netNonFarming); part(S.after); total(G.netIncome, T.netIncome);
    sheets.push({ key: 'gifi', rows });
    check('gifi', gifi.differenceCents);
  }

  // 5. Income statement and 6. balance sheet
  {
    const rows = [[t.account, t.name, t.amount]];
    const part = (type, title, total) => {
      rows.push([title, '', '']);
      for (const r of tb.filter((x) => x.type === type)) rows.push([r.number, nameOf(r), m(natural(r, r.closing))]);
      rows.push([`${t.total} ${title.toLowerCase()}`, '', m(total)]);
    };
    part('revenue', t.revenue, st.revenue);
    part('cogs', t.costOfSales, st.costOfSales);
    rows.push([t.grossProfit, '', m(st.grossProfit)]);
    part('expense', t.expenses, st.expenses);
    rows.push([t.netIncome, '', m(st.netIncome)]);
    sheets.push({ key: 'income', rows });
    const fromTb = -tb.filter((r) => PROFIT_AND_LOSS.has(r.type)).reduce((s, r) => s + r.closing, 0);
    check('income', st.netIncome, fromTb);

    const bs = [[t.account, t.name, t.amount]];
    const side = (type, title) => { bs.push([title, '', '']); for (const r of tb.filter((x) => x.type === type)) bs.push([r.number, nameOf(r), m(natural(r, r.closing))]); };
    side('asset', t.assets); bs.push([t.totalAssets, '', m(st.assets)]);
    side('liability', t.liabilities); bs.push([t.totalLiabilities, '', m(st.liabilities)]);
    side('equity', t.equity); bs.push(['', t.netIncomeYear, m(st.netIncome)], [t.totalEquity, '', m(st.equity)], [t.totalBoth, '', m(st.liabilities + st.equity)]);
    sheets.push({ key: 'balance', rows: bs });
    check('balance', st.assets, st.liabilities + st.equity);
  }

  // 7. Receivables and 8. payables, by age
  const aging = (key, list, whoLabel, whoOf, controlNumber, sign, extra) => {
    const head = [whoLabel, t.number, t.date, t.due, ...(extra ? [t.invoiced, t.paid] : []), t.balance, ...AGE_BUCKETS.map((b) => t.buckets[b])];
    const totals = Object.fromEntries(AGE_BUCKETS.map((b) => [b, 0]));
    let total = 0;
    const rows = [head];
    for (const d of list) {
      const bucket = ageBucket(d, data.end);
      totals[bucket] += d.amount_cents; total += d.amount_cents;
      rows.push([whoOf(d), d.number, d.date || '', d.due || '', ...(extra ? [m(d.total_cents), m(d.paid_cents)] : []), m(d.amount_cents), ...AGE_BUCKETS.map((b) => (b === bucket ? m(d.amount_cents) : ''))]);
    }
    const pad = extra ? ['', ''] : [];
    rows.push([t.total, '', '', '', ...pad, m(total), ...AGE_BUCKETS.map((b) => m(totals[b]))]);
    const inLedger = sign * closingOf(controlNumber);
    rows.push([t.ledgerBalance(controlNumber), '', '', '', ...pad, m(inLedger)], [t.difference, '', '', '', ...pad, m(total - inLedger)]);
    sheets.push({ key, rows });
    check(key, total, inLedger, { strict: false });
  };
  aging('receivables', receivables, t.customer, (d) => d.customer, '1100', 1, true);
  aging('payables', data.payables || [], t.supplier, (d) => d.supplier, '2010', -1, false);

  // 9. Bank
  {
    const rows = [[t.bankAccount, t.account, t.ledgerAt, t.reconciledTo, t.statementBalance, t.notReconciled, t.notCoded]];
    for (const b of data.bank || []) {
      const owed = b.type === 'credit_card' || b.type === 'line_of_credit';
      rows.push([b.name, b.account_number, m((owed ? -1 : 1) * closingOf(b.account_number)), b.reconciled_to || '', b.statement_cents == null ? '' : m(b.statement_cents), b.lines_not_reconciled, b.lines_not_coded]);
    }
    sheets.push({ key: 'bank', rows, empty: !(data.bank || []).length });
  }

  // 10. GST/QST
  {
    const rows = [[t.period, t.status, t.filedOn, t.confirmation, t.inLedger, t.gstCollected, t.gstCredits, t.gstNet, t.gstBalance, t.qstCollected, t.qstCredits, t.qstNet, t.qstBalance]];
    for (const p of data.taxPeriods || []) {
      const b = p.boxes || {};
      rows.push([`${p.start} - ${p.end}`, p.status === 'filed' ? t.filed : t.open, p.filed_at ? String(p.filed_at).slice(0, 10) : '', p.confirmation, p.in_ledger ? t.yes : t.no,
        m(b[105]), m(b[108]), m(b[109]), m(b[113]), m(b[205]), m(b[208]), m(b[209]), m(b[213])]);
    }
    rows.push([], [t.taxAccounts, t.name, t.opening, t.movement, t.closing]);
    for (const a of Object.values(TAX_ACCOUNTS)) {
      const r = tb.find((x) => (a.key && x.system_key === a.key) || x.number === a.number);
      if (!r) continue;
      rows.push([r.number, nameOf(r), m(natural(r, r.opening)), m(natural(r, r.debit - r.credit)), m(natural(r, r.closing))]);
    }
    sheets.push({ key: 'tax', rows });
  }

  // 11. Fixed assets
  {
    const rows = [[t.asset, t.account, t.ccaClass, t.acquired, t.cost, t.personalUse, t.disposed, t.proceeds]];
    const byAccount = new Map();
    for (const a of data.assets || []) {
      rows.push([a.name, a.account_number, a.cca_class, a.acquired || '', m(a.cost_cents), a.personal_use_pct || '', a.disposed || '', a.proceeds_cents == null ? '' : m(a.proceeds_cents)]);
      if (a.acquired && a.acquired <= data.end && !(a.disposed && a.disposed <= data.end)) byAccount.set(a.account_number, (byAccount.get(a.account_number) || 0) + a.cost_cents);
    }
    let off = 0;
    if (byAccount.size) {
      rows.push([], [t.assetsByAccount, t.listCost, t.ledgerAt, t.difference]);
      for (const [number, cost] of [...byAccount.entries()].sort()) {
        const held = closingOf(number);
        off += Math.abs(cost - held);
        rows.push([number, m(cost), m(held), m(cost - held)]);
      }
    }
    sheets.push({ key: 'assets', rows, empty: !(data.assets || []).length });
    check('assets', off, 0, { strict: false });
  }

  // 12. What was reopened
  {
    const rows = [[t.what, t.from, t.to, t.reopenedAt, t.by, t.reason]];
    const day = (iso) => String(iso || '').slice(0, 10);
    for (const p of data.reopened?.periods || []) rows.push([t.reopenedKinds.period, p.start_date, p.end_date, day(p.reopened_at), '', p.reopen_reason || '']);
    for (const y of data.reopened?.years || []) rows.push([t.reopenedKinds.year, y.fy_start, y.fy_end, day(y.reopened_at), '', y.reopen_reason || '']);
    for (const d of data.reopened?.days || []) rows.push([t.reopenedKinds.day, d.date_key, d.date_key, day(d.reopened_at), d.reopened_by || '', d.reopen_reason || '']);
    sheets.push({ key: 'reopened', rows, empty: rows.length === 1 });
  }

  // 13. The template for the accountant's own entries
  const template = [[t.entry, t.date, t.description, t.account, t.debit, t.credit, t.memo], ['1', data.end, t.templateNote, '', '', '', '']];

  // What the reader should know before trusting a figure.
  const notes = [];
  if (!data.closesInLedgerFrom || data.closesInLedgerFrom > data.start) notes.push(t.notes.closes(data.closesInLedgerFrom));
  if (gifi.withoutCode.length) notes.push(`${t.notes.noGifi(gifi.withoutCode.length)}: ${gifi.withoutCode.join(', ')}`);
  if (!GIFI_MAPPING_REVIEWED) notes.push(t.notes.gifiUnreviewed);
  if (gifi.rounding) notes.push(t.notes.gifiRounding(gifi.rounding));
  // An asset or liability code showing the wrong way round (contra accounts are meant to).
  if ([...gifi.sections.asset, ...gifi.sections.liability].some((l) => l.code && l.dollars < 0 && !CONTRA_NAME.test(gifiName(l.code, 'en')))) notes.push(t.notes.gifiSides);
  if (tb.some((r) => r.key === PRIOR_RESULTS_KEY)) notes.push(t.notes.priorResults);
  if (checks.find((c) => c.key === 'receivables' && !c.ok)) notes.push(t.notes.receivables);
  if (checks.find((c) => c.key === 'payables' && !c.ok)) notes.push(t.notes.payables);
  if (data.drafts > 0) notes.push(t.notes.drafts(data.drafts));

  const money = (cents) => (cents / 100).toFixed(2);
  const order = ['tb', 'ledger', 'gifi', 'adjusting', 'income', 'balance', 'receivables', 'payables', 'bank', 'tax', 'assets', 'reopened'];
  const readme = [
    t.title, '',
    `${t.readme.company}: ${company}`, t.readme.periodLine(data.start, data.end), t.readme.made(madeOn, appVersion), '',
    t.readme.warning, '',
    `${t.readme.filesTitle}`, `  ${t.files.workbook}: ${t.readme.workbook}`, `  ${t.readme.csv}`,
    ...order.map((k) => `  ${t.files[k]}: ${t.fileNotes[k]}`), `  ${t.files.template}: ${t.fileNotes.template}`, '',
    t.readme.checksTitle,
    ...checks.map((c) => `  [${c.ok ? t.readme.ok : `${t.readme.notOk} ${money(c.differenceCents)}`}] ${c.label}`), '',
    ...(notes.length ? [t.readme.notesTitle, ...notes.map((n) => `  - ${n}`)] : []),
  ].join('\r\n') + '\r\n';

  return {
    lang: en ? 'en' : 'fr', words: t, sheets: order.map((k) => sheets.find((s) => s.key === k)), template, readme, checks, notes,
    // Every check a wrong figure would fail (the aging and asset lists only say what they differ by).
    ok: checks.filter((c) => c.strict).every((c) => c.ok),
    summary: { ...st, gifiWithoutCode: gifi.withoutCode, accounts: tb.length, lines: (data.lines || []).length, drafts: data.drafts || 0 },
    trialBalance: tb, gifi,
  };
}

// ── Writing it out ──────────────────────────────────────────────────────────
// A CSV a spreadsheet and an accounting package both read: UTF-8 with a mark,
// comma, decimal point, text made safe (csvSafe.mjs).
export function csvOf(rows) {
  const cellOf = (v) => (isMoney(v) ? (v.c / 100).toFixed(2) : typeof v === 'number' ? String(v) : csvField(v == null ? '' : v));
  return '\uFEFF' + (rows || []).map((r) => (r || []).map(cellOf).join(',')).join('\r\n') + '\r\n';
}

// The same rows for the workbook: money becomes a number of dollars.
export const workbookRows = (rows) => (rows || []).map((r) => (r || []).map((v) => (isMoney(v) ? v.c / 100 : v)));

// The files of the ZIP, apart from the workbook (the main process adds it).
export function packageFiles(pkg) {
  const t = pkg.words;
  return [
    { name: t.files.index, data: '\uFEFF' + pkg.readme },
    ...pkg.sheets.map((s) => ({ name: t.files[s.key], data: csvOf(s.rows) })),
    { name: t.files.template, data: csvOf(pkg.template) },
  ];
}
export const workbookSheets = (pkg) => pkg.sheets.map((s) => ({ name: pkg.words.sheets[s.key], rows: workbookRows(s.rows), header: true }));
export const packageName = (company, end) => `BalanceIQ_${String(company || '').normalize('NFD').replace(/[^\w ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 40) || 'books'}_${end}.zip`;

// ── The accountant's adjusting entries, read back ───────────────────────────
// The template of the package, filled in: entry, date, description, account,
// debit, credit, memo. The file is content: it is read into entries for the
// owner to look at, and database.js (adjustingEntriesDraft) writes them as
// drafts only. Lines sharing an entry number are one entry; a line with no
// account and no amount (the note in the template) is skipped.
export function readAdjustingEntries(text) {
  const { rows } = parseCsvLines(text);
  const entries = new Map();
  const problems = [];
  rows.forEach((r, i) => {
    const [ref, date, description, account, debit, credit, memo] = Array.from({ length: 7 }, (_, k) => String(r[k] ?? '').trim());
    if (!account && !debit && !credit) return;
    const iso = normalizeStatementDate(date);
    if (i === 0 && !iso && !/^\d/.test(account)) return;   // the header line
    const key = ref || `#${i + 1}`;
    const d = debit ? parseStatementAmount(debit) : 0, c = credit ? parseStatementAmount(credit) : 0;
    if (d == null || c == null) { problems.push({ ref: key, error: 'bad_amount', line: i + 1 }); return; }
    const e = entries.get(key) || { ref: key, date: iso || null, description: description || '', lines: [] };
    if (!e.date && iso) e.date = iso;
    if (!e.description && description) e.description = description;
    e.lines.push({ account_number: account, debit_cents: Math.round(d * 100), credit_cents: Math.round(c * 100), memo: memo || '' });
    entries.set(key, e);
  });
  return { entries: [...entries.values()], problems };
}
