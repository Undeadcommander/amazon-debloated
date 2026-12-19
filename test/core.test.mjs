import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAsin, amazonProductUrl, amazonSearchUrl, normalizeState, filterProducts, cartSummary, imageUrl, snapshot, cleanItem, cleanSearch, cleanProduct, cleanSuggestions, createCache, parseRoute, searchParams, searchHash, cleanFilters, cleanRh, priceRange, withPrice } from '../public/core.js';
import * as core from '../public/core.js';

const product = { id: 'B012345678', title: 'Desk lamp', price: 12.34, brand: null, image: null, note: '' };
test('extracts ASINs from supported Amazon US links and raw IDs', () => {
  for (const value of ['b012345678', 'https://www.amazon.com/title/dp/B012345678/ref=abc?tag=test', 'https://amazon.com/gp/product/B012345678', 'https://m.amazon.com/gp/aw/d/B012345678']) assert.equal(parseAsin(value), product.id);
  assert.equal(amazonProductUrl(product.id), 'https://www.amazon.com/dp/B012345678');
});
test('rejects deceptive hosts, unsupported regions, short links, and malformed IDs', () => {
  for (const value of ['https://amazon.com.evil.test/dp/B012345678', 'https://www.amazon.com@evil.test/dp/B012345678', 'https://evil.test@www.amazon.com/dp/B012345678', 'javascript:alert(1)', 'http://www.amazon.com/dp/B012345678', 'https://amazon.co.uk/dp/B012345678', 'https://a.co/d/abc', 'https://amazon.com/dp/B0123456789', 'https://amazon.com/s?k=chair', 'https://amazon.com:8080/dp/B012345678', 'invalid']) assert.throws(() => parseAsin(value), undefined, value);
});
test('builds an encoded Amazon discovery link', () => {
  assert.equal(new URL(amazonSearchUrl('lamp & desk')).searchParams.get('k'), 'lamp & desk');
});
test('image URLs are built from validated ids only', () => {
  assert.equal(imageUrl('71k0d1eTetL'), 'https://m.media-amazon.com/images/I/71k0d1eTetL._AC_UL320_.jpg');
  assert.equal(imageUrl('71k0d1eTetL', 'card2x'), 'https://m.media-amazon.com/images/I/71k0d1eTetL._AC_UL640_.jpg');
  assert.equal(imageUrl('71k0d1eTetL', 'detail'), 'https://m.media-amazon.com/images/I/71k0d1eTetL._AC_SL1000_.jpg');
  assert.equal(imageUrl('71k0d1eTetL', 'thumb'), 'https://m.media-amazon.com/images/I/71k0d1eTetL._AC_US100_.jpg');
  for (const bad of ['', 'abc', 'https://evil.test/x.jpg', '../../etc/passwd', 'a'.repeat(41), null, 5, '71k0d1eTetL" onerror="x']) assert.equal(imageUrl(bad), null, String(bad));
  assert.equal(imageUrl('71k0d1eTetL', 'huge'), null);
});

