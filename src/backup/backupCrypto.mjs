// Sealing a cloud backup on the computer, before it leaves it.
//
// The owner holds the key. At setup BalanceIQ shows a recovery code once; a key
// is worked out from that code (scrypt) and kept in this computer's keychain so
// the daily backup needs no typing. Each file sent (a backup, a vault document)
// is compressed, then encrypted with a random key of its own (AES-256-GCM), and
// that key is wrapped with the owner's key. What reaches the cloud is the sealed
// file and nothing that opens it: without the recovery code nobody can read a
// backup, BalanceIQ included. A lost code means the cloud copies cannot be opened.
//
// The sealed file:
//   "BIQBK1\n"  |  header length (4 bytes)  |  header (JSON)  |  encrypted bytes
// The header holds no secret: the scrypt salt and settings, the id of the key,
// the wrapped file key, and the size and SHA-256 of the content.
//
// Node only (main process and tests). Never log a code, a key or a sealed file.

import crypto from 'node:crypto';
import zlib from 'node:zlib';

const MAGIC = Buffer.from('BIQBK1\n', 'utf8');
const FORMAT_VERSION = 1;
// scrypt settings: about a tenth of a second and 32 MB on a laptop, once per
// setup or restore (the daily backup uses the key kept in the keychain).
const KDF = Object.freeze({ name: 'scrypt', N: 32768, r: 8, p: 1 });
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const MAX_HEADER_BYTES = 4096;

// The recovery code: 25 characters in five groups, from an alphabet with no
// look-alikes (no I, L, O or U). 125 bits.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 25;
const CODE_GROUP = 5;

const ERR_WRONG_CODE = 'ERR_BACKUP_WRONG_CODE';
const ERR_DAMAGED = 'ERR_BACKUP_DAMAGED';
const ERR_NOT_A_BACKUP = 'ERR_BACKUP_NOT_RECOGNIZED';

function newRecoveryCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let out = '';
  // 256 is a multiple of 32, so every character is equally likely.
  for (let i = 0; i < CODE_LENGTH; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out.match(new RegExp(`.{${CODE_GROUP}}`, 'g')).join('-');
}

// What the owner typed, as the code is stored: capitals, no spaces or dashes,
// and the letters people type for a digit turned back into it.
function normalizeRecoveryCode(text) {
  return String(text || '').toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0').replace(/[IL]/g, '1').replace(/U/g, 'V');
}

function validRecoveryCode(text) {
  const c = normalizeRecoveryCode(text);
  return c.length === CODE_LENGTH && [...c].every((ch) => CODE_ALPHABET.includes(ch));
}

// The id of a key: tells two keys apart, and a wrong code from a right one,
// without giving anything away about the key.
function keyIdOf(kek) {
  return crypto.createHmac('sha256', kek).update('balanceiq-backup-key-id').digest('hex').slice(0, 24);
}

// The owner's key, from the recovery code. `salt` (base64) is given when the
// key already exists (a restore, a second computer); a new one is drawn otherwise.
function deriveKey(code, salt = null) {
  if (!validRecoveryCode(code)) throw new Error(ERR_WRONG_CODE);
  const saltBuf = salt ? Buffer.from(String(salt), 'base64') : crypto.randomBytes(SALT_BYTES);
  if (saltBuf.length !== SALT_BYTES) throw new Error(ERR_DAMAGED);
  const kek = crypto.scryptSync(normalizeRecoveryCode(code), saltBuf, KEY_BYTES, {
    N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 128 * KDF.N * KDF.r * 2,
  });
  return { kek, salt: saltBuf.toString('base64'), keyId: keyIdOf(kek), kdf: { ...KDF } };
}

function encrypt(key, plain, aad) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data };
}

function decrypt(key, { iv, tag }, data, aad) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// What the two locks are tied to: every field of the header that says what the
// file is. Built the same way when sealing and when opening.
const aadOf = (h) => Buffer.from(['BIQBK1', h.kind, h.keyId, h.sha256, h.kdf?.salt, h.size, h.createdAt].join('|'), 'utf8');

