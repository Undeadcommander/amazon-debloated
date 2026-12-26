import { STORAGE_KEY, MAX_ITEMS, MAX_QUANTITY, MAX_PRODUCTS, emptyState, normalizeState, isAsin, amazonProductUrl, amazonSearchUrl, cartSummary, filterProducts, imageUrl, snapshot, freshen, shell, splitBullet, cleanSearch, cleanProduct, cleanSuggestions, createCache, parseRoute, searchParams, searchHash, SORTS } from './core.js';
import { roll, reflow, reveal, keepPhotos, leave, arrive, tick, bump } from './motion.js';
import { createBridge } from './bridge.js';
import { createStore, FRESH_MS } from './cache.js';

// Three panels that stay put: products on the left (Results or Saved), the chosen product in the middle, the cart on the
// right. The address decides what each shows (see render). On a phone the same three are screens, one at a time.
const $ = selector => document.querySelector(selector);
const main = $('#main'), left = $('#left'), tools = $('#tools'), rows = $('#rows'), mid = $('#mid'), detail = $('#detail'), tray = $('#tray');
const dialog = $('#dialog'), windowEl = $('#window'), popEl = $('#pop'), menu = $('#menu'), toastEl = $('#toast');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`; // symbols: index.html
const box = `<span class="box">${icon('check')}</span>`;
const money = value => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const AMAZON_HOME = 'https://www.amazon.com/';
const CART_URL = 'https://www.amazon.com/gp/cart/view.html';
const external = (href, label, cls = 'button secondary') => `<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
const ERRORS = { // [title, what to do]
  verify: ['Amazon needs a quick check', 'Amazon wants to confirm this browser. Open Amazon once, then come back and try again.'],
  signin: ['Amazon wants you to sign in', 'Sign in on Amazon, then come back and try again.'],
  busy: ['Amazon didn’t answer', 'Open Amazon once (choose Continue shopping if asked), then try again in a minute.'],
  'not-found': ['Not on Amazon anymore', 'This product is no longer on Amazon.'],
  unavailable: ['Couldn’t reach Amazon', 'Check your connection and try again.'],
  permission: ['Bare Bridge needs access', 'Open your browser’s extensions menu, allow Bare Bridge on amazon.com, then try again.'],
};
const errorText = code => { const [title, text] = ERRORS[code] ?? ['Something went wrong', 'Try again.']; return code === 'verify' || code === 'not-found' ? text : `${title}. ${text}`; };

let storageProblem = false;
let state;
try { state = normalizeState(JSON.parse(localStorage.getItem(STORAGE_KEY))); }
catch { state = emptyState(); storageProblem = true; }
let toastTimer, undo = null;
let openingAmazon = false;
let bridgeState = 'unknown';
let showSponsored = false;
let sponsoredFor = '';
let viewItems = new Map();
let lastResults = null; // [result, { q, page, sort, rh }]
let currentProduct = null, zoomLoad, preloadLoad;
let suggest = { items: [], active: -1, seq: 0, timer: 0 };
let syncTimer;
let dialogSeq = 0;

// ---- Where everything is ----
const homeHash = () => location.hash || '#/';
const isWindow = path => ['/settings', '/how', '/privacy', '/diagnostics'].includes(path); // shown in the settings window
const isList = path => path === '/' || path === '/search' || /^\/lists(\/|$)/.test(path);
let baseHash = '#/';     // the address behind the settings window
let previousHash = null; // the address just left, forwards or backwards
// Each step in the browser's history remembers the address one step behind it, so a Back link really goes back when
// that is where it leads, and never past the first page opened in Bare.
if (history.state?.behind === undefined) history.replaceState({ behind: null }, '');
const behind = () => history.state?.behind;
/** Changes the address without adding a step to the history. */
const swapHash = hash => history.replaceState(history.state, '', hash);
/** The same, and shows what is there. */
function replaceHash(hash) {
  const oldURL = location.href;
  swapHash(hash);
  dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }));
}
let leftHash = '#/';     // what the left panel shows: a search, or saved products
let lastSearch = '', lastSaved = '#/'; // where the Results and Saved tabs lead
let cartFrom = '#/';     // where closing the cart leads (phone)
let leftKey = '', leftId = 0, midKey = '', midId = 0, midMine = '';
let fresh = true;        // the left panel is new: the middle shows its first product (on wide screens)
let unplaced = true;     // the left panel is new: its rows still need to scroll to where they were left
const scrolls = new Map(); // left address → how far its rows were scrolled
const SPOT = 'bare-left-v1'; // this tab's search, so reloading a product page keeps the results beside it
try {
  const spot = JSON.parse(sessionStorage.getItem(SPOT));
  if (isList(parseRoute(spot.left).path)) leftHash = spot.left;
  if (parseRoute(spot.search).path === '/search') lastSearch = spot.search;
} catch { /* a new tab, or no storage */ }
const wideScreen = window.matchMedia?.('(min-width: 861px)');
const wide = () => Boolean(wideScreen?.matches);
const lowScreen = window.matchMedia?.('(max-width: 860px) and (max-height: 520px)'); // a phone on its side: the whole panel scrolls
const listScroll = () => lowScreen?.matches ? left : rows;
const screen = () => document.body.dataset.screen;
const keepSpot = () => { try { sessionStorage.setItem(SPOT, JSON.stringify({ left: leftHash, search: lastSearch })); } catch { /* no storage */ } };
const leftRoute = () => parseRoute(leftHash);
const leftParams = () => searchParams(leftRoute().params);
const resultsShown = () => leftRoute().path === '/search' && (wide() || screen() === 'list') && !isWindow(route().path);

const rawBridge = createBridge(window);
const bridgeLog = []; // in memory only: type, duration and result; never queries or ASINs
const bridge = { available: rawBridge.available, async request(type, payload, options) {
  const t0 = Date.now();
  let result = 'ok';
  try { return await rawBridge.request(type, payload, options); }
  catch (error) { result = error.code || 'unavailable'; throw error; }
  finally { bridgeLog.push({ type, ms: Date.now() - t0, result }); if (bridgeLog.length > 20) bridgeLog.shift(); }
} };
const store = createStore(); // persistent stale-while-revalidate layer behind the two in-memory caches
let cacheEpoch = 0;
const searchCache = createCache(30, FRESH_MS);
const productCache = createCache(200, FRESH_MS);
const prefetching = new Map(); // product preloads in flight (preload.js), reused by a visit
const inflight = new Map();
const once = (key, run) => { if (!inflight.has(key)) inflight.set(key, run().finally(() => inflight.delete(key))); return inflight.get(key); };
const fail = code => Object.assign(new Error(code), { code });

const route = () => parseRoute(location.hash);
const savedProduct = id => state.products.find(p => p.id === id);
const saved = id => state.lists.some(l => l.items.includes(id));
const currentList = () => { const { path } = leftRoute(); return state.lists.find(l => path === `/lists/${l.id}`); };
const inCart = id => state.cart.find(c => c.id === id)?.quantity ?? 0;
/** Anything we know about an ASIN: saved snapshot, visible search card, or cached product. */
const lookup = id => {
  const mine = savedProduct(id);
  const known = viewItems.get(id) || productCache.get(id)?.value;
  return mine || (known ? snapshot(known) : isAsin(id) ? snapshot({ ...standIn(shell({ id })), title: '' }) : null);
};
/** Replaces an element's content only when it is different, so open menus, focus and scrolling survive a repaint. */
const shown = new WeakMap();
function put(el, html) {
  if (shown.get(el) === html) return false;
  const active = el.contains(document.activeElement) ? document.activeElement : null, link = active?.getAttribute('href');
  el.innerHTML = html;
  shown.set(el, html);
  const { action, id, delta } = active?.dataset ?? {};
  if (action || link) el.querySelector(action ? `[data-action="${action}"]${id ? `[data-id="${id}"]` : ''}${delta ? `[data-delta="${delta}"]` : ''}` : `a[href="${link}"]:not([tabindex])`)?.focus({ preventScroll: true });
  return true;
}

/** `onUndo` adds an Undo button. The toast moves into an open dialog, where it can still be seen, read out and pressed. */
function toast(message, onUndo) {
  clearTimeout(toastTimer);
  const host = dialog.open ? dialog : windowEl.open ? windowEl : document.body;
  if (toastEl.parentNode !== host) host.append(toastEl);
  toastEl.textContent = message;
  undo = onUndo ?? null;
  if (undo) toastEl.insertAdjacentHTML('beforeend', '<button type="button" data-action="undo">Undo</button>');
  toastEl.classList.add('visible');
  toastTimer = setTimeout(hideToast, undo ? 6000 : 3600);
}
function hideToast() { toastEl.classList.remove('visible'); undo = null; toastEl.querySelector('button')?.remove(); }
const freeToast = host => { if (host.contains(toastEl)) document.body.append(toastEl); }; // before `host` is refilled or closed

