export const STORAGE_KEY = 'bare-shopping-v1';
export const INSTANT_KEY = 'bare-instant-v1'; // 'on' when the person chose Instant search (Your data)
export const MAX_ITEMS = 50;
export const MAX_QUANTITY = 99;
export const MAX_PRODUCTS = 1000;
export const emptyState = () => ({ products: [], lists: [{ id: 'saved', name: 'Saved for later', items: [] }], cart: [] });

const ASIN_RE = /^[A-Z0-9]{10}$/;
const IMAGE_RE = /^[A-Za-z0-9+%-]{6,40}$/;
export const isAsin = value => typeof value === 'string' && ASIN_RE.test(value);
export const isImageId = value => typeof value === 'string' && IMAGE_RE.test(value);

export function parseAsin(input) {
  const value = String(input).trim();
  if (/^[A-Z0-9]{10}$/i.test(value)) return value.toUpperCase();
  let url;
  try { url = new URL(value); } catch { throw new Error('Paste a 10-character ASIN or a full Amazon.com product link.'); }
  if (url.protocol !== 'https:' || !['amazon.com', 'www.amazon.com', 'smile.amazon.com', 'm.amazon.com'].includes(url.hostname) || url.username || url.password || url.port) {
    throw new Error('Use an https://www.amazon.com product link. Short links need to be opened on Amazon first.');
  }
  const match = url.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:\/|$)/i);
  if (!match) throw new Error('This link does not contain a product ASIN. Open the product on Amazon and copy its full link.');
  return match[1].toUpperCase();
}

export function amazonProductUrl(asin) { return `https://www.amazon.com/dp/${parseAsin(asin)}`; }
export function amazonSearchUrl(query, rh = '') {
  const params = new URLSearchParams({ k: query.trim() || 'everyday essentials' });
  if (rh) params.set('rh', rh);
  return `https://www.amazon.com/s?${params}`;
}

const IMAGE_SIZES = { card: '_AC_UL320_', card2x: '_AC_UL640_', detail: '_AC_SL1000_', zoom: '_AC_SL1500_', thumb: '_AC_US100_', swatch: '_AC_US160_' };
/** Builds an Amazon image URL from a validated ImageId. Raw URLs are never accepted. */
export function imageUrl(id, kind = 'card') {
  return isImageId(id) && IMAGE_SIZES[kind] ? `https://m.media-amazon.com/images/I/${id}.${IMAGE_SIZES[kind]}.jpg` : null;
}

// ---- Defensive value cleaners (stored state and bridge data share them) ----
const str = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const orNull = (value, max) => str(value, max) || null;
const num = (value, max = 1000000) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
const list = (value, max) => Array.isArray(value) ? value.slice(0, max) : [];

/** A saved product is a small snapshot: it keeps working offline. */
export function snapshot(p, note = '') {
  return { id: p.id, title: str(p.title, 180) || `Amazon product ${p.id}`, brand: p.brand === 'Your product' ? null : orNull(p.brand, 80), price: num(p.price), image: isImageId(p.image) ? p.image : isImageId(p.images?.[0]) ? p.images[0] : null, note: String(note).slice(0, 500) };
}

/** A product-shaped object for views that only know a snapshot or a search card. */
export function shell(p) {
  return { id: p.id, title: str(p.title, 300) || `Amazon product ${p.id}`, brand: orNull(p.brand, 80), price: num(p.price), listPrice: num(p.listPrice), rating: num(p.rating, 5), reviews: num(p.reviews, 1e9), images: isImageId(p.image) ? [p.image] : [], bullets: [], details: [], breadcrumbs: [], availability: null, buyable: null, soldBy: null, shipsFrom: null, coupon: null, variants: null };
}

