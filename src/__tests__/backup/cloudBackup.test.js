/**
 * CBK: the cloud backup.
 *   CBK-001  the recovery code and the key worked out from it
 *   CBK-002  sealing: a wrong code, a damaged file, a file that is not a backup
 *   CBK-003  the cloud's own rules: which copies are kept, what a request may hold
 *   CBK-004  setting up, and unlocking on a second computer
 *   CBK-005  a backup: sealed before it leaves, confirmed, the vault once each
 *   CBK-006  failures leave the last good copy in place
 *   CBK-007  test restore and restore
 *   CBK-008  only this project's storage is ever written to or read from
 *
 *   CBK-009  a real company backed up, lost, and restored on a clean install
 *   CBK-010  wiring
 *   CBK-011  what an independent review found: a new computer never replaces
 *            the real books, a new code seals the documents again, erasing
 *            leaves nothing, and a backup that stopped is said
 *
 * The cloud here runs the function's own routes
 * (supabase/functions/company-backup/routes.js) on a database and a storage
 * kept in memory: only the Supabase calls of index.ts are stood in for. The
 * real function has not been deployed or run.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import * as backupCrypto from '../../backup/backupCrypto.mjs';
import * as core from '../../../supabase/functions/company-backup/core.js';
import { createRoutes } from '../../../supabase/functions/company-backup/routes.js';
import {
  createCloudBackup, isStorageLink, contentHash, MAX_BACKUP_BYTES, MAX_FILE_BYTES, MAX_SEALED_FILE_BYTES, HASHES_PER_CALL, CHECK_EVERY_HOURS, BACKUP_EVERY_HOURS, WARN_DAYS,
} from '../../backup/cloudBackup.mjs';
import { createQuitGate, QUIT_BACKUP_WAIT_MS } from '../../backup/quitGate.mjs';

const {
  newRecoveryCode, normalizeRecoveryCode, validRecoveryCode, deriveKey, seal, open, readHeader, sha256Hex,
  ERR_WRONG_CODE, ERR_DAMAGED, ERR_NOT_A_BACKUP, CODE_LENGTH,
} = backupCrypto;

const ORIGIN = 'https://demo.supabase.co';
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ── A cloud kept in memory ───────────────────────────────────────────────────
// The database and the storage as index.ts hands them to the routes. Every
// method is narrowed to the company it is given, as the real ones are.
const ORG = 'org-a';
function fakeCloud() {
  const state = {
    keys: new Map(), backups: [], fileRows: [], objects: new Map(), links: new Map(), calls: [],
    clock: Date.parse('2026-07-01T12:00:00Z'), plan: 'pro', signedIn: true, orgId: ORG, canManage: true,
    failPut: false, failRoute: null, failStore: null,
    get key() { return state.keys.get(ORG) || null; },
    // The documents of the first company, by hash (what the earlier tests read).
    get files() {
      const rows = state.fileRows.filter((f) => f.org_id === ORG);
      return {
        get size() { return rows.length; },
        keys: () => rows.map((f) => f.sha256),
        get: (h) => rows.find((f) => f.sha256 === h),
        delete: (h) => { state.fileRows = state.fileRows.filter((f) => !(f.org_id === ORG && f.sha256 === h)); },
      };
    },
  };
  let n = 0;
  const pathOf = (url) => new URL(url).pathname.split('/company-backups/')[1];
  const guard = (name) => { if (state.failStore === name) throw new Error('store'); };
  const store = {
    keyGet: async (orgId) => { guard('keyGet'); return state.keys.get(orgId) || null; },
    keyPut: async (orgId, key, at) => { guard('keyPut'); state.keys.set(orgId, { ...key, created_at: at }); },
    keyDelete: async (orgId) => { guard('keyDelete'); state.keys.delete(orgId); },
    backupInsert: async (orgId, row) => { guard('backupInsert'); state.backups.push({ ...row, org_id: orgId }); },
    backupGet: async (orgId, id) => { guard('backupGet'); return state.backups.find((b) => b.org_id === orgId && b.id === id) || null; },
    backupsOf: async (orgId) => { guard('backupsOf'); return state.backups.filter((b) => b.org_id === orgId).slice(0, 1000); },
    backupComplete: async (orgId, id, at) => { guard('backupComplete'); state.backups.find((b) => b.org_id === orgId && b.id === id).completed_at = at; },
    backupsDelete: async (orgId, ids) => { guard('backupsDelete'); state.backups = state.backups.filter((b) => !(b.org_id === orgId && ids.includes(b.id))); },
    filesHave: async (orgId, hashes, keyId) => {
      guard('filesHave');
      return state.fileRows.filter((f) => f.org_id === orgId && f.key_id === keyId && f.completed_at && hashes.includes(f.sha256)).map((f) => f.sha256);
    },
    fileUpsert: async (orgId, row) => {
      guard('fileUpsert');
      state.fileRows = state.fileRows.filter((f) => !(f.org_id === orgId && f.sha256 === row.sha256));
      state.fileRows.push({ ...row, org_id: orgId });
    },
    fileGet: async (orgId, h) => { guard('fileGet'); return state.fileRows.find((f) => f.org_id === orgId && f.sha256 === h) || null; },
    fileComplete: async (orgId, h, at) => { guard('fileComplete'); state.fileRows.find((f) => f.org_id === orgId && f.sha256 === h).completed_at = at; },
    filesCount: async (orgId) => { guard('filesCount'); return state.fileRows.filter((f) => f.org_id === orgId && f.completed_at).length; },
    filesPage: async (orgId, limit) => { guard('filesPage'); return state.fileRows.filter((f) => f.org_id === orgId).slice(0, limit); },
    filesDelete: async (orgId, hashes) => { guard('filesDelete'); state.fileRows = state.fileRows.filter((f) => !(f.org_id === orgId && hashes.includes(f.sha256))); },
    uploadLink: async (path, { upsert }) => {
      guard('uploadLink');
      const url = `${ORIGIN}/storage/v1/object/upload/sign/company-backups/${path}?token=t${++n}`;
      state.links.set(url, { upsert });
      return url;
    },
    downloadLink: async (path) => { guard('downloadLink'); return `${ORIGIN}/storage/v1/object/sign/company-backups/${path}?token=d${++n}`; },
    objectSize: async (path) => { guard('objectSize'); return state.objects.has(path) ? state.objects.get(path).length : null; },
    objectsRemove: async (paths) => { guard('objectsRemove'); for (const p of paths) state.objects.delete(p); },
    objectsList: async (folder, limit) => {
      guard('objectsList');
      return [...state.objects.keys()].filter((p) => p.startsWith(`${folder}/`)).slice(0, limit).map((p) => p.slice(folder.length + 1));
    },
  };
  let ids = 0;
  const routes = createRoutes(store, { now: () => new Date(state.clock), newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}` });
  const res = (status, data) => ({ ok: status >= 200 && status < 300, status, data });

  // What index.ts does around a route: the sign-in, the plan, the company.
  async function call(token, route, body = {}) {
    state.calls.push(route);
    if (!state.signedIn || !token) return res(401, { error: 'unauthorized' });
    if (!core.BACKUP_PLANS.includes(state.plan)) return res(403, { error: 'plan' });
    if (state.failRoute === route) return res(500, { error: 'server_error' });
    const handler = routes[route];
    if (!handler) return res(404, { error: 'not_found' });
    try {
      const out = await handler({ orgId: state.orgId, canManage: state.canManage }, JSON.parse(JSON.stringify(body)));
      return res(out.status, out.body);
    } catch (_) { return res(500, { error: 'server_error' }); }
  }
  const putBytes = async (url, bytes) => {
    if (state.failPut) return { ok: false, status: 0 };
    const link = state.links.get(url);
    const path = pathOf(url);
    // A link made without "replace" cannot write over a file that is there.
    if (!link || (!link.upsert && state.objects.has(path))) return { ok: false, status: 400 };
    state.objects.set(path, Buffer.from(bytes));
    return { ok: true, status: 200 };
  };
  const getBytes = async (url) => {
    const obj = state.objects.get(pathOf(url));
    return obj ? { ok: true, status: 200, bytes: Buffer.from(obj) } : { ok: false, status: 404 };
  };
  return { state, store, call, putBytes, getBytes };
}

// One computer: its keychain, its books and its vault.
function computer(cloud, { books = { schemaVersion: 55, sqlite: { kv_store: [{ key: 'a', value: '1' }], source_documents: [] } }, docs = {} } = {}) {
  let kept = null;
  const files = new Map(Object.entries(docs).map(([rel, text]) => [rel, Buffer.from(text)]));
  const logged = [];
  const applied = [];
  const reloaded = [];
  const me = {
    files, logged, applied, reloaded, books, keychain: true,
    get key() { return kept; },
    backup: createCloudBackup({
      call: cloud.call, putBytes: cloud.putBytes, getBytes: cloud.getBytes, storageOrigin: ORIGIN,
      buildBackup: () => ({
        ...me.books,
        sqlite: { ...me.books.sqlite, source_documents: [...files.keys()].map((rel) => ({ sha256: sha256Hex(files.get(rel)), file_path: rel })) },
      }),
      keyStore: { ready: () => me.keychain, get: () => kept, set: (k) => { if (!me.keychain) throw new Error('keychain'); kept = k; }, clear: () => { kept = null; } },
      vault: {
        list: () => [...files.entries()].map(([relPath, buf]) => ({ sha256: sha256Hex(buf), size: buf.length, relPath })),
        read: (rel) => files.get(rel),
        has: (rel) => files.has(rel),
        write: (rel, buf) => { files.set(rel, buf); },
      },
      checkRestore: (data) => ({ ok: true, rows: (data.sqlite.kv_store || []).length, schemaVersion: data.schemaVersion }),
      applyRestore: async (data) => { applied.push(data); me.books = data; return { ok: true }; },
      afterApply: () => { reloaded.push(files.size); },
      log: (e) => logged.push(e),
      lastGood: () => logged.filter((e) => e.status !== 'failed').at(-1) || null,
      appVersion: '9.9.9', companyId: 'c1',
      now: () => new Date(cloud.state.clock),
    }),
  };
  return me;
}

describe('CBK-001 the recovery code', () => {
  it('25 characters in five groups, with no look-alike letters, never the same twice', () => {
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      const c = newRecoveryCode();
      expect(c).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){4}[0-9A-HJKMNP-TV-Z]{5}$/);
      seen.add(c);
    }
    expect(seen.size).toBe(200);
    expect(CODE_LENGTH).toBe(25);
  });

  it('is read back however it is typed', () => {
    const c = newRecoveryCode();
    const typed = c.toLowerCase().replace(/-/g, '  ').replace(/0/g, 'o').replace(/1/g, 'l');
    expect(normalizeRecoveryCode(typed)).toBe(c.replace(/-/g, ''));
    expect(validRecoveryCode(typed)).toBe(true);
    expect(validRecoveryCode(c.slice(0, -1))).toBe(false);
    expect(validRecoveryCode('')).toBe(false);
  });

  it('the same code and salt give the same key; another salt or code gives another', () => {
    const code = newRecoveryCode();
    const a = deriveKey(code);
    const b = deriveKey(code, a.salt);
    expect(b.kek.equals(a.kek)).toBe(true);
    expect(b.keyId).toBe(a.keyId);
    expect(deriveKey(code).keyId).not.toBe(a.keyId);
    expect(deriveKey(newRecoveryCode(), a.salt).keyId).not.toBe(a.keyId);
    expect(core.isKeyId(a.keyId) && core.isSalt(a.salt) && !!core.cleanKdf(a.kdf)).toBe(true);
    expect(() => deriveKey('short')).toThrow(ERR_WRONG_CODE);
  });
});

describe('CBK-002 sealing', () => {
  const code = newRecoveryCode();
  const key = deriveKey(code);
  const plain = Buffer.from(JSON.stringify({ rows: Array.from({ length: 500 }, (_, i) => ({ i, name: 'Client ' + i })) }));

  it('a sealed file opens with the code or the key, and holds nothing readable', () => {
    const sealed = seal(plain, key);
    expect(open(sealed, { code }).plain.equals(plain)).toBe(true);
    expect(open(sealed, { kek: key.kek }).plain.equals(plain)).toBe(true);
    expect(sealed.includes(Buffer.from('Client 1'))).toBe(false);
    expect(sealed.includes(key.kek)).toBe(false);
    expect(sealed.toString('latin1')).not.toContain(normalizeRecoveryCode(code));
    const { header } = readHeader(sealed);
    expect(header).toMatchObject({ v: 1, kind: 'backup', keyId: key.keyId, size: plain.length, sha256: sha256Hex(plain) });
    expect(Object.keys(header).sort()).toEqual(['createdAt', 'data', 'kdf', 'keyId', 'kind', 'sha256', 'size', 'v', 'wrap']);
  });

  it('two seals of the same content differ (a fresh key and nonce each time)', () => {
    expect(seal(plain, key).equals(seal(plain, key))).toBe(false);
  });

  it('a wrong code fails cleanly and is told apart from a damaged file', () => {
    const sealed = seal(plain, key);
    expect(() => open(sealed, { code: newRecoveryCode() })).toThrow(ERR_WRONG_CODE);
    expect(() => open(sealed, { kek: deriveKey(newRecoveryCode()).kek })).toThrow(ERR_WRONG_CODE);
    expect(() => open(sealed, {})).toThrow(ERR_WRONG_CODE);
    for (const at of [sealed.length - 1, sealed.length - 200, Math.floor(sealed.length / 2)]) {
      const bad = Buffer.from(sealed);
      bad[at] ^= 0x01;
      expect(() => open(bad, { kek: key.kek }), String(at)).toThrow(ERR_DAMAGED);
    }
    expect(() => open(sealed.subarray(0, sealed.length - 10), { kek: key.kek })).toThrow(ERR_DAMAGED);
    expect(() => open(Buffer.from('{"schemaVersion":55}'), { kek: key.kek })).toThrow(ERR_NOT_A_BACKUP);
  });

  it('one field of the header changed is a damaged file, never an opened one', () => {
    const sealed = seal(plain, key, { createdAt: '2026-07-01T12:00:00.000Z' });
    const { header, bodyStart } = readHeader(sealed);
    const withHeader = (h) => {
      const head = Buffer.from(JSON.stringify(h), 'utf8');
      const len = Buffer.alloc(4); len.writeUInt32BE(head.length, 0);
      return Buffer.concat([sealed.subarray(0, 7), len, head, sealed.subarray(bodyStart)]);
    };
    expect(open(withHeader(header), { kek: key.kek }).plain.equals(plain)).toBe(true);
    for (const change of [
      { createdAt: '2020-01-01T00:00:00.000Z' }, { size: header.size + 1 }, { sha256: sha('other') }, { kind: 'vault' },
      { kdf: { ...header.kdf, salt: deriveKey(newRecoveryCode()).salt } },
    ]) {
      expect(() => open(withHeader({ ...header, ...change }), { kek: key.kek }), JSON.stringify(change)).toThrow(ERR_DAMAGED);
    }
    // Another key id reads as another code: the file may be fine, this key is not its key.
    expect(() => open(withHeader({ ...header, keyId: deriveKey(newRecoveryCode()).keyId }), { kek: key.kek })).toThrow(ERR_WRONG_CODE);
  });

  it('a header moved onto another file does not open it', () => {
    const a = seal(plain, key);
    const b = seal(Buffer.from('other content'), key);
    const ha = readHeader(a), hb = readHeader(b);
    const mixed = Buffer.concat([a.subarray(0, ha.bodyStart), b.subarray(hb.bodyStart)]);
    expect(() => open(mixed, { kek: key.kek })).toThrow(ERR_DAMAGED);
    // A vault document is not accepted as a backup, whatever it holds.
    const v = seal(plain, key, { kind: 'vault' });
    expect(open(v, { kek: key.kek, kind: 'vault' }).plain.equals(plain)).toBe(true);
    expect(() => open(v, { kek: key.kek, kind: 'backup' })).toThrow(ERR_DAMAGED);
    expect(() => open(v, { code, kind: 'backup' })).toThrow(ERR_DAMAGED);
    expect(() => open(seal(plain, key), { kek: key.kek, kind: 'vault' })).toThrow(ERR_DAMAGED);
  });
});

describe('CBK-003 the rules of the cloud side', () => {
  const day = (d, h = 12) => `2026-${d}T${String(h).padStart(2, '0')}:00:00.000Z`;

  it('keeps the latest copy of 30 days and of 12 months, and always the newest', () => {
    const backups = [];
    for (let m = 1; m <= 12; m++) for (let d = 1; d <= 28; d++) backups.push({ id: `${m}-${d}`, created_at: day(`${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`) });
    const erase = new Set(core.backupsToErase(backups, { nowMs: Date.parse(day('12-28', 13)) }));
    const kept = backups.filter((b) => !erase.has(b.id)).map((b) => b.id);
    // December 28 back to November 27: 30 days. Then the last day of each earlier month.
    expect(kept.filter((id) => id.startsWith('12-')).length).toBe(28);
    expect(kept.filter((id) => id.startsWith('11-'))).toEqual(['11-27', '11-28']);
    for (let m = 1; m <= 10; m++) expect(kept.filter((id) => id.startsWith(`${m}-`))).toEqual([`${m}-28`]);
    expect(kept.length).toBe(40);
  });

  it('every copy of the last three days is kept; past that, only the last of each day', () => {
    const copies = [{ id: 'am', created_at: day('07-01', 8) }, { id: 'pm', created_at: day('07-01', 17) }, { id: 'y', created_at: day('06-30') }];
    // The same evening: the morning copy is still there, whatever came after it.
    expect(core.backupsToErase(copies, { nowMs: Date.parse(day('07-01', 18)) })).toEqual([]);
    expect(core.backupsToErase(copies, { nowMs: Date.parse(day('07-04', 7)) })).toEqual([]);
    // Three days on, the day keeps its last copy only.
    expect(core.backupsToErase(copies, { nowMs: Date.parse(day('07-04', 9)) })).toEqual(['am']);
    expect(core.backupsToErase([])).toEqual([]);
    expect(core.backupsToErase([{ id: 'only', created_at: day('07-01') }], { nowMs: Date.parse(day('12-01')) })).toEqual([]);
  });

  it('an upload begun and never finished is forgotten after a day', () => {
    const now = Date.parse(day('07-03'));
    expect(core.stalePending([
      { id: 'old', created_at: day('07-01'), completed_at: null },
      { id: 'new', created_at: day('07-03', 11), completed_at: null },
      { id: 'done', created_at: day('06-01'), completed_at: day('06-01') },
    ], now)).toEqual(['old']);
  });

  it('a request holds only what the app writes', () => {
    expect(core.routeOf('/functions/v1/company-backup/files/missing/')).toBe('/files/missing');
    expect(core.routeOf('/company-backup')).toBe('/');
    expect(core.isSha256(sha('x'))).toBe(true);
    expect(core.isSha256(sha('x').toUpperCase())).toBe(false);
    expect(core.isSha256('../etc')).toBe(false);
    expect(core.isUuid('00000000-0000-4000-8000-000000000001')).toBe(true);
    expect(core.isUuid("1' OR '1'='1")).toBe(false);
    expect(core.isSize(0, 10)).toBe(false);
    expect(core.isSize(11, 10)).toBe(false);
    expect(core.isSize(1.5, 10)).toBe(false);
    expect(core.cleanKdf({ name: 'scrypt', N: 32768, r: 8, p: 1, extra: 'x' })).toEqual({ name: 'scrypt', N: 32768, r: 8, p: 1 });
    expect(core.cleanKdf({ name: 'scrypt', N: 2, r: 8, p: 1 })).toBe(null);
    expect(core.cleanKdf({ name: 'md5' })).toBe(null);
    expect(core.cleanText('1.113.0<script>', 32)).toBe('1.113.0script');
    // Every path starts in the company's own folder.
    expect(core.backupPath('ORG', 'ID')).toBe('ORG/backups/ID.biqbk');
    expect(core.filePath('ORG', sha('x'))).toBe(`ORG/files/${sha('x')}`);
  });

  it('the app and the cloud agree on the limits', () => {
    expect(MAX_BACKUP_BYTES).toBe(core.MAX_BACKUP_BYTES);
    expect(MAX_FILE_BYTES).toBe(core.MAX_FILE_BYTES);
    expect(MAX_SEALED_FILE_BYTES).toBe(core.MAX_SEALED_FILE_BYTES);
    // A sealed file fits the storage's smallest plan (50 MB), the bucket's own limit.
    expect(MAX_BACKUP_BYTES).toBeLessThan(50 * 1024 * 1024);
    expect(MAX_SEALED_FILE_BYTES).toBeLessThan(50 * 1024 * 1024);
    expect(MAX_FILE_BYTES).toBeLessThan(MAX_SEALED_FILE_BYTES);
    expect(HASHES_PER_CALL).toBe(core.MAX_HASHES_PER_CALL);
    expect(BACKUP_EVERY_HOURS).toBeLessThan(24);
    expect(CHECK_EVERY_HOURS).toBeLessThan(BACKUP_EVERY_HOURS);
    expect(WARN_DAYS).toBeGreaterThan(1);
  });
});

describe('CBK-004 setting up and unlocking', () => {
  let cloud, pc;
  beforeEach(() => { cloud = fakeCloud(); pc = computer(cloud); });

  it('nothing is kept until the owner confirms the code', async () => {
    expect(await pc.backup.status('tok')).toMatchObject({ ok: true, state: 'not_set_up', configured: false, last: null });
    const { code } = pc.backup.proposeCode();
    expect(validRecoveryCode(code)).toBe(true);
    expect(pc.key).toBe(null);
    expect(cloud.state.key).toBe(null);
    expect(await pc.backup.setUp('tok', code)).toMatchObject({ ok: true });
    expect(await pc.backup.status('tok')).toMatchObject({ state: 'ready', configured: true, overdue: true });
    // The cloud holds the salt and the id, never the key or the code.
    const record = JSON.stringify(cloud.state.key);
    expect(record).not.toContain(pc.key.kek);
    expect(record).not.toContain(normalizeRecoveryCode(code));
    expect(Object.keys(cloud.state.key).sort()).toEqual(['created_at', 'kdf', 'key_id', 'salt']);
  });

  it('a second computer needs the code once; a wrong one is refused and keeps nothing', async () => {
    const { code } = pc.backup.proposeCode();
    await pc.backup.setUp('tok', code);
    const other = computer(cloud);
    expect((await other.backup.status('tok')).state).toBe('locked');
    expect(await other.backup.run('tok')).toMatchObject({ ok: false, error: 'locked' });
    expect(await other.backup.unlock('tok', newRecoveryCode())).toEqual({ ok: false, error: 'wrong_code' });
    expect(other.key).toBe(null);
    expect(await other.backup.unlock('tok', 'nonsense')).toEqual({ ok: false, error: 'wrong_code' });
    expect(await other.backup.unlock('tok', code.toLowerCase())).toMatchObject({ ok: true });
    expect(other.key.kek).toBe(pc.key.kek);
    expect((await other.backup.status('tok')).state).toBe('ready');
  });

  it('a second setup does not replace the key unless the owner asked for it', async () => {
    await pc.backup.setUp('tok', pc.backup.proposeCode().code);
    const first = cloud.state.key.key_id;
    const other = computer(cloud);
    const code2 = other.backup.proposeCode().code;
    expect(await other.backup.setUp('tok', code2)).toEqual({ ok: false, error: 'key_exists' });
    expect(cloud.state.key.key_id).toBe(first);
    expect(other.key).toBe(null);
    expect(await other.backup.setUp('tok', code2, { replace: true })).toMatchObject({ ok: true });
    expect(cloud.state.key.key_id).not.toBe(first);
    // The first computer's key no longer matches: it is locked, not silently wrong.
    expect((await pc.backup.status('tok')).state).toBe('locked');
    expect(await pc.backup.run('tok')).toMatchObject({ ok: false, error: 'locked' });
  });

  it('signed out, on a plan without the cloud, or offline: said as such', async () => {
    cloud.state.signedIn = false;
    expect(await pc.backup.status('tok')).toEqual({ ok: false, error: 'signed_out' });
    cloud.state.signedIn = true; cloud.state.plan = 'free';
    expect(await pc.backup.status('tok')).toEqual({ ok: false, error: 'plan' });
    const offline = createCloudBackup({ call: async () => { throw new Error('ENOTFOUND'); }, keyStore: { get: () => null } });
    expect(await offline.status('tok')).toEqual({ ok: false, error: 'unreachable' });
  });
});

describe('CBK-005 a backup', () => {
  let cloud, pc, code;
  beforeEach(async () => {
    cloud = fakeCloud();
    pc = computer(cloud, { docs: { '2026/07/aa_bill.pdf': 'PDF one', '2026/07/bb_bill.pdf': 'PDF two' } });
    code = pc.backup.proposeCode().code;
    await pc.backup.setUp('tok', code);
  });

  it('is sealed before it leaves, confirmed, and logged', async () => {
    const r = await pc.backup.run('tok', { reason: 'manual' });
    expect(r).toMatchObject({ ok: true, files: { total: 2, sent: 2, failed: 0 } });
    const row = cloud.state.backups[0];
    expect(row).toMatchObject({ schema_version: 55, app_version: '9.9.9', key_id: pc.key.keyId });
    expect(row.completed_at).toBeTruthy();
    const stored = cloud.state.objects.get(row.object_path);
    expect(sha256Hex(stored)).toBe(row.sha256);
    expect(stored.length).toBe(row.size_bytes);
    // Nothing readable reached the cloud: not the books, not a document.
    for (const obj of cloud.state.objects.values()) {
      expect(obj.subarray(0, 7).toString()).toBe('BIQBK1\n');
      expect(obj.includes(Buffer.from('kv_store'))).toBe(false);
      expect(obj.includes(Buffer.from('PDF one'))).toBe(false);
    }
    expect(JSON.parse(open(stored, { code }).plain.toString()).sqlite.kv_store).toEqual([{ key: 'a', value: '1' }]);
    expect(pc.logged).toHaveLength(1);
    expect(pc.logged[0]).toMatchObject({ status: 'ok', reason: 'manual', backupId: row.id, sizeBytes: row.size_bytes, filesSent: 2, filesFailed: 0 });
    expect(await pc.backup.status('tok')).toMatchObject({ state: 'ready', overdue: false, count: 1, files: 2, ageDays: 0 });
  });

  it('a document already in the cloud is not sent again; a new one is', async () => {
    await pc.backup.run('tok');
    const before = cloud.state.objects.size;
    cloud.state.clock += 86400000;
    expect((await pc.backup.run('tok')).files).toEqual({ total: 2, sent: 0, failed: 0 });
    expect(cloud.state.objects.size).toBe(before + 1);   // one more backup, no document
    pc.files.set('2026/07/cc_new.pdf', Buffer.from('PDF three'));
    cloud.state.clock += 86400000;
    expect((await pc.backup.run('tok')).files).toEqual({ total: 3, sent: 1, failed: 0 });
  });

  it('a document changed on disk since it was filed is not sent as the original', async () => {
    const real = pc.backup;
    const listed = [{ sha256: sha('what the books recorded'), size: 5, relPath: '2026/07/aa_bill.pdf' }];
    const tampered = createCloudBackup({
      call: cloud.call, putBytes: cloud.putBytes, getBytes: cloud.getBytes, storageOrigin: ORIGIN,
      buildBackup: () => pc.books, keyStore: { get: () => pc.key },
      vault: { list: () => listed, read: (rel) => pc.files.get(rel) },
      now: () => new Date(cloud.state.clock),
    });
    expect((await tampered.run('tok')).files).toEqual({ total: 1, sent: 0, failed: 1 });
    expect(cloud.state.files.size).toBe(0);
    expect(real).toBeTruthy();
  });

  it('on its own: sent when the books changed, at least once a day, and never twice in a row', async () => {
    const sent = () => cloud.state.calls.filter((r) => r === '/begin').length;
    expect((await pc.backup.runIfDue('tok')).id).toBeTruthy();
    // An hour later: nothing is even asked of the cloud.
    cloud.state.clock += 3600000;
    const asked = cloud.state.calls.length;
    expect(await pc.backup.runIfDue('tok')).toEqual({ ok: true, skipped: 'fresh', attention: null });
    expect(cloud.state.calls.length).toBe(asked);
    // Four hours later, nothing changed: no copy.
    cloud.state.clock += 4 * 3600000;
    expect(await pc.backup.runIfDue('tok')).toEqual({ ok: true, skipped: 'unchanged', attention: null });
    expect(sent()).toBe(1);
    // The books changed: a copy goes.
    pc.books = { ...pc.books, sqlite: { ...pc.books.sqlite, kv_store: [{ key: 'a', value: '2' }] } };
    expect((await pc.backup.runIfDue('tok')).id).toBeTruthy();
    expect(sent()).toBe(2);
    // A day later with nothing changed: a copy goes anyway.
    cloud.state.clock += 21 * 3600000;
    expect((await pc.backup.runIfDue('tok')).id).toBeTruthy();
    expect(sent()).toBe(3);
    expect(pc.logged.map((e) => e.reason)).toEqual(['auto', 'auto', 'auto']);
    const locked = computer(cloud);
    expect(await locked.backup.runIfDue('tok')).toEqual({ ok: true, skipped: 'locked', attention: 'locked' });
    expect(await computer(fakeCloud()).backup.runIfDue('tok')).toEqual({ ok: true, skipped: 'not_set_up', attention: null });
  });

  it('the history of the backups is not part of what makes the books "changed"', () => {
    const books = { sqlite: { kv_store: [{ key: 'a', value: '1' }], cloud_backup_log: [] } };
    const later = { createdAt: 'later', sqlite: { kv_store: [{ key: 'a', value: '1' }], cloud_backup_log: [{ id: 1 }] } };
    expect(contentHash(later)).toBe(contentHash(books));
    expect(contentHash({ sqlite: { kv_store: [{ key: 'a', value: '2' }] } })).not.toBe(contentHash(books));
  });

  it('thirty days and twelve months are kept; the files of the others are erased', async () => {
    for (let d = 0; d < 75; d++) {
      expect((await pc.backup.run('tok')).ok).toBe(true);
      cloud.state.clock += 86400000;
    }
    // July 1 to September 13: the last 30 days, and the last copy of July.
    const kept = cloud.state.backups.map((b) => b.created_at.slice(0, 10)).sort();
    expect(kept.filter((d) => d >= '2026-08-15').length).toBe(30);
    expect(kept[0]).toBe('2026-07-31');
    expect(kept.length).toBe(31);
    const paths = new Set(cloud.state.backups.map((b) => b.object_path));
    expect([...cloud.state.objects.keys()].filter((p) => p.includes('/backups/')).every((p) => paths.has(p))).toBe(true);
    expect((await pc.backup.list('tok')).backups[0].at.slice(0, 10)).toBe('2026-09-13');
  });

  it('the overdue warning comes after three days without a copy', async () => {
    await pc.backup.run('tok');
    cloud.state.clock += 2 * 86400000;
    expect((await pc.backup.status('tok')).overdue).toBe(false);
    cloud.state.clock += 86400000;
    expect(await pc.backup.status('tok')).toMatchObject({ overdue: true, ageDays: 3 });
  });
});

describe('CBK-006 failures', () => {
  let cloud, pc;
  beforeEach(async () => {
    cloud = fakeCloud();
    pc = computer(cloud, { docs: { 'a.pdf': 'A' } });
    await pc.backup.setUp('tok', pc.backup.proposeCode().code);
    await pc.backup.run('tok');
    cloud.state.clock += 86400000;
  });

  it('a cut connection leaves the last good copy in place, and says so', async () => {
    const good = cloud.state.backups[0].id;
    cloud.state.failPut = true;
    expect(await pc.backup.run('tok')).toEqual({ ok: false, error: 'upload_failed' });
    expect(pc.logged.at(-1)).toMatchObject({ status: 'failed', error: 'upload_failed' });
    expect((await pc.backup.list('tok')).backups.map((b) => b.id)).toEqual([good]);
    expect((await pc.backup.status('tok')).last.id).toBe(good);
    // The unfinished upload is forgotten by the next confirmed one, a day later.
    cloud.state.failPut = false;
    cloud.state.clock += 2 * 86400000;
    await pc.backup.run('tok');
    expect(cloud.state.backups.every((b) => b.completed_at)).toBe(true);
  });

  it('a refusal at any step fails the run and erases nothing', async () => {
    for (const route of ['/begin', '/commit']) {
      cloud.state.failRoute = route;
      expect((await pc.backup.run('tok')).ok, route).toBe(false);
      expect((await pc.backup.list('tok')).backups.length, route).toBe(1);
    }
    cloud.state.failRoute = '/files/missing';
    pc.files.set('b.pdf', Buffer.from('B'));
    const r = await pc.backup.run('tok');
    expect(r.ok).toBe(true);
    expect(r.files.failed).toBe(2);
    expect(pc.logged.at(-1).status).toBe('partial');
  });

  it('books that cannot be read are reported, not half-sent', async () => {
    const broken = createCloudBackup({
      call: cloud.call, putBytes: cloud.putBytes, getBytes: cloud.getBytes, storageOrigin: ORIGIN,
      buildBackup: () => { throw new Error('SQLITE_BUSY'); }, keyStore: { get: () => pc.key }, vault: { list: () => [] },
      now: () => new Date(cloud.state.clock),
    });
    const before = cloud.state.calls.length;
    expect(await broken.run('tok')).toEqual({ ok: false, error: 'build_failed' });
    expect(cloud.state.calls.length).toBe(before);
  });
});

describe('CBK-007 test restore and restore', () => {
  let cloud, pc, code;
  beforeEach(async () => {
    cloud = fakeCloud();
    pc = computer(cloud, { docs: { '2026/07/aa_bill.pdf': 'PDF one', '2026/07/bb_bill.pdf': 'PDF two' } });
    code = pc.backup.proposeCode().code;
    await pc.backup.setUp('tok', code);
    await pc.backup.run('tok');
  });

  it('test restore opens the newest copy and checks it, without touching the books', async () => {
    const r = await pc.backup.testRestore('tok');
    expect(r).toMatchObject({ ok: true, report: { ok: true, rows: 1, schemaVersion: 55 }, documents: { total: 2, missing: 0 } });
    expect(pc.applied).toHaveLength(0);
  });

  it('says how many documents the cloud lacks', async () => {
    cloud.state.files.delete([...cloud.state.files.keys()][0]);
    expect((await pc.backup.testRestore('tok')).documents).toEqual({ total: 2, missing: 1 });
  });

  it('a clean computer restores with the code: same books, same documents by hash', async () => {
    const fresh = computer(cloud, { books: { schemaVersion: 55, sqlite: { kv_store: [], source_documents: [] } } });
    expect(await fresh.backup.restore('tok')).toMatchObject({ ok: false, error: 'wrong_code' });
    expect(await fresh.backup.restore('tok', { code: newRecoveryCode() })).toMatchObject({ ok: false, error: 'wrong_code' });
    expect(fresh.applied).toHaveLength(0);
    const r = await fresh.backup.restore('tok', { code });
    expect(r).toMatchObject({ ok: true, documents: { total: 2, fetched: 2, present: 0, failed: 0 } });
    expect(fresh.applied).toHaveLength(1);
    expect(fresh.applied[0].sqlite.kv_store).toEqual([{ key: 'a', value: '1' }]);
    for (const [rel, buf] of pc.files) expect(sha256Hex(fresh.files.get(rel)), rel).toBe(sha256Hex(buf));
    // The computer keeps the key from then on.
    expect((await fresh.backup.status('tok')).state).toBe('ready');
  });

  it('a copy damaged in storage is refused before anything is replaced', async () => {
    const row = cloud.state.backups[0];
    const obj = cloud.state.objects.get(row.object_path);
    obj[obj.length - 3] ^= 0x01;
    expect(await pc.backup.testRestore('tok')).toEqual({ ok: false, error: 'damaged' });
    expect(await pc.backup.restore('tok')).toEqual({ ok: false, error: 'damaged' });
    expect(pc.applied).toHaveLength(0);
  });

  it('a restore the owner cancels, or the books refuse, fetches no document', async () => {
    const calls = [];
    const fresh = createCloudBackup({
      call: async (t, route, body) => { calls.push(route); return cloud.call(t, route, body); },
      putBytes: cloud.putBytes, getBytes: cloud.getBytes, storageOrigin: ORIGIN,
      keyStore: { get: () => pc.key }, vault: { has: () => false, write: () => { throw new Error('no'); } },
      applyRestore: async () => ({ ok: false, cancelled: true }),
      now: () => new Date(cloud.state.clock),
    });
    expect(await fresh.restore('tok')).toMatchObject({ ok: false, cancelled: true });
    expect(calls).not.toContain('/files/download');
  });

  it('with no copy in the cloud there is nothing to restore', async () => {
    const empty = fakeCloud();
    const other = computer(empty);
    await other.backup.setUp('tok', other.backup.proposeCode().code);
    expect(await other.backup.testRestore('tok')).toEqual({ ok: false, error: 'no_backup' });
  });
});

describe('CBK-008 only this project\'s storage', () => {
  it('a link is followed only to the project storage, over https', () => {
    expect(isStorageLink(`${ORIGIN}/storage/v1/object/upload/sign/company-backups/x?token=t`, ORIGIN)).toBe(true);
    expect(isStorageLink('https://evil.example/storage/v1/object/x', ORIGIN)).toBe(false);
    expect(isStorageLink('http://demo.supabase.co/storage/v1/object/x', ORIGIN)).toBe(false);
    expect(isStorageLink(`${ORIGIN}/functions/v1/anything`, ORIGIN)).toBe(false);
    expect(isStorageLink(`${ORIGIN}.evil.example/storage/v1/object/x`, ORIGIN)).toBe(false);
    expect(isStorageLink('', ORIGIN)).toBe(false);
  });

  it('a link to anywhere else stops the backup: nothing is sent', async () => {
    const cloud = fakeCloud();
    const pc = computer(cloud);
    await pc.backup.setUp('tok', pc.backup.proposeCode().code);
    let sent = 0;
    const hijacked = createCloudBackup({
      call: async (t, route, body) => {
        const r = await cloud.call(t, route, body);
        if (route === '/begin') r.data.url = 'https://evil.example/storage/v1/object/upload/sign/x?token=t';
        return r;
      },
      putBytes: async () => { sent += 1; return { ok: true }; },
      storageOrigin: ORIGIN, buildBackup: () => pc.books, keyStore: { get: () => pc.key }, vault: { list: () => [] },
      now: () => new Date(cloud.state.clock),
    });
    expect(await hijacked.run('tok')).toEqual({ ok: false, error: 'upload_failed' });
    expect(sent).toBe(0);
  });
});

// ── The books themselves, and the wiring ─────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';
import { buildAccountingDb } from '../accounting/helpers/testSchema.js';
import { CLOUD_BACKUP_LIVE } from '../../backup/live.mjs';

const require = createRequire(import.meta.url);
const {
  getAllTablesForBackup, restoreAllTablesFromBackup, backupRestoreCheck, glDraftEntry, glPostEntry,
  cloudBackupLogAdd, cloudBackupLogList, cloudBackupLastGood, vaultDocumentsForBackup,
} = require('../../db/database.js');
const { MIGRATIONS } = require('../../db/migrations.js');
const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../../', rel), 'utf8');

// A company with a few posted entries, a day of sales and two vault documents.
function company() {
  const db = buildAccountingDb();
  const acc = (n) => db.prepare(`SELECT id FROM chart_of_accounts WHERE account_number=?`).get(n).id;
  for (const [date, cents] of [['2026-07-02', 12500], ['2026-07-03', 9900], ['2026-07-09', 30000]]) {
    const { entryId } = glDraftEntry({
      entry_date: date, description: 'Sale', source_type: 'manual', source_id: date,
      lines: [{ account_id: acc('1010'), debit_cents: cents, credit_cents: 0 }, { account_id: acc('4000'), debit_cents: 0, credit_cents: cents }],
    }, db);
    glPostEntry(entryId, db);
  }
  db.prepare(`INSERT INTO kv_store (key, value) VALUES ('dicann-v7', ?)`).run(JSON.stringify({ '2026-07-02': { cashes: [{ posVentes: 100 }] } }));
  db.prepare(`INSERT INTO kv_store (key, value) VALUES ('pos-credentials', '{"square":{"token":"sq-secret-token"}}')`).run();
  for (const [name, text] of [['a.pdf', 'PDF one'], ['b.pdf', 'PDF two']]) {
    db.prepare(`INSERT INTO source_documents (entity_type, entity_id, file_name, file_path, size_bytes, sha256) VALUES ('bill', 1, ?, ?, ?, ?)`)
      .run(name, `2026/07/${name}`, text.length, sha256Hex(Buffer.from(text)));
  }
  return db;
}
const trialBalance = (db) => db.prepare(
  `SELECT ca.account_number AS n, SUM(jl.debit_cents - jl.credit_cents) AS c FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id JOIN chart_of_accounts ca ON ca.id = jl.account_id
    WHERE je.status IN ('posted','reversed') GROUP BY ca.account_number ORDER BY ca.account_number`).all();
const tableCounts = (db) => Object.fromEntries(
  db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name`).all()
    .filter((r) => !/_fts/.test(r.name) && r.name !== 'cloud_backup_log')
    .map((r) => [r.name, db.prepare(`SELECT COUNT(*) AS n FROM "${r.name}"`).get().n]));

describe('CBK-009 a company backed up, lost, and restored on a clean install', () => {
  it('comes back with the same trial balance, the same table counts and the same documents', async () => {
    const cloud = fakeCloud();
    const live = company();
    const docs = new Map([['2026/07/a.pdf', Buffer.from('PDF one')], ['2026/07/b.pdf', Buffer.from('PDF two')]]);
    const make = (db, files, kept) => createCloudBackup({
      call: cloud.call, putBytes: cloud.putBytes, getBytes: cloud.getBytes, storageOrigin: ORIGIN,
      buildBackup: () => ({ ...getAllTablesForBackup(db), company: { id: 'c1', name: 'Demo' }, createdAt: new Date(cloud.state.clock).toISOString() }),
      keyStore: { get: () => kept.key, set: (k) => { kept.key = k; }, clear: () => { kept.key = null; } },
      vault: {
        list: () => vaultDocumentsForBackup(db), read: (rel) => files.get(rel), has: (rel) => files.has(rel), write: (rel, buf) => { files.set(rel, buf); },
      },
      checkRestore: (data) => backupRestoreCheck(data, db),
      applyRestore: async (data) => { restoreAllTablesFromBackup(data, undefined, db); return { ok: true }; },
      log: (e) => cloudBackupLogAdd(e, db), lastGood: () => cloudBackupLastGood(db),
      now: () => new Date(cloud.state.clock),
    });
    const first = make(live, docs, { key: null });
    const code = first.proposeCode().code;
    expect((await first.setUp('tok', code)).ok).toBe(true);
    const sent = await first.run('tok');
    expect(sent).toMatchObject({ ok: true, files: { total: 2, sent: 2, failed: 0 } });

    // A credential never leaves the computer, sealed or not.
    const stored = cloud.state.objects.get(cloud.state.backups[0].object_path);
    const plain = open(stored, { code }).plain.toString();
    expect(plain).not.toContain('sq-secret-token');
    expect(plain).not.toContain('pos-credentials');
    expect(stored.includes(Buffer.from('chart_of_accounts'))).toBe(false);

    // Test restore reads the live books and changes nothing in them.
    const before = JSON.stringify(tableCounts(live));
    const t = await first.testRestore('tok');
    expect(t).toMatchObject({ ok: true, documents: { total: 2, missing: 0 } });
    expect(t.report).toMatchObject({ ok: true, entries: 3, balanced: true, debitCents: 52400, creditCents: 52400, documents: 2, company: 'Demo' });
    expect(JSON.stringify(tableCounts(live))).toBe(before);

    // The laptop is gone: a clean install, the same account, the recovery code.
    const clean = buildAccountingDb();
    const cleanDocs = new Map();
    const second = make(clean, cleanDocs, { key: null });
    expect((await second.status('tok')).state).toBe('locked');
    expect(await second.restore('tok', { code: newRecoveryCode() })).toMatchObject({ ok: false, error: 'wrong_code' });
    expect(trialBalance(clean)).toEqual([]);
    const r = await second.restore('tok', { code });
    expect(r).toMatchObject({ ok: true, documents: { total: 2, fetched: 2, failed: 0 } });
    expect(trialBalance(clean)).toEqual(trialBalance(live));
    // Everything but the two settings that belong to the lost computer: its credential and its device id.
    expect(tableCounts(clean)).toEqual({ ...tableCounts(live), kv_store: tableCounts(live).kv_store - 2 });
    expect(clean.prepare(`SELECT key FROM kv_store`).all().map((r) => r.key)).toEqual(['dicann-v7']);
    for (const [rel, buf] of docs) expect(sha256Hex(cleanDocs.get(rel)), rel).toBe(sha256Hex(buf));
    live.close(); clean.close();
  });

  it('a backup that does not balance fails the test restore, and the books are not touched', () => {
    const live = company();
    const data = getAllTablesForBackup(live);
    data.sqlite.journal_lines = data.sqlite.journal_lines.map((l, i) => (i === 0 ? { ...l, debit_cents: l.debit_cents + 1 } : l));
    expect(() => backupRestoreCheck(data, live)).toThrow('unbalanced_entries');
    expect(trialBalance(live).reduce((s, r) => s + r.c, 0)).toBe(0);
    live.close();
  });

  it('the history keeps when, how large and how it ended, and nothing that opens a backup', () => {
    const db = buildAccountingDb();
    expect(MIGRATIONS.find((m) => m.version === 56)).toMatchObject({ restoreSafe: true });
    expect(cloudBackupLastGood(db)).toBe(null);
    cloudBackupLogAdd({ startedAt: '2026-07-01T10:00:00Z', finishedAt: '2026-07-01T10:00:05Z', status: 'failed', error: 'upload_failed', reason: 'auto' }, db);
    cloudBackupLogAdd({ startedAt: '2026-07-01T11:00:00Z', finishedAt: '2026-07-01T11:00:05Z', status: 'ok', reason: 'manual', backupId: 'b1', sizeBytes: 1234, sha256: 'a'.repeat(64), contentSha256: 'c'.repeat(64), filesSent: 2 }, db);
    cloudBackupLogAdd({ startedAt: '2026-07-01T12:00:00Z', status: 'nonsense' }, db);
    expect(cloudBackupLastGood(db)).toEqual({ finishedAt: '2026-07-01T11:00:05Z', contentSha256: 'c'.repeat(64) });
    const rows = cloudBackupLogList(10, db);
    expect(rows.map((r) => r.status)).toEqual(['failed', 'ok', 'failed']);
    expect(rows[1]).toMatchObject({ size_bytes: 1234, files_sent: 2, reason: 'manual' });
    const cols = db.prepare(`PRAGMA table_info(cloud_backup_log)`).all().map((c) => c.name);
    expect(cols.some((c) => /key|code|url|link|salt|token/i.test(c))).toBe(false);
    for (let i = 0; i < 230; i++) cloudBackupLogAdd({ status: 'ok' }, db);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM cloud_backup_log`).get().n).toBe(200);
    db.close();
  });
});

describe('CBK-010 wiring', () => {
  const MAIN = read('main.js');
  const PRELOAD = read('preload.js');
  const APP = read('src/App.jsx');
  const FN = read('supabase/functions/company-backup/index.ts');
  const ROUTES = read('supabase/functions/company-backup/routes.js');
  const SQL = read('supabase/migrations/20261228000001_company_backup.sql');
  const SECTION = read('src/components/CloudBackupSection.jsx');
  const CLIENT = read('src/services/cloudBackupClient.js');

  it('is switched off until the cloud side is deployed and a restore has been tried', () => {
    expect(CLOUD_BACKUP_LIVE).toBe(false);
    expect(MAIN).toMatch(/if \(!CLOUD_BACKUP_LIVE\) return \{ ok: false, error: 'not_available' \};/);
    expect(APP).toMatch(/\{CLOUD_BACKUP_LIVE&&canUse\('cloudBackup'\)&&cloudUser&&<CloudBackupSection lang=\{lang\} t=\{t\}\/>\}/);
    expect(APP).toMatch(/if\(CLOUD_BACKUP_LIVE&&canUse\('cloudBackup'\)&&cloudUser\)cloudBackupApi\.watch\(\);else cloudBackupApi\.stopWatch\(\);/);
  });

  it('every call from the screen goes through the one gate, and the screen never holds the key', () => {
    const channels = [...MAIN.matchAll(/cloudBackupHandle\('(cloudBackup:\w+)'/g)].map((m) => m[1]).sort();
    expect(channels).toEqual(['cloudBackup:erase', 'cloudBackup:history', 'cloudBackup:list', 'cloudBackup:proposeCode', 'cloudBackup:restore', 'cloudBackup:run', 'cloudBackup:runAtQuit', 'cloudBackup:runIfDue', 'cloudBackup:setUp', 'cloudBackup:status', 'cloudBackup:testRestore', 'cloudBackup:unlock']);
    expect([...MAIN.matchAll(/ipcMain\.handle\('cloudBackup:/g)].length).toBe(0);
    expect([...PRELOAD.matchAll(/ipcRenderer\.invoke\('(cloudBackup:\w+)'/g)].map((m) => m[1]).sort()).toEqual(channels);
    // The key is kept by the keychain in a file of its own: not in the database, so in no backup and behind no storage call.
    const store = MAIN.slice(MAIN.indexOf('const cloudBackupKeyStore = {'), MAIN.indexOf('// A document\'s place in the vault'));
    expect(store).toMatch(/safeStorage\.encryptString\(JSON\.stringify\(key\)\)/);
    expect(store).toMatch(/if \(!safeStorage\.isEncryptionAvailable\(\)\) throw new Error\('keychain_unavailable'\);/);
    expect(store).not.toMatch(/storageSet|secretSet|kv_store/);
    expect(SECTION + CLIENT).not.toMatch(/kek|deriveKey|backupCrypto/);
    expect(MAIN.slice(MAIN.indexOf('// ── Cloud backup'), MAIN.indexOf("ipcMain.handle('vault:open'"))).not.toMatch(/console\.(log|error|warn)/);
  });

  it('a restore from the cloud goes through the same checks and safety copy as one from a file', () => {
    expect(MAIN).toMatch(/return restoreBackupData\(win, data\);\n\}\);/);
    expect(MAIN).toMatch(/const res = await restoreBackupData\(win, data, \{ finish: false \}\);/);
    const restore = MAIN.slice(MAIN.indexOf('async function restoreBackupData('), MAIN.indexOf('async function finishRestore('));
    expect(restore).toMatch(/before-restore-/);
    expect(restore).toMatch(/restoreOtherCompany/);
    expect(restore).toMatch(/restoreConfirmMessage/);
  });

  it('the cloud function checks the sign-in on every route and takes the company from it', () => {
    expect(FN).toMatch(/const caller = await owner\(req\);\s+if \(caller\.refusal\) return caller\.refusal;\s+const body = await readJson\(req\);\s+if \(!body\) return json\(\{ error: 'invalid' \}, 400\);\s+const out = await handler\(caller\.who!, body\);/);
    expect(FN).toMatch(/return \{ who: \{ orgId: org\.id as string, canManage: canManageBilling\(row\.role\) \} \};/);
    expect(FN).toMatch(/await requireOrgMember\(req, row\.org_id\)/);
    expect(FN).toMatch(/if \(!core\.BACKUP_PLANS\.includes\(org\.plan\)\) return \{ refusal: json\(\{ error: 'plan' \}, 403\) \};/);
    // No route reads a company from the request, and every query is narrowed to the caller's.
    expect(FN + ROUTES).not.toMatch(/body\.org_id|body\.orgId|body\.object_path|body\.path|body\.role|body\.canManage/);
    // The database calls the routes are given, one by one.
    const storeText = FN.slice(FN.indexOf('const store = {'), FN.indexOf('const ROUTES = createRoutes(store);'));
    const methods = storeText.split(/\n {2}(?=\w+: async \()/).slice(1).filter((m) => m.includes("admin.from('company_backup"));
    expect(methods.length).toBe(15);
    for (const m of methods) {
      expect(m, m).toMatch(/\.eq\('org_id', orgId\)|org_id: orgId/);
      // A failed query throws: no route goes on as if an empty answer were a real one.
      expect(m, m).toMatch(/must\(await admin\.from|if \(res\.error\) throw/);
    }
    expect(FN.match(/admin\.from\('company_backup/g).length).toBe(15);
    // Every database call of a route is given the company of the sign-in, first.
    const calls = [...ROUTES.matchAll(/store\.((?:key|backup|file)\w*)\(([^,)]*)/g)];
    expect(calls.length).toBeGreaterThan(20);
    for (const [text, , first] of calls) expect(first, text).toMatch(/^(who\.)?orgId$/);
    // A path in the storage is built from that company, or read from one of its rows.
    expect(ROUTES).toMatch(/core\.backupPath\(who\.orgId, id\)/);
    expect(ROUTES).toMatch(/core\.filePath\(who\.orgId, body\.sha256\)/);
    expect(ROUTES).toMatch(/for \(const folder of \[`\$\{who\.orgId\}\/backups`, `\$\{who\.orgId\}\/files`\]\)/);
    expect(ROUTES).not.toMatch(/console\./);
    expect(FN).not.toMatch(/console\./);
    expect(FN).not.toMatch(/getPublicUrl|public: true/);
  });

  it('the cloud tables are closed to the app\'s own roles and the storage is private', () => {
    for (const table of ['company_backup_keys', 'company_backups', 'company_backup_files']) {
      expect(SQL).toMatch(new RegExp(`ALTER TABLE public\\.${table}\\s+ENABLE ROW LEVEL SECURITY;`));
    }
    expect(SQL).toMatch(/REVOKE ALL ON public\.company_backup_keys, public\.company_backups, public\.company_backup_files FROM anon, authenticated;/);
    expect(SQL).toMatch(/VALUES \('company-backups', 'company-backups', false, 52428800\)/);
    expect(SQL).not.toMatch(/CREATE POLICY/);
    expect(SQL).not.toMatch(/\bkek\b|recovery_code/);
  });

  it('every string of the screen exists in French and in English, with the agreed wording', () => {
    const fr = SECTION.slice(SECTION.indexOf('  fr: {'), SECTION.indexOf('  en: {'));
    const en = SECTION.slice(SECTION.indexOf('  en: {'), SECTION.indexOf('const lastFive'));
    const keys = (block) => [...block.matchAll(/^ {4,6}(\w+):/gm)].map((m) => m[1]).sort();
    expect(keys(fr).length).toBeGreaterThan(55);
    expect(keys(en)).toEqual(keys(fr));
    expect(fr).toContain('Dernière sauvegarde complète : ${date}');
    expect(en).toContain('Last full backup: ${date}');
    expect(fr).toContain('Conservez ce code. Sans lui, personne ne peut ouvrir vos sauvegardes, même pas nous.');
    expect(en).toContain('Keep this code. Without it nobody can open your backups, not even us.');
    expect(fr).toContain('Aucune sauvegarde depuis ${n} jours');
    expect(en).toContain('No backup for ${n} days');
    const strings = read('src/services/mainStrings.cjs');
    for (const key of ['cloudRestoreDocuments', 'cloudEraseConfirm', 'cloudEraseConfirmBtn']) {
      expect((strings.match(new RegExp(`\\n\\s+${key}:`, 'g')) || []).length, key).toBe(2);
    }
  });
});

// ── What an independent review found, each as the scenario it described ─────
describe('CBK-011 a new computer, a new code, an erase, and a backup that stopped', () => {
  const REAL = { schemaVersion: 55, sqlite: { kv_store: [{ key: 'ledger', value: 'the real books' }], source_documents: [] } };
  const EMPTY = { schemaVersion: 55, sqlite: { kv_store: [], source_documents: [] } };
  const DOCS = { '2026/07/aa_bill.pdf': 'PDF one', '2026/07/bb_bill.pdf': 'PDF two' };
  const HOUR = 3600000;
  let cloud, pc, code;
  beforeEach(async () => {
    cloud = fakeCloud();
    pc = computer(cloud, { books: REAL, docs: DOCS });
    code = pc.backup.proposeCode().code;
    await pc.backup.setUp('tok', code);
    expect((await pc.backup.run('tok')).ok).toBe(true);   // 12:00, the laptop's last copy
  });
  const begun = () => cloud.state.calls.filter((r) => r === '/begin').length;

  it('a new computer given the code sends nothing on its own, and restores the real books', async () => {
    cloud.state.clock += 5 * HOUR;                         // the same day, on a new computer
    const fresh = computer(cloud, { books: EMPTY });
    expect(await fresh.backup.unlock('tok', code)).toMatchObject({ ok: true, firstPending: true });
    expect(await fresh.backup.status('tok')).toMatchObject({ state: 'ready', firstPending: true });
    // The automatic look, again and again: no copy leaves this computer.
    for (let i = 0; i < 3; i++) {
      expect(await fresh.backup.runIfDue('tok')).toEqual({ ok: true, skipped: 'first', attention: 'first' });
      cloud.state.clock += 5 * HOUR;
    }
    expect(begun()).toBe(1);
    // "Back up now" asks first, and sends nothing until the owner says yes.
    expect(await fresh.backup.run('tok', { reason: 'manual' })).toEqual({ ok: false, error: 'confirm_first' });
    expect(begun()).toBe(1);
    expect(fresh.logged).toEqual([]);
    // The restore brings the real books, shows them at once, then the documents.
    const r = await fresh.backup.restore('tok');
    expect(r).toMatchObject({ ok: true, documents: { total: 2, fetched: 2, failed: 0 } });
    expect(fresh.applied[0].sqlite.kv_store).toEqual(REAL.sqlite.kv_store);
    expect(fresh.reloaded).toEqual([0]);                   // the screen was reloaded before any document came down
    expect(fresh.files.size).toBe(2);
    // From then on this computer backs up as the old one did.
    expect(await fresh.backup.status('tok')).toMatchObject({ state: 'ready', firstPending: false });
    cloud.state.clock += 21 * HOUR;
    const next = await fresh.backup.runIfDue('tok');
    expect(next).toMatchObject({ ok: true, attention: null });
    expect(next.id).toBeTruthy();
    const stored = cloud.state.objects.get(cloud.state.backups.at(-1).object_path);
    expect(JSON.parse(open(stored, { code, kind: 'backup' }).plain.toString()).sqlite.kv_store).toEqual(REAL.sqlite.kv_store);
  });

  it('empty books sent by mistake the same day do not push the real copy out, and the owner picks which to restore', async () => {
    const realId = cloud.state.backups[0].id;
    cloud.state.clock += 5 * HOUR;
    const fresh = computer(cloud, { books: EMPTY });
    await fresh.backup.unlock('tok', code);
    expect((await fresh.backup.run('tok', { reason: 'manual', confirmFirst: true })).ok).toBe(true);
    const copies = (await fresh.backup.list('tok')).backups;
    expect(copies.map((b) => b.id)).toEqual([cloud.state.backups[1].id, realId]);
    expect(copies.every((b) => b.opens)).toBe(true);
    // The newest is the empty one; the copy of that morning is still there and restores.
    expect((await fresh.backup.testRestore('tok')).report.rows).toBe(0);
    expect((await fresh.backup.testRestore('tok', { id: realId })).report.rows).toBe(1);
    expect((await fresh.backup.restore('tok', { id: realId })).ok).toBe(true);
    expect(fresh.applied.at(-1).sqlite.kv_store).toEqual(REAL.sqlite.kv_store);
    // Two days of copies later it is still there; past three days the day keeps its last copy.
    for (let i = 0; i < 4; i++) { cloud.state.clock += 12 * HOUR; await fresh.backup.run('tok'); }
    expect(cloud.state.backups.some((b) => b.id === realId)).toBe(true);
    for (let i = 0; i < 4; i++) { cloud.state.clock += 12 * HOUR; await fresh.backup.run('tok'); }
    expect(cloud.state.backups.some((b) => b.id === realId)).toBe(false);
  });

  it('a copy the cloud no longer holds is said as such', async () => {
    expect(await pc.backup.restore('tok', { id: '00000000-0000-4000-8000-00000000ffff' })).toEqual({ ok: false, error: 'gone' });
    expect(pc.applied).toEqual([]);
  });

  it('after "start again with a new code" the documents are sealed again, and a restore opens them', async () => {
    const oldId = cloud.state.backups[0].id;
    const oldKey = cloud.state.key.key_id;
    // The computer was reinstalled, the code is lost: the books came back from a local file.
    const again = computer(cloud, { books: REAL, docs: DOCS });
    const code2 = again.backup.proposeCode().code;
    expect(await again.backup.setUp('tok', code2, { replace: true })).toMatchObject({ ok: true });
    // The last copy this code opens: none yet.
    expect(await again.backup.status('tok')).toMatchObject({ state: 'ready', last: null, overdue: true, count: 1 });
    cloud.state.clock += HOUR;
    expect((await again.backup.run('tok')).files).toEqual({ total: 2, sent: 2, failed: 0 });
    expect(cloud.state.fileRows.every((f) => f.key_id === cloud.state.key.key_id && f.key_id !== oldKey)).toBe(true);
    expect((await again.backup.testRestore('tok')).documents).toEqual({ total: 2, missing: 0 });
    // A clean computer with the new code: every document opens.
    const clean = computer(cloud, { books: EMPTY });
    expect(await clean.backup.restore('tok', { code: code2 })).toMatchObject({ ok: true, documents: { total: 2, fetched: 2, failed: 0 } });
    for (const [rel, text] of Object.entries(DOCS)) expect(clean.files.get(rel).toString(), rel).toBe(text);
    // The copy sealed with the lost code is listed as such, and only that code opens it.
    const listed = (await again.backup.list('tok')).backups;
    expect(listed.map((b) => [b.id === oldId, b.opens])).toEqual([[false, true], [true, false]]);
    expect(await again.backup.testRestore('tok', { id: oldId })).toEqual({ ok: false, error: 'other_code' });
    expect(await again.backup.testRestore('tok', { id: oldId, code: newRecoveryCode() })).toEqual({ ok: false, error: 'wrong_code' });
    expect((await again.backup.testRestore('tok', { id: oldId, code })).ok).toBe(true);
  });

  it('replacing the code and erasing everything are for the owner or an administrator', async () => {
    cloud.state.canManage = false;
    const other = computer(cloud);
    const first = cloud.state.key.key_id;
    expect(await other.backup.setUp('tok', other.backup.proposeCode().code, { replace: true })).toEqual({ ok: false, error: 'not_allowed' });
    expect(await pc.backup.eraseAll('tok')).toEqual({ ok: false, error: 'not_allowed' });
    expect(cloud.state.key.key_id).toBe(first);
    expect(cloud.state.backups).toHaveLength(1);
    expect(pc.key).not.toBe(null);
    // An ordinary backup needs no such right.
    cloud.state.clock += 24 * HOUR;
    expect((await pc.backup.run('tok')).ok).toBe(true);
  });

  it('a key this computer cannot keep is never sent to the cloud', async () => {
    const other = computer(cloud);
    other.keychain = false;
    const first = cloud.state.key.key_id;
    const asked = cloud.state.calls.length;
    expect(await other.backup.setUp('tok', other.backup.proposeCode().code, { replace: true })).toEqual({ ok: false, error: 'keychain' });
    expect(cloud.state.calls.length).toBe(asked);
    expect(cloud.state.key.key_id).toBe(first);
    expect((await pc.backup.status('tok')).state).toBe('ready');
  });

  it('erasing leaves nothing of the company in the cloud, however much there is, and nothing of another company is touched', async () => {
    // 250 documents, a few copies, and a file no row points at.
    for (let i = 0; i < 250; i++) {
      const h = sha(`doc ${i}`);
      cloud.state.fileRows.push({ org_id: ORG, sha256: h, size_bytes: 3, key_id: cloud.state.key.key_id, object_path: core.filePath(ORG, h), completed_at: 'x' });
      cloud.state.objects.set(core.filePath(ORG, h), Buffer.from('abc'));
    }
    for (let i = 0; i < 3; i++) { cloud.state.clock += 24 * HOUR; await pc.backup.run('tok'); }
    cloud.state.objects.set(`${ORG}/files/${sha('orphan')}`, Buffer.from('left behind'));
    cloud.state.objects.set('org-b/backups/theirs.biqbk', Buffer.from('another company'));
    cloud.state.backups.push({ id: 'b1', org_id: 'org-b', created_at: '2026-07-01T00:00:00.000Z', completed_at: 'x', object_path: 'org-b/backups/theirs.biqbk' });
    cloud.state.keys.set('org-b', { key_id: 'k', salt: 's', kdf: {} });

    // A storage call that fails: nothing is reported erased, the key stays, and it can be asked again.
    cloud.state.failStore = 'objectsList';
    expect(await pc.backup.eraseAll('tok')).toEqual({ ok: false, error: 'cloud_failed' });
    expect(cloud.state.key).not.toBe(null);
    expect(pc.key).not.toBe(null);
    cloud.state.failStore = null;

    const r = await pc.backup.eraseAll('tok');
    expect(r.ok).toBe(true);
    expect([...cloud.state.objects.keys()].filter((p) => p.startsWith(`${ORG}/`))).toEqual([]);
    expect(cloud.state.backups.filter((b) => b.org_id === ORG)).toEqual([]);
    expect(cloud.state.fileRows.filter((f) => f.org_id === ORG)).toEqual([]);
    expect(cloud.state.key).toBe(null);
    expect(pc.key).toBe(null);
    expect(await pc.backup.status('tok')).toMatchObject({ state: 'not_set_up', count: 0, files: 0 });
    // The other company's copy, row and key are where they were.
    expect(cloud.state.objects.get('org-b/backups/theirs.biqbk').toString()).toBe('another company');
    expect(cloud.state.backups.map((b) => b.id)).toEqual(['b1']);
    expect(cloud.state.keys.has('org-b')).toBe(true);
  });

  it('another company reaches nothing of this one', async () => {
    const id = cloud.state.backups[0].id;
    const doc = cloud.state.fileRows[0].sha256;
    cloud.state.orgId = 'org-b';
    expect((await cloud.call('tok', '/list')).data).toEqual({ backups: [] });
    expect(await cloud.call('tok', '/download', { id })).toMatchObject({ status: 404, data: { error: 'gone' } });
    expect(await cloud.call('tok', '/commit', { id })).toMatchObject({ status: 404 });
    expect(await cloud.call('tok', '/files/download', { sha256: doc })).toMatchObject({ status: 404 });
    expect(await cloud.call('tok', '/files/commit', { sha256: doc })).toMatchObject({ status: 404 });
    expect((await cloud.call('tok', '/files/missing', { hashes: [doc], key_id: cloud.state.key.key_id })).data).toEqual({ missing: [doc] });
    expect((await cloud.call('tok', '/status')).data).toMatchObject({ key: null, last: null, count: 0, files: 0 });
    expect((await cloud.call('tok', '/erase', { confirm: 'erase' })).data).toEqual({ ok: true, erased: 0 });
    cloud.state.orgId = ORG;
    expect((await pc.backup.testRestore('tok')).ok).toBe(true);
  });

  it('a link for a copy writes it once and can never write over a copy that counts; a document is replaced', async () => {
    const links = [...cloud.state.links.entries()];
    expect(links.filter(([url]) => url.includes('/backups/')).every(([, l]) => l.upsert === false)).toBe(true);
    expect(links.filter(([url]) => url.includes('/files/')).every(([, l]) => l.upsert === true)).toBe(true);
    const [url] = links.find(([u]) => u.includes('/backups/'));
    const before = sha256Hex(cloud.state.objects.get(cloud.state.backups[0].object_path));
    expect((await cloud.putBytes(url, Buffer.from('written over'))).ok).toBe(false);
    expect(sha256Hex(cloud.state.objects.get(cloud.state.backups[0].object_path))).toBe(before);
  });

  it('a file of the vault handed over in place of the books is refused, whatever it holds', async () => {
    const row = cloud.state.backups[0];
    const key = { kek: Buffer.from(pc.key.kek, 'base64'), salt: pc.key.salt, keyId: pc.key.keyId };
    const forged = seal(Buffer.from(JSON.stringify({ schemaVersion: 55, sqlite: { kv_store: [{ key: 'ledger', value: 'forged' }] } })), key, { kind: 'vault' });
    cloud.state.objects.set(row.object_path, forged);
    row.sha256 = sha256Hex(forged); row.size_bytes = forged.length;
    expect(await pc.backup.testRestore('tok')).toEqual({ ok: false, error: 'damaged' });
    expect(await pc.backup.restore('tok')).toEqual({ ok: false, error: 'damaged' });
    expect(pc.applied).toEqual([]);
  });

  it('a database call that fails is a failure, not an empty answer', async () => {
    cloud.state.clock += 24 * HOUR;
    // The list of documents cannot be read: nothing is sent again as if it were all missing.
    cloud.state.failStore = 'filesHave';
    const objects = cloud.state.objects.size;
    expect((await pc.backup.run('tok')).files).toEqual({ total: 2, sent: 0, failed: 2 });
    expect(cloud.state.objects.size).toBe(objects + 1);
    expect(await pc.backup.testRestore('tok')).toMatchObject({ ok: true, documents: null });
    // The list of copies cannot be read: that is not "no backup yet".
    cloud.state.failStore = 'backupsOf';
    expect(await pc.backup.status('tok')).toEqual({ ok: false, error: 'cloud_failed' });
    expect(await pc.backup.list('tok')).toEqual({ ok: false, error: 'cloud_failed' });
    // The size of an upload cannot be read: the copy does not count, and the last good one stays.
    cloud.state.failStore = 'objectSize';
    cloud.state.clock += 24 * HOUR;
    expect(await pc.backup.run('tok')).toEqual({ ok: false, error: 'cloud_failed' });
    cloud.state.failStore = null;
    expect((await pc.backup.list('tok')).backups).toHaveLength(2);
  });

  it('a backup that stopped is said: locked, never sent, failing, or days old', async () => {
    // The connection is cut at each try: said as failing, then as overdue.
    cloud.state.failPut = true;
    cloud.state.clock += 24 * HOUR;
    expect(await pc.backup.runIfDue('tok')).toEqual({ ok: false, error: 'upload_failed', attention: 'failed' });
    cloud.state.clock += 3 * 24 * HOUR;
    expect(await pc.backup.runIfDue('tok')).toEqual({ ok: false, error: 'upload_failed', attention: 'overdue' });
    // No answer at all from the cloud, with the last copy that old: said too.
    cloud.state.signedIn = false;
    expect(await pc.backup.runIfDue('tok')).toEqual({ ok: false, error: 'signed_out', attention: 'overdue' });
    cloud.state.signedIn = true; cloud.state.failPut = false;
    expect(await pc.backup.runIfDue('tok')).toMatchObject({ ok: true, attention: null });
    // Another computer replaced the code: this one is locked, and says so.
    const other = computer(cloud);
    await other.backup.setUp('tok', other.backup.proposeCode().code, { replace: true });
    cloud.state.clock += 5 * HOUR;
    expect(await pc.backup.runIfDue('tok')).toEqual({ ok: true, skipped: 'locked', attention: 'locked' });
  });

  it('the screen is told, everywhere in the app, and the first backup says when documents are missing', () => {
    const CLIENT = read('src/services/cloudBackupClient.js');
    const SECTION = read('src/components/CloudBackupSection.jsx');
    const APP = read('src/App.jsx');
    const MAIN = read('main.js');
    expect(CLIENT).toMatch(/const r = await invoke\('runIfDue'\);\s+\/\/[^\n]*\n\s+if \(r && 'attention' in r\) setAttention\(r\.attention\);/);
    expect(SECTION).toMatch(/useEffect\(\(\) => cloudBackupApi\.onAttention\(setAttention\), \[\]\);/);
    expect(APP).toMatch(/\{CLOUD_BACKUP_LIVE&&canUse\('cloudBackup'\)&&cloudUser&&<CloudBackupNotice lang=\{lang\}\/>\}/);
    for (const lang of ['fr', 'en']) {
      const block = SECTION.slice(SECTION.indexOf(`  ${lang}: {`));
      const notice = block.slice(block.indexOf('    notice: {'), block.indexOf('    },', block.indexOf('    notice: {')));
      expect([...notice.matchAll(/^ {6}(\w+):/gm)].map((m) => m[1]).sort(), lang).toEqual(['failed', 'first', 'locked', 'overdue']);
    }
    // The first backup after setup and "Back up now" report the same way.
    expect(SECTION).toMatch(/setNewCode\(null\); setLost\(false\); setConfirm\(''\);\s+showBackup\(await cloudBackupApi\.run\(\)\);/);
    expect(SECTION).toMatch(/else if \(b\.files\?\.failed\) setMsg\(\{ err: t\.backupPartial\(b\.files\.failed\) \}\);/);
    // The owner picks the copy; the main process takes nothing but a well-formed id.
    expect(SECTION).toMatch(/cloudBackupApi\.restore\(\{ \.\.\.\(pick \? \{ id: pick \} : \{\}\), \.\.\.\(code \? \{ code \} : \{\}\) \}\)/);
    expect(MAIN).toMatch(/svc\.restore\(token, \{ id: cloudCopyId\(opts\?\.id\), code: cloudCode\(opts\?\.code\) \|\| null \}\)/);
    expect(MAIN).toMatch(/svc\.run\(token, \{ reason: 'manual', confirmFirst: opts\?\.confirmFirst === true \}\)/);
    // The screen is reloaded when the books are replaced, not after the documents.
    expect(MAIN).toMatch(/afterApply: \(\) => \{\s+for \(const w of BrowserWindow\.getAllWindows\(\)\) \{ try \{ w\.webContents\.reload\(\); \}/);
    expect(MAIN).toMatch(/await finishRestore\([^\n]+, detail, \{ reload: false \}\);/);
    expect(MAIN).toMatch(/ready\(\) \{ try \{ return safeStorage\.isEncryptionAvailable\(\); \}/);
  });
});

describe('CBK-012 a last copy as the app closes', () => {
  let cloud, pc;
  beforeEach(async () => {
    cloud = fakeCloud();
    pc = computer(cloud);
    await pc.backup.setUp('tok', pc.backup.proposeCode().code);
    await pc.backup.run('tok', { reason: 'manual' });
  });

  it('sends nothing when the books did not change, and asks the cloud nothing', async () => {
    const calls = [];
    const quiet = { ...cloud, call: async (...a) => { calls.push(a); return cloud.call(...a); } };
    const same = computer(quiet);
    await same.backup.setUp('tok', same.backup.proposeCode().code, { replace: true });
    await same.backup.run('tok', { reason: 'manual' });
    calls.length = 0;
    expect(await same.backup.runAtQuit('tok')).toEqual({ ok: true, skipped: 'unchanged' });
    expect(calls).toEqual([]);
  });

  it('sends the books when they changed, and says why in the log', async () => {
    pc.books = { ...pc.books, sqlite: { ...pc.books.sqlite, kv_store: [{ key: 'a', value: '2' }] } };
    const before = cloud.state.backups.length;
    const r = await pc.backup.runAtQuit('tok');
    expect(r.ok).toBe(true);
    expect(cloud.state.backups.length).toBe(before + 1);
    expect(pc.logged.at(-1)).toMatchObject({ status: 'ok', reason: 'quit' });
    // And then nothing more to send.
    expect(await pc.backup.runAtQuit('tok')).toEqual({ ok: true, skipped: 'unchanged' });
  });

  it('never sends from a computer that holds no key, or was only given the code', async () => {
    const before = cloud.state.backups.length;
    const other = computer(cloud);
    expect(await other.backup.runAtQuit('tok')).toEqual({ ok: true, skipped: 'locked' });
    // Given the code on a second computer: it holds the key and has sent nothing yet.
    const code = pc.backup.proposeCode().code;
    const lone = fakeCloud();
    const first = computer(lone);
    await first.backup.setUp('tok', code);
    await first.backup.run('tok', { reason: 'manual' });
    const given = computer(lone, { books: { schemaVersion: 55, sqlite: { kv_store: [], source_documents: [] } } });
    expect((await given.backup.unlock('tok', code)).ok).toBe(true);
    const sent = lone.state.backups.length;
    expect(await given.backup.runAtQuit('tok')).toEqual({ ok: true, skipped: 'first' });
    expect(lone.state.backups.length).toBe(sent);
    expect(cloud.state.backups.length).toBe(before);
  });

  it('a copy that cannot be sent is logged as failed and the app still closes', async () => {
    pc.books = { ...pc.books, sqlite: { ...pc.books.sqlite, kv_store: [{ key: 'a', value: '3' }] } };
    const down = createCloudBackup({
      call: async () => { throw new Error('ENOTFOUND'); }, putBytes: cloud.putBytes, getBytes: cloud.getBytes, storageOrigin: ORIGIN,
      buildBackup: () => pc.books, keyStore: { ready: () => true, get: () => pc.key, set: () => {}, clear: () => {} },
      vault: { list: () => [], read: () => null, has: () => false, write: () => {} },
      log: (e) => pc.logged.push(e), lastGood: () => null, appVersion: '9.9.9', companyId: 'c1',
    });
    const r = await down.runAtQuit('tok');
    expect(r.ok).toBe(false);
    expect(pc.logged.at(-1)).toMatchObject({ status: 'failed', reason: 'quit' });
  });
});

describe('CBK-013 holding the close', () => {
  const gate = (over = {}) => {
    const timers = [];
    const asked = [];
    const g = createQuitGate({
      live: true, hasKey: () => true, ask: () => asked.push(1), waitMs: 30000,
      setTimer: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; },
      clearTimer: (id) => { timers[id].cleared = true; },
      ...over,
    });
    return { g, timers, asked };
  };

  it('holds the close once, asks the screen, and closes when the screen answers', () => {
    const { g, timers, asked } = gate();
    let closed = 0;
    expect(g.hold(() => { closed += 1; })).toBe(true);
    expect(asked.length).toBe(1);
    expect(timers[0].ms).toBe(QUIT_BACKUP_WAIT_MS);
    // A second close request while waiting is still held, and asks nothing more.
    expect(g.hold(() => { closed += 10; })).toBe(true);
    expect(asked.length).toBe(1);
    g.done();
    expect(closed).toBe(1);
    expect(timers[0].cleared).toBe(true);
    // The close that follows goes through, and a late answer does nothing.
    expect(g.hold(() => { closed += 100; })).toBe(false);
    g.done();
    expect(closed).toBe(1);
  });

  it('closes by itself when the screen never answers', () => {
    const { g, timers } = gate();
    let closed = 0;
    g.hold(() => { closed += 1; });
    timers[0].fn();
    expect(closed).toBe(1);
    expect(g.hold(() => {})).toBe(false);
  });

  it('holds nothing while the backup is off, with no key, or with no screen to ask', () => {
    expect(gate({ live: false }).g.hold(() => {})).toBe(false);
    expect(gate({ hasKey: () => false }).g.hold(() => {})).toBe(false);
    expect(gate({ hasKey: () => { throw new Error('keychain'); } }).g.hold(() => {})).toBe(false);
    const none = gate({ ask: () => { throw new Error('no_window'); } });
    expect(none.g.hold(() => {})).toBe(false);
    expect(none.timers[0].cleared).toBe(true);
    expect(none.g.hold(() => {})).toBe(false);
  });

  it('a close that throws is not held a second time', () => {
    const { g } = gate();
    g.hold(() => { throw new Error('window gone'); });
    expect(() => g.done()).not.toThrow();
    expect(g.state).toBe('done');
  });

  it('is wired on both ways an app closes, and only while a screen listens', () => {
    const MAIN = read('main.js');
    expect(MAIN).toMatch(/app\.on\('before-quit', \(e\) => \{ if \(quitGate\.hold\(\(\) => app\.quit\(\)\)\) e\.preventDefault\(\); \}\);/);
    expect(MAIN).toMatch(/win\.on\('close', \(e\) => \{\s+if \(process\.platform === 'darwin'\) return;/);
    expect(MAIN).toMatch(/hasKey: \(\) => \{ if \(!_quitScreenListening\) return false;/);
    expect(MAIN).toMatch(/win\.webContents\.on\('did-start-loading', \(\) => \{ _quitScreenListening = false; \}\);/);
    expect(MAIN).toContain("live: CLOUD_BACKUP_LIVE,");
    expect(MAIN).toContain("cloudBackupHandle('cloudBackup:runAtQuit',   (svc, token) => svc.runAtQuit(token));");
    const preload = fs.readFileSync(path.resolve(__dirname, '../../../preload.js'), 'utf8');
    expect(preload).toContain("ipcRenderer.send('cloudBackup:quitListening', true);");
    expect(preload).toContain("quitDone: () => ipcRenderer.send('cloudBackup:quitDone'),");
    const client = fs.readFileSync(path.resolve(__dirname, '../../services/cloudBackupClient.js'), 'utf8');
    expect(client).toMatch(/finally \{ api\.quitDone\(\); \}/);
    const screen = fs.readFileSync(path.resolve(__dirname, '../../components/CloudBackupSection.jsx'), 'utf8');
    for (const k of ['quitTitle', 'quitHint', 'quitNow']) expect(screen.split(`${k}:`).length, k).toBe(3);
  });
});
