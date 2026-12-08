import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import * as core from '../public/core.js';
import { createBridge } from '../public/bridge.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const IMG = '71k0d1eTetL';

/**
 * Boots the real index.html + app.js in jsdom. Pass `bridge` ({ search, product, suggest, 'cart:open' } handlers) to
 * simulate the Bare Bridge extension; handlers may throw a protocol error code string.
 */
async function boot(savedState, { bridge } = {}) {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost:3000/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  if (savedState) w.localStorage.setItem(core.STORAGE_KEY, JSON.stringify(savedState));
  const requests = [];
  if (bridge) {
    w.addEventListener('message', event => {
      if (event.data?.channel !== 'bare-bridge' || event.data.direction !== 'request') return;
      const m = JSON.parse(JSON.stringify(event.data)); // plain objects, not jsdom-realm ones
      if (m.type !== 'ping') requests.push({ type: m.type, payload: m.payload });
      const handler = m.type === 'ping' ? () => ({ ready: true, version: '2.0.0' }) : bridge[m.type];
      Promise.resolve().then(() => handler ? handler(m.payload) : Promise.reject('bad-request')).then(
        data => ({ ok: true, data }),
        error => ({ ok: false, error: String(error?.message ?? error) }),
      ).then(result => w.dispatchEvent(new w.MessageEvent('message', { data: { channel: 'bare-bridge', direction: 'response', id: m.id, ...result }, origin: w.location.origin, source: w })));
    });
  }
  w.__core = core;
  w.__bridge = { createBridge: win => createBridge(win, { pingTimeout: 40 }) };
  const source = (await readFile(new URL('../public/app.js', import.meta.url), 'utf8'))
    .replace(/^import \{([^}]+)\} from '.\/core.js';/m, 'const {$1} = window.__core;')
    .replace(/^import \{([^}]+)\} from '.\/bridge.js';/m, 'const {$1} = window.__bridge;');
  w.eval(source);
  const q = selector => w.document.querySelector(selector);
  const qa = selector => [...w.document.querySelectorAll(selector)];
  const click = selector => { const node = q(selector); assert.ok(node, `Missing ${selector}`); node.click(); };
  const fill = (selector, value) => { q(selector).value = value; q(selector).dispatchEvent(new w.Event('input', { bubbles: true })); };
  const submit = selector => q(selector).dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  const key = (selector, name) => q(selector).dispatchEvent(new w.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  const navigate = async hash => { w.location.hash = hash; await wait(15); };
  const until = async (check, message = 'condition') => { for (let i = 0; i < 100; i++) { if (check()) return; await wait(10); } assert.fail(`Timed out waiting for ${message}`); };
  const settle = () => wait(90); // longer than the ping timeout used above
  const stored = () => JSON.parse(w.localStorage.getItem(core.STORAGE_KEY));
  const cards = () => qa('.product:not(.skeleton)');
  return { dom, w, q, qa, click, fill, submit, key, navigate, until, settle, stored, requests, cards };
}

const item = (n, extra = {}) => ({ asin: `B00000000${n}`, title: `Item ${n}`, brand: `Brand ${n}`, price: 10 + n, listPrice: null, rating: null, reviews: null, image: IMG, badge: null, sponsored: false, ...extra });
const results = (items, extra = {}) => ({ q: 'lamp', page: 1, sort: '', items, hasNext: false, ...extra });
const productDto = (extra = {}) => ({
  asin: 'B000000001', title: 'Item 1 — full title', brand: 'Brand 1', price: 12.5, listPrice: 15, rating: 4.4, reviews: 321,
  images: [IMG, '81AAAAAA11', '91BBBBBB22'], bullets: ['Quiet motor', 'Folds flat'], details: [['Material', 'Steel'], ['Weight', '2 lb']],
  breadcrumbs: ['Home', 'Lamps'], availability: 'In Stock', buyable: true, soldBy: 'Amazon', shipsFrom: 'Amazon',
  variants: { dimensions: ['Color', 'Size'], options: [{ asin: 'B000000001', values: ['Red', 'S'] }, { asin: 'B000000002', values: ['Red', 'M'] }, { asin: 'B000000003', values: ['Blue', 'S'] }] },
  ...extra,
});

