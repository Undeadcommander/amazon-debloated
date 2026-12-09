// End-to-end encryption for sync (ported from Dosely's syncCrypto). Bare's server only ever holds ciphertext.
//
// Keys: each account has one random AES-256-GCM data key. The server stores it only wrapped, twice: by a key derived
// from the sync passphrase (PBKDF2-SHA-256, 600k iterations) and by one derived from a random 128-bit recovery key
// (HKDF-SHA-256). Each wrapping has a check value, so a wrong secret is told apart from damaged data. The recovery key
// is also kept encrypted with the data key, so an unlocked device can show it again or re-wrap the data key. On a
// device the data key is kept as a non-extractable CryptoKey in IndexedDB. That stops it being copied by accident,
// but it is not a wall: an unlocked, signed-in page can read the recovery key back and with it the raw data key, which
// "change passphrase" relies on. Anything that runs code in Bare's page could do the same, which is why the page
// loads no third-party code. Known limit: key slots aren't bound to a key revision, so a server holding an old
// passphrase's slot could offer it again; it still needs that old passphrase (and a signed-in session) to use it.
//
// The synced state is one envelope: JSON → gzip → padded to 4 KB steps → AES-GCM, bound (additional data) to the
// account, the key and the revision, so the server cannot move it between accounts or pass an old copy off as new.

export const KDF_ITERATIONS = 600000;
export const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 5000000;
const MIN_PASSPHRASE = 12;
const IV_BYTES = 12, SALT_BYTES = 16, RECOVERY_BYTES = 16, PAD = 4096;
const CHECK_TEXT = 'bare key check v1';
const MAX_BOX = 4096;

const MESSAGES = {
  'wrong-passphrase': 'That passphrase doesn’t unlock this account. Check it and try again.',
  'wrong-recovery-key': 'That recovery key doesn’t belong to this account.',
  'invalid-recovery-key': 'That doesn’t look like a recovery key. It has 7 groups of 4 letters and digits; check for typos.',
  'weak-passphrase': 'Choose a longer, harder-to-guess passphrase.',
  corrupt: 'The synced data is damaged and can’t be read.',
  unsupported: 'Your data was synced by a newer version of Bare. Reload the page to update.',
};
export class SyncCryptoError extends Error {
  constructor(code) { super(MESSAGES[code] || code); this.name = 'SyncCryptoError'; this.code = code; }
}

