// Which journal entries may be reversed or corrected from the Journal itself.
// An entry written by a document (an invoice, a bill, a bank line, a cheque) is
// undone from that document, so the two never disagree. An entry typed by hand
// has no document, whatever label it was given; and the opening balances taken
// from the bookkeeper's statements are their own source, undone only here.
// So is the depreciation entry of a period: no document stands behind it.
export const JOURNAL_OWNED_SOURCES = ['manual', 'opening_adjustment', 'depreciation'];

export function reversibleInJournal(entry) {
  if (!entry) return false;
  const type = entry.source_type || '';
  return !type || JOURNAL_OWNED_SOURCES.includes(type) || entry.source_id == null || entry.source_id === '';
}

// The label shown for an entry's source in the Journal.
//
// MANUAL_SOURCE_LABELS is the list offered when an entry is typed by hand.
// SYSTEM_SOURCE_LABELS names the sources BalanceIQ writes itself when a document
// is saved; they are never offered in the form. Without them the Journal showed
// the internal name ("supplier_bill", "credit_apply") in place of a label.
export const MANUAL_SOURCE_LABELS = {
  invoice:          { fr: 'Facture',            en: 'Invoice' },
  invoice_payment:  { fr: 'Paiement facture',   en: 'Invoice payment' },
  refund:           { fr: 'Remboursement',      en: 'Refund' },
  bill:             { fr: 'Facture fournisseur', en: 'Bill' },
  bill_payment:     { fr: 'Paiement fourn.',    en: 'Bill payment' },
  bank_tx:          { fr: 'Transaction banc.',  en: 'Bank transaction' },
  tax_close:        { fr: 'Fermeture taxe',     en: 'Tax close' },
  depreciation:     { fr: 'Amortissement',      en: 'Depreciation' },
  recurring:        { fr: 'Récurrent',          en: 'Recurring' },
  manual:           { fr: 'Manuel',             en: 'Manual' },
  opening_balance:  { fr: 'Solde ouverture',    en: 'Opening balance' },
  year_close:       { fr: 'Fermeture annuelle', en: 'Year-close' },
  reversal:         { fr: 'Annulation',         en: 'Reversal' },
  stripe_fee:       { fr: 'Frais Stripe',       en: 'Stripe fee' },
  stripe_payout:    { fr: 'Virement Stripe',    en: 'Stripe payout' },
  suspense_promote: { fr: 'Reclassification',   en: 'Reclassify' },
};

export const SYSTEM_SOURCE_LABELS = {
  credit_note:           { fr: 'Note de crédit',        en: 'Credit note' },
  payment:               { fr: 'Paiement reçu',         en: 'Payment received' },
  deposit:               { fr: 'Acompte client',        en: 'Customer deposit' },
  deposit_apply:         { fr: 'Acompte appliqué',      en: 'Deposit applied' },
  credit_apply:          { fr: 'Crédit appliqué',       en: 'Credit applied' },
  credit_refund:         { fr: 'Crédit remboursé',      en: 'Credit refunded' },
  bad_debt:              { fr: 'Mauvaise créance',      en: 'Bad debt' },
  bad_debt_recovery:     { fr: 'Créance recouvrée',     en: 'Bad debt recovered' },
  bank_opening:          { fr: 'Solde bancaire initial', en: 'Opening bank balance' },
  cheque:                { fr: 'Chèque',                en: 'Cheque' },
  supplier_bill:         { fr: 'Facture fournisseur',   en: 'Supplier bill' },
  supplier_bill_payment: { fr: 'Paiement fournisseur',  en: 'Supplier payment' },
  opening_adjustment:    { fr: "Ajustement d'ouverture", en: 'Opening adjustment' },
  daily_close:           { fr: 'Fermeture de journée',  en: 'Daily close' },
  tax_filing:            { fr: 'Déclaration TPS/TVQ',   en: 'GST/QST return' },
  demo:                  { fr: 'Démonstration',         en: 'Demo' },
};

// The label for a source in the language asked, or the internal name when it is
// one nobody has named yet (so nothing is ever shown blank).
export function sourceLabel(type, lang) {
  const entry = MANUAL_SOURCE_LABELS[type] || SYSTEM_SOURCE_LABELS[type];
  if (!entry) return type || '';
  return entry[lang === 'en' ? 'en' : 'fr'];
}

// Where an entry that belongs to a document is undone from, as a short phrase.
const UNDO_FROM = {
  invoice:               { fr: 'la facture',                  en: 'the invoice' },
  invoice_payment:       { fr: 'le paiement de la facture',   en: 'the invoice payment' },
  payment:               { fr: 'le paiement de la facture',   en: 'the invoice payment' },
  deposit:               { fr: "l'acompte de la facture",     en: "the invoice's deposit" },
  deposit_apply:         { fr: "l'acompte de la facture",     en: "the invoice's deposit" },
  refund:                { fr: 'la note de crédit',           en: 'the credit note' },
  credit_note:           { fr: 'la note de crédit',           en: 'the credit note' },
  credit_apply:          { fr: 'le crédit du client',         en: "the customer's credit" },
  credit_refund:         { fr: 'le crédit du client',         en: "the customer's credit" },
  bad_debt:              { fr: 'la facture',                  en: 'the invoice' },
  bad_debt_recovery:     { fr: 'la facture',                  en: 'the invoice' },
  bill:                  { fr: 'la facture fournisseur',      en: 'the bill' },
  supplier_bill:         { fr: 'la facture fournisseur',      en: 'the bill' },
  bill_payment:          { fr: 'le paiement du fournisseur',  en: 'the bill payment' },
  supplier_bill_payment: { fr: 'le paiement du fournisseur',  en: 'the bill payment' },
  daily_close:           { fr: 'la journée (la rouvrir)',     en: 'the day (reopen it)' },
  tax_filing:            { fr: 'la déclaration produite (elle reste au dossier)', en: 'the filed return (it stays on file)' },
  bank_tx:               { fr: 'la ligne bancaire',           en: 'the bank line' },
  bank_opening:          { fr: 'le compte bancaire',          en: 'the bank account' },
  cheque:                { fr: 'le chèque',                   en: 'the cheque' },
};

export function sourceUndoHint(type, lang) {
  const en = lang === 'en';
  const where = UNDO_FROM[type]
    ? UNDO_FROM[type][en ? 'en' : 'fr']
    : (en ? 'the source document' : "le document d'origine");
  return en ? `Undo from ${where}` : `À annuler depuis ${where}`;
}

// What kind of entry it is, apart from where it came from. An adjusting entry
// is one made to close a period (an accrual, depreciation, a correction asked by
// the accountant): the package for the accountant lists them on their own.
// 'import' is kept for entries brought in from another accounting program.
export const ENTRY_KINDS = ['normal', 'adjusting', 'import'];
export const ADJUSTING_KIND = 'adjusting';
export const ENTRY_KIND_LABELS = {
  normal:    { fr: 'Courante',                    en: 'Normal' },
  adjusting: { fr: 'Écriture de régularisation', en: 'Adjusting entry' },
  import:    { fr: 'Importation',                 en: 'Import' },
};
export const entryKindOf = (kind) => (ENTRY_KINDS.includes(kind) ? kind : ENTRY_KINDS[0]);
