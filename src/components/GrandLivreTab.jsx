import { calcInvoiceOutstanding, documentTotals, documentDiscount } from '../utils/calculations.js';
import YearEndTab from './YearEndTab.jsx';
import { reversibleInJournal, MANUAL_SOURCE_LABELS, sourceLabel, sourceUndoHint, ADJUSTING_KIND, ENTRY_KINDS, ENTRY_KIND_LABELS } from '../utils/journalSources.mjs';
import DailyCloseLedgerPanel from './DailyCloseLedgerPanel.jsx';
import React, { useState, useEffect, useCallback, useMemo } from 'react';

// ── Constants ──────────────────────────────────────────────────────────────────

// Labels and undo hints for an entry's source live with the source rules, so the
// Journal names every source BalanceIQ writes, not only the hand-typed ones.
const SOURCE_LABELS = MANUAL_SOURCE_LABELS;

const STATUS_STYLE = {
  draft:    { bg: '#1e293b', color: '#94a3b8', label: { fr: 'Brouillon', en: 'Draft' } },
  posted:   { bg: '#14532d', color: '#86efac', label: { fr: 'Comptabilisé', en: 'Posted' } },
  reversed: { bg: '#3b1616', color: '#fca5a5', label: { fr: 'Annulé', en: 'Reversed' } },
};

const TYPE_SIGN = { asset: 1, cogs: 1, expense: 1, liability: -1, equity: -1, revenue: -1 };