test('there are no sample products any more', () => {
  assert.equal(core.samples, undefined);
});
test('stored state is normalized, tolerates the old shape, and drops unsafe or dangling fields', () => {
  const state = normalizeState({
    products: [null, { ...product, sample: true, kind: '"><script>', category: 'Imported', brand: 'Your product', price: -2, image: 'not an id!' }, { ...product, id: 'B012345679', image: '71k0d1eTetL', brand: 'Acme', note: 'n'.repeat(900), title: 't'.repeat(500) }, { id: 'bad' }, { id: 'sample-1', title: 'Old sample' }],
    lists: [{ id: 'one', name: 'Desk', items: [product.id, product.id, 'missing', 'sample-1', {}] }, { id: 'bad"id', name: 'bad' }],
    cart: [{ id: product.id, quantity: 999 }, { id: product.id, quantity: 1 }, { id: 'sample-1', quantity: -1 }, { id: 'missing', quantity: 1 }],
    samplesHidden: true,
  });
  assert.equal(state.products.length, 2);
  assert.deepEqual(Object.keys(state.products[0]).sort(), ['brand', 'id', 'image', 'note', 'price', 'title']);
  assert.deepEqual([state.products[0].brand, state.products[0].price, state.products[0].image], [null, null, null]);
  const [, kept] = state.products;
  assert.deepEqual([kept.brand, kept.image, kept.note.length, kept.title.length], ['Acme', '71k0d1eTetL', 500, 180]);
  assert.deepEqual(state.lists[0].items, [product.id]);
  assert.equal(state.lists.length, 1);
  assert.deepEqual(state.cart, [{ id: product.id, quantity: 99 }]);
  assert.equal('samplesHidden' in state, false);
  const legacy = normalizeState({ products: [{ ...product, kind: 'package', category: 'Imported', brand: 'Your product', price: -2 }] }).products[0];
  assert.deepEqual(legacy, { id: product.id, title: 'Desk lamp', brand: null, price: null, image: null, note: '' });
});
test('corrupt storage values safely produce usable defaults', () => {
  for (const input of [null, undefined, false, 42, {}, { products: {}, lists: [null], cart: 'bad' }]) {
    const state = normalizeState(input);
    assert.deepEqual(state.products, []);
    assert.deepEqual(state.cart, []);
    assert.equal(state.lists[0].name, 'Saved for later');
  }
});
test('snapshots validate every field', () => {
  assert.deepEqual(snapshot({ id: product.id, title: '  ', brand: 'x'.repeat(200), price: 'free', image: '<b>' }), { id: product.id, title: 'Amazon product B012345678', brand: 'x'.repeat(80), price: null, image: null, note: '' });
  assert.equal(snapshot({ id: product.id, images: ['71k0d1eTetL'] }).image, '71k0d1eTetL');
});
test('local search matches all query terms and ASINs', () => {
  const other = { ...product, id: 'B087654321', title: 'Notebook', brand: 'Paper Co' };
  const products = [product, other];
  assert.deepEqual(filterProducts(products, { query: 'desk LAMP' }), [product]);
  assert.deepEqual(filterProducts(products, { query: 'B012345678' }), [product]);
  assert.deepEqual(filterProducts(products, { query: 'paper' }), [other]);
  assert.equal(filterProducts(products, {}).length, 2);
});
test('cart totals use integer cents and flag unpriced items', () => {
  assert.deepEqual(cartSummary([{ id: product.id, quantity: 3 }, { id: 'B000000000', quantity: 2 }], [product, { id: 'B000000000', price: null }]), { count: 5, total: 3702, unknown: 2 });
});

test('bridge search items are validated and malformed ones dropped', () => {
  const good = { asin: 'B000000001', title: '  A   lamp ', brand: null, price: 9.99, listPrice: 12, rating: 4.5, reviews: 1234.4, image: '71k0d1eTetL', badge: 'Best Seller', sponsored: false };
  assert.deepEqual(cleanItem(good), { id: 'B000000001', title: 'A lamp', brand: null, price: 9.99, listPrice: 12, rating: 4.5, reviews: 1234, image: '71k0d1eTetL', badge: 'Best Seller', sponsored: false });
  assert.equal(cleanItem({ ...good, asin: 'nope' }), null);
  assert.equal(cleanItem({ ...good, title: '' }), null);
  assert.equal(cleanItem(null), null);
  const odd = cleanItem({ ...good, price: '9.99', rating: 9, image: 'https://evil.test/x.jpg', sponsored: 'yes' });
  assert.deepEqual([odd.price, odd.rating, odd.image, odd.sponsored], [null, null, null, false]);
  const result = cleanSearch({ items: [good, { asin: 'bad' }, 7], hasNext: 1 }, 'lamp', 2, 'review-rank');
  assert.equal(result.items.length, 1);
  assert.deepEqual([result.q, result.page, result.sort, result.rh, result.hasNext, result.filters], ['lamp', 2, 'review-rank', '', false, null]);
  assert.equal(cleanSearch({ items: 'x' }), null);
});

