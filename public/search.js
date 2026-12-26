// Search extras, loaded when a search starts so they stay out of app.js's size budget:
// - Filters: Amazon's own refinements for a search (Brands, Price, Customer Reviews, Delivery Day, Size, …), as the
//   extension read them from Amazon's sidebar. Applying one asks Amazon again with its own refinement string (`rh`), so
//   the results are the ones amazon.com would show.
// - Preload: the next page of results loads quietly while the person looks at this one. Best effort, always silent.
// - Instant search (off unless turned on in Your data): a pause while typing loads that search the same way, before Enter.
import { INSTANT_KEY, searchHash, priceRange, withPrice, imageUrl } from './core.js';

const SHOWN_SECTIONS = 6;
const SHOWN_OPTIONS = 8;
const ALWAYS_OPEN = ['p_123', 'p_72', 'p_36']; // brands, customer reviews, price
const STOP_ON = ['verify', 'signin', 'permission', 'no-bridge'];
const dollars = value => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
const priceLabel = ({ min, max }) => min != null && max != null ? `${dollars(min)} – ${dollars(max)}` : min != null ? `${dollars(min)} & above` : `Up to ${dollars(max)}`;

/** `app` is the main script's helpers and search state. */
export function createSearchExtras(app, shown = null, { pauseMs = 400, pickMs = 150, holdMs = 4000, perMinute = 10, stopMs = 5 * 60000 } = {}) {
  const { esc, icon, box, message, searchKey } = app;
  const win = app.win || globalThis; // tests pass a jsdom window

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
    const field = (name, label, hint, value) => `<label><span class="sr-only">${label}</span><input name="${name}" data-key="${name}" type="number" inputmode="decimal" min="0" max="100000" step="any" placeholder="${hint}" value="${value ?? ''}"></label>`;
    return `<form class="price-form" id="price-form" aria-label="Custom price range" novalidate>${field('min', 'Minimum price', '$ Min', range.min)}<span class="muted" aria-hidden="true">to</span>${field('max', 'Maximum price', '$ Max', range.max)}<button class="button secondary" type="submit">Go</button></form>`;
  }

  /** Amazon's filters. Sections with a choice made, the price, and the first few stay open; long lists fold after 8 (20 small ones). */
  function sections(filters, { q, sort, rh }) {
    const href = o => esc(searchHash(o.q ?? q, 1, sort, o.rh));
    return filters.map((s, i) => {
      const compact = s.options.length > 0 && s.options.every(o => o.label.length <= 5); // sizes and counts: four to a row
      const list = options => `<ul class="filter-list${compact ? ' compact' : ''}">${options.map(o => `<li><a class="opt filter-option ${s.multi ? 'check' : 'radio'}" href="${href(o)}" data-key="${esc(`${s.key}:${o.label}`)}" aria-current="${o.selected}">${box}${esc(o.label)}</a></li>`).join('')}</ul>`;
      const shown = compact ? 20 : SHOWN_OPTIONS;
      const more = s.options.slice(shown);
      const chosen = s.options.some(o => o.selected) || (s.key === 'p_36' && Boolean(priceRange(rh)));
      return `<details class="filter" data-key="${esc(s.key)}"${i < SHOWN_SECTIONS || chosen || ALWAYS_OPEN.includes(s.key) ? ' open' : ''}><summary data-key="${esc(s.key)}">${esc(s.title)}${icon('down')}</summary>${s.options.length ? list(s.options.slice(0, shown)) : ''}${more.length ? `<details class="filter-more" data-key="more:${esc(s.key)}"${more.some(o => o.selected) ? ' open' : ''}><summary data-key="more:${esc(s.key)}"><span class="more">See ${more.length} more</span><span class="less">See less</span>${icon('down')}</summary>${list(more)}</details>` : ''}${s.key === 'p_36' ? priceForm(rh) : ''}</details>`;
    }).join('');
  }

  /** Where the option with this `data-key` leads from these results, if they still have it. */
  function choice(result, { q, sort }, key) {
    for (const s of result.filters ?? []) for (const o of s.options) if (`${s.key}:${o.label}` === key) return searchHash(o.q ?? q, 1, sort, o.rh);
    return null;
  }

  /** The filter panel: Amazon's filters, and Bare's own switch for sponsored results. */
  function panel(result, params, { sponsored, on }) {
    const { q, sort, rh } = params, filters = result.filters ?? [];
    return `<div class="sheet-head"><h2>Filters</h2><button class="sq" data-action="close-pop" aria-label="Close filters">${icon('close')}</button></div>
      <div class="filter-scroll sheet-body scroll">${filters.length ? sections(filters, params) : `<p class="muted hint-line">${result.filters === null ? 'Update Bare Bridge to use Amazon’s filters.' : 'Amazon has no filters for this search.'}</p>`}
      <div class="sponsored"><button class="opt switch" role="switch" data-action="toggle-sponsored" data-key="sponsored" aria-checked="${on}">Show sponsored results${sponsored ? ` (${sponsored})` : ''}<i></i></button></div></div>
      <div class="sheet-foot">${rh ? `<a class="button secondary" data-key="clear" href="${esc(searchHash(q, 1, sort))}">Clear</a>` : '<button class="button secondary" disabled>Clear</button>'}<button class="button" data-action="close-pop">Show results</button></div>`;
  }

  /** New results while the panel is open: the same panel with the new choices, where the person left it. */
  function redraw(el, html) {
    const top = el.querySelector('.filter-scroll').scrollTop, was = new Map([...el.querySelectorAll('details')].map(d => [d.dataset.key, d.open]));
    const active = el.ownerDocument.activeElement, inside = el.contains(active), { key } = active.dataset;
    const typed = [...el.querySelectorAll('.price-form input')].filter(input => input.value !== input.defaultValue).map(input => [input.name, input.value]);
    el.innerHTML = html;
    for (const [name, value] of typed) { const input = el.querySelector(`.price-form [name="${name}"]`); if (input) input.value = value; }
    for (const d of el.querySelectorAll('details')) d.open = was.get(d.dataset.key) ?? d.open;
    el.querySelector('.filter-scroll').scrollTop = top;
    if (inside) ([...el.querySelectorAll(':not(details)[data-key]')].find(node => node.dataset.key === key) ?? el.querySelector('.sheet-foot [data-action]')).focus({ preventScroll: true }); // the choice may be gone
  }

  /** Removable chips above the results, so applied filters stay visible while the panel is closed. */
  function chips(result, params) {
    const { q, sort } = params, list = applied(result, params);
    if (!list.length) return '';
    return `<div class="applied" role="group" aria-label="Applied filters">${list.map(a => `<a class="chip" href="${esc(searchHash(q, 1, sort, a.rh))}" aria-label="Remove filter ${esc(a.section)}: ${esc(a.label)}">${esc(a.label)}${icon('close')}</a>`).join('')}<a class="text-button" href="${esc(searchHash(q, 1, sort))}">Clear all</a></div>`;
  }
  /** An older Bare Bridge ignores filters and sends none back: say so. */
  const notice = (result, { q, sort, rh }) => rh && result.filters === null ? `<div class="status small" role="status"><p>These results aren’t filtered. Update Bare Bridge to use filters.</p><div class="status-actions"><a class="button secondary" href="${esc(searchHash(q, 1, sort))}">Show all results</a></div></div>` : '';
  /** What an empty page says when filters are on. */
  const nothing = ({ q, sort, rh }) => rh ? message('Nothing matches these filters.', 'Remove a filter, or open this search on Amazon.', `<a class="button" href="${esc(searchHash(q, 1, sort))}">Clear filters</a>`) : undefined;
  /** How many filters are on. `last` is [result, its params]; until those match, the count comes from the last results. */
  const count = (last, params) => last && params.rh && last[1].q === params.q ? applied(last[0], params).length : 0;

  /** The hash for a submitted price form: blank fields leave that end open; reversed bounds are swapped. */
  function priceHash(form, { q, sort, rh }) {
    const read = name => { const value = form.elements[name].value.trim(); const n = Number(value); return value && Number.isFinite(n) && n >= 0 && n <= 100000 ? n : null; };
    let [min, max] = [read('min'), read('max')];
    if (min != null && max != null && min > max) [min, max] = [max, min];
    return searchHash(q, 1, sort, withPrice(rh, min, max));
  }

  win.document.addEventListener('submit', event => {
    if (event.target.id !== 'price-form') return;
    event.preventDefault();
    for (const input of event.target.querySelectorAll('input')) input.defaultValue = input.value; // no longer being typed
    const params = app.current();
    if (params) win.location.hash = priceHash(event.target, params);
  });

  // ---- Preload ----
  const preloading = new Map(); // search key → promise of the result, or null when Amazon didn't answer
  const retrying = new Map();   // search key → retry waiting after a busy answer: { params, tries }
  const saveData = () => Boolean(win.navigator.connection?.saveData);

  function warmPhotos(result) {
    for (const item of result.items.filter(i => !i.sponsored).slice(0, 8)) {
      const src = imageUrl(item.image, 'card');
      if (!src) continue;
      const img = new win.Image();
      img.referrerPolicy = 'no-referrer';
      img.decoding = 'async';
      img.src = src;
    }
  }

  async function preload(params, tries = 3) {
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
      if (key === typedKey) { // an early search about to be sent (retries count too)
        asked = asked.filter(at => Date.now() - at < 60000);
        if (asked.length >= perMinute) { typedKey = ''; return null; }
        asked.push(Date.now());
      }
      try { return await app.fetchSearch(params, true); }
      catch (error) {
        if (STOP_ON.includes(error.code)) stoppedUntil = Date.now() + stopMs;
        // A low-priority request yields to the person's own requests: try again (up to three times) while they stay on
        // the page before. Meanwhile product preloading waits (see busy() and preload.js), so the slot frees up.
        // preload.js runs a waiting retry the moment the background slot frees up (nextTurn); this timer is the fallback.
        if (tries && error.code === 'busy') {
          const entry = { params, tries: tries - 1 };
          retrying.set(key, entry);
          win.setTimeout(() => { if (retrying.get(key) === entry) { retrying.delete(key); retry(key, entry); } }, 1200);
        }
        return null;
      }
    })().finally(() => { preloading.delete(key); if (waiting) void early(); });
    preloading.set(key, job);
    void job.then(result => { if (result && !saveData()) warmPhotos(result); });
    return job;
  }
  /** Whether a waiting retry is still of use: the person is on the page before it, or has exactly this typed. */
  const wanted = key => { const now = typed(); return searchKey(next(here())) === key || Boolean(now && searchKey(now) === key); };
  const retry = (key, { params, tries }) => wanted(key) ? preload(params, tries).then(result => result ?? null) : Promise.resolve(null);
  /** The next waiting search's turn in the background slot, before any product preload: a promise, or null if none waits. */
  function nextTurn() {
    for (const [key, entry] of retrying) {
      retrying.delete(key);
      if (wanted(key)) return retry(key, entry);
    }
    return null;
  }
  const here = () => app.here() ?? { q: '', page: 0, sort: '', rh: '' }; // the search on screen, if any
  const next = params => ({ ...params, page: params.page + 1 });

  /** Starts loading the page after the one shown, if Amazon has one (Bare Bridge serves pages 1–20). */
  function preloadNext(result, params) { if (result.hasNext && params.page < 20 && app.here()) preload(next(params)); } // not behind the settings window

  // ---- Instant search ----
  // Amazon sees these searches with the person's own session although they never pressed Enter: hence off by default, and
  // the switch in data.js and privacy.html say so. One at a time (Bare Bridge's low-priority slot), at most `perMinute`.
  const field = win.document.querySelector('#search');
  let typedKey = '', typedTimer, asked = [], stoppedUntil = 0, loading = false, waiting = false, holdUntil = 0, pointed = null;
  const instant = () => {
    try { return win.localStorage.getItem(INSTANT_KEY) === 'on' && win.document.activeElement === field && Date.now() >= stoppedUntil; } catch { return false; /* no storage: off */ }
  };
  /** What would be searched for right now: the suggestion pointed at or chosen with the arrow keys, else what is typed. Null when it shouldn't load early. */
  function typed() {
    const option = pointed?.isConnected ? pointed : win.document.getElementById(field.getAttribute('aria-activedescendant') ?? '');
    const q = (option?.textContent ?? field.value).trim().slice(0, 200);
    return instant() && q.length >= 3 ? { q, page: 1, sort: '', rh: '' } : null;
  }
  async function early() {
    waiting = false;
    const params = typed(), key = params && searchKey(params);
    if (!params || key === typedKey) return;
    if (loading || preloading.size) { waiting = true; return; } // runs again, with what is typed by then, once that one ends
    loading = true;
    typedKey = key;
    const result = await preload(params).catch(() => null);
    loading = false;
    if (waiting) void early();
    else if (result) void nextTurn(); // a next-page preload that found the slot taken
  }
  const soon = ms => { win.clearTimeout(typedTimer); waiting = false; typedTimer = win.setTimeout(early, ms); };
  // While someone is typing, background product preloads leave the slot free, so the early search needn't wait for one.
  const hold = () => { holdUntil = Date.now() + holdMs; };
  const onInput = () => { pointed = null; hold(); soon(pauseMs); };
  field?.addEventListener('focus', hold);
  field?.addEventListener('input', onInput);
  // After app.js has moved the highlight. The pointer has to move: a list opening under a resting one is not interest.
  field?.addEventListener('keydown', event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { pointed = null; hold(); soon(pickMs); } });
  win.document.addEventListener('pointermove', event => {
    const option = event.target.closest?.('#suggest-list [role="option"]') ?? null;
    if (option === pointed) return;
    pointed = option;
    if (option) { hold(); soon(pickMs); }
  }, { passive: true });
  win.addEventListener('hashchange', () => { win.clearTimeout(typedTimer); waiting = false; typedKey = ''; pointed = null; holdUntil = 0; });
  if (field?.value) onInput(); // this module loads as typing starts

  const extras = { applied, count, sections, choice, panel, redraw, chips, notice, nothing, preloadNext, pending: params => preloading.get(searchKey(params)),
    busy: () => preloading.size > 0 || (Date.now() < holdUntil && instant()), waits: () => retrying.size > 0, nextTurn }; // a next-page preload goes before product preloads (see preload.js)

  // Results painted before this module loaded: defer one microtask so `extras` is assigned in app.js before repainting,
  // unless the route moved, a failed refresh put an error above them, or newer results already replaced them.
  const doc = win.document;
  if (shown && app.paint) {
    Promise.resolve().then(() => {
      const key = searchKey(shown[1]);
      const now = app.current();
      if (!now || searchKey(now) !== key) return;
      if (!doc.querySelector('#rows > .product:not(.skeleton), #rows > .empty') || doc.querySelector('#rows > .status.error')) return;
      const entry = app.searchCache.get(key);
      if (entry && entry.value !== shown[0]) return;
      app.paint(...shown);
      if (entry?.fresh) preloadNext(...shown);
    });
  }
  return extras;
}
