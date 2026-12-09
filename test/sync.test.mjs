import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeThree, createSync, META_KEY } from '../public/sync.js';
import { createKeyBundle } from '../public/crypto.js';
import { handle } from '../server/api.js';
import { normalizeState, emptyState, MAX_ITEMS } from '../public/core.js';
import { fakeD1 } from './fixtures/fake-d1.mjs';

const P = (n, extra = {}) => ({ id: `B00000000${n}`, title: `Item ${n}`, ...extra });
const S = (products = [], cart = [], lists) => normalizeState({ products, cart, lists });

test('three-way merge: one-sided edits, deletes and additions all land', () => {
  const base = S([P(1), P(2), P(3)], [{ id: 'B000000001', quantity: 1 }]);
  const local = S([P(1, { title: 'Renamed here' }), P(2)], [{ id: 'B000000001', quantity: 3 }]); // edit 1, delete 3, qty
  const remote = S([P(1), P(2, { note: 'note there' }), P(3), P(4)], [{ id: 'B000000001', quantity: 1 }, { id: 'B000000004', quantity: 2 }]);
  const { state } = mergeThree(base, local, remote);
  assert.deepEqual(state.products.map(p => [p.id, p.title, p.note]), [['B000000001', 'Renamed here', ''], ['B000000002', 'Item 2', 'note there'], ['B000000004', 'Item 4', '']]);
  assert.deepEqual(state.cart, [{ id: 'B000000001', quantity: 3 }, { id: 'B000000004', quantity: 2 }]);
});

test('three-way merge: an edit beats a delete, and local wins when both sides edited', () => {
  const base = S([P(1), P(2)]);
  const local = S([P(1, { title: 'Local' })]); // deletes 2
  const remote = S([P(1, { title: 'Remote' }), P(2, { title: 'Edited remotely' })]);
  assert.deepEqual(mergeThree(base, local, remote).state.products.map(p => p.title), ['Local', 'Edited remotely']);
});

test('three-way merge: list items merge as sets, and a product someone still needs comes back', () => {
  const lists = items => [{ id: 'saved', name: 'Saved for later', items }];
  const base = S([P(1), P(2)], [], lists(['B000000001', 'B000000002']));
  const local = S([P(1), P(2), P(3)], [], lists(['B000000002', 'B000000003'])); // removed 1, added 3
  const remote = S([P(2), P(1)], [{ id: 'B000000002', quantity: 1 }], lists(['B000000001', 'B000000002'])); // no list change
  const { state } = mergeThree(base, local, remote);
  assert.deepEqual(state.lists[0].items, ['B000000002', 'B000000003']);
  const deleted = mergeThree(S([P(5)]), S([]), S([P(5)], [{ id: 'B000000005', quantity: 1 }]));
  assert.deepEqual(deleted.state.products.map(p => p.id), ['B000000005'], 'deleted here, put in the cart there: kept');
  assert.deepEqual(deleted.state.cart, [{ id: 'B000000005', quantity: 1 }]);
});

test('three-way merge: an empty base is a union, and a merge over the limits refuses instead of truncating', () => {
  const { state } = mergeThree(emptyState(), S([P(1)]), S([P(2)]));
  assert.deepEqual(state.products.map(p => p.id), ['B000000001', 'B000000002']);
  const many = n => Array.from({ length: n }, (_, i) => ({ id: `C${String(i).padStart(9, '0')}`, title: 'x' }));
  const a = many(30), b = many(60).slice(30);
  const result = mergeThree(emptyState(), S(a, a.map(p => ({ id: p.id, quantity: 1 }))), S(b, b.map(p => ({ id: p.id, quantity: 1 }))));
  assert.equal(result.overflow, true, `${MAX_ITEMS} cart items at most`);
});

