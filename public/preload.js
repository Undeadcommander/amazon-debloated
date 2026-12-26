// Product preloading, loaded once Bare Bridge answers. Everything goes one at a time through Bare Bridge's single
// low-priority slot, so a person's own requests always go first and Amazon sees an unhurried pace.
// - Intent: a moment's hover (120 ms), a press, touch or focus on a product link loads that product's page data
//   and starts its main photo. The newest intent always goes next.
// - Options: the options a click away on the open product page (its visible tiles) load in the background, a few
//   from each row in turn, before any search results.
// - Search results: once results are on screen, every result's page data loads in the background, the ones on
//   screen first, while the results stay shown and the tab is visible.
// Silent and best effort: Amazon asking for a sign-in or a check stops it for a while; "busy" waits and tries again.
// Nothing preloads on Save-Data; slow connections (3G or worse) keep intent but skip the background queue.
// The next page of results (search.js) shares the slot and goes first: a retry of it waiting for the slot runs before
// anything else, and the background queue holds off while it is in flight.
import { isAsin, imageUrl } from './core.js';

const MAX_OPTIONS = 12; // per product page: each is a whole Amazon page
const STOP_ON = new Set(['verify', 'signin', 'permission', 'no-bridge']);

export function createPreloader({ fetchProduct, productCache, store, inflight, prefetching, rows, detail, shown, ready, search = () => null, win = window,
  hoverMs = 120, startMs = 1000, gapMs = 250, retryMs = 600, restMs = 2 * 60000 }) {
  const doc = win.document;
  const saveData = () => Boolean(win.navigator.connection?.saveData);
  const slow = () => ['slow-2g', '2g', '3g'].includes(win.navigator.connection?.effectiveType);
  let queue = [], queueKey = '';  // background: result ASINs not yet loaded, in page order
  let options = [], optionsKey = ''; // background: ASINs behind the open product's tiles, in turn from each row
  let urgent = [];                 // intent: newest first
  const settled = new Set();       // background results already loaded (or not worth asking again) this session
  let running = false, timer = 0, backoff = 0, busyRun = 0;
  let stoppedUntil = 0; // Amazon asked for a sign-in or a check: wait for the next sign of interest after this
  let restUntil = 0;    // repeated busy answers: resume on our own after this

  /** Loads one product's page data into the caches. Returns 'ok', or the bridge's error code. */
  async function warm(asin) {
    const hit = productCache.get(asin);
    if (hit?.fresh && !hit.value.partial) return 'ok';
    const old = await store.get(`product:${asin}`);
    if (old?.fresh) { productCache.set(asin, old.data, old.at); return 'ok'; }
    if (inflight.has(`p:${asin}`) || prefetching.has(asin)) return 'ok'; // a visit (or another preload) is on it
    const job = fetchProduct(asin, true);
    const shared = job.catch(() => null); // a visit meanwhile reuses this request (see loadProduct in app.js)
    prefetching.set(asin, shared);
    try { await job; return 'ok'; }
    catch (error) { return error?.code ?? 'unavailable'; }
    finally { if (prefetching.get(asin) === shared) prefetching.delete(asin); }
  }

  // Whether the product panel is in view: not behind the settings window, nor (on phones) left for another screen.
  const wideScreen = win.matchMedia?.('(min-width: 861px)');
  const onProduct = () => !/^#\/(settings|how|privacy|diagnostics|import)\b/.test(win.location.hash) && (Boolean(wideScreen?.matches) || doc.body.dataset.screen === 'product');
  const onResults = shown; // on wide screens results stay on screen beside a product
  const cardLink = asin => rows.querySelector(`.product-title[href="#/product/${asin}"]`);
  const asinOf = link => link.getAttribute('href').slice(10).toUpperCase();
  // Results on or near the screen (half a screen either way) go first. No layout reads: the browser tells us.
  const near = new Set();
  let watched = [];
  const watcher = win.IntersectionObserver && new win.IntersectionObserver(entries => {
    for (const entry of entries) near[entry.isIntersecting ? 'add' : 'delete'](asinOf(entry.target));
  }, { rootMargin: '50% 0px' });

  function pick() {
    if (urgent.length) return { asin: urgent.shift(), urgent: true };
    if (doc.hidden || slow()) return null;
    options = options.filter(asin => !settled.has(asin));
    if (options.length && onProduct()) return { asin: options[0], urgent: false };
    if (!onResults()) return null;
    queue = queue.filter(asin => !settled.has(asin));
    const asin = queue.find(asin => near.has(asin)) ?? queue[0];
    return asin ? { asin, urgent: false } : null;
  }

  // A new schedule only ever brings the next run earlier: results repainting never delays a hover's preload.
  let dueAt = Infinity;
  function schedule(ms) {
    const at = Date.now() + ms;
    if (timer && at >= dueAt) return;
    win.clearTimeout(timer);
    dueAt = at;
    timer = win.setTimeout(() => { timer = 0; dueAt = Infinity; pump(); }, ms);
  }

  async function pump() {
    if (running || !ready() || saveData() || Date.now() < stoppedUntil) return;
    if (Date.now() < restUntil) { schedule(restUntil - Date.now() + 50); return; }
    const turn = search()?.nextTurn();
    if (turn) {
      running = true;
      const page = await turn.catch(() => null);
      running = false;
      schedule(page ? 0 : retryMs); // still busy (a person's own requests): give it a moment before the next turn
      return;
    }
    if (!urgent.length && search()?.busy()) { if (queue.length || options.length) schedule(retryMs); return; }
    const job = pick();
    if (!job) return;
    running = true;
    const result = await warm(job.asin).catch(() => 'unavailable');
    running = false;
    if (result === 'busy') {
      // The background slot is taken (a page preload, or a person's own requests) or Amazon is busy: wait, then retry.
      // Six in a row may be Amazon itself slowing down: then rest (two minutes) and resume on our own.
      if (job.urgent && !urgent.includes(job.asin)) urgent.unshift(job.asin);
      if (++busyRun >= 6) { busyRun = backoff = 0; restUntil = Date.now() + restMs; schedule(restMs + 50); return; }
      backoff = Math.min(backoff ? backoff * 2 : retryMs, 15000);
      schedule(backoff);
      return;
    }
    backoff = busyRun = 0;
    if (STOP_ON.has(result)) {
      // Amazon wants a sign-in or a check: stop preloading for five minutes and never retry automatically.
      stoppedUntil = Date.now() + 5 * 60000;
      urgent = [];
      return;
    }
    if (result === 'ok' || !job.urgent) settled.add(job.asin); // a failed result is not asked for again in the background
    if (result === 'ok') warmPhoto(job.asin);
    schedule(urgent.length || search()?.waits?.() ? 0 : gapMs);
  }

  // ---- Photos: the product page's main photo: its own once loaded, before that the tile's or card's ----
  const photoLog = [];
  function warmPhoto(asin, link = cardLink(asin)) {
    const id = productCache.get(asin)?.value.images?.[0] ?? link?.dataset.preview ?? link?.closest('.product')?.querySelector('.product-art img')?.getAttribute('src')?.match(/\/images\/I\/([A-Za-z0-9+%-]{6,40})\./)?.[1];
    const src = imageUrl(id, 'detail');
    if (!src || saveData() || photoLog.some(entry => entry.src === src)) return;
    const now = Date.now();
    while (photoLog.length && now - photoLog[0].at > 60000) photoLog.shift();
    if (photoLog.length >= 60) return;
    photoLog.push({ src, at: now });
    const photo = new win.Image();
    photo.referrerPolicy = 'no-referrer';
    photo.decoding = 'async';
    photo.src = src;
  }

  // ---- Intent ----
  function intent(link) {
    const asin = asinOf(link);
    if (!isAsin(asin) || !ready() || saveData()) return;
    warmPhoto(asin, link);
    urgent = [asin, ...urgent.filter(other => other !== asin)].slice(0, 3);
    if (!running) schedule(0);
  }
  const productLink = event => event.target.closest?.('a[href^="#/product/"]');
  const atOnce = event => { const link = productLink(event); if (link) intent(link); };
  // Hover: the pointer has to move over a link (content redrawn or scrolled under a resting pointer is not interest).
  // Moving between the photo and text inside one link doesn't restart the clock; only leaving the link stops it.
  let hoverTimer, hovered = null;
  doc.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch') return; // touches count on touchstart
    const link = productLink(event);
    if (!link || link === hovered) return;
    win.clearTimeout(hoverTimer);
    hovered = link;
    hoverTimer = win.setTimeout(() => intent(link), hoverMs);
  }, { capture: true, passive: true });
  doc.addEventListener('pointerleave', event => {
    if (event.target !== hovered) return;
    win.clearTimeout(hoverTimer);
    hovered = null;
  }, true);
  doc.addEventListener('pointerdown', atOnce, true);
  doc.addEventListener('touchstart', atOnce, { capture: true, passive: true });
  doc.addEventListener('focusin', atOnce);

  // ---- Search results: follow what is on screen ----
  function collect() {
    const links = onResults() ? [...rows.querySelectorAll('.product-title')] : [];
    if (watcher && (links.length !== watched.length || links.some((link, i) => link !== watched[i]))) {
      watcher.disconnect(); near.clear(); links.forEach(link => watcher.observe(link)); // redrawn cards are new elements
    }
    watched = links;
    const asins = [...new Set(links.map(asinOf))].filter(isAsin);
    const key = asins.join();
    if (key === queueKey) return;
    queueKey = key;
    queue = asins.filter(asin => !settled.has(asin));
    if (queue.length && !running) schedule(startMs);
  }
  // ---- The open product: the options its tiles lead to ----
  function collectOptions() {
    const lanes = (onProduct() ? [...detail.querySelectorAll('.variant-tiles')] : []).map(lane => [...lane.querySelectorAll('.variant-tile:not([hidden], [aria-current])')].map(asinOf));
    const turns = Array.from({ length: Math.max(0, ...lanes.map(lane => lane.length)) }, (_, i) => lanes.map(lane => lane[i])).flat();
    const asins = [...new Set(turns)].filter(isAsin).slice(0, MAX_OPTIONS), key = asins.join();
    if (key === optionsKey) return; // something else on the page changed: never cuts a wait for Amazon short
    optionsKey = key;
    options = asins.filter(asin => !settled.has(asin));
    if (options.length && !running) schedule(startMs);
  }
  let optionsTimer;
  new win.MutationObserver(() => { win.clearTimeout(optionsTimer); optionsTimer = win.setTimeout(collectOptions, 50); })
    .observe(detail, { childList: true, subtree: true });
  let collectTimer;
  new win.MutationObserver(() => { win.clearTimeout(collectTimer); collectTimer = win.setTimeout(collect, 50); })
    .observe(rows, { childList: true, subtree: true });
  win.addEventListener('hashchange', () => { collect(); collectOptions(); });
  wideScreen?.addEventListener?.('change', () => { collect(); collectOptions(); });
  doc.addEventListener('visibilitychange', () => { if (!doc.hidden && (queue.length || options.length) && !running) schedule(startMs); });
  collect();
  collectOptions();
}
