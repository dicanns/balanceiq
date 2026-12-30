// The cloud backup, as the main process runs it.
//
// Once a day the whole of a company's books (the same content as the local
// backup file) is sealed on this computer with the owner's key and sent to
// private storage; the documents of the vault follow, once each. "Test restore"
// brings a copy back and rebuilds it beside the live books, without touching
// them. A restore replaces the books through the same path as a backup file.
//
// The key never leaves the computer: see src/backup/backupCrypto.mjs. This
// file holds no secret of its own and does no input or output itself: the
// caller hands it the functions that reach the cloud, the keychain, the books
// and the vault, so the whole flow can be tested without any of them.
// Nothing here throws to the caller: every method answers { ok, ... }.

import {
  newRecoveryCode, validRecoveryCode, deriveKey, seal, open, readHeader, sha256Hex, KDF,
  ERR_WRONG_CODE, ERR_DAMAGED, ERR_NOT_A_BACKUP,
} from './backupCrypto.mjs';

// Keep in step with supabase/functions/company-backup/core.js. A sealed file
// stays under 50 MB, the most the storage takes on its smallest plan.
export const MAX_BACKUP_BYTES = 48 * 1024 * 1024;
export const MAX_FILE_BYTES = 48 * 1024 * 1024;         // a document, before sealing
export const MAX_SEALED_FILE_BYTES = 49 * 1024 * 1024;  // the same, sealed
export const HASHES_PER_CALL = 100;
// While the app is open the books are looked at every CHECK_EVERY_HOURS: a copy
// is sent when something changed since the last one, and in any case once the
// last copy is BACKUP_EVERY_HOURS old. The screen warns after WARN_DAYS.
export const CHECK_EVERY_HOURS = 4;
export const BACKUP_EVERY_HOURS = 20;
export const WARN_DAYS = 3;

// What the books hold, whatever the moment the backup was made: the history of
// the backups themselves is left out, or every backup would change the books.
export function contentHash(data) {
  const { cloud_backup_log: _log, ...tables } = (data && data.sqlite) || {};
  return sha256Hex(Buffer.from(JSON.stringify(tables), 'utf8'));
}

// A link the cloud signed for one file: this project's storage, over https, and
// nothing else. A link is never logged and never shown.
export function isStorageLink(url, origin) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' && u.origin === origin && u.pathname.startsWith('/storage/v1/object/');
  } catch (_) { return false; }
}

// What the cloud refused, in the words the screen has a sentence for.
function refusalOf(r) {
  if (!r || r.status === 0) return 'unreachable';
  if (r.status === 401) return 'signed_out';
  const code = r.data && typeof r.data.error === 'string' ? r.data.error : '';
  if (r.status === 403 && code === 'plan') return 'plan';
  if (r.status === 403) return 'not_allowed';
  if (r.status === 404 && code === 'gone') return 'gone';
  if (['key_exists', 'key_mismatch', 'too_large', 'not_uploaded', 'size_mismatch'].includes(code)) return code;
  // The service answered and could not finish: not the same as no answer.
  if (r.status >= 500) return 'cloud_failed';
  return 'unreachable';
}

// A copy sealed with a recovery code other than the one this computer holds.
const ERR_OTHER_CODE = 'ERR_BACKUP_OTHER_CODE';

const cryptoError = (err) => {
  const m = String(err?.message ?? err);
  if (m === ERR_WRONG_CODE) return 'wrong_code';
  if (m === ERR_OTHER_CODE) return 'other_code';
  if (m === ERR_DAMAGED || m === ERR_NOT_A_BACKUP) return 'damaged';
  return null;
};