export function normalizeState(input) {
  if (!input || typeof input !== 'object') return emptyState();
  const products = [];
  for (const p of list(input.products, MAX_PRODUCTS)) {
    if (!p || !isAsin(p.id) || products.some(x => x.id === p.id)) continue;
    products.push(snapshot(p, typeof p.note === 'string' ? p.note : ''));
  }
  const validId = id => typeof id === 'string' && products.some(p => p.id === id);
  const lists = [];
  for (const l of list(input.lists, 100)) {
    if (!l || typeof l.id !== 'string' || !/^[\w-]{1,60}$/.test(l.id) || lists.some(x => x.id === l.id)) continue;
    lists.push({ id: l.id, name: String(l.name || 'Untitled list').slice(0, 60), items: [...new Set(list(l.items, 1e6).filter(validId))].slice(0, 1000) });
  }
  const cart = [];
  for (const c of list(input.cart, 1e6)) {
    if (!c || !validId(c.id) || cart.some(x => x.id === c.id) || cart.length >= MAX_ITEMS) continue;
    cart.push({ id: c.id, quantity: Math.min(MAX_QUANTITY, Math.max(1, Math.trunc(Number(c.quantity)) || 1)) });
  }
  return { products, lists: lists.length ? lists : emptyState().lists, cart };
}

// ---- Backups and merging (no account, no server) ----
export const BACKUP_FORMAT = 'bare-backup';
export const MAX_BACKUP_BYTES = 1048576;
export const MAX_LISTS = 100;
const MAX_LIST_ITEMS = 1000;

export function makeBackup(state, now = new Date()) {
  return { format: BACKUP_FORMAT, version: 1, exportedAt: now.toISOString(), data: normalizeState(state) };
}

/** Parses a backup file's text. Throws an Error with a message fit for the user. */
export function readBackup(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { raw = null; }
  if (!raw || typeof raw !== 'object' || raw.format !== BACKUP_FORMAT || !raw.data || typeof raw.data !== 'object') throw new Error('This file is not a Bare backup.');
  if (raw.version !== 1) throw new Error('This backup was made by a newer version of Bare. Reload Bare and try again.');
  return normalizeState(raw.data);
}

/**
 * Adds everything in `incoming` that `local` lacks. Local products keep their own details, lists are matched by id and
 * then by name, and a cart item present on both sides keeps the larger quantity. Nothing is silently truncated: whatever
 * would break a limit is left out and counted in `skipped`. Products that a cart or list entry needs are added before
 * the rest, and an entry is only added together with its product, so nothing ever points at a missing product.
 */
export function mergeStates(local, incoming) {
  const a = normalizeState(local), b = normalizeState(incoming);
  const next = { products: a.products.map(p => ({ ...p })), lists: a.lists.map(l => ({ ...l, items: [...l.items] })), cart: a.cart.map(c => ({ ...c })) };
  const added = { products: 0, lists: 0, cart: 0 };
  let raised = 0; // cart items whose quantity went up
  const skipped = { products: 0, lists: 0, cart: 0, items: 0 };
  const has = id => next.products.some(p => p.id === id);
  const take = id => {
    if (has(id)) return true;
    const p = b.products.find(x => x.id === id);
    if (!p || next.products.length >= MAX_PRODUCTS) return false;
    next.products.push({ ...p }); added.products++;
    return true;
  };
  for (const c of b.cart) {
    const mine = next.cart.find(x => x.id === c.id);
    if (mine) { if (c.quantity > mine.quantity) { mine.quantity = c.quantity; raised++; } }
    else if (next.cart.length >= MAX_ITEMS || !take(c.id)) skipped.cart++;
    else { next.cart.push({ ...c }); added.cart++; }
  }
  for (const l of b.lists) {
    let target = next.lists.find(x => x.id === l.id) || next.lists.find(x => x.name.toLowerCase() === l.name.toLowerCase());
    if (!target) {
      if (next.lists.length >= MAX_LISTS) { skipped.lists++; continue; }
      target = { id: l.id, name: l.name, items: [] };
      next.lists.push(target); added.lists++;
    }
    for (const id of l.items) {
      if (target.items.includes(id)) continue;
      if (target.items.length >= MAX_LIST_ITEMS || !take(id)) skipped.items++;
      else target.items.push(id);
    }
  }
  for (const p of b.products) if (!take(p.id)) skipped.products++;
  return { state: normalizeState(next), added, raised, skipped };
}

