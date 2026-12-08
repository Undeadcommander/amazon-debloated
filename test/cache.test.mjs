import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, FRESH_MS, MAX_AGE_MS, MAX_ENTRIES } from '../public/cache.js';
import { fakeIDB } from './fixtures/fake-idb.mjs';

const MIN = 60 * 1000;
const backends = { IndexedDB: () => ({ idb: fakeIDB() }), 'in-memory fallback': () => ({ idb: null }) };

for (const [name, make] of Object.entries(backends)) {
  test(`cache (${name}): fresh under 10 minutes, stale up to 7 days, then ignored and deleted`, async () => {
    let t = 1_000_000;
    const store = createStore({ ...make(), now: () => t });
    assert.equal(await store.get('product:B000000001'), null);
    await store.set('product:B000000001', { id: 'B000000001', title: 'Lamp' });
    t += 9 * MIN;
    assert.deepEqual(await store.get('product:B000000001'), { data: { id: 'B000000001', title: 'Lamp' }, at: 1_000_000, fresh: true });
    t = 1_000_000 + FRESH_MS;
    assert.equal((await store.get('product:B000000001')).fresh, false);
    t = 1_000_000 + MAX_AGE_MS - MIN;
    assert.equal((await store.get('product:B000000001')).fresh, false);
    t = 1_000_000 + MAX_AGE_MS + MIN;
    assert.equal(await store.get('product:B000000001'), null);
    assert.equal(await store.count(), 0, 'an expired entry is deleted when it is read');
  });

  test(`cache (${name}): the oldest entries are evicted past the cap, and clear empties it`, async () => {
    let t = 1;
    const store = createStore({ ...make(), now: () => t, max: 3 });
    for (const key of ['a', 'b', 'c', 'd', 'e']) { await store.set(key, { key }); t += 10; }
    assert.equal(await store.count(), 3);
    assert.equal(await store.get('a'), null);
    assert.equal(await store.get('b'), null);
    for (const key of ['c', 'd', 'e']) assert.deepEqual((await store.get(key)).data, { key });
    await store.set('c', { key: 'c2' }); // rewriting keeps one entry per key
    assert.equal(await store.count(), 3);
    await store.clear();
    assert.equal(await store.count(), 0);
  });
}

test('cache holds at most 300 entries by default', () => assert.equal(MAX_ENTRIES, 300));

test('cache falls back to memory when IndexedDB is missing, blocked, or throws', async () => {
  const missing = createStore({ idb: undefined });
  assert.equal(missing.persistent, false);
  await missing.set('k', { n: 1 });
  assert.deepEqual((await missing.get('k')).data, { n: 1 });

  const blocked = createStore({ idb: fakeIDB({ failOpen: true }) });
  assert.equal(blocked.persistent, true, 'it tries IndexedDB first');
  await blocked.set('k', { n: 2 });
  assert.equal(blocked.persistent, false);
  assert.deepEqual((await blocked.get('k')).data, { n: 2 });

  const throwing = createStore({ idb: { open() { throw new Error('SecurityError'); } } });
  await throwing.set('k', { n: 3 });
  assert.deepEqual((await throwing.get('k')).data, { n: 3 });
  assert.equal(await throwing.count(), 1);
  await throwing.clear();
  assert.equal(await throwing.count(), 0);
});

test('cache ignores malformed entries instead of throwing', async () => {
  const idb = fakeIDB();
  const store = createStore({ idb });
  await store.set('good', { ok: true });
  idb.dbs.get('bare-cache').set('bad', { at: 'yesterday', data: 1 });
  idb.dbs.get('bare-cache').set('empty', { at: Date.now() });
  assert.equal(await store.get('bad'), null);
  assert.equal(await store.get('empty'), null);
  assert.ok(await store.get('good'));
});
