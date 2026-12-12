// Optional sync with Google, end-to-end encrypted. Loaded only for people who turned it on (or open Your data). This
// browser stays the source the page reads; sync keeps an encrypted copy on Bare's server and merges changes from other
// devices into it. Signing in with Google is not enough to read it: a device also needs the account's data key, which
// it gets only from the sync passphrase or the recovery key (public/crypto.js). Without it nothing is downloaded,
// merged or shown.
import { emptyState, normalizeState, MAX_ITEMS, MAX_PRODUCTS, MAX_LISTS } from './core.js';
import { KDF_ITERATIONS, SyncCryptoError, createKeyStore, createKeyBundle, unlock, readRecoveryKey, changePassphrase, regenerateRecoveryKey, encryptState, decryptState, parseKeys } from './crypto.js';

export const META_KEY = 'bare-sync-v1';
const MAX_LIST_ITEMS = 1000;
const MAX_BODY = 1000000;
const DEBOUNCE_MS = 2000;
const PULL_EVERY_MS = 30000;

// ---- Three-way merge: base is the last state both sides agreed on ----
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const byId = list => new Map(list.map(x => [x.id, x]));
/** One entry: an edit beats an unchanged copy, local beats remote when both edited, and a delete wins only over an unchanged entry. */
function pick(base, local, remote) {
  if (local !== undefined && remote !== undefined) return same(local, base) ? remote : local;
  const present = local ?? remote;
  if (present === undefined || base === undefined) return present;
  return same(present, base) ? undefined : present;
}
function mergeItems(base, local, remote) {
  const gone = new Set(base.filter(id => !local.includes(id) || !remote.includes(id)));
  return [...new Set([...local, ...remote])].filter(id => !gone.has(id));
}
function pickList(base, local, remote) {
  if (local && remote) return { id: local.id, name: same(local.name, base?.name) ? remote.name : local.name, items: mergeItems(base?.items ?? [], local.items, remote.items) };
  return pick(base, local, remote);
}
function mergeKeyed(base, local, remote, choose) {
  const B = byId(base), L = byId(local), R = byId(remote);
  const out = [];
  for (const id of [...L.keys(), ...[...R.keys()].filter(id => !L.has(id))]) {
    const value = choose(B.get(id), L.get(id), R.get(id));
    if (value !== undefined) out.push(value);
  }
  return out;
}

/** → { state } or { overflow: true } when the merged result would break Bare's limits (nothing is truncated). */
export function mergeThree(baseInput, localInput, remoteInput) {
  const [b, l, r] = [baseInput, localInput, remoteInput].map(s => normalizeState(s));
  const products = mergeKeyed(b.products, l.products, r.products, pick);
  const cart = mergeKeyed(b.cart, l.cart, r.cart, pick);
  const lists = mergeKeyed(b.lists, l.lists, r.lists, pickList);
  // A product deleted on one side but newly put in a cart or list on the other comes back, so no entry dangles.
  const have = new Set(products.map(p => p.id));
  const spare = [...byId([...r.products, ...l.products]).values()];
  for (const id of [...cart.map(c => c.id), ...lists.flatMap(x => x.items)]) {
    if (have.has(id)) continue;
    const found = spare.find(p => p.id === id);
    if (found) { products.push(found); have.add(id); }
  }
  if (products.length > MAX_PRODUCTS || cart.length > MAX_ITEMS || lists.length > MAX_LISTS || lists.some(x => x.items.length > MAX_LIST_ITEMS)) return { overflow: true };
  return { state: normalizeState({ products, lists, cart }) };
}

/** Failures the page explains: signed-out, account-changed, not-set-up, already-set-up, changed-elsewhere, unreadable, server, offline, forget-failed. */
export class SyncError extends Error {
  constructor(code) { super(code); this.name = 'SyncError'; this.code = code; }
}

// ---- The engine ----
/**
 * `app` gives: win, getState(), apply(next, fromSync) (save + show; false if storage failed), storageBroken(), status(s)
 * callback; tests may pass keyStore and iterations.
 * Status values: off, signed-out, locked (reason unlock | key-changed | setup), syncing, synced, offline, limits,
 * too-large, error (reason storage | damaged | rollback | unsupported, or none for a server/network failure).
 * meta (localStorage): { v, accountId, active, rev, base, at, floor: { keyId, rev, data } }. `floor` is the newest
 * revision this device has seen under a key, and whether it has seen encrypted data under it: the server can't make
 * it accept an older revision (a rollback), nor pass off "no data" as a newer, empty copy once there was some.
 * Nothing the server says is trusted beyond what the key authenticates.
 */