// Seal `plain` (a Buffer) with the owner's key ({ kek, salt, keyId } from
// deriveKey or the keychain). `kind` says what it is ('backup' or 'vault').
function seal(plain, key, { kind = 'backup', createdAt = null } = {}) {
  if (!Buffer.isBuffer(plain)) throw new TypeError('seal: a Buffer is expected');
  if (!key || !Buffer.isBuffer(key.kek) || key.kek.length !== KEY_BYTES || !key.salt || !key.keyId) throw new Error(ERR_WRONG_CODE);
  const sha256 = sha256Hex(plain);
  const stamp = createdAt || new Date().toISOString();
  // Everything the header says is bound to both layers: a header moved onto
  // another file, or one field of it changed, does not open.
  const aad = aadOf({ kind, keyId: key.keyId, sha256, kdf: { salt: key.salt }, size: plain.length, createdAt: stamp });
  const fileKey = crypto.randomBytes(KEY_BYTES);
  const body = encrypt(fileKey, zlib.gzipSync(plain), aad);
  const wrapped = encrypt(key.kek, fileKey, aad);
  const header = Buffer.from(JSON.stringify({
    v: FORMAT_VERSION, kind,
    kdf: { ...KDF, salt: key.salt }, keyId: key.keyId,
    wrap: { iv: wrapped.iv, tag: wrapped.tag, key: wrapped.data.toString('base64') },
    data: { iv: body.iv, tag: body.tag },
    size: plain.length, sha256,
    createdAt: stamp,
  }), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length, 0);
  return Buffer.concat([MAGIC, len, header, body.data]);
}

// The header of a sealed file, without opening it.
function readHeader(sealed) {
  if (!Buffer.isBuffer(sealed) || sealed.length < MAGIC.length + 4 || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error(ERR_NOT_A_BACKUP);
  }
  const len = sealed.readUInt32BE(MAGIC.length);
  const start = MAGIC.length + 4;
  if (len <= 0 || len > MAX_HEADER_BYTES || sealed.length < start + len) throw new Error(ERR_DAMAGED);
  let header;
  try { header = JSON.parse(sealed.subarray(start, start + len).toString('utf8')); } catch (_) { throw new Error(ERR_DAMAGED); }
  if (!header || header.v !== FORMAT_VERSION || !header.kdf?.salt || !header.keyId || !header.wrap || !header.data) throw new Error(ERR_DAMAGED);
  return { header, bodyStart: start + len };
}

// Open a sealed file with the recovery code ({ code }) or with the key kept on
// this computer ({ kek }). A wrong code is told apart from a damaged file.
// `kind` is what the caller expects ('backup' or 'vault'): a document of the
// vault handed over in place of the books is refused, whatever it holds.
function open(sealed, { code = null, kek = null, kind = null } = {}) {
  const { header, bodyStart } = readHeader(sealed);
  if (kind && header.kind !== kind) throw new Error(ERR_DAMAGED);
  let key = kek;
  if (!key) {
    if (header.kdf.name !== KDF.name || header.kdf.N !== KDF.N || header.kdf.r !== KDF.r || header.kdf.p !== KDF.p) throw new Error(ERR_DAMAGED);
    key = deriveKey(code, header.kdf.salt).kek;
  }
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new Error(ERR_WRONG_CODE);
  const idOk = crypto.timingSafeEqual(Buffer.from(keyIdOf(key)), Buffer.from(String(header.keyId).padEnd(24).slice(0, 24)));
  if (!idOk) throw new Error(ERR_WRONG_CODE);
  const aad = aadOf(header);
  let plain;
  try {
    const fileKey = decrypt(key, header.wrap, Buffer.from(header.wrap.key, 'base64'), aad);
    plain = zlib.gunzipSync(decrypt(fileKey, header.data, sealed.subarray(bodyStart), aad));
  } catch (_) { throw new Error(ERR_DAMAGED); }
  if (plain.length !== header.size || sha256Hex(plain) !== header.sha256) throw new Error(ERR_DAMAGED);
  return { plain, header };
}

export {
  newRecoveryCode, normalizeRecoveryCode, validRecoveryCode, deriveKey, keyIdOf, seal, open, readHeader, sha256Hex,
  KDF, CODE_LENGTH, ERR_WRONG_CODE, ERR_DAMAGED, ERR_NOT_A_BACKUP,
};