test('keyless journey: import, details, list, cart, quantities, persistence', async t => {
  const app = await boot(); t.after(() => app.dom.window.close());
  const { q, click, fill, submit, navigate, stored } = app;
  assert.equal(app.cards().length, 0);
  assert.match(q('.empty').textContent, /Start with one good find/);
  click('[data-action="import"]');
  fill('[name="link"]', 'https://www.amazon.com/dp/B012345678?tag=tracking');
  fill('[name="title"]', 'My desk lamp');
  fill('[name="price"]', '29.99');
  fill('[name="note"]', 'Warm white');
  submit('#import-form');
  await navigate('/product/B012345678');
  assert.equal(q('h1').textContent, 'My desk lamp');
  assert.equal(q('.detail-info a[target="_blank"]').href, 'https://www.amazon.com/dp/B012345678');
  assert.match(q('.user-note').textContent, /Warm white/);
  click('[data-action="save"]');
  click('[data-action="new-list"]');
  fill('[name="name"]', 'Desk setup');
  submit('#list-form');
  const list = stored().lists.find(l => l.name === 'Desk setup');
  assert.deepEqual(list.items, ['B012345678']);
  click('[data-action="add-cart"]');
  assert.equal(q('#cart-count').textContent, '1');
  await navigate('/cart');
  click('[data-delta="1"]');
  assert.equal(stored().cart[0].quantity, 2);
  assert.equal(q('.cart-item .quantity span').textContent, '2');
  assert.match(q('.summary-total').textContent, /59.98/);
  assert.equal(q('.cart-item a[target="_blank"]').href, 'https://www.amazon.com/dp/B012345678');
  assert.equal(q('.summary a[target="_blank"]').href, 'https://www.amazon.com/gp/cart/view.html');
  const reload = await boot(stored()); t.after(() => reload.dom.window.close());
  assert.equal(reload.q('#cart-count').textContent, '2');
  assert.equal(reload.cards().length, 1);
  await navigate(`/lists/${list.id}`);
  assert.equal(q('.product-title').textContent, 'My desk lamp');
  click('[data-action="remove-list-item"]');
  assert.equal(stored().lists.find(l => l.id === list.id).items.length, 0);
  assert.equal(stored().cart.length, 1);
});

test('without the bridge, local filtering, the Amazon fallback, and import still work', async t => {
  const saved = { products: [{ id: 'B012345678', title: 'Desk lamp', price: 20 }, { id: 'B087654321', title: 'Pocket notebook', price: 5 }] };
  const app = await boot(saved); t.after(() => app.dom.window.close());
  const { q, click, fill, navigate, settle } = app;
  await settle();
  assert.equal(app.cards().length, 2);
  assert.match(q('#search').placeholder, /your products/i);
  assert.equal(q('#search').getAttribute('role'), 'combobox');
  fill('#search', 'notebook');
  assert.equal(app.cards().length, 1);
  assert.equal(new URL(q('#amazon-search').href).searchParams.get('k'), 'notebook');
  assert.equal(q('#amazon-search').rel, 'noopener noreferrer');
  assert.equal(q('#amazon-search').target, '_blank');
  fill('#search', 'does not exist');
  assert.match(q('.empty').textContent, /Nothing saved matches/);
  assert.equal(q('.empty a[target="_blank"]').href, 'https://www.amazon.com/s?k=does+not+exist');
  click('.empty [data-action="import"]');
  assert.equal(q('#dialog').open, true);
  click('[data-action="close-dialog"]');
  fill('#search', '');
  assert.equal(app.cards().length, 2);
  assert.match(q('.notice').textContent, /Bare Bridge/);
  click('.notice [data-action="setup"]');
  assert.match(q('#dialog').textContent, /Store listings for Chrome, Edge and Firefox are coming soon/);
  click('[data-action="close-dialog"]');
  await navigate('/search?q=lamp');
  assert.match(q('main').textContent, /Bare Bridge/);
  assert.equal(new URL(q('main a[target="_blank"]').href).searchParams.get('k'), 'lamp');
  assert.equal(q('.skeleton'), null);
  assert.equal(app.requests.length, 0);
});

test('sample products from older versions are dropped silently', async t => {
  const app = await boot({ products: [{ id: 'sample-1', title: 'Old' }, { id: 'B012345678', title: 'Lamp' }], lists: [{ id: 'a', name: 'A', items: ['sample-1', 'B012345678'] }], cart: [{ id: 'sample-2', quantity: 2 }], samplesHidden: false });
  t.after(() => app.dom.window.close());
  assert.equal(app.cards().length, 1);
  assert.equal(app.q('#cart-count').textContent, '0');
  await app.navigate('/cart');
  assert.match(app.q('.empty').textContent, /Nothing extra/);
  await app.navigate('/lists/a');
  assert.equal(app.cards().length, 1);
});

test('a cart row without a product cannot crash the cart page', async t => {
  const saved = { products: [{ id: 'B012345678', title: 'Lamp' }], cart: [{ id: 'B087654321', quantity: 3 }, { id: 'B012345678', quantity: 2 }] };
  const app = await boot(saved); t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  assert.deepEqual(app.qa('.cart-item').map(row => row.querySelector('.quantity span').textContent), ['2']);
  assert.match(app.q('.page-head p').textContent, /2 items/);
});

test('a saved cart shows each product link beside its quantity', async t => {
  const saved = { products: [{ id: 'B012345678', title: 'Lamp' }, { id: 'B087654321', title: 'Notebook', image: IMG }], cart: [{ id: 'B087654321', quantity: 3 }, { id: 'B012345678', quantity: 2 }] };
  const app = await boot(saved); t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  const rows = app.qa('.cart-item');
  assert.deepEqual(rows.map(row => [row.querySelector('a[target="_blank"]').href, row.querySelector('.quantity span').textContent]), [
    ['https://www.amazon.com/dp/B087654321', '3'],
    ['https://www.amazon.com/dp/B012345678', '2'],
  ]);
  assert.equal(rows[0].querySelector('img').src, `https://m.media-amazon.com/images/I/${IMG}._AC_UL320_.jpg`);
  assert.ok(rows[1].querySelector('svg.thumb'), 'products without an image get the package icon');
  assert.equal(app.q('.summary a[target="_blank"]').href, 'https://www.amazon.com/gp/cart/view.html');
});

