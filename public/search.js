// Search extras, loaded when a search starts so they stay out of app.js's size budget:
// - Filters: Amazon's own refinements for a search (Brands, Price, Customer Reviews, Delivery Day, Size, …), as the
//   extension read them from Amazon's sidebar. Applying one asks Amazon again with its own refinement string (`rh`), so
//   the results are the ones amazon.com would show.
// - Preload: the next page of results loads quietly while the person looks at this one. Best effort, always silent.
import { searchHash, priceRange, withPrice, imageUrl, searchParams } from './core.js';

const SHOWN_SECTIONS = 6;
const SHOWN_OPTIONS = 8;
const ALWAYS_OPEN = ['p_123', 'p_72', 'p_36']; // brands, customer reviews, price
const dollars = value => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
const priceLabel = ({ min, max }) => min != null && max != null ? `${dollars(min)} – ${dollars(max)}` : min != null ? `${dollars(min)} & above` : `Up to ${dollars(max)}`;

/** `app` is the main script's helpers and search state. */
export function createSearchExtras(app, shown = null) {
  const { esc, icon, empty, searchKey } = app;
  const win = app.win || globalThis; // tests pass a jsdom window
  let open = false, openFor = ''; // the filter panel on narrow screens, closed again for a new query

  /** The filters in effect: what Amazon marks selected, plus a custom price range it may not list. Each links to its removal. */
  function applied(result, { rh }) {
    const out = [];
    for (const s of result.filters ?? []) for (const o of s.options) if (o.selected && !o.q) out.push({ label: o.label, section: s.title, rh: o.rh });
    const price = priceRange(rh);
    if (price && !(result.filters ?? []).some(s => s.key === 'p_36' && s.options.some(o => o.selected))) out.push({ label: priceLabel(price), section: 'Price', rh: withPrice(rh, null, null) });
    return out;
  }

  function priceForm(rh) {
    const range = priceRange(rh) ?? {};
    const field = (name, label, hint, value) => `<label><span class="sr-only">${label}</span><input name="${name}" type="number" inputmode="decimal" min="0" max="100000" step="any" placeholder="${hint}" value="${value ?? ''}"></label>`;
    return `<form class="price-form" id="price-form" aria-label="Custom price range" novalidate>${field('min', 'Minimum price', '$ Min', range.min)}<span aria-hidden="true">–</span>${field('max', 'Maximum price', '$ Max', range.max)}<button class="button secondary" type="submit">Go</button></form>`;
  }

  /** The sidebar's contents. Sections with a choice made, the price, and the first few stay open; long lists fold after 8 (20 small chips). */
  function sidebar(filters, { q, sort, rh }) {
    const href = o => esc(searchHash(o.q ?? q, 1, sort, o.rh));
    const sections = filters.map((s, i) => {
      const compact = s.options.length > 0 && s.options.every(o => o.label.length <= 5); // sizes and counts: a grid of small chips
      const list = options => `<ul class="filter-list${compact ? ' compact' : ''}">${options.map(o => `<li><a class="filter-option${s.multi ? ' check' : ''}" href="${href(o)}" aria-current="${o.selected}">${esc(o.label)}</a></li>`).join('')}</ul>`;
      const shown = compact ? 20 : SHOWN_OPTIONS;
      const more = s.options.slice(shown);
      const chosen = s.options.some(o => o.selected) || (s.key === 'p_36' && Boolean(priceRange(rh)));
      const clear = s.clear ?? (s.key === 'p_36' ? withPrice(rh, null, null) : null);
      return `<details class="filter"${i < SHOWN_SECTIONS || chosen || ALWAYS_OPEN.includes(s.key) ? ' open' : ''}><summary>${esc(s.title)}</summary>
        ${s.options.length ? list(s.options.slice(0, shown)) : ''}${more.length ? `<details class="filter-more"${more.some(o => o.selected) ? ' open' : ''}><summary><span class="more">See ${more.length} more</span><span class="less">See less</span></summary>${list(more)}</details>` : ''}
        ${s.key === 'p_36' ? priceForm(rh) : ''}${clear != null && chosen ? `<a class="text-button filter-clear" href="${esc(searchHash(q, 1, sort, clear))}">Clear</a>` : ''}</details>`;
    }).join('');
    return `<div class="filters-head"><h2>Filters</h2>${rh ? `<a class="text-button" href="${esc(searchHash(q, 1, sort))}">Clear all</a>` : ''}</div>${sections}`;
  }

  /** Removable chips above the results, so applied filters stay visible while the panel is closed. */
  function chips(list, { q, sort }) {
    if (!list.length) return '';
    return `<div class="applied" role="group" aria-label="Applied filters">${list.map(a => `<a class="chip" href="${esc(searchHash(q, 1, sort, a.rh))}" aria-label="Remove filter ${esc(a.section)}: ${esc(a.label)}">${esc(a.label)}${icon('close')}</a>`).join('')}<a class="text-button" href="${esc(searchHash(q, 1, sort))}">Clear all</a></div>`;
  }

  /** The hash for a submitted price form: blank fields leave that end open; reversed bounds are swapped. */
  function priceHash(form, { q, sort, rh }) {
    const read = name => { const value = form.elements[name].value.trim(); const n = Number(value); return value && Number.isFinite(n) && n >= 0 && n <= 100000 ? n : null; };
    let [min, max] = [read('min'), read('max')];
    if (min != null && max != null && min > max) [min, max] = [max, min];
    return searchHash(q, 1, sort, withPrice(rh, min, max));
  }

  win.document.addEventListener('submit', event => {
    if (event.target.id !== 'price-form' || app.route().path !== '/search') return;
    event.preventDefault();
    win.location.hash = priceHash(event.target, searchParams(app.route().params));
  });
  win.document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-action="toggle-filters"]');
    if (!button) return;
    open = !open;
    button.setAttribute('aria-expanded', String(open));
    win.document.querySelector('.search-layout')?.classList.toggle('filters-open', open);
  });

  /** The pieces of a results page that filters add. Empty strings when there are none. */
  function parts(result, params) {
    const { q, sort, rh } = params;
    if (openFor !== q) { open = false; openFor = q; }
    const filters = result.filters ?? [];
    const list = applied(result, params);
    const all = esc(searchHash(q, 1, sort));
    return {
      button: filters.length ? `<button class="button secondary filters-toggle" data-action="toggle-filters" aria-expanded="${open}" aria-controls="filters">${icon('filter')} Filters${list.length ? ` (${list.length})` : ''}</button>` : '',
      // An older Bare Bridge ignores filters and sends none back.
      notice: rh && result.filters === null ? `<div class="status" role="status"><p>These results aren’t filtered. Update Bare Bridge to use filters.</p><div class="status-actions"><a class="button secondary" href="${all}">Show all results</a></div></div>` : '',
      layout: `${filters.length ? ' has-filters' : ''}${open ? ' filters-open' : ''}`,
      aside: filters.length ? `<aside class="filters" id="filters" aria-label="Filters">${sidebar(filters, params)}</aside>` : '',
      chips: chips(list, params),
      empty: rh ? empty('Nothing matches these filters.', 'Remove a filter, or open this search on Amazon.', `<a class="button secondary" href="${all}">Clear filters</a>`) : undefined,
    };
  }

  /** While another page of the same search loads, its filters stay in place (inert) so the page doesn't jump. */
  function loading(shown, params, grid) {
    const [previous, before] = shown ?? [];
    if (before?.q !== params.q || !previous.filters?.length) return grid;
    return `<div class="search-layout has-filters${open ? ' filters-open' : ''}"><aside class="filters" aria-label="Filters" inert>${sidebar(previous.filters, before)}</aside><div class="search-results">${grid}</div></div>`;
  }

  // ---- Preload ----
  const preloading = new Map(); // search key → promise of the result, or null when Amazon didn't answer
  const saveData = () => Boolean(win.navigator.connection?.saveData);

  function warmPhotos(result) {
    const kind = (win.devicePixelRatio || 1) > 1 ? 'card2x' : 'card';
    for (const item of result.items.filter(i => !i.sponsored).slice(0, 8)) {
      const src = imageUrl(item.image, kind);
      if (!src) continue;
      const img = new win.Image();
      img.referrerPolicy = 'no-referrer';
      img.decoding = 'async';
      img.src = src;
    }
  }

  async function preload(params, retry = true) {
    // Waits for the bridge check, so a page painted from the cache before Bare Bridge answers still preloads.
    if (saveData() || !(await app.ready())) return;
    const key = searchKey(params);
    if (preloading.has(key) || app.inflight.has(`s:${key}`)) return;
    const job = (async () => {
      const hit = app.searchCache.get(key);
      if (hit?.fresh) return hit.value;
      const epoch = app.epoch();
      const old = await app.store.get(`search:${key}`);
      if (epoch !== app.epoch()) return null; // the cache was cleared meanwhile
      if (old?.fresh) { app.searchCache.set(key, old.data, old.at); return old.data; }
      try { return await app.fetchSearch(params, true); }
      catch (error) {
        // A low-priority request yields to the person's own requests: try once more if they stay on the page before.
        if (retry && error.code === 'busy') win.setTimeout(() => { if (searchKey(next(here())) === key) preload(params, false); }, 3000);
        return null;
      }
    })().finally(() => preloading.delete(key));
    preloading.set(key, job);
    void job.then(result => { if (result && !saveData()) warmPhotos(result); });
  }
  const here = () => app.route().path === '/search' ? searchParams(app.route().params) : { q: '', page: 0, sort: '', rh: '' };
  const next = params => ({ ...params, page: params.page + 1 });

  /** Starts loading the page after the one shown, if Amazon has one (Bare Bridge serves pages 1–20). */
  function preloadNext(result, params) { if (result.hasNext && params.page < 20) preload(next(params)); }

  const extras = { applied, sidebar, chips, parts, loading, preloadNext, pending: params => preloading.get(searchKey(params)) };

  // ---- Photo warm-up on intent: a moment's hover, a touch or focus on a result starts the product page's photo ----
  const warmLog = [];
  function warmProductPhoto(event) {
    const img = event.target.closest?.('.product')?.querySelector('a.product-art img');
    const id = img?.getAttribute('src')?.match(/\/images\/I\/([A-Za-z0-9+%-]{6,40})\./)?.[1];
    const src = imageUrl(id, 'detail');
    if (!src || saveData() || warmLog.some(entry => entry.src === src)) return;
    const now = Date.now();
    while (warmLog.length && now - warmLog[0].at > 60000) warmLog.shift();
    if (warmLog.length >= 20) return;
    warmLog.push({ src, at: now });
    const photo = new win.Image();
    photo.referrerPolicy = 'no-referrer';
    photo.decoding = 'async';
    photo.src = src;
  }
  let warmTimer;
  win.document.addEventListener('pointerenter', event => {
    if (!event.target.matches?.('.product')) return;
    win.clearTimeout(warmTimer);
    warmTimer = win.setTimeout(() => warmProductPhoto(event), 150);
  }, true);
  win.document.addEventListener('pointerleave', event => { if (event.target.matches?.('.product')) win.clearTimeout(warmTimer); }, true);
  win.document.addEventListener('touchstart', warmProductPhoto, { capture: true, passive: true });
  win.document.addEventListener('focusin', warmProductPhoto);

  // Results painted before this module loaded: defer one microtask so `extras` is assigned in app.js before repainting,
  // unless the route moved, a failed refresh put an error above them, or newer results already replaced them.
  const doc = win.document;
  if (shown && app.paint) {
    Promise.resolve().then(() => {
      const key = searchKey(shown[1]);
      if (searchKey(here()) !== key) return;
      if (!doc.querySelector('#search-body .search-tools') || doc.querySelector('#search-body > .status.error')) return;
      const entry = app.searchCache.get(key);
      if (entry && entry.value !== shown[0]) return;
      app.paint(...shown);
      if (entry?.fresh) preloadNext(...shown);
    });
  }
  return extras;
}