const changed = () => dispatchEvent(new Event('bare-change')); // sync.js listens, when sync is on

function persist() {
  changed();
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); storageProblem = false; }
  catch { storageProblem = true; toast('Device storage is unavailable. Changes will last only for this session.'); }
  renderCart();
  markRows();
  markSaved();
}

// ---- Shared pieces ----
function thumb(image, kind = 'card', eager = false) {
  const src = imageUrl(image, kind);
  if (!src) return '<svg class="thumb" aria-hidden="true" viewBox="0 0 300 230"><use href="./products.svg#package"/></svg>';
  const size = { card: 320, thumb: 100 }[kind];
  return `<img class="thumb" src="${src}" width="${size}" height="${size}" alt=""${eager ? '' : ' loading="lazy"'} decoding="async" referrerpolicy="no-referrer">`;
}
const artClass = image => imageUrl(image) ? 'product-art photo' : 'product-art';
const priceText = p => p.price == null ? 'No price' : money(p.price);

function ratingHtml(p, words = '') {
  if (p.rating == null) return '';
  return `<span class="rating" role="img" aria-label="${p.rating} out of 5 stars${p.reviews ? `, ${p.reviews} reviews` : ''}">${icon('star')}<b>${p.rating.toFixed(1)}</b>${p.reviews ? `<span>${compact.format(p.reviews)}${words}</span>` : ''}</span>`;
}

/** One product in the left panel. The title's link covers the whole row; the buttons sit above it. */
function row(p, i, from) { // the first rows load their photos at once; `from`: what a saved one can be removed from
  const image = p.image ?? p.images?.[0] ?? null;
  return `<article class="product"><span class="${artClass(image)}">${thumb(image, 'card', i < 8)}</span><div class="product-text"><a class="product-title" href="#/product/${p.id}" title="${esc(p.title)}">${esc(p.title)}</a><p class="product-meta"><b class="price">${priceText(p)}</b>${ratingHtml(p)}${p.sponsored ? '<span class="ad">Sponsored</span>' : ''}${from ? `<button class="sq drop" data-action="remove-saved" data-id="${p.id}" aria-label="Remove ${esc(p.title)} from ${esc(from)}" title="Remove">${icon('bin')}</button>` : ''}</p></div><button class="add-cart plus" data-action="add-cart" data-id="${p.id}" data-name="${esc(p.title)}" aria-label="Add ${esc(p.title)} to cart">${icon('plus')}<span></span></button></article>`;
}

/** Shows how many of each row's product are in the cart, and which row is open in the middle. */
function markRows() {
  for (const button of rows.querySelectorAll('.add-cart')) {
    const { id, name } = button.dataset, now = inCart(id), before = Number(button.dataset.count ?? 0);
    if (now === before) continue;
    button.dataset.count = now;
    button.classList.toggle('has', now > 0);
    button.setAttribute('aria-label', now ? `Add another to cart, ${now} in cart: ${name}` : `Add ${name} to cart`);
    const number = button.querySelector('span');
    if (now) { if (!before) number.textContent = ''; roll(number, now, now > before); } // back to 0: the old number fades with the button
  }
  const open = midAsin();
  for (const link of rows.querySelectorAll('.product-title')) {
    if (open && link.hash === `#/product/${open}`) link.setAttribute('aria-current', 'true'); else link.removeAttribute('aria-current');
  }
}
const midAsin = () => /^asin:(.+)$/.exec(midKey)?.[1] ?? null;

function markSaved() {
  for (const button of main.querySelectorAll('.save')) {
    const on = saved(button.dataset.id);
    if (on === button.classList.contains('saved')) continue;
    button.classList.toggle('saved', on);
    if (on) bump(button.firstElementChild);
  }
}
/** Scrolls newly shown rows to where the person left them, or to the top. */
function placeRows() {
  if (!unplaced || rows.querySelector('.skeleton')) return;
  unplaced = false;
  listScroll().scrollTop = scrolls.get(leftHash) ?? 0;
}

/** A calm message in place of content: a title, a sentence, and what to do next. */
function message(title, text, actions = '', cls = '') {
  return `<div class="empty ${cls}"><h2>${esc(title)}</h2><p>${esc(text)}</p>${actions ? `<div class="empty-actions">${actions}</div>` : ''}</div>`;
}

function errorBlock(code, openUrl, { small = false } = {}) {
  const [title, text] = ERRORS[code] ?? ['Something went wrong', 'Something went wrong while asking Amazon. Try again.'];
  const visit = ['verify', 'signin', 'busy'].includes(code);
  const actions = `${visit ? external(AMAZON_HOME, 'Open Amazon', 'button') : ''}${code === 'not-found' ? '' : `<button class="button${visit ? ' secondary' : ''}" data-action="retry">Try again</button>`}${external(openUrl, 'Open on Amazon', 'text-button')}`;
  return `<div class="status error${small ? ' small' : ''}" role="alert"><h2>${title}</h2><p>${text}</p><div class="status-actions">${actions}</div></div>`;
}
const setupPrompt = text => `<div class="status small" role="status"><p>${esc(text)}</p><div class="status-actions"><button class="button" data-action="setup">Set up Bare Bridge</button></div></div>`;
const addLink = (cls = 'button secondary') => `<button class="${cls}" data-action="import">Add a product link</button>`;

