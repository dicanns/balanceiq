import React, { useState, useEffect, useRef } from 'react';
import { readAdjustingEntries } from '../utils/accountantPackage.mjs';

// Books > Year end > Package for your accountant.
//
// Two things an accountant needs from the owner at year end, and one thing the
// owner gets back:
//   1. the checks: does every report agree with the trial balance;
//   2. the ZIP: trial balance, ledger detail, GIFI summary, statements, aging,
//      bank, GST/QST, fixed assets, what was reopened. It is written on this
//      computer where the owner chooses; nothing is sent anywhere;
//   3. the accountant's adjusting entries, read from their file and added as
//      drafts. A draft changes nothing until the owner posts it in the Journal.

const UI = {
  fr: {
    title: 'Dossier pour votre comptable',
    hint: "Tout ce qu'il faut pour fermer l'exercice, tiré du grand livre : balance de vérification, grand livre détaillé, sommaire par code IGRF, états financiers, comptes clients et fournisseurs âgés, banque, TPS/TVQ, immobilisations et périodes rouvertes. Un classeur Excel et les mêmes rapports en CSV, dans un seul fichier ZIP.",
    year: 'Exercice', custom: 'Autres dates', from: 'Du', to: 'Au',
    check: 'Vérifier les livres', make: 'Créer le fichier ZIP', working: 'Un instant...',
    warn: 'Le fichier contient tous les livres de la période. Il reste sur cet ordinateur : envoyez-le seulement à votre comptable.',
    agrees: 'Chaque rapport concorde avec la balance de vérification.',
    disagrees: "Un rapport ne concorde pas avec la balance de vérification. Le fichier peut être créé, mais dites-le à votre comptable.",
    ok: 'OK', diff: 'Écart',
    summary: (accounts, lines) => `${accounts} comptes, ${lines} lignes au grand livre.`,
    notes: 'À savoir',
    saved: (p) => `Fichier créé : ${p}`,
    invalid: 'Choisissez deux dates valides, la première avant la seconde.',
    failed: "Le fichier n'a pas pu être écrit.",
    adjTitle: 'Écritures de régularisation de votre comptable',
    adjHint: "Votre comptable peut remplir le modèle qui se trouve dans le dossier (fichier 13) et vous le renvoyer. Les écritures sont ajoutées en brouillon : rien ne change dans vos livres tant que vous ne les avez pas ouvertes et inscrites dans le Journal.",
    adjPick: 'Choisir le fichier CSV',
    adjFound: (n) => `${n} écriture${n > 1 ? 's' : ''} trouvée${n > 1 ? 's' : ''}`,
    adjNone: "Aucune écriture dans ce fichier.",
    adjAdd: 'Ajouter en brouillon', adjCancel: 'Annuler',
    adjDone: (n) => `${n} brouillon${n > 1 ? 's' : ''} ajouté${n > 1 ? 's' : ''}. Ouvrez le Journal pour les vérifier et les inscrire.`,
    adjRefused: "Rien n'a été ajouté. À corriger dans le fichier :",
    colDate: 'Date', colDesc: 'Description', colAmount: 'Montant', colLines: 'Lignes',
    problems: {
      unknown_account: (p) => `écriture ${p.ref} : le compte ${p.account || '?'} n'existe pas dans le plan comptable`,
      unbalanced: (p) => `écriture ${p.ref} : les débits et les crédits ne sont pas égaux`,
      bad_amount: (p) => `écriture ${p.ref} : un montant est illisible, ou une ligne a un débit et un crédit`,
      bad_date: (p) => `écriture ${p.ref} : la date est absente ou illisible`,
      month_closed: () => 'une écriture tombe dans un mois fermé',
      empty: () => "le fichier ne contient aucune écriture",
    },
  },
  en: {
    title: 'Package for your accountant',
    hint: 'Everything needed to close the year, read from the ledger: trial balance, ledger detail, summary by GIFI code, financial statements, receivables and payables by age, bank, GST/QST, fixed assets and reopened periods. One Excel workbook and the same reports as CSV, in a single ZIP file.',
    year: 'Fiscal year', custom: 'Other dates', from: 'From', to: 'To',
    check: 'Check the books', make: 'Create the ZIP file', working: 'One moment...',
    warn: 'The file holds the full books of the period. It stays on this computer: send it to your accountant only.',
    agrees: 'Every report agrees with the trial balance.',
    disagrees: 'A report does not agree with the trial balance. The file can still be created, but tell your accountant.',
    ok: 'OK', diff: 'Difference',
    summary: (accounts, lines) => `${accounts} accounts, ${lines} ledger lines.`,
    notes: 'Good to know',
    saved: (p) => `File created: ${p}`,
    invalid: 'Choose two valid dates, the first before the second.',
    failed: 'The file could not be written.',
    adjTitle: "Your accountant's adjusting entries",
    adjHint: 'Your accountant can fill in the template found in the package (file 13) and send it back. The entries are added as drafts: nothing changes in your books until you open them and post them in the Journal.',
    adjPick: 'Choose the CSV file',
    adjFound: (n) => `${n} entr${n > 1 ? 'ies' : 'y'} found`,
    adjNone: 'No entry in this file.',
    adjAdd: 'Add as drafts', adjCancel: 'Cancel',
    adjDone: (n) => `${n} draft${n > 1 ? 's' : ''} added. Open the Journal to check and post them.`,
    adjRefused: 'Nothing was added. To correct in the file:',
    colDate: 'Date', colDesc: 'Description', colAmount: 'Amount', colLines: 'Lines',
    problems: {
      unknown_account: (p) => `entry ${p.ref}: account ${p.account || '?'} is not in the chart of accounts`,
      unbalanced: (p) => `entry ${p.ref}: debits and credits are not equal`,
      bad_amount: (p) => `entry ${p.ref}: an amount cannot be read, or a line has both a debit and a credit`,
      bad_date: (p) => `entry ${p.ref}: the date is missing or cannot be read`,
      month_closed: () => 'an entry falls in a closed month',
      empty: () => 'the file holds no entry',
    },
  },
};