// ---- Bytes ----
const subtle = () => globalThis.crypto.subtle;
const randomBytes = n => globalThis.crypto.getRandomValues(new Uint8Array(n));
const utf8 = text => new TextEncoder().encode(text);
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
export function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function fromBase64(text) {
  if (typeof text !== 'string' || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new SyncCryptoError('corrupt');
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

// ---- What each ciphertext is bound to ----
const aad = (...parts) => utf8(['bare', 'v1', ...parts].join('\u0000'));
const wrapAad = (account, keyId, slot) => aad(account, 'keys', keyId, slot, 'dek');
const checkAad = (account, keyId, slot) => aad(account, 'keys', keyId, slot, 'check');
const recoveryBoxAad = (account, keyId) => aad(account, 'keys', keyId, 'recovery-box');
const stateAad = (account, keyId, rev) => aad(account, 'state', keyId, String(rev));

// ---- Recovery key: 128 random bits + a 10-bit checksum, Crockford base32, 7 groups of 4 ----
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
async function checksum10(raw) {
  const h = new Uint8Array(await subtle().digest('SHA-256', raw));
  return (h[0] << 2) | (h[1] >> 6);
}
export async function formatRecoveryKey(raw) {
  if (raw.length !== RECOVERY_BYTES) throw new Error('bad recovery key length');
  let bits = 0n;
  for (const x of raw) bits = (bits << 8n) | BigInt(x);
  bits <<= 2n; // 130 bits = 26 characters
  let chars = '';
  for (let i = 25; i >= 0; i--) chars += B32[Number((bits >> BigInt(i * 5)) & 31n)];
  const sum = await checksum10(raw);
  return (chars + B32[sum >> 5] + B32[sum & 31]).match(/.{4}/g).join('-');
}
export async function parseRecoveryKey(input) {
  const s = String(input).toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== 28 || [...s].some(c => !B32.includes(c))) throw new SyncCryptoError('invalid-recovery-key');
  let bits = 0n;
  for (const c of s.slice(0, 26)) bits = (bits << 5n) | BigInt(B32.indexOf(c));
  if ((bits & 3n) !== 0n) throw new SyncCryptoError('invalid-recovery-key');
  bits >>= 2n;
  const raw = new Uint8Array(RECOVERY_BYTES);
  for (let i = RECOVERY_BYTES - 1; i >= 0; i--) { raw[i] = Number(bits & 0xffn); bits >>= 8n; }
  const sum = await checksum10(raw);
  if (B32.indexOf(s[26]) !== sum >> 5 || B32.indexOf(s[27]) !== (sum & 31)) throw new SyncCryptoError('invalid-recovery-key');
  return raw;
}
/** Shape only (no checksum): decides which unlock to try first. A passphrase can match too, so callers fall back. */
export const looksLikeRecoveryKey = input => /^\s*[0-9a-z]{4}([\s-]+[0-9a-z]{4}){6}\s*$/i.test(input) || /^\s*[0-9a-z]{28}\s*$/i.test(input);

// ---- The key record the server keeps: { v, keyId, pass, recovery, recoveryBox } ----
const isRecord = x => typeof x === 'object' && x !== null && !Array.isArray(x);
const KEY_ID = /^[A-Za-z0-9_-]{16,64}$/;
/** Base64 that decodes to `min`–`max` bytes, or corrupt. */
function b64Field(x, min, max) {
  if (typeof x !== 'string' || x.length > MAX_BOX) throw new SyncCryptoError('corrupt');
  const n = fromBase64(x).length;
  if (n < min || n > max) throw new SyncCryptoError('corrupt');
  return x;
}
const parseBox = x => {
  if (!isRecord(x)) throw new SyncCryptoError('corrupt');
  return { iv: b64Field(x.iv, IV_BYTES, IV_BYTES), ct: b64Field(x.ct, 17, MAX_BOX) }; // at least one byte plus the 16-byte tag
};
/** Validates a key record from the server; returns a clean copy with only known fields. */
export function parseKeys(x) {
  if (!isRecord(x)) throw new SyncCryptoError('corrupt');
  if (typeof x.v === 'number' && x.v > 1) throw new SyncCryptoError('unsupported');
  if (x.v !== 1 || typeof x.keyId !== 'string' || !KEY_ID.test(x.keyId) || !isRecord(x.pass) || !isRecord(x.recovery)) throw new SyncCryptoError('corrupt');
  const { pass, recovery } = x;
  if (pass.kdf !== 'PBKDF2-SHA-256' || recovery.kdf !== 'HKDF-SHA-256') throw new SyncCryptoError('unsupported');
  if (!Number.isInteger(pass.iterations) || pass.iterations < MIN_ITERATIONS || pass.iterations > MAX_ITERATIONS) throw new SyncCryptoError('corrupt');
  for (const salt of [pass.salt, recovery.salt]) b64Field(salt, SALT_BYTES, SALT_BYTES);
  return {
    v: 1, keyId: x.keyId,
    pass: { kdf: 'PBKDF2-SHA-256', iterations: pass.iterations, salt: pass.salt, wrapped: parseBox(pass.wrapped), check: parseBox(pass.check) },
    recovery: { kdf: 'HKDF-SHA-256', salt: recovery.salt, wrapped: parseBox(recovery.wrapped), check: parseBox(recovery.check) },
    recoveryBox: parseBox(x.recoveryBox),
  };
}

// ---- Key derivation and wrapping ----
const KEK_USAGES = ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'];
const DEK_USAGES = ['encrypt', 'decrypt'];
const AES = { name: 'AES-GCM', length: 256 };

async function passphraseKek(passphrase, salt, iterations) {
  const material = await subtle().importKey('raw', utf8(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, AES, false, KEK_USAGES);
}
async function recoveryKek(raw, salt) {
  const material = await subtle().importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8('bare recovery kek v1') }, material, AES, false, KEK_USAGES);
}
async function seal(key, plain, additionalData) {
  const iv = randomBytes(IV_BYTES);
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData }, key, plain);
  return { iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
}
/** Throws on any failure: wrong key, tampering, or data bound to something else. */
async function open(key, box, additionalData) {
  const iv = fromBase64(box.iv);
  if (iv.length !== IV_BYTES) throw new SyncCryptoError('corrupt');
  return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv, additionalData }, key, fromBase64(box.ct)));
}
async function wrapDek(dek, kek, additionalData) {
  const iv = randomBytes(IV_BYTES);
  const ct = await subtle().wrapKey('raw', dek, kek, { name: 'AES-GCM', iv, additionalData });
  return { iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
}
async function unwrapDek(box, kek, additionalData, extractable) {
  const iv = fromBase64(box.iv);
  if (iv.length !== IV_BYTES) throw new SyncCryptoError('corrupt');
  return subtle().unwrapKey('raw', fromBase64(box.ct), kek, { name: 'AES-GCM', iv, additionalData }, AES, extractable, DEK_USAGES);
}
/** The check value first (a wrong secret), then the wrapped key itself (damaged data). */
async function unwrapSlot(kek, account, keys, slot, extractable, wrong) {
  let check;
  try { check = await open(kek, keys[slot].check, checkAad(account, keys.keyId, slot)); } catch { throw new SyncCryptoError(wrong); }
  if (new TextDecoder().decode(check) !== CHECK_TEXT) throw new SyncCryptoError(wrong);
  try { return await unwrapDek(keys[slot].wrapped, kek, wrapAad(account, keys.keyId, slot), extractable); } catch { throw new SyncCryptoError('corrupt'); }
}

async function passSlot(dek, account, keyId, passphrase, iterations) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) throw new SyncCryptoError('weak-passphrase');
  const salt = randomBytes(SALT_BYTES);
  const kek = await passphraseKek(passphrase, salt, iterations);
  return { kdf: 'PBKDF2-SHA-256', iterations, salt: toBase64(salt), wrapped: await wrapDek(dek, kek, wrapAad(account, keyId, 'pass')), check: await seal(kek, utf8(CHECK_TEXT), checkAad(account, keyId, 'pass')) };
}
async function recoverySlot(dek, account, keyId) {
  const raw = randomBytes(RECOVERY_BYTES), salt = randomBytes(SALT_BYTES);
  const kek = await recoveryKek(raw, salt);
  const recoveryKey = await formatRecoveryKey(raw);
  raw.fill(0);
  return {
    recovery: { kdf: 'HKDF-SHA-256', salt: toBase64(salt), wrapped: await wrapDek(dek, kek, wrapAad(account, keyId, 'recovery')), check: await seal(kek, utf8(CHECK_TEXT), checkAad(account, keyId, 'recovery')) },
    recoveryBox: await seal(dek, utf8(recoveryKey), recoveryBoxAad(account, keyId)),
    recoveryKey,
  };
}
/** A non-extractable copy, for keeping on the device. */
async function lockDown(dek) {
  if (!dek.extractable) return dek;
  const raw = new Uint8Array(await subtle().exportKey('raw', dek));
  try { return await subtle().importKey('raw', raw, AES, false, DEK_USAGES); } finally { raw.fill(0); }
}

