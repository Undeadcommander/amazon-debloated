import { STORAGE_KEY, MAX_ITEMS, MAX_QUANTITY, MAX_PRODUCTS, emptyState, normalizeState, isAsin, parseAsin, amazonProductUrl, amazonSearchUrl, cartSummary, filterProducts, imageUrl, snapshot, shell, cleanSearch, cleanProduct, cleanSuggestions, createCache, parseRoute, searchParams, searchHash, SORTS } from './core.js';
import { createBridge } from './bridge.js';
import { createStore, FRESH_MS } from './cache.js';
import { diagnosticsHtml } from './diagnostics.js';

const $ = selector => document.querySelector(selector);
const main = $('#main');
const dialog = $('#dialog');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = name => `<svg class="icon" aria-hidden="true"><use href="./icons.svg#${name}"/></svg>`;
const money = value => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const AMAZON_HOME = 'https://www.amazon.com/';
const CART_URL = 'https://www.amazon.com/gp/cart/view.html';
const external = (href, label, cls = 'button secondary') => `<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${label} <span aria-hidden="true">↗</span></a>`;
const ERRORS = {
  verify: 'Amazon wants to confirm this browser. Open Amazon once, then come back and try again.',
  signin: 'Amazon is asking you to sign in. Sign in on Amazon, then come back and try again.',
  busy: 'Amazon is busy. Try again in a minute.',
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
let lastResults = null;
let backHref = '#/';
let currentProduct = null;
let suggest = { items: [], active: -1, seq: 0, timer: 0 };
let syncTimer;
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
function thumb(image, kind = 'card') {
  const src = imageUrl(image, kind);
  if (!src) return '<svg class="thumb" aria-hidden="true" viewBox="0 0 300 230"><use href="./products.svg#package"/></svg>';
  const size = { card: 320, detail: 600, thumb: 100 }[kind];
  return `<img class="thumb" src="${src}"${kind === 'card' ? ` srcset="${src} 1x, ${imageUrl(image, 'card2x')} 2x"` : ''} width="${size}" height="${size}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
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

function card(p, listId) {
  const image = p.image ?? p.images?.[0] ?? null;
  return `<article class="product">
    <a class="${artClass(image)}" href="#/product/${p.id}" aria-label="View ${esc(p.title)}">${thumb(image)}</a>
    ${p.badge ? `<span class="badge">${esc(p.badge)}</span>` : ''}
    <button class="icon-button save ${saved(p.id) ? 'saved' : ''}" data-action="save" data-id="${p.id}" aria-label="Save ${esc(p.title)} to a list">${icon('bookmark')}</button>
    ${p.brand ? `<p class="product-brand">${esc(p.brand)}</p>` : '<p class="product-brand">&nbsp;</p>'}
    <a class="product-title" href="#/product/${p.id}">${esc(p.title)}</a>
    ${ratingHtml(p)}
    <div class="product-bottom">${priceHtml(p, p.note !== undefined && p.price != null ? 'Price when saved' : '')}<button class="add-cart" data-action="add-cart" data-id="${p.id}" aria-label="Add ${esc(p.title)} to cart">${icon('plus')} Add to cart</button></div>
    ${listId ? `<button class="text-button remove-from-list" data-action="remove-list-item" data-list="${listId}" data-id="${p.id}">Remove from list</button>` : ''}
  </article>`;
}

function empty(title, text, actions = '', symbol = 'search') {
  return `<div class="empty">${icon(symbol)}<h2>${esc(title)}</h2><p>${esc(text)}</p>${actions}</div>`;
}

function errorBlock(code, openUrl, retry = true) {
  const extra = code === 'verify' || code === 'signin' ? external(AMAZON_HOME, 'Open Amazon', 'button') : '';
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
  <div id="products" class="grid"></div></section>
  <p class="end-note">${icon('check')} No ads. No rabbit holes. Just what you came for.</p>`;
  renderResults();
}

function renderResults() {
  const hint = $('#search-hint');
  if (hint) hint.innerHTML = hintHtml();
  const notice = $('#home-notice');
  if (notice) notice.innerHTML = `<div class="notice">${icon('leaf')}<span><strong>Your quiet corner of Amazon.</strong> No account, no API key, no ads, no affiliate tags.${bridgeState === 'no' ? ' Add Bare Bridge to search Amazon live.' : ''}</span>${bridgeState === 'no' ? '<button class="text-button" data-action="setup">Set up live search</button>' : ''}</div>`;
  const products = filterProducts(state.products, filters);
  $('#result-count').textContent = state.products.length ? `${products.length} ${products.length === 1 ? 'product' : 'products'}` : '';
  $('#catalog-title').textContent = filters.query ? `Results for “${filters.query}”` : 'Your products';
  const search = bridgeState === 'yes' ? '' : external(filters.query.trim() ? amazonSearchUrl(filters.query) : AMAZON_HOME, 'Search on Amazon');
  $('#products').innerHTML = products.length ? products.map(p => card(p)).join('') : state.products.length
    ? empty('Nothing saved matches that.', 'Try another word, or look on Amazon and add the product link here.', `<button class="button" data-action="import">${icon('plus')} Add a product link</button>${search}`)
    : empty('Start with one good find.', bridgeState === 'yes' ? 'Search Amazon above, then add to cart or save what you like. It stays on this device.' : 'Search Amazon, copy the product link, and add it here. Install Bare Bridge to search Amazon live.', `<button class="button" data-action="import">${icon('plus')} Add a product link</button>${bridgeState === 'yes' ? '' : `${search}<button class="button secondary" data-action="setup">Set up live search</button>`}`, 'bag');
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

async function renderSearch(id) {
  const { q, page, sort } = searchParams(route().params);
  if (sponsoredFor !== q) { sponsoredFor = q; showSponsored = false; }
  if (bridgeState === 'no') {
    main.innerHTML = `<div class="page-head"><div><div class="eyebrow muted">Search</div><h1>${q ? `Search for “${esc(q)}”` : 'Search Amazon'}</h1><p>Live results need the free Bare Bridge extension. Without it you can still search on Amazon and add product links here.</p></div></div>
      <div class="status-actions solo">${external(q ? amazonSearchUrl(q) : AMAZON_HOME, 'Search on Amazon', 'button')}<button class="button secondary" data-action="setup">Set up Bare Bridge</button><button class="button secondary" data-action="import">${icon('plus')} Add a product link</button></div>`;
    return;
  }
  main.innerHTML = `<section class="search-head">${searchForm(q)}</section><p id="sync" class="sync" role="status"></p><div id="search-body"></div>`;
  const body = $('#search-body');
  if (!q) { body.innerHTML = empty('What are you looking for?', 'Type a few words above. Results come straight from Amazon, without the noise.'); return; }
  const key = `${q.toLowerCase()}|${page}|${sort}`;
  let hit = searchCache.get(key);
  if (!hit) {
    body.innerHTML = `<p class="sr-only" role="status">Searching Amazon…</p>${skeleton()}`;
    const old = await store.get(`search:${key}`);
    if (id !== renderId) return;
    if (old) { searchCache.set(key, old.data, old.at); hit = searchCache.get(key); }
  }
  if (hit) paintResults(hit.value, q, page, sort);
  if (hit?.fresh) return;
  if (hit) setSync('Checking for updates…', id);
  const epoch = cacheEpoch;
  once(`s:${key}`, async () => {
    const result = cleanSearch(await bridge.request('search', { q, page, sort }), q, page, sort);
    if (!result) throw fail('unavailable');
    if (epoch === cacheEpoch) {
      searchCache.set(key, result);
      void store.set(`search:${key}`, result);
      for (const item of result.items) { const known = productCache.get(item.id); if (!known || known.value.partial) productCache.set(item.id, { ...shell(item), partial: true }); }
    }
    return result;
  }).then(result => {
    if (id !== renderId) return;
    if (!hit || JSON.stringify(result) !== JSON.stringify(hit.value)) paintResults(result, q, page, sort);
    if (hit) setSync('Updated just now', id, true);
  }, error => {
    if (id !== renderId) return;
    if (error.code === 'no-bridge') { bridgeState = 'no'; render(); return; }
    if (hit) { setSync('', id); $('#search-body').insertAdjacentHTML('afterbegin', errorBlock(error.code, amazonSearchUrl(q))); return; }
    $('#search-body').innerHTML = errorBlock(error.code, amazonSearchUrl(q));
  });
}

function paintResults(result, q, page, sort) {
  const body = $('#search-body');
  if (!body) return;
  viewItems = new Map(result.items.map(i => [i.id, i]));
  lastResults = [result, q, page, sort];
  const sponsored = result.items.filter(i => i.sponsored).length;
  const items = result.items.filter(i => showSponsored || !i.sponsored);
  const link = p => `${searchHash(q, p, sort)}`;
  body.innerHTML = `<div class="search-tools"><h1 class="results-title">Results for “${esc(q)}”</h1><span id="result-count" role="status" aria-live="polite">${items.length} ${items.length === 1 ? 'result' : 'results'} · page ${page}</span>
    <div class="catalog-tools">${sponsored ? `<button class="text-button" data-action="toggle-sponsored" aria-pressed="${showSponsored}">${showSponsored ? 'Hide' : 'Show'} ${sponsored} sponsored</button>` : ''}<label class="sr-only" for="sort">Sort results</label><select id="sort">${SORTS.map(([value, label]) => `<option value="${value}" ${value === sort ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select>${external(amazonSearchUrl(q), 'Open on Amazon', 'text-button')}</div></div>
    <div class="grid">${items.length ? items.map(p => card(p)).join('') : empty('Nothing to show here.', 'Try different words, or open this search on Amazon.', external(amazonSearchUrl(q), 'Open on Amazon', 'button secondary'))}</div>
    ${page > 1 || result.hasNext ? `<nav class="pager" aria-label="Pages">${page > 1 ? `<a class="button secondary" href="${link(page - 1)}" rel="prev">← Previous</a>` : '<span></span>'}<span class="muted">Page ${page}</span>${result.hasNext ? `<a class="button secondary" href="${link(page + 1)}" rel="next">Next →</a>` : '<span></span>'}</nav>` : ''}`;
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
    <div class="grid">${list.items.length ? list.items.map(productById).filter(Boolean).map(p => card(p, list.id)).join('') : empty('Good things go here.', 'Use the bookmark on any product to save it to this list.', '<a class="button" href="#/">Browse products</a>', 'bookmark')}</div>`;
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
  <section class="detail"><div class="gallery"><div class="${artClass(image)}" id="gallery-main">${image ? thumbBig(image, p.title) : thumb(null)}</div>${p.images.length > 1 ? `<div class="thumbs" role="group" aria-label="Product images">${p.images.map((img, i) => `<button class="thumb-btn" data-action="gallery" data-index="${i}" aria-label="Image ${i + 1} of ${p.images.length}" aria-pressed="${i === 0}">${thumb(img, 'thumb')}</button>`).join('')}</div>` : ''}</div>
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

function showSetup() {
  openDialog('Set up Bare Bridge', `<p>Bare Bridge is a small extension that lets Bare search Amazon live and send your cart to Amazon, using your own browser. No account, no API key, no affiliate tags.</p>
    <ol class="transfer-steps">
      <li><a href="./bare-cart-helper.zip" download>Download Bare Bridge</a> and extract the ZIP.</li>
      <li>On desktop Chrome or Edge, open <code>chrome://extensions</code> or <code>edge://extensions</code>, turn on <strong>Developer mode</strong>, then select <strong>Load unpacked</strong>.</li>
      <li>Choose the extracted folder containing <code>manifest.json</code>, then reload Bare.</li>
    </ol>
    <p>Store listings for Chrome, Edge and Firefox are coming soon. Until then, you can use <strong>View on Amazon</strong> beside each item.</p>
    <div class="form-actions"><button class="button" data-action="close-dialog">Done</button></div>`);
}

// ---- Your data, backups and cart links live in data.js, loaded on first use (actions named "data:…") ----
let dataTools, dataLoad;
function withData(run) {
  if (dataTools) return run(dataTools); // synchronous once loaded, so clicks keep their user activation
  dataLoad ??= import('./data.js').then(m => dataTools = m.createDataTools({
    get state() { return state; }, set state(next) { state = next; storageProblem = false; updateNav(); changed(); }, get storageProblem() { return storageProblem; },
    render, toast, openDialog, dialog, main, route, clearCache, productById, esc, thumb, priceHtml, artClass, empty,
  }), () => { dataLoad = null; toast('Couldn’t load this part of Bare. Check your connection and try again.'); });
  return dataLoad.then(tools => tools && run(tools));
}

// ---- Diagnostics (#/diagnostics): local only, and free of queries and ASINs ----
async function renderDiagnostics(id) {
  const [ping, entries, estimate] = await Promise.all([
    rawBridge.request('ping', {}, { timeout: 1500 }).catch(() => null),
    store.count(),
    Promise.resolve(navigator.storage?.estimate?.()).catch(() => null),
  ]);
  if (id === renderId) main.innerHTML = diagnosticsHtml({ ping, entries, estimate, persistent: store.persistent, log: bridgeLog }, esc);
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
  dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${esc(title)}</h2><button class="icon-button" data-action="close-dialog" aria-label="Close dialog">${icon('close')}</button></div>${body}`;
  if (!dialog.open) dialog.showModal();
  const field = dialog.querySelector('input:not([readonly])');
  if (field) field.focus();
}

function importDialog(product) {
  openDialog(product ? 'Edit your product' : 'A good find? Keep it.', `<p>Paste an Amazon US product link or ASIN. Add a name to make it easy to find later. Details stay on this device.</p><form id="import-form" data-edit="${product?.id || ''}"><label>Amazon link or ASIN<input name="link" required maxlength="2000" placeholder="https://www.amazon.com/dp/…" value="${product?.id || ''}" ${product ? 'readonly' : ''}><small>Short links like a.co need to be opened first.</small></label><label>Product name <span class="muted">(optional)</span><input name="title" maxlength="180" placeholder="e.g. The headphones I’ve been looking for" value="${esc(product?.title || '')}"></label><label>Reference price in USD <span class="muted">(optional)</span><input name="price" type="number" inputmode="decimal" min="0" max="1000000" step="0.01" placeholder="0.00" value="${product?.price ?? ''}"></label><label>A note for later <span class="muted">(optional)</span><textarea name="note" maxlength="500" placeholder="Color, size, or why you liked it…">${esc(product?.note || '')}</textarea></label><p class="form-error" role="alert" id="form-error"></p><div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button><button class="button" type="submit">${product ? 'Save changes' : 'Add product'} ${icon('arrow')}</button></div></form>`);
}

function listDialog(list, productId = '') {
  openDialog(list ? 'Rename your list' : 'Make a little space.', `<form id="list-form" data-id="${list?.id || ''}" data-product="${productId}"><label>List name<input name="name" required maxlength="60" placeholder="e.g. A better desk" value="${esc(list?.name || '')}"></label><p class="form-error" role="alert" id="form-error"></p><div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button><button class="button" type="submit">${list ? 'Save name' : 'Create list'}</button></div></form>`);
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
  if (!button || button.disabled) return;
  const { action, id, list: listId } = button.dataset;
  if (action === 'close-dialog') dialog.close();
  if (action === 'import') importDialog();
  if (action === 'setup') showSetup();
  if (action === 'retry') render();
  if (action === 'toggle-sponsored' && lastResults) { showSponsored = !showSponsored; paintResults(...lastResults); $('[data-action="toggle-sponsored"]')?.focus(); }
  if (action === 'gallery' && currentProduct) {
    const image = currentProduct.images[Number(button.dataset.index)];
    const big = $('#gallery-main img');
    if (image && big) { big.src = imageUrl(image, 'detail'); main.querySelectorAll('.thumb-btn').forEach(b => b.setAttribute('aria-pressed', String(b === button))); }
  }
  if (action === 'edit-product') importDialog(productById(id));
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
  if (action === 'new-list') listDialog(null, button.dataset.product || '');
  if (action === 'rename-list') listDialog(state.lists.find(l => l.id === id));
  if (action === 'toggle-list') {
    const list = state.lists.find(l => l.id === listId);
    if (!list.items.includes(id) && !ensureSaved(id)) return;
    if (list.items.includes(id)) list.items = list.items.filter(item => item !== id); else list.items.push(id);
    persist();
    if (route().path.startsWith('/lists')) render(); else main.querySelectorAll('.save').forEach(b => b.classList.toggle('saved', saved(b.dataset.id)));
    saveDialog(id);
    dialog.querySelector(`[data-list="${listId}"]`)?.focus();
  }
  if (action === 'remove-list-item') {
    const list = state.lists.find(l => l.id === listId);
    list.items = list.items.filter(item => item !== id);
    persist(); render();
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
    persist(); dialog.close(); location.hash = '/';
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
  if (action === 'about') openDialog('Shopping, with some space.', `<p>Bare is a small, independent client for Amazon US. No account, no API key, no ads, no affiliate tags.</p><div class="about-step"><h3>01 / Find something worth keeping</h3><p>With the free Bare Bridge extension, Bare searches Amazon live from your own browser and shows quiet, ad-free results. Without it, search on Amazon and add the product link here.</p></div><div class="about-step"><h3>02 / Make it yours</h3><p>Save products, organize them into lists, and add a note. Everything stays in this browser; clearing site data removes your saved items.</p></div><div class="about-step"><h3>03 / Finish on Amazon</h3><p>Bare Bridge sends your items and quantities to your Amazon cart. You can also open each listing and add it yourself. Review your Amazon cart before paying.</p></div><div class="form-actions"><button class="button" data-action="close-dialog">Got it</button></div>`);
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
    const { q } = searchParams(route().params);
    location.hash = searchHash(q, 1, target.value);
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
  const data = new FormData(form);
  if (form.id === 'import-form') {
    try {
      const id = parseAsin(data.get('link'));
      const existing = savedProduct(id);
      if (!existing && state.products.length >= MAX_PRODUCTS) throw new Error('This device already has 1,000 products. Remove a product before adding another.');
      const known = existing || (lookup(id) && snapshot(lookup(id)));
      const priceText = String(data.get('price')).trim();
      const price = priceText ? Number(priceText) : null;
      if (price != null && (!Number.isFinite(price) || price < 0 || price > 1000000)) throw new Error('Enter a valid price between 0 and 1,000,000.');
      const editing = Boolean(form.dataset.edit);
      const product = snapshot({ id, title: String(data.get('title')).trim() || (editing ? `Amazon product ${id}` : known?.title || `Amazon product ${id}`), brand: known?.brand ?? null, image: known?.image ?? null, price: !editing && !priceText && known ? known.price : price == null ? null : Math.round(price * 100) / 100 }, String(data.get('note')).trim() || (!editing ? existing?.note || '' : ''));
      if (existing) Object.assign(existing, product); else state.products.unshift(product);
      persist(); dialog.close();
      if (route().path === `/product/${id}`) render(); else location.hash = `/product/${id}`;
      if (!storageProblem) toast(existing ? 'Product updated.' : 'Your product is ready.');
    } catch (error) { $('#form-error').textContent = error.message; }
  }
  if (form.id === 'list-form') {
    const name = String(data.get('name')).trim();
    if (!name) { $('#form-error').textContent = 'Give your list a name.'; return; }
    if (!form.dataset.id && state.lists.length >= 100) { $('#form-error').textContent = 'You can keep up to 100 lists on this device.'; return; }
    if (state.lists.some(l => l.name.toLowerCase() === name.toLowerCase() && l.id !== form.dataset.id)) { $('#form-error').textContent = 'A list already has that name.'; return; }
    if (form.dataset.product && !ensureSaved(form.dataset.product)) return;
    const list = form.dataset.id ? state.lists.find(l => l.id === form.dataset.id) : { id: crypto.randomUUID(), name, items: [] };
    list.name = name;
    if (form.dataset.product && !list.items.includes(form.dataset.product)) list.items.push(form.dataset.product);
    if (!form.dataset.id) state.lists.push(list);
    persist(); dialog.close(); render();
    if (!storageProblem) toast(form.dataset.product ? `Saved to ${name}.` : 'List saved.');
  }
});

document.addEventListener('change', event => { if (event.target.id === 'restore-file') void withData(d => d.chooseBackup(event.target)); });

dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
});
document.addEventListener('mousedown', event => { if (event.target.closest('#suggest-list')) event.preventDefault(); });
document.addEventListener('focusout', event => { if (event.target.id === 'search') closeSuggest(); });
document.addEventListener('keydown', event => {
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
bridge.available().then(ok => {
  bridgeState = ok ? 'yes' : 'no';
  const { path } = route();
  if (path === '/') { const input = $('#search'); if (input) { input.placeholder = ok ? 'Search Amazon…' : 'Search your products…'; } if (ok) { filters.query = ''; if (input) input.value = ''; } renderResults(); }
  else if (path === '/cart') updateTransferButton();
  else if (path === '/search' && (!ok || !searchParams(route().params).q)) render();
});
