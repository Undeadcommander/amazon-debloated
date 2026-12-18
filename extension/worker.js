// Bare Bridge background: validates requests from Bare's own pages, rate-limits and circuit-breaks
// Amazon traffic, and returns parsed DTOs. In Chromium it parses in an offscreen document; in Firefox the
// event page loads parse.js + amazon-data.js and parses directly.
const AMAZON_CART = 'https://www.amazon.com/gp/cart/view.html';
const SESSION = chrome.storage.session;
const JOB_LIFETIME = 2 * 60_000;
const ASIN = /^[A-Z0-9]{10}$/;
const SORTS = ['', 'price-asc-rank', 'price-desc-rank', 'review-rank', 'date-desc-rank'];
const jobKey = tabId => 'bare-cart:' + tabId;
const claiming = new Set();

// ---- Who may talk to us ------------------------------------------------------------------------
// Bare pages are exactly the pages bridge.js is injected into, so the manifest is the single allowlist.
function matchPatternToRegExp(pattern) {
  const match = /^(https?):\/\/([^/]+)(\/.*)$/.exec(pattern);
  if (!match) return null;
  const quote = value => value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const host = quote(match[2]).replace(/^\*\\\./, '(?:[^/]+\\.)?');
  return new RegExp(`^${match[1]}://${host}(?::\\d+)?${quote(match[3]).replace(/\*/g, '.*')}$`);
}
const barePatterns = (chrome.runtime.getManifest().content_scripts ?? [])
  // Chrome reports script paths as written; Firefox reports them as absolute moz-extension:// URLs.
  .filter(script => script.js?.some(path => path === 'bridge.js' || path.endsWith('/bridge.js')))
  .flatMap(script => script.matches)
  .map(matchPatternToRegExp)
  .filter(Boolean);

function senderUrl(sender) {
  if (sender.frameId != null && sender.frameId !== 0) return null;
  try {
    const url = new URL(sender.url);
    return sender.origin && sender.origin !== url.origin ? null : url;
  } catch { return null; }
}

function isBarePage(sender) {
  if (sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id)) return false;
  const url = senderUrl(sender);
  if (!url) return false;
  const bare = url.origin + url.pathname + url.search;
  return barePatterns.some(pattern => pattern.test(bare));
}

// ---- Request validation ------------------------------------------------------------------------
class BridgeError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function query(value) {
  const q = typeof value === 'string' && value.length <= 1000 ? value.replace(/\s+/g, ' ').trim() : '';
  if (!q || q.length > 200) throw new BridgeError('bad-request');
  return q;
}
function validateItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) return null;
  const clean = [];
  const seen = new Set();
  for (const item of items) {
    const { id, quantity } = item ?? {};
    if (typeof id !== 'string' || !ASIN.test(id) || seen.has(id) ||
        !Number.isInteger(quantity) || quantity < 1 || quantity > 99) return null;
    seen.add(id);
    clean.push({ id, quantity });
  }
  return clean;
}

// ---- Politeness: token buckets, two-at-a-time, and a circuit breaker -----------------------------
const buckets = {
  page: { tokens: 4, max: 4, perSecond: 1, at: Date.now() },
  suggest: { tokens: 10, max: 10, perSecond: 5, at: Date.now() },
};
function refill(name) {
  const bucket = buckets[name];
  const now = Date.now();
  bucket.tokens = Math.min(bucket.max, bucket.tokens + Math.max(0, now - bucket.at) / 1000 * bucket.perSecond);
  bucket.at = now;
  return bucket;
}
async function acquire(name) {
  const bucket = refill(name);
  bucket.tokens -= 1;
  if (bucket.tokens >= 0) return;
  const wait = -bucket.tokens / bucket.perSecond * 1000;
  if (wait > 4000) { bucket.tokens += 1; throw new BridgeError('busy'); }
  await new Promise(resolve => setTimeout(resolve, wait));
}

// Two Amazon pages at a time for what a person asked for. At most one prefetch (low priority) runs, only when a
// slot is free and nobody waits, and a person's request may take a third slot while it does, so a prefetch never
// makes a click wait. Amazon sees at most three pages in flight, still inside the token bucket.
let active = 0, activeLow = 0;
const waiting = [];
const roomFor = () => active - activeLow < 2 && active < 3;
async function limit(task, low = false) {
  // Waiters are always people's requests and are served first in, first out; newcomers can't jump the queue.
  if (!low && (waiting.length || !roomFor())) await new Promise(resolve => waiting.push(resolve));
  else { active++; if (low) activeLow++; }
  try { return await task(); } finally {
    active--;
    if (low) activeLow--;
    while (waiting.length && roomFor()) { active++; waiting.shift()(); }
  }
}