// ---- The engine against the real API handler and a shared fake D1 ----
const ORIGIN = 'https://bare.test';
const PASS = 'a long enough passphrase';
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
function server() {
  return { env: { DB: fakeD1(), GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', SESSION_PEPPER: 'p', PUBLIC_ORIGIN: ORIGIN }, down: false };
}
async function device(srv, sub, initial = emptyState()) {
  const jar = new Map(), store = new Map(), listeners = {}, statuses = [], requests = [];
  let state = normalizeState(initial);
  const send = async (path, init = {}) => {
    if (srv.down) throw new TypeError('Failed to fetch');
    requests.push(`${init.method || 'GET'} ${path}`);
    const headers = new Headers(init.headers);
    headers.set('Origin', ORIGIN);
    if (jar.size) headers.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = await handle(new Request(ORIGIN + path, { ...init, headers }), srv.env, { fetch: srv.google });
    if (srv.tamper) { const forged = await srv.tamper(`${init.method || 'GET'} ${path}`, res); if (forged) return forged; } // a lying server
    for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const at = pair.indexOf('='); if (/Max-Age=0/.test(line)) jar.delete(pair.slice(0, at)); else jar.set(pair.slice(0, at), pair.slice(at + 1)); }
    return res;
  };
  const start = await send('/auth/google/start');
  const params = new URL(start.headers.get('Location')).searchParams;
  srv.google = async () => Response.json({ id_token: `x.${b64({ iss: 'https://accounts.google.com', aud: 'c', exp: Date.now() / 1000 + 600, sub, nonce: params.get('nonce') })}.y` });
  await send(`/auth/google/callback?code=1&state=${params.get('state')}`);
  const win = { // no indexedDB here, so the key store keeps keys in memory
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    fetch: (url, init) => send(url.replace(/^\.\//, '/'), init),
    setTimeout: () => 0, clearTimeout: () => {}, // tests drive passes explicitly
    navigator: { onLine: true },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    document: { addEventListener() {}, visibilityState: 'visible' },
  };
  const sync = createSync({ win, getState: () => state, apply: next => { state = next; return true; }, storageBroken: () => false, status: s => statuses.push(s.state), iterations: 100000 });
  const me = await sync.session();
  /** What "Turn on sync" does: set up encryption (first device) or unlock with `secret`, then connect. */
  async function enable(secret = PASS, mode = 'merge') {
    const account = await sync.fetchAccount();
    if (account.keys) await sync.unlock(me.accountId, secret);
    else await sync.install(me.accountId, await sync.prepareKeys(me.accountId, secret), account.keyRev);
    await sync.connect(me.accountId, mode);
  }
  return { sync, me, enable, statuses, store, requests, get state() { return state; }, set state(next) { state = normalizeState(next); } };
}
const rows = srv => srv.env.DB.rows('SELECT * FROM users');

test('two devices sign in, merge without losing anything, and pass edits and deletes back and forth', async () => {
  const srv = server();
  const phone = await device(srv, 'alice', S([P(1)], [{ id: 'B000000001', quantity: 1 }]));
  assert.equal(phone.me.signedIn, true);
  await phone.enable();
  assert.equal(phone.sync.status.state, 'synced');
  const desk = await device(srv, 'alice', S([P(2)]));
  await desk.enable();
  assert.deepEqual(desk.state.products.map(p => p.id), ['B000000002', 'B000000001'], 'first sign-in is a union');
  await phone.sync.syncNow();
  assert.deepEqual(phone.state.products.map(p => p.id).sort(), ['B000000001', 'B000000002']);
  phone.state = { ...phone.state, products: phone.state.products.filter(p => p.id !== 'B000000002') };
  await phone.sync.syncNow();
  await desk.sync.syncNow();
  assert.deepEqual(desk.state.products.map(p => p.id), ['B000000001'], 'a delete on one device reaches the other');
  const dump = JSON.stringify(rows(srv));
  for (const secret of ['Item 1', 'Item 2', 'B000000001', PASS]) assert.ok(!dump.includes(secret), `the server never sees ${secret}`);
});

test('edits made on both devices before either syncs are both kept', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1), P(2)]));
  await a.enable();
  const b = await device(srv, 'alice');
  await b.enable();
  a.state = { ...a.state, products: a.state.products.map(p => p.id === 'B000000001' ? { ...p, note: 'from A' } : p) };
  b.state = { ...b.state, products: b.state.products.map(p => p.id === 'B000000002' ? { ...p, note: 'from B' } : p) };
  await a.sync.pushNow();
  const saves = rows(srv)[0].rev;
  await b.sync.pushNow(); // b's save meets a newer server copy: 409, merge, save again
  assert.equal(rows(srv)[0].rev, saves + 1, 'one more save after the conflict');
  await a.sync.syncNow();
  for (const d of [a, b]) assert.deepEqual(d.state.products.map(p => p.note), ['from A', 'from B']);
});

