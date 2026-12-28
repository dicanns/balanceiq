// Cloud backup: what each route does, with no network of its own.
//
// index.ts checks the sign-in and hands every route the company it belongs to
// (`who.orgId`, never taken from the request) and a `store`: the database and
// the storage, narrowed to what a backup needs. The tests run these same routes
// on a store kept in memory (src/__tests__/backup/cloudBackup.test.js), so what
// is tested is what is deployed.
//
// A store method that fails throws; nothing here swallows it, and index.ts
// answers 500 without passing anything on. A route answers { status, body }.
import * as core from './core.js';

const reply = (body, status = 200) => ({ status, body });
const invalid = () => reply({ error: 'invalid' }, 400);
const forbidden = () => reply({ error: 'forbidden' }, 403);
// A copy or a document the company does not hold (any more).
const gone = () => reply({ error: 'gone' }, 404);
const newestFirst = (a, b) => String(b.created_at).localeCompare(String(a.created_at));

export function createRoutes(store, { now = () => new Date(), newId = () => crypto.randomUUID() } = {}) {
  const finished = async (orgId) => (await store.backupsOf(orgId)).filter((b) => b.completed_at).sort(newestFirst);

  async function status(who) {
    const key = await store.keyGet(who.orgId);
    const list = await finished(who.orgId);
    return reply({
      key: key ? { key_id: key.key_id, salt: key.salt, kdf: key.kdf, created_at: key.created_at } : null,
      // The newest copy the current key opens: a copy sealed with a code the
      // owner has since replaced does not count as "the last backup".
      last: (key && list.find((b) => b.key_id === key.key_id)) || null,
      count: list.length,
      total_bytes: list.reduce((s, b) => s + Number(b.size_bytes || 0), 0),
      files: await store.filesCount(who.orgId),
    });
  }

  // The key record: what a second computer needs to work the key out again from
  // the recovery code (the salt and the settings), and the id that tells a right
  // code from a wrong one. Never the key, never the code.
  async function setKey(who, body) {
    const kdf = core.cleanKdf(body.kdf);
    if (!core.isKeyId(body.key_id) || !core.isSalt(body.salt) || !kdf) return invalid();
    const existing = await store.keyGet(who.orgId);
    if (existing && existing.key_id === body.key_id) return reply({ ok: true, key_id: existing.key_id });
    // A new code makes the copies sealed with the old one unreadable unless the
    // owner still has the old code: the app asks first, and only the owner or
    // an administrator of the account may do it.
    if (existing && body.replace !== true) return reply({ error: 'key_exists', key_id: existing.key_id }, 409);
    if (existing && !who.canManage) return forbidden();
    await store.keyPut(who.orgId, { key_id: body.key_id, salt: body.salt, kdf }, now().toISOString());
    return reply({ ok: true, key_id: body.key_id });
  }

  async function begin(who, body) {
    if (!core.isSize(body.size_bytes, core.MAX_BACKUP_BYTES)) return reply({ error: 'too_large' }, 413);
    if (!core.isSha256(body.sha256) || !Number.isInteger(body.schema_version) || !core.isKeyId(body.key_id)) return invalid();
    const key = await store.keyGet(who.orgId);
    if (!key || key.key_id !== body.key_id) return reply({ error: 'key_mismatch' }, 409);
    const id = newId();
    const path = core.backupPath(who.orgId, id);
    await store.backupInsert(who.orgId, {
      id, company_id: core.cleanText(body.company_id, 64) || null,
      size_bytes: body.size_bytes, sha256: body.sha256, schema_version: body.schema_version,
      app_version: core.cleanText(body.app_version, 32) || 'unknown', key_id: body.key_id, object_path: path,
      created_at: now().toISOString(), completed_at: null,
    });
    // Each copy has a path of its own, so the link can write it once and can
    // never write over a copy that already counts.
    return reply({ id, url: await store.uploadLink(path, { upsert: false }) });
  }

  // Older copies go only once the new one counts. A failure here leaves more
  // copies than needed, never fewer: it is tried again at the next backup.
  async function thinOut(orgId) {
    try {
      const all = await store.backupsOf(orgId);
      const nowMs = now().getTime();
      const erase = new Set([
        ...core.backupsToErase(all.filter((r) => r.completed_at), { nowMs }),
        ...core.stalePending(all, nowMs),
      ]);
      const old = all.filter((r) => erase.has(r.id));
      if (!old.length) return 0;
      // The row goes only once its file is gone, so nothing is left behind unseen.
      await store.objectsRemove(old.map((r) => r.object_path));
      await store.backupsDelete(orgId, old.map((r) => r.id));
      return old.length;
    } catch (_) { return 0; }
  }

  async function commit(who, body) {
    if (!core.isUuid(body.id)) return invalid();
    const row = await store.backupGet(who.orgId, body.id);
    if (!row) return gone();
    if (!row.completed_at) {
      const size = await store.objectSize(row.object_path);
      if (size === null) return reply({ error: 'not_uploaded' }, 409);
      if (size !== Number(row.size_bytes)) {
        await store.objectsRemove([row.object_path]);
        await store.backupsDelete(who.orgId, [row.id]);
        return reply({ error: 'size_mismatch' }, 409);
      }
      await store.backupComplete(who.orgId, row.id, now().toISOString());
    }
    return reply({ ok: true, id: row.id, removed: await thinOut(who.orgId) });
  }

  const shown = ({ object_path: _path, org_id: _org, company_id: _company, completed_at: _done, ...rest }) => rest;

  async function list(who) {
    return reply({ backups: (await finished(who.orgId)).slice(0, core.LIST_LIMIT).map(shown) });
  }

  async function download(who, body) {
    if (!core.isUuid(body.id)) return invalid();
    const row = await store.backupGet(who.orgId, body.id);
    if (!row || !row.completed_at) return gone();
    return reply({ ...shown(row), url: await store.downloadLink(row.object_path, core.DOWNLOAD_SECONDS) });
  }

  // ── Vault documents: sent once each, named by the hash of their content ───

  function hashesOf(body) {
    const hashes = body.hashes;
    if (!Array.isArray(hashes) || hashes.length > core.MAX_HASHES_PER_CALL || !hashes.every(core.isSha256)) return null;
    return [...new Set(hashes)];
  }

  // The documents the cloud does not hold sealed with this key. One sealed with
  // a code the owner has since replaced counts as missing: it is sent again,
  // sealed with the new one, or no restore could ever open it.
  async function filesMissing(who, body) {
    const hashes = hashesOf(body);
    if (!hashes || !core.isKeyId(body.key_id)) return invalid();
    if (!hashes.length) return reply({ missing: [] });
    const have = new Set(await store.filesHave(who.orgId, hashes, body.key_id));
    return reply({ missing: hashes.filter((h) => !have.has(h)) });
  }

  async function filesBegin(who, body) {
    if (!core.isSize(body.size_bytes, core.MAX_SEALED_FILE_BYTES)) return reply({ error: 'too_large' }, 413);
    if (!core.isSha256(body.sha256) || !core.isKeyId(body.key_id)) return invalid();
    const key = await store.keyGet(who.orgId);
    if (!key || key.key_id !== body.key_id) return reply({ error: 'key_mismatch' }, 409);
    const path = core.filePath(who.orgId, body.sha256);
    await store.fileUpsert(who.orgId, {
      sha256: body.sha256, size_bytes: body.size_bytes, key_id: body.key_id, object_path: path,
      created_at: now().toISOString(), completed_at: null,
    });
    // A document keeps one path (its hash): sealed again with a new key, it
    // takes the place of the copy nobody can open any more.
    return reply({ sha256: body.sha256, url: await store.uploadLink(path, { upsert: true }) });
  }

  async function filesCommit(who, body) {
    if (!core.isSha256(body.sha256)) return invalid();
    const row = await store.fileGet(who.orgId, body.sha256);
    if (!row) return gone();
    const size = await store.objectSize(row.object_path);
    if (size === null) return reply({ error: 'not_uploaded' }, 409);
    if (size !== Number(row.size_bytes)) return reply({ error: 'size_mismatch' }, 409);
    await store.fileComplete(who.orgId, row.sha256, now().toISOString());
    return reply({ ok: true, sha256: row.sha256 });
  }

  async function filesDownload(who, body) {
    if (!core.isSha256(body.sha256)) return invalid();
    const row = await store.fileGet(who.orgId, body.sha256);
    if (!row || !row.completed_at) return gone();
    return reply({ sha256: row.sha256, size_bytes: row.size_bytes, key_id: row.key_id, url: await store.downloadLink(row.object_path, core.DOWNLOAD_SECONDS) });
  }

  // The owner's right to have everything erased: every copy, every document and
  // the key record of the company. Files first, in small batches, each row only
  // once its file is gone; then whatever is left in the company's folders with
  // no row pointing at it; the key record last. Anything that fails stops the
  // route with an error, and the same request can be made again.
  async function erase(who, body) {
    if (body.confirm !== 'erase') return invalid();
    if (!who.canManage) return forbidden();
    let erased = 0;
    for (let turn = 0; turn < 1000; turn += 1) {
      const rows = (await store.backupsOf(who.orgId)).slice(0, core.ERASE_BATCH);
      if (!rows.length) break;
      await store.objectsRemove(rows.map((r) => r.object_path));
      await store.backupsDelete(who.orgId, rows.map((r) => r.id));
      erased += rows.length;
    }
    for (let turn = 0; turn < 10000; turn += 1) {
      const rows = await store.filesPage(who.orgId, core.ERASE_BATCH);
      if (!rows.length) break;
      await store.objectsRemove(rows.map((r) => r.object_path));
      await store.filesDelete(who.orgId, rows.map((r) => r.sha256));
      erased += rows.length;
    }
    for (const folder of [`${who.orgId}/backups`, `${who.orgId}/files`]) {
      for (let turn = 0; turn < 10000; turn += 1) {
        const names = await store.objectsList(folder, core.ERASE_BATCH);
        if (!names.length) break;
        await store.objectsRemove(names.map((n) => `${folder}/${n}`));
        erased += names.length;
      }
    }
    if ((await store.backupsOf(who.orgId)).length || (await store.filesPage(who.orgId, 1)).length) throw new Error('erase_incomplete');
    await store.keyDelete(who.orgId);
    return reply({ ok: true, erased });
  }

  return {
    '/status': status,
    '/key': setKey,
    '/begin': begin,
    '/commit': commit,
    '/list': list,
    '/download': download,
    '/files/missing': filesMissing,
    '/files/begin': filesBegin,
    '/files/commit': filesCommit,
    '/files/download': filesDownload,
    '/erase': erase,
  };
}