test('search filters from the bridge are validated; older extensions send none', () => {
  const raw = [
    { title: ' Brands ', key: 'p_123', multi: true, clear: '', options: [{ label: 'Anker', selected: true, rh: 'p_123:3271' }, { label: 'Anker', rh: 'p_123:9' }, { label: '', rh: 'x' }, { label: 'Bad', rh: 'a\u0000b' }, { label: 'Long', rh: 'x'.repeat(1001) }, { label: 'Belkin', selected: 'yes', rh: 'p_123:157711' }] },
    { title: 'Popular Shopping Ideas', key: 'evil key!', options: [{ label: '6ft', rh: '', q: '6ft usb c cable' }] },
    { title: 'Price', key: 'p_36', options: [] },
    { title: 'Empty', options: [] }, { title: '', options: [{ label: 'x', rh: '' }] }, null,
  ];
  assert.deepEqual(cleanFilters(raw), [
    { title: 'Brands', key: 'p_123', multi: true, clear: '', options: [{ label: 'Anker', selected: true, rh: 'p_123:3271', q: null }, { label: 'Belkin', selected: false, rh: 'p_123:157711', q: null }] },
    { title: 'Popular Shopping Ideas', key: '', multi: false, clear: null, options: [{ label: '6ft', selected: false, rh: '', q: '6ft usb c cable' }] },
    { title: 'Price', key: 'p_36', multi: false, clear: null, options: [] },
  ]);
  assert.equal(cleanFilters(undefined), null);
  assert.equal(cleanSearch({ items: [], filters: raw }, 'lamp', 1, '', 'p_123:3271').filters.length, 3);
  assert.equal(cleanSearch({ items: [] }, 'lamp', 1, '', 'p_123:3271').rh, 'p_123:3271');
  assert.equal(cleanRh('p_72:1248909011'), 'p_72:1248909011');
  assert.equal(cleanRh(7), '');
  assert.equal(cleanRh('a\nb', null), null);
});

