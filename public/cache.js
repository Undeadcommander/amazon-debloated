// Persistent stale-while-revalidate cache of already-cleaned Amazon DTOs. IndexedDB when it works,
// an in-memory Map when it is missing, blocked or throws (private mode, jsdom). It never rejects.
export const FRESH_MS = 10 * 60 * 1000;
export const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_ENTRIES = 300;
const STORE = 'entries';

export function createStore({ idb = globalThis.indexedDB, now = () => Date.now(), max = MAX_ENTRIES, name = 'bare-cache' } = {}) {
  const mem = new Map();
  let broken = !idb;
  let opening;

  const open = () => opening ??= new Promise((resolve, reject) => {
    try {
      const r = idb.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE).createIndex('at', 'at');
      r.onsuccess = () => { const db = r.result; db.onversionchange = db.onclose = () => { db.close?.(); opening = undefined; }; resolve(db); };
      r.onerror = r.onblocked = () => reject(r.error || new Error('blocked'));
    } catch (error) { reject(error); }
  });
  const tx = (db, mode, fn) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(r?.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
  /** Runs on IndexedDB, retrying once if a concurrent close/versionchange invalidated the handle. */
  async function run(onIdb, onMem) {
    if (!broken) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try { return await onIdb(await open()); } catch (error) {
          opening = undefined;
          if (attempt === 0 && error?.name === 'InvalidStateError') continue;
          broken = true;
          break;
        }
      }
    }
    return onMem();
  }
  const evictMem = () => { for (const [key] of [...mem].sort((a, b) => a[1].at - b[1].at).slice(0, Math.max(0, mem.size - max))) mem.delete(key); };

  const drop = key => run(db => tx(db, 'readwrite', s => s.delete(key)), () => mem.delete(key));
  return {
    /** → { data, at, fresh } or null. Entries older than 7 days are deleted and ignored. */
    async get(key) {
      const entry = await run(db => tx(db, 'readonly', s => s.get(key)), () => mem.get(key));
      if (!entry || !Number.isFinite(entry.at) || entry.data == null) return null;
      const age = now() - entry.at;
      if (age > MAX_AGE_MS) { void drop(key); return null; }
      return { data: entry.data, at: entry.at, fresh: age < FRESH_MS };
    },
    async set(key, data) {
      const entry = { data, at: now() };
      await run(db => tx(db, 'readwrite', s => {
        s.put(entry, key);
        const count = s.count();
        count.onsuccess = () => {
          let over = count.result - max;
          if (over <= 0) return;
          const cursor = s.index('at').openKeyCursor();
          cursor.onsuccess = () => { const c = cursor.result; if (c && over-- > 0) { s.delete(c.primaryKey); c.continue(); } };
        };
      }), () => { mem.set(key, entry); evictMem(); });
    },
    async clear() { await run(db => tx(db, 'readwrite', s => s.clear()), () => mem.clear()); },
    async count() { return (await run(db => tx(db, 'readonly', s => s.count()), () => mem.size)) ?? 0; },
    get persistent() { return !broken; },
  };
}
