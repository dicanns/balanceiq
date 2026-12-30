// Settings > Cloud account: the cloud backup.
//
// A full copy of the books is sealed on this computer with a key worked out
// from the owner's recovery code, and sent to private storage. This screen sets
// it up (the code is shown once), says when the last copy went, and offers
// "Back up now", "Test restore" and a restore. It works nothing out itself:
// everything goes through src/services/cloudBackupClient.js to the main process.
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { cloudBackupApi } from '../services/cloudBackupClient.js';

const UI = {
  fr: {
    title: 'Sauvegarde infonuagique',
    intro: "Une copie complète de vos livres (grand livre, factures, banque, journées, documents du coffre) est scellée sur cet ordinateur, puis envoyée dans un espace privé. Elle part quand vos livres changent, au moins une fois par jour, tant que BalanceIQ est ouvert.",
    loading: 'Vérification…',
    signedOut: 'Connectez-vous à votre compte pour utiliser la sauvegarde infonuagique.',
    plan: "La sauvegarde infonuagique fait partie du forfait Pro.",
    unreachable: "Le service de sauvegarde ne répond pas. Vérifiez votre connexion et réessayez.",
    retry: 'Réessayer',
    setUp: 'Activer la sauvegarde',
    codeTitle: 'Votre code de récupération',
    keepCode: 'Conservez ce code. Sans lui, personne ne peut ouvrir vos sauvegardes, même pas nous.',
    codeHow: "Notez-le sur papier ou dans un gestionnaire de mots de passe, ailleurs que sur cet ordinateur. Il ne sera plus affiché.",
    copy: 'Copier',
    copied: 'Copié',
    confirmLabel: 'Pour confirmer, tapez les cinq derniers caractères du code :',
    confirmBtn: "J'ai noté le code : activer",
    cancel: 'Annuler',
    confirmWrong: 'Ce ne sont pas les cinq derniers caractères du code.',
    lockedTitle: 'Cet ordinateur ne peut pas encore ouvrir vos sauvegardes.',
    lockedHint: 'Entrez votre code de récupération une fois. Il reste sur cet ordinateur.',
    codePlaceholder: 'XXXXX-XXXXX-XXXXX-XXXXX-XXXXX',
    unlock: 'Valider le code',
    wrongCode: "Ce code n'est pas le bon.",
    lostCode: "J'ai perdu mon code",
    lostWarn: "Sans le code, les copies déjà envoyées ne peuvent plus être ouvertes, par personne. Vous pouvez repartir avec un nouveau code : les prochaines copies seront scellées avec lui.",
    startOver: 'Repartir avec un nouveau code',
    lastBackup: (date) => `Dernière sauvegarde complète : ${date}`,
    never: 'Aucune sauvegarde envoyée pour le moment.',
    overdue: (n) => `Aucune sauvegarde depuis ${n} jours`,
    kept: (n, size, docs) => `${n} copie${n > 1 ? 's' : ''} gardée${n > 1 ? 's' : ''} (${size}), ${docs} document${docs > 1 ? 's' : ''} du coffre.`,
    backupNow: 'Sauvegarder maintenant',
    testRestore: 'Tester la restauration',
    restore: 'Restaurer depuis le nuage…',
    working: 'En cours…',
    backupDone: (size, sent) => `Sauvegarde envoyée (${size})${sent ? `, ${sent} document${sent > 1 ? 's' : ''} ajouté${sent > 1 ? 's' : ''}` : ''}.`,
    backupPartial: (n) => `La sauvegarde est envoyée, mais ${n} document${n > 1 ? "s du coffre n'ont" : " du coffre n'a"} pas pu l'être. Ils seront repris à la prochaine sauvegarde.`,
    testOk: (date, tables, rows, entries) => `La copie du ${date} s'ouvre et se reconstruit : ${tables} tables, ${rows} lignes, ${entries} écritures au grand livre, débits et crédits égaux. Vos livres n'ont pas été touchés.`,
    testDocs: (total, missing) => (missing ? `${missing} document${missing > 1 ? 's' : ''} sur ${total} ${missing > 1 ? 'manquent' : 'manque'} dans le nuage.` : `Les ${total} documents du coffre sont dans le nuage.`),
    testUnbalanced: "La copie s'ouvre, mais ses débits et crédits ne sont pas égaux.",
    restoreNeedsCode: 'Entrez votre code de récupération pour restaurer :',
    restoreGo: 'Restaurer',
    erase: 'Effacer les sauvegardes du nuage',
    erased: 'Les sauvegardes du nuage ont été effacées.',
    history: 'Dernières sauvegardes de cet ordinateur',
    firstTitle: "Cet ordinateur n'a encore rien envoyé.",
    firstHint: "Le nuage contient déjà des copies envoyées d'un autre ordinateur. Pour ramener vos livres ici, choisissez « Restaurer depuis le nuage ». Tant que ce n'est pas fait, cet ordinateur n'envoie aucune copie de lui-même.",
    firstConfirm: "Sauvegarder maintenant fait des livres de CET ordinateur la copie la plus récente. Si vos vrais livres sont dans le nuage, restaurez-les d'abord.",
    firstGo: 'Sauvegarder les livres de cet ordinateur',
    pick: 'Copie à ouvrir :',
    pickNewest: 'la plus récente',
    pickOther: 'ancien code',
    restoreOtherCode: 'Cette copie a été scellée avec un ancien code de récupération. Entrez ce code pour la restaurer :',
    notice: {
      locked: "Sauvegarde infonuagique : cet ordinateur n'envoie aucune copie tant que votre code de récupération n'y est pas entré. Voir Paramètres, Compte infonuagique.",
      first: "Sauvegarde infonuagique : cet ordinateur n'a encore rien envoyé. Dans Paramètres, Compte infonuagique, restaurez vos livres depuis le nuage ou sauvegardez ceux de cet ordinateur.",
      failed: "Sauvegarde infonuagique : la dernière copie n'a pas pu être envoyée. Voir Paramètres, Compte infonuagique.",
      overdue: "Sauvegarde infonuagique : aucune copie n'a été envoyée depuis au moins 3 jours. Voir Paramètres, Compte infonuagique.",
    },
    quitTitle: 'Une dernière copie de vos livres part vers le nuage.',
    quitHint: "BalanceIQ se ferme tout de suite après, au plus tard dans 30 secondes.",
    quitNow: 'Fermer maintenant',
    statusOk: 'Envoyée', statusPartial: 'Envoyée, documents incomplets', statusFailed: 'Échec',
    errors: {
      locked: "Cet ordinateur n'a pas la clé des sauvegardes. Entrez votre code de récupération.",
      upload_failed: "L'envoi a été interrompu. La dernière bonne copie est toujours dans le nuage.",
      download_failed: "La copie n'a pas pu être téléchargée. Réessayez.",
      damaged: "Cette copie est endommagée et ne peut pas être ouverte. Rien n'a été modifié.",
      wrong_code: "Ce code n'est pas le bon.",
      other_code: "Cette copie a été scellée avec un ancien code de récupération : le code actuel ne l'ouvre pas.",
      not_allowed: "Seul le propriétaire ou un administrateur du compte peut faire cela.",
      gone: "Cette copie n'est plus dans le nuage.",
      cloud_failed: "Le service de sauvegarde n'a pas pu terminer. Rien n'est confirmé; réessayez dans un instant.",
      no_backup: "Il n'y a encore aucune copie dans le nuage.",
      too_large: 'Vos livres dépassent la taille permise pour une sauvegarde. Écrivez-nous.',
      keychain: "Le trousseau de cet ordinateur n'est pas disponible : la clé ne peut pas y être gardée en sécurité.",
      key_exists: 'Une sauvegarde est déjà activée pour cette entreprise. Entrez son code de récupération.',
      build_failed: "Les livres n'ont pas pu être lus pour la sauvegarde.",
      restore_check_failed: "La copie s'ouvre, mais elle ne se reconstruit pas correctement.",
      restore_failed: "La restauration a échoué; rien n'a été modifié.",
      busy: 'Une sauvegarde est déjà en cours.',
      signed_out: 'Connectez-vous à votre compte.',
      plan: 'La sauvegarde infonuagique fait partie du forfait Pro.',
      unreachable: 'Le service de sauvegarde ne répond pas. Vérifiez votre connexion et réessayez.',
      failed: "L'opération a échoué. Réessayez.",
    },
  },
  en: {
    title: 'Cloud backup',
    intro: 'A full copy of your books (ledger, invoices, bank, days, vault documents) is sealed on this computer, then sent to private storage. It goes when your books change, at least once a day, while BalanceIQ is open.',
    loading: 'Checking…',
    signedOut: 'Sign in to your account to use the cloud backup.',
    plan: 'The cloud backup is part of the Pro plan.',
    unreachable: 'The backup service is not answering. Check your connection and try again.',
    retry: 'Try again',
    setUp: 'Turn on the backup',
    codeTitle: 'Your recovery code',
    keepCode: 'Keep this code. Without it nobody can open your backups, not even us.',
    codeHow: 'Write it on paper or in a password manager, somewhere other than this computer. It will not be shown again.',
    copy: 'Copy',
    copied: 'Copied',
    confirmLabel: 'To confirm, type the last five characters of the code:',
    confirmBtn: 'I wrote the code down: turn on',
    cancel: 'Cancel',
    confirmWrong: 'Those are not the last five characters of the code.',
    lockedTitle: 'This computer cannot open your backups yet.',
    lockedHint: 'Enter your recovery code once. It stays on this computer.',
    codePlaceholder: 'XXXXX-XXXXX-XXXXX-XXXXX-XXXXX',
    unlock: 'Check the code',
    wrongCode: 'That is not the right code.',
    lostCode: 'I lost my code',
    lostWarn: 'Without the code, the copies already sent can no longer be opened, by anyone. You can start again with a new code: the next copies will be sealed with it.',
    startOver: 'Start again with a new code',
    lastBackup: (date) => `Last full backup: ${date}`,
    never: 'No backup sent yet.',
    overdue: (n) => `No backup for ${n} days`,
    kept: (n, size, docs) => `${n} cop${n > 1 ? 'ies' : 'y'} kept (${size}), ${docs} vault document${docs > 1 ? 's' : ''}.`,
    backupNow: 'Back up now',
    testRestore: 'Test restore',
    restore: 'Restore from the cloud…',
    working: 'Working…',
    backupDone: (size, sent) => `Backup sent (${size})${sent ? `, ${sent} document${sent > 1 ? 's' : ''} added` : ''}.`,
    backupPartial: (n) => `The backup was sent, but ${n} vault document${n > 1 ? 's' : ''} could not be. ${n > 1 ? 'They' : 'It'} will be tried again at the next backup.`,
    testOk: (date, tables, rows, entries) => `The copy of ${date} opens and rebuilds: ${tables} tables, ${rows} rows, ${entries} ledger entries, debits and credits equal. Your books were not touched.`,
    testDocs: (total, missing) => (missing ? `${missing} of ${total} document${total > 1 ? 's' : ''} ${missing > 1 ? 'are' : 'is'} missing in the cloud.` : `All ${total} vault documents are in the cloud.`),
    testUnbalanced: 'The copy opens, but its debits and credits are not equal.',
    restoreNeedsCode: 'Enter your recovery code to restore:',
    restoreGo: 'Restore',
    erase: 'Erase the cloud backups',
    erased: 'The cloud backups were erased.',
    history: 'Latest backups from this computer',
    firstTitle: 'This computer has not sent anything yet.',
    firstHint: 'The cloud already holds copies sent from another computer. To bring your books here, choose "Restore from the cloud". Until then this computer sends no copy on its own.',
    firstConfirm: 'Backing up now makes the books on THIS computer the latest copy. If your real books are in the cloud, restore them first.',
    firstGo: "Back up this computer's books",
    pick: 'Copy to open:',
    pickNewest: 'the latest',
    pickOther: 'earlier code',
    restoreOtherCode: 'This copy was sealed with an earlier recovery code. Enter that code to restore it:',
    notice: {
      locked: 'Cloud backup: this computer sends no copy until your recovery code is entered on it. See Settings, Cloud account.',
      first: "Cloud backup: this computer has not sent anything yet. In Settings, Cloud account, restore your books from the cloud or back up this computer's books.",
      failed: 'Cloud backup: the last copy could not be sent. See Settings, Cloud account.',
      overdue: 'Cloud backup: no copy has been sent for 3 days or more. See Settings, Cloud account.',
    },
    quitTitle: 'One last copy of your books is going to the cloud.',
    quitHint: 'BalanceIQ closes right after, in 30 seconds at the latest.',
    quitNow: 'Close now',
    statusOk: 'Sent', statusPartial: 'Sent, documents incomplete', statusFailed: 'Failed',
    errors: {
      locked: 'This computer does not hold the key of the backups. Enter your recovery code.',
      upload_failed: 'The upload was cut off. The last good copy is still in the cloud.',
      download_failed: 'The copy could not be downloaded. Try again.',
      damaged: 'This copy is damaged and cannot be opened. Nothing was changed.',
      wrong_code: 'That is not the right code.',
      other_code: 'This copy was sealed with an earlier recovery code: the current code does not open it.',
      not_allowed: 'Only the owner or an administrator of the account can do this.',
      gone: 'That copy is no longer in the cloud.',
      cloud_failed: 'The backup service could not finish. Nothing is confirmed; try again in a moment.',
      no_backup: 'There is no copy in the cloud yet.',
      too_large: 'Your books are over the size allowed for a backup. Write to us.',
      keychain: "This computer's keychain is not available: the key cannot be kept safely on it.",
      key_exists: 'A backup is already turned on for this company. Enter its recovery code.',
      build_failed: 'The books could not be read for the backup.',
      restore_check_failed: 'The copy opens, but it does not rebuild correctly.',
      restore_failed: 'The restore failed; nothing was changed.',
      busy: 'A backup is already running.',
      signed_out: 'Sign in to your account.',
      plan: 'The cloud backup is part of the Pro plan.',
      unreachable: 'The backup service is not answering. Check your connection and try again.',
      failed: 'That did not work. Try again.',
    },
  },
};

