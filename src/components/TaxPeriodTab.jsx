import React, { useState, useEffect, useCallback } from 'react';
import QuebecTaxWizard from './QuebecTaxWizard.jsx';
import { savedFiguresFrom, returnBoxes, figuresNet, TAX_BASIS } from '../utils/taxPeriod.mjs';
import { sourceLabel } from '../utils/journalSources.mjs';

const UI = {
  fr: {
    title: 'Déclarations TPS/TVQ',
    subtitle: 'Crédits de taxes sur intrants (CTI/RTI)',
    disclaimer: 'BalanceIQ produit ces calculs à titre indicatif. La responsabilité de la conformité fiscale incombe au contribuable. Consultez votre comptable avant toute déclaration.',
    tabPeriods: 'Périodes',
    tabProfiles: 'Profils fournisseurs',
    tabSuspense: 'Dépenses comptant',
    tabRegistration: 'Enregistrement',
    newPeriod: 'Nouvelle période',
    periodType: 'Type de période',
    typeQuarterly: 'Trimestrielle',
    typeMonthly: 'Mensuelle',
    typeAnnual: 'Annuelle',
    periodStart: 'Début (AAAA-MM)',
    periodEnd: 'Fin (AAAA-MM)',
    compute: 'Calculer',
    computing: 'Calcul…',
    save: 'Enregistrer',
    markFiled: 'Marquer comme produite',
    exportFPZ: 'Exporter FPZ-500.IF',
    noData: 'Aucun CTI/RTI détecté dans cette période.',
    noBills: 'Aucune facture avec taxes dans cette période. Utilisez le bouton CTI/RTI dans le P&L mensuel pour saisir les taxes payées.',
    statusOpen: 'Ouverte',
    statusFiled: 'Produite',
    statusPaid: 'Payée',
    tpsCollected: 'TPS collectée',
    tvqCollected: 'TVQ collectée',
    tpsCti: 'CTI (TPS payée)',
    ctiSources: (bills, bank, pl) => `Provenance TPS : ${bills} factures fournisseurs · ${bank} lignes de relevé · ${pl} factures P&L mensuelles`,
    tvqRti: 'RTI (TVQ payée)',
    badDebtWrittenOff: (tps, tvq) => `Créances irrécouvrables : ${tps} TPS · ${tvq} TVQ reprises (incluses aux cases 108 et 208)`,
    badDebtRecovered: (tps, tvq) => `Créances recouvrées : ${tps} TPS · ${tvq} TVQ de nouveau dues (incluses aux cases 105 et 205)`,
    netTps: 'Net TPS à remettre',
    netTvq: 'Net TVQ à remettre',
    suspenseCount: 'dépenses comptant non résolues',
    blockerWarning: 'La file de dépenses comptant contient des entrées non résolues. Résolvez-les avant de clore cette période.',
    confirmNum: 'N° de confirmation',
    markFiledConfirm: 'Numéro de confirmation de dépôt (optionnel) :',
    filedAt: 'Produite le',
    noPeriods: 'Aucune période enregistrée.',
    month: 'Mois',
    months: ['Janvier','Février','Mars','Avril','Mai','Juin','Juillet','Août','Septembre','Octobre','Novembre','Décembre'],
    quarter: 'Trimestre',
    revenue: 'Revenus',
    bills: 'Factures avec taxes',
    profileSupplier: 'Fournisseur',
    profileTps: 'Taux TPS',
    profileTvq: 'Taux TVQ',
    profileApplies: 'Applicable',
    addProfile: 'Ajouter profil',
    deleteProfile: 'Supprimer',
    noProfiles: 'Aucun profil fournisseur.',
    suspenseTitle: 'Dépenses comptant à réviser',
    suspenseDesc: 'Transactions bancaires catégorisées comme dépenses sans facture fournisseur. Ces dépenses ne génèrent pas de CTI/RTI. Pour réclamer des taxes sur ces achats, promouvez-les en factures d\'achat.',
    classifyCash: 'Classifier sans taxes',
    noSuspense: 'Aucune dépense comptant à réviser.',
    billCount: 'facture(s) avec taxes',
    totalCti: 'CTI total de la période',
    totalRti: 'RTI total de la période',
    closeAction: 'Fermer la période',
    periodSaved: 'Période enregistrée.',
    periodFiled: 'Déclaration marquée comme produite.',
    collectedSources: (register, invoices, bank) => `Provenance TPS : ${register} fermetures de caisse · ${invoices} factures et chèques · ${bank} dépôts bancaires codés en vente`,
    doubleCountTitle: 'La même taxe est peut-être comptée deux fois',
    doubleCount: (n, tps, tvq) => `Cette période contient les taxes de vos fermetures de caisse et celles de ${n} dépôt${n > 1 ? 's' : ''} bancaire${n > 1 ? 's' : ''} codé${n > 1 ? 's' : ''} en vente (${tps} TPS · ${tvq} TVQ). Si ces dépôts sont l'argent de vos ventes en caisse ou par carte, leur taxe est déjà dans la fermeture : retirez la TPS/TVQ de ces lignes dans Banque, puis recalculez.`,
    filedFrozen: 'Cette période est produite : ses chiffres sont figés.',
    refusedFiled: (a, b) => `La période ${a} à ${b} est déjà produite. Ses chiffres ne peuvent plus être modifiés.`,
    refusedOverlap: (a, b) => `Ces mois font partie d'une déclaration déjà produite (${a} à ${b}). Ils ne peuvent pas être enregistrés une seconde fois.`,
    refusedOther: 'La période n\'a pas pu être enregistrée.',
    changedOpen: (tps, tvq) => `Les livres ont changé depuis l'enregistrement : ${tps} TPS · ${tvq} TVQ. Calculez et enregistrez de nouveau avant de produire.`,
    changedFiled: (tps, tvq) => `Les livres ont changé depuis la production : ${tps} TPS · ${tvq} TVQ. Les chiffres produits sont conservés. Déclarez cet écart à Revenu Québec (déclaration modifiée ou prochaine déclaration).`,
    vaultBlocker: (n) => `Fermeture bloquée : ${n} facture(s) d'achat >100 $ avec CTI sans document au coffre-fort. Joignez les pièces justificatives avant de continuer.`,
    prepares: 'BalanceIQ prépare les cases. Vous transmettez la déclaration à Revenu Québec.',
    fileAndLock: 'Produire et verrouiller la période',
    basisLedger: 'Chiffres lus du grand livre.',
    basisBooks: (d) => d
      ? `Cette période précède la date de départ des fermetures au grand livre (${d}) : ses chiffres viennent des fermetures, de la banque et du P&L mensuel, comme avant.`
      : 'Les fermetures de journée ne sont pas encore inscrites au grand livre : les chiffres viennent des fermetures, de la banque et du P&L mensuel, comme avant.',
    basisMixed: (d) => `La date de départ des fermetures au grand livre (${d}) tombe dans cette période : les jours d'avant sont lus des fermetures, de la banque et du P&L mensuel, les jours suivants du grand livre.`,
    instalments: 'Acomptes et autres remboursements',
    instalmentGst: 'Acomptes TPS (case 110)',
    rebateGst: 'Autres remboursements TPS (case 111)',
    instalmentQst: 'Acomptes TVQ (case 210)',
    rebateQst: 'Autres remboursements TVQ (case 211)',
    balance: 'Solde de la déclaration (cases 113 et 213)',
    balanceRefund: 'Remboursement (cases 113 et 213)',
    line110: (a, b) => `Acomptes et autres remboursements : ${a} TPS · ${b} TVQ`,
    tieTitle: 'La déclaration et le grand livre',
    tieSource: 'Provenance', tieReturn: 'Déclaration', tieLedger: 'Grand livre', tieGap: 'Écart',
    tieCollected: 'Taxes perçues', tieCredits: 'Crédits et remboursements',
    tieNet: 'Net de la période',
    tieOk: 'La déclaration et le grand livre concordent.',
    tieExpected: "Cette déclaration n'est pas lue du grand livre : un écart est normal tant que les fermetures de journée n'y sont pas inscrites.",
    tieDifference: (m) => `Écart entre la déclaration et le grand livre : ${m}`,
    tieClosed: (a, b) => `Déjà fermé au compte Taxes de vente nettes à payer dans cette période : ${a} TPS · ${b} TVQ.`,
    tieBalances: (d, a, b, c, e, n) => `Soldes au ${d} : TPS à payer ${a} · TVQ à payer ${b} · TPS à recevoir ${c} · TVQ à recevoir ${e} · Taxes de vente nettes à payer ${n}.`,
    tieRows: {
      closes: 'Fermetures de journée', invoices: 'Factures, notes de crédit et chèques', bankSales: 'Dépôts bancaires codés en vente',
      badDebtBack: 'Créances recouvrées', supplierBills: 'Factures fournisseurs et chèques', bankPurchases: 'Lignes de relevé',
      plBills: 'Factures du P&L mensuel (hors grand livre)', badDebtOff: 'Créances irrécouvrables',
      carried: 'Reporté de déclarations déjà produites', other: (label) => `Autres écritures : ${label}`,
    },
    notInLedger: {
      closes: (n, a, b) => `${n > 0 ? `${n} journée${n > 1 ? 's' : ''} avec des ventes ${n > 1 ? 'ne sont' : "n'est"} pas au grand livre` : 'Une journée a changé depuis son inscription au grand livre'} : ${a} TPS · ${b} TVQ ne sont pas dans cette déclaration. Inscrivez ces journées dans Grand livre, Fermetures de journée, puis recalculez.`,
      plBills: (n, a, b) => `${n} facture${n > 1 ? 's' : ''} saisie${n > 1 ? 's' : ''} dans le P&L mensuel avec des taxes (${a} TPS · ${b} TVQ) ${n > 1 ? 'ne sont' : "n'est"} pas au grand livre et ${n > 1 ? 'ne sont' : "n'est"} pas dans cette déclaration. Pour réclamer ces taxes, saisissez-les comme factures fournisseurs.`,
      bankSales: (a, b) => `Des dépôts codés en vente dans Banque ne concordent pas avec le grand livre : ${a} TPS · ${b} TVQ ne sont pas dans cette déclaration. Ouvrez ces lignes dans Banque et enregistrez-les de nouveau.`,
      bankPurchases: (a, b) => `Des lignes de relevé avec taxes ne concordent pas avec le grand livre : ${a} TPS · ${b} TVQ de crédits ne sont pas dans cette déclaration. Ouvrez ces lignes dans Banque et enregistrez-les de nouveau.`,
    },
    adjTitle: 'Changements dans des déclarations déjà produites',
    adjRow: (a, b, tps, tvq) => `${a} à ${b} : ${tps} TPS · ${tvq} TVQ`,
    adjCarry: 'Reporter sur cette déclaration',
    adjHint: 'Les chiffres produits ne changent pas. Ce qui est coché est ajouté aux cases 105, 108, 205 et 208 de cette déclaration.',
    adjOld: "Produite avec un autre calcul : l'écart peut venir du calcul et non de vos livres. Cochez seulement si cette taxe n'a jamais été déclarée.",
    adjRule: "Revenu Québec peut exiger une déclaration modifiée plutôt qu'un report, surtout pour une taxe perçue non déclarée. Vérifiez avec votre comptable.",
    carriedLine: (tps, tvq) => `Dont reporté de déclarations déjà produites : ${tps} TPS · ${tvq} TVQ`,
    changedFiledCarries: (tps, tvq) => `Les livres ont changé depuis la production : ${tps} TPS · ${tvq} TVQ. Les chiffres produits sont conservés. Cet écart sera reporté sur votre prochaine déclaration.`,
    settle: 'Déjà déclaré autrement',
    settleConfirm: "Confirmez que cet écart a été déclaré à Revenu Québec autrement (déclaration modifiée). Il ne sera plus proposé sur la prochaine déclaration. Note (optionnelle) :",
    settled: 'Écart marqué comme déclaré autrement.',
    filedInLedger: 'Fermée au grand livre : le solde est au compte Taxes de vente nettes à payer. Associez-y le paiement à Revenu Québec dans Banque.',
    filedNotInLedger: "Aucune écriture au grand livre : les chiffres de cette période n'en venaient pas en entier.",
    fileConfirm: 'Numéro de confirmation de la déclaration (optionnel). La période sera figée. Si elle est lue du grand livre, une écriture la ferme au compte Taxes de vente nettes à payer.',
    refusedMonthClosed: (d) => `Le mois du ${d} est fermé au grand livre : l'écriture de fermeture de la déclaration ne peut pas y être inscrite. Rouvrez ce mois (Grand livre, Périodes), puis produisez de nouveau.`,
    refusedAccount: (n) => `Un compte nécessaire à l'écriture de fermeture est introuvable ou archivé : ${n}. Rétablissez-le dans le plan comptable, puis produisez de nouveau.`,
    refusedPost: (d) => `L'écriture de fermeture n'a pas pu être inscrite au grand livre (${d}). La période n'a pas été produite.`,
    refusedNothing: "Il ne reste aucun écart à déclarer pour cette période.",
  },
  en: {
    title: 'GST/QST Filings',
    subtitle: 'Input Tax Credits (ITC/ITR)',
    disclaimer: 'BalanceIQ produces these calculations for informational purposes. Tax compliance responsibility rests with the taxpayer. Consult your accountant before filing.',
    tabPeriods: 'Periods',
    tabProfiles: 'Supplier Profiles',
    tabSuspense: 'Cash Expenses',
    tabRegistration: 'Registration',
    newPeriod: 'New period',
    periodType: 'Period type',
    typeQuarterly: 'Quarterly',
    typeMonthly: 'Monthly',
    typeAnnual: 'Annual',
    periodStart: 'Start (YYYY-MM)',
    periodEnd: 'End (YYYY-MM)',
    compute: 'Calculate',
    computing: 'Calculating…',
    save: 'Save',
    markFiled: 'Mark as filed',
    exportFPZ: 'Export FPZ-500.IF',
    noData: 'No ITC/ITR detected in this period.',
    noBills: 'No bills with tax amounts in this period. Use the CTI/RTI button in the monthly P&L to enter taxes paid.',
    statusOpen: 'Open',
    statusFiled: 'Filed',
    statusPaid: 'Paid',
    tpsCollected: 'GST collected',
    tvqCollected: 'QST collected',
    tpsCti: 'ITC (GST paid)',
    ctiSources: (bills, bank, pl) => `GST sources: ${bills} supplier bills · ${bank} statement lines · ${pl} monthly P&L bills`,
    tvqRti: 'ITR (QST paid)',
    badDebtWrittenOff: (tps, tvq) => `Bad debts written off: ${tps} GST · ${tvq} QST taken back (included in boxes 108 and 208)`,
    badDebtRecovered: (tps, tvq) => `Bad debts recovered: ${tps} GST · ${tvq} QST owed again (included in boxes 105 and 205)`,
    netTps: 'Net GST owing',
    netTvq: 'Net QST owing',
    suspenseCount: 'unresolved cash expenses',
    blockerWarning: 'The cash expense queue has unresolved entries. Resolve them before closing this period.',
    confirmNum: 'Confirmation number',
    markFiledConfirm: 'Filing confirmation number (optional):',
    filedAt: 'Filed on',
    noPeriods: 'No periods recorded.',
    month: 'Month',
    months: ['January','February','March','April','May','June','July','August','September','October','November','December'],
    quarter: 'Quarter',
    revenue: 'Revenue',
    bills: 'Bills with taxes',
    profileSupplier: 'Supplier',
    profileTps: 'GST rate',
    profileTvq: 'QST rate',
    profileApplies: 'Applicable',
    addProfile: 'Add profile',
    deleteProfile: 'Delete',
    noProfiles: 'No supplier profiles.',
    suspenseTitle: 'Cash expenses to review',
    suspenseDesc: 'Bank transactions categorized as expenses without a supplier bill. These do not generate ITC/ITR. To claim tax credits, promote them to purchase bills.',
    classifyCash: 'Classify as no-tax',
    noSuspense: 'No cash expenses to review.',
    billCount: 'bill(s) with taxes',
    totalCti: 'Total ITC for period',
    totalRti: 'Total ITR for period',
    closeAction: 'Close period',
    periodSaved: 'Period saved.',
    periodFiled: 'Filing marked as submitted.',
    collectedSources: (register, invoices, bank) => `GST sources: ${register} daily closes · ${invoices} invoices and cheques · ${bank} bank deposits coded as sales`,
    doubleCountTitle: 'The same tax may be counted twice',
    doubleCount: (n, tps, tvq) => `This period holds the tax from your daily closes and the tax on ${n} bank deposit${n > 1 ? 's' : ''} coded as a sale (${tps} GST · ${tvq} QST). If those deposits are the money from your till or card sales, their tax is already in the daily close: remove the GST/QST from those lines in Bank, then compute again.`,
    filedFrozen: 'This period is filed: its figures are frozen.',
    refusedFiled: (a, b) => `The period ${a} to ${b} is already filed. Its figures can no longer be changed.`,
    refusedOverlap: (a, b) => `These months are part of a return already filed (${a} to ${b}). They cannot be saved a second time.`,
    refusedOther: 'The period could not be saved.',
    changedOpen: (tps, tvq) => `The books have changed since this was saved: ${tps} GST · ${tvq} QST. Compute and save again before filing.`,
    changedFiled: (tps, tvq) => `The books have changed since this was filed: ${tps} GST · ${tvq} QST. The filed figures are kept. Report the difference to Revenu Québec (amended return or your next return).`,
    vaultBlocker: (n) => `Close blocked: ${n} bill(s) over $100 with ITC claimed have no vault document. Attach supporting documents before continuing.`,
    prepares: 'BalanceIQ prepares the boxes. You send the return to Revenu Québec.',
    fileAndLock: 'File and lock the period',
    basisLedger: 'Figures read from the ledger.',
    basisBooks: (d) => d
      ? `This period is before the start date of daily closes in the ledger (${d}): its figures come from the daily closes, the bank and the monthly P&L, as before.`
      : 'Daily closes are not posted to the ledger yet: the figures come from the daily closes, the bank and the monthly P&L, as before.',
    basisMixed: (d) => `The start date of daily closes in the ledger (${d}) falls inside this period: the days before it are read from the daily closes, the bank and the monthly P&L, the days from it from the ledger.`,
    instalments: 'Instalments and other rebates',
    instalmentGst: 'GST instalments (box 110)',
    rebateGst: 'Other GST rebates (box 111)',
    instalmentQst: 'QST instalments (box 210)',
    rebateQst: 'Other QST rebates (box 211)',
    balance: 'Balance of the return (boxes 113 and 213)',
    balanceRefund: 'Refund (boxes 113 and 213)',
    line110: (a, b) => `Instalments and other rebates: ${a} GST · ${b} QST`,
    tieTitle: 'The return and the ledger',
    tieSource: 'Source', tieReturn: 'Return', tieLedger: 'Ledger', tieGap: 'Difference',
    tieCollected: 'Tax collected', tieCredits: 'Credits and refunds',
    tieNet: 'Net for the period',
    tieOk: 'The return and the ledger agree.',
    tieExpected: 'This return is not read from the ledger: a difference is normal until the daily closes are posted there.',
    tieDifference: (m) => `Difference between the return and the ledger: ${m}`,
    tieClosed: (a, b) => `Already closed to Net sales tax payable in this period: ${a} GST · ${b} QST.`,
    tieBalances: (d, a, b, c, e, n) => `Balances at ${d}: GST payable ${a} · QST payable ${b} · GST receivable ${c} · QST receivable ${e} · Net sales tax payable ${n}.`,
    tieRows: {
      closes: 'Daily closes', invoices: 'Invoices, credit notes and cheques', bankSales: 'Bank deposits coded as sales',
      badDebtBack: 'Bad debts recovered', supplierBills: 'Supplier bills and cheques', bankPurchases: 'Statement lines',
      plBills: 'Monthly P&L bills (not in the ledger)', badDebtOff: 'Bad debts written off',
      carried: 'Carried from returns already filed', other: (label) => `Other entries: ${label}`,
    },
    notInLedger: {
      closes: (n, a, b) => `${n > 0 ? `${n} day${n > 1 ? 's' : ''} with sales ${n > 1 ? 'are' : 'is'} not in the ledger` : 'A day changed after it was posted to the ledger'}: ${a} GST · ${b} QST are not on this return. Post those days in General ledger, Daily closes, then compute again.`,
      plBills: (n, a, b) => `${n} bill${n > 1 ? 's' : ''} typed in the monthly P&L with tax (${a} GST · ${b} QST) ${n > 1 ? 'are' : 'is'} not in the ledger and not on this return. To claim that tax, enter ${n > 1 ? 'them' : 'it'} as supplier bill${n > 1 ? 's' : ''}.`,
      bankSales: (a, b) => `Deposits coded as sales in Bank do not agree with the ledger: ${a} GST · ${b} QST are not on this return. Open those lines in Bank and save them again.`,
      bankPurchases: (a, b) => `Statement lines with tax do not agree with the ledger: ${a} GST · ${b} QST of credits are not on this return. Open those lines in Bank and save them again.`,
    },
    adjTitle: 'Changes in returns already filed',
    adjRow: (a, b, tps, tvq) => `${a} to ${b}: ${tps} GST · ${tvq} QST`,
    adjCarry: 'Carry on this return',
    adjHint: 'The filed figures do not change. What is ticked is added to boxes 105, 108, 205 and 208 of this return.',
    adjOld: 'Filed under another calculation: the difference may come from the calculation and not from your books. Tick only if this tax was never reported.',
    adjRule: 'Revenu Québec may require an amended return instead of a carry-over, especially for tax collected and not reported. Check with your accountant.',
    carriedLine: (tps, tvq) => `Of which carried from returns already filed: ${tps} GST · ${tvq} QST`,
    changedFiledCarries: (tps, tvq) => `The books have changed since this was filed: ${tps} GST · ${tvq} QST. The filed figures are kept. This difference will be carried on your next return.`,
    settle: 'Reported another way',
    settleConfirm: 'Confirm that this difference was reported to Revenu Québec another way (an amended return). It will no longer be offered on the next return. Note (optional):',
    settled: 'Difference marked as reported another way.',
    filedInLedger: 'Closed in the ledger: the balance is in Net sales tax payable. Match the payment to Revenu Québec to it in Bank.',
    filedNotInLedger: 'No ledger entry: not all of this period\'s figures came from the ledger.',
    fileConfirm: 'Confirmation number of the return (optional). The period will be frozen. If it is read from the ledger, an entry closes it to Net sales tax payable.',
    refusedMonthClosed: (d) => `The month of ${d} is closed in the ledger: the entry that closes the return cannot be posted there. Reopen that month (General ledger, Periods), then file again.`,
    refusedAccount: (n) => `An account the closing entry needs is missing or archived: ${n}. Put it back in the chart of accounts, then file again.`,
    refusedPost: (d) => `The closing entry could not be posted to the ledger (${d}). The period was not filed.`,
    refusedNothing: 'Nothing is left to report for this period.',
  },
};