test('price ranges read and write Amazon\'s p_36 refinement in cents', () => {
  assert.deepEqual(priceRange('p_123:3271,p_36:1000-2550'), { min: 10, max: 25.5 });
  assert.deepEqual(priceRange('p_36:-1000'), { min: null, max: 10 });
  assert.deepEqual(priceRange('p_36:2000-'), { min: 20, max: null });
  assert.equal(priceRange('p_123:3271'), null);
  assert.equal(priceRange('p_36:-'), null); // no bounds is no price filter
  assert.equal(withPrice('p_123:3271,p_36:1000-1500', 12, 30.5), 'p_123:3271,p_36:1200-3050');
  assert.equal(withPrice('', null, 40), 'p_36:-4000');
  assert.equal(withPrice('p_36:1000-1500,p_72:1', null, null), 'p_72:1');
});
test('bridge products are validated, including variants', () => {
  const dto = { asin: 'B000000001', title: 'Lamp', brand: 'Acme', price: 5, listPrice: null, rating: 4, reviews: 10, images: ['71k0d1eTetL', 'bad id', 'https://x.test/a.jpg'], bullets: ['One', '', 5], details: [['Color', 'Red'], ['x'], 'bad'], breadcrumbs: ['Home'], availability: 'In Stock', buyable: true, soldBy: 'Amazon', shipsFrom: null, variants: { dimensions: ['Color'], options: [{ asin: 'B000000002', values: ['Red'] }, { asin: 'bad', values: ['Blue'] }, { asin: 'B000000003', values: ['Blue', 'Extra'] }] } };
  const p = cleanProduct(dto, 'B000000001');
  assert.deepEqual(p.images, ['71k0d1eTetL']);
  assert.deepEqual(p.bullets, ['One']);
  assert.deepEqual(p.details, [['Color', 'Red']]);
  assert.deepEqual(p.variants, { dimensions: ['Color'], options: [{ asin: 'B000000002', values: ['Red'], image: null }], choices: [[{ value: 'Red', image: null }]] });
  // Tile order and photos come from the bridge when it sends them; unknown values and bad photo ids are dropped.
  const tiles = cleanProduct({ ...dto, variants: { dimensions: ['Color'], options: [{ asin: 'B000000002', values: ['Red'], image: '71k0d1eTetL' }, { asin: 'B000000003', values: ['Blue'], image: 'bad id' }],
    choices: [[{ value: 'Blue', image: '51vhpuhlyzL' }, { value: 'Green', image: '51vhpuhlyzL' }, { value: 'Red', image: 'https://x.test/a.jpg' }]] } }, 'B000000001').variants;
  assert.deepEqual(tiles.options.map(o => o.image), ['71k0d1eTetL', null]);
  assert.deepEqual(tiles.choices, [[{ value: 'Blue', image: '51vhpuhlyzL' }, { value: 'Red', image: null }]]);
  // A null entry is skipped, even where some option's value is empty.
  const blank = cleanProduct({ ...dto, variants: { dimensions: ['Color'], options: [{ asin: 'B000000002', values: [''] }], choices: [[null]] } }, 'B000000001').variants;
  assert.deepEqual(blank.choices, [[{ value: '', image: null }]]);
  assert.equal(p.buyable, true);
  assert.equal(cleanProduct(dto, 'B0000000AA'), null);
  assert.equal(cleanProduct({ ...dto, asin: 'x' }), null);
  assert.equal(cleanProduct({ ...dto, variants: { dimensions: [], options: [] } }, 'B000000001').variants, null);
});
test('suggestions are trimmed, deduplicated and capped at eight', () => {
  const list = Array.from({ length: 12 }, (_, i) => `term ${i % 11}`);
  assert.equal(cleanSuggestions({ suggestions: [' a ', 'a', '', 4, ...list] }).length, 8);
  assert.deepEqual(cleanSuggestions({ suggestions: [' a ', 'a'] }), ['a']);
  assert.deepEqual(cleanSuggestions(null), []);
});

test('search routes parse and build consistently', () => {
  assert.deepEqual(parseRoute('#/search?q=a+b&page=2').path, '/search');
  assert.deepEqual(parseRoute('').path, '/');
  assert.deepEqual(searchParams(new URLSearchParams('q=%20lamp%20&page=3&sort=review-rank')), { q: 'lamp', page: 3, sort: 'review-rank', rh: '' });
  assert.deepEqual(searchParams(new URLSearchParams('page=-4&sort=evil')), { q: '', page: 1, sort: '', rh: '' });
  assert.equal(searchParams(new URLSearchParams('page=9999')).page, 20, 'Bare Bridge serves pages 1–20');
  assert.equal(searchParams(new URLSearchParams('q=lamp&rh=p_123%3A3271%2Cp_72%3A1')).rh, 'p_123:3271,p_72:1');
  assert.equal(searchHash('desk lamp'), '#/search?q=desk+lamp');
  assert.equal(searchHash('lamp', 2, 'price-asc-rank'), '#/search?q=lamp&page=2&sort=price-asc-rank');
  assert.equal(searchHash('lamp', 1, '', 'p_123:3271'), '#/search?q=lamp&rh=p_123%3A3271');
  assert.deepEqual(searchParams(parseRoute(searchHash('lamp', 2, 'review-rank', 'p_36:-1000,p_72:1')).params), { q: 'lamp', page: 2, sort: 'review-rank', rh: 'p_36:-1000,p_72:1' });
});

test('the cache evicts the least recently used entry and reports freshness', () => {
  let now = 0;
  const cache = createCache(2, 100, () => now);
  cache.set('a', 1); cache.set('b', 2);
  assert.deepEqual(cache.get('a'), { value: 1, fresh: true });
  cache.set('c', 3);
  assert.equal(cache.get('b'), null);
  now = 150;
  assert.deepEqual(cache.get('a'), { value: 1, fresh: false });
  assert.equal(cache.size, 2);
});

