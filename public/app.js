import { STORAGE_KEY, MAX_ITEMS, MAX_QUANTITY, MAX_PRODUCTS, emptyState, normalizeState, isAsin, amazonProductUrl, amazonSearchUrl, cartSummary, filterProducts, imageUrl, snapshot, shell, cleanSearch, cleanProduct, cleanSuggestions, createCache, parseRoute, searchParams, searchHash, SORTS } from './core.js';
import { createBridge } from './bridge.js';
import { createStore, FRESH_MS } from './cache.js';

const $ = selector => document.querySelector(selector);
const main = $('#main');
const dialog = $('#dialog');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`; // symbols: index.html
const money = value => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const AMAZON_HOME = 'https://www.amazon.com/';
const CART_URL = 'https://www.amazon.com/gp/cart/view.html';
const external = (href, label, cls = 'button secondary') => `<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${label} <span aria-hidden="true">↗</span></a>`;
const ERRORS = {
  verify: 'Amazon wants to confirm this browser. Open Amazon once, then come back and try again.',
  signin: 'Amazon is asking you to sign in. Sign in on Amazon, then come back and try again.',
  busy: 'Amazon didn’t answer. Open Amazon once (choose Continue shopping if asked), then try again in a minute.',
  'not-found': 'This product is no longer on Amazon.',
  unavailable: 'Couldn’t reach Amazon. Check your connection and try again.',
  permission: 'Bare Bridge needs access to amazon.com. Open your browser’s extensions menu, allow Bare Bridge on Amazon, then try again.',
};
const errorText = code => ERRORS[code] || 'Something went wrong while asking Amazon. Try again.';

let storageProblem = false;
let state;
try { state = normalizeState(JSON.parse(localStorage.getItem(STORAGE_KEY))); }
catch { state = emptyState(); storageProblem = true; }
let filters = { query: '' };
let toastTimer;
let openingAmazon = false;
let bridgeState = 'unknown';
let renderId = 0;
let showSponsored = false;
let sponsoredFor = '';
let viewItems = new Map();
let lastResults = null; // [result, { q, page, sort, rh }]
let backHref = '#/';
let currentProduct = null, zoomLoad;
let suggest = { items: [], active: -1, seq: 0, timer: 0 };
let syncTimer;
let painted = {};
let dialogSeq = 0;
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
const prefetching = new Map();
const prefetchLog = [];
const inflight = new Map();
const once = (key, run) => { if (!inflight.has(key)) inflight.set(key, run().finally(() => inflight.delete(key))); return inflight.get(key); };
const fail = code => Object.assign(new Error(code), { code });

const route = () => parseRoute(location.hash);
const savedProduct = id => state.products.find(p => p.id === id);
const productById = savedProduct;
const saved = id => state.lists.some(l => l.items.includes(id));
const currentList = () => state.lists.find(l => route().path === `/lists/${l.id}`);
/** Anything we know about an ASIN: saved snapshot, visible search card, or cached product. */
const lookup = id => {
  const mine = savedProduct(id);
  const known = viewItems.get(id) || productCache.get(id)?.value;
  return mine || (known ? snapshot(known) : isAsin(id) ? snapshot({ id }) : null);
};

function toast(message) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').classList.add('visible');
  toastTimer = setTimeout(() => $('#toast').classList.remove('visible'), 3600);
}

const changed = () => dispatchEvent(new Event('bare-change')); // sync.js listens, when sync is on

function persist() {
  changed();
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); storageProblem = false; }
  catch { storageProblem = true; toast('Device storage is unavailable. Changes will last only for this session.'); }
  updateNav();
}

function updateNav() {
  $('#cart-count').textContent = String(state.cart.reduce((n, p) => n + p.quantity, 0));
  const path = route().path;
  document.querySelectorAll('[data-nav]').forEach(a => {
    const active = a.dataset.nav === (path.startsWith('/lists') ? 'lists' : path === '/cart' ? 'cart' : 'shop');
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
}

// ---- Shared pieces ----
function thumb(image, kind = 'card', eager = false) {
  const src = imageUrl(image, kind);
  if (!src) return '<svg class="thumb" aria-hidden="true" viewBox="0 0 300 230"><use href="./products.svg#package"/></svg>';
  const size = { card: 320, detail: 600, thumb: 100 }[kind];
  return `<img class="thumb" src="${src}"${kind === 'card' ? ` srcset="${src} 1x, ${imageUrl(image, 'card2x')} 2x"` : ''} width="${size}" height="${size}" alt=""${eager ? '' : ' loading="lazy"'} decoding="async" referrerpolicy="no-referrer">`;
}
const artClass = image => imageUrl(image) ? 'product-art photo' : 'product-art';

function priceHtml(p, note = '', cls = '') {
  const list = p.listPrice > p.price && p.price != null ? ` <s class="list-price">${money(p.listPrice)}</s>` : '';
  return `<span class="price ${cls}">${p.price == null ? 'Price on Amazon' : money(p.price)}${list}${note ? `<span class="price-note">${note}</span>` : ''}</span>`;
}

function ratingHtml(p) {
  if (p.rating == null) return '';
  const filled = Math.round(p.rating);
  const reviews = p.reviews ? ` (${compact.format(p.reviews)})` : '';
  return `<p class="rating" aria-label="${p.rating} out of 5 stars${p.reviews ? `, ${p.reviews} reviews` : ''}"><span class="stars" aria-hidden="true">${'★'.repeat(filled)}${'☆'.repeat(5 - filled)}</span> <span aria-hidden="true">${p.rating}${reviews}</span></p>`;
}

function card(p, { listId, mine = false } = {}, i = 9) { // the first row loads photos at once
  const image = p.image ?? p.images?.[0] ?? null;
  const remove = listId
    ? `<button class="menu-item" role="menuitem" data-action="remove-list-item" data-list="${listId}" data-id="${p.id}">Remove from list</button>`
    : mine ? `<button class="menu-item" role="menuitem" data-action="delete-product" data-id="${p.id}">Remove from your products</button>` : '';
  const menu = remove ? `<div class="card-menu"><button class="card-more" data-action="card-menu" aria-haspopup="menu" aria-expanded="false" aria-label="More options for ${esc(p.title)}">${icon('more')}</button><div class="card-menu-list" role="menu">${remove}</div></div>` : '';
  return `<article class="product">
    <a class="${artClass(image)}" href="#/product/${p.id}" aria-label="View ${esc(p.title)}">${thumb(image, 'card', i < 4)}</a>
    ${p.badge ? `<span class="badge">${esc(p.badge)}</span>` : ''}
    <button class="icon-button save ${saved(p.id) ? 'saved' : ''}" data-action="save" data-id="${p.id}" aria-label="Save ${esc(p.title)} to a list">${icon('bookmark')}</button>
    <div class="product-meta"><p class="product-brand">${p.brand ? esc(p.brand) : '&nbsp;'}</p>${menu}</div>
    <a class="product-title" href="#/product/${p.id}" title="${esc(p.title)}">${esc(p.title)}</a>
    ${ratingHtml(p)}
    <div class="product-bottom">${priceHtml(p, p.note !== undefined && p.price != null ? 'Price when saved' : '&nbsp;')}<button class="add-cart" data-action="add-cart" data-id="${p.id}" aria-label="Add ${esc(p.title)} to cart">${icon('plus')} Add to cart</button></div>
  </article>`;
}

// Blocks of 12 cards (whole rows at 4, 3 or 2 columns): the browser skips off-screen blocks.
const blocks = cards => cards.map((c, i) => i % 12 ? c : `${i ? '</div>' : ''}<div class="grid">${c}`).join('') + (cards.length ? '</div>' : '');

function closeCardMenus(except) {
  main.querySelectorAll('.card-more[aria-expanded="true"]').forEach(b => b !== except && b.setAttribute('aria-expanded', 'false'));
}

function empty(title, text, actions = '', symbol = 'search') {
  return `<div class="empty">${icon(symbol)}<h2>${esc(title)}</h2><p>${esc(text)}</p>${actions}</div>`;
}

function errorBlock(code, openUrl, retry = true) {
  const extra = ['verify', 'signin', 'busy'].includes(code) ? external(AMAZON_HOME, 'Open Amazon', 'button') : '';
  return `<div class="status error" role="alert"><p>${esc(errorText(code))}</p><div class="status-actions">${extra}${retry && code !== 'not-found' ? '<button class="button secondary" data-action="retry">Try again</button>' : ''}${external(openUrl, 'Open on Amazon', 'text-button')}</div></div>`;
}

function searchForm(value) {
  return `<form class="search-form" id="search-form" role="search" autocomplete="off">${icon('search')}<label for="search" class="sr-only">Search Amazon or your saved products</label><input id="search" type="search" name="q" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="suggest-list" placeholder="${bridgeState === 'yes' ? 'Search Amazon…' : 'Search your products…'}" value="${esc(value)}" autocomplete="off" maxlength="200"><kbd aria-hidden="true">/</kbd><button class="button" type="submit">Search ${icon('arrow')}</button><ul id="suggest-list" class="suggest" role="listbox" aria-label="Suggestions" hidden></ul></form>`;
}

// ---- Home ----
function hintHtml() {
  if (bridgeState === 'yes') return '<span>Results come straight from Amazon. No ads, no rabbit holes.</span>';
  const q = filters.query.trim();
  return `<span>Looking for something new?</span>${external(q ? amazonSearchUrl(q) : AMAZON_HOME, 'Search on Amazon', 'amazon-link').replace('<a ', '<a id="amazon-search" ')}<span>then</span><button class="text-button" data-action="import">add the product link</button>`;
}

function renderHome() {
  filters.query = bridgeState === 'yes' ? '' : route().params.get('q') || '';
  main.innerHTML = `<section class="hero">
    <div class="eyebrow">A little less Amazon. A lot less noise.</div>
    <h1>Find your thing.<br class="sr-only"> Skip the everything.</h1>
    <p>Your products, your lists, your pace. Nothing in the way.</p>
    ${searchForm(filters.query)}
    <div class="search-hint" id="search-hint">${hintHtml()}</div>
  </section>
  <div id="home-notice"></div>
  <section aria-labelledby="catalog-title"><div class="catalog-head"><div class="catalog-heading"><h2 id="catalog-title">Your products</h2><span id="result-count" role="status" aria-live="polite"></span></div><div class="catalog-tools"><button class="button secondary" data-action="import">${icon('plus')} Add product</button><button class="button secondary danger" data-action="delete-all" ${state.products.length ? '' : 'disabled'}>Delete all items</button></div></div>
  <div id="products" class="blocks"></div></section>
  <p class="end-note">${icon('check')} No ads. No rabbit holes. Just what you came for.</p>`;
  renderResults();
}

function renderResults() {
  const grid = $('#products');
  if (!grid) return; // the bridge can answer after the hash became "/" but before the home page is drawn
  const hint = $('#search-hint');
  if (hint) hint.innerHTML = hintHtml();
  const notice = $('#home-notice');
  if (notice) notice.innerHTML = `<div class="notice">${icon('leaf')}<span><strong>Your quiet corner of Amazon.</strong> No account, no API key, no ads, no affiliate tags.${bridgeState === 'no' ? ' Add Bare Bridge to search Amazon live.' : ''}</span>${bridgeState === 'no' ? '<button class="text-button" data-action="setup">Set up live search</button>' : ''}</div>`;
  const products = filterProducts(state.products, filters);
  $('#result-count').textContent = state.products.length ? `${products.length} ${products.length === 1 ? 'product' : 'products'}` : '';
  $('#catalog-title').textContent = filters.query ? `Results for “${filters.query}”` : 'Your products';
  const search = bridgeState === 'yes' ? '' : external(filters.query.trim() ? amazonSearchUrl(filters.query) : AMAZON_HOME, 'Search on Amazon');
  const html = products.length ? blocks(products.map((p, i) => card(p, { mine: true }, i))) : state.products.length
    ? empty('Nothing saved matches that.', 'Try another word, or look on Amazon and add the product link here.', `<button class="button" data-action="import">${icon('plus')} Add a product link</button>${search}`)
    : empty('Start with one good find.', bridgeState === 'yes' ? 'Search Amazon above, then add to cart or save what you like. It stays on this device.' : 'Search Amazon, copy the product link, and add it here. Install Bare Bridge to search Amazon live.', `<button class="button" data-action="import">${icon('plus')} Add a product link</button>${bridgeState === 'yes' ? '' : `${search}<button class="button secondary" data-action="setup">Set up live search</button>`}`, 'bag');
  // An unchanged grid (the bridge answer often is) stays, with any open ⋯ menu.
  if (grid !== painted.grid || html !== painted.html) { grid.innerHTML = html; painted = { grid, html }; }
}

// ---- Search ----
/** The quiet one-line status under the page head. Reserved space, role="status", never takes focus. */
function setSync(text, id, fade) {
  if (id !== renderId) return;
  clearTimeout(syncTimer);
  const line = $('#sync');
  if (!line) return;
  line.textContent = text;
  if (fade) syncTimer = setTimeout(() => { line.textContent = ''; }, 4000);
}
const PRICE_WARNING = 'Prices may have changed. Amazon confirms the price at checkout.';
const skeleton = () => `<div class="grid" aria-hidden="true">${'<div class="product skeleton"><div class="product-art"></div><p class="sk-line short"></p><p class="sk-line"></p><p class="sk-line short"></p></div>'.repeat(8)}</div>`;

function setupPrompt(text) {
  return `<div class="status" role="status"><p>${esc(text)}</p><div class="status-actions"><button class="button" data-action="setup">Set up Bare Bridge</button></div></div>`;
}

const searchKey = ({ q, page, sort, rh }) => JSON.stringify([q.toLowerCase(), page, sort, rh]);

async function fetchSearch(params, low) {
  const { q, page, sort, rh } = params, epoch = cacheEpoch, key = searchKey(params);
  const result = cleanSearch(await bridge.request('search', { q, page, sort, ...rh && { rh }, ...low && { priority: 'low' } }, low ? { timeout: 1e4 } : {}), q, page, sort, rh);
  if (!result) throw fail('unavailable');
  if (epoch === cacheEpoch) { searchCache.set(key, result); void store.set(`search:${key}`, result); }
  return result;
}

// ---- Filters and next-page preload live in search.js, loaded as a search starts (alongside the request to Amazon) ----
let extras, extrasLoad;
const loadExtras = () => extrasLoad ??= import('./search.js').then(m => {
  extras = m.createSearchExtras({ esc, icon, empty, searchKey, fetchSearch, searchCache, store, inflight, route, paint: paintResults, ready: () => bridge.available().then(ok => ok && bridgeState !== 'no'), epoch: () => cacheEpoch }, lastResults);
}, () => { extrasLoad = null; });

async function renderSearch(id) {
  const params = searchParams(route().params);
  const { q, page, sort, rh } = params;
  if (sponsoredFor !== q) { sponsoredFor = q; showSponsored = false; }
  if (bridgeState === 'no') {
    main.innerHTML = `<div class="page-head"><div><div class="eyebrow muted">Search</div><h1>${q ? `Search for “${esc(q)}”` : 'Search Amazon'}</h1><p>Live results need the free Bare Bridge extension. Without it you can still search on Amazon and add product links here.</p></div></div>
      <div class="status-actions solo">${external(q ? amazonSearchUrl(q, rh) : AMAZON_HOME, 'Search on Amazon', 'button')}<button class="button secondary" data-action="setup">Set up Bare Bridge</button><button class="button secondary" data-action="import">${icon('plus')} Add a product link</button></div>`;
    return;
  }
  main.innerHTML = `<section class="search-head">${searchForm(q)}</section><p id="sync" class="sync" role="status"></p><div id="search-body"></div>`;
  const body = $('#search-body');
  if (!q) { body.innerHTML = empty('What are you looking for?', 'Type a few words above. Results come straight from Amazon, without the noise.'); return; }
  void loadExtras();
  const key = searchKey(params);
  let hit = searchCache.get(key);
  if (!hit) {
    const grid = `<p class="sr-only" role="status">Searching Amazon…</p>${skeleton()}`;
    body.innerHTML = extras?.loading(lastResults, params, grid) ?? grid;
    const old = await store.get(`search:${key}`);
    if (id !== renderId) return;
    hit = searchCache.get(key);
    if (!hit && old) { searchCache.set(key, old.data, old.at); hit = searchCache.get(key); }
  }
  if (hit) paintResults(hit.value, params);
  if (hit?.fresh) return extras?.preloadNext(hit.value, params);
  if (hit) setSync('Checking for updates…', id);
  once(`s:${key}`, async () => (await extras?.pending(params)) || fetchSearch(params)).then(result => {
    if (id !== renderId) return;
    if (!hit || JSON.stringify(result) !== JSON.stringify(hit.value)) paintResults(result, params);
    if (hit) setSync('Updated just now', id, true);
    extras?.preloadNext(result, params);
  }, error => {
    if (id !== renderId) return;
    if (error.code === 'no-bridge') { bridgeState = 'no'; render(); return; }
    if (hit) { setSync('', id); $('#search-body').insertAdjacentHTML('afterbegin', errorBlock(error.code, amazonSearchUrl(q, rh))); return; }
    $('#search-body').innerHTML = errorBlock(error.code, amazonSearchUrl(q, rh));
  });
}

function paintResults(result, params) {
  const body = $('#search-body');
  if (!body) return;
  const { q, page, sort, rh } = params;
  viewItems = new Map(result.items.map(i => [i.id, i]));
  for (const item of result.items) { const known = productCache.get(item.id); if (!known || known.value.partial) productCache.set(item.id, { ...shell(item), partial: true }); }
  lastResults = [result, params];
  const sponsored = result.items.filter(i => i.sponsored).length;
  const items = result.items.filter(i => showSponsored || !i.sponsored);
  const link = p => esc(searchHash(q, p, sort, rh));
  const f = extras?.parts(result, params) ?? { button: '', notice: '', layout: '', aside: '', chips: '' };
  body.innerHTML = `<div class="search-tools"><h1 class="results-title">Results for “${esc(q)}”</h1><span id="result-count" role="status" aria-live="polite">${items.length} ${items.length === 1 ? 'result' : 'results'} · page ${page}</span>
    <div class="catalog-tools">${f.button}${sponsored ? `<button class="text-button" data-action="toggle-sponsored" aria-pressed="${showSponsored}">${showSponsored ? 'Hide' : 'Show'} ${sponsored} sponsored</button>` : ''}<label class="sr-only" for="sort">Sort results</label><select id="sort">${SORTS.map(([value, label]) => `<option value="${value}" ${value === sort ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select>${external(amazonSearchUrl(q, rh), 'Open on Amazon', 'text-button')}</div></div>
    ${f.notice}<div class="search-layout${f.layout}">${f.aside}<div class="search-results">${f.chips}
    <div class="grid">${items.length ? items.map((p, i) => card(p, {}, i)).join('') : f.empty ?? empty('Nothing to show here.', 'Try different words, or open this search on Amazon.', external(amazonSearchUrl(q, rh), 'Open on Amazon', 'button secondary'))}</div>
    ${page > 1 || result.hasNext ? `<nav class="pager" aria-label="Pages">${page > 1 ? `<a class="button secondary" href="${link(page - 1)}" rel="prev">← Previous</a>` : '<span></span>'}<span class="muted">Page ${page}</span>${result.hasNext && page < 20 ? `<a class="button secondary" href="${link(page + 1)}" rel="next">Next →</a>` : '<span></span>'}</nav>` : ''}</div></div>`;
}

// ---- Autocomplete ----
function closeSuggest() {
  clearTimeout(suggest.timer);
  suggest.seq++; suggest.items = []; suggest.active = -1;
  const list = $('#suggest-list'), input = $('#search');
  if (list) { list.hidden = true; list.innerHTML = ''; }
  if (input) { input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); }
}