// A change is shown with its direction: +12.00 more to remit, -12.00 less.
const fmtSigned = n => (n > 0 ? '+' : '') + fmt(n);
const fmt = n => n == null ? '-' :`${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
const fmtPct = n => n == null ? '-' : `${(n * 100).toFixed(3)}%`;
// Amounts kept in cents (the comparison with the ledger, the instalments).
const fmtC = c => fmt((Number(c) || 0) / 100);
const fmtSignedC = c => fmtSigned((Number(c) || 0) / 100);
// What the owner typed, as cents. Never negative.
const typedCents = v => Math.max(0, Math.round((parseFloat(String(v ?? '').replace(',', '.')) || 0) * 100));

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function quarterStart() {
  const d = new Date();
  const qm = Math.floor(d.getMonth() / 3) * 3;
  const start = new Date(d.getFullYear(), qm, 1);
  return `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}`;
}

function quarterEnd() {
  const d = new Date();
  const qm = Math.floor(d.getMonth() / 3) * 3 + 2;
  const end = new Date(d.getFullYear(), qm, 1);
  return `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}`;
}

// The business name and registration numbers are operator-entered and go straight
// into the document, so they are escaped like every other PDF builder in the app.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function buildFPZ500HTML(period, T, lang, company = {}) {
  const isFr = lang !== 'en';
  const today = new Date().toLocaleDateString(isFr ? 'fr-CA' : 'en-CA', { year: 'numeric', month: 'long', day: 'numeric' });

  // The box numbers are Revenu Quebec's and the CRA's, not any one bank's: 101,
  // 105, 108, 110, 111 and 113 on the GST/HST side, 205, 208, 210, 211 and 213 on
  // the QST side. Every bank filing service (BMO, RBC, TD, Desjardins, Scotia,
  // National Bank) submits the same FPZ-500.IF, and so does clicmesimpots and a
  // paper return, so the same sheet transcribes into any of them, and an
  // accountant reads it without translation. 113 and 213 are what the bank calls "Amount
  // payable"; a negative net is a refund and belongs in the refund column, which
  // is why each is printed on its own side rather than as one signed number.
  // The lines are worked out in one place (taxPeriod.mjs), in cents. 110, 111,
  // 210 and 211 are the instalments and rebates typed in with the period.
  const box        = returnBoxes(period);
  const supplies   = period.supplies || 0;
  const tpsColl    = period.tps_collected || 0;
  const tpsItc     = period.tps_cti || 0;
  const tpsNet     = box[113] / 100;
  const tvqColl    = period.tvq_collected || 0;
  const tvqItr     = period.tvq_rti || 0;
  const tvqNet     = box[213] / 100;
  // One return, one figure: a GST refund comes off the QST owing and the other
  // way round. Adding the two sides separately showed an amount to pay and a
  // refund at once.
  const netBoth    = box.balance / 100;
  const totalDue   = Math.max(0, netBoth);
  const totalRef   = Math.max(0, -netBoth);

  const row = (box, label, value, sign = '') => `
    <tr>
      <td class="sign">${sign}</td>
      <td class="box">${box}</td>
      <td class="lbl">${label}</td>
      <td class="val">${fmt(value)}</td>
    </tr>`;
  const total = (box, label, value, refund) => `
    <tr class="tot">
      <td class="sign">=</td>
      <td class="box">${box}</td>
      <td class="lbl">${label}</td>
      <td class="val ${refund ? 'green' : 'red'}">${fmt(Math.abs(value))}${refund ? ` <span class="sub">(${isFr ? 'remboursement' : 'refund'})</span>` : ''}</td>
    </tr>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>FPZ-500.IF - ${esc(period.period_start)} to ${esc(period.period_end)}</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font:12px/1.5 Arial,sans-serif;color:#222;padding:26px;max-width:700px}