// ---- Backups, merging and cart links ----
const p = (n, extra = {}) => ({ id: `B00000000${n}`, title: `Item ${n}`, brand: null, price: n, image: null, note: '', ...extra });
test('a backup round-trips through JSON and rejects anything that is not one', () => {
  const state = { products: [p(1)], lists: [{ id: 'saved', name: 'Saved for later', items: ['B000000001'] }], cart: [{ id: 'B000000001', quantity: 2 }] };
  const backup = core.makeBackup(state, new Date('2026-12-09T12:00:00Z'));
  assert.equal(backup.format, 'bare-backup');
  assert.equal(backup.exportedAt, '2026-12-09T12:00:00.000Z');
  assert.deepEqual(core.readBackup(JSON.stringify(backup)), normalizeState(state));
  for (const text of ['', 'not json', '[]', '{"format":"other","version":1,"data":{}}', '{"format":"bare-backup","version":1}', '{"format":"bare-backup","version":1,"data":"x"}']) {
    assert.throws(() => core.readBackup(text), /not a Bare backup/, text);
  }
  assert.throws(() => core.readBackup('{"format":"bare-backup","version":2,"data":{}}'), /newer version/);
});

test('merging keeps local details, adds what is new, matches lists by name and keeps the larger cart quantity', () => {
  const local = { products: [p(1, { title: 'Mine', note: 'keep' })], lists: [{ id: 'saved', name: 'Saved for later', items: ['B000000001'] }, { id: 'desk', name: 'Desk', items: [] }], cart: [{ id: 'B000000001', quantity: 3 }] };
  const incoming = { products: [p(1, { title: 'Theirs' }), p(2), p(3)], lists: [{ id: 'saved', name: 'Saved for later', items: ['B000000002'] }, { id: 'other-id', name: 'desk', items: ['B000000003'] }, { id: 'gifts', name: 'Gifts', items: ['B000000002'] }], cart: [{ id: 'B000000001', quantity: 1 }, { id: 'B000000002', quantity: 4 }] };
  const { state, added, skipped } = core.mergeStates(local, incoming);
  assert.equal(state.products.find(x => x.id === 'B000000001').title, 'Mine');
  assert.equal(state.products.find(x => x.id === 'B000000001').note, 'keep');
  assert.deepEqual(state.products.map(x => x.id), ['B000000001', 'B000000002', 'B000000003']);
  assert.deepEqual(state.lists.map(l => [l.id, l.items]), [['saved', ['B000000001', 'B000000002']], ['desk', ['B000000003']], ['gifts', ['B000000002']]]);
  assert.deepEqual(state.cart, [{ id: 'B000000001', quantity: 3 }, { id: 'B000000002', quantity: 4 }]);
  assert.deepEqual(added, { products: 2, lists: 1, cart: 1 });
  assert.equal(core.mergeStates(local, { cart: [{ id: 'B000000001', quantity: 7 }], products: [p(1)] }).raised, 1);
  assert.deepEqual(skipped, { products: 0, lists: 0, cart: 0, items: 0 });
  assert.deepEqual(core.mergeStates(state, incoming).added, { products: 0, lists: 0, cart: 0 }, 'merging twice adds nothing');
});

