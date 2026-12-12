import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { handle, pictureOf, SESSION_COOKIE, OAUTH_COOKIE, SIGNIN_COOKIE, SESSION_MS, MAX_BODY } from '../server/api.js';
import { createKeyBundle, encryptState, decryptState } from '../public/crypto.js';
import { fakeD1 } from './fixtures/fake-d1.mjs';
import rateLimitWorker from '../workers/rate-limit/index.js';

const ORIGIN = 'https://bare.test';
const T0 = Date.UTC(2026, 11, 9);
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const idToken = claims => `${b64({ alg: 'RS256' })}.${b64({ iss: 'https://accounts.google.com', aud: 'client-1', exp: T0 / 1000 + 3600, sub: '1234567890', ...claims })}.sig`;

function setup() {
  const env = { DB: fakeD1(), GOOGLE_CLIENT_ID: 'client-1', GOOGLE_CLIENT_SECRET: 'secret-1', SESSION_PEPPER: 'pepper-1', PUBLIC_ORIGIN: ORIGIN };
  const jar = new Map();
  let now = T0;
  let google = null; // what the stubbed token endpoint returns
  const tokenRequests = [];
  const fetchStub = async (url, init) => { tokenRequests.push({ url, body: Object.fromEntries(new URLSearchParams(init.body)) }); return google(); };
  async function call(method, path, { body, headers = {}, cookies = true, origin = ORIGIN } = {}) {
    const h = new Headers(headers);
    if (cookies && jar.size) h.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = await handle(new Request(origin + path, { method, headers: h, body, duplex: 'half' }), env, { fetch: fetchStub, now });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      if (/Max-Age=0/.test(line)) jar.delete(name); else jar.set(name, value);
    }
    return res;
  }
  async function signIn(claims = {}) {
    const start = await call('GET', '/auth/google/start');
    const params = new URL(start.headers.get('Location')).searchParams;
    google = () => Response.json({ id_token: idToken({ nonce: params.get('nonce'), ...claims }) });
    return { start, params, res: await call('GET', `/auth/google/callback?code=abc&state=${params.get('state')}`) };
  }
  const write = { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Bare': '1' };
  const put = (baseRev, envelope, headers = write) => call('PUT', '/api/state', { body: JSON.stringify({ baseRev, envelope }), headers });
  const me = async () => (await (await call('GET', '/api/session')).json()).accountId;
  const putKeys = async (baseKeyRev, keys, accountId) => call('PUT', '/api/keys', { body: JSON.stringify({ accountId: accountId ?? await me(), baseKeyRev, keys }), headers: write });
  /** Sets up encryption for the signed-in account → { bundle, account, seal(rev, state) }. */
  async function setUpKeys(baseKeyRev = 0) {
    const account = (await (await call('GET', '/api/session')).json()).accountId;
    const bundle = await createKeyBundle(account, 'a long enough passphrase', 100000);
    const res = await putKeys(baseKeyRev, bundle.keys);
    return { res, bundle, account, seal: (rev, state) => encryptState(bundle.dek, account, bundle.keys.keyId, rev, state) };
  }
  return { env, jar, call, signIn, put, putKeys, setUpKeys, write, tokenRequests, setGoogle: fn => { google = fn; }, tick: ms => { now += ms; } };
}

test('without configuration, or on another origin, sync reports itself unavailable', async () => {
  const res = await handle(new Request(`${ORIGIN}/api/session`), {});
  assert.deepEqual(await res.json(), { available: false });
  const t = setup();
  assert.deepEqual(await (await t.call('GET', '/api/session', { origin: 'https://preview.bare.test' })).json(), { available: false });
  assert.equal((await t.call('GET', '/auth/google/start', { origin: 'https://preview.bare.test' })).status, 404);
});