function queueSuggest(value) {
  const q = value.trim().slice(0, 200);
  closeSuggest();
  if (!q) return;
  const seq = suggest.seq;
  suggest.timer = setTimeout(async () => {
    try {
      const items = cleanSuggestions(await bridge.request('suggest', { q }, { timeout: 5000 }));
      const input = $('#search'), list = $('#suggest-list');
      if (seq !== suggest.seq || !input || input.value.trim() !== q || !items.length) return;
      suggest.items = items;
      list.innerHTML = items.map((s, i) => `<li id="suggest-${i}" role="option" aria-selected="false" data-index="${i}">${esc(s)}</li>`).join('');
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
    } catch { /* Suggestions are optional. */ }
  }, 90);
}

function moveSuggest(active) {
  suggest.active = active;
  document.querySelectorAll('#suggest-list [role="option"]').forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
  const input = $('#search');
  input.setAttribute('aria-activedescendant', `suggest-${active}`);
  $(`#suggest-${active}`)?.scrollIntoView?.({ block: 'nearest' });
}

function runSearch(text) {
  const q = text.trim().slice(0, 200);
  closeSuggest();
  if (!q) return;
  const hash = searchHash(q);
  if (location.hash === hash) render({ focus: true }); else location.hash = hash;
}

function chooseSuggestion(index) {
  const text = suggest.items[index];
  if (text == null) return;
  $('#search').value = text;
  runSearch(text);
}