test('signing in with Google alone downloads nothing: the device stays locked until it is unlocked', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  const b = await device(srv, 'alice', S([P(9)]));
  await assert.rejects(b.sync.connect(b.me.accountId), { code: 'signed-out' }, 'no key, no sync');
  b.store.set(META_KEY, JSON.stringify({ v: 1, accountId: b.me.accountId, active: true, rev: 0, base: emptyState() })); // e.g. its key was forgotten
  b.requests.length = 0;
  await b.sync.syncNow();
  assert.deepEqual(b.sync.status, { state: 'locked', at: null, reason: 'unlock' });
  assert.deepEqual(b.requests, [], 'not even the encrypted copy is fetched');
  assert.deepEqual(b.state.products.map(p => p.id), ['B000000009']);
  await assert.rejects(b.sync.unlock(b.me.accountId, 'not the passphrase at all'), { code: 'wrong-passphrase' });
  assert.equal(await b.sync.hasKey(b.me.accountId), false);
  await b.sync.unlock(b.me.accountId, PASS);
  await b.sync.connect(b.me.accountId);
  assert.deepEqual(b.state.products.map(p => p.id), ['B000000009', 'B000000001']);
});

test('the recovery key unlocks too, can be shown again, and can be replaced', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  const account = await a.sync.fetchAccount();
  const bundle = await a.sync.prepareKeys(a.me.accountId, PASS);
  await a.sync.install(a.me.accountId, bundle, account.keyRev);
  await a.sync.connect(a.me.accountId);
  assert.equal(await a.sync.recoveryKey(), bundle.recoveryKey);
  const b = await device(srv, 'alice');
  await b.enable(bundle.recoveryKey.toLowerCase().replace(/-/g, ' '));
  assert.deepEqual(b.state.products.map(p => p.id), ['B000000001']);
  const fresh = await a.sync.prepareRecoveryKey();
  await a.sync.saveKeys(fresh);
  assert.equal(await b.sync.recoveryKey(), fresh.recoveryKey, 'other devices stay unlocked');
  const c = await device(srv, 'alice');
  await assert.rejects(c.sync.unlock(c.me.accountId, bundle.recoveryKey), { code: 'wrong-recovery-key' });
  await c.sync.unlock(c.me.accountId, fresh.recoveryKey);
  await assert.rejects(a.sync.saveKeys(fresh), { code: 'changed-elsewhere' }, 'a stale key change is refused');
});

test('a new passphrase re-wraps the key: other devices keep syncing, and only the new passphrase unlocks', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  const b = await device(srv, 'alice');
  await b.enable();
  await a.sync.changePassphrase('a brand new passphrase');
  a.state = S([P(1), P(2)]);
  await a.sync.pushNow();
  await b.sync.syncNow();
  assert.equal(b.sync.status.state, 'synced');
  assert.equal(b.state.products.length, 2);
  const c = await device(srv, 'alice');
  await assert.rejects(c.sync.unlock(c.me.accountId, PASS), { code: 'wrong-passphrase' });
  await c.enable('a brand new passphrase');
  assert.equal(c.state.products.length, 2);
});

test('starting over elsewhere locks this device without losing its items; unlocking merges them back in', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  const b = await device(srv, 'alice', S([P(2)]));
  const account = await b.sync.fetchAccount();
  await b.sync.install(b.me.accountId, await b.sync.prepareKeys(b.me.accountId, 'forgot the old one, new'), account.keyRev);
  await b.sync.connect(b.me.accountId);
  assert.deepEqual(b.state.products.map(p => p.id), ['B000000002'], 'the old encrypted copy is gone, so nothing of it comes back');
  a.state = S([P(1), P(3)]);
  await a.sync.syncNow();
  assert.deepEqual(a.sync.status, { state: 'locked', at: a.sync.status.at, reason: 'key-changed' });
  assert.equal(await a.sync.hasKey(a.me.accountId), false, 'the replaced key is forgotten');
  assert.deepEqual(a.state.products.map(p => p.id), ['B000000001', 'B000000003']);
  await assert.rejects(a.sync.unlock(a.me.accountId, PASS), { code: 'wrong-passphrase' });
  await a.enable('forgot the old one, new');
  await b.sync.syncNow();
  for (const d of [a, b]) assert.deepEqual(d.state.products.map(p => p.id).sort(), ['B000000001', 'B000000002', 'B000000003']);
});