test('with the bridge, the cart transfer sends the current quantities via cart:open', async t => {
  let sent;
  const app = await boot({
    products: [{ id: 'B012345678', title: 'Lamp' }, { id: 'B087654321', title: 'Notebook' }],
    cart: [{ id: 'B087654321', quantity: 3 }, { id: 'B012345678', quantity: 2 }],
  }, { bridge: { 'cart:open': async payload => { sent = structuredClone(payload); await wait(30); return { opened: true }; } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  await app.settle();
  const transfer = '[data-action="transfer-amazon"]';
  assert.match(app.q(transfer).textContent, /Continue to Amazon/);
  app.click('[data-action="quantity"][data-id="B012345678"][data-delta="-1"]');
  const saved = app.stored();
  app.click(transfer);
  await app.until(() => app.requests.some(r => r.type === 'cart:open'), 'cart:open');
  assert.equal(app.q(transfer).disabled, true);
  app.click(transfer);
  await app.until(() => /Check the Amazon tab/.test(app.q('#toast').textContent), 'toast');
  assert.deepEqual(sent, { items: [{ id: 'B087654321', quantity: 3 }, { id: 'B012345678', quantity: 1 }] });
  assert.equal(app.requests.filter(r => r.type === 'cart:open').length, 1);
  assert.equal(app.q(transfer).disabled, false);
  assert.deepEqual(app.stored(), saved);
});

test('a bridge failure during transfer is reported without losing the cart', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp' }], cart: [{ id: 'B012345678', quantity: 2 }] }, { bridge: { 'cart:open': () => { throw 'verify'; } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/cart'); await app.settle();
  app.click('[data-action="transfer-amazon"]');
  await app.until(() => /confirm this browser/.test(app.q('#toast').textContent), 'verify toast');
  assert.equal(app.q('#cart-count').textContent, '2');
});

test('a browser without the bridge shows setup and keeps the manual option available', async t => {
  const saved = { products: [{ id: 'B012345678', title: 'Lamp' }], cart: [{ id: 'B012345678', quantity: 2 }] };
  const app = await boot(saved); t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  await app.settle();
  const transfer = '[data-action="transfer-amazon"]';
  assert.match(app.q(transfer).textContent, /Set up Amazon transfer/);
  app.click(transfer);
  assert.equal(app.q('#dialog').open, true);
  assert.equal(app.q('#dialog a[download]').getAttribute('href'), './bare-cart-helper.zip');
  assert.doesNotMatch(app.q('#dialog').innerHTML, /github\.io/);
  assert.match(app.q('#dialog').textContent, /Bare Bridge/);
  assert.match(app.q('#dialog').textContent, /Store listings for Chrome, Edge and Firefox are coming soon\./);
  assert.equal(app.q('.cart-item a[target="_blank"]').href, 'https://www.amazon.com/dp/B012345678');
  assert.deepEqual(app.stored(), saved);
});

test('live search renders real cards and hides sponsored results by default', async t => {
  const html = '<img src=x onerror=alert(1)>';
  const app = await boot(null, { bridge: { search: async () => results([item(1, { listPrice: 30, price: 19.99, badge: 'Best Seller', rating: 4.5, reviews: 1234 }), item(2, { sponsored: true }), item(3, { title: html, image: null }), { asin: 'bad' }], { hasNext: true }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  app.fill('#search', 'lamp');
  app.submit('#search-form');
  await app.until(() => app.cards().length, 'cards');
  assert.equal(app.w.location.hash, '#/search?q=lamp');
  assert.deepEqual(app.requests.filter(r => r.type === 'search'), [{ type: 'search', payload: { q: 'lamp', page: 1, sort: '' } }]);
  assert.equal(app.cards().length, 2);
  const [first, second] = app.cards();
  const img = first.querySelector('img');
  assert.equal(img.src, `https://m.media-amazon.com/images/I/${IMG}._AC_UL320_.jpg`);
  assert.equal(img.getAttribute('srcset'), `https://m.media-amazon.com/images/I/${IMG}._AC_UL320_.jpg 1x, https://m.media-amazon.com/images/I/${IMG}._AC_UL640_.jpg 2x`);
  assert.equal(img.getAttribute('loading'), 'lazy');
  assert.equal(img.getAttribute('decoding'), 'async');
  assert.equal(img.getAttribute('referrerpolicy'), 'no-referrer');
  assert.ok(img.getAttribute('width') && img.getAttribute('height'));
  assert.equal(first.querySelector('.product-title').textContent, 'Item 1');
  assert.equal(first.querySelector('.product-brand').textContent, 'Brand 1');
  assert.match(first.querySelector('.price').textContent, /\$19\.99/);
  assert.equal(first.querySelector('s.list-price').textContent, '$30.00');
  assert.equal(first.querySelector('.badge').textContent, 'Best Seller');
  assert.equal(first.querySelector('.rating').getAttribute('aria-label'), '4.5 out of 5 stars, 1234 reviews');
  assert.ok(first.querySelector('[data-action="add-cart"]') && first.querySelector('[data-action="save"]'));
  // DTO strings are text, never markup.
  assert.equal(second.querySelector('.product-title').textContent, html);
  assert.equal(second.querySelector('img'), null);
  assert.equal(app.q('main img[src="x"]'), null);
  assert.equal(app.q('[data-action="toggle-sponsored"]').textContent, 'Show 1 sponsored');
  app.click('[data-action="toggle-sponsored"]');
  assert.equal(app.cards().length, 3);
  assert.equal(app.q('[data-action="toggle-sponsored"]').textContent, 'Hide 1 sponsored');
  assert.equal(app.q('a[rel="next"]').getAttribute('href'), '#/search?q=lamp&page=2');
  assert.equal(app.q('a[rel="prev"]'), null);
  assert.equal(app.qa('.skeleton').length, 0);
});

test('a slow search shows a skeleton grid first, and repeated visits come from the cache', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const app = await boot(null, { bridge: { search: async () => { await gate; return results([item(1)]); } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.qa('.skeleton').length === 8, 'skeleton');
  assert.equal(app.q('#search').value, 'lamp');
  release();
  await app.until(() => app.cards().length === 1, 'results');
  assert.equal(app.qa('.skeleton').length, 0);
  await app.navigate('/lists');
  await app.navigate('/search?q=lamp');
  assert.equal(app.cards().length, 1, 'cached results are painted immediately');
  await wait(30);
  assert.equal(app.requests.filter(r => r.type === 'search').length, 1);
});

test('sort and pagination update the hash and refetch from Amazon', async t => {
  const app = await boot(null, { bridge: { search: async ({ q, page, sort }) => results([item(page, { title: `Page ${page} ${sort || 'featured'}` })], { q, page, sort, hasNext: page < 3 }) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length, 'first page');
  assert.deepEqual(app.qa('#sort option').map(o => o.value), ['', 'price-asc-rank', 'price-desc-rank', 'review-rank', 'date-desc-rank']);
  app.click('a[rel="next"]');
  await app.until(() => /Page 2 featured/.test(app.q('.product-title')?.textContent ?? ''), 'page 2');
  assert.equal(app.w.location.hash, '#/search?q=lamp&page=2');
  app.q('#sort').value = 'price-asc-rank';
  app.q('#sort').dispatchEvent(new app.w.Event('change', { bubbles: true }));
  await app.until(() => /Page 1 price-asc-rank/.test(app.q('.product-title')?.textContent ?? ''), 'sorted page 1');
  assert.equal(app.w.location.hash, '#/search?q=lamp&sort=price-asc-rank');
  assert.equal(app.q('#sort').value, 'price-asc-rank');
  app.click('a[rel="next"]');
  await app.until(() => /Page 2 price-asc-rank/.test(app.q('.product-title')?.textContent ?? ''), 'sorted page 2');
  assert.equal(app.w.location.hash, '#/search?q=lamp&page=2&sort=price-asc-rank');
  assert.ok(app.q('a[rel="prev"]'));
  assert.deepEqual(app.requests.map(r => r.payload), [
    { q: 'lamp', page: 1, sort: '' }, { q: 'lamp', page: 2, sort: '' }, { q: 'lamp', page: 1, sort: 'price-asc-rank' }, { q: 'lamp', page: 2, sort: 'price-asc-rank' },
  ]);
});

test('autocomplete is an accessible combobox with keyboard selection', async t => {
  const suggestions = Array.from({ length: 10 }, (_, i) => `lamp ${i}`);
  const app = await boot(null, { bridge: { suggest: async ({ q }) => ({ q, suggestions }), search: async () => results([item(1)]) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  const input = app.q('#search');
  assert.equal(input.getAttribute('role'), 'combobox');
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(input.getAttribute('aria-controls'), 'suggest-list');
  assert.equal(app.q('#suggest-list').getAttribute('role'), 'listbox');
  app.fill('#search', 'lam');
  await app.until(() => app.qa('#suggest-list [role="option"]').length, 'suggestions');
  assert.equal(app.qa('[role="option"]').length, 8);
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  assert.equal(app.q('#suggest-list').hidden, false);
  assert.deepEqual(app.requests.filter(r => r.type === 'suggest').map(r => r.payload.q), ['lam']);
  app.key('#search', 'ArrowDown');
  assert.equal(input.getAttribute('aria-activedescendant'), 'suggest-0');
  assert.equal(app.q('#suggest-0').getAttribute('aria-selected'), 'true');
  app.key('#search', 'ArrowDown'); app.key('#search', 'ArrowDown');
  assert.equal(input.getAttribute('aria-activedescendant'), 'suggest-2');
  app.key('#search', 'ArrowUp');
  assert.equal(input.getAttribute('aria-activedescendant'), 'suggest-1');
  assert.equal(app.qa('[aria-selected="true"]').length, 1);
  app.key('#search', 'Escape');
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(app.qa('[role="option"]').length, 0);
  app.fill('#search', 'lamp');
  await app.until(() => app.qa('[role="option"]').length, 'suggestions again');
  app.key('#search', 'ArrowUp');
  assert.equal(input.getAttribute('aria-activedescendant'), 'suggest-7', 'ArrowUp from nothing wraps to the last option');
  app.key('#search', 'ArrowDown');
  assert.equal(input.getAttribute('aria-activedescendant'), 'suggest-0');
  app.key('#search', 'ArrowDown');
  app.key('#search', 'Enter');
  await app.until(() => app.cards().length, 'results');
  assert.equal(app.w.location.hash, '#/search?q=lamp+1');
  assert.equal(app.q('#search').value, 'lamp 1');
});

test('clicking a suggestion searches it, and stale suggestion responses are discarded', async t => {
  const app = await boot(null, { bridge: { suggest: async ({ q }) => { if (q === 'a') { await wait(200); return { suggestions: ['stale answer'] }; } return { suggestions: ['fresh answer', 'another'] }; }, search: async () => results([item(1)]) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  app.fill('#search', 'a');
  await wait(110);
  app.fill('#search', 'ab');
  await app.until(() => app.qa('[role="option"]').length === 2, 'fresh suggestions');
  await wait(220);
  assert.deepEqual(app.qa('[role="option"]').map(o => o.textContent), ['fresh answer', 'another']);
  app.click('#suggest-1');
  await app.until(() => app.cards().length, 'results');
  assert.equal(app.w.location.hash, '#/search?q=another');
  assert.deepEqual(app.requests.filter(r => r.type === 'search').map(r => r.payload.q), ['another']);
});

test('a product page renders instantly from search data, then hydrates with the full product', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const app = await boot(null, { bridge: { search: async () => results([item(1), item(2)]), product: async () => { await gate; return productDto(); } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === 2, 'cards');
  await app.navigate('/product/B000000001');
  // Instant: title, brand, price and image come from the search card while Amazon is still loading.
  assert.equal(app.q('h1').textContent, 'Item 1');
  assert.match(app.q('.detail-info').textContent, /Brand 1/);
  assert.match(app.q('.price').textContent, /\$11\.00/);
  assert.ok(app.q('#gallery-main img'));
  assert.ok(app.q('.status.loading'));
  assert.equal(app.q('.bullets'), null);
  assert.equal(app.q('.back').getAttribute('href'), '#/search?q=lamp');
  release();
  await app.until(() => app.q('.bullets'), 'hydration');
  assert.equal(app.q('.status'), null);
  assert.equal(app.q('h1').textContent, 'Item 1 — full title');
  assert.deepEqual(app.qa('.bullets li').map(li => li.textContent), ['Quiet motor', 'Folds flat']);
  assert.deepEqual(app.qa('.specs tr').map(tr => tr.textContent), ['MaterialSteel', 'Weight2 lb']);
  assert.match(app.q('.crumbs').textContent, /Home › Lamps/);
  assert.match(app.q('.stock').textContent, /In Stock/);
  assert.match(app.q('.seller').textContent, /Sold by Amazon/);
  assert.match(app.q('.price').textContent, /\$12\.50/);
  assert.equal(app.q('s.list-price').textContent, '$15.00');
  assert.equal(app.q('.hint'), null);
  assert.equal(app.q('.detail-info a[target="_blank"]').href, 'https://www.amazon.com/dp/B000000001');
  assert.doesNotMatch(app.q('.detail-info a[target="_blank"]').href, /tag=/);
  // Gallery: main image plus thumbnail buttons.
  assert.equal(app.qa('.thumb-btn').length, 3);
  assert.equal(app.q('#gallery-main img').src, `https://m.media-amazon.com/images/I/${IMG}._AC_SL1000_.jpg`);
  app.click('.thumb-btn[data-index="1"]');
  assert.equal(app.q('#gallery-main img').src, 'https://m.media-amazon.com/images/I/81AAAAAA11._AC_SL1000_.jpg');
  assert.equal(app.q('.thumb-btn[data-index="1"]').getAttribute('aria-pressed'), 'true');
  assert.equal(app.q('.thumb-btn[data-index="0"]').getAttribute('aria-pressed'), 'false');
  // Variants: one select per dimension; choosing a value navigates to the best-matching option.
  const selects = app.qa('select[data-variant]');
  assert.deepEqual(selects.map(s => s.value), ['Red', 'S']);
  assert.deepEqual([...selects[0].options].map(o => o.value), ['Red', 'Blue']);
  selects[0].value = 'Blue';
  selects[0].dispatchEvent(new app.w.Event('change', { bubbles: true }));
  await wait(15);
  assert.equal(app.w.location.hash, '#/product/B000000003');
  await app.until(() => app.requests.some(r => r.type === 'product' && r.payload.asin === 'B000000003'), 'variant fetch');
});

test('a product page works for any valid ASIN and refreshes saved details without touching the note', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const app = await boot({ products: [{ id: 'B000000001', title: 'Amazon product B000000001', price: 99, note: 'Mine' }] }, { bridge: { product: async () => { await gate; return productDto({ buyable: false }); } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000001');
  assert.equal(app.q('h1').textContent, 'Amazon product B000000001');
  assert.match(app.q('.user-note').textContent, /Mine/);
  assert.match(app.q('.price').textContent, /\$99\.00/);
  release();
  await app.until(() => app.q('.bullets'), 'hydration');
  assert.match(app.q('.hint').textContent, /Amazon may ask you to choose an option or seller/);
  assert.ok(app.q('[data-action="add-cart"]'));
  assert.deepEqual(app.stored().products[0], { id: 'B000000001', title: 'Item 1 — full title', brand: 'Brand 1', price: 12.5, image: IMG, note: 'Mine' });
  assert.match(app.q('.user-note').textContent, /Mine/);
  assert.ok(app.q('[data-action="edit-product"]'));
  // An unsaved ASIN also renders; nothing is stored unless the user acts.
  await app.navigate('/product/B0ABCDEF12');
  assert.equal(app.q('h1').textContent, 'Amazon product B0ABCDEF12');
  assert.equal(app.q('[data-action="edit-product"]'), null);
  assert.equal(app.stored().products.length, 1);
  await app.navigate('/product/not-an-asin');
  assert.match(app.q('main').textContent, /moved on/);
});

test('a custom title on a saved product is kept when it hydrates', async t => {
  const app = await boot({ products: [{ id: 'B000000001', title: 'My name for it', price: null }] }, { bridge: { product: async () => productDto() } });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000001');
  await app.until(() => app.q('.bullets'), 'hydration');
  assert.equal(app.q('h1').textContent, 'Item 1 — full title', 'the page shows Amazon’s current title');
  assert.equal(app.stored().products[0].title, 'My name for it');
  assert.equal(app.stored().products[0].price, 12.5);
});

test('Amazon verification and other bridge errors get calm recovery UI', async t => {
  let mode = 'verify';
  const app = await boot(null, { bridge: { search: async () => { if (mode !== 'ok') throw mode; return results([item(1)]); }, product: async () => { throw 'not-found'; } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.q('.status.error'), 'error');
  assert.match(app.q('.status.error').textContent, /Amazon wants to confirm this browser\. Open Amazon once, then come back and try again\./);
  const links = app.qa('.status.error a[target="_blank"]');
  assert.ok(links.some(a => a.href === 'https://www.amazon.com/' && a.rel === 'noopener noreferrer'));
  assert.ok(links.some(a => /^https:\/\/www\.amazon\.com\/s\?k=lamp$/.test(a.href)), 'Open on Amazon escape hatch');
  assert.equal(app.qa('.skeleton').length, 0);
  mode = 'ok';
  app.click('[data-action="retry"]');
  await app.until(() => app.cards().length === 1, 'retry results');
  assert.equal(app.q('.status'), null);
  for (const [code, pattern] of [['signin', /sign in/i], ['busy', /busy.*minute/i], ['unavailable', /Couldn.t reach Amazon/]]) {
    mode = code;
    await app.navigate(`/search?q=${code}`);
    await app.until(() => app.q('.status.error'), code);
    assert.match(app.q('.status.error').textContent, pattern);
    assert.ok(app.q('.status.error a[href^="https://www.amazon.com/s?k="]'));
  }
  await app.navigate('/product/B000000009');
  await app.until(() => app.q('.status.error'), 'not-found');
  assert.match(app.q('.status.error').textContent, /no longer on Amazon/);
  assert.equal(app.q('.status [data-action="retry"]'), null);
  assert.equal(app.q('.status a[href="https://www.amazon.com/dp/B000000009"]').target, '_blank');
  assert.equal(app.q('h1').textContent, 'Amazon product B000000009');
});

test('adding to cart or saving from a search card persists an offline snapshot', async t => {
  const app = await boot(null, { bridge: { search: async () => results([item(1, { price: 19.99 }), item(2)]) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === 2, 'cards');
  assert.equal(app.stored(), null);
  app.click('.product [data-action="add-cart"]');
  assert.deepEqual(app.stored().products, [{ id: 'B000000001', title: 'Item 1', brand: 'Brand 1', price: 19.99, image: IMG, note: '' }]);
  assert.deepEqual(app.stored().cart, [{ id: 'B000000001', quantity: 1 }]);
  app.click('.product [data-action="add-cart"]');
  assert.equal(app.stored().cart[0].quantity, 2);
  assert.equal(app.stored().products.length, 1);
  // Opening the save dialog alone does not save anything.
  app.cards()[1].querySelector('[data-action="save"]').click();
  assert.equal(app.stored().products.length, 1);
  app.click('.list-choice');
  assert.deepEqual(app.stored().lists[0].items, ['B000000002']);
  assert.equal(app.stored().products.length, 2);
  assert.ok(app.cards()[1].querySelector('.save.saved'));
  // The snapshot works with no bridge at all.
  const offline = await boot(app.stored()); t.after(() => offline.dom.window.close());
  assert.equal(offline.cards().length, 2);
  assert.equal(offline.cards()[1].querySelector('img').src, `https://m.media-amazon.com/images/I/${IMG}._AC_UL320_.jpg`);
  await offline.navigate('/cart');
  assert.equal(offline.q('.cart-item h3').textContent, 'Item 1');
});

test('unsafe links are rejected and product/list content is rendered as text', async t => {
  const app = await boot(); t.after(() => app.dom.window.close());
  const { q, click, fill, submit, navigate, stored } = app;
  click('[data-action="import"]');
  fill('[name="link"]', 'https://amazon.com.evil.test/dp/B012345678');
  submit('#import-form');
  assert.match(q('#form-error').textContent, /Use an https/);
  fill('[name="link"]', 'B012345678');
  fill('[name="title"]', '<img src=x onerror=alert(1)>');
  submit('#import-form');
  await navigate('/product/B012345678');
  assert.equal(q('h1').textContent, '<img src=x onerror=alert(1)>');
  assert.equal(q('main img'), null);
  click('[data-action="edit-product"]');
  fill('[name="title"]', 'Updated');
  submit('#import-form');
  assert.equal(q('h1').textContent, 'Updated');
  assert.equal(stored().products.length, 1);
  click('[data-action="delete-product"]');
  click('[data-action="confirm-delete-product"]');
  await navigate('/');
  assert.equal(stored().products.length, 0);
});

test('list rename, duplicate name validation, delete, and cross-tab clearing', async t => {
  const app = await boot(); t.after(() => app.dom.window.close());
  const { w, q, click, fill, submit, navigate, stored } = app;
  await navigate('/lists');
  click('[data-action="new-list"]'); fill('[name="name"]', 'Saved for later'); submit('#list-form');
  assert.match(q('#form-error').textContent, /already/);
  fill('[name="name"]', 'Weekend'); submit('#list-form');
  const list = stored().lists.find(l => l.name === 'Weekend');
  await navigate(`/lists/${list.id}`);
  click('[data-action="rename-list"]'); fill('[name="name"]', 'Next weekend'); submit('#list-form');
  assert.equal(q('h1').textContent, 'Next weekend');
  click('[data-action="delete-list"]'); click('[data-action="confirm-delete-list"]'); await navigate('/lists');
  assert.equal(stored().lists.length, 1);
  w.dispatchEvent(new w.StorageEvent('storage', { key: null, newValue: null }));
  assert.equal(w.document.querySelectorAll('.list-card').length, 1);
});

test('delete all requires confirmation, clears every item, and stays empty after reload', async t => {
  const original = {
    products: [{ id: 'B012345678', title: 'My desk lamp', price: 29.99 }],
    lists: [{ id: 'desk', name: 'Desk setup', items: ['B012345678'] }],
    cart: [{ id: 'B012345678', quantity: 2 }],
  };
  const app = await boot(original); t.after(() => app.dom.window.close());
  const { w, q, click, fill, submit, navigate, stored } = app;
  w.localStorage.setItem('bare-theme-v1', 'ocean');
  fill('#search', 'desk lamp');
  click('[data-action="delete-all"]');
  assert.match(q('#dialog').textContent, /all 1 saved product and/);
  assert.doesNotMatch(q('#dialog').textContent, /sample/i);
  assert.equal(w.document.activeElement, q('.form-actions [data-action="close-dialog"]'));
  click('.form-actions [data-action="close-dialog"]');
  assert.deepEqual(stored(), original);
  assert.equal(q('#cart-count').textContent, '2');
  click('[data-action="delete-all"]');
  click('[data-action="confirm-delete-all"]');
  assert.deepEqual(stored().products, []);
  assert.deepEqual(stored().cart, []);
  assert.deepEqual(stored().lists, [{ id: 'desk', name: 'Desk setup', items: [] }]);
  assert.equal(w.localStorage.getItem('bare-theme-v1'), 'ocean');
  assert.equal(q('#cart-count').textContent, '0');
  assert.equal(app.cards().length, 0);
  assert.equal(q('#search').value, '');
  assert.equal(q('[data-action="delete-all"]').disabled, true);
  const reload = await boot(stored()); t.after(() => reload.dom.window.close());
  assert.equal(reload.cards().length, 0);
  await navigate('/cart');
  assert.ok(q('.empty'));
  await navigate('/lists/desk');
  assert.equal(q('h1').textContent, 'Desk setup');
  assert.ok(q('.empty'));
  await navigate('/');
  click('[data-action="import"]');
  fill('[name="link"]', 'B087654321'); fill('[name="title"]', 'New product');
  submit('#import-form');
  await navigate('/');
  assert.equal(app.cards().length, 1);
});

test('delete all leaves items intact when saving the deletion fails', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp' }], cart: [{ id: 'B012345678', quantity: 1 }] });
  t.after(() => app.dom.window.close());
  const before = app.stored();
  app.click('[data-action="delete-all"]');
  const prototype = Object.getPrototypeOf(app.w.localStorage);
  const originalSetItem = prototype.setItem;
  prototype.setItem = () => { throw new Error('Quota exceeded'); };
  try { app.click('[data-action="confirm-delete-all"]'); }
  finally { prototype.setItem = originalSetItem; }
  assert.deepEqual(app.stored(), before);
  assert.equal(app.q('#dialog').open, true);
  assert.match(app.q('#delete-all-error').textContent, /Could not save/);
  assert.equal(app.q('#cart-count').textContent, '1');
  assert.equal(app.cards().length, 1);
});

test('a deletion from another tab empties visible products and closes stale dialogs', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp' }] }); t.after(() => app.dom.window.close());
  app.click('[data-action="save"]');
  assert.equal(app.q('#dialog').open, true);
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify(core.emptyState()) }));
  assert.equal(app.q('#dialog').open, false);
  assert.equal(app.cards().length, 0);
  assert.equal(app.q('#cart-count').textContent, '0');
  assert.match(app.q('#toast').textContent, /Updated from another tab/);
});

test('storage events that change nothing are ignored', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp' }] }); t.after(() => app.dom.window.close());
  app.click('[data-action="add-cart"]');
  const same = app.w.localStorage.getItem(core.STORAGE_KEY);
  app.click('[data-action="save"]');
  app.q('#toast').textContent = '';
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: same }));
  assert.equal(app.q('#dialog').open, true, 'an identical value must not close the dialog');
  assert.equal(app.q('#toast').textContent, '');
  // Textually different but equivalent after normalization is also a no-op.
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify({ ...JSON.parse(same), extra: 1 }) }));
  assert.equal(app.q('#dialog').open, true);
  assert.equal(app.q('#toast').textContent, '');
  // Unrelated keys are ignored too.
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: 'other', newValue: '{}' }));
  assert.equal(app.q('#dialog').open, true);
});

test('a real change from another tab never closes a form the user is typing in', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp' }] }); t.after(() => app.dom.window.close());
  app.click('[data-action="import"]');
  app.fill('[name="title"]', 'half typed');
  const next = { ...core.emptyState(), products: [{ id: 'B087654321', title: 'From the other tab', brand: null, price: null, image: null, note: '' }] };
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify(next) }));
  assert.equal(app.q('#dialog').open, true);
  assert.equal(app.q('[name="title"]').value, 'half typed');
  assert.equal(app.cards().length, 1);
  assert.equal(app.q('.product-title').textContent, 'From the other tab');
  assert.match(app.q('#toast').textContent, /Updated from another tab/);
  app.click('[data-action="close-dialog"]');
  app.q('#toast').textContent = '';
  const again = { ...next, lists: [{ id: 'x', name: 'New name', items: [] }] };
  app.click('[data-action="close-dialog"]');
  app.click('[data-action="save"]');
  app.click('[data-action="new-list"]');
  app.fill('[name="name"]', 'typing');
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify(again) }));
  assert.equal(app.q('#dialog').open, true);
  assert.equal(app.q('[name="name"]').value, 'typing');
});