// ---- Lists ----
function renderLists() {
  main.innerHTML = `<div class="page-head"><div><div class="eyebrow muted">A place for later</div><h1>Your lists.</h1><p>A few good things, neatly kept. Saved on this device.</p></div><button class="button" data-action="new-list">${icon('plus')} New list</button></div>
    <div class="list-grid">${state.lists.map(l => `<a href="#/lists/${l.id}" class="list-card"><h3>${esc(l.name)}</h3><div class="list-preview">${l.items.length ? l.items.slice(0, 3).map(productById).filter(Boolean).map(p => thumb(p.image)).join('') : `${icon('bookmark')}<span> &nbsp; Room for your next find</span>`}</div><p>${l.items.length} ${l.items.length === 1 ? 'product' : 'products'} <span aria-hidden="true">↗</span></p></a>`).join('')}</div>`;
}

function renderList(list) {
  main.innerHTML = `<a class="back" href="#/lists">← All lists</a><div class="page-head"><div><h1>${esc(list.name)}</h1><p>${list.items.length} products · Saved on this device</p></div><div class="catalog-tools"><button class="button secondary" data-action="rename-list" data-id="${list.id}">Rename</button><button class="text-button muted" data-action="delete-list" data-id="${list.id}">Delete list</button></div></div>
    <div class="blocks">${list.items.length ? blocks(list.items.map(productById).filter(Boolean).map((p, i) => card(p, { listId: list.id }, i))) : empty('Good things go here.', 'Use the bookmark on any product to save it to this list.', '<a class="button" href="#/">Browse products</a>', 'bookmark')}</div>`;
}