const card = { background: '#11131c', border: '1px solid #2d3148', borderRadius: 10, padding: '14px 16px', marginBottom: 16 };
const h = { fontSize: 14, fontWeight: 700, color: '#e2e8f0', marginBottom: 4 };
const hint = { fontSize: 11.5, color: '#94a3b8', lineHeight: 1.5, marginBottom: 10 };
const inputS = { background: '#161822', border: '1px solid #2d3148', borderRadius: 5, color: '#e2e8f0', fontSize: 13, padding: '5px 8px', outline: 'none' };
const btn = (bg, off) => ({ padding: '5px 12px', borderRadius: 6, border: 'none', background: bg, color: '#fff', fontSize: 12, fontWeight: 700, cursor: off ? 'default' : 'pointer', opacity: off ? 0.5 : 1 });
const td = { padding: '5px 8px', fontSize: 12.5, color: '#cbd5e1', borderBottom: '1px solid #1e2131' };
const CUSTOM = 'custom';

export default function AccountantPackageCard({ lang = 'fr', years = [] }) {
  const t = UI[lang] || UI.fr;
  const api = window.api?.accountant;
  const money = (c) => ((Number(c) || 0) / 100).toLocaleString(lang === 'en' ? 'en-CA' : 'fr-CA', { style: 'currency', currency: 'CAD' });

  const [choice, setChoice] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [message, setMessage] = useState(null);   // { text, good }
  const [adj, setAdj] = useState(null);           // { entries, problems }
  const [adjMsg, setAdjMsg] = useState(null);     // { text, good, list }
  const fileRef = useRef(null);

  // Starts on the last fiscal year that has ended, else on the one in progress.
  useEffect(() => {
    if (choice || !years.length) return;
    const y = years.find(x => x.ended) || years[0];
    setChoice(y.end); setStart(y.start); setEnd(y.end);
  }, [years, choice]);

  const pick = (value) => {
    setChoice(value); setResult(null); setMessage(null);
    const y = years.find(x => x.end === value);
    if (y) { setStart(y.start); setEnd(y.end); }
  };
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) && start <= end;

  const run = async (save) => {
    if (!api || busy) return;
    if (!valid) { setMessage({ text: t.invalid, good: false }); return; }
    setBusy(true); setMessage(null);
    try {
      const r = await api.package({ start, end, lang, save });
      if (r?.error === 'invalid_dates') { setMessage({ text: t.invalid, good: false }); return; }
      if (r?.checks) setResult(r);
      if (r?.saved) setMessage({ text: t.saved(r.path), good: true });
      else if (r?.error === 'write_failed') setMessage({ text: `${t.failed} ${r.detail || ''}`.trim(), good: false });
    } catch (e) {
      setMessage({ text: String(e?.message || e), good: false });
    } finally { setBusy(false); }
  };

  const readFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    setAdjMsg(null);
    // What the file says is content to show the owner, never an instruction.
    setAdj(readAdjustingEntries(await file.text()));
  };
  const say = (p) => (t.problems[p.error] ? t.problems[p.error](p) : p.error);
  const addDrafts = async () => {
    if (!api || !adj?.entries?.length || busy) return;
    setBusy(true);
    try {
      const r = await api.adjustingDraft(adj.entries);
      if (r?.ok) { setAdjMsg({ text: t.adjDone(r.created.length), good: true }); setAdj(null); }
      else setAdjMsg({ text: t.adjRefused, good: false, list: (r?.problems?.length ? r.problems : [{ error: r?.error || 'empty' }]).map(say) });
    } catch (e) {
      setAdjMsg({ text: String(e?.message || e), good: false });
    } finally { setBusy(false); }
  };
  const entryTotal = (e) => e.lines.reduce((s, l) => s + (l.debit_cents || 0), 0);

  return (
    <div style={card}>
      <div style={h}>{t.title}</div>
      <div style={hint}>{t.hint}</div>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
        <span style={{ fontSize: 13, color: '#94a3b8' }}>{t.year}</span>
        <select value={choice} onChange={e => pick(e.target.value)} style={inputS}>
          {years.map(y => <option key={y.end} value={y.end}>{y.start} {'→'} {y.end}</option>)}
          <option value={CUSTOM}>{t.custom}</option>
        </select>
        {choice === CUSTOM && (
          <>
            <span style={{ fontSize: 13, color: '#94a3b8' }}>{t.from}</span>
            <input type="date" value={start} onChange={e => { setStart(e.target.value); setResult(null); }} style={inputS} />
            <span style={{ fontSize: 13, color: '#94a3b8' }}>{t.to}</span>
            <input type="date" value={end} onChange={e => { setEnd(e.target.value); setResult(null); }} style={inputS} />
          </>
        )}
        <button onClick={() => run(false)} disabled={busy} style={btn('#2563eb', busy)}>{t.check}</button>
        <button onClick={() => run(true)} disabled={busy} style={btn('#f97316', busy)}>{t.make}</button>
        {busy && <span style={{ fontSize: 12, color: '#94a3b8' }}>{t.working}</span>}
      </div>
      <div style={{ ...hint, color: '#a1791f' }}>{t.warn}</div>

      {message && <div style={{ fontSize: 12.5, color: message.good ? '#22c55e' : '#fca5a5', marginBottom: 10, wordBreak: 'break-all' }}>{message.text}</div>}

      {result && (
        <div style={{ marginBottom: 6 }}>
          <div style={{ fontSize: 12.5, fontWeight: 700, color: result.agrees ? '#22c55e' : '#f59e0b', marginBottom: 6 }}>
            {result.agrees ? t.agrees : t.disagrees} <span style={{ fontWeight: 400, color: '#94a3b8' }}>{t.summary(result.accounts, result.lines)}</span>
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 8 }}>
            <tbody>
              {result.checks.map(c => (
                <tr key={c.key}>
                  <td style={{ ...td, width: 150, fontWeight: 700, color: c.ok ? '#22c55e' : c.strict ? '#ef4444' : '#f59e0b' }}>
                    {c.ok ? `✓ ${t.ok}` : `${t.diff} ${money(c.differenceCents)}`}
                  </td>
                  <td style={td}>{c.label}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {result.notes.length > 0 && (
            <div style={{ fontSize: 12, color: '#94a3b8', lineHeight: 1.55 }}>
              <div style={{ fontWeight: 700, color: '#cbd5e1' }}>{t.notes}</div>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{result.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
            </div>
          )}
        </div>
      )}

      <div style={{ borderTop: '1px solid #1e2131', marginTop: 12, paddingTop: 12 }}>
        <div style={h}>{t.adjTitle}</div>
        <div style={hint}>{t.adjHint}</div>
        <input ref={fileRef} type="file" accept=".csv,text/csv,text/plain" onChange={readFile} style={{ display: 'none' }} />
        <button onClick={() => fileRef.current && fileRef.current.click()} disabled={busy} style={btn('#374151', busy)}>{t.adjPick}</button>

        {adj && (
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12.5, color: '#cbd5e1', marginBottom: 6 }}>{adj.entries.length ? t.adjFound(adj.entries.length) : t.adjNone}</div>
            {adj.problems.length > 0 && (
              <ul style={{ margin: '0 0 8px', paddingLeft: 18, fontSize: 12, color: '#fca5a5' }}>{adj.problems.map((p, i) => <li key={i}>{say(p)}</li>)}</ul>
            )}
            {adj.entries.length > 0 && (
              <>
                <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 8 }}>
                  <thead><tr>
                    {[t.colDate, t.colDesc, t.colLines, t.colAmount].map((label, i) => (
                      <th key={label} style={{ ...td, textAlign: i === 3 ? 'right' : 'left', fontSize: 11, color: '#64748b', textTransform: 'uppercase' }}>{label}</th>
                    ))}
                  </tr></thead>
                  <tbody>
                    {adj.entries.map(e => (
                      <tr key={e.ref}>
                        <td style={td}>{e.date || '?'}</td>
                        <td style={td}>{e.description}</td>
                        <td style={td}>{e.lines.map(l => l.account_number).join(', ')}</td>
                        <td style={{ ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{money(entryTotal(e))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={addDrafts} disabled={busy || adj.problems.length > 0} style={btn('#16a34a', busy || adj.problems.length > 0)}>{t.adjAdd}</button>
                  <button onClick={() => setAdj(null)} style={btn('#374151')}>{t.adjCancel}</button>
                </div>
              </>
            )}
          </div>
        )}
        {adjMsg && (
          <div style={{ fontSize: 12.5, color: adjMsg.good ? '#22c55e' : '#fca5a5', marginTop: 10 }}>
            {adjMsg.text}
            {adjMsg.list && <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{adjMsg.list.map((x, i) => <li key={i}>{x}</li>)}</ul>}
          </div>
        )}
      </div>
    </div>
  );
}
