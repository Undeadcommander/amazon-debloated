export const STORAGE_KEY = 'bare-shopping-v1';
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
export function amazonSearchUrl(query) { return `https://www.amazon.com/s?${new URLSearchParams({ k: query.trim() || 'everyday essentials' })}`; }

const IMAGE_SIZES = { card: '_AC_UL320_', card2x: '_AC_UL640_', detail: '_AC_SL1000_', thumb: '_AC_US100_' };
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

export function cleanSearch(raw, q = '', page = 1, sort = '') {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  return { q, page, sort, items: raw.items.slice(0, 100).map(cleanItem).filter(Boolean), hasNext: raw.hasNext === true };
}

// Optional (older extensions never send it); a coupon line longer than 80 characters is dropped, not cut.
const cleanCoupon = value => { const text = str(value, 81); return text && text.length <= 80 ? text : null; };

export function cleanProduct(raw, expected) {
  if (!raw || typeof raw !== 'object' || !isAsin(raw.asin) || (expected && raw.asin !== expected)) return null;
  const title = str(raw.title, 300);
  if (!title) return null;
  let variants = null;
  const v = raw.variants;
  if (v && Array.isArray(v.dimensions) && Array.isArray(v.options)) {
    const dimensions = v.dimensions.slice(0, 6).map(d => str(d, 40));
    const options = v.options.slice(0, 80).filter(o => o && isAsin(o.asin) && Array.isArray(o.values) && o.values.length === dimensions.length).map(o => ({ asin: o.asin, values: o.values.map(x => str(x, 80)) }));
    if (dimensions.length && dimensions.every(Boolean) && options.length) variants = { dimensions, options };
  }
  return {
    id: raw.asin, title, brand: orNull(raw.brand, 80), price: num(raw.price), listPrice: num(raw.listPrice), rating: num(raw.rating, 5), reviews: num(raw.reviews, 1e9),
    images: list(raw.images, 10).filter(isImageId),
    bullets: list(raw.bullets, 10).map(b => str(b, 500)).filter(Boolean),
    details: list(raw.details, 12).filter(d => Array.isArray(d)).map(([k, x]) => [str(k, 80), str(x, 300)]).filter(([k, x]) => k && x),
    breadcrumbs: list(raw.breadcrumbs, 6).map(c => str(c, 80)).filter(Boolean),
    availability: orNull(raw.availability, 120), buyable: raw.buyable === true, soldBy: orNull(raw.soldBy, 120), shipsFrom: orNull(raw.shipsFrom, 120), coupon: cleanCoupon(raw.coupon), variants,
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
  return { q: (params.get('q') || '').trim().slice(0, 200), page: Math.min(100, Math.max(1, page)), sort: SORTS.some(([value]) => value === sort) ? sort : '' };
}
export function searchHash(q, page = 1, sort = '') {
  const params = new URLSearchParams({ q });
  if (page > 1) params.set('page', String(page));
  if (sort) params.set('sort', sort);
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