// ---- Cart links: a cart carried in the URL fragment, which browsers never send to a server ----
const CART_LINK_VERSION = 'v1.';
const MAX_CART_LINK = 48000; // 50 products with 180-character titles of 3-byte characters still fit
const toBase64Url = text => { let bin = ''; for (const byte of new TextEncoder().encode(text)) bin += String.fromCharCode(byte); return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const fromBase64Url = text => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));

export function encodeCart(cart, products) {
  const rows = [];
  for (const { id, quantity } of cart.slice(0, MAX_ITEMS)) {
    const p = products.find(x => x.id === id);
    if (p) rows.push([p.id, quantity, p.title, p.price, p.image]);
  }
  return CART_LINK_VERSION + toBase64Url(JSON.stringify(rows));
}

/** → [{ product (a snapshot), quantity }] or null when the link is missing, damaged, or empty. */
export function decodeCart(payload) {
  if (typeof payload !== 'string' || !payload.startsWith(CART_LINK_VERSION) || payload.length > MAX_CART_LINK) return null;
  let rows;
  try { rows = JSON.parse(fromBase64Url(payload.slice(CART_LINK_VERSION.length))); } catch { return null; }
  if (!Array.isArray(rows)) return null;
  const items = [];
  for (const row of rows) {
    if (items.length >= MAX_ITEMS) break;
    if (!Array.isArray(row) || !isAsin(row[0]) || items.some(i => i.product.id === row[0])) continue;
    const [id, quantity, title, price, image] = row;
    items.push({ product: snapshot({ id, title, price, image }), quantity: Math.min(MAX_QUANTITY, Math.max(1, Math.trunc(Number(quantity)) || 1)) });
  }
  return items.length ? items : null;
}

export function filterProducts(products, { query = '' } = {}) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return products.filter(p => terms.every(term => `${p.title} ${p.brand || ''} ${p.id} ${p.note || ''}`.toLowerCase().includes(term)));
}

export function cartSummary(cart, products) {
  return cart.reduce((sum, item) => {
    const p = products.find(p => p.id === item.id);
    sum.count += item.quantity;
    if (p?.price != null) sum.total += Math.round(p.price * 100) * item.quantity;
    else sum.unknown += item.quantity;
    return sum;
  }, { count: 0, total: 0, unknown: 0 });
}

// ---- Bridge DTO validation ----
export function cleanItem(raw) {
  if (!raw || typeof raw !== 'object' || !isAsin(raw.asin)) return null;
  const title = str(raw.title, 300);
  if (!title) return null;
  const reviews = num(raw.reviews, 1e9);
  return { id: raw.asin, title, brand: orNull(raw.brand, 80), price: num(raw.price), listPrice: num(raw.listPrice), rating: num(raw.rating, 5), reviews: reviews == null ? null : Math.round(reviews), image: isImageId(raw.image) ? raw.image : null, badge: orNull(raw.badge, 40), sponsored: raw.sponsored === true };
}

export function cleanSearch(raw, q = '', page = 1, sort = '', rh = '') {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  return { q, page, sort, rh, items: raw.items.slice(0, 100).map(cleanItem).filter(Boolean), hasNext: raw.hasNext === true, filters: cleanFilters(raw.filters) };
}

// ---- Search filters: Amazon's own refinements. `rh` is Amazon's refinement string, e.g. 'p_123:3271,p_72:2661618011'. ----
/** A refinement string as Amazon writes it, or `fallback` when it is not a short, plain string. */
export const cleanRh = (value, fallback = '') => typeof value === 'string' && value.length <= 1000 && !/[\u0000-\u001f\u007f]/.test(value) ? value : fallback;
const FILTER_KEY_RE = /^[\w-]{1,60}$/;