test('an older or tampered server copy is refused, and nothing is overwritten', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  const old = rows(srv)[0];
  a.state = S([P(1), P(2)]);
  await a.sync.pushNow();
  srv.env.DB.rows(`UPDATE users SET blob = '${old.blob}', rev = ${old.rev}`); // the server replays the older copy
  await a.sync.syncNow();
  assert.deepEqual([a.sync.status.state, a.sync.status.reason], ['error', 'rollback']);
  assert.equal(a.state.products.length, 2);
  const b = await device(srv, 'alice');
  await b.enable();
  const envelope = JSON.parse(rows(srv)[0].blob);
  envelope.ct = `${envelope.ct.slice(0, 10)}${envelope.ct[10] === 'A' ? 'B' : 'A'}${envelope.ct.slice(11)}`;
  srv.env.DB.rows(`UPDATE users SET blob = '${JSON.stringify(envelope)}', rev = rev + 1`);
  b.state = S([P(7)]);
  const before = rows(srv)[0].rev;
  await b.sync.syncNow();
  assert.deepEqual([b.sync.status.state, b.sync.status.reason], ['error', 'damaged']);
  assert.deepEqual(b.state.products.map(p => p.id), ['B000000007']);
  assert.equal(rows(srv)[0].rev, before, 'nothing was saved over it');
});

test('an expired session turns sync off without touching the items on this device', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  srv.env.DB.rows('DELETE FROM sessions');
  a.state = S([P(1), P(2)]);
  await a.sync.syncNow();
  assert.equal(a.sync.status.state, 'signed-out');
  assert.equal(JSON.parse(a.store.get(META_KEY)).active, false);
  assert.equal(a.state.products.length, 2);
});

test('when the server is down, sync reports it and leaves the data alone', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  srv.down = true;
  a.state = S([P(1), P(2)]);
  await a.sync.syncNow();
  assert.equal(a.sync.status.state, 'error');
  srv.down = false;
  await a.sync.syncNow();
  assert.equal(a.sync.status.state, 'synced');
});

test('signing out forgets the key; a different account asks first; delete cleans up', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  await a.sync.signOut();
  const meta = JSON.parse(a.store.get(META_KEY));
  assert.deepEqual([meta.accountId, meta.active], [a.me.accountId, false]);
  assert.equal(await a.sync.hasKey(a.me.accountId), false, 'the next sign-in asks for the passphrase again');
  assert.equal(a.sync.needsChoice(a.me.accountId), false, 'same account again: just reconnect');
  assert.equal(a.sync.needsChoice('another-account'), true);
  const b = await device(srv, 'alice');
  await b.enable();
  await b.sync.deleteAccount();
  assert.equal(b.store.has(META_KEY), false);
  assert.equal(await b.sync.hasKey(b.me.accountId), false);
  assert.equal(rows(srv).length, 0);
});

test('"replace" makes this device match the account', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  const b = await device(srv, 'alice', S([P(9)]));
  await b.enable(PASS, 'replace');
  assert.deepEqual(b.state.products.map(p => p.id), ['B000000001']);
});

test('"Sync now" waits for the follow-up pass, so "in sync" never covers an edit still waiting to upload', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  a.state = S([P(1), P(2)]);
  const first = a.sync.pushNow(); // a pass is under way…
  a.state = S([P(1), P(2), P(3)]); // …when another edit lands
  await a.sync.syncNow();
  await first;
  assert.equal(a.sync.inSync(), true);
  const b = await device(srv, 'alice');
  await b.enable();
  assert.deepEqual(b.state.products.map(p => p.id), ['B000000001', 'B000000002', 'B000000003'], 'the last edit reached the account');
  a.state = S([P(1)]);
  assert.equal(a.sync.inSync(), false, 'a local edit not yet uploaded is not "in sync"');
});

