// Optional "Sync with Google" API, run by Cloudflare Pages Functions (functions/api, functions/auth) and by tests.
// Google is used only to identify the person (scopes "openid profile"); no Google token is kept, and of the profile only
// the picture link is used: it goes to the page in the URL fragment for the header, and is never stored here (the name
// is ignored). A one-time __Host-bare_signin cookie, matched by the page, proves the fragment came from a real sign-in. Sessions are random tokens in
// a __Host- cookie, stored hashed. The synced document is end-to-end encrypted on the device (public/crypto.js): the
// server checks only the shape and size of what it stores, and saves it with optimistic concurrency.
import { parseKeys } from '../public/crypto.js';

export const SESSION_COOKIE = '__Host-bare_session';
export const OAUTH_COOKIE = '__Host-bare_oauth';
export const SIGNIN_COOKIE = '__Host-bare_signin'; // readable by the page, 2 minutes, random: no personal data
const DAY = 86400000;
export const SESSION_MS = 30 * DAY;
const RENEW_BELOW_MS = 15 * DAY;
const OAUTH_MS = 10 * 60 * 1000;
export const MAX_BODY = 1000000;
const MAX_KEYS_BODY = 16384;
const MAX_SESSIONS = 20; // per account; signing in again past this ends the oldest
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

// Pages does not apply public/_headers to Functions responses, so every response carries its own.
export const API_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

// ---- Small crypto and encoding helpers (Web Crypto: same code in Workers and Node) ----
const enc = new TextEncoder();
const b64url = bytes => { let bin = ''; for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b); return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const fromB64url = text => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randomToken = (bytes = 32) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));
const sha256 = text => crypto.subtle.digest('SHA-256', enc.encode(text));
async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, enc.encode(text));
}
const sameText = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

// ---- HTTP helpers ----
function respond(status, body, { headers = {}, cookies = [] } = {}) {
  const h = new Headers({ ...API_HEADERS, ...headers });
  if (body != null) h.set('Content-Type', 'application/json; charset=utf-8');
  for (const cookie of cookies) h.append('Set-Cookie', cookie);
  return new Response(body == null ? null : typeof body === 'string' ? body : JSON.stringify(body), { status, headers: h }); // a string is JSON already
}
const redirect = (location, cookies = []) => respond(303, null, { headers: { Location: location }, cookies });
/** Over the limit for this network address? Counted by the bare-rate-limit Worker (workers/rate-limit) when the
 *  RATE_LIMITER service binding exists; the key is a keyed hash of the IP address. If the limiter fails, Bare serves. */
async function overLimit(request, env, kind) {
  const ip = request.headers.get('CF-Connecting-IP');
  if (!env.RATE_LIMITER || !ip) return false;
  try {
    const key = hex(await hmac(env.SESSION_PEPPER, `rate:${ip}`)).slice(0, 32);
    return (await env.RATE_LIMITER.fetch(`https://rate-limit/?kind=${kind}&key=${key}`)).status === 429;
  } catch { return false; }
}
const cookie = (name, value, maxAgeSeconds) => `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
const clearCookie = name => cookie(name, '', 0);
function readCookie(request, name) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}
/** Writes must come from Bare's own page: exact Origin plus a header a cross-site form cannot send. */
const fromApp = (request, env) => request.headers.get('Origin') === env.PUBLIC_ORIGIN && request.headers.get('X-Bare') === '1';

// ---- Sessions ----
const userIdFor = async (env, sub) => hex(await hmac(env.SESSION_PEPPER, `user:${sub}`));
const accountId = userId => userId.slice(0, 16); // opaque, lets a device notice a different account

async function readSession(request, env, now) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token || !TOKEN_RE.test(token)) return null;
  const tokenHash = hex(await sha256(token));
  const row = await env.DB.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?').bind(tokenHash).first();
  if (!row || row.expires_at <= now) return null;
  const session = { userId: row.user_id, tokenHash, cookies: [] };
  if (row.expires_at - now < RENEW_BELOW_MS) { // renew rarely, so reads do not turn into writes
    await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(now + SESSION_MS, tokenHash).run();
    session.cookies.push(cookie(SESSION_COOKIE, token, SESSION_MS / 1000));
  }
  return session;
}

// ---- Google sign-in (authorization code flow with PKCE, server side) ----
async function signOAuth(env, payload) { return `${payload}.${b64url(await hmac(env.SESSION_PEPPER, `oauth:${payload}`))}`; }
async function readOAuth(env, request, now) {
  const value = readCookie(request, OAUTH_COOKIE);
  const [payload, signature] = String(value || '').split('.');
  if (!payload || !signature) return null;
  const expected = (await signOAuth(env, payload)).split('.')[1];
  if (!sameText(signature, expected)) return null;
  try {
    const data = JSON.parse(fromB64url(payload));
    return data && typeof data.state === 'string' && data.expires > now ? data : null;
  } catch { return null; }
}

async function start(env, now) {
  const state = randomToken(), nonce = randomToken(), verifier = randomToken(48);
  const payload = b64url(enc.encode(JSON.stringify({ state, nonce, verifier, expires: now + OAUTH_MS })));
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${env.PUBLIC_ORIGIN}/auth/google/callback`,
    response_type: 'code',
    scope: 'openid profile', // "profile" only for the picture in the header; the name it also carries is ignored
    state,
    nonce,
    code_challenge: b64url(await sha256(verifier)),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return respond(302, null, { headers: { Location: `${GOOGLE_AUTH}?${params}` }, cookies: [cookie(OAUTH_COOKIE, await signOAuth(env, payload), OAUTH_MS / 1000)] });
}