h1{font-size:17px;color:#ea580c;margin-bottom:2px}
h2{font-size:12px;color:#1a5490;text-transform:uppercase;letter-spacing:.6px;margin:20px 0 4px;padding-bottom:4px;border-bottom:2px solid #1a5490}
table{width:100%;border-collapse:collapse}
td{padding:6px 4px;border-bottom:1px solid #eee;vertical-align:middle}
.sign{width:14px;color:#888;font-weight:700;text-align:center}
.box{width:38px}
.box{background:#111;color:#fff;font-weight:700;text-align:center;border-radius:3px;padding:3px 0;font-size:11px}
.lbl{color:#333}
.val{text-align:right;font-weight:700;width:130px;font-variant-numeric:tabular-nums}
.tot td{border-top:2px solid #111;border-bottom:none;padding-top:9px;font-size:13px}
.red{color:#b91c1c}.green{color:#15803d}
.sub{font-size:9px;color:#999;font-weight:400}
.pay{border:2px solid #ea580c;border-radius:5px;padding:12px 16px;margin-top:22px;display:flex;justify-content:space-between;align-items:center}
.pay-l{font-size:10px;text-transform:uppercase;letter-spacing:.6px;color:#ea580c;font-weight:700}
.pay-v{font-size:22px;font-weight:700}
.meta{display:flex;gap:26px;font-size:11px;color:#555;margin:10px 0 2px}
.disclaimer{font-size:10px;color:#7a5a2a;border-left:3px solid #f97316;padding:7px 10px;margin:14px 0;background:#fff8f0;line-height:1.5}
.foot{font-size:9.5px;color:#aaa;margin-top:22px}
</style></head><body>
<h1>${isFr ? 'Déclaration combinée TPS/TVQ - FPZ-500.IF' : 'Combined GST/QST return - FPZ-500.IF'}</h1>
<div class="meta">
  <span><strong>${isFr ? 'Période' : 'Period'}:</strong> ${esc(period.period_start)} &rarr; ${esc(period.period_end)}</span>
  <span><strong>${isFr ? 'Généré le' : 'Generated'}:</strong> ${today}</span>
</div>
${company.nom || company.numeroTPS || company.numeroTVQ ? `<div class="meta">
  ${company.nom ? `<span><strong>${isFr ? 'Entreprise' : 'Business'}:</strong> ${esc(company.nom)}</span>` : ''}
  ${company.numeroTPS ? `<span><strong>${isFr ? 'No TPS' : 'GST no.'}:</strong> ${esc(company.numeroTPS)}</span>` : ''}
  ${company.numeroTVQ ? `<span><strong>${isFr ? 'No TVQ' : 'QST no.'}:</strong> ${esc(company.numeroTVQ)}</span>` : ''}
</div>` : ''}
<p class="foot" style="margin:6px 0 0">${isFr
  ? 'Formulaire FPZ-500.IF (Revenu Québec) / GST34 (ARC). Les mêmes numéros de case servent chez toutes les institutions et sur clicmesimpots.'
  : 'Form FPZ-500.IF (Revenu Quebec) / GST34 (CRA). The same box numbers apply at every bank and on clicmesimpots.'}</p>
<div class="disclaimer">${T.disclaimer}</div>

<h2>${isFr ? 'Déclaration de TPS/TVH' : 'GST/HST return'}</h2>
<table>
${row('101', isFr ? 'Fournitures (chiffre des ventes)' : 'Supplies (sales figure)', supplies)}
${row('105', isFr ? 'TPS/TVH percue et percevable' : 'GST/HST collected and collectible', tpsColl)}
${row('108', isFr ? 'CTI et redressements' : 'ITCs payable and adjustments', tpsItc, '-')}
${row('110', isFr ? 'Acomptes provisionnels TPS/TVH' : 'GST/HST instalments', box[110] / 100, '-')}
${row('111', isFr ? 'Autres remboursements TPS/TVH' : 'Other GST/HST rebates', box[111] / 100, '-')}
${total('113', tpsNet >= 0 ? (isFr ? 'TPS/TVH à payer' : 'GST/HST payable') : (isFr ? 'Remboursement de TPS/TVH' : 'GST/HST refund'), tpsNet, tpsNet < 0)}
</table>

<h2>${isFr ? 'Déclaration de TVQ' : 'QST return'}</h2>
<table>
${row('205', isFr ? 'TVQ percue et percevable' : 'QST collected and collectible', tvqColl)}
${row('208', isFr ? 'RTI et redressements' : 'ITRs payable and adjustments', tvqItr, '-')}
${row('210', isFr ? 'Acomptes provisionnels TVQ' : 'QST instalment', box[210] / 100, '-')}
${row('211', isFr ? 'Autres remboursements TVQ' : 'Other QST rebates', box[211] / 100, '-')}
${total('213', tvqNet >= 0 ? (isFr ? 'TVQ à payer' : 'QST payable') : (isFr ? 'Remboursement de TVQ' : 'QST refund'), tvqNet, tvqNet < 0)}
</table>

<div class="pay">
  <span class="pay-l">${totalRef > totalDue ? (isFr ? 'Remboursement total' : 'Total refund') : (isFr ? 'Montant à payer' : 'Amount payable')}</span>
  <span class="pay-v ${totalRef > totalDue ? 'green' : 'red'}">${fmt(totalRef > totalDue ? totalRef : totalDue)}</span>
</div>

${(period.tps_collected || 0) === 0 && (period.tvq_collected || 0) === 0 ? `<div class="disclaimer"><strong>${isFr ? 'Aucune taxe percue dans cette période.' : 'No tax collected in this period.'}</strong> ${isFr ? "Vérifiez que vos factures sont à l'état Envoyée et que vos ventes au comptoir sont saisies avant de produire." : 'Check that your invoices are set to Sent and that any counter sales are entered before you file.'}</div>` : ''}

${period.status === 'filed' ? `<h2>${isFr ? 'Déclaration produite' : 'Filing submitted'}</h2>
<table>
<tr><td class="lbl">${T.filedAt}</td><td class="val">${period.filed_at ? new Date(period.filed_at).toLocaleDateString(isFr ? 'fr-CA' : 'en-CA') : '-'}</td></tr>
${period.confirmation_number ? `<tr><td class="lbl">${T.confirmNum}</td><td class="val">${esc(period.confirmation_number)}</td></tr>` : ''}
</table>` : ''}

<p class="foot">BalanceIQ &nbsp;|&nbsp; ${T.prepares} ${isFr ? 'Les cases 110, 111, 210 et 211 sont celles saisies avec la période.' : 'Boxes 110, 111, 210 and 211 are the ones typed in with the period.'}</p>
<p class="foot">${isFr ? 'À usage indicatif - validez avec votre comptable' : 'For reference only - validate with your accountant'}</p>
</body></html>`;
}

export default function TaxPeriodTab({ lang }) {
  const T = UI[lang] || UI.fr;

  const taxAvailable = !!window.api?.tax;

  // All hooks unconditional
  const [subTab, setSubTab] = useState('periods');
  // Every filing service asks for the registration numbers, so the sheet carries
  // them rather than sending the operator back to Config to look them up.
  const [company, setCompany] = useState({});
  useEffect(() => {
    (async () => {
      try {
        const r = await window.api?.storage?.get('dicann-company-info');
        if (r?.value) setCompany(JSON.parse(r.value));
      } catch (_) { /* not configured yet */ }
    })();
  }, []);
  const [periods, setPeriods] = useState([]);
  const [profiles, setProfiles] = useState([]);
  const [suspense, setSuspense] = useState([]);
  const [loading, setLoading] = useState(false);
  const [computing, setComputing] = useState(false);
  const [flash, setFlash] = useState('');

  // New period form
  const [periodType, setPeriodType] = useState('quarterly');
  const [pStart, setPStart] = useState(quarterStart);
  const [pEnd, setPEnd] = useState(quarterEnd);
  const [computed, setComputed] = useState(null);
  // Lines 110, 111, 210 and 211, as typed.
  const [extras, setExtras] = useState({ instalmentGst: '', rebateGst: '', instalmentQst: '', rebateQst: '' });

  // Profile form
  const [editProfile, setEditProfile] = useState(null);
  const [profName, setProfName] = useState('');
  const [profTps, setProfTps] = useState('0.05');
  const [profTvq, setProfTvq] = useState('0.09975');
  const [profAppliesTps, setProfAppliesTps] = useState(true);
  const [profAppliesTvq, setProfAppliesTvq] = useState(true);

  const loadPeriods = useCallback(async () => {
    if (!window.api?.tax) return;
    try { setPeriods(await window.api.tax.period.list()); } catch (_) {}
  }, []);

  const loadProfiles = useCallback(async () => {
    if (!window.api?.tax) return;
    try { setProfiles(await window.api.tax.profile.list()); } catch (_) {}
  }, []);

  const loadSuspense = useCallback(async () => {
    if (!window.api?.tax) return;
    try { setSuspense(await window.api.tax.suspense.list({})); } catch (_) {}
  }, []);

  useEffect(() => {
    if (!taxAvailable) return;
    loadPeriods();
    loadSuspense();
  }, [loadPeriods, loadSuspense, taxAvailable]);

  useEffect(() => {
    if (!taxAvailable) return;
    if (subTab === 'profiles') loadProfiles();
    if (subTab === 'suspense') loadSuspense();
  }, [subTab, loadProfiles, loadSuspense, taxAvailable]);

  // choice: the filed periods whose changes this return carries, by id. Null
  // leaves it to the app (see carriesByDefault in taxPeriod.mjs).
  const doCompute = useCallback(async (choice = null) => {
    if (!window.api?.tax) return;
    setComputing(true);
    try {
      const result = await window.api.tax.period.compute(pStart, pEnd, Array.isArray(choice) ? { adjustFrom: choice } : undefined);
      setComputed(result);
    } catch (e) {
      setFlash('Erreur: ' + (e?.message || 'calcul échoué'));
      setTimeout(() => setFlash(''), 5000);
    } finally {
      setComputing(false);
    }
  }, [pStart, pEnd]);

  // A refusal from the main process, in the operator's language.
  const refusalText = useCallback((r) => {
    if (r?.code === 'period_filed' || r?.code === 'already_filed') return T.refusedFiled(r.periodStart, r.periodEnd);
    if (r?.code === 'overlaps_filed') return T.refusedOverlap(r.periodStart, r.periodEnd);
    if (r?.code === 'month_closed') return T.refusedMonthClosed(r.date || r.periodEnd);
    if (r?.code === 'account_missing') return T.refusedAccount(r.detail || '');
    if (r?.code === 'not_posted') return T.refusedPost(r.detail || '');
    if (r?.code === 'nothing_left') return T.refusedNothing;
    return T.refusedOther;
  }, [T]);

  // Tick or untick a change found on a filed return, and work the return out again.
  const toggleAdjust = useCallback((periodId) => {
    const now = (computed?.adjustments || []).filter(a => a.included).map(a => a.periodId);
    doCompute(now.includes(periodId) ? now.filter(x => x !== periodId) : [...now, periodId]);
  }, [computed, doCompute]);

  const doSave = useCallback(async () => {
    if (!window.api?.tax || !computed) return;

    // Hard-block: CTI bills >$100 without a vault document
    try {
      const bills = await window.api.bills.list({ paid: null });
      if (Array.isArray(bills)) {
        const blocked = bills.filter(b => {
          if ((parseFloat(b.tps_paid) || 0) + (parseFloat(b.tvq_paid) || 0) <= 0) return false;
          if ((parseFloat(b.amount) || 0) <= 100) return false;
          if (b.vault_document_id) return false;
          // Only bills in the period range
          const d = b.bill_date || b.created_at || '';
          const ym = d.slice(0, 7);
          return ym >= pStart && ym <= pEnd;
        });
        if (blocked.length > 0) {
          setFlash(T.vaultBlocker(blocked.length));
          setTimeout(() => setFlash(''), 8000);
          return;
        }
      }
    } catch (_) {}

    setLoading(true);
    try {
      // The figures a period keeps are worked out in one place (taxPeriod.mjs).
      const saved = await window.api.tax.period.save({
        periodType, periodStart: pStart, periodEnd: pEnd, ...savedFiguresFrom(computed),
        adjustFrom: (computed.adjustments || []).filter(a => a.included).map(a => a.periodId),
        instalmentGstCents: typedCents(extras.instalmentGst), rebateGstCents: typedCents(extras.rebateGst),
        instalmentQstCents: typedCents(extras.instalmentQst), rebateQstCents: typedCents(extras.rebateQst),
      });
      if (saved && saved.ok === false) {
        setFlash(refusalText(saved));
        setTimeout(() => setFlash(''), 9000);
        return;
      }
      setFlash(T.periodSaved);
      setTimeout(() => setFlash(''), 3000);
      setComputed(null);
      setExtras({ instalmentGst: '', rebateGst: '', instalmentQst: '', rebateQst: '' });
      await loadPeriods();
    } catch (e) {
      setFlash('Erreur: ' + (e?.message || 'sauvegarde échouée'));
      setTimeout(() => setFlash(''), 5000);
    } finally {
      setLoading(false);
    }
  }, [computed, extras, periodType, pStart, pEnd, T, loadPeriods, refusalText]);

  const doMarkFiled = useCallback(async (period) => {
    if (!window.api?.tax) return;
    const confirmNum = window.prompt(T.fileConfirm, '') ?? null;
    if (confirmNum === null) return;
    try {
      const filed = await window.api.tax.period.markFiled(period.id, confirmNum, null);
      if (filed && filed.ok === false) {
        setFlash(refusalText(filed));
        setTimeout(() => setFlash(''), 9000);
      } else {
        setFlash(T.periodFiled);
        setTimeout(() => setFlash(''), 3000);
      }
      await loadPeriods();
    } catch (e) {
      setFlash(T.refusedOther);
      setTimeout(() => setFlash(''), 9000);
    }
  }, [T, loadPeriods, refusalText]);

  // The owner reported what is left of a filed return another way.
  const doSettle = useCallback(async (period) => {
    if (!window.api?.tax?.period?.settleDifference) return;
    const note = window.prompt(T.settleConfirm, '') ?? null;
    if (note === null) return;
    try {
      const r = await window.api.tax.period.settleDifference(period.id, note);
      setFlash(r && r.ok === false ? refusalText(r) : T.settled);
      setTimeout(() => setFlash(''), 9000);
      await loadPeriods();
    } catch (e) {
      setFlash(T.refusedOther);
      setTimeout(() => setFlash(''), 9000);
    }
  }, [T, loadPeriods, refusalText]);

  const doExportFPZ = useCallback((period) => {
    const html = buildFPZ500HTML(period, T, lang, company);
    if (window.api?.pdf?.print) {
      window.api.pdf.print(html);
    } else {
      const w = window.open('', '_blank');
      if (w) { w.document.write(html); w.document.close(); w.print(); }
    }
  }, [T, lang, company]);

  const doSaveProfile = useCallback(async () => {
    if (!window.api?.tax) return;
    try {
      await window.api.tax.profile.upsert({
        id: editProfile?.id || undefined,
        supplierName: profName,
        tpsRate: parseFloat(profTps) || 0.05,
        tvqRate: parseFloat(profTvq) || 0.09975,
        appliesTps: profAppliesTps,
        appliesTvq: profAppliesTvq,
      });
      setEditProfile(null); setProfName(''); setProfTps('0.05'); setProfTvq('0.09975');
      setProfAppliesTps(true); setProfAppliesTvq(true);
      await loadProfiles();
    } catch (_) {}
  }, [editProfile, profName, profTps, profTvq, profAppliesTps, profAppliesTvq, loadProfiles]);

  const doDeleteProfile = useCallback(async (id) => {
    if (!window.api?.tax) return;
    await window.api.tax.profile.delete(id);
    await loadProfiles();
  }, [loadProfiles]);

  const doClassifyCash = useCallback(async (tx) => {
    if (!window.api?.tax) return;
    const reason = window.prompt('Raison (optionnel):', '') ?? null;
    if (reason === null) return;
    await window.api.tax.suspense.classifyCash(tx.id, tx.coa_account_id, reason);
    await loadSuspense();
  }, [loadSuspense]);

  // Early return after all hooks
  if (!taxAvailable) {
    return (
      <div style={{ padding: 24, color: '#ef4444', fontSize: 13 }}>
        CTI/RTI non disponible - redémarrez l'application pour activer cette fonctionnalité.
        <br/>ITC/ITR unavailable - restart the application to enable this feature.
      </div>
    );
  }

  const cardStyle = {
    background: '#1a1d2a',
    border: '1px solid rgba(255,255,255,0.08)',
    borderRadius: 8,
    padding: '12px 14px',
    marginBottom: 10,
  };

  const rowStyle = {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '5px 0',
    borderBottom: '1px solid rgba(255,255,255,0.05)',
    fontSize: 12,
  };

  const labelStyle = { color: '#94a3b8', flex: 1 };
  const valueStyle = { color: '#e2e8f0', fontWeight: 600, fontFamily: 'monospace' };
  const greenValue = { ...valueStyle, color: '#10b981' };
  const redValue   = { ...valueStyle, color: '#ef4444' };

  const inputStyle = {
    padding: '5px 8px', borderRadius: 5,
    border: '1px solid rgba(255,255,255,0.12)',
    background: 'rgba(255,255,255,0.05)',
    color: '#e2e8f0', fontSize: 11, outline: 'none',
  };

  const btnPrimary = {
    padding: '6px 14px', borderRadius: 6, border: 'none',
    background: 'linear-gradient(135deg,#f97316,#ea580c)',
    color: '#fff', fontWeight: 700, fontSize: 11, cursor: 'pointer',
  };

  const btnSecondary = {
    padding: '5px 12px', borderRadius: 6,
    border: '1px solid rgba(255,255,255,0.12)',
    background: 'rgba(255,255,255,0.05)',
    color: '#94a3b8', fontSize: 11, cursor: 'pointer',
  };

  const btnTeal = {
    padding: '5px 12px', borderRadius: 6,
    border: '1px solid rgba(20,184,166,0.3)',
    background: 'rgba(20,184,166,0.08)',
    color: '#0d9488', fontSize: 11, cursor: 'pointer',
  };

  return (
    <div style={{ padding: '0 0 24px', width: '100%', minWidth: 0, fontFamily: "'Satoshi',-apple-system,BlinkMacSystemFont,sans-serif" }}>
      {/* Header */}
      <div style={{ marginBottom: 12 }}>
        <div style={{ fontSize: 16, fontWeight: 700, color: '#0f172a', marginBottom: 2 }}>{T.title}</div>
        <div style={{ fontSize: 11, color: '#475569' }}>{T.subtitle}</div>
      </div>

      {/* Disclaimer */}
      <div style={{ fontSize: 10, color: '#94a3b8', padding: '7px 10px', borderRadius: 5, background: 'rgba(249,115,22,0.06)', border: '1px solid rgba(249,115,22,0.18)', marginBottom: 12, lineHeight: 1.5 }}>
        {T.disclaimer} {T.prepares}
      </div>

      {/* Suspense balance widget */}
      {suspense.length > 0 && (
        <div
          onClick={() => setSubTab('suspense')}
          style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 6, background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.25)', marginBottom: 12, cursor: 'pointer' }}>
          <span style={{ fontSize: 18, fontWeight: 900, color: '#f59e0b', fontVariantNumeric: 'tabular-nums' }}>{suspense.length}</span>
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: '#f59e0b' }}>{T.suspenseCount}</div>
            <div style={{ fontSize: 10, color: '#78716c' }}>{T.suspenseDesc?.slice(0, 80)}…</div>
          </div>
          <span style={{ marginLeft: 'auto', fontSize: 11, color: '#f59e0b' }}>→</span>
        </div>
      )}

      {/* Flash */}
      {flash && <div style={{ fontSize: 11, color: '#10b981', padding: '5px 10px', borderRadius: 5, background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.2)', marginBottom: 10 }}>{flash}</div>}

      {/* Sub-tab bar */}
      <div style={{ display: 'flex', gap: 2, borderBottom: '1px solid rgba(255,255,255,0.08)', marginBottom: 14 }}>
        {[['periods', T.tabPeriods], ['profiles', T.tabProfiles], ['suspense', T.tabSuspense], ['registration', T.tabRegistration]].map(([id, label]) => (
          <button key={id} onClick={() => setSubTab(id)} style={{
            background: 'none', border: 'none',
            color: subTab === id ? '#f97316' : '#64748b',
            fontSize: 11, fontWeight: subTab === id ? 700 : 500,
            padding: '5px 12px', cursor: 'pointer',
            borderBottom: subTab === id ? '2px solid #f97316' : '2px solid transparent',
            fontFamily: 'inherit',
          }}>{label}</button>
        ))}
      </div>

      {/* ── PERIODS TAB ── */}
      {subTab === 'periods' && (
        <div>
          {/* New period compute panel */}
          <div style={cardStyle}>
            <div style={{ fontSize: 12, fontWeight: 700, color: '#f97316', marginBottom: 10 }}>{T.newPeriod}</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginBottom: 10 }}>
              <div>
                <div style={{ fontSize: 9, color: '#64748b', marginBottom: 3 }}>{T.periodType}</div>
                <select value={periodType} onChange={e => setPeriodType(e.target.value)} style={{ ...inputStyle, width: '100%' }}>
                  <option value="quarterly">{T.typeQuarterly}</option>
                  <option value="monthly">{T.typeMonthly}</option>
                  <option value="annual">{T.typeAnnual}</option>
                </select>
              </div>
              <div>
                <div style={{ fontSize: 9, color: '#64748b', marginBottom: 3 }}>{T.periodStart}</div>
                <input type="month" value={pStart} onChange={e => setPStart(e.target.value)} style={{ ...inputStyle, width: '100%' }} />
              </div>
              <div>
                <div style={{ fontSize: 9, color: '#64748b', marginBottom: 3 }}>{T.periodEnd}</div>
                <input type="month" value={pEnd} onChange={e => setPEnd(e.target.value)} style={{ ...inputStyle, width: '100%' }} />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={() => doCompute(null)} disabled={computing} style={btnPrimary}>
                {computing ? T.computing : T.compute}
              </button>
              {computed && <button onClick={doSave} disabled={loading} style={btnTeal}>{T.save}</button>}
            </div>
          </div>

          {/* Computed result */}
          {computed && (
            <div style={{ ...cardStyle, border: '1px solid rgba(20,184,166,0.3)' }}>
              <div style={{ fontSize: 10.5, color: '#94a3b8', marginBottom: 8, lineHeight: 1.45 }}>
                {computed.basis === TAX_BASIS.LEDGER ? T.basisLedger
                  : computed.basis === TAX_BASIS.MIXED ? T.basisMixed(computed.ledgerStart)
                  : T.basisBooks(computed.ledgerStart)}
              </div>
              {(computed.notInLedger || []).map((w, i) => (
                <div key={`nil-${i}`} style={{ fontSize: 11, color: '#f59e0b', padding: '7px 10px', borderRadius: 5, background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.3)', marginBottom: 8, lineHeight: 1.45 }}>
                  ⚠ {w.type === 'closes' ? T.notInLedger.closes(w.days || 0, fmtC(w.gstCents), fmtC(w.qstCents))
                    : w.type === 'plBills' ? T.notInLedger.plBills(w.count || 0, fmtC(w.gstCents), fmtC(w.qstCents))
                    : w.type === 'bankSales' ? T.notInLedger.bankSales(fmtC(w.gstCents), fmtC(w.qstCents))
                    : T.notInLedger.bankPurchases(fmtC(w.gstCents), fmtC(w.qstCents))}
                </div>
              ))}
              {computed.blockers?.length > 0 && (
                <div style={{ fontSize: 11, color: '#f59e0b', padding: '6px 10px', borderRadius: 5, background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.2)', marginBottom: 10 }}>
                  ⚠ {T.blockerWarning} ({computed.suspenseCount} {T.suspenseCount})
                </div>
              )}
              <div style={rowStyle}>
                <span style={labelStyle}>{T.tpsCollected} (5%)</span>
                <span style={valueStyle}>{fmt(computed.tpsCollected)}</span>
              </div>
              <div style={rowStyle}>
                <span style={labelStyle}>{T.tvqCollected} (9,975%)</span>
                <span style={valueStyle}>{fmt(computed.tvqCollected)}</span>
              </div>
              {computed.tpsCollected > 0 && (
                <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 2 }}>
                  {T.collectedSources(fmt(computed.tpsCollectedFromRegister || 0), fmt(computed.tpsCollectedFromInvoices || 0), fmt(computed.tpsCollectedFromBank || 0))}
                </div>
              )}
              {computed.doubleCountRisk && (
                <div style={{ fontSize: 11, color: '#f59e0b', padding: '7px 10px', borderRadius: 5, background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.3)', margin: '8px 0 2px', lineHeight: 1.45 }}>
                  <div style={{ fontWeight: 700, marginBottom: 2 }}>⚠ {T.doubleCountTitle}</div>
                  {T.doubleCount(computed.bankSaleCount || 0, fmt(computed.tpsCollectedFromBank || 0), fmt(computed.tvqCollectedFromBank || 0))}
                </div>
              )}
              <div style={{ ...rowStyle, marginTop: 6 }}>
                <span style={labelStyle}>{T.tpsCti} ({computed.billCount} {T.billCount})</span>
                <span style={greenValue}>{fmt(computed.tpsCti)}</span>
              </div>
              <div style={rowStyle}>
                <span style={labelStyle}>{T.tvqRti}</span>
                <span style={greenValue}>{fmt(computed.tvqRti)}</span>
              </div>
              {(computed.tpsCti > 0 || computed.tvqRti > 0) && (
                <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 2 }}>
                  {T.ctiSources(fmt(computed.tpsCtiFromSupplierBills || 0), fmt(computed.tpsCtiFromBank || 0), fmt(computed.tpsCtiFromBills || 0))}
                </div>
              )}
              {(Math.abs(computed.tpsBadDebtWrittenOff || 0) > 0.004 || Math.abs(computed.tvqBadDebtWrittenOff || 0) > 0.004) && (
                <div style={{ fontSize: 10.5, color: '#10b981', marginTop: 4 }}>
                  {T.badDebtWrittenOff(fmt(computed.tpsBadDebtWrittenOff || 0), fmt(computed.tvqBadDebtWrittenOff || 0))}
                </div>
              )}
              {(Math.abs(computed.tpsBadDebtRecovered || 0) > 0.004 || Math.abs(computed.tvqBadDebtRecovered || 0) > 0.004) && (
                <div style={{ fontSize: 10.5, color: '#f59e0b', marginTop: 2 }}>
                  {T.badDebtRecovered(fmt(computed.tpsBadDebtRecovered || 0), fmt(computed.tvqBadDebtRecovered || 0))}
                </div>
              )}
              {(computed.adjustments || []).length > 0 && (
                <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 6, background: 'rgba(148,163,184,0.06)', border: '1px solid rgba(148,163,184,0.2)' }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#e2e8f0', marginBottom: 4 }}>{T.adjTitle}</div>
                  {computed.adjustments.map(a => {
                    const net = figuresNet(a.figures);
                    return (
                      <label key={a.periodId} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 11, color: '#cbd5e1', padding: '3px 0', cursor: 'pointer' }}>
                        <input type="checkbox" checked={!!a.included} disabled={computing} onChange={() => toggleAdjust(a.periodId)} style={{ marginTop: 2 }} />
                        <span style={{ lineHeight: 1.45 }}>
                          {T.adjRow(a.periodStart, a.periodEnd, fmtSignedC(net.gst), fmtSignedC(net.qst))}
                          <span style={{ color: '#94a3b8' }}> · {T.adjCarry}</span>
                          {!a.byDefault && <span style={{ display: 'block', fontSize: 10, color: '#f59e0b' }}>{T.adjOld}</span>}
                        </span>
                      </label>
                    );
                  })}
                  <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 4, lineHeight: 1.45 }}>{T.adjHint} {T.adjRule}</div>
                </div>
              )}
              {(() => {
                // The figures the period is saved with: its own, plus what it carries.
                const shown = savedFiguresFrom(computed);
                const carriedGst = Math.round((shown.netTpsOwed - computed.netTpsOwed) * 100);
                const carriedQst = Math.round((shown.netTvqOwed - computed.netTvqOwed) * 100);
                const gstLeft = Math.round(shown.netTpsOwed * 100) - typedCents(extras.instalmentGst) - typedCents(extras.rebateGst);
                const qstLeft = Math.round(shown.netTvqOwed * 100) - typedCents(extras.instalmentQst) - typedCents(extras.rebateQst);
                const balance = gstLeft + qstLeft;
                const field = (key, label) => (
                  <div key={key}>
                    <div style={{ fontSize: 9, color: '#64748b', marginBottom: 3 }}>{label}</div>
                    <input type="number" min="0" step="0.01" value={extras[key]} placeholder="0.00"
                      onChange={e => setExtras(x => ({ ...x, [key]: e.target.value }))} style={{ ...inputStyle, width: '100%' }} />
                  </div>
                );
                return (
                  <>
                    {(carriedGst !== 0 || carriedQst !== 0) && (
                      <div style={{ fontSize: 10.5, color: '#94a3b8', marginTop: 6 }}>{T.carriedLine(fmtSignedC(carriedGst), fmtSignedC(carriedQst))}</div>
                    )}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 10 }}>
                      <div style={{ padding: '8px 12px', borderRadius: 6, background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.2)' }}>
                        <div style={{ fontSize: 9, color: '#ef4444', marginBottom: 2 }}>{T.netTps}</div>
                        <div style={{ fontSize: 16, fontWeight: 700, color: shown.netTpsOwed <= 0 ? '#10b981' : '#ef4444', fontFamily: 'monospace' }}>{fmt(shown.netTpsOwed)}</div>
                      </div>
                      <div style={{ padding: '8px 12px', borderRadius: 6, background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.2)' }}>
                        <div style={{ fontSize: 9, color: '#ef4444', marginBottom: 2 }}>{T.netTvq}</div>
                        <div style={{ fontSize: 16, fontWeight: 700, color: shown.netTvqOwed <= 0 ? '#10b981' : '#ef4444', fontFamily: 'monospace' }}>{fmt(shown.netTvqOwed)}</div>
                      </div>
                    </div>
                    <div style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8', margin: '12px 0 6px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>{T.instalments}</div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      {field('instalmentGst', T.instalmentGst)}
                      {field('instalmentQst', T.instalmentQst)}
                      {field('rebateGst', T.rebateGst)}
                      {field('rebateQst', T.rebateQst)}
                    </div>
                    <div style={{ ...rowStyle, marginTop: 8, borderBottom: 'none' }}>
                      <span style={{ ...labelStyle, fontWeight: 700, color: '#e2e8f0' }}>{balance < 0 ? T.balanceRefund : T.balance}</span>
                      <span style={{ ...valueStyle, fontSize: 14, color: balance <= 0 ? '#10b981' : '#ef4444' }}>{fmtC(Math.abs(balance))}</span>
                    </div>
                  </>
                );
              })()}
              {computed.tieOut && (computed.tieOut.rows.length > 0) && (() => {
                const tie = computed.tieOut;
                const total = tie.gstDifference + tie.qstDifference;
                const agrees = tie.gstDifference === 0 && tie.qstDifference === 0;
                // Only a return read from the ledger is expected to equal it.
                const fromLedger = computed.basis === TAX_BASIS.LEDGER;
                const tone = agrees ? '#10b981' : fromLedger ? '#f59e0b' : '#94a3b8';
                const cell = { padding: '3px 6px', fontSize: 10.5, fontFamily: 'monospace', textAlign: 'right', color: '#e2e8f0' };
                const head = { ...cell, fontFamily: 'inherit', color: '#64748b', fontSize: 9, fontWeight: 700 };
                const labelOf = (r) => (r.key === 'other' ? T.tieRows.other(sourceLabel(r.source, lang)) : T.tieRows[r.key]);
                const line = (r, i) => {
                  const gap = (r.gstReturn - r.gstLedger) + (r.qstReturn - r.qstLedger);
                  return (
                    <tr key={`${r.side}-${r.key}-${r.source || ''}-${i}`} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                      <td style={{ ...cell, textAlign: 'left', fontFamily: 'inherit', color: '#94a3b8' }}>{labelOf(r)}</td>
                      <td style={cell}>{fmtC(r.gstReturn + r.qstReturn)}</td>
                      <td style={cell}>{fmtC(r.gstLedger + r.qstLedger)}</td>
                      <td style={{ ...cell, color: gap === 0 ? '#64748b' : (computed.basis === TAX_BASIS.LEDGER ? '#f59e0b' : '#94a3b8') }}>{gap === 0 ? '-' : fmtSignedC(gap)}</td>
                    </tr>
                  );
                };
                const group = (side, title) => {
                  const rows = tie.rows.filter(r => r.side === side);
                  if (!rows.length) return null;
                  return (
                    <React.Fragment key={side}>
                      <tr><td colSpan={4} style={{ ...head, textAlign: 'left', paddingTop: 6 }}>{title}</td></tr>
                      {rows.map(line)}
                    </React.Fragment>
                  );
                };
                const b = tie.balances || {};
                return (
                  <div style={{ marginTop: 12, padding: '8px 10px', borderRadius: 6, background: 'rgba(148,163,184,0.06)', border: `1px solid ${agrees ? 'rgba(16,185,129,0.25)' : fromLedger ? 'rgba(245,158,11,0.35)' : 'rgba(148,163,184,0.2)'}` }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: '#e2e8f0', marginBottom: 4 }}>{T.tieTitle}</div>
                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                      <thead>
                        <tr>
                          <th style={{ ...head, textAlign: 'left' }}>{T.tieSource}</th>
                          <th style={head}>{T.tieReturn}</th>
                          <th style={head}>{T.tieLedger}</th>
                          <th style={head}>{T.tieGap}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group('collected', T.tieCollected)}
                        {group('credits', T.tieCredits)}
                        <tr style={{ borderTop: '1px solid rgba(255,255,255,0.2)' }}>
                          <td style={{ ...cell, textAlign: 'left', fontFamily: 'inherit', fontWeight: 700 }}>{T.tieNet}</td>
                          <td style={{ ...cell, fontWeight: 700 }}>{fmtC(tie.gstReturn + tie.qstReturn)}</td>
                          <td style={{ ...cell, fontWeight: 700 }}>{fmtC(tie.gstLedger + tie.qstLedger)}</td>
                          <td style={{ ...cell, fontWeight: 700, color: tone }}>{agrees ? '-' : fmtSignedC(total)}</td>
                        </tr>
                      </tbody>
                    </table>
                    <div style={{ fontSize: 10.5, marginTop: 6, color: tone, lineHeight: 1.45 }}>
                      {agrees ? `✓ ${T.tieOk}` : `${fromLedger ? '⚠ ' : ''}${T.tieDifference(`${fmtSignedC(tie.gstDifference)} TPS/GST · ${fmtSignedC(tie.qstDifference)} TVQ/QST`)}`}
                      {!agrees && !fromLedger && <span style={{ display: 'block' }}>{T.tieExpected}</span>}
                    </div>
                    {(tie.gstClosed !== 0 || tie.qstClosed !== 0) && (
                      <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 3 }}>{T.tieClosed(fmtC(tie.gstClosed), fmtC(tie.qstClosed))}</div>
                    )}
                    <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 3, lineHeight: 1.45 }}>
                      {T.tieBalances(computed.periodEnd, fmtC(b.gstPayable), fmtC(b.qstPayable), fmtC(b.gstItc), fmtC(b.qstItr), fmtC(b.netPayable))}
                    </div>
                  </div>
                );
              })()}
              {computed.billCount === 0 && (
                <div style={{ fontSize: 10, color: '#f59e0b', marginTop: 8, padding: '5px 8px', borderRadius: 4, background: 'rgba(245,158,11,0.07)', border: '1px solid rgba(245,158,11,0.18)' }}>
                  ℹ {T.noBills}
                </div>
              )}
            </div>
          )}

          {/* Saved periods list */}
          <div style={{ fontSize: 11, fontWeight: 700, color: '#94a3b8', margin: '14px 0 8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>{T.tabPeriods}</div>
          {periods.length === 0 ? (
            <div style={{ fontSize: 11, color: '#475569', padding: '10px 0' }}>{T.noPeriods}</div>
          ) : periods.map(p => (
            <div key={p.id} style={{ ...cardStyle, marginBottom: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 }}>
                <div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: '#e2e8f0' }}>{p.period_start} → {p.period_end}</div>
                  <div style={{ fontSize: 10, color: '#64748b' }}>{p.period_type}</div>
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span style={{
                    fontSize: 9, fontWeight: 700, padding: '2px 7px', borderRadius: 8,
                    background: p.status === 'filed' ? 'rgba(16,185,129,0.15)' : 'rgba(249,115,22,0.12)',
                    color: p.status === 'filed' ? '#10b981' : '#f97316',
                    border: `1px solid ${p.status === 'filed' ? 'rgba(16,185,129,0.3)' : 'rgba(249,115,22,0.25)'}`,
                  }}>
                    {p.status === 'filed' ? T.statusFiled : T.statusOpen}
                  </span>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 20px', marginBottom: 8 }}>
                {[
                  [T.tpsCollected, fmt(p.tps_collected)],
                  [T.tvqCollected, fmt(p.tvq_collected)],
                  [T.tpsCti, fmt(p.tps_cti), true],
                  [T.tvqRti, fmt(p.tvq_rti), true],
                  [T.netTps, fmt(p.net_tps_owed), false, true],
                  [T.netTvq, fmt(p.net_tvq_owed), false, true],
                ].map(([label, value, isGreen, isRed], i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10 }}>
                    <span style={{ color: '#64748b' }}>{label}</span>
                    <span style={{ fontFamily: 'monospace', fontWeight: 600, color: isGreen ? '#10b981' : isRed ? '#ef4444' : '#e2e8f0' }}>{value}</span>
                  </div>
                ))}
              </div>
              {p.status === 'filed' && p.filed_at && (
                <div style={{ fontSize: 10, color: '#10b981', marginBottom: 6 }}>
                  ✓ {T.filedAt}: {new Date(p.filed_at).toLocaleDateString(lang === 'en' ? 'en-CA' : 'fr-CA')}
                  {p.confirmation_number ? ` - ${p.confirmation_number}` : ''}
                </div>
              )}
              {(() => {
                const box = returnBoxes(p);
                if (!box[110] && !box[111] && !box[210] && !box[211]) return null;
                return (
                  <div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 6 }}>
                    {T.line110(fmtC(box[110] + box[111]), fmtC(box[210] + box[211]))} · {box.balance < 0 ? T.balanceRefund : T.balance}: {fmtC(Math.abs(box.balance))}
                  </div>
                );
              })()}
              {p.status === 'filed' && (
                <div style={{ fontSize: 10, color: '#64748b', marginBottom: 6, lineHeight: 1.45 }}>
                  {T.filedFrozen} {p.journal_entry_id ? T.filedInLedger : (p.formula ? T.filedNotInLedger : '')}
                </div>
              )}
              {p.changed && (
                <div style={{ fontSize: 10.5, color: '#f59e0b', padding: '6px 9px', borderRadius: 5, background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.25)', marginBottom: 6, lineHeight: 1.45 }}>
                  ⚠ {(p.status === 'filed' ? (p.carries ? T.changedFiledCarries : T.changedFiled) : T.changedOpen)(fmtSigned(p.changed.gst), fmtSigned(p.changed.qst))}
                </div>
              )}
              <div style={{ display: 'flex', gap: 6 }}>
                {p.status !== 'filed' && (
                  <button onClick={() => doMarkFiled(p)} style={btnTeal}>{T.fileAndLock}</button>
                )}
                <button onClick={() => doExportFPZ(p)} style={btnSecondary}>{T.exportFPZ}</button>
                {p.status === 'filed' && p.changed && (
                  <button onClick={() => doSettle(p)} style={btnSecondary}>{T.settle}</button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── PROFILES TAB ── */}
      {subTab === 'profiles' && (
        <div>
          {/* Add/edit form */}
          <div style={cardStyle}>
            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: 8, marginBottom: 8 }}>
              <div>
                <div style={{ fontSize: 9, color: '#64748b', marginBottom: 3 }}>{T.profileSupplier}</div>
                <input value={profName} onChange={e => setProfName(e.target.value)} placeholder="Nom du fournisseur" style={{ ...inputStyle, width: '100%' }} />
              </div>
              <div>
                <div style={{ fontSize: 9, color: '#64748b', marginBottom: 3 }}>{T.profileTps}</div>
                <input type="number" value={profTps} onChange={e => setProfTps(e.target.value)} style={{ ...inputStyle, width: '100%' }} />
              </div>
              <div>
                <div style={{ fontSize: 9, color: '#64748b', marginBottom: 3 }}>{T.profileTvq}</div>
                <input type="number" value={profTvq} onChange={e => setProfTvq(e.target.value)} style={{ ...inputStyle, width: '100%' }} />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 8 }}>
              <label style={{ display: 'flex', gap: 5, alignItems: 'center', fontSize: 11, color: '#94a3b8', cursor: 'pointer' }}>
                <input type="checkbox" checked={profAppliesTps} onChange={e => setProfAppliesTps(e.target.checked)} />
                TPS
              </label>
              <label style={{ display: 'flex', gap: 5, alignItems: 'center', fontSize: 11, color: '#94a3b8', cursor: 'pointer' }}>
                <input type="checkbox" checked={profAppliesTvq} onChange={e => setProfAppliesTvq(e.target.checked)} />
                TVQ
              </label>
            </div>
            <button onClick={doSaveProfile} disabled={!profName} style={btnPrimary}>{T.addProfile}</button>
          </div>
          {profiles.length === 0 ? (
            <div style={{ fontSize: 11, color: '#475569', padding: '10px 0' }}>{T.noProfiles}</div>
          ) : profiles.map(p => (
            <div key={p.id} style={{ ...cardStyle, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#e2e8f0' }}>{p.supplier_name}</div>
                <div style={{ fontSize: 10, color: '#64748b' }}>
                  {p.applies_tps ? `TPS ${fmtPct(p.tps_rate)}` : ''}{p.applies_tps && p.applies_tvq ? ' · ' : ''}{p.applies_tvq ? `TVQ ${fmtPct(p.tvq_rate)}` : ''}
                </div>
              </div>
              <button onClick={() => doDeleteProfile(p.id)} style={{ ...btnSecondary, color: '#ef4444', borderColor: 'rgba(239,68,68,0.2)', background: 'rgba(239,68,68,0.06)' }}>
                {T.deleteProfile}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* ── SUSPENSE / CASH EXPENSE TAB ── */}
      {subTab === 'suspense' && (
        <div>
          <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 12, lineHeight: 1.6 }}>{T.suspenseDesc}</div>
          {suspense.length === 0 ? (
            <div style={{ fontSize: 12, color: '#10b981', padding: '12px 0' }}>✓ {T.noSuspense}</div>
          ) : suspense.map(tx => (
            <div key={tx.id} style={{ ...cardStyle, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 12, color: '#e2e8f0', fontWeight: 600 }}>{tx.description}</div>
                <div style={{ fontSize: 10, color: '#64748b', marginTop: 2 }}>
                  {tx.transaction_date} · {tx.coa_name_fr || tx.coa_account_id}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: tx.amount < 0 ? '#ef4444' : '#10b981', fontFamily: 'monospace' }}>
                  {fmt(tx.amount)}
                </span>
                <button onClick={() => doClassifyCash(tx)} style={btnSecondary}>{T.classifyCash}</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── REGISTRATION TAB ── */}
      {subTab === 'registration' && (
        <div style={{ padding: '4px 0' }}>
          <QuebecTaxWizard lang={lang} locationId={null} />
        </div>
      )}
    </div>
  );
}