export function createSync(app) {
  const { win } = app;
  const keyStore = app.keyStore ?? createKeyStore(win);
  const iterations = app.iterations ?? KDF_ITERATIONS;
  let running = null, again = null, timer = 0, timerPull = false, retry = 0, lastPull = 0, current = { state: 'off' };

  const readMeta = () => { try { return JSON.parse(win.localStorage.getItem(META_KEY)) || null; } catch { return null; } };
  const writeMeta = meta => { try { win.localStorage.setItem(META_KEY, JSON.stringify(meta)); return true; } catch { return false; } };
  const setStatus = (state, extra = {}) => { current = { state, at: readMeta()?.at ?? null, ...extra }; app.status(current); };
  const active = () => readMeta()?.active === true;
  /** Saves a pass's progress, unless sync was turned off (or switched account) while the pass was running. */
  const keep = meta => { const now = readMeta(); return Boolean(now?.active && now.accountId === meta.accountId) && writeMeta(meta); };
  /** Why a pass stopped when keep() refused: sync was turned off, or this browser won't save. */
  const stopped = () => active() ? setStatus('error', { reason: 'storage' }) : setStatus('signed-out');

  async function api(method, path, body) {
    const headers = { 'X-Bare': '1' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try { res = await win.fetch(`./${path}`, { method, headers, credentials: 'same-origin', body }); } catch { throw new SyncError(win.navigator.onLine === false ? 'offline' : 'server'); }
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }
  /** The account's server record; `keys` parsed (null before setup). */
  async function fetchAccount() {
    const res = await api('GET', 'api/state');
    if (res.status === 401) throw new SyncError('signed-out');
    if (res.status !== 200) throw new SyncError('server');
    return { ...res.data, keys: res.data.keys == null ? null : parseKeys(res.data.keys) };
  }

  /** The session ended (expired, signed out elsewhere, or another account signed in): forget the key too. */
  async function signedOut() {
    const meta = readMeta();
    if (meta && !writeMeta({ v: 1, accountId: meta.accountId, active: false, floor: meta.floor })) return setStatus('error', { reason: 'storage' });
    await keyStore.forgetAll().catch(() => {}); // signing in again asks for the passphrase either way (see the UI)
    setStatus('signed-out');
  }
  const isRev = x => Number.isSafeInteger(x) && x >= 0;
  /** The floor after seeing `rev` (with or without data) under the device's key. */
  const raise = (meta, keyId, rev, data) => {
    const old = meta.floor?.keyId === keyId ? meta.floor : { rev: 0, data: false };
    return { keyId, rev: Math.max(old.rev, rev), data: Boolean(old.data || data) };
  };

  /**
   * Checks and decrypts what the server sent → { rev, state }, or null after setting the status that explains why
   * sync stops here (the key was replaced, the data is damaged, or it's older than what this device has seen).
   */
  async function openRemote(data, meta, device) {
    let keys;
    try { keys = data.keys == null ? null : parseKeys(data.keys); } catch (error) { setStatus('error', { reason: error.code === 'unsupported' ? 'unsupported' : 'damaged' }); return null; }
    if (!keys || keys.keyId !== device.keyId) {
      await keyStore.forgetIf(meta.accountId, device.keyId); // started over elsewhere, or deleted: this key reads nothing now
      setStatus('locked', { reason: keys ? 'key-changed' : 'setup' });
      return null;
    }
    if (!isRev(data.rev)) { setStatus('error', { reason: 'damaged' }); return null; }
    const floor = meta.floor?.keyId === keys.keyId ? meta.floor : null;
    if (floor && data.rev < floor.rev) { setStatus('error', { reason: 'rollback' }); return null; }
    if (!data.blob) {
      if (floor?.data) { setStatus('error', { reason: 'damaged' }); return null; } // data can't vanish under the same key
      return { rev: data.rev, state: emptyState(), data: false };
    }
    try { return { rev: data.rev, state: normalizeState(await decryptState(device.key, meta.accountId, keys.keyId, data.rev, data.blob)), data: true }; }
    catch (error) { setStatus('error', { reason: error.code === 'unsupported' ? 'unsupported' : 'damaged' }); return null; }
  }

  /** One sync pass. `pull` fetches the server copy first; otherwise only local changes are sent. */
  async function cycle(pull) {
    let meta = readMeta();
    if (!meta?.active) return setStatus(meta ? 'signed-out' : 'off');
    if (app.storageBroken()) return setStatus('error', { reason: 'storage' });
    const device = await keyStore.load(meta.accountId);
    if (!device) return setStatus('locked', { reason: current.state === 'locked' ? current.reason : 'unlock' }); // keep why it locked
    setStatus('syncing');
    let remote = null;
    const accept = async data => {
      if (data.accountId !== meta.accountId) { await signedOut(); return null; } // another account signed in (another tab?)
      return openRemote(data, meta, device);
    };
    if (pull) {
      const res = await api('GET', 'api/state');
      if (res.status === 401) return signedOut();
      if (res.status !== 200) throw new SyncError('server');
      remote = await accept(res.data);
      if (!remote) return;
      lastPull = Date.now();
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      let local = normalizeState(app.getState());
      if (remote && remote.rev !== meta.rev) {
        const merged = mergeThree(meta.base ?? emptyState(), local, remote.state);
        if (merged.overflow) return setStatus('limits');
        if (!same(merged.state, local)) {
          if (!active()) return setStatus('signed-out'); // signed out while this pass was running: change nothing
          if (!app.apply(merged.state, true)) return setStatus('error', { reason: 'storage' });
          local = merged.state;
        }
        meta = { ...meta, rev: remote.rev, base: remote.state, floor: raise(meta, device.keyId, remote.rev, remote.data) };
        if (!keep(meta)) return stopped();
      }
      remote = null;
      if (same(local, meta.base)) { meta = { ...meta, at: Date.now() }; return keep(meta) ? setStatus('synced') : stopped(); }
      const envelope = await encryptState(device.key, meta.accountId, device.keyId, meta.rev + 1, local);
      const body = JSON.stringify({ baseRev: meta.rev, envelope });
      if (body.length > MAX_BODY) return setStatus('too-large');
      if (!active()) return setStatus('signed-out');
      const res = await api('PUT', 'api/state', body);
      if (res.status === 200) {
        if (res.data.rev !== meta.rev + 1) throw new SyncError('server'); // the save is bound to exactly this revision
        meta = { ...meta, rev: res.data.rev, base: local, at: Date.now(), floor: raise(meta, device.keyId, res.data.rev, true) };
        if (!keep(meta)) return stopped();
        if (!same(normalizeState(app.getState()), local)) schedule(false, 0); // edited while the request was out
        return setStatus('synced');
      }
      if (res.status === 409) { remote = await accept(res.data); if (!remote) return; continue; }
      if (res.status === 401) return signedOut();
      if (res.status === 413) return setStatus('too-large');
      throw new SyncError('server');
    }
    throw new SyncError('server');
  }

  /** Runs one pass at a time across tabs (Web Locks when available) and queues one follow-up. */
  function run(pull) {
    if (running) { again = { pull: Boolean(again?.pull || pull) }; return running; }
    const pass = () => cycle(pull);
    const locked = win.navigator.locks?.request ? win.navigator.locks.request('bare-sync', pass) : pass();
    running = Promise.resolve(locked).then(() => { retry = 0; }, () => {
      setStatus(win.navigator.onLine === false ? 'offline' : 'error');
      if (active()) schedule(true, Math.min(300000, 5000 * 2 ** retry++));
    }).finally(() => {
      running = null;
      if (again) { const next = again; again = null; void run(next.pull); }
    });
    return running;
  }

  /** A later pass; a pending pull (a retry) is never downgraded to a push by a newer edit. */
  function schedule(pull, delay = DEBOUNCE_MS) {
    win.clearTimeout(timer);
    timerPull ||= pull;
    timer = win.setTimeout(() => { const next = timerPull; timerPull = false; void run(next); }, delay);
  }
  /** Resolves once no pass is running or queued, including the follow-up a call made while one was running. */
  async function idle() { while (running) await running; }
  /** Is everything on this device in the synced account right now? */
  const inSync = () => {
    const meta = readMeta();
    return current.state === 'synced' && meta?.active === true && same(normalizeState(app.getState()), meta.base);
  };

  let listening = false;
  function listen() {
    if (listening) return;
    listening = true;
    win.addEventListener('bare-change', () => { if (active()) schedule(false); });
    win.addEventListener('online', () => { if (active()) void run(true); });
    win.document.addEventListener('visibilitychange', () => {
      if (win.document.visibilityState === 'visible' && active() && Date.now() - lastPull > PULL_EVERY_MS) void run(true);
    });
  }

  /** This device's key for the signed-in account, checked against the server's current one. */
  async function unlocked() {
    const meta = readMeta(), device = meta?.accountId && await keyStore.load(meta.accountId);
    if (!device) throw new SyncError('signed-out');
    const account = await fetchAccount();
    if (account.accountId !== meta.accountId || account.keys?.keyId !== device.keyId) throw new SyncError('changed-elsewhere');
    return { account, device, accountId: meta.accountId };
  }
  /** `accountId` is the account the keys are bound to: the server refuses them if a different account is signed in. */
  async function putKeys(accountId, baseKeyRev, keys) {
    const res = await api('PUT', 'api/keys', JSON.stringify({ accountId, baseKeyRev, keys }));
    if (res.status === 401) throw new SyncError('signed-out');
    if (res.status === 409) { if (res.data.accountId !== accountId) throw new SyncError('account-changed'); return false; }
    if (res.status !== 200) throw new SyncError('server');
    return true;
  }

  return {
    get status() { return current; },
    readMeta,
    /** The session is gone (the page found out, not a sync pass): stop syncing here and forget the key. */
    sessionEnded: () => { win.clearTimeout(timer); return signedOut(); },
    start() { listen(); if (active()) return run(true); setStatus(readMeta() ? 'signed-out' : 'off'); },
    async syncNow() { void run(true); await idle(); },
    inSync,
    pushNow: () => run(false), // what a local edit triggers after the debounce
    /** Asks the server who is signed in here. → { available, signedIn, accountId } */
    async session() {
      try { const res = await api('GET', 'api/session'); return res.status === 200 ? res.data : { available: false }; } catch { return { available: false }; }
    },
    /** → { accountId, keys, keyRev, rev }: is encryption set up for the signed-in account, and with which key? */
    fetchAccount,
    /** Forgets every data key on this device. */
    forgetKeys: () => keyStore.forgetAll(),
    /** Does this device hold the data key for `accountId`? */
    hasKey: async accountId => Boolean(await keyStore.load(accountId)),
    /** A new data key wrapped by `passphrase` and a new recovery key; nothing is sent until install(). */
    prepareKeys: (accountId, passphrase) => createKeyBundle(accountId, passphrase, iterations),
    /**
     * Stores a prepared bundle as the account's keys (first setup, or starting over) and keeps its data key on this
     * device. Throws already-set-up when another device set up (or reset) encryption first.
     */
    async install(accountId, bundle, baseKeyRev) {
      if (!await putKeys(accountId, baseKeyRev, bundle.keys)) throw new SyncError('already-set-up');
      await keyStore.save(accountId, { key: bundle.dek, keyId: bundle.keys.keyId });
    },
    /** The passphrase or recovery key → this device keeps the data key. Throws SyncCryptoError for a wrong secret. */
    async unlock(accountId, secret) {
      const account = await fetchAccount();
      if (account.accountId !== accountId) throw new SyncError('changed-elsewhere');
      if (!account.keys) throw new SyncError('not-set-up');
      const key = await unlock(account.keys, accountId, secret);
      await keyStore.save(accountId, { key, keyId: account.keys.keyId });
    },
    /** Would connecting `accountId` mix in items another account left on this device? */
    needsChoice(accountId) {
      const meta = readMeta(), local = normalizeState(app.getState());
      return Boolean(meta?.accountId && meta.accountId !== accountId && (local.products.length || local.cart.length));
    },
    /**
     * Turns sync on for `accountId` (its key must be on this device). mode "merge" adds this device's items to the
     * account (nothing is lost); mode "replace" makes this device match the account.
     */
    async connect(accountId, mode = 'merge') {
      listen();
      const old = readMeta();
      const floor = old?.accountId === accountId ? old.floor : undefined;
      const device = await keyStore.load(accountId);
      if (!device) throw new SyncError('signed-out');
      if (mode === 'replace') {
        const res = await api('GET', 'api/state');
        if (res.status === 401) throw new SyncError('signed-out');
        if (res.status !== 200) throw new SyncError('server');
        if (res.data.accountId !== accountId) throw new SyncError('changed-elsewhere');
        const meta = { v: 1, accountId, active: true, rev: 0, base: emptyState(), at: null, floor };
        const remote = await openRemote(res.data, meta, device);
        if (!remote) throw new SyncError('unreadable'); // nothing on this device was changed
        if (!app.apply(remote.state, true)) return setStatus('error', { reason: 'storage' });
        writeMeta({ ...meta, rev: remote.rev, base: remote.state, at: Date.now(), floor: raise(meta, device.keyId, remote.rev, remote.data) });
      } else {
        writeMeta({ v: 1, accountId, active: true, rev: 0, base: emptyState(), at: null, floor });
      }
      return run(true);
    },
    /** The recovery key, read with this device's key. */
    async recoveryKey() {
      const { account, device, accountId } = await unlocked();
      return readRecoveryKey(account.keys, accountId, device.key);
    },
    /** Re-wraps the data key with a new passphrase. Other devices stay unlocked; the data is not touched. */
    async changePassphrase(passphrase) {
      const { account, device, accountId } = await unlocked();
      const keys = await changePassphrase(account.keys, accountId, device.key, passphrase, iterations);
      if (!await putKeys(accountId, account.keyRev, keys)) throw new SyncError('changed-elsewhere');
    },
    /** A new recovery key, not saved until saveKeys(): → { keys, recoveryKey, keyRev } */
    async prepareRecoveryKey() {
      const { account, device, accountId } = await unlocked();
      return { ...await regenerateRecoveryKey(account.keys, accountId, device.key), keyRev: account.keyRev, accountId };
    },
    async saveKeys({ keys, keyRev, accountId }) {
      if (!await putKeys(accountId, keyRev, keys)) throw new SyncError('changed-elsewhere');
    },
    /** Forgets the data key on this device first, then ends the session. Throws forget-failed if the key may remain. */
    async signOut() {
      win.clearTimeout(timer);
      const meta = readMeta();
      if (meta) writeMeta({ v: 1, accountId: meta.accountId, active: false, floor: meta.floor });
      await idle(); // a pass already under way sees sync is off and stops before saving anything
      let forgot = true;
      try { await keyStore.forgetAll(); } catch { forgot = false; }
      setStatus('signed-out');
      const res = await api('POST', 'auth/logout').catch(() => ({ status: 0 }));
      if (!forgot) throw new SyncError('forget-failed'); // signing in again still asks for the passphrase (see the UI)
      if (res.status !== 200) throw new SyncError('server');
    },
    /** Can this device's items be removed without losing anything? Only when the synced copy is exactly what this device
     *  last synced (same key, same revision) and nothing changed here since. Needs no key, so it works when locked. */
    async safeToClear() {
      const meta = readMeta();
      if (!meta?.active || !meta.base || !same(normalizeState(app.getState()), meta.base)) return false;
      const remote = await fetchAccount().catch(() => null); // offline: can't tell, so not safe
      return Boolean(remote?.keys?.keyId && remote.accountId === meta.accountId && remote.keys.keyId === meta.floor?.keyId && remote.rev === meta.rev);
    },
    /** Sign-in abandoned before sync was on here: forget keys, delete the account if it never got a passphrase (the
     *  server checks), and end the session. → true if the account was deleted. */
    async abandon() {
      win.clearTimeout(timer);
      const meta = readMeta(); // sync left on for another account can't run without this session either
      if (meta?.active) writeMeta({ v: 1, accountId: meta.accountId, active: false, floor: meta.floor });
      await keyStore.forgetAll().catch(() => {});
      const res = await api('DELETE', 'api/account?unused=1');
      if (res.status !== 200 && res.status !== 401) throw new SyncError('server');
      return res.data?.deleted === true;
    },
    async deleteAccount() {
      win.clearTimeout(timer);
      const meta = readMeta();
      if (meta?.active) writeMeta({ ...meta, active: false });
      await idle();
      const res = await api('DELETE', 'api/account').catch(() => ({ status: 0 }));
      if (res.status !== 200 && res.status !== 401 && meta) writeMeta(meta); // not deleted: sync stays as it was
      if (res.status !== 200 && res.status !== 401) throw new SyncError('server');
      win.localStorage.removeItem(META_KEY);
      await keyStore.forgetAll().catch(() => {});
      setStatus('off');
    },
  };
}

export { SyncCryptoError };