/** Google's profile picture link, if it is one; anything else is dropped. The page (account.js, sync-ui.js) checks the same. */
const PICTURE = /^https:\/\/lh3\.googleusercontent\.com\/[\w\-./=~%]+$/;
export const pictureOf = value => typeof value === 'string' && value.length <= 1000 && PICTURE.test(value) ? value : '';

function claimsOf(idToken) {
  try { return JSON.parse(fromB64url(String(idToken).split('.')[1])); } catch { return null; }
}

async function callback(request, env, now, doFetch) {
  const url = new URL(request.url);
  const done = outcome => redirect(`/#/settings?sync=${outcome}`, [clearCookie(OAUTH_COOKIE)]);
  const saved = await readOAuth(env, request, now);
  if (url.searchParams.get('error')) return done(url.searchParams.get('error') === 'access_denied' ? 'cancelled' : 'failed');
  if (!saved || !sameText(url.searchParams.get('state') || '', saved.state)) return done('failed');
  const code = url.searchParams.get('code');
  if (!code) return done('failed');
  const response = await doFetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: `${env.PUBLIC_ORIGIN}/auth/google/callback`, grant_type: 'authorization_code', code_verifier: saved.verifier }),
  });
  if (!response.ok) return done('failed');
  // The ID token came straight from Google's token endpoint over TLS, so its claims can be trusted without
  // checking the signature (Google's OpenID Connect guide allows this); the claims below are still verified.
  const claims = claimsOf((await response.json().catch(() => ({}))).id_token);
  const audience = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
  if (!claims || !ISSUERS.includes(claims.iss) || !audience.includes(env.GOOGLE_CLIENT_ID) || !(claims.exp * 1000 > now) || !sameText(claims.nonce || '', saved.nonce) || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) return done('failed');
  const userId = await userIdFor(env, claims.sub);
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO users (id, created_at, updated_at) VALUES (?, ?, ?)').bind(userId, now, now),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').bind(hex(await sha256(token)), userId, now + SESSION_MS, now),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT ${MAX_SESSIONS})`).bind(userId, userId),
  ]);
  const picture = pictureOf(claims.picture); // passed in the fragment, which never reaches a server; not stored
  const proof = randomToken(); // the page keeps the picture only if this matches the cookie, so a crafted link can't set it
  return redirect(`/#/settings?sync=signed-in&t=${proof}${picture ? `&picture=${encodeURIComponent(picture)}` : ''}`, [
    clearCookie(OAUTH_COOKIE),
    cookie(SESSION_COOKIE, token, SESSION_MS / 1000),
    `${SIGNIN_COOKIE}=${proof}; Path=/; Max-Age=120; Secure; SameSite=Lax`,
  ]);
}

