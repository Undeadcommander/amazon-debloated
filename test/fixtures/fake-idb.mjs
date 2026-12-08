// A just-enough IndexedDB for public/cache.js tests: one object store, an `at` index, key cursors.
export function fakeIDB({ failOpen = false } = {}) {
  const dbs = new Map();
  return {
    dbs,
    open(name) {
      const req = {};
      setTimeout(() => {
        if (failOpen) { req.error = new Error('blocked'); req.onerror?.(); return; }
        let data = dbs.get(name);
        const created = !data;
        if (created) dbs.set(name, data = new Map());
        req.result = { createObjectStore: () => ({ createIndex() {} }), transaction: () => transaction(data), close() {} };
        if (created) req.onupgradeneeded?.();
        req.onsuccess?.();
      }, 0);
      return req;
    },
  };
}

function transaction(data) {
  const t = { pending: 0 };
  const settle = () => { if (--t.pending === 0) setTimeout(() => { if (t.pending === 0) t.oncomplete?.(); }, 0); };
  const request = work => { const r = {}; t.pending++; setTimeout(() => { r.result = work(); r.onsuccess?.(); settle(); }, 0); return r; };
  const store = {
    get: key => request(() => data.get(key)),
    put: (value, key) => request(() => { data.set(key, value); }),
    delete: key => request(() => { data.delete(key); }),
    clear: () => request(() => data.clear()),
    count: () => request(() => data.size),
    index: () => ({
      openKeyCursor() {
        const keys = [...data].sort((a, b) => a[1].at - b[1].at).map(([key]) => key);
        let i = 0;
        const r = {};
        const step = () => { t.pending++; setTimeout(() => { r.result = i < keys.length ? { primaryKey: keys[i], continue() { i++; step(); } } : null; r.onsuccess?.(); settle(); }, 0); };
        step();
        return r;
      },
    }),
  };
  return { objectStore: () => store, set oncomplete(fn) { t.oncomplete = fn; }, set onerror(_) {}, set onabort(_) {} };
}
