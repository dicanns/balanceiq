// General ledger > Daily closes.
//
// Where the owner decides from which day closed days are posted to the ledger,
// and catches up earlier months one at a time, after a preview. Nothing here
// works anything out: the figures come from the main process
// (dailyCloseMonth in src/db/database.js, rules in src/utils/closePosting.mjs).
import React, { useState, useEffect, useCallback } from 'react';

const UI = {
  fr: {
    title: 'Fermetures de journée au grand livre',
    intro: "Chaque journée fermée est inscrite au grand livre en une écriture : les ventes et les taxes, l'argent des cartes, le comptant, les plateformes de livraison et l'écart de caisse. Les dépôts bancaires sont ensuite associés à l'argent en transit, pas aux ventes.",
    startTitle: 'Date de départ',
    startOn: (d) => `Les journées fermées sont inscrites à partir du ${d}.`,
    startOff: "Les journées fermées ne sont pas encore inscrites au grand livre.",
    startHint: "Choisissez le premier jour à inscrire. Si vos ventes passées sont déjà au grand livre autrement (dépôts bancaires classés comme ventes, écritures du comptable), partez d'une date après celles-ci.",
    startBtn: 'Commencer à cette date',
    stopBtn: 'Arrêter',
    stopNote: 'Les écritures déjà inscrites restent en place.',
    badDate: 'Date invalide.',
    catchTitle: 'Rattraper un mois',
    catchHint: "Pour les journées d'avant la date de départ. Rien n'est inscrit avant que vous ayez vu l'aperçu.",
    month: 'Mois',
    preview: 'Aperçu',
    none: 'Aucune journée avec des ventes dans ce mois.',
    date: 'Date', sales: 'Ventes', returns: 'Rabais et remb.', gst: 'TPS', qst: 'TVQ',
    cards: 'Cartes', cash: 'Comptant', deliveries: 'Livraisons', overShort: 'Écart', state: 'État', total: 'Total',
    states: { to_post: 'À inscrire', posted: 'Inscrite', changed: 'Modifiée depuis' },
    warnBank: (n, amt) => `${n} dépôt${n > 1 ? 's' : ''} bancaire${n > 1 ? 's' : ''} de ce mois (${amt}) ${n > 1 ? 'sont déjà classés' : 'est déjà classé'} comme ventes. Inscrire ces journées compterait ces ventes deux fois : reclassez d'abord ces dépôts dans Banque.`,
    warnNotClosed: (n) => `${n} journée${n > 1 ? 's' : ''} n'${n > 1 ? 'ont' : 'a'} jamais été fermée${n > 1 ? 's' : ''}. Vérifiez qu'${n > 1 ? 'elles sont complètes' : 'elle est complète'} avant de l'inscrire.`,
    warnUncounted: (n) => `${n} journée${n > 1 ? 's ont' : ' a'} une caisse sans décompte du comptant : le comptant attendu par le POS est utilisé, sans écart.`,
    warnPeriod: (n) => `${n} journée${n > 1 ? 's sont' : ' est'} dans un mois fermé et ne ${n > 1 ? 'seront' : 'sera'} pas inscrite${n > 1 ? 's' : ''}.`,
    warnTaxes: (n) => `${n} journée${n > 1 ? 's ont' : ' a'} une caisse avec des ventes POS sans TPS ou TVQ et ne ${n > 1 ? 'seront' : 'sera'} pas inscrite${n > 1 ? 's' : ''}. Entrez les taxes du POS dans la journée (0 si les ventes n'en portaient pas).`,
    warnDrops: (n) => `${n} journée${n > 1 ? 's ont' : ' a'} un dépôt au coffre fait sous un nom qui n'est le caissier d'aucune caisse : il n'est pas dans l'écriture, comme à l'écran de fermeture.`,
    taxesBlank: 'Taxes à entrer',
    warnMissing: (list) => `Compte manquant ou archivé dans le plan comptable : ${list}. Rétablissez-le avant d'inscrire.`,
    postBtn: (n) => `Inscrire ${n} journée${n > 1 ? 's' : ''} au grand livre`,
    confirm: (n, m) => `Inscrire ${n} journée${n > 1 ? 's' : ''} de ${m} au grand livre?`,
    done: (p, u) => `${p} journée${p > 1 ? 's' : ''} inscrite${p > 1 ? 's' : ''}${u ? `, ${u} mise${u > 1 ? 's' : ''} à jour` : ''}.`,
    refused: (n) => `${n} journée${n > 1 ? "s n'ont" : " n'a"} pas été inscrite${n > 1 ? 's' : ''}.`,
    upToDate: 'Ce mois est à jour au grand livre.',
  },
  en: {
    title: 'Daily closes in the general ledger',
    intro: 'Each closed day is posted to the general ledger as one entry: sales and taxes, card money, cash, delivery platforms and the cash variance. Bank deposits are then matched to the money in transit, not to sales.',
    startTitle: 'Start date',
    startOn: (d) => `Closed days are posted from ${d}.`,
    startOff: 'Closed days are not posted to the general ledger yet.',
    startHint: 'Choose the first day to post. If your past sales are already in the ledger another way (bank deposits coded as sales, entries from your accountant), start from a date after those.',
    startBtn: 'Start from this date',
    stopBtn: 'Stop',
    stopNote: 'Entries already posted stay in place.',
    badDate: 'Invalid date.',
    catchTitle: 'Catch up a month',
    catchHint: 'For days before the start date. Nothing is posted until you have seen the preview.',
    month: 'Month',
    preview: 'Preview',
    none: 'No day with sales in this month.',
    date: 'Date', sales: 'Sales', returns: 'Discounts and refunds', gst: 'GST', qst: 'QST',
    cards: 'Cards', cash: 'Cash', deliveries: 'Deliveries', overShort: 'Over/short', state: 'Status', total: 'Total',
    states: { to_post: 'To post', posted: 'Posted', changed: 'Changed since' },
    warnBank: (n, amt) => `${n} bank deposit${n > 1 ? 's' : ''} of this month (${amt}) ${n > 1 ? 'are' : 'is'} already coded as sales. Posting these days would count those sales twice: recode the deposits in Bank first.`,
    warnNotClosed: (n) => `${n} day${n > 1 ? 's were' : ' was'} never closed. Check that ${n > 1 ? 'they are' : 'it is'} complete before posting.`,
    warnUncounted: (n) => `${n} day${n > 1 ? 's have' : ' has'} a register with no cash count: the cash the POS expects is used, with no variance.`,
    warnPeriod: (n) => `${n} day${n > 1 ? 's are' : ' is'} in a closed month and will not be posted.`,
    warnTaxes: (n) => `${n} day${n > 1 ? 's have' : ' has'} a register with POS sales and no GST or QST and will not be posted. Enter the taxes from the POS on the day (0 if the sales carried none).`,
    warnDrops: (n) => `${n} day${n > 1 ? 's have' : ' has'} a safe drop made under a name that is no register's cashier: it is not in the entry, as on the close screen.`,
    taxesBlank: 'Taxes to enter',
    warnMissing: (list) => `Account missing or archived in the chart of accounts: ${list}. Restore it before posting.`,
    postBtn: (n) => `Post ${n} day${n > 1 ? 's' : ''} to the general ledger`,
    confirm: (n, m) => `Post ${n} day${n > 1 ? 's' : ''} of ${m} to the general ledger?`,
    done: (p, u) => `${p} day${p > 1 ? 's' : ''} posted${u ? `, ${u} updated` : ''}.`,
    refused: (n) => `${n} day${n > 1 ? 's were' : ' was'} not posted.`,
    upToDate: 'This month is up to date in the general ledger.',
  },
};

const todayKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export default function DailyCloseLedgerPanel({ lang = 'fr' }) {
  const t = UI[lang === 'en' ? 'en' : 'fr'];
  const api = window.api?.ledger?.dailyClose;
  const money = (cents) => (cents / 100).toLocaleString(lang === 'en' ? 'en-CA' : 'fr-CA', { style: 'currency', currency: 'CAD' });

  const [start, setStart] = useState(null);
  const [startInput, setStartInput] = useState(todayKey());
  const [month, setMonth] = useState(todayKey().slice(0, 7));
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);   // { ok?: string, err?: string }

  useEffect(() => {
    if (!api) return;
    api.startGet().then((s) => { setStart(s || null); if (s) setStartInput(s); }).catch(() => {});
  }, [api]);

  const saveStart = useCallback(async (date) => {
    if (!api) return;
    const r = await api.startSet(date).catch(() => null);
    if (!r?.ok) { setMsg({ err: t.badDate }); return; }
    setMsg(null);
    setStart(r.start);
  }, [api, t]);

  const loadMonth = useCallback(async () => {
    if (!api) return;
    setBusy(true); setMsg(null);
    const r = await api.month(month).catch(() => null);
    setData(r?.ok ? r : null);
    setBusy(false);
  }, [api, month]);

  const todo = data ? data.days.filter((d) => d.state !== 'posted' && !d.periodClosed && !d.blocked).length : 0;

  const postMonth = useCallback(async () => {
    if (!api || !data || todo === 0) return;
    if (!window.confirm(t.confirm(todo, data.month))) return;
    setBusy(true);
    const r = await api.postMonth(data.month).catch(() => null);
    const again = await api.month(data.month).catch(() => null);
    setData(again?.ok ? again : null);
    setBusy(false);
    if (!r) return;
    const refused = r.refused?.length || 0;
    setMsg(refused ? { err: `${t.done(r.posted || 0, r.updated || 0)} ${t.refused(refused)}` } : { ok: t.done(r.posted || 0, r.updated || 0) });
  }, [api, data, todo, t]);

  const card = { background: '#151823', border: '1px solid #2d3148', borderRadius: 10, padding: '16px 18px', marginBottom: 16 };
  const h = { fontSize: 14, fontWeight: 700, color: '#e2e8f0', margin: '0 0 6px' };
  const hint = { fontSize: 12, color: '#94a3b8', lineHeight: 1.5, margin: '0 0 10px' };
  const input = { background: '#0c0e14', border: '1px solid #2d3148', borderRadius: 6, color: '#e2e8f0', padding: '6px 9px', fontSize: 13 };
  const btn = { background: '#f97316', border: 'none', borderRadius: 6, color: '#fff', padding: '7px 14px', fontSize: 12.5, fontWeight: 700, cursor: 'pointer' };
  const btnQuiet = { ...btn, background: '#2d3148', color: '#cbd5e1' };
  const warn = { fontSize: 12, color: '#f59e0b', padding: '7px 10px', borderRadius: 6, background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.3)', margin: '0 0 8px', lineHeight: 1.45 };
  const th = { textAlign: 'right', padding: '6px 8px', color: '#94a3b8', fontWeight: 600, fontSize: 11.5, borderBottom: '1px solid #2d3148' };
  const td = { textAlign: 'right', padding: '6px 8px', fontSize: 12.5, borderBottom: '1px solid #1f2333', fontVariantNumeric: 'tabular-nums' };
  const stateColor = { to_post: '#f59e0b', posted: '#16a34a', changed: '#f59e0b' };
  const cols = ['gross', 'returns', 'gst', 'qst', 'cards', 'cash', 'deliveries', 'overShort'];

  return (
    <div>
      <h3 style={{ fontSize: 16, fontWeight: 700, margin: '0 0 6px' }}>{t.title}</h3>
      <p style={{ ...hint, maxWidth: 760 }}>{t.intro}</p>

      <div style={card}>
        <p style={h}>{t.startTitle}</p>
        <p style={{ ...hint, color: start ? '#16a34a' : '#f59e0b', fontWeight: 600 }}>{start ? t.startOn(start) : t.startOff}</p>
        <p style={hint}>{t.startHint}</p>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input type="date" value={startInput} onChange={(e) => setStartInput(e.target.value)} style={input} />
          <button onClick={() => saveStart(startInput)} style={btn}>{t.startBtn}</button>
          {start && <button onClick={() => saveStart(null)} style={btnQuiet}>{t.stopBtn}</button>}
          {start && <span style={{ fontSize: 11.5, color: '#64748b' }}>{t.stopNote}</span>}
        </div>
      </div>

      <div style={card}>
        <p style={h}>{t.catchTitle}</p>
        <p style={hint}>{t.catchHint}</p>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          <label style={{ fontSize: 12, color: '#94a3b8' }}>{t.month}</label>
          <input type="month" value={month} onChange={(e) => { setMonth(e.target.value); setData(null); setMsg(null); }} style={input} />
          <button onClick={loadMonth} disabled={busy} style={btnQuiet}>{t.preview}</button>
        </div>

        {msg?.ok && <div style={{ ...warn, color: '#16a34a', background: 'rgba(34,197,94,0.07)', border: '1px solid rgba(34,197,94,0.25)' }}>{msg.ok}</div>}
        {msg?.err && <div style={{ ...warn, color: '#ef4444', background: 'rgba(239,68,68,0.07)', border: '1px solid rgba(239,68,68,0.3)' }}>{msg.err}</div>}

        {data && data.days.length === 0 && <p style={hint}>{t.none}</p>}
        {data && data.days.length > 0 && (
          <>
            {data.missing.length > 0 && <div style={warn}>{t.warnMissing(data.missing.join(', '))}</div>}
            {data.bankSalesCount > 0 && todo > 0 && <div style={warn}>{t.warnBank(data.bankSalesCount, money(Math.round(data.bankSalesTotal * 100)))}</div>}
            {data.counts.notClosed > 0 && todo > 0 && <div style={warn}>{t.warnNotClosed(data.counts.notClosed)}</div>}
            {data.counts.uncounted > 0 && <div style={warn}>{t.warnUncounted(data.counts.uncounted)}</div>}
            {data.counts.periodClosed > 0 && <div style={warn}>{t.warnPeriod(data.counts.periodClosed)}</div>}
            {data.counts.taxesBlank > 0 && <div style={warn}>{t.warnTaxes(data.counts.taxesBlank)}</div>}
            {data.counts.dropsUnassigned > 0 && <div style={warn}>{t.warnDrops(data.counts.dropsUnassigned)}</div>}
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={{ ...th, textAlign: 'left' }}>{t.date}</th>
                    <th style={th}>{t.sales}</th><th style={th}>{t.returns}</th><th style={th}>{t.gst}</th><th style={th}>{t.qst}</th>
                    <th style={th}>{t.cards}</th><th style={th}>{t.cash}</th><th style={th}>{t.deliveries}</th><th style={th}>{t.overShort}</th>
                    <th style={{ ...th, textAlign: 'left' }}>{t.state}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.days.map((d) => (
                    <tr key={d.date}>
                      <td style={{ ...td, textAlign: 'left' }}>{d.date}</td>
                      {cols.map((k) => <td key={k} style={{ ...td, color: k === 'overShort' && d[k] !== 0 ? (d[k] < 0 ? '#ef4444' : '#f59e0b') : '#e2e8f0' }}>{money(d[k])}</td>)}
                      <td style={{ ...td, textAlign: 'left', color: stateColor[d.state] || '#94a3b8', fontWeight: 600 }}>
                        {d.blocked ? t.taxesBlank : (t.states[d.state] || d.state)}{d.entryNumber ? ` (${d.entryNumber})` : ''}
                      </td>
                    </tr>
                  ))}
                  <tr>
                    <td style={{ ...td, textAlign: 'left', fontWeight: 700 }}>{t.total}</td>
                    {cols.map((k) => <td key={k} style={{ ...td, fontWeight: 700 }}>{money(data.totals[k])}</td>)}
                    <td style={td} />
                  </tr>
                </tbody>
              </table>
            </div>
            <div style={{ marginTop: 12 }}>
              {todo > 0
                ? <button onClick={postMonth} disabled={busy || data.missing.length > 0} style={{ ...btn, opacity: busy || data.missing.length > 0 ? 0.5 : 1 }}>{t.postBtn(todo)}</button>
                : <span style={{ fontSize: 12.5, color: '#16a34a', fontWeight: 600 }}>{t.upToDate}</span>}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