// ---- Synced data: the wrapped keys and the encrypted state, both opaque to the server ----
/**
 * The account's synced record as JSON text. `keys` and `blob` were validated and serialized by this server when saved,
 * so they are spliced in as stored rather than parsed and serialized again (up to 1 MB, on a 10 ms CPU budget).
 */
async function readState(env, userId, account) {
  const row = await env.DB.prepare('SELECT keys, key_rev, blob, rev, updated_at FROM users WHERE id = ?').bind(userId).first();
  if (!row) return null;
  const head = JSON.stringify({ rev: row.rev, keyRev: row.key_rev, updatedAt: row.updated_at, accountId: account });
  return `${head.slice(0, -1)},"keys":${row.keys ?? 'null'},"blob":${row.blob ?? 'null'}}`;
}

/** Reads at most `limit` bytes of the body, without trusting Content-Length (chunked requests have none). */
async function readLimited(request, limit) {
  if (Number(request.headers.get('Content-Length')) > limit) return null;
  if (!request.body) return '';
  const reader = request.body.getReader(), chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}
/** Reads a JSON write (already checked to come from Bare's own page), or answers why not. */
async function readBody(request, limit) {
  if (!/^application\/json\b/.test(request.headers.get('Content-Type') || '')) return { error: respond(403, { error: 'forbidden' }) };
  const text = await readLimited(request, limit);
  if (text === null) return { error: respond(413, { error: 'too-large' }) };
  try { const body = JSON.parse(text); if (body && typeof body === 'object') return { body }; } catch { /* below */ }
  return { error: respond(400, { error: 'bad-request' }) };
}
const KEY_ID = /^[A-Za-z0-9_-]{16,64}$/;
const IV = /^[A-Za-z0-9+/]{16}$/; // 12 bytes
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const isEnvelope = e => e && e.v === 1 && typeof e.keyId === 'string' && KEY_ID.test(e.keyId) && typeof e.iv === 'string' && IV.test(e.iv) && typeof e.ct === 'string' && e.ct.length >= 24 && e.ct.length % 4 === 0 && B64.test(e.ct);
const signedOutResponse = () => respond(401, { error: 'signed-out' }, { cookies: [clearCookie(SESSION_COOKIE)] });
/** 409 with the current record, so the device can merge (or notice another account is signed in now). */
const conflict = async (env, session) => {
  const current = await readState(env, session.userId, accountId(session.userId));
  return current ? respond(409, current, { cookies: session.cookies }) : signedOutResponse();
};

/** Saves the encrypted state, only on top of `baseRev` and only with the account's current key. */
async function putState(request, env, session, now) {
  const { body, error } = await readBody(request, MAX_BODY);
  if (error) return error;
  if (!Number.isSafeInteger(body.baseRev) || body.baseRev < 0 || !isEnvelope(body.envelope)) return respond(400, { error: 'bad-request' });
  const { v, keyId, iv, ct } = body.envelope;
  const result = await env.DB.prepare('UPDATE users SET blob = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ? AND key_id = ?').bind(JSON.stringify({ v, keyId, iv, ct }), now, session.userId, body.baseRev, keyId).run();
  if (result.meta?.changes === 1) return respond(200, { rev: body.baseRev + 1, updatedAt: now }, { cookies: session.cookies });
  return conflict(env, session);
}

/**
 * Sets the wrapped keys, only on top of `baseKeyRev` and only for the account they were made for (`accountId`, bound
 * into them on the device): keys made while another account signed in, in another tab, are refused. The same keyId
 * re-wraps the same data key (a new passphrase or recovery key) and leaves the data alone; a new keyId (first setup,
 * or starting over) also clears the data, which the old key can no longer read, and moves `rev` on so every device
 * notices.
 */
