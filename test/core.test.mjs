import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAsin, amazonProductUrl, amazonSearchUrl, normalizeState, filterProducts, cartSummary, imageUrl, snapshot, cleanItem, cleanSearch, cleanProduct, cleanSuggestions, createCache, parseRoute, searchParams, searchHash } from '../public/core.js';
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
  assert.deepEqual([result.q, result.page, result.sort, result.hasNext], ['lamp', 2, 'review-rank', false]);
  assert.equal(cleanSearch({ items: 'x' }), null);
});
test('bridge products are validated, including variants', () => {
  const dto = { asin: 'B000000001', title: 'Lamp', brand: 'Acme', price: 5, listPrice: null, rating: 4, reviews: 10, images: ['71k0d1eTetL', 'bad id', 'https://x.test/a.jpg'], bullets: ['One', '', 5], details: [['Color', 'Red'], ['x'], 'bad'], breadcrumbs: ['Home'], availability: 'In Stock', buyable: true, soldBy: 'Amazon', shipsFrom: null, variants: { dimensions: ['Color'], options: [{ asin: 'B000000002', values: ['Red'] }, { asin: 'bad', values: ['Blue'] }, { asin: 'B000000003', values: ['Blue', 'Extra'] }] } };
  const p = cleanProduct(dto, 'B000000001');
  assert.deepEqual(p.images, ['71k0d1eTetL']);
  assert.deepEqual(p.bullets, ['One']);
  assert.deepEqual(p.details, [['Color', 'Red']]);
  assert.deepEqual(p.variants, { dimensions: ['Color'], options: [{ asin: 'B000000002', values: ['Red'] }] });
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
  assert.deepEqual(searchParams(new URLSearchParams('q=%20lamp%20&page=3&sort=review-rank')), { q: 'lamp', page: 3, sort: 'review-rank' });
  assert.deepEqual(searchParams(new URLSearchParams('page=-4&sort=evil')), { q: '', page: 1, sort: '' });
  assert.equal(searchParams(new URLSearchParams('page=9999')).page, 100);
  assert.equal(searchHash('desk lamp'), '#/search?q=desk+lamp');
  assert.equal(searchHash('lamp', 2, 'price-asc-rank'), '#/search?q=lamp&page=2&sort=price-asc-rank');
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
