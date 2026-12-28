// Cloud backup: the rules that need no network, shared by the edge function and
// its tests (src/__tests__/backup/cloudBackup.test.js).
//
// The app seals a full backup on the computer with a key only the owner holds
// (src/backup/backupCrypto.mjs) and sends the sealed file here. This side
// stores it, hands it back to the same company, and keeps every copy of the
// last three days, then 30 daily and 12 monthly copies. It never holds anything
// that opens a backup.
import { RELAY_PLANS } from '../ai-relay/core.js';

// One list of the plans that include the cloud features.
export const BACKUP_PLANS = RELAY_PLANS;

export const BUCKET = 'company-backups';
export const KEEP_DAILY = 30;
export const KEEP_MONTHLY = 12;
// Every copy of the last three days is kept, whichever computer sent it: a
// copy sent by mistake (empty books on a new computer) does not push out the
// good one of that morning, and the owner has time to see it.
export const KEEP_RECENT_HOURS = 72;
// A sealed file stays under 50 MB, the most the storage takes on its smallest
// plan (the bucket's own limit, in the migration).
export const MAX_BACKUP_BYTES = 48 * 1024 * 1024;
export const MAX_FILE_BYTES = 48 * 1024 * 1024;         // a document, before sealing
export const MAX_SEALED_FILE_BYTES = 49 * 1024 * 1024;  // the same, sealed
// Few enough that the list fits in one database request.
export const MAX_HASHES_PER_CALL = 100;
export const LIST_LIMIT = 200;
export const ERASE_BATCH = 100;
// An upload that was started and never finished is forgotten after a day.
export const PENDING_HOURS = 24;
export const DOWNLOAD_SECONDS = 300;

/** The path inside the function, whatever the gateway put in front of it. */
export function routeOf(pathname) {
  const m = /\/company-backup(?=\/|$)/.exec(pathname);
  const rest = m ? pathname.slice(m.index + '/company-backup'.length) : pathname;
  return rest.replace(/\/+$/, '') || '/';
}

export const isSha256 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export const isUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
export const isKeyId = (v) => typeof v === 'string' && /^[0-9a-f]{24}$/.test(v);
export const isSalt = (v) => typeof v === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(v);
export const isSize = (v, max) => Number.isInteger(v) && v > 0 && v <= max;

// The settings of the key: only the ones the app writes are accepted.
export function cleanKdf(kdf) {
  if (!kdf || kdf.name !== 'scrypt') return null;
  const { N, r, p } = kdf;
  if (![N, r, p].every(Number.isInteger) || N < 16384 || N > 1048576 || r < 8 || r > 32 || p < 1 || p > 4) return null;
  return { name: 'scrypt', N, r, p };
}

export const cleanText = (v, max) => (typeof v === 'string' ? v.replace(/[^\w.+-]/g, '').slice(0, max) : '');

// Where a company's files sit in the bucket. Every path starts with the
// company's own id, taken from its sign-in, never from the request.
export const backupPath = (orgId, backupId) => `${orgId}/backups/${backupId}.biqbk`;
export const filePath = (orgId, sha256) => `${orgId}/files/${sha256}`;

// Which backups to erase. `backups` are the finished ones: { id, created_at }.
// Kept: every copy of the last three days, the latest copy of each of the 30
// most recent days that have one, and the latest copy of each of the 12 most
// recent months that have one. The newest backup is always kept.
export function backupsToErase(backups, { daily = KEEP_DAILY, monthly = KEEP_MONTHLY, recentHours = KEEP_RECENT_HOURS, nowMs = Date.now() } = {}) {
  const sorted = [...(backups || [])]
    .filter((b) => b && b.id && b.created_at)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const keep = new Set();
  const days = new Set();
  const months = new Set();
  const recent = nowMs - recentHours * 3600 * 1000;
  for (const b of sorted) {
    if (Date.parse(b.created_at) >= recent) keep.add(b.id);
    const day = String(b.created_at).slice(0, 10);
    const month = day.slice(0, 7);
    if (!days.has(day) && days.size < daily) { days.add(day); keep.add(b.id); }
    if (!months.has(month) && months.size < monthly) { months.add(month); keep.add(b.id); }
  }
  if (sorted[0]) keep.add(sorted[0].id);
  return sorted.filter((b) => !keep.has(b.id)).map((b) => b.id);
}

// Uploads that were begun and never finished, old enough to forget.
export function stalePending(rows, nowMs = Date.now()) {
  const limit = nowMs - PENDING_HOURS * 3600 * 1000;
  return (rows || []).filter((r) => r && !r.completed_at && Date.parse(r.created_at) < limit).map((r) => r.id);
}
