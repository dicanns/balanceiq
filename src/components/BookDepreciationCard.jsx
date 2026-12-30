import React, { useState, useEffect } from 'react';

// Fixed assets > Book depreciation.
//
// The depreciation of the financial statements for a period: what each asset
// comes to (straight line, by whole months), shown before anything is written,
// then one draft adjusting entry. The draft waits in the Journal: the owner
// posts it there. The tax deduction (CCA) is the schedule under this card and
// is never posted.

const UI = {
  fr: {
    title: 'Amortissement comptable',
    hint: "L'amortissement de vos états financiers, calculé en ligne droite, par mois complets, pour chaque bien dont la méthode, la durée et le compte sont inscrits. Ce n'est pas la déduction fiscale : la DPA est le calendrier ci-dessous et n'est jamais inscrite aux livres.",
    year: 'Exercice', custom: 'Autres dates', from: 'Du', to: 'Au',
    preview: 'Calculer', prepare: "Préparer l'écriture d'amortissement",
    colAsset: 'Bien', colCost: 'Coût', colMonths: 'Mois', colAmount: 'Amortissement', colLeft: 'Reste à amortir', colAccount: 'Compte crédité',
    total: 'Total', expense: (n) => `Débit au compte ${n}`,
    skipped: {
      no_method: 'aucune méthode inscrite', no_life: 'durée manquante', no_account: "compte d'amortissement cumulé manquant",
      no_date: "date d'acquisition manquante", no_cost: 'coût manquant',
    },
    notSet: (n) => `${n} bien${n > 1 ? 's' : ''} sans amortissement comptable : ouvrez-le${n > 1 ? 's' : ''} avec Modifier pour inscrire la méthode, la durée et le compte.`,
    existing: (e) => `Une écriture d'amortissement couvre déjà ces dates : ${e.entryNumber} (${e.status === 'draft' ? 'brouillon' : 'inscrite'}, du ${e.start} au ${e.end}).`,
    done: (n, amt) => `Brouillon ${n} préparé (${amt}). Ouvrez le Journal pour le vérifier et l'inscrire.`,
    disposal: "Un bien cédé cesse d'être amorti le mois de sa cession. L'écriture qui le sort des livres (gain ou perte) n'est pas faite ici : voyez-la avec votre comptable.",
    errors: {
      invalid_dates: 'Choisissez deux dates valides, la première avant la seconde.',
      already_prepared: "Une écriture d'amortissement couvre déjà ces dates.",
      account_missing: "Le compte d'amortissement (6700) ou un compte d'amortissement cumulé est introuvable ou archivé.",
      nothing: "Rien à amortir pour ces dates.",
      month_closed: 'Le mois de la date de fin est fermé.',
    },
  },
  en: {
    title: 'Book depreciation',
    hint: 'The depreciation of your financial statements, straight line, by whole months, for every asset that has a method, a life and an account. This is not the tax deduction: CCA is the schedule below and is never posted to the books.',
    year: 'Fiscal year', custom: 'Other dates', from: 'From', to: 'To',
    preview: 'Calculate', prepare: 'Prepare the depreciation entry',
    colAsset: 'Asset', colCost: 'Cost', colMonths: 'Months', colAmount: 'Depreciation', colLeft: 'Left to depreciate', colAccount: 'Account credited',
    total: 'Total', expense: (n) => `Debit to account ${n}`,
    skipped: {
      no_method: 'no method set', no_life: 'life missing', no_account: 'accumulated depreciation account missing',
      no_date: 'acquisition date missing', no_cost: 'cost missing',
    },
    notSet: (n) => `${n} asset${n > 1 ? 's' : ''} without book depreciation: open ${n > 1 ? 'them' : 'it'} with Edit to set the method, the life and the account.`,
    existing: (e) => `A depreciation entry already covers these dates: ${e.entryNumber} (${e.status === 'draft' ? 'draft' : 'posted'}, ${e.start} to ${e.end}).`,
    done: (n, amt) => `Draft ${n} prepared (${amt}). Open the Journal to check and post it.`,
    disposal: 'An asset that was disposed of stops depreciating the month of its disposal. The entry that takes it off the books (gain or loss) is not made here: see it with your accountant.',
    errors: {
      invalid_dates: 'Choose two valid dates, the first before the second.',
      already_prepared: 'A depreciation entry already covers these dates.',
      account_missing: 'The depreciation account (6700) or an accumulated depreciation account is missing or archived.',
      nothing: 'Nothing to depreciate for these dates.',
      month_closed: 'The month of the end date is closed.',
    },
  },
};