const lastFive = (code) => String(code || '').replace(/[^0-9A-Za-z]/g, '').slice(-5).toUpperCase();

// One line shown across the app when the backups need the owner: this computer
// is locked, has not sent anything yet, or no copy has gone for days.
export function CloudBackupNotice({ lang = 'fr' }) {
  const [attention, setAttention] = useState(null);
  useEffect(() => cloudBackupApi.onAttention(setAttention), []);
  const text = attention ? UI[lang === 'en' ? 'en' : 'fr'].notice[attention] : null;
  if (!text) return null;
  return (
    <div role="status" style={{ background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.35)', borderRadius: 10, padding: '10px 14px', marginBottom: 6, fontSize: 12, fontWeight: 600, color: '#f59e0b', lineHeight: 1.5 }}>
      {text}
    </div>
  );
}

// Shown over the app while it waits for the last copy before closing. `allowed`
// says whether this plan and sign-in have the cloud backup at all.
export function CloudBackupQuit({ lang = 'fr', allowed }) {
  const [sending, setSending] = useState(false);
  const allowedRef = useRef(allowed);
  allowedRef.current = allowed;
  useEffect(() => cloudBackupApi.onQuit(() => !!allowedRef.current, () => setSending(true)), []);
  if (!sending) return null;
  const t = UI[lang === 'en' ? 'en' : 'fr'];
  return (
    <div role="alertdialog" aria-live="assertive" style={{ position: 'fixed', inset: 0, zIndex: 100000, background: 'rgba(2,6,23,0.82)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: '#0f172a', border: '1px solid rgba(148,163,184,0.3)', borderRadius: 12, padding: '22px 26px', maxWidth: 420, textAlign: 'center' }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: '#e2e8f0', marginBottom: 6 }}>{t.quitTitle}</div>
        <div style={{ fontSize: 12, color: '#94a3b8', marginBottom: 14, lineHeight: 1.5 }}>{t.quitHint}</div>
        <button onClick={() => cloudBackupApi.closeNow()} style={{ padding: '7px 16px', borderRadius: 6, border: '1px solid rgba(148,163,184,0.35)', background: 'transparent', color: '#e2e8f0', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>{t.quitNow}</button>
      </div>
    </div>
  );
}

export default function CloudBackupSection({ lang = 'fr', t: theme }) {
  const t = UI[lang === 'en' ? 'en' : 'fr'];
  const locale = lang === 'en' ? 'en-CA' : 'fr-CA';
  const size = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toLocaleString(locale, { maximumFractionDigits: 1 })} ${lang === 'en' ? 'MB' : 'Mo'}` : `${Math.max(1, Math.round(bytes / 1024)).toLocaleString(locale)} ${lang === 'en' ? 'KB' : 'ko'}`);
  const when = (iso) => { try { return new Date(iso).toLocaleString(locale, { dateStyle: 'long', timeStyle: 'short' }); } catch (_) { return String(iso || ''); } };
  const err = (code) => t.errors[code] || t.errors.failed;

  const [st, setSt] = useState(null);          // the status from the main process, or { ok:false, error }
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);        // { ok?: string, err?: string }
  const [newCode, setNewCode] = useState(null); // { code, replace } while the code is on screen
  const [confirm, setConfirm] = useState('');
  const [copied, setCopied] = useState(false);
  const [typed, setTyped] = useState('');
  const [lost, setLost] = useState(false);
  const [restoreCode, setRestoreCode] = useState(null); // string while the restore asks for the code
  const [otherCode, setOtherCode] = useState(false);    // the copy picked was sealed with an earlier code
  const [confirmFirst, setConfirmFirst] = useState(false); // "back up this computer's books" is being asked
  const [history, setHistory] = useState([]);
  const [copies, setCopies] = useState([]);     // the copies the cloud holds, newest first
  const [pick, setPick] = useState('');         // the id of the copy to open; '' is the newest

  const load = useCallback(async () => {
    const s = await cloudBackupApi.status();
    setSt(s);
    cloudBackupApi.noteStatus(s);
    if (!s.ok) return;
    const h = await cloudBackupApi.history();
    setHistory(h.ok ? h.rows || [] : []);
    if (s.state === 'ready') {
      const l = await cloudBackupApi.list();
      const rows = l.ok ? l.backups || [] : [];
      setCopies(rows);
      setPick((cur) => (rows.some((b) => b.id === cur) ? cur : ''));
    } else { setCopies([]); setPick(''); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const act = async (fn) => {
    if (busy) return;
    setBusy(true); setMsg(null);
    try { await fn(); } finally { setBusy(false); }
  };

  const propose = (replace) => act(async () => {
    const r = await cloudBackupApi.proposeCode();
    if (!r.ok) { setMsg({ err: err(r.error) }); return; }
    setConfirm(''); setCopied(false); setNewCode({ code: r.code, replace: !!replace });
  });

  const showBackup = (b) => {
    if (!b.ok) setMsg({ err: err(b.error) });
    else if (b.files?.failed) setMsg({ err: t.backupPartial(b.files.failed) });
    else setMsg({ ok: t.backupDone(size(b.sizeBytes || 0), b.files?.sent || 0) });
  };

  const turnOn = () => act(async () => {
    if (confirm.trim().toUpperCase() !== lastFive(newCode.code)) { setMsg({ err: t.confirmWrong }); return; }
    const r = await cloudBackupApi.setUp(newCode.code, { replace: newCode.replace });
    if (!r.ok) { setMsg({ err: err(r.error) }); if (r.error === 'key_exists') { setNewCode(null); await load(); } return; }
    setNewCode(null); setLost(false); setConfirm('');
    showBackup(await cloudBackupApi.run());
    await load();
  });

  const unlock = () => act(async () => {
    const r = await cloudBackupApi.unlock(typed);
    if (!r.ok) { setMsg({ err: err(r.error) }); return; }
    setTyped('');
    await load();
  });

  // On a computer that was only given the code, the owner is asked first:
  // its books would become the latest copy.
  const backupNow = (confirmed) => act(async () => {
    const b = await cloudBackupApi.run(confirmed ? { confirmFirst: true } : {});
    if (!b.ok && b.error === 'confirm_first') { setConfirmFirst(true); return; }
    setConfirmFirst(false);
    showBackup(b);
    await load();
  });

  const test = () => act(async () => {
    const r = await cloudBackupApi.testRestore(pick ? { id: pick } : {});
    if (!r.ok) { setMsg({ err: err(r.error) }); return; }
    const rep = r.report || {};
    if (!rep.balanced) { setMsg({ err: t.testUnbalanced }); return; }
    const docs = r.documents && r.documents.total ? ` ${t.testDocs(r.documents.total, r.documents.missing)}` : '';
    const text = `${t.testOk(when(r.at), rep.tables, (rep.rows || 0).toLocaleString(locale), (rep.entries || 0).toLocaleString(locale))}${docs}`;
    setMsg(r.documents && r.documents.missing ? { err: text } : { ok: text });
  });

  const restore = (code) => act(async () => {
    const r = await cloudBackupApi.restore({ ...(pick ? { id: pick } : {}), ...(code ? { code } : {}) });
    if (r.ok) return;                        // the main process says so and reloads the screen
    if (r.cancelled) return;
    if ((r.error === 'wrong_code' || r.error === 'other_code') && !code) { setOtherCode(r.error === 'other_code'); setRestoreCode(''); return; }
    setMsg({ err: r.error === 'restore_failed' && r.detail ? r.detail : err(r.error) });
  });

  const erase = () => act(async () => {
    const r = await cloudBackupApi.erase();
    if (r.cancelled) return;
    setMsg(r.ok ? { ok: t.erased } : { err: err(r.error) });
    await load();
  });

  const c = theme || {};
  const card = { background: c.card || 'transparent', border: `1px solid ${c.cardBorder || c.border || 'rgba(148,163,184,0.25)'}`, borderRadius: 10, padding: '12px 14px', marginTop: 10 };
  const muted = { fontSize: 11, color: c.textMuted || '#94a3b8', lineHeight: 1.5 };
  const btn = (primary) => ({
    padding: '5px 12px', borderRadius: 6, fontSize: 11.5, fontWeight: 700, cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1,
    border: primary ? 'none' : `1px solid ${c.cardBorder || c.border || 'rgba(148,163,184,0.4)'}`, background: primary ? '#f97316' : 'transparent', color: primary ? '#fff' : (c.text || 'inherit'),
  });
  const link = { background: 'none', border: 'none', padding: 0, fontSize: 10.5, color: c.textMuted || '#94a3b8', textDecoration: 'underline', cursor: 'pointer' };
  const input = { width: '100%', boxSizing: 'border-box', background: c.inputBg || 'transparent', border: `1px solid ${c.cardBorder || c.border || 'rgba(148,163,184,0.4)'}`, borderRadius: 6, color: c.text || 'inherit', fontSize: 12.5, padding: '6px 8px', fontFamily: 'ui-monospace, Menlo, monospace', letterSpacing: 1 };

  let body;
  if (!st) body = <div style={muted}>{t.loading}</div>;
  else if (!st.ok) {
    body = (
      <div>
        <div style={muted}>{st.error === 'signed_out' ? t.signedOut : st.error === 'plan' ? t.plan : t.unreachable}</div>
        {st.error !== 'signed_out' && st.error !== 'plan' && <button style={{ ...btn(false), marginTop: 8 }} onClick={() => { setSt(null); load(); }}>{t.retry}</button>}
      </div>
    );
  } else if (newCode) {
    body = (
      <div>
        <div style={{ fontSize: 11.5, fontWeight: 700, marginBottom: 6 }}>{t.codeTitle}</div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <code style={{ fontSize: 16, fontWeight: 700, letterSpacing: 1.5, padding: '8px 12px', borderRadius: 8, background: 'rgba(249,115,22,0.08)', border: '1px solid rgba(249,115,22,0.35)', userSelect: 'all' }}>{newCode.code}</code>
          <button style={btn(false)} onClick={() => { try { navigator.clipboard.writeText(newCode.code); setCopied(true); } catch (_) { /* the code is on screen */ } }}>{copied ? t.copied : t.copy}</button>
        </div>
        <div style={{ fontSize: 12, fontWeight: 700, color: '#f59e0b', margin: '10px 0 4px' }}>{t.keepCode}</div>
        <div style={muted}>{t.codeHow}</div>
        <div style={{ ...muted, marginTop: 10, marginBottom: 4 }}>{t.confirmLabel}</div>
        <input style={{ ...input, maxWidth: 140 }} value={confirm} maxLength={5} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" spellCheck={false} />
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <button style={btn(true)} disabled={busy || confirm.trim().length !== 5} onClick={turnOn}>{busy ? t.working : t.confirmBtn}</button>
          <button style={btn(false)} disabled={busy} onClick={() => { setNewCode(null); setConfirm(''); setMsg(null); }}>{t.cancel}</button>
        </div>
      </div>
    );
  } else if (st.state === 'not_set_up') {
    body = <button style={btn(true)} disabled={busy} onClick={() => propose(false)}>{t.setUp}</button>;
  } else if (st.state === 'locked') {
    body = (
      <div>
        <div style={{ fontSize: 11.5, fontWeight: 700 }}>{t.lockedTitle}</div>
        <div style={{ ...muted, margin: '4px 0 8px' }}>{t.lockedHint}</div>
        <input style={input} value={typed} placeholder={t.codePlaceholder} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
        <div style={{ display: 'flex', gap: 10, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button style={btn(true)} disabled={busy || typed.trim().length < 25} onClick={unlock}>{busy ? t.working : t.unlock}</button>
          <button style={link} onClick={() => setLost((v) => !v)}>{t.lostCode}</button>
        </div>
        {lost && (
          <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 6, background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.3)' }}>
            <div style={{ ...muted, color: '#f59e0b' }}>{t.lostWarn}</div>
            <button style={{ ...btn(false), marginTop: 8 }} disabled={busy} onClick={() => propose(true)}>{t.startOver}</button>
          </div>
        )}
      </div>
    );
  } else {
    body = (
      <div>
        <div style={{ fontSize: 12, fontWeight: 700 }}>{st.last ? t.lastBackup(when(st.last.at)) : t.never}</div>
        {st.overdue && st.last && st.ageDays >= 1 && <div style={{ fontSize: 11.5, fontWeight: 700, color: '#f59e0b', marginTop: 4 }}>{t.overdue(st.ageDays)}</div>}
        {st.count > 0 && <div style={{ ...muted, marginTop: 4 }}>{t.kept(st.count, size(st.totalBytes || 0), st.files || 0)}</div>}
        {st.firstPending && (
          <div style={{ marginTop: 8, padding: '8px 10px', borderRadius: 6, background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.3)' }}>
            <div style={{ fontSize: 11.5, fontWeight: 700, color: '#f59e0b' }}>{t.firstTitle}</div>
            <div style={{ ...muted, marginTop: 2 }}>{t.firstHint}</div>
          </div>
        )}
        {copies.length > 1 && (
          <div style={{ ...muted, marginTop: 10, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span>{t.pick}</span>
            <select style={{ ...input, width: 'auto', fontSize: 11.5, padding: '3px 6px' }} value={pick} disabled={busy} onChange={(e) => { setPick(e.target.value); setRestoreCode(null); setMsg(null); }}>
              <option value="">{`${when(copies[0].at)} (${t.pickNewest})`}</option>
              {copies.slice(1).map((b) => <option key={b.id} value={b.id}>{`${when(b.at)} (${size(b.sizeBytes)})${b.opens ? '' : ` - ${t.pickOther}`}`}</option>)}
            </select>
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
          <button style={btn(!st.firstPending)} disabled={busy} onClick={() => backupNow(false)}>{busy ? t.working : t.backupNow}</button>
          <button style={btn(false)} disabled={busy || !copies.length} onClick={test}>{t.testRestore}</button>
          <button style={btn(!!st.firstPending)} disabled={busy || !copies.length} onClick={() => restore(null)}>{t.restore}</button>
        </div>
        {confirmFirst && (
          <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 6, background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.3)' }}>
            <div style={{ ...muted, color: '#ef4444' }}>{t.firstConfirm}</div>
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button style={btn(false)} disabled={busy} onClick={() => backupNow(true)}>{t.firstGo}</button>
              <button style={btn(false)} disabled={busy} onClick={() => setConfirmFirst(false)}>{t.cancel}</button>
            </div>
          </div>
        )}
        {restoreCode != null && (
          <div style={{ marginTop: 10 }}>
            <div style={{ ...muted, marginBottom: 4 }}>{otherCode ? t.restoreOtherCode : t.restoreNeedsCode}</div>
            <input style={input} value={restoreCode} placeholder={t.codePlaceholder} onChange={(e) => setRestoreCode(e.target.value)} autoComplete="off" spellCheck={false} />
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button style={btn(true)} disabled={busy || restoreCode.trim().length < 25} onClick={() => restore(restoreCode)}>{t.restoreGo}</button>
              <button style={btn(false)} disabled={busy} onClick={() => setRestoreCode(null)}>{t.cancel}</button>
            </div>
          </div>
        )}
        {history.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <div style={{ ...muted, fontWeight: 700 }}>{t.history}</div>
            {history.slice(0, 5).map((h) => (
              <div key={h.id} style={{ ...muted, display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span>{when(h.finished_at || h.started_at)}</span>
                <span style={{ color: h.status === 'ok' ? '#22c55e' : h.status === 'partial' ? '#f59e0b' : '#ef4444' }}>
                  {h.status === 'ok' ? t.statusOk : h.status === 'partial' ? t.statusPartial : `${t.statusFailed}: ${err(h.error)}`}
                </span>
              </div>
            ))}
          </div>
        )}
        <div style={{ marginTop: 12 }}><button style={link} disabled={busy} onClick={erase}>{t.erase}</button></div>
      </div>
    );
  }

  return (
    <div style={card}>
      <div style={{ fontSize: 12.5, fontWeight: 700, color: '#f97316', marginBottom: 4 }}>{t.title}</div>
      <div style={{ ...muted, marginBottom: 10 }}>{t.intro}</div>
      {body}
      {msg && <div style={{ fontSize: 11.5, marginTop: 10, color: msg.ok ? '#22c55e' : '#ef4444', lineHeight: 1.5 }}>{msg.ok || msg.err}</div>}
    </div>
  );
}