// ---- Left panel ----
function renderLeft(again, visit) {
  const { path, params } = leftRoute();
  const searching = path === '/search';
  left.classList.toggle('results', searching);
  for (const tab of left.querySelectorAll('[data-tab]')) {
    const results = tab.dataset.tab === 'results';
    tab.setAttribute('href', results ? lastSearch || '#/search' : lastSaved);
    if (results === searching) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
  }
  if (searching) return renderSearch(again, visit);
  leftKey = leftHash;
  leftId++;
  queued = [];
  const q = params.get('q') || '', list = currentList(), field = $('#saved-q');
  if (field.value !== q) field.value = q;
  $('#left-title').textContent = list?.name ?? 'Saved';
  setLeftStatus('');
  const chip = (href, name, on) => `<a class="chip" href="${href}"${on ? ' aria-current="page"' : ''}>${esc(name)}</a>`;
  if (put(tools, `<div class="chips">${chip('#/', 'All', !list)}${state.lists.map(l => chip(`#/lists/${l.id}`, l.name, l === list)).join('')}</div><button class="sq" data-action="list-menu" aria-haspopup="dialog" aria-expanded="false" aria-label="List options">${icon('more')}</button>`)) {
    tools.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  renderSaved();
}

/** `gone`: the row of a product just removed. Taking only it out beats redrawing a long list. */
function renderSaved(gone) {
  const { path, params } = leftRoute(), list = currentList(), q = params.get('q') || '';
  if (path === '/search') return;
  const all = list ? list.items.map(savedProduct).filter(Boolean) : state.products, items = filterProducts(all, { query: q });
  $('#saved-search').hidden = !all.length;
  const html = items.length ? items.map((p, i) => row(p, i, list?.name ?? 'saved')).join('')
    : all.length ? message('Nothing saved matches that.', 'Try another word, or look for it on Amazon.', external(amazonSearchUrl(q), 'Search on Amazon'))
    : state.products.length ? message('Good things go here.', 'Use the bookmark on any product to save it to this list.')
    : `<p class="hint-line wide-only">Products you save show up here.</p>${startMessage('narrow-only')}`;
  if (gone && items[0] && items.length === rows.childElementCount - 1) { gone.remove(); shown.set(rows, html); } else put(rows, html);
  markRows();
}
const startMessage = cls => bridgeState === 'no'
  ? message('Start with one good find.', 'Search Amazon, copy the product link, and add it here. Install Bare Bridge to search Amazon live.', `<button class="button" data-action="setup">Set up Bare Bridge</button>${addLink()}`, cls)
  : message('Start with one good find.', 'Search Amazon above, then add to cart or save what you like. It stays on this device.', addLink(), cls);

// ---- Search ----
const setLeftStatus = text => { const line = $('#left-status'); if (line.textContent !== text) line.textContent = text; };
/** The quiet one-line status under the price. Reserved space, role="status", never takes focus. */
function setSync(text, id, fades) {
  if (id !== midId) return;
  clearTimeout(syncTimer);
  const line = $('#sync');
  if (!line) return;
  line.textContent = text;
  if (fades) syncTimer = setTimeout(() => { line.textContent = ''; }, 4000);
}
const PRICE_WARNING = 'Prices may have changed. Amazon confirms the price at checkout.';
const skeleton = () => '<div class="product skeleton" aria-hidden="true"><span class="product-art"></span><div class="product-text"><p></p><p></p><p></p></div></div>'.repeat(8);

const searchKey = ({ q, page, sort, rh }) => JSON.stringify([q.toLowerCase(), page, sort, rh]);

async function fetchSearch(params, low) {
  const { q, page, sort, rh } = params, epoch = cacheEpoch, key = searchKey(params);
  const result = cleanSearch(await bridge.request('search', { q, page, sort, ...rh && { rh }, ...low && { priority: 'low' } }, low ? { timeout: 1e4 } : {}), q, page, sort, rh);
  if (!result) throw fail('unavailable');
  if (epoch === cacheEpoch) { searchCache.set(key, result); void store.set(`search:${key}`, result); }
  return result;
}

// ---- Filters and the next page's preload: search.js, loaded as a search starts ----
let extras, extrasLoad;
const loadExtras = () => extrasLoad ??= import('./search.js').then(m => {
  extras = m.createSearchExtras({ esc, icon, box, message, searchKey, fetchSearch, searchCache, store, inflight, paint: paintResults, ready: () => bridge.available().then(ok => ok && bridgeState !== 'no'), epoch: () => cacheEpoch, current: () => leftRoute().path === '/search' ? leftParams() : null, here: () => resultsShown() ? leftParams() : null }, lastResults);
}, () => { extrasLoad = null; });

function searchTools({ q, sort, rh }, filters = 0, ready = false) {
  const label = esc(SORTS.find(([value]) => value === sort)[1]);
  put(tools, `<button class="pill filters-toggle" data-action="filters" aria-haspopup="dialog" aria-expanded="false" ${ready ? '' : 'disabled'}>${icon('filter')}<span>Filters${filters ? ` (${filters})` : ''}</span></button><button class="pill" id="sort" data-action="sort" aria-haspopup="dialog" aria-expanded="false" aria-label="Sort: ${label}"><span>${label}</span>${icon('down')}</button>${external(amazonSearchUrl(q, rh), `On Amazon${icon('external')}`, 'pill plain')}`);
  if (pop && !pop.trigger.isConnected) { pop.trigger = tools.querySelector(`[data-action="${pop.trigger.dataset.action}"]`) ?? pop.trigger; pop.trigger.setAttribute('aria-expanded', 'true'); }
}

/** `visit`: the address leads here (again), so results that have gone stale meanwhile are refreshed. */
async function renderSearch(again, visit) {
  const params = leftParams();
  const { q, page, sort, rh } = params;
  const key = searchKey(params), shownKey = `search:${key}`;
  if (leftKey === shownKey && !again && !(visit && q && !searchCache.get(key)?.fresh)) return;
  leftKey = shownKey;
  const id = ++leftId;
  if (sponsoredFor !== q) { sponsoredFor = q; showSponsored = false; }
  $('#saved-search').hidden = true;
  $('#left-title').textContent = q ? `Results for “${q}”` : 'Results';
  setLeftStatus('');
  if (document.activeElement !== $('#search') || again !== true) $('#search').value = q;
  if (bridgeState === 'no') {
    put(tools, '');
    put(rows, message(q ? `Search for “${q}”` : 'Search Amazon', 'Live results need the free Bare Bridge extension. Without it you can still search on Amazon and add product links here.', `<button class="button" data-action="setup">Set up Bare Bridge</button>${external(q ? amazonSearchUrl(q, rh) : AMAZON_HOME, 'Search on Amazon')}${addLink()}`));
    return renderMid();
  }
  if (!q) { put(tools, ''); put(rows, message('What are you looking for?', 'Type a few words above. Results come straight from Amazon, without the noise.')); return renderMid(); }
  void loadExtras();
  let hit = searchCache.get(key);
  if (!hit) {
    searchTools(params, extras?.count(lastResults, params), Boolean(extras) && lastResults?.[1].q === q);
    put(rows, skeleton());
    listScroll().scrollTop = 0;
    setLeftStatus('Searching Amazon…');
    renderMid();
    const old = await store.get(`search:${key}`);
    if (id !== leftId) return;
    hit = searchCache.get(key);
    if (!hit && old) { searchCache.set(key, old.data, old.at); hit = searchCache.get(key); }
  }
  if (hit) paintResults(hit.value, params);
  if (hit?.fresh) return extras?.preloadNext(hit.value, params);
  if (hit) setLeftStatus('Checking for updates…');
  once(`s:${key}`, async () => (await extras?.pending(params)) || fetchSearch(params)).then(result => {
    if (id !== leftId) return;
    if (!hit || JSON.stringify(result) !== JSON.stringify(hit.value)) paintResults(result, params);
    if (hit) setLeftStatus('Updated just now');
    extras?.preloadNext(result, params);
  }, error => {
    if (id !== leftId) return;
    if (error.code === 'no-bridge') { bridgeState = 'no'; render({ again: true }); return; }
    setLeftStatus('');
    queued = [];
    if (hit) { rows.querySelector('.status.error')?.remove(); rows.insertAdjacentHTML('afterbegin', errorBlock(error.code, amazonSearchUrl(q, rh), { small: true })); shown.delete(rows); return; }
    put(rows, errorBlock(error.code, amazonSearchUrl(q, rh)));
    renderMid();
  });
}

function paintResults(result, params) {
  const { q, page, sort, rh } = params;
  viewItems = new Map(result.items.map(i => [i.id, i]));
  for (const item of result.items) { const known = productCache.get(item.id); if (!known || known.value.partial) productCache.set(item.id, { ...shell(item), partial: true }); }
  lastResults = [result, params];
  const items = result.items.filter(i => showSponsored || !i.sponsored);
  const link = p => esc(searchHash(q, p, sort, rh));
  searchTools(params, extras?.count(lastResults, params), Boolean(extras));
  put(rows, `${extras?.notice(result, params) ?? ''}${extras?.chips(result, params) ?? ''}${items.length ? items.map((p, i) => row(p, i)).join('') : extras?.nothing(params) ?? message('Nothing to show here.', 'Try different words, or open this search on Amazon.', external(amazonSearchUrl(q, rh), 'Open on Amazon'))}
    ${page > 1 || result.hasNext ? `<nav class="pager" aria-label="Pages">${page > 1 ? `<a class="button secondary" href="${link(page - 1)}" rel="prev">Previous</a>` : '<span></span>'}<span class="muted">Page ${page}</span>${result.hasNext && page < 20 ? `<a class="button secondary" href="${link(page + 1)}" rel="next">Next</a>` : '<span></span>'}</nav>` : ''}`);
  setLeftStatus(`${items.length} ${items.length === 1 ? 'result' : 'results'}, page ${page}`);
  if (pop?.name === 'filters' && panelFor !== result) extras.redraw(popEl, filterPanel());
  while (queued.length) { // each choice is made on the results of the one before it, so they add up
    const href = extras?.choice(result, params, queued.shift());
    if (href) { location.hash = href; break; }
  }
  renderMid();
  markRows();
  placeRows();
}

let queued = [];     // filters chosen while the results of an earlier choice were still loading, applied in turn
let panelFor = null; // the results the filter panel was drawn for
function filterPanel() {
  panelFor = lastResults[0];
  return extras.panel(panelFor, leftParams(), { sponsored: panelFor.items.filter(i => i.sponsored).length, on: showSponsored });
}
// ---- Autocomplete ----
function closeSuggest() {
  clearTimeout(suggest.timer);
  suggest.seq++; suggest.items = []; suggest.active = -1;
  $('#suggest-list').hidden = true;
  $('#suggest-list').innerHTML = '';
  $('#search').setAttribute('aria-expanded', 'false');
  $('#search').removeAttribute('aria-activedescendant');
}

function queueSuggest(value) {
  const q = value.trim().slice(0, 200);
  clearTimeout(suggest.timer);
  const seq = ++suggest.seq; // the last suggestions stay until new ones arrive, so the list doesn't flicker while typing
  if (!q) return closeSuggest();
  suggest.timer = setTimeout(async () => {
    try {
      const items = cleanSuggestions(await bridge.request('suggest', { q }, { timeout: 5000 }));
      const input = $('#search'), list = $('#suggest-list');
      if (seq !== suggest.seq || input.value.trim() !== q) return;
      if (!items.length) return closeSuggest();
      suggest.items = items; suggest.active = -1;
      input.removeAttribute('aria-activedescendant');
      list.innerHTML = items.map((s, i) => `<li id="suggest-${i}" class="opt" role="option" aria-selected="false" data-index="${i}">${icon('search')}${esc(s)}</li>`).join('');
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
    } catch { if (seq === suggest.seq) closeSuggest(); /* Suggestions are optional. */ }
  }, 90);
}

function moveSuggest(active) {
  suggest.active = active;
  document.querySelectorAll('#suggest-list [role="option"]').forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
  $('#search').setAttribute('aria-activedescendant', `suggest-${active}`);
  $(`#suggest-${active}`)?.scrollIntoView?.({ block: 'nearest' });
}

function runSearch(text) {
  const q = text.trim().slice(0, 200);
  closeSuggest();
  if (!q) return;
  queued = [];
  const hash = searchHash(q);
  if (location.hash === hash) { fresh = unplaced = true; scrolls.delete(hash); render({ nav: true, again: true }); } else location.hash = hash;
}

function chooseSuggestion(index) {
  const text = suggest.items[index];
  if (text == null) return;
  $('#search').value = text;
  runSearch(text);
}

// ---- Product ----
// Variant tiles: variants.js, loaded with the first product that has them.
let variants = null, variantsLoad;
const standIn = p => variants?.standIn(p) ?? p;
function variantsHtml(p) {
  if (!p.variants) return '';
  if (variants) return variants.html(p);
  variantsLoad ??= import('./variants.js').then(m => {
    variants = m.createVariants({ main: detail, esc, product: () => currentProduct });
    const place = detail.querySelector('.variants');
    if (place && currentProduct?.variants) { place.outerHTML = variants.html(currentProduct); variants.refocus(); }
  }, () => variantsLoad = null);
  return '<div class="variants"></div>';
}

const saveButton = p => `<button class="sq save${saved(p.id) ? ' saved' : ''}" data-action="save" data-id="${p.id}" aria-haspopup="dialog" aria-expanded="false" aria-label="Save to a list">${icon('bookmark')}</button>`;
const addButton = (p, label) => `<button class="button accent add-main" data-action="add-cart" data-id="${p.id}"><span>${label}</span><span class="tick" aria-hidden="true">${icon('check')}Added</span></button>`;
const bulletHtml = text => { const m = splitBullet(text); return m ? `<strong>${esc(m[1])}.</strong> ${esc(m[2])}` : esc(text); };

const block = (name, title, html) => `<details class="block" data-fold="${name}"${document.body.classList.contains(`fold-${name}`) ? '' : ' open'}><summary data-action="fold-${name}"><h2>${title}</h2>${icon('down')}</summary>${html}</details>`; // panels.js remembers which are folded
const mineLinks = id => `<p class="mine"><button class="text-button" data-action="edit-product" data-id="${id}">Edit details</button><button class="text-button" data-action="delete-product" data-id="${id}">Remove from saved</button></p>`;

function productHtml(p, status, photo) {
  const mine = savedProduct(p.id), openUrl = amazonProductUrl(p.id);
  const image = p.images[photo] ?? null, loading = status?.loading;
  const statusHtml = !status || status.sync != null || loading ? '' : status.setup ? setupPrompt('Photos, details and live prices need the free Bare Bridge extension. What you saved still works.') : errorBlock(status.error, openUrl, { small: true });
  const note = loading ? 'Getting the latest from Amazon…' : status?.sync ?? (mine && p.buyable === null && p.price != null ? 'Price when saved' : '');
  const facts = [...p.details, ...p.breadcrumbs.length ? [['Category', p.breadcrumbs.join(' › ')]] : [], ['ASIN', p.id]];
  const badge = viewItems.get(p.id)?.badge;
  const seller = [p.availability && `<span class="stock">${esc(p.availability.replace(/\.$/, ''))}.</span>`, p.soldBy && `Sold by ${esc(p.soldBy.replace(/\.$/, ''))}.`, p.shipsFrom && `Ships from ${esc(p.shipsFrom.replace(/\.$/, ''))}.`].filter(Boolean).join(' ');
  return `${statusHtml}<section class="detail"><div class="gallery"><div class="${artClass(image)}" id="gallery-main">${image ? `<button class="zoom-open" aria-label="View larger photo"><img class="thumb" src="${imageUrl(image, 'detail')}" width="600" height="600" alt="${esc(p.title)}" decoding="async" referrerpolicy="no-referrer"></button>` : loading ? '' : thumb(null)}</div>${p.images.length > 1 ? `<div class="thumbs" role="group" aria-label="Photos">${p.images.map((img, i) => `<button class="thumb-btn" data-action="gallery" data-index="${i}" aria-label="Photo ${i + 1} of ${p.images.length}" aria-pressed="${i === photo}">${thumb(img, 'thumb')}</button>`).join('')}</div>` : ''}</div>
  <div class="detail-info"><button class="sq full-toggle wide-only" data-action="full" aria-label="Full screen" title="Full screen">${icon('expand')}</button>${p.brand || badge ? `<p class="product-brand">${esc(p.brand)}${badge ? `<span class="badge">${esc(badge)}</span>` : ''}</p>` : ''}<h1>${esc(p.title)}</h1>${ratingHtml(p, ' reviews')}
  <div class="price-row"><p class="price big">${loading && p.price == null ? '' : priceText(p)}</p><p class="under">${p.listPrice > p.price && p.price != null ? `<s class="list-price">${money(p.listPrice)}</s>` : ''}<span id="sync" role="status">${esc(note)}</span></p>${p.coupon ? `<span class="coupon">${esc(p.coupon)}</span>` : ''}</div>
  <div class="detail-actions">${addButton(p, 'Add to cart')}${saveButton(p)}</div>
  ${p.returns ? `<p class="note returns">${icon('warn')}<span><strong>${esc(p.returns.title)}</strong>${esc(p.returns.note)}</span></p>` : ''}
  ${variantsHtml(p)}${p.buyable === false ? '<p class="note hint">Amazon may ask you to choose an option or seller on Amazon before this can be added to a cart.</p>' : ''}
  ${mine?.note ? `<p class="note user-note"><strong>Your note</strong>${esc(mine.note)}</p>` : ''}
  <p class="seller">${seller} ${external(openUrl, 'View on Amazon', 'text-button')}</p>
  ${mine ? mineLinks(p.id) : ''}</div></section>
  <section class="detail-more">${p.bullets.length ? block('about', 'About this item', `<ul class="bullets">${p.bullets.map(b => `<li>${bulletHtml(b)}</li>`).join('')}</ul>`) : loading ? block('about', 'About this item', '<div class="bullets waiting" aria-hidden="true"><p></p><p></p><p></p><p></p></div>') : ''}
  ${block('specs', 'Details', `<dl class="specs">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`)}</section>`;
}

/** What the product page shows of the person's own copy: a change to it repaints the page. */
const mineShown = id => { const mine = savedProduct(id); return mine ? JSON.stringify([mine.title, mine.price, mine.note]) : ''; };

function paintProduct(p, status) {
  midMine = mineShown(p.id);
  const same = currentProduct?.id === p.id && detail.dataset.shows === 'product';
  currentProduct = p;
  if (p.images.length) zoomLoad ??= import('./zoom.js').then(m => m.createZoom({ main: detail, dialog, openDialog, product: () => currentProduct, pick: button => ACTIONS.gallery(button) }), () => zoomLoad = null);
  const active = document.activeElement;
  const moved = detail.contains(active) && active.dataset.action ? `[data-action="${active.dataset.action}"]${active.dataset.index ? `[data-index="${active.dataset.index}"]` : ''}` : '';
  const photo = same ? Number(detail.querySelector('.thumb-btn[aria-pressed="true"]')?.dataset.index ?? 0) : 0; // a refresh keeps the photo being looked at
  detail.dataset.shows = 'product';
  keepPhotos(detail, () => detail.innerHTML = productHtml(p, status, p.images[photo] ? photo : 0));
  put($('#buy'), `${saveButton(p)}${addButton(p, p.price == null ? 'Add to cart' : `Add to cart, ${money(p.price)}`)}`);
  if (pop && !pop.trigger.isConnected && pop.trigger.dataset.action === 'save') { pop.trigger = (wide() ? detail : $('#buy')).querySelector('.save'); pop.trigger.setAttribute('aria-expanded', 'true'); }
  if (moved) detail.querySelector(moved)?.focus({ preventScroll: true });
  variants?.refocus(active);
  if (route().path.startsWith('/product/')) document.title = `${p.title} — Bare`;
}

async function renderProduct(asin) {
  const id = ++midId;
  const mine = savedProduct(asin);
  const setup = !mine && { setup: true };
  let hit = productCache.get(asin);
  const known0 = () => standIn(hit?.value ?? { ...shell(mine || { id: asin }), partial: true });
  if (!hit || hit.value.partial) {
    paintProduct(known0(), bridgeState === 'no' ? setup : { loading: true });
    const old = await store.get(`product:${asin}`);
    if (id !== midId) return;
    if (old) { productCache.set(asin, old.data, old.at); hit = productCache.get(asin); }
  }
  const full = Boolean(hit) && !hit.value.partial;
  const known = hit?.value;
  if (full) paintProduct(known, hit.fresh ? null : { sync: bridgeState === 'no' ? PRICE_WARNING : 'Checking for updates…' });
  if (bridgeState === 'no' || (full && hit.fresh)) return;
  once(`p:${asin}`, () => loadProduct(asin)).then(product => {
    refreshSaved(product); // even after moving on
    if (id !== midId) return;
    if (!full || JSON.stringify(product) !== JSON.stringify(known)) paintProduct(product, null);
    if (full) setSync('Updated just now', id, true);
  }, error => {
    if (id !== midId) return;
    if (error.code === 'no-bridge') { bridgeState = 'no'; if (full) setSync(PRICE_WARNING, id); else paintProduct(known0(), setup); return; }
    if (full) setSync(PRICE_WARNING, id); else paintProduct(known0(), { error: error.code });
  });
}

async function fetchProduct(asin, low = false) {
  const epoch = cacheEpoch;
  const product = cleanProduct(await bridge.request('product', low ? { asin, priority: 'low' } : { asin }, low ? { timeout: 8000 } : undefined), asin);
  if (!product) throw fail('unavailable');
  if (epoch === cacheEpoch) {
    productCache.set(asin, product);
    void store.set(`product:${asin}`, product);
  }
  return product;
}

/** A page visit reuses a prefetch that is still in flight; if the prefetch failed it asks normally. */
async function loadProduct(asin) { return (await prefetching.get(asin)) || fetchProduct(asin); }

// Loaded with the bridge.
const preload = () => preloadLoad ??= import('./preload.js').then(m => m.createPreloader({ fetchProduct, productCache, store, inflight, prefetching, rows, detail, shown: resultsShown, ready: () => bridgeState === 'yes', search: () => extras }), () => preloadLoad = null);

function refreshSaved(product) {
  const mine = savedProduct(product.id);
  if (!mine) return;
  const next = freshen(mine, product);
  if (JSON.stringify(next) === JSON.stringify(mine)) return;
  Object.assign(mine, next);
  persist();
  renderSaved();
}

// ---- Middle panel: the product in the address, or on wide screens the first one of a list just opened ----
function midWant() {
  const { path } = parseRoute(baseHash);
  const asin = path.match(/^\/product\/([A-Za-z0-9]{10})$/)?.[1]?.toUpperCase();
  if (asin) return `asin:${asin}`;
  if (path !== '/cart' && !isList(path)) return 'missing';
  if (!wide()) return null;
  if (rows.querySelector('.skeleton')) return 'loading';
  const ids = [...rows.querySelectorAll('.add-cart')].map(b => b.dataset.id);
  const now = midAsin();
  if (now && !fresh && (ids.includes(now) || path === '/cart')) return midKey;
  if (ids.length) return `asin:${ids.find(id => !fresh && id === document.activeElement?.dataset.id) ?? ids[0]}`; // the row next to one just removed has focus
  if (now && !fresh && (savedProduct(now) || leftRoute().path === '/search')) return midKey; // a filter hid it, nothing more
  return leftRoute().path !== '/search' && !state.products.length ? `start:${bridgeState}` : 'quiet';
}

function renderMid(again = false, visit = false) {
  const want = midWant();
  if (!want) { fresh = false; if (again) { midKey = ''; midId++; detail.innerHTML = ''; detail.dataset.shows = ''; put($('#buy'), ''); } return; }
  if (want !== 'loading') fresh = false;
  if (want === midKey && !again && !(visit && midAsin() && !productCache.get(midAsin())?.fresh) && !(midAsin() && midMine !== mineShown(midAsin()))) return; // a visit refreshes a stale page
  const moved = want !== midKey;
  const inPlace = variants?.arrived(want.replace('asin:', '#/product/')); // a tile was chosen: stay where you are
  midKey = want;
  if (moved) markRows();
  clearTimeout(syncTimer);
  if (moved && pop?.name === 'save') closePop();
  if (moved && !inPlace) mid.scrollTop = detail.scrollTop = 0;
  if (midAsin()) {
    void renderProduct(midAsin());
    return;
  }
  midId++;
  currentProduct = null;
  detail.dataset.shows = '';
  put($('#buy'), '');
  detail.innerHTML = want === 'loading' ? '<div class="detail waiting" aria-hidden="true"><div class="product-art"></div><div class="detail-info"><p></p><p></p><p class="tall"></p><p class="tall"></p></div></div>'
    : want === 'missing' ? message('This page has moved on.', 'The product or list may have been removed from this device.', '<a class="button" href="#/">Back to browsing</a>')
    : want === 'quiet' ? '<p class="hint-line">The product you pick shows up here.</p>' : startMessage();
}

// ---- Cart ----
const cartLines = () => state.cart.filter(c => savedProduct(c.id));
let cartPainted = false; // the first paint doesn't move

function lineHtml(p) {
  const title = esc(p.title);
  return `<a class="${artClass(p.image)}" href="#/product/${p.id}" tabindex="-1" aria-hidden="true">${thumb(p.image, 'card', true)}</a><a class="cart-name" href="#/product/${p.id}">${title}</a><div class="quantity" role="group" aria-label="Quantity for ${title}"><button data-action="quantity" data-id="${p.id}" data-delta="-1">${icon('minus')}</button><span aria-live="polite"></span><button data-action="quantity" data-id="${p.id}" data-delta="1" aria-label="Increase quantity of ${title}">${icon('plus')}</button></div><b class="price"></b>`;
}

function renderCart() {
  const list = $('#cart-list');
  const added = cartPainted ? reflow(list, paintCart) : paintCart();
  if (added && cartPainted && wide()) reveal(added);
  cartPainted = true;
}
/** → the line that was added last, if any. */
function paintCart() {
  let added = null;
  const list = $('#cart-list'), lines = cartLines(), summary = cartSummary(lines, state.products), wanted = new Set(lines.map(l => l.id));
  const items = [...list.querySelectorAll('.cart-item:not([data-leaving])')].filter(el => wanted.has(el.dataset.id) || leave(el));
  lines.forEach(({ id, quantity }, i) => {
    const p = savedProduct(id), at = items.findIndex(el => el.dataset.id === id), isNew = at < 0;
    const el = isNew ? Object.assign(document.createElement('article'), { className: 'cart-item' }) : items.splice(at, 1)[0];
    if (at !== i) list.insertBefore(el, items[i] ?? null);
    items.splice(i, 0, el);
    if (isNew) { el.dataset.id = id; el.setAttribute('role', 'listitem'); }
    put(el, lineHtml(p));
    const up = quantity > (el.dataset.quantity ?? quantity);
    el.dataset.quantity = quantity;
    roll(el.querySelector('.quantity span'), quantity, up);
    roll(el.querySelector('.price'), p.price == null ? 'No price' : money(p.price * quantity), up);
    const [less, more] = el.querySelectorAll('.quantity button');
    less.setAttribute('aria-label', quantity > 1 ? `Decrease quantity of ${p.title}` : `Remove ${p.title} from cart`);
    more.disabled = quantity >= MAX_QUANTITY;
    if (isNew) added = el;
  });
  const note = list.querySelector('.cart-empty');
  if (!lines.length && !note) list.insertAdjacentHTML('beforeend', '<p class="cart-empty muted">Add something and it shows up here.</p>');
  if (lines.length) note?.remove();
  const word = summary.count === 1 ? 'item' : 'items', total = money(summary.total / 100);
  const grew = summary.count >= Number($('#cart-count').textContent);
  $('#cart-items').textContent = `${summary.count} ${word}`;
  roll($('#cart-count'), summary.count, grew);
  roll($('#rail-count'), summary.count, grew);
  $('#cart-word').textContent = word;
  roll($('#cart-sum'), lines.length ? total : '', grew);
  const away = bridgeState === 'no', out = summary.unknown, empty = !$('#cart-pay').firstChild;
  put($('#cart-pay'), !lines.length ? '' : `<p class="summary-total"><span>${out ? 'Known total' : 'Total when saved'}</span><b></b></p>
    ${out ? `<p class="muted">${out} ${out === 1 ? 'item has' : 'items have'} no saved price and ${out === 1 ? 'isn’t' : 'aren’t'} in this total.</p>` : ''}
    <button class="button" data-action="transfer-amazon" aria-describedby="amazon-transfer-note">${away ? 'Set up Amazon transfer' : `Continue to Amazon${icon('external')}`}</button>
    <p class="muted" id="amazon-transfer-note">${away ? 'Sending your cart needs the free Bare Bridge extension, on a computer.' : 'Amazon confirms the final prices.'}</p>
    <div class="summary-links"><a class="opt" href="${CART_URL}" target="_blank" rel="noopener noreferrer">${icon('bag')}Open Amazon cart</a><button class="opt" data-action="data:share-cart">${icon('phone')}Send to another device</button></div>`);
  if (empty && lines.length && cartPainted) arrive($('#cart-pay'));
  if (lines.length) { roll($('#cart-pay .summary-total b'), total, grew); $('[data-action="transfer-amazon"]').disabled = openingAmazon; }
  return added;
}

function setQuantity(id, quantity) {
  const at = state.cart.findIndex(c => c.id === id);
  if (at < 0) return;
  if (quantity > 0) { state.cart[at].quantity = Math.min(MAX_QUANTITY, quantity); return persist(); }
  const [line] = state.cart.splice(at, 1);
  const buttons = [...tray.querySelectorAll('.cart-item:not([data-leaving]) [data-delta="-1"]')], here = buttons.findIndex(b => b.dataset.id === id);
  persist();
  (buttons[here + 1] ?? buttons[here - 1] ?? tray).focus({ preventScroll: true });
  if (!storageProblem) toast('Removed from your cart.', () => {
    if (!savedProduct(id) || inCart(id) || state.cart.length >= MAX_ITEMS) return;
    state.cart.splice(at, 0, line);
    persist();
    if (wide() || screen() === 'cart') tray.querySelector(`.cart-item:not([data-leaving]) [data-delta="1"][data-id="${id}"]`)?.focus({ preventScroll: true });
  });
}

async function transferToAmazon() {
  if (openingAmazon) return;
  const items = cartLines().map(({ id, quantity }) => ({ id, quantity }));
  if (!items.length) return;
  openingAmazon = true;
  renderCart();
  try {
    await bridge.request('cart:open', { items });
    toast('Check the Amazon tab for your transfer.');
  } catch (error) {
    if (error.code === 'no-bridge') { bridgeState = 'no'; showSetup(); }
    else toast(errorText(error.code));
  } finally {
    openingAmazon = false;
    renderCart();
  }
}

// ---- Parts loaded on first use ----
const LOAD_FAILED = 'Couldn’t load this part of Bare. Check your connection and try again.';
const showSetup = () => {
  const hash = location.hash, dseq = dialogSeq;
  return import('./guide.js').then(m => { if (hash === location.hash && dseq === dialogSeq) openDialog(...m.setup(icon, navigator.userAgent)); }, () => toast(LOAD_FAILED));
};

// Your data, backups, cart links and sync live in data.js (actions named "data:…").
let dataTools, dataLoad;
function withData(run) {
  if (dataTools) return run(dataTools); // synchronous once loaded, so clicks keep their user activation
  dataLoad ??= import('./data.js').then(m => dataTools = m.createDataTools({
    get state() { return state; }, set state(next) { state = next; storageProblem = false; renderCart(); changed(); }, get storageProblem() { return storageProblem; },
    render, put, toast, openDialog, dialog, menu, route, replaceHash, clearCache, startOver, productById: savedProduct, esc, icon, box, thumb, priceText, artClass,
  }), () => { dataLoad = null; toast(LOAD_FAILED); });
  return dataLoad.then(tools => tools && run(tools));
}

// The settings window (Your data, How it works, Privacy, Diagnostics) lives in settings.js.
let settings, settingsLoad;
function withSettings(run) {
  if (settings) return run(settings);
  settingsLoad ??= import('./settings.js').then(m => settings = m.createSettings({ el: windowEl, esc, icon, put, arrive, replaceHash, withData, rawBridge, bridgeLog, store }), () => { settingsLoad = null; toast(LOAD_FAILED); closeWindow(); });
  return settingsLoad.then(it => it && run(it));
}

// The product and list name forms live in forms.js.
let forms, formsLoad, formSeq = 0;
const loadForms = () => formsLoad ??= import('./forms.js').then(m => forms = m.createForms({
  get state() { return state; }, get storageProblem() { return storageProblem; }, get undo() { return undo; }, get leftHash() { return leftHash; },
  savedProduct, lookup, ensureSaved, persist, openDialog, dialog, render, route, isList, renderSaved, renderMid, left, rows, mid, toast, esc, icon, location,
}), () => { formsLoad = null; toast(LOAD_FAILED); });
function withForm(run) {
  if (forms) return run(forms);
  const hash = location.hash, dseq = dialogSeq, fseq = ++formSeq;
  void loadForms().then(f => { if (f && hash === location.hash && dseq === dialogSeq && fseq === formSeq) run(f); });
}

async function clearCache() {
  cacheEpoch++;
  searchCache.clear(); productCache.clear(); variants?.forget();
  try { sessionStorage.removeItem(SPOT); } catch { /* no storage */ }
  await store.clear();
}

/** Everything was deleted: nothing of it stays on screen, in memory or in the address. */
function startOver() {
  void clearCache();
  dialog.close();
  lastSearch = $('#search').value = ''; lastSaved = '#/'; fresh = unplaced = true;
  swapHash('#/');
  render({ nav: true });
}

// ---- Rendering ----
/**
 * Brings all three panels in line with the address and the saved data.
 * `nav`: the address changed (or a search was repeated), so scrolling and focus follow it. `again`: ask for a search again.
 * Without either it only repaints what the data changed.
 */
function render({ nav = false, again = false, focus = nav } = {}) {
  const { path } = route();
  const over = isWindow(path) || path === '/import';
  if (!over) baseHash = homeHash();
  const base = parseRoute(baseHash);
  const was = screen();
  if (isList(base.path)) {
    if (leftHash !== baseHash) {
      if (!unplaced) scrolls.set(leftHash, listScroll().scrollTop);
      leftHash = baseHash;
      if (base.path === '/search' && leftHash !== lastSearch) scrolls.delete(leftHash); // a new search starts at the top
      fresh = unplaced = true;
    }
    if (base.path === '/search') { if (searchParams(base.params).q) lastSearch = leftHash; } else lastSaved = leftHash;
    keepSpot();
  }
  const now = base.path === '/cart' ? 'cart' : isList(base.path) ? 'list' : 'product';
  if (now === 'cart' && was !== 'cart') cartFrom = /^#\/(product\/|search|lists|\?|$)/.test(behind() ?? '') ? behind() : leftHash;
  if (now !== was) document.body.dataset.from = was ?? '';
  document.body.dataset.screen = now;
  const searching = leftRoute().path === '/search', q = searching ? leftParams().q : '';
  $('#back').href = leftHash;
  $('#back span').textContent = searching ? 'Results' : 'Saved';
  $('#close-cart').href = cartFrom;
  renderLeft(again, nav && !over && isList(base.path));
  placeRows();
  renderMid(!nav, nav && !over && now === 'product');
  const title = now === 'cart' ? 'Your cart' : now === 'product' ? currentProduct?.title ?? 'Nothing here' : searching ? (q ? `${q} — search` : 'Search') : currentList()?.name ?? 'Amazon, simplified';
  document.title = `${title} — Bare`;
  renderCart();
  markRows();
  markSaved();
  if (over) {
    if (path === '/import') void withData(d => { if (route().path === path) d.render(path); });
    else void withSettings(s => { if (route().path === path) s.show(path, route().params); });
  } else if (windowEl.open) windowEl.close();
  if (focus && !over && !pop) focusPanel(was, now);
}

/** After a move, keyboard focus goes to the panel that changed; a row that was just opened keeps it on wide screens. */
function focusPanel(was, now) {
  const active = document.activeElement;
  if (variants?.placed()) return;
  if (isWindow(parseRoute(previousHash).path) && active !== document.body && !windowEl.contains(active)) return; // leaving the settings window: back to where it was opened
  if (wide() && left.contains(active)) return;
  const row = now === 'list' && was === 'product' && [...rows.querySelectorAll('.product-title')].find(a => a.hash === previousHash);
  (row || { list: left, product: mid, cart: tray }[now]).focus({ preventScroll: true });
}

function closeWindow() {
  if (!isWindow(route().path)) return;
  if (behind() === baseHash) history.back(); else replaceHash(baseHash);
}

function openDialog(title, body) {
  dialogSeq++;
  closePop();
  freeToast(dialog);
  dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${esc(title)}</h2><button class="sq" data-action="close-dialog" aria-label="Close dialog">${icon('close')}</button></div>${body}`;
  if (!dialog.open) dialog.showModal();
  const field = dialog.querySelector('input:not([readonly], [type="hidden"])');
  if (field) field.focus();
}

// ---- Popovers: one at a time, under their button on wide screens and up from the bottom edge on phones ----
let pop = null; // { el, trigger, name }
function openPop(name, trigger, html, label) {
  const el = html == null ? menu : popEl;
  closePop();
  if (html != null) { el.className = `pop sheet pop-${name}`; el.innerHTML = html; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', label); }
  pop = { el, trigger, name };
  trigger.setAttribute('aria-expanded', 'true');
  void el.offsetWidth; // so it opens from its closed state
  placePop();
  el.removeAttribute('inert');
  el.classList.add('show');
  $('#scrim').classList.add('show'); // phones only: a tap beside it closes it and nothing else
  const all = stops();
  const first = all.find(stop => stop.getAttribute('aria-current') === 'true') ?? all.find(stop => stop.closest('.sheet-body')) ?? all[0];
  first?.focus({ preventScroll: true });
  const list = first?.closest('.filter-scroll');
  if (list) list.scrollTop += Math.max(0, first.getBoundingClientRect().bottom + 40 - list.getBoundingClientRect().bottom);
}
/** Everything in the open popover the keyboard can reach. */
const stops = () => [...pop.el.querySelectorAll('button:not(:disabled), a[href], input, summary')].filter(el => {
  const closed = '[hidden], details:not([open])', around = el.closest(closed);
  return !(el.matches('summary') && around === el.parentElement ? around.parentElement.closest(closed) : around);
});
function placePop() {
  if (pop?.el !== popEl) return;
  const { style } = popEl;
  style.left = style.top = '';
  if (!wide()) return;
  const at = pop.trigger.getBoundingClientRect();
  style.setProperty('--room', `${Math.max(360, innerHeight - at.bottom - 20)}px`); // the filters fit under their button
  const w = popEl.offsetWidth, h = popEl.offsetHeight, edge = 12;
  const under = at.bottom + 8, over = at.top - 8 - h;
  style.left = `${Math.max(edge, Math.min(pop.name === 'filters' || pop.name === 'sort' ? at.left : at.right - w, innerWidth - w - edge))}px`;
  style.top = `${under + h <= innerHeight - edge ? under : over >= edge ? over : Math.max(edge, innerHeight - edge - h)}px`;
}
function closePop(focus = false) {
  if (!pop) return;
  const { el, trigger } = pop;
  pop = null;
  el.classList.remove('show');
  el.setAttribute('inert', '');
  $('#scrim').classList.remove('show');
  trigger.setAttribute('aria-expanded', 'false');
  if (focus) trigger.focus({ preventScroll: true });
}
const sheet = (title, body) => `<div class="sheet-head"><h2>${title}</h2><button class="sq" data-action="close-pop" aria-label="Close">${icon('close')}</button></div><div class="sheet-body">${body}</div>`;
const item = (action, name, text, id = '') => `<button class="menu-item" data-action="${action}"${id && ` data-id="${id}"`}>${icon(name)}<span>${text}</span></button>`;
const POPS = {
  menu(trigger) {
    openPop('menu', trigger);
    if (!$('#account-menu').hidden) void withData(d => d.act('data:account')); // signed in: ask how sync is doing
  },
  filters: trigger => openPop('filters', trigger, filterPanel(), 'Filters'),
  sort(trigger) {
    const { q, sort, rh } = leftParams();
    openPop('sort', trigger, sheet('Sort by', SORTS.map(([value, label]) => `<a class="opt radio" href="${esc(searchHash(q, 1, value, rh))}" data-sort="${value}" aria-current="${value === sort}">${box}${esc(label)}</a>`).join('')), 'Sort by');
  },
  'list-menu'(trigger) {
    const list = currentList();
    openPop('lists', trigger, sheet('Lists', item('import', 'link', 'Add a product by link') + item('new-list', 'plus', 'New list') + (list ? `<div class="sep"></div>${item('rename-list', 'edit', `Rename ${esc(list.name)}`, list.id) + item('delete-list', 'bin', `Remove ${esc(list.name)}`, list.id)}` : '')), 'List options');
  },
  save(trigger) {
    const { id } = trigger.dataset, p = lookup(id);
    if (p) openPop('save', trigger, `${sheet('Save to a list', state.lists.map(l => `<button class="opt list-choice" data-action="toggle-list" data-id="${id}" data-list="${l.id}" aria-pressed="${l.items.includes(id)}">${box}<span>${esc(l.name)}</span></button>`).join(''))}<button class="menu-item" data-action="new-list" data-product="${id}">${icon('plus')}New list</button>`, 'Save to a list');
  },
};

/** Keeps a snapshot of anything the user acts on, so lists and cart work offline. */
function ensureSaved(id) {
  if (savedProduct(id)) return true;
  const p = lookup(id);
  if (!p) return false;
  if (state.products.length >= MAX_PRODUCTS) { toast('This device already has 1,000 products. Remove a product before saving another.'); return false; }
  state.products.unshift(snapshot(p));
  return true;
}
/** After `id` was saved: Saved shows it, and its page gains the Edit and Remove links without being redrawn. */
function savedChanged(id) {
  renderSaved();
  if (midAsin() !== id || detail.querySelector('.mine')) return;
  detail.querySelector('.detail-info').insertAdjacentHTML('beforeend', mineLinks(id));
  midMine = mineShown(id);
}

const ACTIONS = {
  skip: () => main.focus(),
  undo() { const run = undo; hideToast(); run?.(); },
  'close-dialog': () => dialog.close(),
  'close-window': () => windowEl.close(),
  'close-pop': () => closePop(true),
  setup: () => showSetup(),
  retry: () => render({ again: true, focus: false }),
  'toggle-sponsored'(button) {
    showSponsored = !showSponsored;
    button.setAttribute('aria-checked', String(showSponsored));
    if (lastResults && searchKey(lastResults[1]) === searchKey(leftParams())) paintResults(...lastResults); // else the ones on the way follow it
  },
  'variant-more': button => variants?.more(button),
  gallery(button) {
    const image = currentProduct?.images[Number(button.dataset.index)], big = $('#gallery-main img');
    if (!image || !big) return;
    const src = imageUrl(image, 'detail');
    detail.querySelectorAll('.thumb-btn').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
    const next = new Image(), was = big.getAttribute('src');
    const show = () => { if (button.isConnected && button.getAttribute('aria-pressed') === 'true' && big.getAttribute('src') === was && !detail.querySelector('.variant-tile:hover')) big.src = src; }; // unless another photo took its place meanwhile
    next.referrerPolicy = 'no-referrer';
    next.src = src;
    if (next.decode) next.decode().then(show, show); else show(); // the photo before it stays until this one can be drawn
  },
  'clear-cache': () => void clearCache().then(() => { if (route().path === '/diagnostics') withSettings(s => s.show('/diagnostics')); toast('Cached Amazon data cleared.'); }),
  'add-cart'(button, id) {
    const entry = state.cart.find(c => c.id === id);
    if (!entry && state.cart.length >= MAX_ITEMS) return toast(`Your cart can hold up to ${MAX_ITEMS} different products.`);
    if (entry?.quantity >= MAX_QUANTITY) return toast(`Maximum quantity is ${MAX_QUANTITY}.`);
    const isNew = !savedProduct(id);
    if (!ensureSaved(id)) return;
    if (entry) entry.quantity++; else state.cart.push({ id, quantity: 1 });
    persist();
    if (button.classList.contains('add-main')) tick(button);
    if (isNew) savedChanged(id);
    if (!storageProblem) toast('Added to your cart.');
  },
  'toggle-list'(button, id) {
    const list = state.lists.find(l => l.id === button.dataset.list);
    if (!list) return;
    const isNew = !savedProduct(id), on = !list.items.includes(id);
    if (on && !ensureSaved(id)) return;
    list.items = on ? [...list.items, id] : list.items.filter(x => x !== id);
    button.setAttribute('aria-pressed', String(on));
    persist();
    if (isNew) savedChanged(id); else renderSaved();
  },
  'remove-saved'(button, id, event) {
    const list = currentList()?.id;
    if (event.detail < 2) void loadForms().then(f => f?.removeSaved(id, list)); // the second click of a double-click lands on the next row
  },
  quantity: (button, id) => setQuantity(id, inCart(id) + Number(button.dataset.delta)),
  'transfer-amazon'() { if (bridgeState === 'no') showSetup(); else void transferToAmazon(); },
};

const newTab = event => event.ctrlKey || event.metaKey || event.shiftKey; // the link opens elsewhere

document.addEventListener('click', event => {
  const { target } = event;
  const option = target.closest('#suggest-list [role="option"]');
  if (option) return chooseSuggestion(Number(option.dataset.index));
  const button = target.closest('[data-action]');
  const opened = pop;
  if (button && !button.disabled && POPS[button.dataset.action]) {
    if (opened?.trigger === button) return closePop(true);
    return POPS[button.dataset.action](button);
  }
  if (opened) {
    // A filter shows its new state at once; Amazon's answer then redraws the panel.
    const filter = target.closest('.filter-option');
    if (filter && !newTab(event)) {
      const on = filter.getAttribute('aria-current') !== 'true';
      if (!filter.classList.contains('check')) filter.closest('.filter').querySelectorAll('.filter-option').forEach(o => o.setAttribute('aria-current', 'false'));
      filter.setAttribute('aria-current', String(on));
      if (rows.querySelector('.skeleton')) { event.preventDefault(); queued.push(filter.dataset.key); }
    } else if (target.closest('[data-key="clear"]')) queued = [];
    else if (!opened.el.contains(target)) closePop();
    else if (target.closest('.menu-item, .opt[data-sort]')) closePop(true); // a dialog that opens next returns focus to the button
  }
  if (!button || button.disabled) return;
  const { action, id } = button.dataset;
  if (action === 'back') { // a Back link really goes back when that is where it leads
    if (behind() !== button.getAttribute('href') || newTab(event)) return;
    event.preventDefault();
    return history.back();
  }
  if (action === 'skip') event.preventDefault();
  if (action.startsWith('data:')) void withData(d => d.act(action));
  else if (/^import$|^(new|rename|edit|(confirm-)?delete)-(list|product)$/.test(action)) withForm(f => f.act(action, id, button)); // forms.js
  else ACTIONS[action]?.(button, id, event);
});
// On a wide screen, choosing the product already in the middle changes nothing (and adds no step to Back).
rows.addEventListener('click', event => {
  const link = event.target.closest('.product-title');
  if (link && wide() && link.hash === `#/product/${midAsin()}` && !newTab(event)) event.preventDefault();
});

document.addEventListener('input', event => {
  if (event.target.id === 'search' && bridgeState === 'yes') queueSuggest(event.target.value);
  if (event.target.id !== 'saved-q') return;
  const q = event.target.value, { path } = leftRoute();
  leftHash = lastSaved = `#${path}${q ? `?${new URLSearchParams({ q })}` : ''}`;
  if (isList(route().path)) { baseHash = leftHash; swapHash(leftHash); }
  keepSpot();
  $('#back').href = left.querySelector('[data-tab="saved"]').href = leftHash;
  renderSaved();
  listScroll().scrollTop = 0;
  if (!midAsin()) renderMid();
});

document.addEventListener('submit', event => {
  const form = event.target;
  if (!['search-form', 'import-form', 'list-form'].includes(form.id)) return;
  event.preventDefault();
  if (form.id === 'search-form') runSearch(form.elements.q.value);
  else withForm(f => f.submit(form)); // the product and list name forms
});

document.addEventListener('change', event => { if (event.target.id === 'restore-file') void withData(d => d.chooseBackup(event.target)); });

const outside = (event, el) => { const box = el.getBoundingClientRect(); return event.target === el && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom); };
for (const el of [dialog, windowEl]) {
  el.addEventListener('close', () => freeToast(el));
  let pressed = false; // outside: a text selection dragged out of the dialog is no reason to close it
  el.addEventListener('mousedown', event => { pressed = outside(event, el); });
  el.addEventListener('click', event => { if (pressed && outside(event, el)) el.close(); });
}
dialog.addEventListener('close', () => {
  if (dialog.open) return; // already showing something else
  dialogSeq++;
  if (route().path === '/import') { swapHash(baseHash); render(); } // a cart link that was closed leaves the address
});
windowEl.addEventListener('close', closeWindow);
document.addEventListener('mousedown', event => { if (event.target.closest('#suggest-list')) event.preventDefault(); });
document.addEventListener('focusout', event => { if (event.target.id === 'search') closeSuggest(); });