/** → [{ title, key, multi, clear, options: [{ label, selected, rh, q }] }], or null when the extension sent none (older versions). */
export function cleanFilters(raw) {
  if (!Array.isArray(raw)) return null;
  const sections = [];
  for (const s of raw.slice(0, 40)) {
    const title = str(s?.title, 60);
    if (!title || !Array.isArray(s.options)) continue;
    const options = [];
    for (const o of s.options.slice(0, 40)) {
      const label = str(o?.label, 80);
      const rh = cleanRh(o?.rh, null);
      if (!label || rh == null || options.some(x => x.label === label)) continue;
      options.push({ label, selected: o.selected === true, rh, q: orNull(o.q, 200) });
    }
    const key = typeof s.key === 'string' && FILTER_KEY_RE.test(s.key) ? s.key : '';
    if (options.length || key === 'p_36') sections.push({ title, key, multi: s.multi === true, clear: cleanRh(s.clear, null), options });
  }
  return sections;
}

const PRICE_TERM = /^p_36:(\d*)-(\d*)$/;
/** The price range in `rh` (Amazon writes p_36 in cents), in dollars: { min, max } with null for an open end. */
export function priceRange(rh) {
  const term = String(rh ?? '').split(',').find(t => PRICE_TERM.test(t));
  if (!term) return null;
  const [, low, high] = term.match(PRICE_TERM);
  const dollars = cents => cents === '' || !Number.isFinite(Number(cents)) ? null : Number(cents) / 100;
  const min = dollars(low), max = dollars(high);
  return min == null && max == null ? null : { min, max };
}
/** `rh` with its price range replaced; no min and no max removes the price filter. */
export function withPrice(rh, min, max) {
  const terms = String(rh ?? '').split(',').filter(t => t && !t.startsWith('p_36:'));
  const cents = value => value == null ? '' : String(Math.round(value * 100));
  if (min != null || max != null) terms.push(`p_36:${cents(min)}-${cents(max)}`);
  return terms.join(',');
}

// Optional (older extensions never send it); a coupon line longer than 80 characters is dropped, not cut.
const cleanCoupon = value => { const text = str(value, 81); return text && text.length <= 80 ? text : null; };

/** Amazon's "Frequently returned item" warning: { title, note }, or null (older extensions never send it). */
const cleanReturns = raw => { const title = str(raw?.title, 80); return title ? { title, note: orNull(raw.note, 160) } : null; };

const MAX_VARIANTS = 300;
/**
 * Every value of each dimension, in the order Amazon shows them, with the photo of its tile (or null).
 * The bridge's order comes first (optional: older extensions don't send it); values only the options name follow.
 */
function variantChoices(dimensions, options, raw) {
  return dimensions.map((_, i) => {
    const known = new Set(options.map(o => o.values[i]));
    const choices = [];
    const given = Array.isArray(raw?.[i]) ? raw[i] : [];
    for (const c of [...given.slice(0, MAX_VARIANTS), ...[...known].map(value => ({ value }))]) {
      const value = str(c?.value, 80);
      if (known.has(value) && !choices.some(x => x.value === value)) choices.push({ value, image: isImageId(c?.image) ? c.image : null });
    }
    return choices;
  });
}