function fmtCents(cents) {
  if (!cents && cents !== 0) return '-';
  const abs = Math.abs(cents);
  const dollars = (abs / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return cents < 0 ? `(${dollars})` : dollars;
}

function fmtDate(s) {
  if (!s) return '';
  return s.slice(0, 10);
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function endOfMonth(yyyy, mm) {
  return new Date(yyyy, mm, 0).getDate();
}

// Main-process errors cross IPC as strings, so the DB layer throws stable ERR_*
// codes and they are translated here. Unmapped errors fall back to raw text.
function tLedgerErr(e, t) {
  const raw = typeof e === 'string' ? e : (e?.message || '');
  const code = Object.keys(t.ledgerErrors || {}).find(k => raw.includes(k));
  if (!code) return raw || t.errorSave;
  const v = t.ledgerErrors[code];
  if (typeof v !== 'function') return v;
  // Codes carry their arguments as CODE|arg1|arg2.
  const args = raw.slice(raw.indexOf(code) + code.length).split('|').slice(1);
  return v(...args);
}

// Chart-of-accounts rows carry both names; show the one matching the UI language.
function coaLabel(row, lang) {
  return (lang === 'en' && row?.name_en) ? row.name_en : (row?.name_fr || row?.name_en || '');
}

function monthLabel(yyyy, mm, lang) {
  const d = new Date(yyyy, mm - 1, 1);
  return d.toLocaleString(lang === 'fr' ? 'fr-CA' : 'en-CA', { month: 'long', year: 'numeric' });
}

// ── UI strings ─────────────────────────────────────────────────────────────────

const UI = {
  fr: {
    tabJournal:       'Journal',
    tabBalance:       'Balance de vérification',
    tabResults:       'Résultats',
    tabControl:       'Comptes de contrôle',
    isTitle:          'État des résultats',
    isRevenue:        'Produits',
    isCogs:           'Coût des ventes',
    isGross:          'Marge brute',
    isExpenses:       'Charges',
    isNet:            'Bénéfice net',
    isEbitda:         'BAIIA (EBITDA)',
    isEbitdaHint:     "Bénéfice avant intérêts, impôts sur le revenu et amortissement : le bénéfice net, plus ce que ces comptes ont coûté dans la période.",
    tabYearEnd:       "Fin d'exercice",
    isShare:          '% des ventes',
    isAmount:         'Montant',
    isAccount:        'Compte',
    isNoData:         'Aucune écriture dans cette période.',
    isFrom:           'Du',
    isTo:             'au',
    isGenerate:       'Générer',
    isRestricted:     'Ces postes sont ceux qu\'un vérificateur regarde en premier. La déduction et le CTI/RTI sur les repas et représentation sont limités à 50 % - validez avec votre comptable.',
    tabPeriods:       'Périodes',
    tabCloses:        'Fermetures de journée',
    tabExport:        'Exporter',
    ledgerExport:     'Exporter le journal',
    ledgerExportDateFrom: 'Du',
    ledgerExportDateTo:   'Au',
    ledgerExportFormat:   'Format',
    ledgerExportAcomba:   'Acomba',
    ledgerExportSage50:   'Sage 50',
    ledgerExportQB:       'QuickBooks Desktop (IIF)',
    ledgerExportBtn:      'Télécharger',
    ledgerExportDone:     (n) => `${n} ligne(s) exportée(s)`,
    ledgerExportNone:     'Aucune écriture trouvée pour cette période',
    ledgerExportPro:      'L\'export Acomba, Sage 50 et QuickBooks Desktop est inclus dans le forfait Pro.',
    newEntry:         '+ Nouvelle écriture',
    search:           'Rechercher…',
    statusAll:        'Tous',
    statusDraft:      'Brouillon',
    statusPosted:     'Comptabilisé',
    statusReversed:   'Annulé',
    colDate:          'Date',
    colNumber:        'N° écriture',
    colDesc:          'Description',
    colSource:        'Source',
    colStatus:        'État',
    colDebit:         'Débit',
    colCredit:        'Crédit',
    noEntries:        'Aucune écriture trouvée.',
    loading:          'Chargement…',
    postBtn:          'Comptabiliser',
    reverseBtn:       'Annuler',
    deleteBtn:        'Supprimer',
    editBtn:          'Modifier',
    viewBtn:          'Voir',
    cancelBtn:        'Annuler',
    saveBtn:          'Enregistrer brouillon',
    confirmPost:      'Comptabiliser l\'écriture',
    confirmReverse:   'Annuler l\'écriture',
    reversalReason:   'Raison de l\'annulation',
    reasonRequired:   'Une raison est requise',
    entryDate:        'Date',
    description:      'Description',
    sourceType:       'Type de source',
    adjustingHint:    "Faite pour fermer une période (amortissement, charge à payer, correction demandée par le comptable). Le dossier pour votre comptable les présente à part.",
    addLine:          '+ Ajouter une ligne',
    removeLine:       'Suppr.',
    account:          'Compte',
    debit:            'Débit ($)',
    credit:           'Crédit ($)',
    memo:             'Mémo',
    balanceOk:        '✓ Équilibré',
    balanceBad:       '⚠ Déséquilibré',
    errorSave:        'Erreur lors de la sauvegarde',
    ledgerErrors: {
      ERR_ENTRY_NOT_FOUND:              'Écriture introuvable.',
      ERR_ENTRY_HAS_SOURCE:             "Cette écriture appartient à un document (facture, paiement, facture fournisseur, ligne bancaire). Annulez-la depuis ce document.",
      ERR_ENTRY_NOT_DRAFT:              'Seules les écritures en brouillon peuvent être modifiées.',
      ERR_ENTRY_NOT_DRAFT_DELETE:       'Seules les écritures en brouillon peuvent être supprimées.',
      ERR_ENTRY_ALREADY_POSTED:         'Écriture déjà comptabilisée.',
      ERR_ENTRY_REVERSED:               'Écriture annulée - elle ne peut pas être comptabilisée.',
      ERR_ENTRY_NOT_POSTED:             'Seules les écritures comptabilisées peuvent être annulées.',
      ERR_COA_IN_USE:                   'Ce compte a encore un solde ou des factures impayées. Il ne peut pas être archivé.',
      ERR_ENTRY_ALREADY_REVERSED:       'Écriture déjà annulée.',
      ERR_ENTRY_NO_LINES:               'Écriture sans lignes.',
      ERR_ENTRY_UNBALANCED:             (d, c) => `Déséquilibre : débit ${d}¢ ≠ crédit ${c}¢.`,
      ERR_OPENING_BALANCE_EXISTS:       "Solde d'ouverture déjà comptabilisé pour cet emplacement.",
      ERR_PERIOD_CLOSED_POST:           'La période est fermée - rouvrez-la avant de comptabiliser.',
      ERR_FISCAL_YEAR_END_INVALID:      "Cette date de fin d'exercice n'existe pas (vérifiez le jour et le mois).",
      ERR_FISCAL_YEAR_NOT_ENDED:        "Cet exercice n'est pas encore terminé : il peut être fermé après sa dernière journée.",
      ERR_NOT_A_FISCAL_YEAR_END:        "Cette date n'est pas une fin d'exercice selon le réglage de l'entreprise.",
      ERR_FISCAL_YEAR_NOT_CLOSED:       "Cet exercice n'est pas fermé.",
      ERR_PERIOD_CLOSED_REVERSE:        "La période est fermée - rouvrez-la avant d'annuler.",
      ERR_PERIOD_NOT_FOUND:             'Période introuvable.',
      ERR_PERIOD_ALREADY_CLOSED:        'Période déjà fermée.',
      ERR_PERIOD_ALREADY_CLOSED_REOPEN: 'Période déjà fermée - utilisez "Rouvrir" pour la réouvrir.',
      ERR_PERIOD_NOT_CLOSED:            "La période n'est pas fermée.",
      ERR_REOPEN_REASON_REQUIRED:       'Une raison est requise pour rouvrir une période.',
    },

    errorPost:        'Erreur lors de la comptabilisation',
    successPost:      'Écriture comptabilisée',
    successReverse:   'Écriture annulée',
    successDelete:    'Écriture supprimée',
    asOf:             'Au',
    generate:         'Générer',
    accountNum:       'N°',
    accountName:      'Nom',
    colType:          'Type',
    totalDebit:       'Total débit',
    totalCredit:      'Total crédit',
    noData:           'Aucune donnée.',
    periodStatus:     { open: 'Ouvert', review: 'Révision', closed: 'Fermé', reopened: 'Rouvert' },
    closeBtn:         'Fermer la période',
    reopenBtn:        'Rouvrir',
    reopenReason:     'Raison de réouverture',
    closedAt:         'Fermé le',
    periodType:       { month: 'Mensuelle', quarter: 'Trimestrielle', year: 'Annuelle' },
    noPeriods:        'Aucune période créée. Les périodes sont créées automatiquement à la première écriture du mois.',
    prev:             '← Préc.',
    next:             'Suiv. →',
    thisMonth:        'Ce mois',
    lastMonth:        'Mois préc.',
    allEntries:       'Tout',
    disclaimer:       'BalanceIQ produit ces calculs à titre indicatif. La responsabilité de la conformité fiscale incombe au contribuable. Consultez votre comptable avant toute déclaration.',
  },
  en: {
    tabJournal:       'Journal',
    tabBalance:       'Trial Balance',
    tabResults:       'Income Statement',
    tabControl:       'Control Accounts',
    isTitle:          'Income statement',
    isRevenue:        'Revenue',
    isCogs:           'Cost of sales',
    isGross:          'Gross profit',
    isExpenses:       'Expenses',
    isNet:            'Net income',
    isEbitda:         'EBITDA',
    isEbitdaHint:     'Earnings before interest, income taxes, depreciation and amortization: net income, plus what those accounts cost in the period.',
    tabYearEnd:       'Year end',
    isShare:          '% of sales',
    isAmount:         'Amount',
    isAccount:        'Account',
    isNoData:         'No entries in this period.',
    isFrom:           'From',
    isTo:             'to',
    isGenerate:       'Generate',
    isRestricted:     'These are the lines a reviewer looks at first. The deduction and the input tax credit on meals and entertainment are limited to 50% - confirm with your accountant.',
    tabPeriods:       'Periods',
    tabCloses:        'Daily closes',
    tabExport:        'Export',
    ledgerExport:     'Export journal',
    ledgerExportDateFrom: 'From',
    ledgerExportDateTo:   'To',
    ledgerExportFormat:   'Format',
    ledgerExportAcomba:   'Acomba',
    ledgerExportSage50:   'Sage 50',
    ledgerExportQB:       'QuickBooks Desktop (IIF)',
    ledgerExportBtn:      'Download',
    ledgerExportDone:     (n) => `${n} line(s) exported`,
    ledgerExportNone:     'No entries found for this period',
    ledgerExportPro:      'Acomba, Sage 50 and QuickBooks Desktop export is included in the Pro plan.',
    newEntry:         '+ New entry',
    search:           'Search…',
    statusAll:        'All',
    statusDraft:      'Draft',
    statusPosted:     'Posted',
    statusReversed:   'Reversed',
    colDate:          'Date',
    colNumber:        'Entry #',
    colDesc:          'Description',
    colSource:        'Source',
    colStatus:        'Status',
    colDebit:         'Debit',
    colCredit:        'Credit',
    noEntries:        'No entries found.',
    loading:          'Loading…',
    postBtn:          'Post',
    reverseBtn:       'Reverse',
    deleteBtn:        'Delete',
    editBtn:          'Edit',
    viewBtn:          'View',
    cancelBtn:        'Cancel',
    saveBtn:          'Save draft',
    confirmPost:      'Post entry',
    confirmReverse:   'Reverse entry',
    reversalReason:   'Reversal reason',
    reasonRequired:   'A reason is required',
    entryDate:        'Date',
    description:      'Description',
    sourceType:       'Source type',
    adjustingHint:    'Made to close a period (depreciation, an accrual, a correction your accountant asked for). The package for your accountant lists them on their own.',
    addLine:          '+ Add line',
    removeLine:       'Del',
    account:          'Account',
    debit:            'Debit ($)',
    credit:           'Credit ($)',
    memo:             'Memo',
    balanceOk:        '✓ Balanced',
    balanceBad:       '⚠ Imbalanced',
    errorSave:        'Error saving entry',
    ledgerErrors: {
      ERR_ENTRY_NOT_FOUND:              'Entry not found.',
      ERR_ENTRY_HAS_SOURCE:             'This entry belongs to a document (invoice, payment, bill, bank line). Undo it from that document.',
      ERR_ENTRY_NOT_DRAFT:              'Only draft entries can be edited.',
      ERR_ENTRY_NOT_DRAFT_DELETE:       'Only draft entries can be deleted.',
      ERR_ENTRY_ALREADY_POSTED:         'This entry is already posted.',
      ERR_ENTRY_REVERSED:               'This entry was reversed - it cannot be posted.',
      ERR_ENTRY_NOT_POSTED:             'Only posted entries can be reversed.',
      ERR_COA_IN_USE:                   'This account still has a balance or unpaid bills. It cannot be archived.',
      ERR_ENTRY_ALREADY_REVERSED:       'This entry is already reversed.',
      ERR_ENTRY_NO_LINES:               'This entry has no lines.',
      ERR_ENTRY_UNBALANCED:             (d, c) => `Out of balance: debit ${d}c does not equal credit ${c}c.`,
      ERR_OPENING_BALANCE_EXISTS:       'An opening balance is already posted for this location.',
      ERR_PERIOD_CLOSED_POST:           'The period is closed - reopen it before posting.',
      ERR_FISCAL_YEAR_END_INVALID:      'That year-end date does not exist (check the day and the month).',
      ERR_FISCAL_YEAR_NOT_ENDED:        'This fiscal year has not ended yet: it can be closed after its last day.',
      ERR_NOT_A_FISCAL_YEAR_END:        "That date is not a year end under the company's setting.",
      ERR_FISCAL_YEAR_NOT_CLOSED:       'This fiscal year is not closed.',
      ERR_PERIOD_CLOSED_REVERSE:        'The period is closed - reopen it before reversing.',
      ERR_PERIOD_NOT_FOUND:             'Period not found.',
      ERR_PERIOD_ALREADY_CLOSED:        'This period is already closed.',
      ERR_PERIOD_ALREADY_CLOSED_REOPEN: 'This period is already closed - use "Reopen" to reopen it.',
      ERR_PERIOD_NOT_CLOSED:            'This period is not closed.',
      ERR_REOPEN_REASON_REQUIRED:       'A reason is required to reopen a period.',
    },

    errorPost:        'Error posting entry',
    successPost:      'Entry posted',
    successReverse:   'Entry reversed',
    successDelete:    'Entry deleted',
    asOf:             'As of',
    generate:         'Generate',
    accountNum:       '#',
    accountName:      'Account Name',
    colType:          'Type',
    totalDebit:       'Total debit',
    totalCredit:      'Total credit',
    noData:           'No data.',
    periodStatus:     { open: 'Open', review: 'Review', closed: 'Closed', reopened: 'Reopened' },
    closeBtn:         'Close period',
    reopenBtn:        'Reopen',
    reopenReason:     'Reopen reason',
    closedAt:         'Closed on',
    periodType:       { month: 'Monthly', quarter: 'Quarterly', year: 'Annual' },
    noPeriods:        'No periods yet. Periods are created automatically on first entry of each month.',
    prev:             '← Prev.',
    next:             'Next →',
    thisMonth:        'This month',
    lastMonth:        'Last month',
    allEntries:       'All',
    disclaimer:       'BalanceIQ produces these calculations for informational purposes. Tax compliance responsibility rests with the taxpayer. Consult your accountant before filing.',
  },
};

// ── EntryFormModal ─────────────────────────────────────────────────────────────

function EntryFormModal({ lang, accounts, editEntry, onClose, onSaved }) {
  const t = UI[lang];
  const [entryDate, setEntryDate] = useState(editEntry?.entry_date || todayStr());
  const [description, setDescription] = useState(editEntry?.description || '');
  const [sourceType, setSourceType] = useState(editEntry?.source_type || 'manual');
  const [adjusting, setAdjusting] = useState(editEntry?.entry_kind === ADJUSTING_KIND);
  const [lines, setLines] = useState(() => {
    if (editEntry?.lines?.length) {
      return editEntry.lines.map(l => ({
        account_id: l.account_id,
        debit: l.debit_cents ? (l.debit_cents / 100).toFixed(2) : '',
        credit: l.credit_cents ? (l.credit_cents / 100).toFixed(2) : '',
        memo: l.memo || '',
      }));
    }
    return [
      { account_id: '', debit: '', credit: '', memo: '' },
      { account_id: '', debit: '', credit: '', memo: '' },
    ];
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const totalDebit  = lines.reduce((s, l) => s + (parseFloat(l.debit)  || 0), 0);
  const totalCredit = lines.reduce((s, l) => s + (parseFloat(l.credit) || 0), 0);
  const balanced = Math.abs(totalDebit - totalCredit) < 0.005 && totalDebit > 0;

  const accountById = useMemo(() => {
    const m = {};
    for (const a of accounts) m[a.id] = a;
    return m;
  }, [accounts]);

  function updateLine(i, field, val) {
    setLines(prev => prev.map((l, idx) => idx === i ? { ...l, [field]: val } : l));
  }

  function addLine() {
    setLines(prev => [...prev, { account_id: '', debit: '', credit: '', memo: '' }]);
  }

  function removeLine(i) {
    setLines(prev => prev.filter((_, idx) => idx !== i));
  }

  async function handleSave() {
    setSaving(true);
    setError('');
    try {
      const lineData = lines
        .filter(l => l.account_id)
        .map(l => ({
          account_id:   parseInt(l.account_id, 10),
          debit_cents:  Math.round((parseFloat(l.debit)  || 0) * 100),
          credit_cents: Math.round((parseFloat(l.credit) || 0) * 100),
          memo:         l.memo || null,
        }));

      const data = { entry_date: entryDate, description, source_type: sourceType, lines: lineData, entry_kind: adjusting ? ADJUSTING_KIND : ENTRY_KINDS[0] };
      let result;
      if (editEntry?.id) {
        await window.api.ledger.entry.update(editEntry.id, data);
        result = { entryId: editEntry.id };
      } else {
        result = await window.api.ledger.entry.draft(data);
      }
      onSaved(result);
    } catch (e) {
      setError(tLedgerErr(e, t));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1200, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: '#1a1d2e', border: '1px solid #2d3148', borderRadius: 12, width: '90%', maxWidth: 820, maxHeight: '90vh', overflow: 'auto', padding: 28 }}>
        <h3 style={{ margin: '0 0 20px', color: '#f1f5f9', fontSize: 17 }}>
          {editEntry?.id ? t.editBtn : t.newEntry}
        </h3>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12, marginBottom: 16 }}>
          <div>
            <label style={labelStyle}>{t.entryDate}</label>
            <input type="date" value={entryDate} onChange={e => setEntryDate(e.target.value)} style={inputStyle} />
          </div>
          <div>
            <label style={labelStyle}>{t.sourceType}</label>
            <select value={sourceType} onChange={e => setSourceType(e.target.value)} style={inputStyle}>
              {Object.entries(SOURCE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>{v[lang]}</option>
              ))}
            </select>
          </div>
          <div>
            <label style={labelStyle}>{t.description}</label>
            <input value={description} onChange={e => setDescription(e.target.value)} style={inputStyle} placeholder="…" />
          </div>
        </div>

        <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 16, cursor: 'pointer' }}>
          <input type="checkbox" checked={adjusting} onChange={e => setAdjusting(e.target.checked)} style={{ marginTop: 2 }} />
          <span>
            <span style={{ color: '#e2e8f0', fontSize: 13, fontWeight: 600 }}>{ENTRY_KIND_LABELS[ADJUSTING_KIND][lang === 'en' ? 'en' : 'fr']}</span>
            <span style={{ display: 'block', color: '#94a3b8', fontSize: 11.5, lineHeight: 1.45 }}>{t.adjustingHint}</span>
          </span>
        </label>

        {/* Lines table */}
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, marginBottom: 8 }}>
          <thead>
            <tr style={{ color: '#94a3b8', borderBottom: '1px solid #2d3148' }}>
              <th style={{ textAlign: 'left', padding: '6px 4px', width: '35%' }}>{t.account}</th>
              <th style={{ textAlign: 'right', padding: '6px 4px', width: '15%' }}>{t.debit}</th>
              <th style={{ textAlign: 'right', padding: '6px 4px', width: '15%' }}>{t.credit}</th>
              <th style={{ textAlign: 'left', padding: '6px 4px' }}>{t.memo}</th>
              <th style={{ width: 40 }} />
            </tr>
          </thead>
          <tbody>
            {lines.map((line, i) => (
              <tr key={i}>
                <td style={{ padding: '4px 4px' }}>
                  <select value={line.account_id} onChange={e => updateLine(i, 'account_id', e.target.value)} style={{ ...inputStyle, margin: 0 }}>
                    <option value="">- {t.account} -</option>
                    {accounts.filter(a => !a.is_archived).map(a => (
                      <option key={a.id} value={a.id}>{a.account_number} {coaLabel(a, lang)}</option>
                    ))}
                  </select>
                </td>
                <td style={{ padding: '4px 4px' }}>
                  <input type="number" step="0.01" min="0" value={line.debit} onChange={e => updateLine(i, 'debit', e.target.value)}
                    style={{ ...inputStyle, margin: 0, textAlign: 'right' }} placeholder="0.00" />
                </td>
                <td style={{ padding: '4px 4px' }}>
                  <input type="number" step="0.01" min="0" value={line.credit} onChange={e => updateLine(i, 'credit', e.target.value)}
                    style={{ ...inputStyle, margin: 0, textAlign: 'right' }} placeholder="0.00" />
                </td>
                <td style={{ padding: '4px 4px' }}>
                  <input value={line.memo} onChange={e => updateLine(i, 'memo', e.target.value)}
                    style={{ ...inputStyle, margin: 0 }} placeholder="…" />
                </td>
                <td style={{ padding: '4px 4px', textAlign: 'center' }}>
                  {lines.length > 2 && (
                    <button onClick={() => removeLine(i)} style={btnDangerSm}>{t.removeLine}</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr style={{ borderTop: '1px solid #2d3148', color: balanced ? '#86efac' : '#fbbf24' }}>
              <td style={{ padding: '8px 4px', color: '#94a3b8' }}>
                <button onClick={addLine} style={btnGhost}>{t.addLine}</button>
              </td>
              <td style={{ padding: '8px 4px', textAlign: 'right', fontWeight: 600 }}>
                {totalDebit.toFixed(2)}
              </td>
              <td style={{ padding: '8px 4px', textAlign: 'right', fontWeight: 600 }}>
                {totalCredit.toFixed(2)}
              </td>
              <td colSpan={2} style={{ padding: '8px 4px', fontSize: 12 }}>
                {balanced ? t.balanceOk : t.balanceBad}
              </td>
            </tr>
          </tfoot>
        </table>

        {error && <p style={{ color: '#fca5a5', fontSize: 13, margin: '8px 0' }}>{error}</p>}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <button onClick={onClose} style={btnSecondary}>{t.cancelBtn}</button>
          <button onClick={handleSave} disabled={saving} style={btnPrimary}>
            {saving ? '…' : t.saveBtn}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── ReverseModal ───────────────────────────────────────────────────────────────

function ReverseModal({ lang, entry, onClose, onDone }) {
  const t = UI[lang];
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function handleReverse() {
    if (!reason.trim()) { setError(t.reasonRequired); return; }
    setSaving(true);
    setError('');
    try {
      await window.api.ledger.entry.reverse(entry.id, reason.trim());
      onDone(t.successReverse);
    } catch (e) {
      setError(tLedgerErr(e, t));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1300, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: '#1a1d2e', border: '1px solid #2d3148', borderRadius: 12, width: 480, padding: 28 }}>
        <h3 style={{ margin: '0 0 16px', color: '#f1f5f9' }}>{t.confirmReverse}</h3>
        <p style={{ color: '#94a3b8', fontSize: 14, marginBottom: 16 }}>{entry.entry_number} - {entry.description}</p>
        <label style={labelStyle}>{t.reversalReason} *</label>
        <textarea value={reason} onChange={e => setReason(e.target.value)}
          rows={3} style={{ ...inputStyle, width: '100%', boxSizing: 'border-box', resize: 'vertical' }} />
        {error && <p style={{ color: '#fca5a5', fontSize: 13, margin: '8px 0' }}>{error}</p>}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <button onClick={onClose} style={btnSecondary}>{t.cancelBtn}</button>
          <button onClick={handleReverse} disabled={saving} style={{ ...btnPrimary, background: '#dc2626' }}>
            {saving ? '…' : t.reverseBtn}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── EntryDetailModal ───────────────────────────────────────────────────────────

function EntryDetailModal({ lang, entry, onClose }) {
  const t = UI[lang];
  if (!entry) return null;
  const statusCfg = STATUS_STYLE[entry.status] || STATUS_STYLE.draft;
  const totalDebit  = (entry.lines || []).reduce((s, l) => s + l.debit_cents, 0);
  const totalCredit = (entry.lines || []).reduce((s, l) => s + l.credit_cents, 0);

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1200, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: '#1a1d2e', border: '1px solid #2d3148', borderRadius: 12, width: '90%', maxWidth: 700, maxHeight: '85vh', overflow: 'auto', padding: 28 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16 }}>
          <div>
            <h3 style={{ margin: 0, color: '#f1f5f9', fontSize: 16 }}>{entry.entry_number}</h3>
            <p style={{ margin: '4px 0 0', color: '#94a3b8', fontSize: 13 }}>{fmtDate(entry.entry_date)} - {entry.description || '-'}</p>
          </div>
          <span style={{ background: statusCfg.bg, color: statusCfg.color, padding: '3px 10px', borderRadius: 20, fontSize: 12 }}>
            {statusCfg.label[lang]}
          </span>
        </div>

        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ color: '#94a3b8', borderBottom: '1px solid #2d3148' }}>
              <th style={{ textAlign: 'left', padding: '6px 4px' }}>{t.account}</th>
              <th style={{ textAlign: 'right', padding: '6px 4px' }}>{t.debit}</th>
              <th style={{ textAlign: 'right', padding: '6px 4px' }}>{t.credit}</th>
              <th style={{ textAlign: 'left', padding: '6px 4px' }}>{t.memo}</th>
            </tr>
          </thead>
          <tbody>
            {(entry.lines || []).map((l, i) => (
              <tr key={i} style={{ borderBottom: '1px solid #1e293b' }}>
                <td style={{ padding: '7px 4px', color: '#e2e8f0' }}>
                  {l.account_number} {coaLabel(l, lang)}
                </td>
                <td style={{ padding: '7px 4px', textAlign: 'right', color: '#86efac' }}>
                  {l.debit_cents ? fmtCents(l.debit_cents) : ''}
                </td>
                <td style={{ padding: '7px 4px', textAlign: 'right', color: '#93c5fd' }}>
                  {l.credit_cents ? fmtCents(l.credit_cents) : ''}
                </td>
                <td style={{ padding: '7px 4px', color: '#64748b' }}>{l.memo || ''}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr style={{ borderTop: '1px solid #2d3148', fontWeight: 600 }}>
              <td style={{ padding: '8px 4px', color: '#94a3b8' }}>Total</td>
              <td style={{ padding: '8px 4px', textAlign: 'right', color: '#86efac' }}>{fmtCents(totalDebit)}</td>
              <td style={{ padding: '8px 4px', textAlign: 'right', color: '#93c5fd' }}>{fmtCents(totalCredit)}</td>
              <td />
            </tr>
          </tfoot>
        </table>

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
          <button onClick={onClose} style={btnSecondary}>{t.cancelBtn}</button>
        </div>
      </div>
    </div>
  );
}

// ── JournalTab ────────────────────────────────────────────────────────────────

function JournalTab({ lang, accounts }) {
  const t = UI[lang];
  const [entries, setEntries] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [offset, setOffset] = useState(0);
  const [toast, setToast] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editEntry, setEditEntry] = useState(null);
  const [viewEntry, setViewEntry] = useState(null);
  const [reverseEntry, setReverseEntry] = useState(null);
  const LIMIT = 50;

  const load = useCallback(async (newOffset = 0) => {
    setLoading(true);
    try {
      const opts = { limit: LIMIT, offset: newOffset };
      if (statusFilter) opts.status = statusFilter;
      if (dateFrom) opts.dateFrom = dateFrom;
      if (dateTo) opts.dateTo = dateTo;
      const res = await window.api.ledger.entry.list(opts);
      setEntries(res.entries || []);
      setTotal(res.total || 0);
      setOffset(newOffset);
    } catch (_) {}
    setLoading(false);
  }, [statusFilter, dateFrom, dateTo]);

  useEffect(() => { load(0); }, [load]);

  function showToast(msg) {
    setToast(msg);
    setTimeout(() => setToast(''), 3000);
  }

  async function handlePost(entry) {
    try {
      await window.api.ledger.entry.post(entry.id);
      showToast(t.successPost);
      load(offset);
    } catch (e) {
      showToast(tLedgerErr(e, t));
    }
  }

  async function handleDelete(entry) {
    try {
      await window.api.ledger.entry.delete(entry.id);
      showToast(t.successDelete);
      load(offset);
    } catch (e) {
      showToast(tLedgerErr(e, t));
    }
  }

  async function handleView(entry) {
    const full = await window.api.ledger.entry.get(entry.id);
    setViewEntry(full);
  }

  async function handleEdit(entry) {
    const full = await window.api.ledger.entry.get(entry.id);
    setEditEntry(full);
    setShowForm(true);
  }

  return (
    <div>
      {/* Filters */}
      <div style={{ display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        <button onClick={() => { setEditEntry(null); setShowForm(true); }} style={btnPrimary}>{t.newEntry}</button>
        <div style={{ display: 'flex', gap: 6 }}>
          {[['', t.statusAll], ['draft', t.statusDraft], ['posted', t.statusPosted], ['reversed', t.statusReversed]].map(([v, label]) => (
            <button key={v} onClick={() => setStatusFilter(v)}
              style={{ ...btnFilter, ...(statusFilter === v ? btnFilterActive : {}) }}>{label}</button>
          ))}
        </div>
        {/* Quick date range presets */}
        {[
          [t.allEntries,  () => { setDateFrom(''); setDateTo(''); }],
          [t.thisMonth,   () => {
            const n = new Date();
            const y = n.getFullYear(), m = n.getMonth() + 1;
            setDateFrom(`${y}-${String(m).padStart(2,'0')}-01`);
            setDateTo(`${y}-${String(m).padStart(2,'0')}-${String(endOfMonth(y,m)).padStart(2,'0')}`);
          }],
          [t.lastMonth,   () => {
            const n = new Date(); n.setDate(1); n.setMonth(n.getMonth() - 1);
            const y = n.getFullYear(), m = n.getMonth() + 1;
            setDateFrom(`${y}-${String(m).padStart(2,'0')}-01`);
            setDateTo(`${y}-${String(m).padStart(2,'0')}-${String(endOfMonth(y,m)).padStart(2,'0')}`);
          }],
        ].map(([label, fn]) => (
          <button key={label} onClick={fn} style={{ ...btnFilter, fontSize: 11, padding: '4px 10px' }}>{label}</button>
        ))}
        <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} style={{ ...inputStyle, width: 140, margin: 0 }} />
        <span style={{ color: '#64748b' }}>–</span>
        <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} style={{ ...inputStyle, width: 140, margin: 0 }} />
      </div>

      {loading && <p style={{ color: '#94a3b8', fontSize: 13 }}>{t.loading}</p>}

      {!loading && entries.length === 0 && <p style={{ color: '#64748b', fontSize: 13 }}>{t.noEntries}</p>}

      {!loading && entries.length > 0 && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ color: '#94a3b8', borderBottom: '1px solid #2d3148' }}>
              <th style={{ textAlign: 'left', padding: '8px 6px' }}>{t.colDate}</th>
              <th style={{ textAlign: 'left', padding: '8px 6px' }}>{t.colNumber}</th>
              <th style={{ textAlign: 'left', padding: '8px 6px' }}>{t.colDesc}</th>
              <th style={{ textAlign: 'left', padding: '8px 6px' }}>{t.colSource}</th>
              <th style={{ textAlign: 'center', padding: '8px 6px' }}>{t.colStatus}</th>
              <th style={{ textAlign: 'right', padding: '8px 6px' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {entries.map(entry => {
              const sc = STATUS_STYLE[entry.status] || STATUS_STYLE.draft;
              return (
                <tr key={entry.id} style={{ borderBottom: '1px solid #1a1d2e' }}
                  onMouseEnter={e => e.currentTarget.style.background = '#1e2235'}
                  onMouseLeave={e => e.currentTarget.style.background = ''}>
                  <td style={{ padding: '9px 6px', color: '#94a3b8' }}>{fmtDate(entry.entry_date)}</td>
                  <td style={{ padding: '9px 6px', color: '#e2e8f0', fontFamily: 'monospace' }}>{entry.entry_number}</td>
                  <td style={{ padding: '9px 6px', color: '#cbd5e1', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {entry.description || '-'}
                  </td>
                  <td style={{ padding: '9px 6px', color: '#64748b' }}>
                    {sourceLabel(entry.source_type, lang)}
                    {entry.entry_kind === ADJUSTING_KIND && (
                      <span style={{ display: 'block', color: '#a78bfa', fontSize: 11 }}>{ENTRY_KIND_LABELS[ADJUSTING_KIND][lang === 'en' ? 'en' : 'fr']}</span>
                    )}
                  </td>
                  <td style={{ padding: '9px 6px', textAlign: 'center' }}>
                    <span style={{ background: sc.bg, color: sc.color, padding: '2px 8px', borderRadius: 12, fontSize: 11 }}>
                      {sc.label[lang]}
                    </span>
                  </td>
                  <td style={{ padding: '9px 6px', textAlign: 'right' }}>
                    <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>
                      <button onClick={() => handleView(entry)} style={btnActionSm}>{t.viewBtn}</button>
                      {entry.status === 'draft' && <>
                        <button onClick={() => handleEdit(entry)} style={btnActionSm}>{t.editBtn}</button>
                        <button onClick={() => handlePost(entry)} style={{ ...btnActionSm, color: '#86efac' }}>{t.postBtn}</button>
                        <button onClick={() => handleDelete(entry)} style={{ ...btnActionSm, color: '#fca5a5' }}>{t.deleteBtn}</button>
                      </>}
                      {entry.status === 'posted' && reversibleInJournal(entry) && (
                        <button onClick={() => setReverseEntry(entry)} style={{ ...btnActionSm, color: '#fbbf24' }}>{t.reverseBtn}</button>
                      )}
                      {entry.status === 'posted' && !reversibleInJournal(entry) && !entry.reverses_entry_id && (
                        <span title={sourceUndoHint(entry.source_type, lang)} style={{ color: '#64748b', fontSize: 11, alignSelf: 'center' }}>{sourceUndoHint(entry.source_type, lang)}</span>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {/* Pagination */}
      {total > LIMIT && (
        <div style={{ display: 'flex', gap: 8, marginTop: 12, justifyContent: 'center' }}>
          {offset > 0 && <button onClick={() => load(offset - LIMIT)} style={btnSecondary}>{t.prev}</button>}
          <span style={{ color: '#94a3b8', fontSize: 13, alignSelf: 'center' }}>{offset + 1}–{Math.min(offset + LIMIT, total)} / {total}</span>
          {offset + LIMIT < total && <button onClick={() => load(offset + LIMIT)} style={btnSecondary}>{t.next}</button>}
        </div>
      )}

      {toast && (
        <div style={{ position: 'fixed', bottom: 24, right: 24, background: '#1e293b', border: '1px solid #334155', borderRadius: 8, padding: '10px 18px', color: '#f1f5f9', fontSize: 14, zIndex: 2000 }}>
          {toast}
        </div>
      )}

      {showForm && (
        <EntryFormModal lang={lang} accounts={accounts} editEntry={editEntry}
          onClose={() => { setShowForm(false); setEditEntry(null); }}
          onSaved={() => { setShowForm(false); setEditEntry(null); load(offset); }} />
      )}

      {viewEntry && (
        <EntryDetailModal lang={lang} entry={viewEntry} onClose={() => setViewEntry(null)} />
      )}

      {reverseEntry && (
        <ReverseModal lang={lang} entry={reverseEntry}
          onClose={() => setReverseEntry(null)}
          onDone={(msg) => { setReverseEntry(null); showToast(msg); load(offset); }} />
      )}
    </div>
  );
}

// ── TrialBalanceTab ────────────────────────────────────────────────────────────

// ── INCOME STATEMENT ─────────────────────────────────────────────────────────
// The trial balance says the ledger adds up. This says where the money went,
// which is the question an owner asks and the statement an accountant returns.
// Every expense is shown as a share of sales as well as a dollar figure, because
// "meals are 4% of sales" is a sentence both an owner and a reviewer understand.
function IncomeStatementTab({ lang }) {
  const t = UI[lang];
  const [start, setStart] = useState(`${new Date().getFullYear()}-01-01`);
  const [end, setEnd]     = useState(todayStr());
  const [data, setData]   = useState(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (!window.api?.ledger?.incomeStatement) return;
    setLoading(true);
    try { setData(await window.api.ledger.incomeStatement(start, end, {})); }
    catch (_) { setData(null); }
    finally { setLoading(false); }
  }, [start, end]);

  // Generating on arrival and on any change of dates: making the user press a
  // button to see a report they already asked for by opening the tab is friction
  // for nothing.
  useEffect(() => { load(); }, [load]);

  const money = (c) => (c / 100).toLocaleString(lang === 'en' ? 'en-CA' : 'fr-CA',
    { style: 'currency', currency: 'CAD' });
  const share = (p) => p == null ? '-' : `${p.toFixed(1)} %`;
  const name  = (l) => lang === 'en' ? (l.nameEn || l.nameFr) : (l.nameFr || l.nameEn);

  // The accounts a reviewer tests first, called out where they sit.
  const WATCHED = ['6810', '6820', '6800'];

  const inputS = {
    background: '#161822', border: '1px solid #2d3148', borderRadius: 5,
    color: '#e2e8f0', fontSize: 13, padding: '5px 8px', outline: 'none',
  };
  const th = { textAlign: 'left', fontSize: 11, color: '#64748b', fontWeight: 600, padding: '6px 8px', textTransform: 'uppercase', letterSpacing: '.4px' };
  const td = { padding: '5px 8px', fontSize: 13, color: '#cbd5e1', borderBottom: '1px solid #1e2131' };
  const num = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };

  const section = (label, rows, totalCents) => rows.length === 0 ? null : (
    <>
      <tr><td colSpan={3} style={{ ...td, paddingTop: 16, color: '#f97316', fontWeight: 700, fontSize: 12, textTransform: 'uppercase', letterSpacing: '.5px', borderBottom: '1px solid #2d3148' }}>{label}</td></tr>
      {rows.map(l => {
        const watched = WATCHED.includes(l.accountNumber);
        return (
          <tr key={l.accountId}>
            <td style={{ ...td, color: watched ? '#fbbf24' : '#cbd5e1' }}>
              <span style={{ color: '#64748b', marginRight: 8, fontVariantNumeric: 'tabular-nums' }}>{l.accountNumber}</span>
              {name(l)}
            </td>
            <td style={num}>{money(l.amountCents)}</td>
            <td style={{ ...num, color: '#64748b' }}>{share(l.pctOfRevenue)}</td>
          </tr>
        );
      })}
      <tr>
        <td style={{ ...td, fontWeight: 700, color: '#e2e8f0' }}>{label}</td>
        <td style={{ ...num, fontWeight: 700, color: '#e2e8f0' }}>{money(totalCents)}</td>
        <td style={{ ...num, fontWeight: 700, color: '#64748b' }}>
          {share(data.revenueCents > 0 ? (totalCents / data.revenueCents) * 100 : null)}
        </td>
      </tr>
    </>
  );

  const totalRow = (label, cents, pct, strong) => (
    <tr>
      <td style={{ ...td, fontWeight: 700, fontSize: strong ? 14 : 13, color: strong ? '#f97316' : '#e2e8f0', borderTop: '2px solid #2d3148' }}>{label}</td>
      <td style={{ ...num, fontWeight: 700, fontSize: strong ? 14 : 13, color: cents < 0 ? '#ef4444' : (strong ? '#22c55e' : '#e2e8f0'), borderTop: '2px solid #2d3148' }}>{money(cents)}</td>
      <td style={{ ...num, fontWeight: 700, color: '#64748b', borderTop: '2px solid #2d3148' }}>{share(pct)}</td>
    </tr>
  );

  const byType = (ty) => (data?.lines || []).filter(l => l.type === ty);
  const showsWatched = (data?.lines || []).some(l => WATCHED.includes(l.accountNumber));

  return (
    <div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 18, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, color: '#94a3b8' }}>{t.isFrom}</span>
        <input type="date" value={start} onChange={e => setStart(e.target.value)} style={inputS} />
        <span style={{ fontSize: 13, color: '#94a3b8' }}>{t.isTo}</span>
        <input type="date" value={end} onChange={e => setEnd(e.target.value)} style={inputS} />
        <button onClick={load} disabled={loading} style={{
          padding: '5px 14px', borderRadius: 5, border: '1px solid #2d3148',
          background: '#1e2131', color: '#e2e8f0', fontSize: 12, fontWeight: 600,
          cursor: loading ? 'default' : 'pointer', opacity: loading ? 0.5 : 1,
        }}>{t.isGenerate}</button>
      </div>

      {!data || data.lines.length === 0 ? (
        <div style={{ color: '#64748b', fontSize: 13, padding: '20px 0' }}>{t.isNoData}</div>
      ) : (
        <>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}>{t.isAccount}</th>
              <th style={{ ...th, textAlign: 'right' }}>{t.isAmount}</th>
              <th style={{ ...th, textAlign: 'right' }}>{t.isShare}</th>
            </tr></thead>
            <tbody>
              {section(t.isRevenue, byType('revenue'), data.revenueCents)}
              {section(t.isCogs, byType('cogs'), data.cogsCents)}
              {byType('cogs').length > 0 && totalRow(t.isGross, data.grossProfitCents, data.grossMarginPct, false)}
              {section(t.isExpenses, byType('expense'), data.expenseCents)}
              {totalRow(t.isNet, data.netIncomeCents, data.netMarginPct, true)}
              {data.ebitdaCents != null && totalRow(t.isEbitda, data.ebitdaCents, data.ebitdaMarginPct, false)}
              {data.ebitdaCents != null && (
                <tr><td colSpan={3} style={{ ...td, fontSize: 11, color: '#64748b', borderBottom: 'none' }}>
                  {t.isEbitdaHint} ({money(data.interestCents)} + {money(data.incomeTaxCents)} + {money(data.depreciationCents)})
                </td></tr>
              )}
            </tbody>
          </table>
          {showsWatched && (
            <div style={{ marginTop: 16, fontSize: 11.5, color: '#a1791f', background: 'rgba(251,191,36,0.07)', border: '1px solid rgba(251,191,36,0.2)', borderRadius: 6, padding: '8px 11px', lineHeight: 1.5 }}>
              {t.isRestricted}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function TrialBalanceTab({ lang }) {
  const t = UI[lang];
  // Default to previous month - last fully-closed period is more useful than mid-current-month
  const prevMonth = new Date(); prevMonth.setDate(1); prevMonth.setMonth(prevMonth.getMonth() - 1);
  const [selYear,  setSelYear]  = useState(prevMonth.getFullYear());
  const [selMonth, setSelMonth] = useState(prevMonth.getMonth() + 1);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [generated, setGenerated] = useState(false);

  const asOf = `${selYear}-${String(selMonth).padStart(2,'0')}-${String(endOfMonth(selYear, selMonth)).padStart(2,'0')}`;

  function shiftMonth(delta) {
    let m = selMonth + delta;
    let y = selYear;
    if (m > 12) { m = 1; y++; }
    if (m < 1)  { m = 12; y--; }
    setSelMonth(m); setSelYear(y);
  }

  const generate = React.useCallback(async () => {
    setLoading(true);
    try {
      const data = await window.api.ledger.trialBalance(asOf);
      setRows(data || []);
      setGenerated(true);
    } catch (_) {}
    setLoading(false);
  }, [asOf]);

  // Load on open and whenever the period changes. Requiring a click meant the
  // panel could sit showing figures from before a repair or a new entry, with
  // nothing to indicate they were stale.
  React.useEffect(() => { generate(); }, [generate]);

  const totalDebit  = rows.reduce((s, r) => s + (r.total_debit_cents || 0), 0);
  const totalCredit = rows.reduce((s, r) => s + (r.total_credit_cents || 0), 0);
  const balanced = totalDebit === totalCredit;

  const TYPE_ORDER = ['asset', 'liability', 'equity', 'revenue', 'cogs', 'expense'];
  const TYPE_LABELS = {
    asset:     { fr: 'Actifs',           en: 'Assets' },
    liability: { fr: 'Passifs',          en: 'Liabilities' },
    equity:    { fr: 'Capitaux propres', en: 'Equity' },
    revenue:   { fr: 'Revenus',          en: 'Revenue' },
    cogs:      { fr: 'Coût des ventes',  en: 'COGS' },
    expense:   { fr: 'Frais',            en: 'Expenses' },
  };

  const byType = useMemo(() => {
    const m = {};
    for (const r of rows) {
      if (!m[r.type]) m[r.type] = [];
      m[r.type].push(r);
    }
    return m;
  }, [rows]);

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ color: '#94a3b8', fontSize: 14 }}>{t.asOf}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 0, border: '1px solid #334155', borderRadius: 8, overflow: 'hidden' }}>
            <button onClick={() => shiftMonth(-1)} style={{ background: '#1e293b', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '6px 12px', fontSize: 16, lineHeight: 1 }}>‹</button>
            <span style={{ background: '#1e293b', color: '#f1f5f9', fontSize: 13, fontWeight: 600, padding: '6px 14px', minWidth: 150, textAlign: 'center', userSelect: 'none' }}>
              {monthLabel(selYear, selMonth, lang)}
            </span>
            <button onClick={() => shiftMonth(1)} style={{ background: '#1e293b', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '6px 12px', fontSize: 16, lineHeight: 1 }}>›</button>
          </div>
          <button onClick={generate} disabled={loading} style={btnPrimary}>{loading ? '…' : t.generate}</button>
        </div>
        <p style={{ margin: '6px 0 0', fontSize: 11, color: '#475569' }}>
          {lang === 'fr'
            ? `Soldes cumulatifs de tous les comptes au ${asOf} (depuis l'ouverture des livres)`
            : `Cumulative balances of all accounts as of ${asOf} (since books opened)`}
        </p>
      </div>

      {generated && rows.length === 0 && <p style={{ color: '#64748b', fontSize: 13 }}>{t.noData}</p>}

      {generated && rows.length > 0 && (
        <>
          <p style={{ fontSize: 12, color: '#64748b', margin: '0 0 12px', fontStyle: 'italic' }}>{t.disclaimer}</p>
          {TYPE_ORDER.filter(type => byType[type]?.length).map(type => (
            <div key={type} style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: 1, padding: '4px 0', borderBottom: '1px solid #2d3148', marginBottom: 4 }}>
                {TYPE_LABELS[type][lang]}
              </div>
              {byType[type].map(r => (
                <div key={r.account_id} style={{ display: 'grid', gridTemplateColumns: '80px 1fr 120px 120px', gap: 8, padding: '5px 4px', alignItems: 'center' }}
                  onMouseEnter={e => e.currentTarget.style.background = '#1e2235'}
                  onMouseLeave={e => e.currentTarget.style.background = ''}>
                  <span style={{ color: '#64748b', fontFamily: 'monospace', fontSize: 13 }}>{r.account_number}</span>
                  <span style={{ color: '#cbd5e1', fontSize: 13 }}>{coaLabel(r, lang)}</span>
                  <span style={{ color: '#86efac', textAlign: 'right', fontFamily: 'monospace', fontSize: 13 }}>
                    {r.total_debit_cents ? fmtCents(r.total_debit_cents) : ''}
                  </span>
                  <span style={{ color: '#93c5fd', textAlign: 'right', fontFamily: 'monospace', fontSize: 13 }}>
                    {r.total_credit_cents ? fmtCents(r.total_credit_cents) : ''}
                  </span>
                </div>
              ))}
            </div>
          ))}

          {/* Totals */}
          <div style={{ borderTop: '2px solid #2d3148', paddingTop: 10, display: 'grid', gridTemplateColumns: '80px 1fr 120px 120px', gap: 8 }}>
            <span />
            <span style={{ color: '#94a3b8', fontWeight: 700, fontSize: 13 }}>Total</span>
            <span style={{ color: balanced ? '#86efac' : '#fbbf24', textAlign: 'right', fontFamily: 'monospace', fontWeight: 700, fontSize: 13 }}>
              {fmtCents(totalDebit)}
            </span>
            <span style={{ color: balanced ? '#93c5fd' : '#fbbf24', textAlign: 'right', fontFamily: 'monospace', fontWeight: 700, fontSize: 13 }}>
              {fmtCents(totalCredit)}
            </span>
          </div>
          {!balanced && (
            <p style={{ color: '#fbbf24', fontSize: 13, marginTop: 8 }}>
              ⚠ {lang === 'fr' ? 'Déséquilibre détecté' : 'Imbalance detected'}: {fmtCents(Math.abs(totalDebit - totalCredit))}
            </p>
          )}
        </>
      )}
    </div>
  );
}

// ── PeriodsTab ────────────────────────────────────────────────────────────────

function PeriodsTab({ lang }) {
  const t = UI[lang];
  const [periods, setPeriods] = useState([]);
  const [loading, setLoading] = useState(true);
  const [reopenId, setReopenId] = useState(null);
  const [reopenReason, setReopenReason] = useState('');
  const [toast, setToast] = useState('');
  const [error, setError] = useState('');

  async function load() {
    setLoading(true);
    try {
      const data = await window.api.period.list({});
      setPeriods((data || []).sort((a, b) => b.start_date.localeCompare(a.start_date)));
    } catch (_) {}
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  function showToast(msg) {
    setToast(msg);
    setTimeout(() => setToast(''), 3000);
  }

  async function handleClose(periodId) {
    try {
      const res = await window.api.period.close(periodId);
      if (!res.success) {
        setError((res.blockers || []).join('\n'));
        return;
      }
      showToast(lang === 'fr' ? 'Période fermée' : 'Period closed');
      load();
    } catch (e) {
      setError(tLedgerErr(e, t));
    }
  }

  async function handleReopen() {
    if (!reopenReason.trim()) { setError(t.reasonRequired); return; }
    try {
      await window.api.period.reopen(reopenId, reopenReason.trim());
      setReopenId(null);
      setReopenReason('');
      showToast(lang === 'fr' ? 'Période rouverte' : 'Period reopened');
      load();
    } catch (e) {
      setError(tLedgerErr(e, t));
    }
  }

  const STATUS_COLORS = { open: '#86efac', review: '#fbbf24', closed: '#94a3b8', reopened: '#c4b5fd' };

  return (
    <div>
      {loading && <p style={{ color: '#94a3b8', fontSize: 13 }}>{t.loading}</p>}
      {!loading && periods.length === 0 && <p style={{ color: '#64748b', fontSize: 13 }}>{t.noPeriods}</p>}

      {!loading && periods.map(p => (
        <div key={p.id} style={{ display: 'flex', gap: 12, alignItems: 'center', padding: '10px 0', borderBottom: '1px solid #1e293b' }}>
          <span style={{ color: STATUS_COLORS[p.status] || '#94a3b8', fontSize: 11, width: 70, textAlign: 'center', background: '#1e293b', borderRadius: 12, padding: '2px 6px' }}>
            {t.periodStatus[p.status] || p.status}
          </span>
          <span style={{ color: '#94a3b8', fontSize: 12, width: 80 }}>{t.periodType[p.period_type] || p.period_type}</span>
          <span style={{ color: '#cbd5e1', fontSize: 14, flex: 1 }}>{fmtDate(p.start_date)} – {fmtDate(p.end_date)}</span>
          {p.closed_at && (
            <span style={{ color: '#64748b', fontSize: 12 }}>{t.closedAt} {fmtDate(p.closed_at)}</span>
          )}
          {p.status === 'open' || p.status === 'reopened' ? (
            <button onClick={() => handleClose(p.id)} style={{ ...btnSecondary, fontSize: 12 }}>{t.closeBtn}</button>
          ) : p.status === 'closed' ? (
            <button onClick={() => { setReopenId(p.id); setReopenReason(''); setError(''); }}
              style={{ ...btnSecondary, fontSize: 12, color: '#fbbf24' }}>{t.reopenBtn}</button>
          ) : null}
        </div>
      ))}

      {/* Reopen modal */}
      {reopenId && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1300, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#1a1d2e', border: '1px solid #2d3148', borderRadius: 12, width: 420, padding: 28 }}>
            <h3 style={{ margin: '0 0 12px', color: '#f1f5f9' }}>{t.reopenBtn}</h3>
            <label style={labelStyle}>{t.reopenReason} *</label>
            <textarea value={reopenReason} onChange={e => setReopenReason(e.target.value)}
              rows={3} style={{ ...inputStyle, width: '100%', boxSizing: 'border-box', resize: 'vertical' }} />
            {error && <p style={{ color: '#fca5a5', fontSize: 13, margin: '8px 0' }}>{error}</p>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              <button onClick={() => setReopenId(null)} style={btnSecondary}>{t.cancelBtn}</button>
              <button onClick={handleReopen} style={btnPrimary}>{t.reopenBtn}</button>
            </div>
          </div>
        </div>
      )}

      {error && !reopenId && (
        <div style={{ background: '#3b1616', border: '1px solid #dc2626', borderRadius: 8, padding: 12, marginTop: 12, color: '#fca5a5', fontSize: 13, whiteSpace: 'pre-wrap' }}>
          {error}
          <button onClick={() => setError('')} style={{ float: 'right', background: 'none', border: 'none', color: '#fca5a5', cursor: 'pointer' }}>✕</button>
        </div>
      )}

      {toast && (
        <div style={{ position: 'fixed', bottom: 24, right: 24, background: '#1e293b', border: '1px solid #334155', borderRadius: 8, padding: '10px 18px', color: '#f1f5f9', fontSize: 14, zIndex: 2000 }}>
          {toast}
        </div>
      )}
    </div>
  );
}

// ── Control Account Variance Report ───────────────────────────────────────────

function ControlVarianceTab({ lang }) {
  const isFr = lang !== 'en';
  const [asOfDate, setAsOfDate] = useState(todayStr());
  const [rows, setRows] = useState(null);
  const [loading, setLoading] = useState(false);

  const generate = React.useCallback(async () => {
    setLoading(true);
    try {
      const glData = await window.api.ledger.trialBalance(asOfDate) || [];
      const glMap = {};
      for (const r of glData) glMap[r.account_number] = r.balance_cents;

      // AR subledger: sum open invoice balances
      let arCents = null;
      try {
        const raw = await window.api.storage.get('dicann-fac-factures');
        if (raw?.value) {
          const factures = JSON.parse(raw.value);
          // Tax-exempt clients change what an invoice is worth, and the ledger
          // already honours that at posting time, so the subledger must too.
          let clientsById = {};
          try {
            const cRaw = await window.api.storage.get('dicann-fac-clients');
            for (const c of (cRaw?.value ? JSON.parse(cRaw.value) : [])) clientsById[c.id] = c;
          } catch (_) {}

          const exemptOf = (clientId) => {
            const cl = clientsById[clientId];
            return cl?.taxExempt
              ? { exemptFromTps: true, exemptFromTvq: true }
              : { exemptFromTps: cl?.exemptFromTps, exemptFromTvq: cl?.exemptFromTvq };
          };

          let sum = 0;
          for (const f of factures) {
            if (['Payée','Créditée','Annulée','Brouillon'].includes(f.statut)) continue;
            if (f.documentType === 'proforma') continue;
            // The ledger side is a trial balance as of a date, so the subledger has
            // to stop at the same date. A future-dated invoice used to count here
            // and not there, which reported a variance for a document that had
            // simply not happened yet.
            if (f.date && f.date > asOfDate) continue;
            sum += calcInvoiceOutstanding(f, exemptOf(f.clientId));
          }

          // A credit note with no invoice behind it credits 1100 in the ledger and
          // reduces nothing here, because this walks invoices only. The customer
          // genuinely owes less, so the subledger has to say so - otherwise every
          // unapplied credit reported a variance indistinguishable from an error.
          // A credit note that IS linked to an invoice is already reflected in that
          // invoice's balance as a credit payment, and must not be counted twice.
          try {
            const nRaw = await window.api.storage.get('dicann-fac-creditnotes');
            for (const n of (nRaw?.value ? JSON.parse(nRaw.value) : [])) {
              if (n.factureId) continue;
              if (n.statut === 'Annulée') continue;
              if (n.date && n.date > asOfDate) continue;
              sum -= documentTotals(n, { ...exemptOf(n.clientId), tpsOverride: n.tpsOverride, tvqOverride: n.tvqOverride, ...documentDiscount(n) }).total;
            }
          } catch (_) {}

          arCents = Math.round(sum * 100);
        }
      } catch (_) {}

      // Bank subledger: what each bank account itself says it holds. This is the
      // check that catches a missing opening balance, a duplicated entry, or a
      // reversal filed in the wrong period - the ledger stays internally
      // balanced in all three cases but stops agreeing with the bank.
      const bankByAccount = {};
      try {
        for (const b of (await window.api.bank.accounts.subledger(asOfDate)) || []) {
          bankByAccount[b.accountNumber] = (bankByAccount[b.accountNumber] || 0) + b.cents;
        }
      } catch (_) {}

      // AP subledger: what the bills themselves say is still owed. This called
      // window.api.bills, which does not exist - the namespace is supplierBills -
      // so the lookup threw into the catch on every run and apCents stayed null.
      // The 2010 control check has therefore never compared anything, in exactly
      // the way the AR check was broken before it. Now uses the date-aware
      // subledger so it stops at the same as-of date the trial balance does.
      let apCents = null;
      try {
        const owed = await window.api.supplierBills.subledger(asOfDate);
        if (typeof owed === 'number') apCents = owed;
      } catch (_) {}

      const ACCOUNTS = [
        { num: '1100', fr: 'Comptes clients (AR)',         en: 'Accounts Receivable (AR)',    sub: arCents,  type: 'asset',     expectZero: false },
        { num: '2010', fr: 'Comptes fournisseurs (AP)',     en: 'Accounts Payable (AP)',        sub: apCents,  type: 'liability', expectZero: false },
        { num: '1010', fr: 'Encaisse (banque opération)',   en: 'Cash (operating bank)',        sub: bankByAccount['1010'] ?? null,     type: 'asset',     expectZero: false },
        { num: '1050', fr: 'Encaisse - depots en transit',   en: 'Undeposited funds',           sub: null,     type: 'asset',     expectZero: false },
        { num: '1090', fr: 'Suspense caisse',               en: 'Cash Expense Suspense',       sub: null,     type: 'asset',     expectZero: true  },
        { num: '2300', fr: 'Acomptes clients',              en: 'Customer Deposits',           sub: null,     type: 'liability', expectZero: false },
      ];

      // Every other bank-linked account (savings, credit cards) gets the same
      // check, so adding an account never silently drops out of the review.
      const bankMeta = {};
      try {
        for (const b of (await window.api.bank.accounts.subledger(asOfDate)) || []) {
          bankMeta[b.accountNumber] = b.name;
        }
      } catch (_) {}
      for (const [num, name] of Object.entries(bankMeta)) {
        if (ACCOUNTS.some(a => a.num === num)) continue;
        const isLiability = num.startsWith('2');
        ACCOUNTS.push({
          num, fr: name, en: name,
          sub: bankByAccount[num] ?? null,
          type: isLiability ? 'liability' : 'asset',
          expectZero: false,
        });
      }

      const result = ACCOUNTS.map(a => {
        const gl = a.num in glMap ? glMap[a.num] : null;
        // For liabilities: GL balance_cents is debit−credit (negative = credit-normal = healthy)
        // For comparison we use absolute value for AP
        let variance = null;
        if (gl !== null && a.sub !== null) {
          const glComparable = a.type === 'liability' ? -gl : gl;
          variance = glComparable - a.sub;
        }
        let status = 'na';
        if (gl !== null && a.sub !== null) status = variance === 0 ? 'match' : 'variance';
        if (gl !== null && a.sub === null && a.expectZero) status = gl === 0 ? 'zero' : 'nonzero';
        return { ...a, gl, variance, status };
      });

      setRows(result);
    } catch (_) {}
    setLoading(false);
  }, [asOfDate]);

  // Load on open and whenever the date changes, so the panel never shows a
  // variance from before a repair with nothing to say it is stale.
  React.useEffect(() => { generate(); }, [generate]);

  function fmtC(cents) {
    if (cents === null) return '-';
    const abs = Math.abs(cents / 100);
    const s = abs.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return cents < 0 ? `(${s})` : s;
  }

  const th = { fontSize: 11, fontWeight: 700, color: '#94a3b8', padding: '6px 10px', textAlign: 'left', borderBottom: '1px solid #2d3148', whiteSpace: 'nowrap' };
  const td = { fontSize: 12, padding: '7px 10px', borderBottom: '1px solid #1e293b' };

  return (
    <div>
      <div style={{ fontSize: 10, color: '#94a3b8', padding: '7px 10px', borderRadius: 5, background: 'rgba(249,115,22,0.06)', border: '1px solid rgba(249,115,22,0.18)', marginBottom: 14, lineHeight: 1.5 }}>
        {isFr ? 'BalanceIQ produit ces calculs à titre indicatif. La responsabilité de la conformité fiscale incombe au contribuable. Consultez votre comptable avant toute déclaration.' : 'BalanceIQ produces these calculations for informational purposes. Tax compliance responsibility rests with the taxpayer. Consult your accountant before filing.'}
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 16, flexWrap: 'wrap' }}>
        <label style={{ color: '#94a3b8', fontSize: 13 }}>{isFr ? 'Au' : 'As of'}</label>
        <input type="date" value={asOfDate} onChange={e => setAsOfDate(e.target.value)}
          style={{ background: '#0f1117', border: '1px solid #2d3148', borderRadius: 6, color: '#f1f5f9', padding: '6px 10px', fontSize: 13 }} />
        <button onClick={generate} disabled={loading} style={btnPrimary}>{loading ? '…' : (isFr ? 'Générer' : 'Generate')}</button>
      </div>

      {rows && (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th style={th}>{isFr ? 'Compte' : 'Account'}</th>
                <th style={{ ...th, textAlign: 'right' }}>{isFr ? 'Solde GL' : 'GL Balance'}</th>
                <th style={{ ...th, textAlign: 'right' }}>{isFr ? 'Sous-livre' : 'Subledger'}</th>
                <th style={{ ...th, textAlign: 'right' }}>{isFr ? 'Écart' : 'Variance'}</th>
                <th style={th}>{isFr ? 'État' : 'Status'}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const glDisplay = r.type === 'liability' ? (r.gl !== null ? -r.gl : null) : r.gl;
                let statusEl;
                if (r.status === 'match')    statusEl = <span style={{ color: '#22c55e', fontWeight: 700 }}>✓ {isFr ? 'Équilibré' : 'Match'}</span>;
                else if (r.status === 'variance') statusEl = <span style={{ color: '#ef4444', fontWeight: 700 }}>⚠ {isFr ? 'Écart' : 'Variance'}</span>;
                else if (r.status === 'zero')  statusEl = <span style={{ color: '#22c55e', fontWeight: 700 }}>✓ {isFr ? 'Zéro' : 'Zero'}</span>;
                else if (r.status === 'nonzero') statusEl = <span style={{ color: '#f59e0b', fontWeight: 700 }}>⚠ {isFr ? 'Non-zéro' : 'Non-zero'}</span>;
                else statusEl = <span style={{ color: '#64748b' }}>-</span>;
                return (
                  <tr key={r.num}>
                    <td style={td}><span style={{ color: '#64748b', marginRight: 6 }}>{r.num}</span>{isFr ? r.fr : r.en}</td>
                    <td style={{ ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: glDisplay === null ? '#334155' : '#f1f5f9' }}>{fmtC(glDisplay)}</td>
                    <td style={{ ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: r.sub === null ? '#334155' : '#f1f5f9' }}>{fmtC(r.sub)}</td>
                    <td style={{ ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: r.variance === null ? '#334155' : r.variance === 0 ? '#22c55e' : '#ef4444' }}>{r.variance !== null ? fmtC(r.variance) : '-'}</td>
                    <td style={td}>{statusEl}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p style={{ fontSize: 10, color: '#475569', marginTop: 10, fontStyle: 'italic' }}>
            {isFr
              ? 'Sous-livre AR calculé depuis les factures ouvertes. AP calculé depuis les factures fournisseurs non payées. Stripe Clearing et Suspense doivent tendre vers zéro.'
              : 'AR subledger computed from open invoices. AP computed from unpaid supplier bills. Stripe Clearing and Suspense should trend to zero.'}
          </p>
        </div>
      )}
    </div>
  );
}

// ── Main GrandLivreTab ─────────────────────────────────────────────────────────

// ── Export Tab (Acomba / Sage 50 / QuickBooks) ─────────────────────────────

// Same plan key as the Acomba / Sage 50 exports in Invoicing. canUse is passed down by App.jsx;
// without it (older caller) the export stays open rather than breaking.
const LEDGER_EXPORT_FEATURE = 'excelExport';

function ExportTab({ lang = 'fr', canUse }) {
  const t = UI[lang];
  const today = todayStr();
  const firstOfMonth = today.slice(0, 7) + '-01';
  const [dateFrom, setDateFrom] = useState(firstOfMonth);
  const [dateTo,   setDateTo]   = useState(today);
  const [format,   setFormat]   = useState('acomba');
  const [working,  setWorking]  = useState(false);
  const [result,   setResult]   = useState(null);

  const locked = typeof canUse === 'function' && !canUse(LEDGER_EXPORT_FEATURE);

  const doExport = async () => {
    if (locked) { setResult({ err: t.ledgerExportPro }); return; }
    setWorking(true); setResult(null);
    try {
      const { csv, rowCount } = await window.api.ledgerExport.acomba({ dateFrom, dateTo, format });
      if (!rowCount) { setResult({ err: t.ledgerExportNone || 'Aucune écriture trouvée' }); setWorking(false); return; }
      const ext = format === 'qb' ? '.iif' : '.csv';
      const filename = `BalanceIQ_${format}_${dateFrom}_${dateTo}${ext}`;
      const saved = await window.api.file.save({ defaultPath: filename, content: csv });
      if (saved) setResult({ ok: true, rowCount, filePath: saved.filePath });
      else setResult(null);
    } catch (e) { setResult({ err: e.message }); }
    setWorking(false);
  };

  const FORMATS = [
    ['acomba', t.ledgerExportAcomba || 'Acomba'],
    ['sage50', t.ledgerExportSage50 || 'Sage 50'],
    ['qb',     t.ledgerExportQB    || 'QuickBooks Desktop (IIF)'],
  ];

  return (
    <div style={{ maxWidth: 520, display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: '#e2e8f0', marginBottom: 2 }}>{t.ledgerExport || 'Exporter le journal'}</div>
      <div style={{ fontSize: 11, color: '#94a3b8' }}>{lang === 'fr' ? 'Exporte toutes les écritures comptabilisées vers Acomba, Sage 50 ou QuickBooks Desktop pour votre comptable.' : 'Exports all posted journal entries to Acomba, Sage 50, or QuickBooks Desktop for your accountant.'}</div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <div><div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 3 }}>{t.ledgerExportDateFrom || 'Du'}</div><input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: 5, color: '#e2e8f0', padding: '5px 8px', fontSize: 12 }} /></div>
        <div><div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 3 }}>{t.ledgerExportDateTo || 'Au'}</div><input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: 5, color: '#e2e8f0', padding: '5px 8px', fontSize: 12 }} /></div>
        <div><div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 3 }}>{t.ledgerExportFormat || 'Format'}</div>
          <select value={format} onChange={e => setFormat(e.target.value)} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: 5, color: '#e2e8f0', padding: '5px 8px', fontSize: 12 }}>
            {FORMATS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select></div>
      </div>
      {locked && <div style={{ fontSize: 11, color: '#f97316' }}>{t.ledgerExportPro}</div>}
      <button onClick={doExport} disabled={working || !dateFrom || !dateTo || locked} style={{ alignSelf: 'flex-start', padding: '8px 20px', borderRadius: 6, border: 'none', background: working ? '#334155' : 'linear-gradient(135deg,#f97316,#ea580c)', color: '#fff', cursor: working ? 'default' : 'pointer', fontWeight: 700, fontSize: 12, opacity: working ? 0.6 : 1 }}>
        {working ? '…' : (t.ledgerExportBtn || 'Télécharger')}
      </button>
      {result?.ok && <div style={{ fontSize: 11, color: '#22c55e', background: 'rgba(34,197,94,0.1)', border: '1px solid rgba(34,197,94,0.3)', borderRadius: 6, padding: '6px 12px' }}>{typeof t.ledgerExportDone === 'function' ? t.ledgerExportDone(result.rowCount) : `${result.rowCount} lignes exportées`}</div>}
      {result?.err && <div style={{ fontSize: 11, color: '#ef4444', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 6, padding: '6px 12px' }}>{result.err}</div>}
    </div>
  );
}