test('merging never truncates silently and never leaves an entry without its product', () => {
  const full = Array.from({ length: core.MAX_ITEMS }, (_, i) => ({ id: `C${String(i).padStart(9, '0')}`, title: `Full ${i}` }));
  const local = { products: full, cart: full.map(x => ({ id: x.id, quantity: 1 })) };
  const merged = core.mergeStates(local, { products: [p(1)], cart: [{ id: 'B000000001', quantity: 1 }] });
  assert.equal(merged.state.cart.length, core.MAX_ITEMS);
  assert.equal(merged.skipped.cart, 1);
  assert.ok(merged.state.products.some(x => x.id === 'B000000001'), 'the product is still saved even though the cart was full');
  const many = Array.from({ length: core.MAX_PRODUCTS }, (_, i) => ({ id: `D${String(i).padStart(9, '0')}`, title: `Many ${i}` }));
  const capped = core.mergeStates({ products: many }, { products: [p(1), p(2)], lists: [{ id: 'saved', name: 'Saved for later', items: ['B000000002'] }], cart: [{ id: 'B000000001', quantity: 1 }] });
  assert.equal(capped.state.products.length, core.MAX_PRODUCTS);
  assert.deepEqual(capped.state.cart, []);
  assert.deepEqual(capped.state.lists[0].items, []);
  assert.deepEqual(capped.skipped, { products: 2, lists: 0, cart: 1, items: 1 });
  const lists = Array.from({ length: core.MAX_LISTS }, (_, i) => ({ id: `l${i}`, name: `List ${i}`, items: [] }));
  assert.equal(core.mergeStates({ lists }, { lists: [{ id: 'new', name: 'New', items: [] }] }).skipped.lists, 1);
});

test('a cart link round-trips products and quantities, including non-Latin titles', () => {
  const products = [p(1, { title: 'Lámpara ✨ 台灯', price: 12.5, image: '71k0d1eTetL' }), p(2)];
  const payload = core.encodeCart([{ id: 'B000000001', quantity: 2 }, { id: 'B000000002', quantity: 1 }, { id: 'B000000009', quantity: 1 }], products);
  assert.match(payload, /^v1\.[A-Za-z0-9_-]+$/, 'URL-safe without encoding');
  assert.deepEqual(core.decodeCart(payload), [
    { product: { id: 'B000000001', title: 'Lámpara ✨ 台灯', brand: null, price: 12.5, image: '71k0d1eTetL', note: '' }, quantity: 2 },
    { product: { id: 'B000000002', title: 'Item 2', brand: null, price: 2, image: null, note: '' }, quantity: 1 },
  ]);
});

test('a damaged or hostile cart link is rejected or cleaned', () => {
  const encode = rows => 'v1.' + Buffer.from(JSON.stringify(rows)).toString('base64url');
  for (const bad of [null, '', 'v1.', 'v2.' + encode([['B000000001', 1]]).slice(3), 'v1.!!!', encode({}), encode([]), encode([['nope', 1]]), 'v1.' + 'A'.repeat(30000)]) assert.equal(core.decodeCart(bad), null, String(bad).slice(0, 20));
  const items = core.decodeCart(encode([['B000000001', 500, '<img src=x onerror=alert(1)>', -5, 'https://evil.test/x.jpg'], ['B000000001', 1], ['B000000002', 'abc', 42], ...Array.from({ length: 60 }, (_, i) => [`E${String(i).padStart(9, '0')}`, 1])]));
  assert.equal(items.length, core.MAX_ITEMS);
  assert.deepEqual(items[0], { product: { id: 'B000000001', title: '<img src=x onerror=alert(1)>', brand: null, price: null, image: null, note: '' }, quantity: core.MAX_QUANTITY });
  assert.deepEqual(items[1], { product: { id: 'B000000002', title: 'Amazon product B000000002', brand: null, price: null, image: null, note: '' }, quantity: 1 });
});

test('the largest possible cart still makes a link that opens', () => {
  const products = Array.from({ length: core.MAX_ITEMS }, (_, i) => ({ id: `F${String(i).padStart(9, '0')}`, title: '台'.repeat(180), price: 999999.99, image: '71k0d1eTetL' }));
  const payload = core.encodeCart(products.map(x => ({ id: x.id, quantity: 99 })), products);
  assert.equal(core.decodeCart(payload)?.length, core.MAX_ITEMS, `payload is ${payload.length} characters`);
});