export function cleanProduct(raw, expected) {
  if (!raw || typeof raw !== 'object' || !isAsin(raw.asin) || (expected && raw.asin !== expected)) return null;
  const title = str(raw.title, 300);
  if (!title) return null;
  let variants = null;
  const v = raw.variants;
  if (v && Array.isArray(v.dimensions) && Array.isArray(v.options)) {
    const dimensions = v.dimensions.slice(0, 6).map(d => str(d, 40));
    const options = v.options.slice(0, MAX_VARIANTS).filter(o => o && isAsin(o.asin) && Array.isArray(o.values) && o.values.length === dimensions.length)
      .map(o => ({ asin: o.asin, values: o.values.map(x => str(x, 80)), image: isImageId(o.image) ? o.image : null }));
    if (dimensions.length && dimensions.every(Boolean) && options.length) variants = { dimensions, options, choices: variantChoices(dimensions, options, v.choices) };
  }
  return {
    id: raw.asin, title, brand: orNull(raw.brand, 80), price: num(raw.price), listPrice: num(raw.listPrice), rating: num(raw.rating, 5), reviews: num(raw.reviews, 1e9),
    images: list(raw.images, 10).filter(isImageId),
    bullets: list(raw.bullets, 10).map(b => str(b, 500)).filter(Boolean),
    details: list(raw.details, 12).filter(d => Array.isArray(d)).map(([k, x]) => [str(k, 80), str(x, 300)]).filter(([k, x]) => k && x),
    breadcrumbs: list(raw.breadcrumbs, 6).map(c => str(c, 80)).filter(Boolean),
    availability: orNull(raw.availability, 120), buyable: raw.buyable === true, soldBy: orNull(raw.soldBy, 120), shipsFrom: orNull(raw.shipsFrom, 120), coupon: cleanCoupon(raw.coupon), returns: cleanReturns(raw.returns), variants,
  };
}

export function cleanSuggestions(raw) {
  const items = Array.isArray(raw?.suggestions) ? raw.suggestions : [];
  return [...new Set(items.map(s => str(s, 200)).filter(Boolean))].slice(0, 8);
}

// ---- Routing ----
export const SORTS = [['', 'Featured'], ['price-asc-rank', 'Price: low to high'], ['price-desc-rank', 'Price: high to low'], ['review-rank', 'Avg. customer review'], ['date-desc-rank', 'Newest arrivals']];
export function parseRoute(hash) {
  const [path, query = ''] = (String(hash).replace(/^#/, '') || '/').split('?');
  return { path: path || '/', params: new URLSearchParams(query) };
}
export function searchParams(params) {
  const sort = params.get('sort') || '';
  const page = Math.trunc(Number(params.get('page'))) || 1;
  return { q: (params.get('q') || '').trim().slice(0, 200), page: Math.min(20, Math.max(1, page)), sort: SORTS.some(([value]) => value === sort) ? sort : '', rh: cleanRh(params.get('rh') ?? '') };
}
export function searchHash(q, page = 1, sort = '', rh = '') {
  const params = new URLSearchParams({ q });
  if (page > 1) params.set('page', String(page));
  if (sort) params.set('sort', sort);
  if (rh) params.set('rh', rh);
  return `#/search?${params}`;
}

// ---- Small LRU cache with freshness (stale entries are still returned, flagged) ----
export function createCache(max, ttl, now = () => Date.now()) {
  const map = new Map();
  return {
    get(key) {
      const entry = map.get(key);
      if (!entry) return null;
      map.delete(key); map.set(key, entry);
      return { value: entry.value, fresh: now() - entry.at < ttl };
    },
    set(key, value, at = now()) {
      map.delete(key); map.set(key, { value, at });
      if (map.size > max) map.delete(map.keys().next().value);
    },
    clear() { map.clear(); },
    get size() { return map.size; },
  };
}

/** An "About this item" line that opens with its own heading ("QUIET MOTOR: …"): [, heading, rest], else null. */
export const splitBullet = text => /^\s*[【[]?([^:：】\]–—]{3,60}?)\s*(?:[】\]]\s*[:：–—-]?|[:：]|\s[–—-]\s)\s*(\S.*)$/s.exec(text);

/** A saved product with Amazon's latest price, photo and brand. Its name stays, unless it never had one. */
export const freshen = (mine, product) => ({ ...mine, price: product.price ?? mine.price, image: product.images[0] ?? mine.image, brand: product.brand ?? mine.brand, title: mine.title === `Amazon product ${mine.id}` ? snapshot(product).title : mine.title });