async function putKeys(request, env, session, now) {
  const { body, error } = await readBody(request, MAX_KEYS_BODY);
  if (error) return error;
  let keys;
  try { keys = parseKeys(body.keys); } catch { return respond(400, { error: 'bad-request' }); }
  if (!Number.isSafeInteger(body.baseKeyRev) || body.baseKeyRev < 0) return respond(400, { error: 'bad-request' });
  if (body.accountId !== accountId(session.userId)) return conflict(env, session);
  const result = await env.DB.prepare(`UPDATE users SET keys = ?, key_id = ?, key_rev = key_rev + 1,
      blob = CASE WHEN key_id IS ? THEN blob ELSE NULL END, rev = CASE WHEN key_id IS ? THEN rev ELSE rev + 1 END, updated_at = ?
    WHERE id = ? AND key_rev = ?`).bind(JSON.stringify(keys), keys.keyId, keys.keyId, keys.keyId, now, session.userId, body.baseKeyRev).run();
  if (result.meta?.changes !== 1) return conflict(env, session);
  const row = await env.DB.prepare('SELECT rev, key_rev FROM users WHERE id = ?').bind(session.userId).first();
  return row ? respond(200, { rev: row.rev, keyRev: row.key_rev }, { cookies: session.cookies }) : signedOutResponse(); // deleted meanwhile
}

const ROUTES = ['/api/session', '/api/state', '/api/keys', '/api/account', '/auth/google/start', '/auth/google/callback', '/auth/logout'];

/** Routes one request. `deps.fetch` and `deps.now` are injectable for tests. */
export async function handle(request, env, { fetch: doFetch = globalThis.fetch, now = Date.now() } = {}) {
  const url = new URL(request.url);
  const ready = Boolean(env.DB && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.SESSION_PEPPER && env.PUBLIC_ORIGIN) && url.origin === env.PUBLIC_ORIGIN;
  const route = `${request.method} ${url.pathname}`;
  if (!ready) return route === 'GET /api/session' ? respond(200, { available: false }) : respond(404, { error: 'unavailable' });
  try {
    const signIn = url.pathname.startsWith('/auth/google/');
    if (await overLimit(request, env, signIn ? 'auth' : 'api')) {
      return signIn ? redirect('/#/settings?sync=busy', [clearCookie(OAUTH_COOKIE)]) : respond(429, { error: 'busy' }, { headers: { 'Retry-After': '60' } });
    }
    switch (route) {
      case 'GET /auth/google/start': return await start(env, now);
      case 'GET /auth/google/callback': return await callback(request, env, now, doFetch);
      case 'GET /api/session': {
        const session = await readSession(request, env, now);
        return respond(200, session ? { available: true, signedIn: true, accountId: accountId(session.userId) } : { available: true, signedIn: false }, { cookies: session?.cookies });
      }
    }
    if (!ROUTES.includes(url.pathname)) return respond(404, { error: 'not-found' });
    if (request.method !== 'GET' && !fromApp(request, env)) return respond(403, { error: 'forbidden' }); // before touching the session
    const session = await readSession(request, env, now);
    const signedOut = signedOutResponse;
    switch (route) {
      case 'GET /api/state': {
        if (!session) return signedOut();
        const current = await readState(env, session.userId, accountId(session.userId));
        return current ? respond(200, current, { cookies: session.cookies }) : signedOut();
      }
      case 'PUT /api/state': return session ? await putState(request, env, session, now) : signedOut();
      case 'PUT /api/keys': return session ? await putKeys(request, env, session, now) : signedOut();
      case 'POST /auth/logout':
        if (session) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session.tokenHash).run();
        return respond(200, { signedIn: false }, { cookies: [clearCookie(SESSION_COOKIE)] });
      case 'DELETE /api/account':
        if (!session) return signedOut();
        if (url.searchParams.get('unused') === '1') { // sign-in abandoned before a passphrase: delete it only if still empty
          const gone = await env.DB.prepare('DELETE FROM users WHERE id = ? AND keys IS NULL').bind(session.userId).run();
          const deleted = gone.meta?.changes > 0; // D1 also counts the sessions removed with it (ON DELETE CASCADE)
          await env.DB.prepare(`DELETE FROM sessions WHERE ${deleted ? 'user_id' : 'token_hash'} = ?`).bind(deleted ? session.userId : session.tokenHash).run();
          return respond(200, { deleted }, { cookies: [clearCookie(SESSION_COOKIE)] });
        }
        await env.DB.batch([
          env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(session.userId),
          env.DB.prepare('DELETE FROM users WHERE id = ?').bind(session.userId),
        ]);
        return respond(200, { deleted: true }, { cookies: [clearCookie(SESSION_COOKIE)] });
      default: return respond(405, { error: 'method-not-allowed' });
    }
  } catch {
    return respond(500, { error: 'server' });
  }
}