export default function GrandLivreTab({ lang = 'fr', canUse }) {
  const t = UI[lang];
  const [subTab, setSubTab] = useState('journal');
  const [accounts, setAccounts] = useState([]);

  useEffect(() => {
    if (!window.api?.coa?.list) return;
    window.api.coa.list().then(data => setAccounts(Array.isArray(data) ? data : [])).catch(() => {});
  }, []);

  return (
    <div style={{ padding: '20px 24px', minHeight: 400, background: '#0c0e14', borderRadius: 12, color: '#e2e8f0', fontFamily: "'Satoshi',-apple-system,BlinkMacSystemFont,sans-serif" }}>
      {/* Sub-tab bar */}
      <div style={{ display: 'flex', gap: 4, marginBottom: 24, borderBottom: '1px solid #2d3148' }}>
        {[
          ['journal', t.tabJournal],
          ['balance', t.tabBalance],
          ['results', t.tabResults],
          ['control', t.tabControl],
          ['closes',  t.tabCloses],
          ['periods', t.tabPeriods],
          ['yearend', t.tabYearEnd],
          ['export',  t.tabExport],
        ].map(([key, label]) => (
          <button key={key} onClick={() => setSubTab(key)}
            style={{
              background: 'none', border: 'none', cursor: 'pointer',
              padding: '8px 16px', fontSize: 14, fontWeight: subTab === key ? 700 : 400,
              color: subTab === key ? '#f97316' : '#94a3b8',
              borderBottom: subTab === key ? '2px solid #f97316' : '2px solid transparent',
              marginBottom: -1,
            }}>
            {label}
          </button>
        ))}
      </div>

      {subTab === 'journal'  && <JournalTab lang={lang} accounts={accounts} />}
      {subTab === 'balance'  && <TrialBalanceTab lang={lang} />}
      {subTab === 'results'  && <IncomeStatementTab lang={lang} />}
      {subTab === 'control'  && <ControlVarianceTab lang={lang} />}
      {subTab === 'closes'   && <DailyCloseLedgerPanel lang={lang} />}
      {subTab === 'periods'  && <PeriodsTab lang={lang} />}
      {subTab === 'yearend'  && <YearEndTab lang={lang} errors={t.ledgerErrors} />}
      {subTab === 'export'   && <ExportTab lang={lang} canUse={canUse} />}
    </div>
  );
}