test('sign-in starts at Google with PKCE, a nonce, only the openid scope, and a signed __Host- cookie', async () => {
  const t = setup();
  const res = await t.call('GET', '/auth/google/start');
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get('Location'));
  assert.equal(location.origin + location.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  const p = location.searchParams;
  assert.equal(p.get('scope'), 'openid profile');
  assert.equal(p.get('redirect_uri'), `${ORIGIN}/auth/google/callback`);
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.equal(p.get('prompt'), 'select_account');
  assert.match(p.get('state'), /^[\w-]{43}$/);
  assert.match(p.get('nonce'), /^[\w-]{43}$/);
  const [set] = res.headers.getSetCookie();
  assert.match(set, new RegExp(`^${OAUTH_COOKIE}=[\\w-]+\\.[\\w-]+; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$`));
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.match(res.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
});

test('the callback exchanges the code with the PKCE verifier and creates a hashed session', async () => {
  const t = setup();
  const { params, res } = await t.signIn();
  assert.equal(res.status, 303);
  assert.match(res.headers.get('Location'), /^\/#\/settings\?sync=signed-in&t=[\w-]{43}$/);
  const [request] = t.tokenRequests;
  assert.equal(request.url, 'https://oauth2.googleapis.com/token');
  assert.equal(request.body.client_secret, 'secret-1');
  assert.equal(request.body.grant_type, 'authorization_code');
  assert.equal(createHash('sha256').update(request.body.code_verifier).digest('base64url'), params.get('code_challenge'));
  const set = res.headers.getSetCookie();
  assert.ok(set.some(c => c.startsWith(`${OAUTH_COOKIE}=;`) && /Max-Age=0/.test(c)), 'the sign-in cookie is cleared');
  assert.ok(set.some(c => new RegExp(`^${SESSION_COOKIE}=[\\w-]{43}; Path=/; Max-Age=${SESSION_MS / 1000}; HttpOnly; Secure; SameSite=Lax$`).test(c)));
  const users = t.env.DB.rows('SELECT id FROM users');
  assert.deepEqual(users.map(u => u.id), [createHmac('sha256', 'pepper-1').update('user:1234567890').digest('hex')]);
  const [session] = t.env.DB.rows('SELECT token_hash FROM sessions');
  assert.equal(session.token_hash, createHash('sha256').update(t.jar.get(SESSION_COOKIE)).digest('hex'), 'only the hash is stored');
  const me = await (await t.call('GET', '/api/session')).json();
  assert.deepEqual(me, { available: true, signedIn: true, accountId: users[0].id.slice(0, 16) });
});

test('the profile picture link goes to the page in the fragment; the name and picture are never stored', async () => {
  const t = setup();
  const picture = 'https://lh3.googleusercontent.com/a/ACg8ocK-x_y=s96-c';
  const { res } = await t.signIn({ picture, name: 'Pat Example', given_name: 'Pat', email: 'pat@example.com' });
  const location = res.headers.get('Location');
  assert.ok(location.startsWith('/#/settings?'), 'only in the fragment');
  const params = new URLSearchParams(location.split('?')[1]);
  assert.equal(params.get('picture'), picture);
  const proof = res.headers.getSetCookie().find(c => c.startsWith(`${SIGNIN_COOKIE}=`));
  assert.equal(proof, `${SIGNIN_COOKIE}=${params.get('t')}; Path=/; Max-Age=120; Secure; SameSite=Lax`, 'a one-time proof the page can read (not HttpOnly)');
  assert.notEqual(params.get('t'), t.jar.get(SESSION_COOKIE), 'unrelated to the session token');
  const stored = JSON.stringify([t.env.DB.rows('SELECT * FROM users'), t.env.DB.rows('SELECT * FROM sessions')]);
  for (const text of ['Pat', 'example.com', 'googleusercontent']) assert.ok(!stored.includes(text), `${text} is not stored`);
  const other = await setup().signIn({ picture: 'https://evil.example/a.png' });
  assert.equal(new URLSearchParams(other.res.headers.get('Location').split('?')[1]).get('picture'), null, 'other hosts are dropped');
  for (const bad of ['https://lh3.googleusercontent.com/a/x?sz=50', 'https://lh3.googleusercontent.com/a/x#y', 'https://lh3.googleusercontent.com/a/<x>', ['https://lh3.googleusercontent.com/a/x'], 'http://lh3.googleusercontent.com/a/x', 'https://lh3.googleusercontent.com.evil.example/a', 'https://u:p@lh3.googleusercontent.com/a', 'https://lh3.googleusercontent.com:8443/a', `https://lh3.googleusercontent.com/${'a'.repeat(1000)}`, 'javascript:alert(1)', 42, null]) assert.equal(pictureOf(bad), '', String(bad));
});

test('the callback refuses forged, replayed, expired or mismatched sign-ins', async () => {
  const cases = {
    'wrong audience': { aud: 'someone-else' },
    'wrong issuer': { iss: 'https://evil.test' },
    'expired token': { exp: T0 / 1000 - 1 },
    'wrong nonce': { nonce: 'x'.repeat(43) },
    'missing subject': { sub: '' },
  };
  for (const [name, claims] of Object.entries(cases)) {
    const t = setup();
    const { res } = await t.signIn(claims);
    assert.equal(res.headers.get('Location'), '/#/settings?sync=failed', name);
    assert.equal(t.env.DB.rows('SELECT * FROM sessions').length, 0, name);
  }
  const t = setup();
  const start = await t.call('GET', '/auth/google/start');
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  t.setGoogle(() => Response.json({ id_token: idToken({ nonce: 'n' }) }));
  assert.equal((await t.call('GET', '/auth/google/callback?code=a&state=wrong')).headers.get('Location'), '/#/settings?sync=failed');
  assert.equal((await t.call('GET', `/auth/google/callback?code=a&state=${state}`)).headers.get('Location'), '/#/settings?sync=failed', 'the cookie was cleared by the failed attempt');
  const again = await t.call('GET', '/auth/google/start');
  const s2 = new URL(again.headers.get('Location')).searchParams.get('state');
  const [payload, sig] = t.jar.get(OAUTH_COOKIE).split('.');
  t.jar.set(OAUTH_COOKIE, `${payload}x.${sig}`);
  assert.equal((await t.call('GET', `/auth/google/callback?code=a&state=${s2}`)).headers.get('Location'), '/#/settings?sync=failed', 'tampered cookie');
  await t.call('GET', '/auth/google/start');
  const s3 = new URL((await t.call('GET', '/auth/google/start')).headers.get('Location')).searchParams.get('state');
  t.tick(11 * 60 * 1000);
  assert.equal((await t.call('GET', `/auth/google/callback?code=a&state=${s3}`)).headers.get('Location'), '/#/settings?sync=failed', 'expired sign-in');
  assert.equal((await t.call('GET', '/auth/google/callback?error=access_denied')).headers.get('Location'), '/#/settings?sync=cancelled');
  const u = setup();
  const p = new URL((await u.call('GET', '/auth/google/start')).headers.get('Location')).searchParams;
  u.setGoogle(() => new Response('{}', { status: 400 }));
  assert.equal((await u.call('GET', `/auth/google/callback?code=a&state=${p.get('state')}`)).headers.get('Location'), '/#/settings?sync=failed', 'token endpoint error');
  assert.equal(u.env.DB.rows('SELECT * FROM users').length, 0);
});

test('the server stores only wrapped keys and encrypted envelopes, with optimistic concurrency', async () => {
  const t = setup();
  await t.signIn();
  const accountId = (await (await t.call('GET', '/api/session')).json()).accountId;
  assert.deepEqual(await (await t.call('GET', '/api/state')).json(), { rev: 0, keyRev: 0, keys: null, blob: null, updatedAt: T0, accountId });
  const env0 = { v: 1, keyId: 'x'.repeat(16), iv: 'A'.repeat(16), ct: 'A'.repeat(24) };
  assert.equal((await t.put(0, env0)).status, 409, 'nothing can be saved before encryption is set up');
  const { res, bundle, account, seal } = await t.setUpKeys();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { rev: 1, keyRev: 1 }, 'a new key moves rev on');
  const state = { products: [{ id: 'B000000001', title: 'Lamp' }] };
  const ok = await t.put(1, await seal(2, state));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).rev, 2);
  const saved = await (await t.call('GET', '/api/state')).json();
  assert.deepEqual(saved.keys, JSON.parse(JSON.stringify(bundle.keys)));
  assert.deepEqual(await decryptState(bundle.dek, account, bundle.keys.keyId, saved.rev, saved.blob), state);
  const stale = await t.put(1, await seal(2, { products: [] }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).rev, 2);
  assert.equal((await t.put(2, { ...await seal(3, state), keyId: 'y'.repeat(16) })).status, 409, 'a save under another key is refused');
  for (const bad of [{ ...env0, v: 2 }, { ...env0, iv: 'short' }, { ...env0, iv: 'AAAAAAAAAAAAAA==' }, { ...env0, ct: 'AAAA' }, { ...env0, ct: 'not base64!' }, { ...env0, keyId: 'bad id' }, { state }]) {
    assert.equal((await t.put(2, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await t.putKeys(1, { ...bundle.keys, pass: { ...bundle.keys.pass, iterations: 10 } })).status, 400, 'keys are checked');
  assert.equal((await t.putKeys(0, bundle.keys)).status, 409, 'keys too use optimistic concurrency');
  const elsewhere = await t.putKeys(1, bundle.keys, 'f'.repeat(16));
  assert.equal(elsewhere.status, 409, 'keys made for another account (signed in in another tab) are refused');
  assert.equal((await elsewhere.json()).accountId, account, 'and the answer says who is signed in now');
  const rewrapped = await t.putKeys(1, bundle.keys); // same keyId: a new passphrase or recovery key
  assert.deepEqual(await rewrapped.json(), { rev: 2, keyRev: 2 });
  assert.ok((await (await t.call('GET', '/api/state')).json()).blob, 're-wrapping keeps the data');
  const fresh = await createKeyBundle(account, 'starting over with this', 100000);
  assert.deepEqual(await (await t.putKeys(2, fresh.keys)).json(), { rev: 3, keyRev: 3 });
  const after = await (await t.call('GET', '/api/state')).json();
  assert.equal(after.blob, null, 'starting over clears what the old key encrypted');
  assert.equal(after.keys.keyId, fresh.keys.keyId);
});

test('the D1 rows never hold a readable item', async () => {
  const t = setup();
  await t.signIn();
  const { seal } = await t.setUpKeys();
  await t.put(1, await seal(2, { products: [{ id: 'B000000001', title: 'Canary lamp', note: 'canary note' }], lists: [{ id: 'l1', name: 'Canary list', items: [] }] }));
  const dump = JSON.stringify(t.env.DB.rows('SELECT * FROM users'));
  for (const secret of ['Canary', 'canary', 'B000000001', 'a long enough passphrase']) assert.ok(!dump.includes(secret), secret);
});

test('writes need Bare\'s origin, its header and JSON, and stay under the size limit', async () => {
  const t = setup();
  await t.signIn();
  for (const headers of [{ ...t.write, Origin: 'https://evil.test' }, { ...t.write, 'X-Bare': undefined }, { ...t.write, 'Content-Type': 'text/plain' }]) {
    for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
    assert.equal((await t.put(0, {}, headers)).status, 403);
  }
  assert.equal((await t.call('PUT', '/api/state', { body: 'x'.repeat(MAX_BODY + 1), headers: t.write })).status, 413);
  assert.equal((await t.call('PUT', '/api/state', { body: '{nope', headers: t.write })).status, 400);
  assert.equal((await t.call('PUT', '/api/state', { body: JSON.stringify({ baseRev: -1, state: {} }), headers: t.write })).status, 400);
  assert.equal((await t.call('POST', '/auth/logout', { headers: { Origin: 'https://evil.test', 'X-Bare': '1' } })).status, 403);
  assert.equal((await t.call('DELETE', '/api/account', { headers: { Origin: ORIGIN } })).status, 403);
  assert.equal((await t.call('POST', '/api/state', { headers: { Origin: ORIGIN, 'X-Bare': '1' } })).status, 405);
  assert.equal((await t.call('POST', '/api/state')).status, 403, 'writes from elsewhere are refused before the session is even read');
  const chunked = new ReadableStream({ start(c) { for (let i = 0; i < 20; i++) c.enqueue(new Uint8Array(100000)); c.close(); } });
  assert.equal((await t.call('PUT', '/api/state', { body: chunked, headers: t.write })).status, 413, 'a body without Content-Length is still capped');
  assert.equal((await t.call('GET', '/api/nothing')).status, 404);
});

test('without a valid session every data route answers 401 and clears the cookie', async () => {
  const t = setup();
  assert.deepEqual(await (await t.call('GET', '/api/session')).json(), { available: true, signedIn: false });
  t.jar.set(SESSION_COOKIE, 'A'.repeat(43));
  const res = await t.call('GET', '/api/state');
  assert.equal(res.status, 401);
  assert.ok(res.headers.getSetCookie().some(c => c.startsWith(`${SESSION_COOKIE}=;`)));
  assert.equal((await t.put(0, {})).status, 401);
});

test('sessions renew only in their second half, and expire', async () => {
  const t = setup();
  await t.signIn();
  t.tick(10 * 86400000);
  const quiet = await t.call('GET', '/api/session');
  assert.equal(quiet.headers.getSetCookie().length, 0, 'no write while more than 15 days remain');
  t.tick(6 * 86400000);
  const renewed = await t.call('GET', '/api/session');
  assert.equal(renewed.headers.getSetCookie().length, 1);
  assert.equal(t.env.DB.rows('SELECT expires_at FROM sessions')[0].expires_at, T0 + 16 * 86400000 + SESSION_MS);
  t.tick(SESSION_MS + 1);
  assert.equal((await (await t.call('GET', '/api/session')).json()).signedIn, false);
});

test('sign-out ends one session; deleting the account removes the data and every session', async () => {
  const t = setup();
  await t.signIn();
  const { seal } = await t.setUpKeys();
  assert.equal((await t.put(1, await seal(2, { products: [] }))).status, 200);
  const other = setup();
  other.env.DB = t.env.DB;
  await other.signIn(); // the same Google account on a second device
  assert.equal(t.env.DB.rows('SELECT * FROM sessions').length, 2);
  const out = await t.call('POST', '/auth/logout', { headers: { Origin: ORIGIN, 'X-Bare': '1' } });
  assert.equal(out.status, 200);
  assert.equal(t.jar.has(SESSION_COOKIE), false);
  assert.equal(t.env.DB.rows('SELECT * FROM sessions').length, 1);
  assert.equal((await other.call('GET', '/api/state')).status, 200, 'the other device stays signed in');
  const gone = await other.call('DELETE', '/api/account', { headers: { Origin: ORIGIN, 'X-Bare': '1' } });
  assert.deepEqual(await gone.json(), { deleted: true });
  assert.equal(t.env.DB.rows('SELECT * FROM users').length, 0);
  assert.equal(t.env.DB.rows('SELECT * FROM sessions').length, 0);
});

test('an account keeps at most 20 sessions; signing in past that ends the oldest', async () => {
  const first = setup();
  await first.signIn();
  for (let i = 1; i <= 20; i++) {
    const device = setup();
    device.env.DB = first.env.DB;
    device.tick(i * 1000);
    await device.signIn();
  }
  assert.equal(first.env.DB.rows('SELECT * FROM sessions').length, 20);
  assert.equal((await first.call('GET', '/api/state')).status, 401, 'the oldest session ended');
});

test('over the rate limit, sign-in goes back with sync=busy and the API answers 429; the limiter never sees the IP', async () => {
  const t = setup();
  const seen = [];
  let allow = true;
  t.env.RATE_LIMITER = { fetch: async url => { seen.push(String(url)); return new Response(null, { status: allow ? 204 : 429 }); } };
  const ip = { 'CF-Connecting-IP': '203.0.113.7' };
  assert.equal((await t.call('GET', '/api/session', { headers: ip })).status, 200);
  assert.match(seen[0], /^https:\/\/rate-limit\/\?kind=api&key=[0-9a-f]{32}$/);
  assert.ok(!seen[0].includes('203.0.113'), 'only a keyed hash of the address');
  allow = false;
  const start = await t.call('GET', '/auth/google/start', { headers: ip });
  assert.equal(start.status, 303);
  assert.equal(start.headers.get('Location'), '/#/settings?sync=busy');
  assert.match(seen.at(-1), /kind=auth/);
  const api = await t.call('GET', '/api/session', { headers: ip });
  assert.equal(api.status, 429);
  assert.equal(api.headers.get('Retry-After'), '60');
  assert.equal((await t.call('GET', '/api/session')).status, 200, 'no address (not behind Cloudflare): not limited');
  t.env.RATE_LIMITER = { fetch: async () => { throw new Error('down'); } };
  assert.equal((await t.call('GET', '/api/session', { headers: ip })).status, 200, 'a broken limiter fails open');
});

test('the rate-limit Worker counts by kind and refuses anything else', async () => {
  const counts = new Map();
  const limiter = name => ({ limit: async ({ key }) => { const n = (counts.get(name + key) || 0) + 1; counts.set(name + key, n); return { success: n <= 2 }; } });
  const env = { AUTH: limiter('auth'), API: limiter('api') };
  const ask = async query => (await rateLimitWorker.fetch(new Request(`https://rate-limit/?${query}`), env)).status;
  const key = 'a'.repeat(32);
  assert.deepEqual([await ask(`kind=auth&key=${key}`), await ask(`kind=auth&key=${key}`), await ask(`kind=auth&key=${key}`)], [204, 204, 429]);
  assert.equal(await ask(`kind=api&key=${key}`), 204, 'separate counts per kind');
  assert.equal(await ask(`kind=other&key=${key}`), 400);
  assert.equal(await ask('kind=api&key=203.0.113.7'), 400, 'only a hash is accepted as the key');
});

test('one account can never read or overwrite another account\'s data', async () => {
  const a = setup();
  await a.signIn({ sub: 'alice' });
  const alice = await a.setUpKeys();
  const envelope = await alice.seal(2, { products: [{ id: 'B000000001', title: 'Alice' }] });
  await a.put(1, envelope);
  const b = setup();
  b.env.DB = a.env.DB;
  await b.signIn({ sub: 'bob' });
  const mine = await (await b.call('GET', '/api/state')).json();
  assert.equal(mine.blob, null);
  assert.equal(mine.keys, null);
  assert.equal((await b.put(2, envelope)).status, 409, 'bob\'s rev and key differ, so alice\'s envelope cannot be stored there');
  const theirs = await (await a.call('GET', '/api/state')).json();
  assert.deepEqual(theirs.blob, envelope);
});

test('abandoning sign-in deletes the account only while it has no passphrase, and otherwise just ends this session', async () => {
  const fresh = setup();
  await fresh.signIn();
  let res = await fresh.call('DELETE', '/api/account?unused=1', { headers: fresh.write });
  assert.deepEqual(await res.json(), { deleted: true });
  assert.equal(fresh.env.DB.rows('SELECT id FROM users').length, 0);
  assert.equal(fresh.env.DB.rows('SELECT token_hash FROM sessions').length, 0);

  const used = setup();
  await used.signIn();
  await used.setUpKeys();
  await used.signIn(); // a second device's session
  res = await used.call('DELETE', '/api/account?unused=1', { headers: used.write });
  assert.deepEqual(await res.json(), { deleted: false });
  assert.equal(used.env.DB.rows('SELECT id FROM users').length, 1, 'an account with a passphrase is never deleted this way');
  assert.equal(used.env.DB.rows('SELECT token_hash FROM sessions').length, 1, 'only this session ended');
  assert.equal((await used.call('DELETE', '/api/account?unused=1')).status, 403, 'still needs the app’s headers');
});