export function createCloudBackup({
  call,            // (token, route, body) => { ok, status, data }: the company-backup function
  putBytes,        // (url, Buffer) => { ok, status }
  getBytes,        // (url, maxBytes) => { ok, status, bytes }
  storageOrigin,   // 'https://<project>.supabase.co'
  buildBackup,     // () => the backup object (as the local backup file holds it)
  keyStore,        // { get() => { keyId, salt, kek, auto } | null, set(key), clear(), ready?() }: the keychain
  vault,           // { list() => [{ sha256, size, relPath }], read(relPath) => Buffer, has(relPath), write(relPath, Buffer) }
  checkRestore,    // (data) => report: rebuilds the backup beside the live books
  applyRestore,    // (data) => { ok } | { ok:false, error }: replaces the books
  afterApply = () => {}, // () => void: the books were just replaced (the screen is shown them at once)
  log = () => {},  // (entry) => void: the local history of backups
  lastGood = () => null, // () => { finishedAt, contentSha256 } | null: the last backup this computer sent
  appVersion = '',
  companyId = null,
  now = () => new Date(),
}) {
  const localKey = () => {
    try {
      const k = keyStore.get();
      if (!k || !k.keyId || !k.salt || !k.kek) return null;
      return { keyId: k.keyId, salt: k.salt, kek: Buffer.isBuffer(k.kek) ? k.kek : Buffer.from(String(k.kek), 'base64'), auto: k.auto === true };
    } catch (_) { return null; }
  };
  // `auto`: this computer's books are the ones the cloud copies follow. True
  // on the computer that set the backup up, after a backup the owner asked for,
  // and after a restore. False on a computer that was only given the code while
  // the cloud already held copies: until the owner restores or backs up from
  // it, nothing is sent on its own, so empty books on a new computer never
  // take the place of the real ones.
  const keepKey = (key, auto) => keyStore.set({ keyId: key.keyId, salt: key.salt, kek: key.kek.toString('base64'), auto: auto === true });
  const keychainReady = () => { try { return typeof keyStore.ready !== 'function' || keyStore.ready() === true; } catch (_) { return false; } };

  async function cloud(token, route, body = {}) {
    let r;
    try { r = await call(token, route, body); } catch (_) { r = null; }
    if (r && r.ok && r.data) return { ok: true, data: r.data };
    return { ok: false, error: refusalOf(r) };
  }

  // Where things stand: is a key set, does this computer hold it, when was the
  // last copy that reached the cloud.
  async function status(token) {
    const r = await cloud(token, '/status');
    if (!r.ok) return r;
    const key = localKey();
    const cloudKey = r.data.key || null;
    const last = r.data.last || null;
    const ageDays = last ? Math.floor((now().getTime() - Date.parse(last.created_at)) / 86400000) : null;
    return {
      ok: true,
      configured: !!cloudKey,
      // 'ready': this computer can back up. 'locked': a key exists and this
      // computer does not hold it (the recovery code is needed once).
      state: !cloudKey ? 'not_set_up' : (key && key.keyId === cloudKey.key_id ? 'ready' : 'locked'),
      last: last ? { id: last.id, at: last.created_at, sizeBytes: Number(last.size_bytes) || 0, appVersion: last.app_version } : null,
      ageDays,
      overdue: !!cloudKey && (ageDays == null || ageDays >= WARN_DAYS),
      // This computer holds the key and has not yet restored or backed up.
      firstPending: !!cloudKey && !!key && key.keyId === cloudKey.key_id && !key.auto,
      count: r.data.count || 0,
      totalBytes: Number(r.data.total_bytes) || 0,
      files: r.data.files || 0,
    };
  }

  // A recovery code to show the owner. Nothing is kept until setUp is called
  // with it, once the owner has confirmed the code is written down.
  const proposeCode = () => ({ ok: true, code: newRecoveryCode() });

  // First setup: the key is worked out from the code, its record (never the key)
  // goes to the cloud, and the key is kept in this computer's keychain.
  async function setUp(token, code, { replace = false } = {}) {
    if (!validRecoveryCode(code)) return { ok: false, error: 'wrong_code' };
    // Before anything reaches the cloud: a key this computer cannot keep would
    // lock every other computer out and leave this one with nothing.
    if (!keychainReady()) return { ok: false, error: 'keychain' };
    let key;
    try { key = deriveKey(code); } catch (err) { return { ok: false, error: cryptoError(err) || 'failed' }; }
    const r = await cloud(token, '/key', { key_id: key.keyId, salt: key.salt, kdf: key.kdf, replace: replace === true });
    if (!r.ok) return r;
    try { keepKey(key, true); } catch (_) { return { ok: false, error: 'keychain' }; }
    return { ok: true, keyId: key.keyId };
  }

  // A second computer, or this one after a reinstall: the owner types the code.
  async function unlock(token, code) {
    if (!validRecoveryCode(code)) return { ok: false, error: 'wrong_code' };
    const r = await cloud(token, '/status');
    if (!r.ok) return r;
    const cloudKey = r.data.key;
    if (!cloudKey) return { ok: false, error: 'not_set_up' };
    let key;
    try { key = deriveKey(code, cloudKey.salt); } catch (err) { return { ok: false, error: cryptoError(err) || 'failed' }; }
    if (key.keyId !== cloudKey.key_id) return { ok: false, error: 'wrong_code' };
    // With copies already in the cloud, this computer sends nothing on its own
    // until the owner restores or backs up from it (see keepKey).
    const empty = !r.data.last && !(Number(r.data.count) > 0);
    try { keepKey(key, empty); } catch (_) { return { ok: false, error: 'keychain' }; }
    return { ok: true, keyId: key.keyId, firstPending: !empty };
  }

  async function send(url, bytes) {
    if (!isStorageLink(url, storageOrigin)) return false;
    try { const r = await putBytes(url, bytes); return !!(r && r.ok); } catch (_) { return false; }
  }

  // The documents the cloud does not hold yet, sealed and sent one by one. A
  // document that cannot be read or sent is counted and tried again next time.
  async function sendVault(token, key) {
    let docs = [];
    try { docs = (vault.list() || []).filter((d) => d && /^[0-9a-f]{64}$/.test(String(d.sha256)) && d.relPath); } catch (_) { docs = []; }
    const byHash = new Map(docs.map((d) => [d.sha256, d]));
    const hashes = [...byHash.keys()];
    const out = { total: hashes.length, sent: 0, failed: 0 };
    for (let i = 0; i < hashes.length; i += HASHES_PER_CALL) {
      // Asked with the key: a document sealed with a code since replaced counts as missing.
      const r = await cloud(token, '/files/missing', { hashes: hashes.slice(i, i + HASHES_PER_CALL), key_id: key.keyId });
      if (!r.ok) { out.failed += Math.min(HASHES_PER_CALL, hashes.length - i); continue; }
      for (const sha256 of r.data.missing || []) {
        const doc = byHash.get(sha256);
        let ok = false;
        try {
          const plain = vault.read(doc.relPath);
          // A file changed on disk since it was filed is not the document the books point to.
          if (Buffer.isBuffer(plain) && plain.length <= MAX_FILE_BYTES && sha256Hex(plain) === sha256) {
            const sealed = seal(plain, key, { kind: 'vault' });
            const b = await cloud(token, '/files/begin', { sha256, size_bytes: sealed.length, key_id: key.keyId });
            if (b.ok && await send(b.data.url, sealed)) ok = (await cloud(token, '/files/commit', { sha256 })).ok;
          }
        } catch (_) { ok = false; }
        if (ok) out.sent += 1; else out.failed += 1;
      }
    }
    return out;
  }

  // One backup: build, seal, send, confirm, then the vault.
  //   unchangedSince  a content hash: when the books still hold exactly this,
  //                   nothing is sent (the automatic run, within the day)
  //   confirmFirst    the owner said yes to "make this computer's books the
  //                   latest copy", on a computer that was only given the code
  async function run(token, { reason = 'manual', unchangedSince = null, confirmFirst = false } = {}) {
    const startedAt = now().toISOString();
    const fail = (error, extra = {}) => {
      try { log({ startedAt, finishedAt: now().toISOString(), status: 'failed', error, reason, ...extra }); } catch (_) {}
      return { ok: false, error };
    };
    const key = localKey();
    if (!key) return fail('locked');
    if (!key.auto) {
      if (reason !== 'manual') return { ok: true, skipped: 'first' };
      if (!confirmFirst) return { ok: false, error: 'confirm_first' };
    }
    let sealed, data, contentSha256;
    try {
      data = buildBackup();
      contentSha256 = contentHash(data);
      if (unchangedSince && contentSha256 === unchangedSince) return { ok: true, skipped: 'unchanged' };
      sealed = seal(Buffer.from(JSON.stringify(data), 'utf8'), key, { kind: 'backup', createdAt: startedAt });
    } catch (_) { return fail('build_failed'); }
    if (sealed.length > MAX_BACKUP_BYTES) return fail('too_large', { sizeBytes: sealed.length });
    const sha256 = sha256Hex(sealed);

    const b = await cloud(token, '/begin', {
      size_bytes: sealed.length, sha256, schema_version: Number(data.schemaVersion) || 0,
      app_version: appVersion, key_id: key.keyId, company_id: companyId,
    });
    if (!b.ok) return fail(b.error === 'key_mismatch' ? 'locked' : b.error);
    // A cut connection stops here: nothing was confirmed, so the cloud keeps the
    // last good copy and forgets this one.
    if (!(await send(b.data.url, sealed))) return fail('upload_failed', { sizeBytes: sealed.length });
    const c = await cloud(token, '/commit', { id: b.data.id });
    if (!c.ok) return fail(c.error, { sizeBytes: sealed.length });
    // From here this computer's books are the ones the cloud follows.
    if (!key.auto) { try { keepKey(key, true); } catch (_) { /* asked again next time */ } }

    const files = await sendVault(token, key);
    const finishedAt = now().toISOString();
    try {
      log({ startedAt, finishedAt, status: files.failed ? 'partial' : 'ok', reason, backupId: b.data.id, sizeBytes: sealed.length, sha256, contentSha256, filesSent: files.sent, filesFailed: files.failed });
    } catch (_) {}
    return { ok: true, id: b.data.id, at: finishedAt, sizeBytes: sealed.length, files };
  }

  // The automatic run. Nothing is asked of the cloud when this computer sent a
  // copy a short while ago; within the day a copy is sent only when the books
  // changed; past that one is sent anyway, so "last full backup" stays current.
  // The answer always says whether the owner should be told something
  // (`attention`): the backups stopping must never go unseen.
  //   'locked'   a key exists and this computer does not hold it
  //   'first'    this computer holds the key and has not restored or backed up yet
  //   'failed'   the copy could not be sent (with `error`)
  //   'overdue'  no copy for WARN_DAYS or more
  async function runIfDue(token) {
    const hoursSince = (iso) => (iso ? (now().getTime() - Date.parse(iso)) / 3600000 : Infinity);
    let mine = null;
    try { mine = lastGood(); } catch (_) { mine = null; }
    const key = localKey();
    if (key && key.auto && hoursSince(mine?.finishedAt) < CHECK_EVERY_HOURS) return { ok: true, skipped: 'fresh', attention: null };
    const s = await status(token);
    if (!s.ok) {
      // Offline or signed out: said only once the last copy this computer sent is old.
      const stale = !!key && hoursSince(mine?.finishedAt) >= WARN_DAYS * 24;
      return { ...s, attention: stale ? 'overdue' : null };
    }
    if (s.state === 'not_set_up') return { ok: true, skipped: s.state, attention: null };
    if (s.state === 'locked') return { ok: true, skipped: s.state, attention: 'locked' };
    if (s.firstPending) return { ok: true, skipped: 'first', attention: 'first' };
    const age = hoursSince(s.last?.at);
    if (age < CHECK_EVERY_HOURS) return { ok: true, skipped: 'fresh', attention: null };
    const r = await run(token, { reason: 'auto', unchangedSince: age < BACKUP_EVERY_HOURS ? (mine?.contentSha256 || null) : null });
    if (!r.ok) return { ...r, attention: s.overdue ? 'overdue' : 'failed' };
    return { ...r, attention: null };
  }

  // The copy sent as the app closes: only from a computer that already backs
  // up, and only when the books changed since its last copy. Nothing is asked of
  // the cloud first, so a quit with nothing new costs no wait.
  async function runAtQuit(token) {
    const key = localKey();
    if (!key) return { ok: true, skipped: 'locked' };
    if (!key.auto) return { ok: true, skipped: 'first' };
    let mine = null;
    try { mine = lastGood(); } catch (_) { mine = null; }
    return run(token, { reason: 'quit', unchangedSince: mine?.contentSha256 || null });
  }

  async function list(token) {
    const r = await cloud(token, '/list');
    if (!r.ok) return r;
    const key = localKey();
    return {
      ok: true,
      backups: (r.data.backups || []).map((b) => ({
        id: b.id, at: b.created_at, sizeBytes: Number(b.size_bytes) || 0, schemaVersion: b.schema_version, appVersion: b.app_version,
        // false: sealed with a recovery code other than the one this computer holds
        opens: !!key && b.key_id === key.keyId,
      })),
    };
  }

  // Opens a sealed file as the kind it is expected to be: with the key kept
  // on this computer when it is the one that sealed it, otherwise with the code
  // the owner typed (worked out once per file key record: it takes a moment).
  function opener(code) {
    const derived = new Map();
    return (bytes, kind) => {
      const { header } = readHeader(bytes);
      const local = localKey();
      if (local && local.keyId === header.keyId) return { plain: open(bytes, { kek: local.kek, kind }).plain, keyId: header.keyId };
      if (!code) throw new Error(local ? ERR_OTHER_CODE : ERR_WRONG_CODE);
      const kdf = header.kdf || {};
      if (kdf.name !== KDF.name || kdf.N !== KDF.N || kdf.r !== KDF.r || kdf.p !== KDF.p) throw new Error(ERR_DAMAGED);
      if (!derived.has(kdf.salt)) derived.set(kdf.salt, deriveKey(code, kdf.salt));
      const key = derived.get(kdf.salt);
      if (key.keyId !== header.keyId) throw new Error(ERR_WRONG_CODE);
      return { plain: open(bytes, { kek: key.kek, kind }).plain, keyId: header.keyId };
    };
  }

  // Bring one backup down and open it. `code` is only needed on a computer that
  // does not hold the key that sealed it. The newest copy when no id is given.
  async function fetchBackup(token, id, openSealed) {
    let backupId = id;
    if (!backupId) {
      const l = await list(token);
      if (!l.ok) return l;
      if (!l.backups.length) return { ok: false, error: 'no_backup' };
      backupId = l.backups[0].id;
    }
    const d = await cloud(token, '/download', { id: backupId });
    if (!d.ok) return d;
    if (!isStorageLink(d.data.url, storageOrigin)) return { ok: false, error: 'unreachable' };
    let got;
    try { got = await getBytes(d.data.url, MAX_BACKUP_BYTES); } catch (_) { got = null; }
    if (!got || !got.ok || !Buffer.isBuffer(got.bytes)) return { ok: false, error: 'download_failed' };
    if (sha256Hex(got.bytes) !== d.data.sha256) return { ok: false, error: 'damaged' };
    let opened;
    try { opened = openSealed(got.bytes, 'backup'); } catch (err) { return { ok: false, error: cryptoError(err) || 'damaged' }; }
    let data;
    try { data = JSON.parse(opened.plain.toString('utf8')); } catch (_) { return { ok: false, error: 'damaged' }; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'damaged' };
    return { ok: true, id: backupId, at: d.data.created_at, sizeBytes: got.bytes.length, keyId: opened.keyId, data };
  }

  // The documents a backup points to: { sha256, relPath }.
  const documentsOf = (data) => ((data && data.sqlite && data.sqlite.source_documents) || [])
    .filter((d) => d && /^[0-9a-f]{64}$/.test(String(d.sha256)) && d.file_path)
    .map((d) => ({ sha256: d.sha256, relPath: d.file_path }));

  // How many of a copy's documents the cloud lacks, sealed with the key that
  // sealed the copy (a restore of it could open no other).
  async function documentsMissingInCloud(token, docs, keyId) {
    const hashes = [...new Set(docs.map((d) => d.sha256))];
    let missing = 0;
    for (let i = 0; i < hashes.length; i += HASHES_PER_CALL) {
      const r = await cloud(token, '/files/missing', { hashes: hashes.slice(i, i + HASHES_PER_CALL), key_id: keyId });
      if (!r.ok) return null;
      missing += (r.data.missing || []).length;
    }
    return { total: hashes.length, missing };
  }

  // "Test restore": the newest copy (or the one named) is brought down, opened
  // and rebuilt beside the live books, which are not touched.
  async function testRestore(token, { id = null, code = null } = {}) {
    const f = await fetchBackup(token, id, opener(code));
    if (!f.ok) return f;
    let report;
    try { report = checkRestore(f.data); } catch (err) { return { ok: false, error: 'restore_check_failed', detail: String(err?.message ?? err) }; }
    const documents = await documentsMissingInCloud(token, documentsOf(f.data), f.keyId);
    return { ok: true, id: f.id, at: f.at, sizeBytes: f.sizeBytes, report, documents };
  }

  // A real restore: the books are replaced (applyRestore keeps a safety copy
  // and asks the owner first), the screen is shown the restored books at once,
  // then the documents the vault lacks are fetched.
  async function restore(token, { id = null, code = null } = {}) {
    const openSealed = opener(code);
    const f = await fetchBackup(token, id, openSealed);
    if (!f.ok) return f;
    // The code just opened a copy: this computer can keep the key from now on.
    if (code && !localKey()) { try { await unlock(token, code); } catch (_) { /* the restore goes on */ } }
    let applied;
    try { applied = await applyRestore(f.data); } catch (err) { return { ok: false, error: 'restore_failed', detail: String(err?.message ?? err) }; }
    if (!applied || applied.ok === false) return { ok: false, error: applied?.error || 'restore_failed', cancelled: !!applied?.cancelled, detail: applied?.detail };
    // The screen still holds the books as they were: it is reloaded before the
    // documents come down, or anything it saved meanwhile would land in the
    // restored books.
    try { await afterApply(); } catch (_) { /* the restore is done either way */ }
    // These books are now the ones the cloud copies follow.
    const kept = localKey();
    if (kept && !kept.auto) { try { keepKey(kept, true); } catch (_) { /* asked again at the next backup */ } }
    const docs = documentsOf(f.data);
    const out = { total: docs.length, fetched: 0, present: 0, failed: 0 };
    for (const doc of docs) {
      let ok = false;
      try {
        if (vault.has(doc.relPath)) { out.present += 1; continue; }
        const d = await cloud(token, '/files/download', { sha256: doc.sha256 });
        if (d.ok && isStorageLink(d.data.url, storageOrigin)) {
          const got = await getBytes(d.data.url, MAX_SEALED_FILE_BYTES);
          if (got && got.ok && Buffer.isBuffer(got.bytes)) {
            const { plain } = openSealed(got.bytes, 'vault');
            if (sha256Hex(plain) === doc.sha256) { vault.write(doc.relPath, plain); ok = true; }
          }
        }
      } catch (_) { ok = false; }
      if (ok) out.fetched += 1; else out.failed += 1;
    }
    return { ok: true, id: f.id, at: f.at, documents: out };
  }

  // This computer forgets the key (the cloud copies stay; the code opens them).
  function forgetKey() {
    try { keyStore.clear(); return { ok: true }; } catch (_) { return { ok: false, error: 'keychain' }; }
  }

  // Everything the cloud holds for this company is erased (every copy, every
  // document, the key record), then this computer forgets the key. The books on
  // the computer are not touched.
  async function eraseAll(token) {
    const r = await cloud(token, '/erase', { confirm: 'erase' });
    if (!r.ok) return r;
    forgetKey();
    return { ok: true, erased: r.data.erased || 0 };
  }

  return { status, proposeCode, setUp, unlock, run, runIfDue, runAtQuit, list, testRestore, restore, forgetKey, eraseAll };
}