// Persisted in session storage so an idle MV3 worker restart can't erase an active backoff.
const BREAKER_KEY = 'bare-breaker';
const breaker = { until: 0, code: null, strikes: 0, failures: 0, tried: 0 };
// "Open Amazon once, then try again" must work: during a 'verify' backoff a person's own request (normal
// priority) may try once if this long has passed since the last attempt. Prefetches still wait it out.
const VERIFY_RETRY_GAP = 5_000;
const breakerLoaded = SESSION.get(BREAKER_KEY).then(stored => {
  const saved = stored?.[BREAKER_KEY];
  if (saved && Number.isFinite(saved.until) && Number.isInteger(saved.strikes)) {
    Object.assign(breaker, saved, { failures: 0, tried: Number.isFinite(saved.tried) ? saved.tried : 0 });
  }
}, () => {});
const saveBreaker = () => SESSION.set({ [BREAKER_KEY]: { until: breaker.until, code: breaker.code, strikes: breaker.strikes, tried: breaker.tried } }).catch(() => {});
// Resolves true when this request is the one allowed retry through a 'verify' backoff.
async function checkBreaker(priority = 'low') {
  await breakerLoaded;
  const now = Date.now();
  if (now >= breaker.until) return false;
  if (breaker.code === 'verify' && priority === 'normal' && now - breaker.tried >= VERIFY_RETRY_GAP) {
    breaker.tried = now;
    saveBreaker();
    return true;
  }
  throw new BridgeError(breaker.code);
}
function recordResult(code) {
  if (!code) {
    // Any success means Amazon is answering normally again, even if a parallel request just failed.
    const changed = breaker.until || breaker.strikes;
    Object.assign(breaker, { until: 0, code: null, strikes: 0, failures: 0, tried: 0 });
    if (changed) saveBreaker();
    return;
  }
  if (code === 'unavailable' && ++breaker.failures < 3) return;
  if (!['verify', 'busy', 'unavailable'].includes(code)) return;
  // Back off quickly but let a person retry soon after they visit Amazon: 15 s, 30 s, 60 s … max 10 min.
  const base = code === 'verify' ? 15_000 : 30_000;
  breaker.until = Date.now() + Math.min(600_000, base * 2 ** breaker.strikes++);
  breaker.code = code;
  breaker.failures = 0;
  breaker.tried = Date.now();
  saveBreaker();
}

// Firefox lets people withhold or revoke host access; report that clearly instead of as a network failure.
const AMAZON_ORIGINS = ['https://www.amazon.com/*', 'https://completion.amazon.com/*'];
async function requireAmazonAccess() {
  if (!chrome.permissions?.contains) return;
  let granted = true;
  try { granted = await chrome.permissions.contains({ origins: AMAZON_ORIGINS }); } catch { /* assume granted */ }
  if (!granted) throw new BridgeError('permission');
}

// ---- Fetch + parse -----------------------------------------------------------------------------
let creatingOffscreen = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  creatingOffscreen ??= chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['DOM_PARSER'],
    justification: 'Parse Amazon search and product pages into small summaries for Bare.',
  }).finally(() => { creatingOffscreen = null; });
  await creatingOffscreen;
}