// ---- Product ----
function variantsHtml(p) {
  const v = p.variants;
  if (!v) return '';
  const current = v.options.find(o => o.asin === p.id);
  return `<div class="variants">${v.dimensions.map((dim, i) => `<label>${esc(dim)}<select data-variant="${i}">${[...new Set(v.options.map(o => o.values[i]))].map(val => `<option value="${esc(val)}" ${current?.values[i] === val ? 'selected' : ''}>${esc(val)}</option>`).join('')}</select></label>`).join('')}</div>`;
}

function productHtml(p, status) {
  const mine = savedProduct(p.id);
  const openUrl = amazonProductUrl(p.id);
  const statusHtml = !status ? '' : status.sync != null ? '' : status.loading ? '<p class="status loading" role="status"><span class="spinner" aria-hidden="true"></span> Getting the latest from Amazon…</p>' : status.setup ? setupPrompt('Photos, details and live prices need the free Bare Bridge extension. What you saved still works.') : errorBlock(status.error, openUrl);
  const image = p.images[0] ?? null;
  return `<a class="back" href="${esc(backHref)}">← ${backHref.startsWith('#/search') ? 'Results' : 'Browse products'}</a>${statusHtml}
  <section class="detail"><div class="gallery"><div class="${artClass(image)}" id="gallery-main">${image ? `<button class="zoom-open" aria-label="View larger image">${thumbBig(image, p.title)}</button>` : thumb(null)}</div>${p.images.length > 1 ? `<div class="thumbs" role="group" aria-label="Product images">${p.images.map((img, i) => `<button class="thumb-btn" data-action="gallery" data-index="${i}" aria-label="Image ${i + 1} of ${p.images.length}" aria-pressed="${i === 0}">${thumb(img, 'thumb')}</button>`).join('')}</div>` : ''}</div>
  <div class="detail-info">${p.breadcrumbs.length ? `<p class="crumbs">${p.breadcrumbs.map(esc).join(' › ')}</p>` : ''}<span class="eyebrow muted">${esc(p.brand || 'Amazon US')}</span><h1>${esc(p.title)}</h1>${ratingHtml(p)}
  <div class="price-row">${priceHtml(p, mine && p.buyable === null && p.price != null ? 'Price when saved' : '', 'big')}${p.coupon ? `<span class="coupon">${esc(p.coupon)}</span>` : ''}</div><p id="sync" class="sync" role="status">${esc(status?.sync ?? '')}</p>
  ${p.availability ? `<p class="stock">${esc(p.availability)}</p>` : ''}${variantsHtml(p)}
  <div class="detail-actions"><button class="button" data-action="add-cart" data-id="${p.id}">${icon('plus')} Add to cart</button><button class="button secondary" data-action="save" data-id="${p.id}">${icon('bookmark')} Save to list</button></div>
  ${p.buyable === false ? '<p class="hint">Amazon may ask you to choose an option or seller on Amazon before this can be added to a cart.</p>' : ''}
  ${external(openUrl, 'View on Amazon')}
  ${p.soldBy || p.shipsFrom ? `<p class="seller">${p.soldBy ? `Sold by ${esc(p.soldBy)}` : ''}${p.soldBy && p.shipsFrom ? ' · ' : ''}${p.shipsFrom ? `Ships from ${esc(p.shipsFrom)}` : ''}</p>` : ''}
  ${mine?.note ? `<p class="user-note"><strong>Your note</strong>${esc(mine.note)}</p>` : ''}
  <div class="detail-meta"><span>ASIN: ${p.id} · Amazon US</span>${mine ? `<button class="text-button" data-action="edit-product" data-id="${p.id}">Edit details</button><button class="text-button" data-action="delete-product" data-id="${p.id}">Remove product</button>` : ''}</div></div></section>
  ${p.bullets.length ? `<section class="detail-more"><h2>About this item</h2><ul class="bullets">${p.bullets.map(b => `<li>${esc(b)}</li>`).join('')}</ul></section>` : ''}
  ${p.details.length ? `<section class="detail-more"><h2>Details</h2><table class="specs"><tbody>${p.details.map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</tbody></table></section>` : ''}`;
}

function thumbBig(image, title) {
  return `<img class="thumb" src="${imageUrl(image, 'detail')}" width="600" height="600" alt="${esc(title)}" decoding="async" referrerpolicy="no-referrer">`;
}

function paintProduct(p, status) {
  currentProduct = p;
  if (p.images.length) zoomLoad ??= import('./zoom.js').then(m => m.createZoom({ main, dialog, openDialog, product: () => currentProduct }), () => zoomLoad = null);
  const active = document.activeElement;
  const selector = active && active !== main && main.contains(active) ? (active.dataset.action ? `[data-action="${active.dataset.action}"]${active.dataset.id ? `[data-id="${active.dataset.id}"]` : ''}` : '') : '';
  main.innerHTML = productHtml(p, status);
  if (selector) main.querySelector(selector)?.focus();
  document.title = `${p.title} — Bare`;
}

async function renderProduct(asin, id) {
  const mine = savedProduct(asin);
  const setup = !mine && { setup: true };
  let hit = productCache.get(asin);
  const shown = () => hit?.value ?? { ...shell(mine || { id: asin }), partial: true };
  if (!hit || hit.value.partial) {
    paintProduct(shown(), bridgeState === 'no' ? setup : { loading: true });
    const old = await store.get(`product:${asin}`);
    if (id !== renderId) return;
    if (old) { productCache.set(asin, old.data, old.at); hit = productCache.get(asin); }
  }
  const full = Boolean(hit) && !hit.value.partial;
  const known = hit?.value;
  if (full) paintProduct(known, hit.fresh ? null : { sync: bridgeState === 'no' ? PRICE_WARNING : 'Checking for updates…' });
  if (bridgeState === 'no' || (full && hit.fresh)) return;
  once(`p:${asin}`, () => loadProduct(asin)).then(product => {
    if (id !== renderId) return;
    refreshSaved(product);
    if (!full || JSON.stringify(product) !== JSON.stringify(known)) paintProduct(product, null);
    if (full) setSync('Updated just now', id, true);
  }, error => {
    if (id !== renderId) return;
    if (error.code === 'no-bridge') { bridgeState = 'no'; if (full) setSync(PRICE_WARNING, id); else paintProduct(shown(), setup); return; }
    if (full) setSync(PRICE_WARNING, id); else paintProduct(shown(), { error: error.code });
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

// ---- Prefetch: warm product pages on intent (hover, press, touch, focus). Best effort, always silent. ----
function prefetch(asin) {
  if (!isAsin(asin) || bridgeState !== 'yes' || navigator.connection?.saveData) return;
  if (prefetching.has(asin) || inflight.has(`p:${asin}`) || prefetching.size >= 2) return;
  const t = Date.now();
  while (prefetchLog.length && t - prefetchLog[0] > 60000) prefetchLog.shift();
  if (prefetchLog.length >= 12) return;
  prefetching.set(asin, (async () => {
    const hit = productCache.get(asin);
    if (hit?.fresh && !hit.value.partial) return null;
    const old = await store.get(`product:${asin}`);
    if (old?.fresh) { productCache.set(asin, old.data, old.at); return null; }
    prefetchLog.push(Date.now());
    return await fetchProduct(asin, true);
  })().catch(() => null).finally(() => prefetching.delete(asin)));
}
let hoverTimer;
const productLink = event => event.target.closest?.('a[href^="#/product/"]')?.getAttribute('href').slice(10).toUpperCase();
const intent = event => { const asin = productLink(event); if (asin) prefetch(asin); };
document.addEventListener('pointerenter', event => { clearTimeout(hoverTimer); const asin = productLink(event); if (asin) hoverTimer = setTimeout(() => prefetch(asin), 120); }, true);
document.addEventListener('pointerleave', () => clearTimeout(hoverTimer), true);
document.addEventListener('pointerdown', intent, true);
document.addEventListener('touchstart', intent, { capture: true, passive: true });
document.addEventListener('focusin', intent);

function refreshSaved(product) {
  const mine = savedProduct(product.id);
  if (!mine) return;
  const next = { ...mine, price: product.price ?? mine.price, image: product.images[0] ?? mine.image, brand: product.brand ?? mine.brand, title: mine.title === `Amazon product ${mine.id}` ? snapshot(product).title : mine.title };
  if (JSON.stringify(next) !== JSON.stringify(mine)) { Object.assign(mine, next); persist(); }
}

// ---- Cart ----
const transferReady = () => bridgeState === 'yes';
const transferLabel = () => transferReady() ? `Continue to Amazon ${icon('external')}` : 'Set up Amazon transfer';
const transferNote = () => transferReady() ? 'Adds these quantities to your existing Amazon cart. Review the cart on Amazon before paying.' : 'Automatic transfer uses the free Bare Bridge extension for desktop Chrome, Edge, Brave or Firefox.';

function renderCart() {
  const cart = state.cart.filter(c => productById(c.id));
  const items = cart.map(({ id, quantity }) => ({ product: productById(id), quantity }));
  const summary = cartSummary(cart, state.products);
  main.innerHTML = `<div class="page-head"><div><div class="eyebrow muted">Only what you need</div><h1>Your cart.</h1><p>${summary.count} ${summary.count === 1 ? 'item' : 'items'}</p></div><a class="button secondary" href="#/">Keep browsing</a></div>`;
  if (!items.length) {
    main.innerHTML += empty('Nothing extra. Nothing yet.', 'Add an Amazon product to keep track of what you want to buy.', '<a class="button" href="#/">Browse products</a><button class="button secondary" data-action="import">Add a product link</button>', 'bag');
    return;
  }
  main.innerHTML += `<div class="cart-layout"><section aria-label="Cart items">${items.map(({ product: p, quantity }) => `
    <article class="cart-item">
      <a href="#/product/${p.id}" class="${artClass(p.image)}" aria-label="View ${esc(p.title)}">${thumb(p.image)}</a>
      <div>
        <p class="product-brand">${p.brand ? esc(p.brand) : `ASIN ${p.id}`}</p>
        <a href="#/product/${p.id}"><h3>${esc(p.title)}</h3></a>
        <div class="item-actions">
          <div class="quantity" role="group" aria-label="Quantity for ${esc(p.title)}">
            <button data-action="quantity" data-id="${p.id}" data-delta="-1" aria-label="Decrease quantity of ${esc(p.title)}" ${quantity <= 1 ? 'disabled' : ''}>−</button>
            <span aria-live="polite">${quantity}</span>
            <button data-action="quantity" data-id="${p.id}" data-delta="1" aria-label="Increase quantity of ${esc(p.title)}" ${quantity >= MAX_QUANTITY ? 'disabled' : ''}>+</button>
          </div>
          <a class="text-button" href="${amazonProductUrl(p.id)}" target="_blank" rel="noopener noreferrer" aria-label="View on Amazon (${esc(p.title)})">View on Amazon <span aria-hidden="true">↗</span></a>
          <button class="text-button" data-action="remove-cart" data-id="${p.id}">Remove</button>
          <button class="text-button" data-action="save" data-id="${p.id}">Save to list</button>
        </div>
      </div>
      ${priceHtml(p, 'Price when saved')}
    </article>`).join('')}</section>
    <aside class="summary" aria-label="Cart summary">
      <h2>A quick look</h2>
      <div class="summary-row"><span>Items</span><span>${summary.count}</span></div>
      <div class="summary-row summary-total"><span>${summary.unknown ? 'Known subtotal' : 'Reference subtotal'}</span><span>${money(summary.total / 100)}</span></div>
      ${summary.unknown ? `<p>${summary.unknown} ${summary.unknown === 1 ? 'item has' : 'items have'} no saved price and ${summary.unknown === 1 ? 'is' : 'are'} excluded from this subtotal.</p>` : ''}
      <p>Saved prices are estimates. Amazon confirms prices, availability, shipping, and taxes.</p>
      <p id="amazon-transfer-note">${transferNote()}</p>
      <button class="button accent" data-action="transfer-amazon" aria-describedby="amazon-transfer-note" ${openingAmazon ? 'disabled' : ''}>${transferLabel()}</button>
      <a class="button secondary" href="${CART_URL}" target="_blank" rel="noopener noreferrer">Open Amazon cart ${icon('external')}</a>
      <button class="button secondary" data-action="data:share-cart">Send to another device</button>
    </aside></div>`;
}

function updateTransferButton() {
  const button = main.querySelector('[data-action="transfer-amazon"]');
  if (!button) return;
  button.innerHTML = transferLabel();
  $('#amazon-transfer-note').textContent = transferNote();
}

async function transferToAmazon() {
  if (openingAmazon) return;
  const items = state.cart.filter(({ id }) => productById(id)).map(({ id, quantity }) => ({ id, quantity }));
  if (!items.length) return;
  openingAmazon = true;
  const button = main.querySelector('[data-action="transfer-amazon"]');
  if (button) button.disabled = true;
  try {
    await bridge.request('cart:open', { items });
    toast('Check the Amazon tab for your transfer.');
  } catch (error) {
    if (error.code === 'no-bridge') { bridgeState = 'no'; updateTransferButton(); if (route().path === '/cart') showSetup(); }
    else toast(errorText(error.code));
  } finally {
    openingAmazon = false;
    const active = main.querySelector('[data-action="transfer-amazon"]');
    if (active) active.disabled = false;
  }
}

// ---- Help dialogs live in guide.js, loaded on first use ----
const LOAD_FAILED = 'Couldn’t load this part of Bare. Check your connection and try again.';
const guide = name => {
  const hash = location.hash, dseq = dialogSeq;
  return import('./guide.js').then(m => { if (hash === location.hash && dseq === dialogSeq) openDialog(...m[name](icon, navigator.userAgent)); }, () => toast(LOAD_FAILED));
};
const showSetup = () => guide('setup');

// ---- Your data, backups and cart links live in data.js, loaded on first use (actions named "data:…") ----
let dataTools, dataLoad;
function withData(run) {
  if (dataTools) return run(dataTools); // synchronous once loaded, so clicks keep their user activation
  dataLoad ??= import('./data.js').then(m => dataTools = m.createDataTools({
    get state() { return state; }, set state(next) { state = next; storageProblem = false; updateNav(); changed(); }, get storageProblem() { return storageProblem; },
    render, toast, openDialog, dialog, main, route, clearCache, productById, esc, thumb, priceHtml, artClass, empty,
  }), () => { dataLoad = null; toast(LOAD_FAILED); });
  return dataLoad.then(tools => tools && run(tools));
}

// ---- The product and list name forms live in forms.js, loaded on first use ----
let forms, formSeq = 0;
function withForm(run) {
  if (forms) return run(forms);
  const hash = location.hash, dseq = dialogSeq, fseq = ++formSeq;
  void import('./forms.js').then(m => {
    forms ??= m.createForms({
      get state() { return state; }, get storageProblem() { return storageProblem; },
      savedProduct, lookup, ensureSaved, persist, openDialog, dialog, render, route, toast, esc, icon, location,
    });
    if (hash === location.hash && dseq === dialogSeq && fseq === formSeq) run(forms);
  }, () => toast(LOAD_FAILED));
}

// ---- Diagnostics (#/diagnostics): local only, and free of queries and ASINs ----
async function renderDiagnostics(id) {
  const [mod, ping, entries, estimate] = await Promise.all([
    import('./diagnostics.js').catch(() => null),
    rawBridge.request('ping', {}, { timeout: 1500 }).catch(() => null),
    store.count(),
    Promise.resolve(navigator.storage?.estimate?.()).catch(() => null),
  ]);
  if (id !== renderId) return;
  if (!mod) { main.innerHTML = empty('Couldn’t load diagnostics.', 'Check your connection and try again.', '<button class="button" data-action="retry">Try again</button>'); return toast(LOAD_FAILED); }
  main.innerHTML = mod.diagnosticsHtml({ ping, entries, estimate, persistent: store.persistent, log: bridgeLog }, esc);
}

async function clearCache() {
  cacheEpoch++;
  searchCache.clear(); productCache.clear();
  await store.clear();
}

// ---- Rendering ----
function render({ focus = false } = {}) {
  const id = ++renderId;
  clearTimeout(syncTimer);
  suggest.items = [];
  const { path } = route();
  const list = currentList();
  const asin = path.match(/^\/product\/([A-Za-z0-9]{10})$/)?.[1]?.toUpperCase();
  const q = searchParams(route().params).q;
  document.title = `${path === '/cart' ? 'Your cart' : path === '/diagnostics' ? 'Diagnostics' : path === '/lists' ? 'Your lists' : path === '/search' && q ? `${q} — search` : list?.name || 'Amazon, simplified'} — Bare`;
  if (path === '/search') { backHref = location.hash; }
  if (path !== '/') painted = {};
  if (path === '/') renderHome();
  else if (path === '/search') renderSearch(id);
  else if (path === '/lists') renderLists();
  else if (list) renderList(list);
  else if (path === '/cart') renderCart();
  else if (path === '/diagnostics') void renderDiagnostics(id);
  else if (path === '/settings' || path === '/import') void withData(d => { if (id === renderId) d.render(path); });
  else if (asin) renderProduct(asin, id);
  else main.innerHTML = `<div class="page-head"><h1>Nothing here.</h1></div>${empty('This page has moved on.', 'The product or list may have been removed from this device.', '<a class="button" href="#/">Back to browsing</a>')}`;
  updateNav();
  if (focus) { main.focus({ preventScroll: true }); window.scrollTo(0, 0); }
}

function openDialog(title, body) {
  dialogSeq++;
  dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${esc(title)}</h2><button class="icon-button" data-action="close-dialog" aria-label="Close dialog">${icon('close')}</button></div>${body}`;
  if (!dialog.open) dialog.showModal();
  const field = dialog.querySelector('input:not([readonly])');
  if (field) field.focus();
}

function saveDialog(id) {
  const p = lookup(id);
  if (!p) return;
  openDialog('Save to a list', `<p>${esc(p.title)}</p>${state.lists.map(l => `<button class="list-choice" data-action="toggle-list" data-id="${id}" data-list="${l.id}" aria-pressed="${l.items.includes(id)}"><span>${esc(l.name)}</span>${icon(l.items.includes(id) ? 'check' : 'plus')}</button>`).join('')}<div class="form-actions"><button class="button secondary" data-action="new-list" data-product="${id}">${icon('plus')} New list</button><button class="button" data-action="close-dialog">Done</button></div>`);
}

function confirmDialog(title, message, action, id) {
  openDialog(title, `<p>${esc(message)}</p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button accent" data-action="${action}" data-id="${id}">Remove</button></div>`);
}

/** Keeps a snapshot of anything the user acts on, so lists and cart work offline. */
function ensureSaved(id) {
  if (savedProduct(id)) return true;
  const p = lookup(id);
  if (!p) return false;
  if (state.products.length >= MAX_PRODUCTS) { toast('This device already has 1,000 products. Remove a product before saving another.'); return false; }
  state.products.unshift(snapshot(p));
  return true;
}

document.addEventListener('click', event => {
  const option = event.target.closest('#suggest-list [role="option"]');
  if (option) return chooseSuggestion(Number(option.dataset.index));
  const button = event.target.closest('[data-action]');
  closeCardMenus(button);
  if (!button || button.disabled) return;
  const { action, id, list: listId } = button.dataset;
  if (action === 'card-menu') {
    const open = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', open);
    if (open) button.nextElementSibling.firstElementChild?.focus();
  }
  if (action === 'close-dialog') dialog.close();
  if (action === 'import') withForm(f => f.product());
  if (action === 'setup') showSetup();
  if (action === 'retry') render();
  if (action === 'toggle-sponsored' && lastResults) { showSponsored = !showSponsored; paintResults(...lastResults); $('[data-action="toggle-sponsored"]')?.focus(); }
  if (action === 'gallery' && currentProduct) {
    const image = currentProduct.images[Number(button.dataset.index)];
    const big = $('#gallery-main img');
    if (image && big) { big.src = imageUrl(image, 'detail'); main.querySelectorAll('.thumb-btn').forEach(b => b.setAttribute('aria-pressed', String(b === button))); }
  }
  if (action === 'edit-product') withForm(f => { const p = productById(id); if (p) f.product(p); });
  if (action.startsWith('data:')) void withData(d => d.act(action));
  if (action === 'clear-cache') void clearCache().then(() => { if (route().path === '/diagnostics') render(); toast('Cached Amazon data cleared.'); });
  if (action === 'delete-all') {
    const n = state.products.length;
    openDialog('Delete all items?', `<p>This permanently removes all ${n} saved ${n === 1 ? 'product' : 'products'} and empties every list and your local cart on this device. This cannot be undone. Your list names and theme will stay. Your Amazon cart is unaffected.</p><p class="form-error" id="delete-all-error" role="alert"></p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button accent" data-action="confirm-delete-all">Delete all items</button></div>`);
    dialog.querySelector('.form-actions [data-action="close-dialog"]').focus();
  }
  if (action === 'confirm-delete-all') {
    const cleared = { ...state, products: [], cart: [], lists: state.lists.map(l => ({ ...l, items: [] })) };
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(cleared)); }
    catch { $('#delete-all-error').textContent = 'Could not save the deletion. Your items are still here. Allow device storage and try again.'; return; }
    state = cleared;
    storageProblem = false;
    changed();
    void clearCache();
    filters = { query: '' };
    dialog.close();
    history.replaceState(null, '', '#/');
    render({ focus: true });
    toast('All items deleted.');
  }
  if (action === 'add-cart') {
    const entry = state.cart.find(c => c.id === id);
    if (!entry && state.cart.length >= MAX_ITEMS) return toast(`Your cart can hold up to ${MAX_ITEMS} different products.`);
    if (entry?.quantity >= MAX_QUANTITY) return toast(`Maximum quantity is ${MAX_QUANTITY}.`);
    if (!ensureSaved(id)) return;
    const added = state.cart.find(c => c.id === id);
    if (added) added.quantity++; else state.cart.push({ id, quantity: 1 });
    persist();
    if (!storageProblem) toast('Added to your cart.');
  }
  if (action === 'save') saveDialog(id);
  if (action === 'new-list') withForm(f => f.list(null, button.dataset.product || ''));
  if (action === 'rename-list') withForm(f => { const l = state.lists.find(x => x.id === id); if (l) f.list(l); });
  if (action === 'toggle-list') {
    const list = state.lists.find(l => l.id === listId);
    if (!list) return;
    if (!list.items.includes(id) && !ensureSaved(id)) return;
    if (list.items.includes(id)) list.items = list.items.filter(item => item !== id); else list.items.push(id);
    persist();
    if (route().path.startsWith('/lists')) render(); else main.querySelectorAll('.save').forEach(b => b.classList.toggle('saved', saved(b.dataset.id)));
    saveDialog(id);
    dialog.querySelector(`[data-list="${listId}"]`)?.focus();
  }
  if (action === 'remove-list-item') {
    const list = state.lists.find(l => l.id === listId);
    if (!list) return;
    list.items = list.items.filter(item => item !== id);
    persist(); render();
    main.focus({ preventScroll: true });
  }
  if (action === 'delete-list') confirmDialog('Remove this list?', 'The products will stay in your saved products and cart.', 'confirm-delete-list', id);
  if (action === 'confirm-delete-list') {
    state.lists = state.lists.filter(l => l.id !== id);
    if (!state.lists.length) state.lists = emptyState().lists;
    persist(); dialog.close(); location.hash = '/lists';
  }
  if (action === 'delete-product') confirmDialog('Remove this product?', 'It will also be removed from your lists and local cart.', 'confirm-delete-product', id);
  if (action === 'confirm-delete-product') {
    state.products = state.products.filter(p => p.id !== id);
    state.cart = state.cart.filter(c => c.id !== id);
    state.lists.forEach(l => l.items = l.items.filter(item => item !== id));
    persist(); dialog.close();
    if (route().path === '/') { render(); main.focus({ preventScroll: true }); }
    else location.hash = '/';
  }
  if (action === 'quantity') {
    const entry = state.cart.find(c => c.id === id);
    entry.quantity = Math.max(1, Math.min(MAX_QUANTITY, entry.quantity + Number(button.dataset.delta)));
    persist(); renderCart();
    main.querySelector(`[data-id="${id}"][data-delta="${button.dataset.delta}"]`)?.focus();
  }
  if (action === 'remove-cart') {
    state.cart = state.cart.filter(c => c.id !== id);
    persist(); renderCart();
  }
  if (action === 'transfer-amazon') {
    if (bridgeState === 'no') showSetup(); else void transferToAmazon();
  }
  if (action === 'about') void guide('about');
});

document.addEventListener('input', event => {
  if (event.target.id !== 'search') return;
  if (bridgeState === 'yes') return queueSuggest(event.target.value);
  if (route().path !== '/') return;
  filters.query = event.target.value;
  history.replaceState(null, '', filters.query ? `#/?${new URLSearchParams({ q: filters.query })}` : '#/');
  renderResults();
});
document.addEventListener('change', event => {
  const { target } = event;
  if (target.id === 'sort') {
    const { q, rh } = searchParams(route().params);
    location.hash = searchHash(q, 1, target.value, rh);
  }
  if (target.dataset.variant != null && currentProduct?.variants) {
    const i = Number(target.dataset.variant);
    const { options } = currentProduct.variants;
    const now = options.find(o => o.asin === currentProduct.id)?.values ?? [];
    const best = options.filter(o => o.values[i] === target.value).map(o => [o, o.values.filter((v, j) => j !== i && v === now[j]).length]).sort((a, b) => b[1] - a[1])[0];
    if (best) location.hash = `/product/${best[0].asin}`;
  }
});

document.addEventListener('submit', async event => {
  const form = event.target;
  if (!['search-form', 'import-form', 'list-form'].includes(form.id)) return;
  event.preventDefault();
  if (form.id === 'search-form') {
    const text = form.elements.q.value;
    closeSuggest();
    if (bridgeState === 'unknown') await bridge.available();
    if (bridgeState === 'yes') runSearch(text);
    else if (route().path === '/') { filters.query = text; renderResults(); }
    return;
  }
  withForm(f => f.submit(form)); // the product and list name forms
});

document.addEventListener('change', event => { if (event.target.id === 'restore-file') void withData(d => d.chooseBackup(event.target)); });

dialog.addEventListener('close', () => { dialogSeq++; });
dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
});
document.addEventListener('mousedown', event => { if (event.target.closest('#suggest-list')) event.preventDefault(); });
document.addEventListener('focusout', event => { if (event.target.id === 'search') closeSuggest(); });
document.addEventListener('keydown', event => {
  const openMore = main.querySelector('.card-more[aria-expanded="true"]');
  if (openMore && !dialog.open) {
    const inside = openMore.parentNode.contains(event.target);
    if (event.key === 'Escape' || (event.key === 'Tab' && inside)) {
      closeCardMenus();
      if (event.key === 'Escape') { event.preventDefault(); if (inside) openMore.focus(); }
      return;
    }
  }
  if (event.target.id === 'search' && suggest.items.length) {
    const n = suggest.items.length;
    if (event.key === 'ArrowDown') { event.preventDefault(); moveSuggest((suggest.active + 1) % n); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); moveSuggest(suggest.active <= 0 ? n - 1 : suggest.active - 1); }
    else if (event.key === 'Enter' && suggest.active >= 0) { event.preventDefault(); chooseSuggestion(suggest.active); }
    else if (event.key === 'Escape') { event.preventDefault(); closeSuggest(); }
    return;
  }
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !dialog.open && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
    event.preventDefault();
    closeCardMenus();
    if (!['/', '/search'].includes(route().path)) { location.hash = '/'; setTimeout(() => $('#search')?.focus(), 0); }
    else $('#search')?.focus();
  }
});
window.addEventListener('hashchange', () => { if (dialog.open) dialog.close(); render({ focus: true }); });
window.addEventListener('storage', event => {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  if (event.newValue != null && event.newValue === JSON.stringify(state)) return;
  let next;
  try { next = normalizeState(JSON.parse(event.newValue)); } catch { return; /* Keep current state if another tab writes malformed data. */ }
  if (JSON.stringify(next) === JSON.stringify(state)) return;
  state = next;
  render();
  if (dialog.open && !dialog.querySelector('form, #restore-error, [data-action^="data:sync-"]')) dialog.close();
  toast('Updated from another tab.');
});

render();
try { if (JSON.parse(localStorage.getItem('bare-sync-v1'))?.active || localStorage.getItem('bare-account-v1')) void withData(d => d.startSync()); } catch { /* sync stays off */ }
if (storageProblem) toast('Saved data could not be read. Changes may only last for this session.');
function applyBridge(ok) {
  bridgeState = ok ? 'yes' : 'no';
  const { path } = route();
  if (path === '/') { const input = $('#search'); if (input) { input.placeholder = ok ? 'Search Amazon…' : 'Search your products…'; } if (ok) { filters.query = ''; if (input) input.value = ''; } renderResults(); }
  else if (path === '/cart') updateTransferButton();
  else if (path === '/search' && (!ok || !searchParams(route().params).q)) render();
}
bridge.available().then(applyBridge);
// Firefox injects a newly installed bridge into open tabs: connect without a reload.
rawBridge.onAnnounce(() => {
  if (bridgeState !== 'no') return;
  if (dialog.querySelector('#bridge-setup')) dialog.close();
  const { path } = route();
  if (path === '/' || path === '/cart') applyBridge(true); else { bridgeState = 'yes'; render(); }
  toast('Bare Bridge is connected.');
});