const CUSTOM = 'custom';

export default function BookDepreciationCard({ lang = 'fr', refreshKey, styles = {} }) {
  const t = UI[lang] || UI.fr;
  const { card = {}, btn = {}, input = {} } = styles;
  const money = (c) => ((Number(c) || 0) / 100).toLocaleString(lang === 'en' ? 'en-CA' : 'fr-CA', { style: 'currency', currency: 'CAD' });
  const [years, setYears] = useState([]);
  const [choice, setChoice] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [preview, setPreview] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await window.api?.ledger?.fiscalYear?.list();
        const list = r?.years || [];
        if (!alive || !list.length) return;
        setYears(list);
        const y = list.find(x => x.ended) || list[0];
        setChoice(y.end); setStart(y.start); setEnd(y.end);
      } catch (_) { if (alive) setChoice(CUSTOM); }
    })();
    return () => { alive = false; };
  }, []);
  // The assets changed: what was calculated no longer stands.
  useEffect(() => { setPreview(null); }, [refreshKey]);

  const pick = (value) => {
    setChoice(value); setPreview(null); setMessage(null);
    const y = years.find(x => x.end === value);
    if (y) { setStart(y.start); setEnd(y.end); }
  };
  const fail = (code) => setMessage({ text: t.errors[code] || code, good: false });

  const calculate = async () => {
    if (busy) return;
    setBusy(true); setMessage(null);
    try {
      const r = await window.api.depreciation.preview({ start, end });
      if (r?.ok) setPreview(r); else { setPreview(null); fail(r?.error || 'invalid_dates'); }
    } catch (e) { setMessage({ text: String(e?.message || e), good: false }); }
    finally { setBusy(false); }
  };
  const prepare = async () => {
    if (busy) return;
    setBusy(true); setMessage(null);
    try {
      const r = await window.api.depreciation.draft({ start, end });
      if (r?.ok) {
        setMessage({ text: t.done(r.entryNumber, money(r.totalCents)), good: true });
        const again = await window.api.depreciation.preview({ start, end });
        if (again?.ok) setPreview(again);
      } else fail(r?.error || 'nothing');
    } catch (e) { setMessage({ text: String(e?.message || e), good: false }); }
    finally { setBusy(false); }
  };

  const th = (right) => ({ padding: '4px 6px', textAlign: right ? 'right' : 'left', color: '#64748b', fontWeight: 600, fontSize: 10.5 });
  const td = (right) => ({ padding: '5px 6px', textAlign: right ? 'right' : 'left', color: '#e2e8f0', fontVariantNumeric: 'tabular-nums' });
  const orange = { ...btn, background: 'linear-gradient(135deg,#f97316,#ea580c)', color: '#fff', opacity: busy ? 0.6 : 1 };
  const canPrepare = preview && !preview.existing && preview.totalCents > 0;

  return (
    <div style={{ ...card, marginTop: 8 }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: '#f1f5f9', marginBottom: 4 }}>{t.title}</div>
      <div style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.5, marginBottom: 10 }}>{t.hint}</div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
        <span style={{ fontSize: 12, color: '#64748b' }}>{t.year}</span>
        <select value={choice} onChange={e => pick(e.target.value)} style={input}>
          {years.map(y => <option key={y.end} value={y.end}>{y.start} {'→'} {y.end}</option>)}
          <option value={CUSTOM}>{t.custom}</option>
        </select>
        {choice === CUSTOM && (
          <>
            <span style={{ fontSize: 12, color: '#64748b' }}>{t.from}</span>
            <input type="date" value={start} onChange={e => { setStart(e.target.value); setPreview(null); }} style={input} />
            <span style={{ fontSize: 12, color: '#64748b' }}>{t.to}</span>
            <input type="date" value={end} onChange={e => { setEnd(e.target.value); setPreview(null); }} style={input} />
          </>
        )}
        <button onClick={calculate} disabled={busy} style={orange}>{t.preview}</button>
      </div>

      {message && <div style={{ fontSize: 12, color: message.good ? '#22c55e' : '#fca5a5', marginBottom: 10 }}>{message.text}</div>}

      {preview && (
        <>
          {preview.existing && <div style={{ fontSize: 12, color: '#fbbf24', marginBottom: 8 }}>{t.existing(preview.existing)}</div>}
          {preview.rows.length > 0 && (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5, marginBottom: 8 }}>
              <thead>
                <tr style={{ borderBottom: '1px solid rgba(148,163,184,0.15)' }}>
                  <th style={th(false)}>{t.colAsset}</th><th style={th(true)}>{t.colCost}</th><th style={th(true)}>{t.colMonths}</th>
                  <th style={th(true)}>{t.colAmount}</th><th style={th(true)}>{t.colLeft}</th><th style={th(false)}>{t.colAccount}</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map(r => (
                  <tr key={r.id} style={{ borderBottom: '1px solid rgba(148,163,184,0.06)', opacity: r.skipped ? 0.6 : 1 }}>
                    <td style={td(false)}>{r.name}</td>
                    <td style={td(true)}>{money(r.cost_cents)}</td>
                    <td style={td(true)}>{r.skipped ? '' : r.months}</td>
                    <td style={{ ...td(true), color: '#f97316' }}>{r.skipped ? '' : money(r.amount_cents)}</td>
                    <td style={td(true)}>{r.skipped ? '' : money(r.remaining_cents)}</td>
                    <td style={{ ...td(false), color: r.skipped ? '#fbbf24' : '#94a3b8' }}>
                      {r.skipped ? t.skipped[r.skipped] : (r.accumulated_account ? `${r.accumulated_account.account_number} ${lang === 'en' ? (r.accumulated_account.name_en || r.accumulated_account.name_fr) : r.accumulated_account.name_fr}` : '')}
                    </td>
                  </tr>
                ))}
                <tr style={{ borderTop: '2px solid rgba(148,163,184,0.2)' }}>
                  <td style={{ ...td(false), fontWeight: 700 }} colSpan={3}>{t.total}</td>
                  <td style={{ ...td(true), fontWeight: 700, color: '#f97316' }}>{money(preview.totalCents)}</td>
                  <td style={td(true)} />
                  <td style={{ ...td(false), color: '#94a3b8' }}>{preview.expenseAccount ? t.expense(preview.expenseAccount.account_number) : ''}</td>
                </tr>
              </tbody>
            </table>
          )}
          {preview.notSet > 0 && <div style={{ fontSize: 11.5, color: '#fbbf24', marginBottom: 8 }}>{t.notSet(preview.notSet)}</div>}
          {!preview.existing && preview.totalCents === 0 && <div style={{ fontSize: 12, color: '#64748b', marginBottom: 8 }}>{t.errors.nothing}</div>}
          <button onClick={prepare} disabled={busy || !canPrepare} style={{ ...orange, opacity: busy || !canPrepare ? 0.5 : 1, cursor: canPrepare ? 'pointer' : 'default' }}>{t.prepare}</button>
          <div style={{ fontSize: 10.5, color: '#64748b', marginTop: 8, lineHeight: 1.5 }}>{t.disposal}</div>
        </>
      )}
    </div>
  );
}