test('a device locked because the synced data is gone keeps saying why, even after more edits', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  srv.env.DB.rows('UPDATE users SET keys = NULL, key_id = NULL, blob = NULL, rev = rev + 1'); // e.g. deleted and signed in again elsewhere
  await a.sync.syncNow();
  assert.deepEqual([a.sync.status.state, a.sync.status.reason], ['locked', 'setup']);
  a.state = S([P(1), P(2)]);
  await a.sync.pushNow();
  assert.deepEqual([a.sync.status.state, a.sync.status.reason], ['locked', 'setup']);
  assert.equal(a.state.products.length, 2);
});

test('a failed "replace" says so and changes nothing on this device', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  const envelope = JSON.parse(rows(srv)[0].blob);
  envelope.ct = `A${envelope.ct.slice(1)}` === envelope.ct ? `B${envelope.ct.slice(1)}` : `A${envelope.ct.slice(1)}`;
  srv.env.DB.rows(`UPDATE users SET blob = '${JSON.stringify(envelope)}'`);
  const b = await device(srv, 'alice', S([P(9)]));
  await b.sync.unlock(b.me.accountId, PASS);
  await assert.rejects(b.sync.connect(b.me.accountId, 'replace'), { code: 'unreadable' });
  assert.deepEqual(b.state.products.map(p => p.id), ['B000000009']);
  assert.equal(b.store.has(META_KEY), false, 'sync was not turned on');
});


test('a server that claims the data is gone changes nothing here', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1), P(2)]));
  await a.enable();
  srv.env.DB.rows('UPDATE users SET blob = NULL, rev = rev + 5'); // "newer, and empty": a merge would delete every unchanged item
  await a.sync.syncNow();
  assert.deepEqual([a.sync.status.state, a.sync.status.reason], ['error', 'damaged']);
  assert.equal(a.state.products.length, 2);
  assert.equal(rows(srv)[0].blob, null, 'and nothing was uploaded over it');
});

test('a server that lies about revisions cannot lower the rollback floor', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  const before = JSON.parse(a.store.get(META_KEY));
  srv.tamper = async (route, res) => route === 'PUT /api/state' ? Response.json({ rev: 0 }) : null;
  a.state = S([P(1), P(2)]);
  await a.sync.pushNow();
  assert.equal(a.sync.status.state, 'error');
  assert.deepEqual(JSON.parse(a.store.get(META_KEY)).floor, before.floor);
  srv.tamper = async (route, res) => route === 'GET /api/state' ? Response.json({ ...await res.json(), rev: 'NaN' }) : null;
  await a.sync.syncNow();
  assert.deepEqual([a.sync.status.state, a.sync.status.reason], ['error', 'damaged']);
  srv.tamper = null;
  await a.sync.syncNow();
  assert.equal(a.sync.status.state, 'synced');
});

test('an expired session forgets the key, and another account signing in is never mixed in', async () => {
  const srv = server();
  const a = await device(srv, 'alice', S([P(1)]));
  await a.enable();
  srv.env.DB.rows('DELETE FROM sessions');
  await a.sync.syncNow();
  assert.equal(a.sync.status.state, 'signed-out');
  assert.equal(await a.sync.hasKey(a.me.accountId), false, 'Google sign-in alone will not unlock it again');
  const b = await device(srv, 'alice', S([P(2)]));
  await b.enable();
  srv.tamper = async (route, res) => route === 'GET /api/state' ? Response.json({ ...await res.json(), accountId: 'f'.repeat(16) }) : null; // bob signed in, in another tab
  b.state = S([P(2), P(3)]);
  await b.sync.syncNow();
  assert.equal(b.sync.status.state, 'signed-out');
  assert.equal(await b.sync.hasKey(b.me.accountId), false);
  assert.equal(b.state.products.length, 2, 'nothing downloaded or removed');
  srv.tamper = null;
  const c = await device(srv, 'alice');
  await c.enable();
  await assert.rejects(c.sync.saveKeys({ ...(await c.sync.prepareRecoveryKey()), accountId: 'f'.repeat(16) }), { code: 'account-changed' }, 'keys made for another account are refused');
});