// ── Shared styles ──────────────────────────────────────────────────────────────

const inputStyle = {
  background: '#0f1117', border: '1px solid #2d3148', borderRadius: 6,
  color: '#f1f5f9', padding: '7px 10px', fontSize: 13, width: '100%', margin: '4px 0',
  outline: 'none', fontFamily: "'Satoshi',-apple-system,BlinkMacSystemFont,sans-serif",
};
const labelStyle = { display: 'block', color: '#94a3b8', fontSize: 12, marginBottom: 2 };
const btnPrimary = {
  background: '#f97316', border: 'none', borderRadius: 7,
  color: '#fff', padding: '8px 16px', fontSize: 13, fontWeight: 600, cursor: 'pointer',
};
const btnSecondary = {
  background: '#1e293b', border: '1px solid #334155', borderRadius: 7,
  color: '#94a3b8', padding: '7px 14px', fontSize: 13, cursor: 'pointer',
};
const btnGhost = {
  background: 'none', border: '1px dashed #334155', borderRadius: 6,
  color: '#64748b', padding: '4px 10px', fontSize: 12, cursor: 'pointer',
};
const btnDangerSm = {
  background: 'none', border: '1px solid #7f1d1d', borderRadius: 5,
  color: '#fca5a5', padding: '3px 7px', fontSize: 11, cursor: 'pointer',
};
const btnActionSm = {
  background: 'none', border: '1px solid #334155', borderRadius: 5,
  color: '#94a3b8', padding: '3px 9px', fontSize: 11, cursor: 'pointer',
};
const btnFilter = {
  background: 'none', border: '1px solid #334155', borderRadius: 20,
  color: '#64748b', padding: '4px 12px', fontSize: 12, cursor: 'pointer',
};
const btnFilterActive = {
  background: '#1e293b', border: '1px solid #f97316',
  color: '#f97316',
};