/** First-time setup (or starting over): a new data key, wrapped by the passphrase and a new recovery key. */
export async function createKeyBundle(account, passphrase, iterations = KDF_ITERATIONS) {
  const dek = await subtle().generateKey(AES, true, DEK_USAGES);
  const keyId = toBase64(randomBytes(12)).replace(/\+/g, '-').replace(/\//g, '_');
  const pass = await passSlot(dek, account, keyId, passphrase, iterations);
  const { recovery, recoveryBox, recoveryKey } = await recoverySlot(dek, account, keyId);
  return { keys: { v: 1, keyId, pass, recovery, recoveryBox }, dek: await lockDown(dek), recoveryKey };
}
export async function unlockWithPassphrase(keys, account, passphrase, extractable = false) {
  const kek = await passphraseKek(passphrase, fromBase64(keys.pass.salt), keys.pass.iterations);
  return unwrapSlot(kek, account, keys, 'pass', extractable, 'wrong-passphrase');
}
export async function unlockWithRecoveryKey(keys, account, recoveryKey, extractable = false) {
  const raw = await parseRecoveryKey(recoveryKey);
  const kek = await recoveryKek(raw, fromBase64(keys.recovery.salt));
  return unwrapSlot(kek, account, keys, 'recovery', extractable, 'wrong-recovery-key');
}
/**
 * Either secret, in one box: a recovery-key shape is tried as one first, then as a passphrase. When neither works,
 * the recovery-key error is the one shown, since that is most likely what was typed.
 */
export async function unlock(keys, account, secret) {
  if (!looksLikeRecoveryKey(secret)) return unlockWithPassphrase(keys, account, secret);
  try { return await unlockWithRecoveryKey(keys, account, secret); } catch (asKey) {
    if (asKey.code === 'corrupt') throw asKey;
    try { return await unlockWithPassphrase(keys, account, secret); } catch (asPass) { throw asPass.code === 'wrong-passphrase' ? asKey : asPass; }
  }
}
export async function readRecoveryKey(keys, account, dek) {
  try { return decode(await open(dek, keys.recoveryBox, recoveryBoxAad(account, keys.keyId))); } catch { throw new SyncCryptoError('corrupt'); }
}
/** A short-lived extractable data key (through the stored recovery key), needed to wrap it again. */
const extractableDek = async (keys, account, dek) => unlockWithRecoveryKey(keys, account, await readRecoveryKey(keys, account, dek), true);
/** New passphrase: re-wraps the data key only, so data and other devices are unaffected. */
export async function changePassphrase(keys, account, dek, passphrase, iterations = KDF_ITERATIONS) {
  return { ...keys, pass: await passSlot(await extractableDek(keys, account, dek), account, keys.keyId, passphrase, iterations) };
}
/** New recovery key (the old one stops working). */
export async function regenerateRecoveryKey(keys, account, dek) {
  const { recovery, recoveryBox, recoveryKey } = await recoverySlot(await extractableDek(keys, account, dek), account, keys.keyId);
  return { keys: { ...keys, recovery, recoveryBox }, recoveryKey };
}

// ---- The synced state: [flags:1][length:4][payload][zero padding to a multiple of 4 KB] ----
const GZIP = 1;
export async function encryptState(dek, account, keyId, rev, state) {
  let payload = utf8(JSON.stringify(state)), flags = 0;
  if (typeof CompressionStream !== 'undefined') { payload = await pipe(payload, new CompressionStream('gzip')); flags |= GZIP; }
  const plain = new Uint8Array(Math.ceil((5 + payload.length) / PAD) * PAD);
  plain[0] = flags;
  new DataView(plain.buffer).setUint32(1, payload.length);
  plain.set(payload, 5);
  return { v: 1, keyId, ...await seal(dek, plain, stateAad(account, keyId, rev)) };
}
/** Throws SyncCryptoError('corrupt') when the envelope is damaged, tampered with, or bound to another account/key/rev. */
export async function decryptState(dek, account, keyId, rev, envelope) {
  if (!isRecord(envelope)) throw new SyncCryptoError('corrupt');
  if (typeof envelope.v === 'number' && envelope.v > 1) throw new SyncCryptoError('unsupported'); // before any other field: a newer format may differ
  if (envelope.v !== 1 || envelope.keyId !== keyId || typeof envelope.iv !== 'string' || typeof envelope.ct !== 'string') throw new SyncCryptoError('corrupt');
  try {
    const plain = await open(dek, envelope, stateAad(account, keyId, rev));
    if (plain.length < 5) throw new Error('short');
    const length = new DataView(plain.buffer, plain.byteOffset).getUint32(1);
    if (5 + length > plain.length) throw new Error('bad length');
    let data = plain.slice(5, 5 + length);
    if (plain[0] & ~GZIP) throw new SyncCryptoError('unsupported'); // a flag only a newer version knows
    if (plain[0] & GZIP) data = await pipe(data, new DecompressionStream('gzip'));
    return JSON.parse(decode(data));
  } catch (error) { throw error instanceof SyncCryptoError ? error : new SyncCryptoError('corrupt'); }
}

// ---- This device's copy of the data key (IndexedDB; memory only where IndexedDB is unavailable) ----
export function createKeyStore(win = globalThis) {
  const memory = new Map();
  const idb = win.indexedDB;
  const run = (mode, fn) => new Promise((resolve, reject) => {
    const req = idb.open('bare-keys', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('keys');
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('keys', mode);
      let result;
      const r = fn(tx.objectStore('keys'));
      if (r) r.onsuccess = () => { result = r.result; };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
  const valid = v => v && typeof v.keyId === 'string' && v.key && typeof v.key === 'object' && v.key.extractable === false ? { key: v.key, keyId: v.keyId } : null;
  // IndexedDB is the record, so a sign-out in another tab reaches this one. Where it fails (some private modes), the
  // key lives in this page's memory only and the device unlocks again next time.
  let fallback = !idb;
  const attempt = async (mode, fn) => { if (fallback) return undefined; try { return await run(mode, fn); } catch { fallback = true; return undefined; } };
  return {
    async load(account) {
      const stored = await attempt('readonly', s => s.get(account));
      return fallback ? memory.get(account) ?? null : valid(stored);
    },
    async save(account, value) {
      if (value.key.extractable) throw new Error('Only non-extractable keys are kept');
      memory.set(account, value);
      await attempt('readwrite', s => s.put(value, account));
    },
    /** Forgets every account's key on this device (sign-out). */
    async forgetAll() {
      memory.clear();
      if (!idb) return;
      await run('readwrite', s => s.clear()); // a failure means a key may still be stored: the caller must say so
    },
    /** Forgets this account's key only if it is still the one with `keyId`, so a newer key saved meanwhile is kept. */
    async forgetIf(account, keyId) {
      if (memory.get(account)?.keyId === keyId) memory.delete(account);
      await attempt('readwrite', s => { const r = s.get(account); r.onsuccess = () => { if (r.result?.keyId === keyId) s.delete(account); }; });
    },
  };
}