async function parsePage(kind, params) {
  if (globalThis.BareData) {
    try { return await globalThis.BareData.fetchAndParse(kind, params); }
    catch (error) { throw new BridgeError(error?.code ?? 'unavailable'); }
  }
  let result;
  for (let attempt = 0; attempt < 2 && !result; attempt++) {
    try {
      await ensureOffscreen();
      result = await chrome.runtime.sendMessage({ target: 'bare-offscreen', kind, params });
    } catch {
      // A just-created (or just-closed) offscreen page may not be listening yet; retry once.
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
  if (!result?.ok) throw new BridgeError(result?.error ?? 'unavailable');
  return result.data;
}

const cache = new Map();
const inflight = new Map();
const FRESH = { search: 5 * 60_000, product: 2 * 60_000 };
function remember(key, data) {
  cache.delete(key);
  cache.set(key, { data, at: Date.now() });
  if (cache.size > 60) cache.delete(cache.keys().next().value);
}

async function amazonPage(kind, params, priority = 'normal') {
  const key = kind + ':' + JSON.stringify(params);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < FRESH[kind]) return cached.data;
  const existing = inflight.get(key);
  if (existing) {
    if (priority === 'low' || existing.priority === 'normal') return existing.promise;
    // A normal request never inherits a low-priority fast-fail 'busy'; retry normally if it bails.
    return existing.promise.catch(error => {
      if (error instanceof BridgeError && error.code === 'busy') {
        if (inflight.get(key) === existing) inflight.delete(key);
        return amazonPage(kind, params, 'normal');
      }
      throw error;
    });
  }
  const job = (async () => {
    await requireAmazonAccess();
    const retry = await checkBreaker(priority);
    if (priority === 'low') {
      // Prefetches never queue, never take the last burst token, and fail fast without tripping the breaker.
      const bucket = refill('page');
      if (activeLow >= 1 || active >= 2 || waiting.length > 0 || bucket.tokens < 2) throw new BridgeError('busy');
      bucket.tokens -= 1;
    } else {
      await acquire('page');
    }
    return limit(async () => {
      if (!retry) await checkBreaker();
      try {
        const data = await parsePage(kind, params);
        recordResult(null);
        remember(key, data);
        return data;
      } catch (error) {
        recordResult(error.code);
        throw error;
      }
    }, priority === 'low');
  })().finally(() => {
    if (inflight.get(key)?.promise === job) inflight.delete(key);
  });
  inflight.set(key, { promise: job, priority });
  return job;
}

async function suggest(q) {
  await requireAmazonAccess();
  await acquire('suggest');
  const url = 'https://completion.amazon.com/api/2017/suggestions?' +
    new URLSearchParams({ mid: 'ATVPDKIKX0DER', alias: 'aps', prefix: q, limit: '10' });
  let body;
  try {
    const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    body = await response.json();
  } catch { throw new BridgeError('unavailable'); }
  const suggestions = [];
  for (const entry of Array.isArray(body?.suggestions) ? body.suggestions : []) {
    const value = typeof entry?.value === 'string' ? entry.value.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    if (value && !suggestions.includes(value)) suggestions.push(value);
    if (suggestions.length >= 10) break;
  }
  return { q, suggestions };
}

// ---- Cart transfer (amazon.js finishes the job on the cart page) ----------------------------------
async function openAmazonCart(items) {
  // Attach the job before navigating, so even a fast cart page can claim it.
  const tab = await chrome.tabs.create({ url: 'about:blank' });
  const key = jobKey(tab.id);
  try {
    await SESSION.set({ [key]: { items, expires: Date.now() + JOB_LIFETIME } });
    await chrome.tabs.update(tab.id, { url: AMAZON_CART });
    return { opened: true };
  } catch (error) {
    await Promise.allSettled([SESSION.remove(key), chrome.tabs.remove(tab.id)]);
    throw error;
  }
}

async function claimJob(key) {
  if (claiming.has(key)) return null;
  claiming.add(key);
  try {
    const { [key]: job } = await SESSION.get(key);
    if (!job) return null;
    await SESSION.remove(key);
    return job.expires >= Date.now() ? { items: job.items } : null;
  } finally { claiming.delete(key); }
}

// ---- Router ------------------------------------------------------------------------------------
async function handle({ type, payload }) {
  if (type === 'ping') return { ready: true, version: chrome.runtime.getManifest().version };
  if (type === 'suggest') return suggest(query(payload?.q));
  if (type === 'search') {
    const page = payload?.page ?? 1;
    const sort = payload?.sort ?? '';
    const priority = payload?.priority ?? 'normal';
    // rh is Amazon's own refinement string, taken from its filter links (see parse.js), e.g. 'p_123:3271,p_72:2661618011'.
    const rh = payload?.rh ?? '';
    if (!Number.isInteger(page) || page < 1 || page > 20 || !SORTS.includes(sort) || !['normal', 'low'].includes(priority) ||
        typeof rh !== 'string' || rh.length > 1000 || /[\u0000-\u001f\u007f]/.test(rh)) {
      throw new BridgeError('bad-request');
    }
    return amazonPage('search', rh ? { q: query(payload?.q), page, sort, rh } : { q: query(payload?.q), page, sort }, priority);
  }
  if (type === 'product') {
    const priority = payload?.priority ?? 'normal';
    if (typeof payload?.asin !== 'string' || !ASIN.test(payload.asin) || !['normal', 'low'].includes(priority)) {
      throw new BridgeError('bad-request');
    }
    return amazonPage('product', { asin: payload.asin }, priority);
  }
  if (type === 'cart:open') {
    const items = validateItems(payload?.items);
    if (!items) throw new BridgeError('bad-request');
    try { return await openAmazonCart(items); } catch { throw new BridgeError('unavailable'); }
  }
  throw new BridgeError('bad-request');
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === 'bare:request') {
    if (!isBarePage(sender)) return;
    handle(message.request ?? {}).then(
      data => respond({ ok: true, data }),
      error => respond({ ok: false, error: error instanceof BridgeError ? error.code : 'unavailable' }),
    );
    return true;
  }
  if (message?.type === 'bare-cart:claim' && Number.isInteger(sender.tab?.id) && sender.id === chrome.runtime.id) {
    const url = senderUrl(sender);
    if (url?.origin !== 'https://www.amazon.com' || !['/gp/cart/view.html', '/cart', '/cart/'].includes(url.pathname)) return;
    claimJob(jobKey(sender.tab.id)).then(respond, () => respond(null));
    return true;
  }
});

chrome.tabs.onRemoved.addListener(tabId => { SESSION.remove(jobKey(tabId)).catch(() => {}); });