test('Content-Security-Policy is declared and the app never emits inline styles or handlers', async t => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https:\/\/m\.media-amazon\.com https:\/\/images-na\.ssl-images-amazon\.com; connect-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'">/);
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.match(html, /<meta name="darkreader-lock">/);
  assert.doesNotMatch(html, /\sstyle=|\son[a-z]+=/);
  const app = await boot({ products: [{ id: 'B000000001', title: 'Saved', image: IMG }], cart: [{ id: 'B000000001', quantity: 1 }] }, {
    bridge: { search: async () => results([item(1, { badge: 'Best Seller', rating: 4, reviews: 5, listPrice: 40, price: 20 }), item(2, { sponsored: true })], { hasNext: true }), product: async () => productDto(), suggest: async () => ({ suggestions: ['one', 'two'] }) },
  });
  t.after(() => app.dom.window.close());
  const audit = label => {
    const bad = app.qa('main *, #dialog *, #suggest-list *, .header *, .footer *').filter(node => node.hasAttribute('style') || [...node.attributes].some(a => a.name.startsWith('on')) || node.tagName === 'SCRIPT');
    assert.equal(bad.length, 0, `${label}: inline style/handler found on ${bad.map(n => n.outerHTML.slice(0, 80))}`);
  };
  await app.settle(); audit('home');
  app.fill('#search', 'x'); await app.until(() => app.qa('[role="option"]').length, 'suggest'); audit('suggest');
  for (const hash of ['/search?q=lamp', '/product/B000000001', '/cart', '/lists']) {
    await app.navigate(hash);
    await wait(60);
    audit(hash);
  }
  app.click('[data-action="about"]'); audit('about');
});