document.addEventListener('keydown', event => {
  const { key, target } = event;
  if (pop && !dialog.open) {
    const all = stops();
    const at = all.indexOf(document.activeElement);
    if (key === 'Escape') { event.preventDefault(); return closePop(true); }
    if (key === 'Tab' && all.length) { event.preventDefault(); return all[(at + (event.shiftKey ? -1 : 1) + all.length) % all.length].focus(); }
    if ((key === 'ArrowDown' || key === 'ArrowUp') && target.tagName !== 'INPUT') { event.preventDefault(); return all[(at + (key === 'ArrowUp' ? -1 : 1) + all.length) % all.length]?.focus(); }
  }
  if (target.id === 'search' && suggest.items.length) {
    const n = suggest.items.length;
    if (key === 'ArrowDown') { event.preventDefault(); moveSuggest((suggest.active + 1) % n); }
    else if (key === 'ArrowUp') { event.preventDefault(); moveSuggest(suggest.active <= 0 ? n - 1 : suggest.active - 1); }
    else if (key === 'Enter' && suggest.active >= 0) { event.preventDefault(); chooseSuggestion(suggest.active); }
    else if (key === 'Escape') { event.preventDefault(); closeSuggest(); }
    return;
  }
  if ((key === 'ArrowDown' || key === 'ArrowUp') && target.classList?.contains('product-title')) { // up and down the rows
    const links = [...rows.querySelectorAll('.product-title')], next = links[links.indexOf(target) + (key === 'ArrowDown' ? 1 : -1)];
    if (next) { event.preventDefault(); next.focus(); }
  }
  if (key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !dialog.open && !windowEl.open && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
    event.preventDefault();
    closePop();
    $('#search').focus();
    $('#search').select();
  }
});
window.addEventListener('hashchange', event => {
  const from = event.oldURL?.split('#')[1] ?? '/';
  previousHash = `#${from || '/'}`;
  if (history.state?.behind === undefined) history.replaceState({ behind: previousHash }, ''); // a new step
  else { // a step already taken
    queued = [];
    if (isList(route().path) && previousHash.startsWith('#/product/')) fresh = true; // back from a product to its list: the list as it opened
  }
  if (route().path !== '/search') queued = []; // filters still waiting belonged to the search that was left
  if (dialog.open) dialog.close();
  if (pop && pop.name !== 'filters') closePop();
  if (pop && route().path !== '/search') closePop();
  render({ nav: true });
});
window.addEventListener('resize', placePop);
wideScreen?.addEventListener?.('change', () => { closePop(); renderMid(); markRows(); });
window.addEventListener('storage', event => {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  if (event.newValue != null && event.newValue === JSON.stringify(state)) return;
  let next;
  try { next = normalizeState(JSON.parse(event.newValue)); } catch { return; /* Keep current state if another tab writes malformed data. */ }
  if (JSON.stringify(next) === JSON.stringify(state)) return;
  state = next;
  if (pop?.name === 'save' || pop?.name === 'lists') closePop();
  render();
  if (dialog.open && !dialog.querySelector('form, #restore-error, #incoming, [data-action^="data:sync-"]')) dialog.close();
  toast('Updated from another tab.');
});

render();
document.documentElement.style.setProperty('--sb', `${rows.offsetWidth - rows.clientWidth}px`); // the scrollbar's width, so padding can allow for it
requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add('ready'))); // from here on, screens slide
try { if (JSON.parse(localStorage.getItem('bare-sync-v1'))?.active || localStorage.getItem('bare-account-v1')) void withData(d => d.startSync()); } catch { /* sync stays off */ }
if (storageProblem) toast('Saved data could not be read. Changes may only last for this session.');
function applyBridge(ok) {
  bridgeState = ok ? 'yes' : 'no';
  if (ok) preload();
  renderCart();
  if (leftRoute().path === '/search') { if (!ok || !leftParams().q) { renderLeft(true); renderMid(); } }
  else if (!state.products.length) { renderSaved(); renderMid(); }
}
bridge.available().then(applyBridge);
// Firefox injects a newly installed bridge into open tabs: connect without a reload.
rawBridge.onAnnounce(() => {
  if (bridgeState !== 'no') return;
  if (dialog.querySelector('#bridge-setup')) dialog.close();
  bridgeState = 'yes';
  preload();
  render({ again: true, focus: false });
  toast('Bare Bridge is connected.');
});
