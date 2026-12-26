import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import * as core from '../public/core.js';
import { createBridge } from '../public/bridge.js';
import * as cacheModule from '../public/cache.js';
import * as motionModule from '../public/motion.js';
import * as settingsModule from '../public/settings.js';
import * as dataModule from '../public/data.js';
import * as guideModule from '../public/guide.js';
import * as formsModule from '../public/forms.js';
import * as searchModule from '../public/search.js';
import * as zoomModule from '../public/zoom.js';
import * as variantsModule from '../public/variants.js';
import * as preloadModule from '../public/preload.js';
import { fakeIDB } from './fixtures/fake-idb.mjs';
import { fakeD1 } from './fixtures/fake-d1.mjs';
import { handle } from '../server/api.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const IMG = '71k0d1eTetL';

/**
 * Boots the real index.html + app.js in jsdom. Pass `bridge` ({ search, product, suggest, 'cart:open' } handlers) to
 * simulate the Bare Bridge extension; handlers may throw a protocol error code string.
 */
// Background preloading of search results waits an hour (to start, and after each preload) unless a test sets `preload`
// timings, so request counts stay exact.
async function boot(savedState, { bridge, idb, now, fetch, before, userAgent, installed = () => true, searchReady, preload = { startMs: 3600000, gapMs: 3600000 } } = {}) {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost:3000/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  if (userAgent) Object.defineProperty(w.navigator, 'userAgent', { value: userAgent });
  w.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { if (!this.open) return; this.open = false; this.dispatchEvent(new w.Event('close')); }; // like a browser
  if (savedState) w.localStorage.setItem(core.STORAGE_KEY, JSON.stringify(savedState));
  if (fetch) w.fetch = fetch;
  before?.(w);
  const requests = [];
  if (bridge) {
    w.addEventListener('message', event => {
      if (event.data?.channel !== 'bare-bridge' || event.data.direction !== 'request' || !installed()) return;
      const m = JSON.parse(JSON.stringify(event.data)); // plain objects, not jsdom-realm ones
      if (m.type !== 'ping') requests.push({ type: m.type, payload: m.payload });
      const handler = m.type === 'ping' ? () => ({ ready: true, version: '2.0.0' }) : bridge[m.type];
      Promise.resolve().then(() => handler ? handler(m.payload) : Promise.reject('bad-request')).then(
        data => ({ ok: true, data }),
        error => ({ ok: false, error: String(error?.message ?? error) }),
      ).then(result => w.dispatchEvent(new w.MessageEvent('message', { data: { channel: 'bare-bridge', direction: 'response', id: m.id, ...result }, origin: w.location.origin, source: w })));
    });
  }
  // Modules are loaded in the Node realm, so a fake clock and fake IndexedDB are injected through thin wrappers.
  if (now) w.Date.now = now;
  w.__core = now ? { ...core, createCache: (max, ttl) => core.createCache(max, ttl, now) } : core;
  w.__cache = { ...cacheModule, createStore: options => cacheModule.createStore({ ...options, ...(idb && { idb }), ...(now && { now }) }) };
  w.__motion = motionModule;
  w.__settings = { createSettings: app => settingsModule.createSettings({ ...app, win: w }) };
  w.__guide = guideModule;
  w.__forms = formsModule;
  w.__search = { createSearchExtras: (app, shown) => searchModule.createSearchExtras({ ...app, win: w }, shown) };
  w.__searchLoad = () => Promise.resolve(searchReady).then(() => w.__search);
  w.__variants = variantsModule;
  w.__zoom = { createZoom: app => zoomModule.createZoom({ ...app, win: w }) };
  w.__preload = { createPreloader: app => preloadModule.createPreloader({ ...app, win: w, ...preload }) };
  w.__data = { createDataTools: app => dataModule.createDataTools(Object.create(app, { win: { value: w } })) }; // keeps app's state getter/setter live
  w.__bridge = { createBridge: win => createBridge(win, { pingTimeout: 40 }) };
  const source = (await readFile(new URL('../public/app.js', import.meta.url), 'utf8'))
    .replace(/^import \{([^}]+)\} from '.\/core.js';/m, 'const {$1} = window.__core;')
    .replace(/^import \{([^}]+)\} from '.\/bridge.js';/m, 'const {$1} = window.__bridge;')
    .replace(/^import \{([^}]+)\} from '.\/cache.js';/m, 'const {$1} = window.__cache;')
    .replace(/^import \{([^}]+)\} from '.\/motion.js';/m, 'const {$1} = window.__motion;')
    .replace("import('./settings.js')", 'Promise.resolve(window.__settings)')
    .replace("import('./data.js')", 'Promise.resolve(window.__data)')
    .replace("import('./guide.js')", 'Promise.resolve(window.__guide)')
    .replace("import('./forms.js')", 'Promise.resolve(window.__forms)')
    .replace("import('./search.js')", 'window.__searchLoad()')
    .replace("import('./zoom.js')", 'Promise.resolve(window.__zoom)')
    .replace("import('./variants.js')", 'Promise.resolve(window.__variants)')
    .replace("import('./preload.js')", 'Promise.resolve(window.__preload)');
  w.eval(await readFile(new URL('../public/account.js', import.meta.url), 'utf8')); // a classic script right after the header
  w.eval(await readFile(new URL('../public/panels.js', import.meta.url), 'utf8')); // so is this one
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
  const openForm = async (selector, form = '#import-form') => { click(selector); await until(() => q('#dialog').open && q(form), form); }; // forms.js loads on first use
  const sortBy = async value => { click('#sort'); click(`#pop [data-sort="${value}"]`); }; // the Sort list under its button
  const openFilters = async () => { await until(() => q('[data-action="filters"]:not(:disabled)'), 'Filters button'); click('[data-action="filters"]'); };
  return { dom, w, q, qa, click, fill, submit, key, navigate, until, settle, stored, requests, cards, openForm, sortBy, openFilters };
}

const item = (n, extra = {}) => ({ asin: `B00000000${n}`, title: `Item ${n}`, brand: `Brand ${n}`, price: 10 + n, listPrice: null, rating: null, reviews: null, image: IMG, badge: null, sponsored: false, ...extra });
const results = (items, extra = {}) => ({ q: 'lamp', page: 1, sort: '', items, hasNext: false, ...extra });
const productDto = (extra = {}) => ({
  asin: 'B000000001', title: 'Item 1 — full title', brand: 'Brand 1', price: 12.5, listPrice: 15, rating: 4.4, reviews: 321,
  images: [IMG, '81AAAAAA11', '91BBBBBB22'], bullets: ['Quiet motor', 'Folds flat'], details: [['Material', 'Steel'], ['Weight', '2 lb']],
  breadcrumbs: ['Home', 'Lamps'], availability: 'In Stock', buyable: true, soldBy: 'Amazon', shipsFrom: 'Amazon',
  variants: { dimensions: ['Color', 'Size'], options: [{ asin: 'B000000001', values: ['Red', 'S'] }, { asin: 'B000000002', values: ['Red', 'M'] }, { asin: 'B000000003', values: ['Blue', 'S'], image: 'A1BLUEMAIN' }],
    choices: [[{ value: 'Blue', image: 'S1BLUETILE' }, { value: 'Red', image: 'S1REDTILE' }], [{ value: 'S', image: null }, { value: 'M', image: null }]] },
  ...extra,
});

test('keyless journey: import, details, list, cart, quantities, persistence', async t => {
  const app = await boot(); t.after(() => app.dom.window.close());
  const { q, click, fill, submit, navigate, stored } = app;
  assert.equal(app.cards().length, 0);
  assert.match(q('.empty').textContent, /Start with one good find/);
  await app.openForm('[data-action="import"]');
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
  await app.openForm('[data-action="new-list"]', '#list-form');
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
  assert.equal(q('.cart-item .cart-name').getAttribute('href'), '#/product/B012345678');
  assert.equal(q('.summary a[target="_blank"]').href, 'https://www.amazon.com/gp/cart/view.html');
  const reload = await boot(stored()); t.after(() => reload.dom.window.close());
  assert.equal(reload.q('#cart-count').textContent, '2');
  assert.equal(reload.cards().length, 1);
  await navigate(`/lists/${list.id}`);
  assert.equal(q('.product-title').textContent, 'My desk lamp');
  await navigate('/product/B012345678');
  click('#detail [data-action="save"]');
  const choice = `.list-choice[data-list="${list.id}"]`;
  assert.equal(q(choice).getAttribute('aria-pressed'), 'true');
  click(choice); // chosen again: off the list, still saved
  assert.equal(q(choice).getAttribute('aria-pressed'), 'false');
  assert.equal(stored().lists.find(l => l.id === list.id).items.length, 0);
  await navigate(`/lists/${list.id}`);
  assert.equal(app.cards().length, 0);
  assert.equal(stored().cart.length, 1);
});

test('saved products load the first rows of photos at once, and survive the bridge answer', async t => {
  const products = Array.from({ length: 13 }, (_, i) => ({ id: `B0000000${String(i).padStart(2, '0')}`, title: `Saved ${i}`, price: 1, image: IMG }));
  const app = await boot({ products }); t.after(() => app.dom.window.close());
  assert.equal(app.cards().length, 13);
  const loading = app.cards().map(c => c.querySelector('img').getAttribute('loading'));
  assert.deepEqual(loading.slice(6, 10), [null, null, 'lazy', 'lazy']);
  app.click('[data-action="list-menu"]'); // before the bridge has answered
  const first = app.cards()[0];
  await app.settle(); // no bridge here: the answer is "no", and the rows would look the same
  assert.equal(app.cards()[0], first, 'the rows were not rebuilt');
  assert.equal(app.q('[data-action="list-menu"]').getAttribute('aria-expanded'), 'true');
  assert.ok(app.q('#pop').classList.contains('show'));
});

test('a saved product can be removed from its page, and a list keeps the product when it leaves the list', async t => {
  const list = { id: 'list-1', name: 'Desk', items: ['B012345678', 'B087654321'] };
  const app = await boot({ products: [{ id: 'B012345678', title: 'Desk lamp', price: 20 }, { id: 'B087654321', title: 'Pocket notebook', price: 5 }], lists: [list], cart: [{ id: 'B012345678', quantity: 1 }] });
  t.after(() => app.dom.window.close());
  const { q, click, navigate, stored } = app;
  await navigate('/product/B012345678');
  await app.openForm('[data-action="delete-product"]', '[data-action="confirm-delete-product"]');
  assert.equal(stored().products.length, 2);
  click('dialog [data-action="confirm-delete-product"]');
  await wait(15);
  assert.deepEqual(stored().products.map(p => p.id), ['B087654321']);
  assert.deepEqual(stored().lists[0].items, ['B087654321']);
  assert.equal(stored().cart.length, 0);
  assert.equal(app.w.location.hash, '#/', 'back to the saved products');
  assert.equal(app.cards().length, 1);
  assert.equal(q('.product-title').textContent, 'Pocket notebook');
  await navigate('/product/B087654321');
  click('#detail [data-action="save"]');
  click('.list-choice[data-list="list-1"]');
  assert.deepEqual(stored().lists[0].items, []);
  assert.equal(stored().products.length, 1);
});

test('menus open under their button, and close on Escape, / and a click elsewhere', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Desk lamp', price: 20 }], lists: [{ id: 'list-1', name: 'Desk', items: [] }] });
  t.after(() => app.dom.window.close());
  const { w, q, click, key, navigate } = app;
  const button = q('[data-action="list-menu"]'), open = () => button.getAttribute('aria-expanded') === 'true' && q('#pop').classList.contains('show');
  assert.equal(button.getAttribute('aria-label'), 'List options');
  assert.ok(q('#pop').hasAttribute('inert'), 'a closed menu can’t be reached');
  button.click();
  assert.ok(open());
  assert.ok(!q('#pop').hasAttribute('inert'));
  assert.equal(w.document.activeElement.textContent, 'Add a product by link', 'focus moves in');
  key('#pop .menu-item', 'ArrowDown');
  assert.equal(w.document.activeElement.textContent, 'New list');
  key('#pop .menu-item', 'Tab'); // stays inside
  assert.ok(q('#pop').contains(w.document.activeElement));
  key('#pop .menu-item', 'Escape');
  assert.ok(!open());
  assert.equal(w.document.activeElement, button, 'focus returns');
  button.click();
  key('#pop .menu-item', '/');
  assert.ok(!open());
  assert.equal(w.document.activeElement, q('#search'));
  button.click();
  click('#left-title'); // a click elsewhere closes it
  assert.ok(!open());
  button.click();
  button.click(); // and so does the button itself
  assert.ok(!open());
  await navigate('/lists/list-1');
  click('[data-action="list-menu"]');
  assert.deepEqual(app.qa('#pop .menu-item').map(b => b.textContent), ['Add a product by link', 'New list', 'Rename Desk', 'Remove Desk']);
});

test('lazy module failures and stale form opens degrade cleanly without clobbering state', async t => {
  const list = { id: 'list-1', name: 'Desk', items: [] };
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp', price: 20 }], lists: [list] });
  t.after(() => app.dom.window.close());
  const { w, q, click, fill, submit, navigate, until } = app;

  // The settings window failing to load says so and goes back to where the person was, instead of rejecting unhandled.
  const failing = Promise.reject(new Error('offline'));
  failing.catch(() => {});
  const real = w.__settings;
  w.__settings = failing;
  await navigate('/diagnostics');
  await until(() => /Couldn’t load this part of Bare/.test(q('#toast').textContent), 'load error');
  await until(() => ['', '#/'].includes(w.location.hash), 'back where they were');
  assert.equal(q('#window').open, false);
  w.__settings = real;
  await navigate('/diagnostics');
  await until(() => q('#window').open && q('.facts'), 'diagnostics on the next try');

  // Clicking Add product and navigating away before forms.js resolves must not open a stale dialog.
  await navigate('/');
  let resolveForms;
  w.__forms = new Promise(resolve => { resolveForms = resolve; });
  click('[data-action="import"]');
  await navigate('/lists');
  resolveForms(formsModule);
  await wait(20);
  assert.equal(q('#dialog').open, false);

  // A background storage re-render on the same page must not drop a pending form open.
  const app2 = await boot({ products: [{ id: 'B012345678', title: 'Lamp', price: 20 }], lists: [list] });
  t.after(() => app2.dom.window.close());
  let resolveSamePage;
  app2.w.__forms = new Promise(resolve => { resolveSamePage = resolve; });
  app2.click('[data-action="import"]');
  const updated = { ...core.emptyState(), products: [{ id: 'B012345678', title: 'Lamp updated', brand: null, price: 20, image: null, note: '' }], lists: [list] };
  app2.w.dispatchEvent(new app2.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify(updated) }));
  resolveSamePage(formsModule);
  await app2.until(() => app2.q('#dialog').open && app2.q('#import-form'), 'form after same-page storage update');

  // Deleting a list in another tab while its Rename dialog is open fails gracefully on submit.
  await navigate('/lists/list-1');
  w.__forms = formsModule;
  click('[data-action="list-menu"]');
  await app.openForm('[data-action="rename-list"]', '#list-form');
  const next = { ...core.emptyState(), products: [{ id: 'B012345678', title: 'Lamp', brand: null, price: 20, image: null, note: '' }] };
  w.dispatchEvent(new w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify(next) }));
  fill('[name="name"]', 'Renamed');
  submit('#list-form');
  assert.match(q('#form-error').textContent, /removed/i);
});

test('without the bridge, local filtering, the Amazon fallback, and import still work', async t => {
  const saved = { products: [{ id: 'B012345678', title: 'Desk lamp', price: 20 }, { id: 'B087654321', title: 'Pocket notebook', price: 5 }] };
  const app = await boot(saved); t.after(() => app.dom.window.close());
  const { q, click, fill, navigate, settle } = app;
  await settle();
  assert.equal(app.cards().length, 2);
  assert.equal(q('#search').getAttribute('role'), 'combobox');
  fill('#saved-q', 'notebook');
  assert.equal(app.cards().length, 1);
  assert.equal(app.w.location.hash, '#/?q=notebook', 'a reload keeps the filter');
  fill('#saved-q', 'does not exist');
  assert.match(q('.empty').textContent, /Nothing saved matches/);
  assert.equal(q('.empty a[target="_blank"]').href, 'https://www.amazon.com/s?k=does+not+exist');
  assert.equal(q('.empty a[target="_blank"]').rel, 'noopener noreferrer');
  fill('#saved-q', '');
  assert.equal(app.cards().length, 2);
  assert.equal(app.w.location.hash, '#/');
  await app.openForm('[data-action="import"]');
  assert.equal(q('#dialog').open, true);
  click('[data-action="close-dialog"]');
  fill('#search', 'lamp');
  app.submit('#search-form');
  await wait(15);
  assert.match(q('#rows').textContent, /Bare Bridge/);
  click('#rows [data-action="setup"]');
  await app.until(() => q('#bridge-setup'), 'the setup dialog'); // guide.js loads on first use
  assert.match(q('#dialog').textContent, /Store listings for Chrome and Edge are coming soon/);
  click('[data-action="close-dialog"]');
  assert.equal(app.w.location.hash, '#/search?q=lamp');
  assert.equal(new URL(q('#rows a[target="_blank"]').href).searchParams.get('k'), 'lamp');
  assert.equal(q('.skeleton'), null);
  assert.equal(app.requests.length, 0);
});

test('sample products from older versions are dropped silently', async t => {
  const app = await boot({ products: [{ id: 'sample-1', title: 'Old' }, { id: 'B012345678', title: 'Lamp' }], lists: [{ id: 'a', name: 'A', items: ['sample-1', 'B012345678'] }], cart: [{ id: 'sample-2', quantity: 2 }], samplesHidden: false });
  t.after(() => app.dom.window.close());
  assert.equal(app.cards().length, 1);
  assert.equal(app.q('#cart-count').textContent, '0');
  await app.navigate('/cart');
  assert.match(app.q('.cart-empty').textContent, /Add something/);
  await app.navigate('/lists/a');
  assert.equal(app.cards().length, 1);
});

test('a cart row without a product cannot crash the cart page', async t => {
  const saved = { products: [{ id: 'B012345678', title: 'Lamp' }], cart: [{ id: 'B087654321', quantity: 3 }, { id: 'B012345678', quantity: 2 }] };
  const app = await boot(saved); t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  assert.deepEqual(app.qa('.cart-item').map(row => row.querySelector('.quantity span').textContent), ['2']);
  assert.equal(app.q('#cart-items').textContent, '2 items');
});

test('a saved cart shows each product link beside its quantity', async t => {
  const saved = { products: [{ id: 'B012345678', title: 'Lamp' }, { id: 'B087654321', title: 'Notebook', image: IMG }], cart: [{ id: 'B087654321', quantity: 3 }, { id: 'B012345678', quantity: 2 }] };
  const app = await boot(saved); t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  const rows = app.qa('.cart-item');
  assert.deepEqual(rows.map(row => [row.querySelector('.cart-name').getAttribute('href'), row.querySelector('.quantity span').textContent]), [
    ['#/product/B087654321', '3'],
    ['#/product/B012345678', '2'],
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
  await app.until(() => app.q('#bridge-setup'), 'the setup dialog');
  assert.equal(app.q('#dialog').open, true);
  assert.equal(app.q('#dialog a[download]').getAttribute('href'), './bare-cart-helper.zip');
  assert.doesNotMatch(app.q('#dialog').innerHTML, /github\.io/);
  assert.match(app.q('#dialog').textContent, /Bare Bridge/);
  assert.match(app.q('#dialog').textContent, /Store listings for Chrome and Edge are coming soon\./);
  const amo = app.q('#dialog a[href="https://addons.mozilla.org/firefox/addon/bare-bridge/"]');
  assert.ok(amo, 'Firefox Add-ons link');
  assert.equal(amo.target, '_blank');
  assert.equal(amo.rel, 'noopener noreferrer');
  assert.equal(app.q('.summary a[target="_blank"]').href, 'https://www.amazon.com/gp/cart/view.html');
  assert.deepEqual(app.stored(), saved);
});

test('desktop Firefox gets the Firefox Add-ons install instead of the unpacked ZIP', async t => {
  const saved = { products: [{ id: 'B012345678', title: 'Desk lamp', price: 20 }], lists: [], cart: [{ id: 'B012345678', quantity: 1 }] };
  const app = await boot(saved, { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0' });
  t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  await app.settle();
  app.click('[data-action="transfer-amazon"]');
  await app.until(() => app.q('#bridge-setup'), 'the setup dialog');
  assert.equal(app.q('#dialog').open, true);
  assert.equal(app.q('#dialog a[download]'), null);
  assert.doesNotMatch(app.q('#dialog').textContent, /Load unpacked|coming soon/);
  const install = app.q('#dialog .form-actions a.button');
  assert.match(install.textContent, /Add to Firefox/);
  assert.equal(install.href, 'https://addons.mozilla.org/firefox/addon/bare-bridge/');
  assert.equal(install.rel, 'noopener noreferrer');
});

test('Firefox for Android keeps the desktop instructions (the add-on is desktop only)', async t => {
  const app = await boot(null, { userAgent: 'Mozilla/5.0 (Android 15; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0' });
  t.after(() => app.dom.window.close());
  await app.settle();
  app.click('[data-action="setup"]');
  await app.until(() => app.q('#bridge-setup'), 'the setup dialog');
  assert.ok(app.q('#dialog a[download]'));
  assert.doesNotMatch(app.q('#dialog').textContent, /Add to Firefox/);
});

test('a bridge installed while Bare is open connects without a reload', async t => {
  let present = false;
  const saved = { products: [{ id: 'B012345678', title: 'Desk lamp', price: 20 }], lists: [], cart: [{ id: 'B012345678', quantity: 1 }] };
  const app = await boot(saved, { bridge: { 'cart:open': () => ({ opened: true }) }, installed: () => present });
  t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  await app.settle();
  const transfer = '[data-action="transfer-amazon"]';
  assert.match(app.q(transfer).textContent, /Set up Amazon transfer/);
  app.click(transfer);
  await app.until(() => app.q('#dialog #bridge-setup'), 'the setup dialog');
  // The extension's content script arrives in the open tab and announces itself.
  present = true;
  app.w.dispatchEvent(new app.w.MessageEvent('message', { data: { channel: 'bare-bridge', direction: 'announce', version: '2.0.0' }, origin: app.w.location.origin, source: app.w }));
  assert.equal(app.q('#dialog').open, false);
  assert.match(app.q(transfer).textContent, /Continue to Amazon/);
  assert.match(app.q('#toast').textContent, /Bare Bridge is connected/);
  app.click(transfer);
  await app.until(() => app.requests.some(r => r.type === 'cart:open'), 'cart:open request');
  assert.deepEqual(app.requests.find(r => r.type === 'cart:open').payload, { items: [{ id: 'B012345678', quantity: 1 }] });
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
  // The search itself, then a quiet low-priority preload of page 2.
  await app.until(() => app.requests.length === 2, 'next page preload');
  assert.deepEqual(app.requests.filter(r => r.type === 'search'), [{ type: 'search', payload: { q: 'lamp', page: 1, sort: '' } }, { type: 'search', payload: { q: 'lamp', page: 2, sort: '', priority: 'low' } }]);
  assert.equal(app.cards().length, 2);
  const [first, second] = app.cards();
  const img = first.querySelector('img');
  assert.equal(img.src, `https://m.media-amazon.com/images/I/${IMG}._AC_UL320_.jpg`);
  assert.equal(img.getAttribute('loading'), null, 'the first row loads its photos at once');
  assert.equal(img.getAttribute('decoding'), 'async');
  assert.equal(img.getAttribute('referrerpolicy'), 'no-referrer');
  assert.ok(img.getAttribute('width') && img.getAttribute('height'));
  assert.equal(first.querySelector('.product-title').textContent, 'Item 1');
  assert.match(first.querySelector('.price').textContent, /\$19\.99/);
  assert.equal(first.querySelector('.rating').getAttribute('aria-label'), '4.5 out of 5 stars, 1234 reviews');
  assert.equal(first.querySelector('[data-action="add-cart"]').getAttribute('aria-label'), 'Add Item 1 to cart');
  // DTO strings are text, never markup.
  assert.equal(second.querySelector('.product-title').textContent, html);
  assert.equal(second.querySelector('img'), null);
  assert.equal(app.q('main img[src="x"]'), null);
  await app.openFilters();
  const sponsored = app.q('[data-action="toggle-sponsored"]');
  assert.equal(sponsored.textContent, 'Show sponsored results (1)');
  assert.equal(sponsored.getAttribute('role'), 'switch');
  assert.equal(sponsored.getAttribute('aria-checked'), 'false');
  sponsored.click();
  assert.equal(app.cards().length, 3);
  assert.equal(app.qa('.product .ad').length, 1, 'marked as sponsored');
  assert.equal(sponsored.getAttribute('aria-checked'), 'true');
  assert.ok(sponsored.isConnected, 'the switch itself stays put');
  sponsored.click();
  assert.equal(app.cards().length, 2);
  assert.equal(app.q('a[rel="next"]').getAttribute('href'), '#/search?q=lamp&page=2');
  assert.equal(app.q('a[rel="prev"]'), null);
  assert.equal(app.qa('.skeleton').length, 0);
  // The product page has what the row leaves out.
  await app.navigate('/product/B000000001');
  assert.match(app.q('#detail .product-brand').textContent, /Brand 1/);
  assert.equal(app.q('#detail .badge').textContent, 'Best Seller');
  assert.equal(app.q('#detail s.list-price').textContent, '$30.00');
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

test('sort and pagination update the hash; each page preloads the next, so Next shows it at once', async t => {
  const app = await boot(null, { bridge: { search: async ({ q, page, sort }) => results([item(page, { title: `Page ${page} ${sort || 'featured'}` })], { q, page, sort, hasNext: page < 3 }) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length, 'first page');
  assert.equal(app.q('#sort').textContent, 'Featured');
  app.click('#sort');
  assert.deepEqual(app.qa('#pop [data-sort]').map(o => o.dataset.sort), ['', 'price-asc-rank', 'price-desc-rank', 'review-rank', 'date-desc-rank']);
  assert.equal(app.q('#pop [aria-current="true"]').dataset.sort, '');
  app.key('#pop .opt', 'Escape');
  await app.until(() => app.requests.length === 2, 'page 2 preload');
  await wait(15);
  app.click('a[rel="next"]');
  await wait(15);
  assert.match(app.q('.product-title').textContent, /Page 2 featured/, 'the preloaded page paints without asking Amazon again');
  assert.equal(app.qa('.skeleton').length, 0);
  assert.equal(app.w.location.hash, '#/search?q=lamp&page=2');
  await app.sortBy('price-asc-rank');
  await app.until(() => /Page 1 price-asc-rank/.test(app.q('.product-title')?.textContent ?? ''), 'sorted page 1');
  assert.equal(app.w.location.hash, '#/search?q=lamp&sort=price-asc-rank');
  assert.equal(app.q('#sort').textContent, 'Price: low to high');
  assert.equal(app.q('#pop').classList.contains('show'), false, 'choosing closes the list');
  app.click('a[rel="next"]');
  await app.until(() => /Page 2 price-asc-rank/.test(app.q('.product-title')?.textContent ?? ''), 'sorted page 2');
  assert.equal(app.w.location.hash, '#/search?q=lamp&page=2&sort=price-asc-rank');
  assert.ok(app.q('a[rel="prev"]'));
  await app.until(() => app.requests.length >= 6, 'sorted page 3 preload');
  await wait(30);
  // Page 3 is preloaded from page 2; Amazon says there is no page 4, so nothing more is asked.
  assert.deepEqual(app.requests.map(r => r.payload), [
    { q: 'lamp', page: 1, sort: '' }, { q: 'lamp', page: 2, sort: '', priority: 'low' }, { q: 'lamp', page: 3, sort: '', priority: 'low' },
    { q: 'lamp', page: 1, sort: 'price-asc-rank' }, { q: 'lamp', page: 2, sort: 'price-asc-rank', priority: 'low' }, { q: 'lamp', page: 3, sort: 'price-asc-rank', priority: 'low' },
  ]);
});

test('Next waits for a preload still on its way instead of asking twice, and asks normally if Amazon was busy', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let busy = false;
  const app = await boot(null, { bridge: { search: async ({ q, page, priority }) => {
    if (priority === 'low' && busy) throw 'busy';
    if (priority === 'low') await gate;
    return results([item(page, { title: `Page ${page}` })], { q, page, hasNext: true });
  } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.requests.length === 2, 'page 2 preload starts');
  app.click('a[rel="next"]');
  await wait(20);
  assert.equal(app.qa('.skeleton').length, 8, 'still loading');
  release();
  await app.until(() => /Page 2/.test(app.q('.product-title')?.textContent ?? ''), 'page 2 from the preload');
  assert.equal(app.requests.filter(r => r.payload.page === 2).length, 1, 'page 2 was asked for once');
  // Amazon was busy for the page 3 preload, so the visit asks normally.
  await app.until(() => app.requests.some(r => r.payload.page === 3), 'page 3 preload');
  busy = true;
  await app.navigate('/search?q=other');
  await app.until(() => app.requests.some(r => r.payload.q === 'other' && r.payload.priority === 'low'), 'busy preload');
  await wait(20);
  app.click('a[rel="next"]');
  await app.until(() => /Page 2/.test(app.q('.product-title')?.textContent ?? ''), 'page 2 asked normally');
  // The page 3 preload starts once the bridge check settles after painting, so slow machines need a moment.
  await app.until(() => app.requests.some(r => r.payload.q === 'other' && r.payload.page === 3), 'page 3 preload after the visit');
  assert.deepEqual(app.requests.filter(r => r.payload.q === 'other').map(r => r.payload), [{ q: 'other', page: 1, sort: '' }, { q: 'other', page: 2, sort: '', priority: 'low' }, { q: 'other', page: 2, sort: '' }, { q: 'other', page: 3, sort: '', priority: 'low' }]);
});

test('no preload when the browser asks to save data', async t => {
  const app = await boot(null, { bridge: { search: async ({ q, page }) => results([item(page)], { q, page, hasNext: true }) }, before: w => Object.defineProperty(w.navigator, 'connection', { value: { saveData: true } }) });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length, 'results');
  await wait(40);
  assert.deepEqual(app.requests.map(r => r.payload), [{ q: 'lamp', page: 1, sort: '' }]);
});

const filterDto = rh => {
  const on = term => rh.split(',').includes(term);
  const toggle = term => (on(term) ? rh.split(',').filter(t => t !== term) : [...rh.split(','), term]).filter(Boolean).join(',');
  return [
    { title: 'Popular Shopping Ideas', key: '', multi: false, clear: null, options: [{ label: 'Desk', selected: false, rh: '', q: 'desk lamp' }] },
    { title: 'Brands', key: 'p_123', multi: true, clear: rh.split(',').filter(t => !t.startsWith('p_123:')).join(','), options: [
      { label: 'Anker', selected: on('p_123:1'), rh: toggle('p_123:1') },
      ...Array.from({ length: 10 }, (_, i) => ({ label: `Brand <${i + 2}>`, selected: false, rh: toggle(`p_123:${i + 2}`) })),
    ] },
    { title: 'Customer Reviews', key: 'p_72', multi: false, clear: null, options: [{ label: '4 Stars & Up', selected: on('p_72:9'), rh: toggle('p_72:9') }] },
    { title: 'Price', key: 'p_36', multi: false, clear: null, options: [{ label: 'Up to $10', selected: on('p_36:-1000'), rh: toggle('p_36:-1000') }] },
    { title: 'Size', key: 'p_n_size', multi: false, clear: null, options: ['7', '8', '9.5'].map(n => ({ label: n, selected: false, rh: toggle(`p_n_size:${n}`) })) },
  ];
};

test('Amazon\'s own filters appear beside the results and re-ask Amazon with its refinement string', async t => {
  const app = await boot(null, { bridge: { search: async ({ q, page, sort, rh = '' }) => ({ ...results([item(1, { title: `Filtered by ${rh || 'nothing'}` })], { q, page, sort }), rh, filters: filterDto(rh) }) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.openFilters();
  const sections = app.qa('#pop details.filter');
  assert.deepEqual(sections.map(d => d.querySelector('summary').textContent), ['Popular Shopping Ideas', 'Brands', 'Customer Reviews', 'Price', 'Size']);
  assert.ok(sections.every(d => d.open), 'the first sections start open');
  // Long lists fold after 8, with the rest one click away; labels are text, never markup.
  assert.equal(sections[1].querySelectorAll(':scope > ul .filter-option').length, 8);
  assert.equal(sections[1].querySelector('.filter-more summary .more').textContent, 'See 3 more');
  assert.equal(sections[1].querySelector('.filter-more summary .less').textContent, 'See less'); // the summary stays, so focus does too
  assert.equal(app.q('#pop .filter-more .filter-option').textContent, 'Brand <9>');
  assert.ok(app.q('#pop .filter-option.check'), 'multi-select sections show checkboxes');
  assert.ok(app.q('#pop .filter-list.compact'), 'short labels such as sizes form a grid');
  assert.equal(app.q('#pop a[href*="desk"]').getAttribute('href'), '#/search?q=desk+lamp', 'a shopping idea searches its own words');
  assert.equal(app.q('.applied'), null);
  assert.equal(app.q('#pop .sheet-foot a'), null, 'nothing to clear yet');

  app.click('#pop .filter-option[href$="rh=p_123%3A1"]');
  await app.until(() => /Filtered by p_123:1$/.test(app.q('.product-title')?.textContent ?? ''), 'filtered results');
  assert.equal(app.w.location.hash, '#/search?q=lamp&rh=p_123%3A1');
  assert.deepEqual(app.requests.find(r => r.payload.rh).payload, { q: 'lamp', page: 1, sort: '', rh: 'p_123:1' });
  assert.equal(app.q('#pop .filter-option[aria-current="true"]').textContent, 'Anker');
  assert.ok(app.q('#pop').classList.contains('show'), 'the panel stays open for the next choice');
  assert.equal(app.q('.filters-toggle').textContent.trim(), 'Filters (1)');
  const chip = app.q('.applied .chip');
  assert.equal(chip.textContent, 'Anker');
  assert.equal(chip.getAttribute('aria-label'), 'Remove filter Brands: Anker');
  assert.equal(chip.getAttribute('href'), '#/search?q=lamp');
  assert.equal(app.q('#pop .sheet-foot a').getAttribute('href'), '#/search?q=lamp', 'Clear');
  assert.equal(new URL(app.q('#tools a[target="_blank"]').href).searchParams.get('rh'), 'p_123:1', 'Open on Amazon keeps the filters');
  assert.equal(app.q('a[rel="next"]'), null);

  // Sorting keeps the filters; a custom price range adds Amazon's p_36 refinement in cents.
  await app.sortBy('price-asc-rank');
  await app.until(() => app.w.location.hash === '#/search?q=lamp&sort=price-asc-rank&rh=p_123%3A1' && app.requests.some(r => r.payload.sort === 'price-asc-rank'), 'sorted with filters');
  await app.openFilters();
  app.q('#price-form [name="min"]').value = '40';
  app.q('#price-form [name="max"]').value = '12.5';
  app.submit('#price-form');
  await app.until(() => /p_36/.test(app.w.location.hash), 'price filter');
  assert.equal(app.w.location.hash, '#/search?q=lamp&sort=price-asc-rank&rh=p_123%3A1%2Cp_36%3A1250-4000');
  await app.until(() => app.qa('.applied .chip').length === 2, 'price chip');
  assert.deepEqual(app.qa('.applied .chip').map(c => c.textContent), ['Anker', '$12.50 – $40']);
  assert.equal(app.q('#price-form [name="min"]').value, '12.5');
  assert.equal(app.q('.applied .chip:nth-child(2)').getAttribute('href'), '#/search?q=lamp&sort=price-asc-rank&rh=p_123%3A1');
  app.click('.applied .text-button');
  await app.until(() => app.w.location.hash === '#/search?q=lamp&sort=price-asc-rank', 'clear all');
  await app.until(() => /Filtered by nothing/.test(app.q('.product-title')?.textContent ?? ''), 'unfiltered');

  // Clear all sits outside the panel, so choosing it closed the panel; the button opens and closes it.
  const toggle = app.q('.filters-toggle');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
});

test('a filtered link with an older Bare Bridge says the results are not filtered', async t => {
  const app = await boot(null, { bridge: { search: async ({ q, page }) => results([item(1)], { q, page }) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp&rh=p_123%3A1');
  await app.until(() => app.cards().length, 'results');
  await app.until(() => app.q('#rows .status'), 'the note');
  assert.match(app.q('#rows .status').textContent, /aren’t filtered\. Update Bare Bridge/);
  assert.equal(app.q('#rows .status a').getAttribute('href'), '#/search?q=lamp');
  await app.openFilters();
  assert.match(app.q('#pop').textContent, /Update Bare Bridge to use Amazon’s filters/);
  assert.equal(app.q('#pop details'), null);
});

test('when search.js finishes loading after results paint, filters appear and the next page still preloads', async t => {
  let release;
  const searchReady = new Promise(resolve => { release = resolve; });
  const app = await boot(null, { searchReady, bridge: { search: async ({ q, page, sort, rh = '' }) => ({ ...results([item(page)], { q, page, sort, hasNext: page < 2 }), rh, filters: filterDto(rh) }) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length, 'results painted before search.js');
  assert.equal(app.q('[data-action="filters"]').disabled, true);
  assert.equal(app.requests.length, 1);
  release();
  await app.openFilters(); // ready once search.js loads
  assert.ok(app.q('#pop details.filter'));
  await app.until(() => app.requests.length === 2, 'next page preloads once search.js loads');
  assert.equal(app.requests[1].payload.page, 2);
  assert.equal(app.requests[1].payload.priority, 'low');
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

// Records each photo the app starts in the background (new Image()), and reports it loaded at once.
const photoSpy = (loads, saveData = false) => w => {
  w.Image = function () {
    const img = w.document.createElement('img');
    return Object.defineProperty(img, 'src', { get: () => img.getAttribute('src'), set: value => { loads.push(value); img.setAttribute('src', value); queueMicrotask(() => img.onload?.()); } });
  };
  if (saveData) Object.defineProperty(w.navigator, 'connection', { value: { saveData: true } });
};
const detailPhoto = id => `https://m.media-amazon.com/images/I/${id}._AC_SL1000_.jpg`;

test('a product page loads its whole gallery in the background once the shown photo is in', async t => {
  const loads = [], images = ['61GALLERY1a', '61GALLERY2b', '61GALLERY3c']; // seen by no other test: photos are remembered
  const app = await boot(null, { bridge: { product: async () => productDto({ images }) }, before: photoSpy(loads) });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000001');
  await app.until(() => app.qa('.thumb-btn').length === 3, 'gallery');
  await app.until(() => images.every(id => loads.includes(detailPhoto(id))), 'every gallery photo');
  assert.equal(loads.filter(src => src === detailPhoto(images[1])).length, 1, 'each photo is asked for once');

  const saver = [];
  const thrifty = await boot(null, { bridge: { product: async () => productDto({ images }) }, before: photoSpy(saver, true) });
  t.after(() => thrifty.dom.window.close());
  await thrifty.navigate('/product/B000000001');
  await thrifty.until(() => thrifty.qa('.thumb-btn').length === 3, 'gallery');
  await wait(30);
  assert.ok(!saver.includes(detailPhoto(images[1])), 'no extra photos when the browser asks to save data');
});

test('resting on, touching or focusing a product link starts its product photo', async t => {
  const loads = [];
  const app = await boot(null, { bridge: { search: async () => results([item(1), item(2, { image: '81AAAAAA11' })]) }, before: photoSpy(loads) });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === 2, 'cards');
  const [first, second] = app.qa('.product a.product-title');
  await app.settle();
  first.dispatchEvent(new app.w.Event('pointermove', { bubbles: true }));
  first.dispatchEvent(new app.w.Event('pointerleave'));
  await wait(200);
  assert.ok(!loads.includes(detailPhoto(IMG)), 'passing over a result is not intent');
  first.dispatchEvent(new app.w.Event('pointermove', { bubbles: true }));
  await app.until(() => loads.includes(detailPhoto(IMG)), 'hover warms the photo');
  second.dispatchEvent(new app.w.Event('touchstart', { bubbles: true }));
  assert.ok(loads.includes(detailPhoto('81AAAAAA11')), 'a touch warms it at once');
  first.dispatchEvent(new app.w.FocusEvent('focusin', { bubbles: true }));
  assert.equal(loads.filter(src => src === detailPhoto(IMG)).length, 1, 'each photo is warmed once');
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
  assert.match(app.q('#detail .price').textContent, /\$11\.00/);
  assert.ok(app.q('#gallery-main img'));
  assert.match(app.q('#sync').textContent, /Getting the latest/);
  assert.ok(app.q('.bullets.waiting'));
  assert.equal(app.q('.bullets li'), null);
  assert.equal(app.q('#back').getAttribute('href'), '#/search?q=lamp');
  release();
  await app.until(() => app.q('.bullets li'), 'hydration');
  assert.equal(app.q('.status'), null);
  assert.equal(app.q('h1').textContent, 'Item 1 — full title');
  assert.deepEqual(app.qa('.bullets li').map(li => li.textContent), ['Quiet motor', 'Folds flat']);
  assert.deepEqual(app.qa('.specs > div').map(row => row.textContent), ['MaterialSteel', 'Weight2 lb', 'CategoryHome › Lamps', 'ASINB000000001']);
  assert.match(app.q('.stock').textContent, /In Stock/);
  assert.match(app.q('.seller').textContent, /Sold by Amazon/);
  assert.match(app.q('#detail .price').textContent, /\$12\.50/);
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
  // Zoom: the main photo opens a full-screen viewer on the photo it shows; moving through photos there moves
  // the page's gallery too, and closing the viewer leaves the shared dialog as it was.
  await app.until(() => { app.click('#gallery-main .zoom-open'); return app.q('dialog.viewer[open]'); }, 'the image viewer');
  assert.equal(app.q('#dialog-title').textContent, 'Photo 2 of 3');
  assert.equal(app.q('.viewer-img').src, 'https://m.media-amazon.com/images/I/81AAAAAA11._AC_SL1000_.jpg');
  assert.equal(app.qa('.viewer-thumb').length, 3);
  app.click('[data-viewer="next"]');
  assert.equal(app.q('#dialog-title').textContent, 'Photo 3 of 3');
  assert.equal(app.q('#gallery-main img').src, 'https://m.media-amazon.com/images/I/91BBBBBB22._AC_SL1000_.jpg');
  assert.equal(app.q('.gallery .thumb-btn[data-index="2"]').getAttribute('aria-pressed'), 'true');
  app.key('.viewer-stage', 'ArrowRight');
  assert.equal(app.q('#dialog-title').textContent, 'Photo 1 of 3');
  // Browser shortcuts (Ctrl/⌘ + for page zoom) pass through; a plain + zooms the photo.
  const shortcut = new app.w.KeyboardEvent('keydown', { key: '+', ctrlKey: true, bubbles: true, cancelable: true });
  app.q('.viewer-stage').dispatchEvent(shortcut);
  assert.equal(shortcut.defaultPrevented, false);
  assert.equal(app.q('.viewer-stage').dataset.zoomed, 'false');
  app.key('.viewer-stage', '+');
  assert.equal(app.q('.viewer-stage').dataset.zoomed, 'true');
  app.key('.viewer-stage', '0');
  assert.equal(app.q('.viewer-stage').dataset.zoomed, 'false');
  // Another dialog taking over the shared <dialog> (sync can do this) drops the viewer's layout and keys at once.
  app.click('[data-action="setup"], [data-action="import"]');
  await app.until(() => !app.q('.viewer-stage') && !app.q('#dialog').classList.contains('viewer'), 'the viewer to step aside');
  app.q('#dialog').close();
  assert.equal(app.q('#dialog').classList.contains('viewer'), false);
  // Variants: a row of tiles per dimension, in Amazon's order (photo tiles when Amazon has tile photos), each linking
  // to the best-matching option. Hovering a tile previews that option's photo and name; leaving restores them.
  await app.until(() => app.q('.variant-tile'), 'variant tiles');
  const tiles = dim => app.qa(`.variant-tile[data-dim="${dim}"]`);
  assert.deepEqual(tiles(0).map(t => t.dataset.value), ['Blue', 'Red']);
  assert.deepEqual(tiles(1).map(t => t.dataset.value), ['S', 'M']);
  assert.deepEqual(app.qa('.variant-tile[aria-current="true"]').map(t => t.dataset.value), ['Red', 'S']);
  assert.deepEqual(tiles(0).map(t => t.getAttribute('href')), ['#/product/B000000003', '#/product/B000000001']);
  assert.equal(tiles(0)[0].querySelector('img').src, 'https://m.media-amazon.com/images/I/S1BLUETILE._AC_US160_.jpg');
  assert.equal(tiles(1)[0].querySelector('img'), null);
  assert.equal(app.q('#variant-0').textContent, 'Color Red');
  const shownPhoto = app.q('#gallery-main img').src;
  tiles(0)[0].dispatchEvent(new app.w.MouseEvent('pointerover', { bubbles: true }));
  assert.equal(app.q('#gallery-main img').src, 'https://m.media-amazon.com/images/I/A1BLUEMAIN._AC_SL1000_.jpg');
  assert.equal(app.q('#variant-0').textContent, 'Color Blue');
  tiles(0)[0].dispatchEvent(new app.w.MouseEvent('pointerout', { bubbles: true, relatedTarget: app.q('.detail-info h1') }));
  assert.equal(app.q('#gallery-main img').src, shownPhoto);
  assert.equal(app.q('#variant-0').textContent, 'Color Red');
  // From Red/S, M keeps Red (exact); there is no Blue in M, so the M tile would only be dashed on a Blue page.
  assert.deepEqual(app.qa('.variant-tile.other').map(t => t.dataset.value), []);
  app.click('.variant-tile[data-dim="0"][data-value="Blue"]');
  await app.until(() => app.w.location.hash === '#/product/B000000003', 'variant navigation');
  await app.until(() => app.requests.some(r => r.type === 'product' && r.payload.asin === 'B000000003'), 'variant fetch');
});

test('an option still loading shows its name, photo, choices and tiles, never a bare number or another price', async t => {
  let release, fails = false;
  const gate = new Promise(resolve => { release = resolve; });
  const app = await boot(null, { bridge: { product: async ({ asin }) => {
    if (asin === 'B000000001') return productDto();
    if (fails) throw new Error('unavailable');
    await gate;
    return productDto({ asin, title: 'Item 1 in Blue', price: 30 });
  } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000001');
  await app.until(() => app.q('.variant-tile'), 'variant tiles');
  app.click('.variant-tile[data-value="Blue"]');
  await app.until(() => app.q('.price.big:empty'), 'the option on its way');
  assert.equal(app.q('h1').textContent, 'Item 1 — full title');
  assert.equal(app.q('#gallery-main img').src, 'https://m.media-amazon.com/images/I/A1BLUEMAIN._AC_SL1000_.jpg');
  assert.doesNotMatch(app.q('.price-row').textContent, /\$|No price/);
  assert.equal(app.q('.bullets li'), null, 'the other option\'s details are not passed off as this one\'s');
  assert.match(app.q('.specs').textContent, /ColorBlue.*SizeS/);
  assert.equal(app.q('.variant-tile[aria-current="true"][data-dim="0"]').dataset.value, 'Blue');
  // Added while loading, then left: it still gets its own name and price.
  app.click('#detail [data-action="add-cart"]');
  assert.equal(app.stored().products[0].image, 'A1BLUEMAIN');
  assert.equal(app.q('h1').textContent, 'Item 1 — full title');
  await app.navigate('/cart');
  release();
  await app.until(() => app.stored().products[0].title === 'Item 1 in Blue', 'the saved copy to catch up');
  assert.equal(app.stored().products[0].price, 30);
  // An option Amazon does not answer for keeps its family's name and tiles under the error.
  fails = true;
  await app.navigate('/product/B000000002');
  await app.until(() => app.q('#detail .status.error'), 'the error');
  assert.equal(app.q('h1').textContent, 'Item 1 in Blue');
  assert.equal(app.qa('.variant-tile').length, 4);
});

test('clearing cached data forgets the option family, except what is still on screen', () => {
  const { window } = new JSDOM('<main id="main"></main>');
  const page = core.cleanProduct(productDto());
  let onScreen = page;
  const variants = variantsModule.createVariants({ main: window.document.getElementById('main'), esc: String, product: () => onScreen });
  const blue = { ...core.shell({ id: 'B000000003' }), partial: true };
  variants.html(page);
  onScreen = null;
  assert.equal(variants.standIn(blue).title, page.title);
  variants.forget();
  assert.equal(variants.standIn(blue), blue);
  onScreen = page;
  assert.equal(variants.standIn(blue).title, page.title);
});

test('choosing a variant tile keeps the tile order, the scroll position and the focus', async t => {
  // Amazon puts the current value first, so each variant page orders its tiles differently.
  const order = { B000000001: ['Red', 'Blue'], B000000003: ['Blue', 'Red'] };
  const dto = ({ asin }) => productDto({ asin, variants: order[asin] && { ...productDto().variants, choices: [order[asin].map(value => ({ value, image: null })), [{ value: 'S', image: null }, { value: 'M', image: null }]] } || null });
  const app = await boot(null, { bridge: { product: async payload => dto(payload) } });
  t.after(() => app.dom.window.close());
  app.navigate('#/product/B000000001');
  await app.until(() => app.q('.variant-tile'), 'variant tiles');
  const values = () => app.qa('.variant-tile[data-dim="0"]').map(tile => tile.dataset.value);
  assert.deepEqual(values(), ['Red', 'Blue']);
  app.q('#detail').scrollTop = 120;
  app.q('.variant-tile[data-value="Blue"]').focus();
  app.click('.variant-tile[data-value="Blue"]');
  await app.until(() => app.q('.variant-tile[aria-current="true"][data-value="Blue"]'), 'the Blue variant page');
  assert.deepEqual(values(), ['Red', 'Blue']);
  assert.equal(app.w.document.activeElement.dataset.value, 'Blue');
  assert.equal(app.q('#detail').scrollTop, 120);
  // Any other product still starts at the top, with focus on its panel.
  app.navigate('#/product/B0ABCDEF12');
  await wait(10);
  assert.equal(app.q('#detail').scrollTop, 0);
  assert.equal(app.w.document.activeElement, app.q('#mid'));
});

test('long tile rows collapse behind "Show all", which keeps the photo; a parent ASIN marks no tile as changing others', async t => {
  const colors = Array.from({ length: 20 }, (_, n) => `Color ${n}`);
  const options = colors.map((value, n) => ({ asin: `B0000001${String(n).padStart(2, '0')}`, values: [value, 'S'], image: `A1COLOR${String(n).padStart(3, '0')}` }));
  const variants = { dimensions: ['Color', 'Size'], options, choices: [colors.map((value, n) => ({ value, image: `S1COLOR${String(n).padStart(3, '0')}` })), [{ value: 'S', image: null }]] };
  const app = await boot(null, { bridge: { product: async ({ asin }) => productDto({ asin, variants }) } });
  t.after(() => app.dom.window.close());
  app.navigate('#/product/B000000105');
  await app.until(() => app.q('.variant-more'), 'Show all');
  const shown = () => app.qa('.variant-tile[data-dim="0"]:not([hidden])').map(tile => tile.dataset.value);
  assert.equal(shown().length, 14);
  assert.equal(app.q('.variant-more').textContent, 'Show all 20');
  const photo = app.q('#gallery-main img').src;
  app.click('.variant-more');
  assert.equal(shown().length, 20);
  assert.equal(app.w.document.activeElement.dataset.value, 'Color 14');
  assert.equal(app.q('#gallery-main img').src, photo);
  assert.equal(app.q('#variant-0').textContent, 'Color Color 5');
  // A parent ASIN (not one of the options) has no current values: no tile is dashed and the label has no value.
  app.navigate('#/product/B000000009');
  await app.until(() => app.q('h1')?.textContent.includes('Item 1') && app.q('.variant-tile') && !app.q('.variant-tile[aria-current]'), 'the parent page');
  assert.equal(app.qa('.variant-tile.other').length, 0);
  assert.equal(app.q('#variant-0').textContent.trim(), 'Color');
  assert.equal(shown().length, 20); // "Show all" stays open within the family
});

test('a repaint (fresh data replacing cached) keeps keyboard focus on the same variant tile', () => {
  const { window } = new JSDOM('<main id="main" tabindex="-1"></main>');
  const main = window.document.getElementById('main');
  const p = productDto();
  const variants = variantsModule.createVariants({ main, esc: v => String(v), product: () => p });
  const paint = () => { const before = window.document.activeElement; main.innerHTML = variants.html(p); variants.refocus(before); };
  paint();
  main.querySelector('.variant-tile[data-value="M"]').focus();
  paint();
  assert.equal(window.document.activeElement.dataset.value, 'M');
  window.document.body.focus();
  main.focus();
  paint();
  assert.equal(window.document.activeElement, main); // focus elsewhere stays there
  window.close();
});

test('a product page works for any valid ASIN and refreshes saved details without touching the note', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const app = await boot({ products: [{ id: 'B000000001', title: 'Amazon product B000000001', price: 99, note: 'Mine' }] }, { bridge: { product: async () => { await gate; return productDto({ buyable: false }); } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000001');
  assert.equal(app.q('h1').textContent, 'Amazon product B000000001');
  assert.match(app.q('.user-note').textContent, /Mine/);
  assert.match(app.q('#detail .price').textContent, /\$99\.00/);
  release();
  await app.until(() => app.q('.bullets li'), 'hydration');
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
  await app.until(() => app.q('.bullets li'), 'hydration');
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
  for (const [code, pattern] of [['signin', /sign in/i], ['busy', /didn.t answer.*Open Amazon once \(choose Continue shopping if asked\), then try again in a minute/], ['unavailable', /Couldn.t reach Amazon/]]) {
    mode = code;
    await app.navigate(`/search?q=${code}`);
    await app.until(() => app.q('.status.error'), code);
    assert.match(app.q('.status.error').textContent, pattern);
    assert.ok(app.q('.status.error a[href^="https://www.amazon.com/s?k="]'));
    // Older extensions report a no-session 503 as busy, so busy offers Open Amazon too.
    assert.equal(Boolean(app.q('.status.error a.button[href="https://www.amazon.com/"]')), code !== 'unavailable');
  }
  await app.navigate('/product/B000000009');
  await app.until(() => app.q('#detail .status.error'), 'not-found');
  assert.match(app.q('#detail .status.error').textContent, /no longer on Amazon/);
  assert.equal(app.q('#detail .status [data-action="retry"]'), null);
  assert.equal(app.q('#detail .status a[href="https://www.amazon.com/dp/B000000009"]').target, '_blank');
  assert.equal(app.q('h1').textContent, 'Amazon product B000000009');
});

test('adding to cart from a result, or saving from its page, persists an offline snapshot', async t => {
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
  assert.equal(app.cards()[0].querySelector('.add-cart span').textContent, '2', 'the result shows how many are in the cart');
  assert.match(app.cards()[0].querySelector('.add-cart').getAttribute('aria-label'), /2 in cart/);
  assert.equal(app.cards()[1].querySelector('.add-cart').classList.contains('has'), false);
  await app.navigate('/product/B000000002');
  app.click('#detail [data-action="save"]');
  assert.equal(app.stored().products.length, 1);
  app.click('.list-choice');
  assert.deepEqual(app.stored().lists[0].items, ['B000000002']);
  assert.equal(app.stored().products.length, 2);
  assert.ok(app.qa('.save').every(b => b.classList.contains('saved')));
  // The snapshot works with no bridge at all.
  const offline = await boot(app.stored()); t.after(() => offline.dom.window.close());
  assert.equal(offline.cards().length, 2);
  assert.equal(offline.cards()[1].querySelector('img').src, `https://m.media-amazon.com/images/I/${IMG}._AC_UL320_.jpg`);
  await offline.navigate('/cart');
  assert.equal(offline.q('.cart-name').textContent, 'Item 1');
});

test('unsafe links are rejected and product/list content is rendered as text', async t => {
  const app = await boot(); t.after(() => app.dom.window.close());
  const { q, click, fill, submit, navigate, stored } = app;
  await app.openForm('[data-action="import"]');
  fill('[name="link"]', 'https://amazon.com.evil.test/dp/B012345678');
  submit('#import-form');
  assert.match(q('#form-error').textContent, /Use an https/);
  fill('[name="link"]', 'B012345678');
  fill('[name="title"]', '<img src=x onerror=alert(1)>');
  submit('#import-form');
  await navigate('/product/B012345678');
  assert.equal(q('h1').textContent, '<img src=x onerror=alert(1)>');
  assert.equal(q('main img'), null);
  await app.openForm('[data-action="edit-product"]');
  fill('[name="title"]', 'Updated');
  submit('#import-form');
  assert.equal(q('h1').textContent, 'Updated');
  assert.equal(stored().products.length, 1);
  await app.openForm('[data-action="delete-product"]', '[data-action="confirm-delete-product"]');
  click('[data-action="confirm-delete-product"]');
  await navigate('/');
  assert.equal(stored().products.length, 0);
});

test('list rename, duplicate name validation, delete, and cross-tab clearing', async t => {
  const app = await boot(); t.after(() => app.dom.window.close());
  const { w, q, click, fill, submit, navigate, stored } = app;
  await navigate('/lists');
  click('[data-action="list-menu"]');
  await app.openForm('[data-action="new-list"]', '#list-form'); fill('[name="name"]', 'Saved for later'); submit('#list-form');
  assert.match(q('#form-error').textContent, /already/);
  fill('[name="name"]', 'Weekend'); submit('#list-form');
  const list = stored().lists.find(l => l.name === 'Weekend');
  await navigate(`/lists/${list.id}`);
  click('[data-action="list-menu"]');
  await app.openForm('[data-action="rename-list"]', '#list-form'); fill('[name="name"]', 'Next weekend'); submit('#list-form');
  assert.equal(q('.chip[aria-current="page"]').textContent, 'Next weekend');
  assert.equal(q('#left-title').textContent, 'Next weekend');
  assert.equal(w.document.title, 'Next weekend — Bare');
  click('[data-action="list-menu"]');
  await app.openForm('[data-action="delete-list"]', '[data-action="confirm-delete-list"]'); click('[data-action="confirm-delete-list"]'); await navigate('/lists');
  assert.equal(stored().lists.length, 1);
  w.dispatchEvent(new w.StorageEvent('storage', { key: null, newValue: null }));
  assert.equal(w.document.querySelectorAll('.chips .chip').length, 2, 'All and the one list left');
});

test('delete all requires confirmation, clears every item, and stays empty after reload', async t => {
  const original = {
    products: [{ id: 'B012345678', title: 'My desk lamp', price: 29.99 }],
    lists: [{ id: 'desk', name: 'Desk setup', items: ['B012345678'] }],
    cart: [{ id: 'B012345678', quantity: 2 }],
  };
  const app = await boot(original); t.after(() => app.dom.window.close());
  const { w, q, click, fill, submit, navigate, stored } = app;
  w.localStorage.setItem('bare-theme-v1', 'black');
  fill('#search', 'desk lamp');
  await navigate('/settings');
  await app.until(() => q('[data-action="data:delete-all"]'), 'settings');
  click('[data-action="data:delete-all"]');
  assert.match(q('#dialog').textContent, /all 1 saved product and/);
  assert.doesNotMatch(q('#dialog').textContent, /sample/i);
  assert.equal(w.document.activeElement, q('.form-actions [data-action="close-dialog"]'));
  click('.form-actions [data-action="close-dialog"]');
  assert.deepEqual(stored(), original);
  assert.equal(q('#cart-count').textContent, '2');
  click('[data-action="data:delete-all"]');
  click('[data-action="data:confirm-delete-all"]');
  assert.deepEqual(stored().products, []);
  assert.deepEqual(stored().cart, []);
  assert.deepEqual(stored().lists, [{ id: 'desk', name: 'Desk setup', items: [] }]);
  assert.equal(w.localStorage.getItem('bare-theme-v1'), 'black');
  assert.equal(q('#cart-count').textContent, '0');
  assert.equal(app.cards().length, 0);
  assert.equal(q('#search').value, '');
  assert.equal(w.location.hash, '#/', 'the settings window closes');
  await wait(15);
  assert.equal(q('#window').open, false);
  const reload = await boot(stored()); t.after(() => reload.dom.window.close());
  assert.equal(reload.cards().length, 0);
  await navigate('/cart');
  assert.ok(q('.cart-empty'));
  await navigate('/lists/desk');
  assert.equal(q('#left-title').textContent, 'Desk setup');
  assert.ok(q('.empty'));
  await navigate('/');
  await app.openForm('[data-action="import"]');
  fill('[name="link"]', 'B087654321'); fill('[name="title"]', 'New product');
  submit('#import-form');
  await navigate('/');
  assert.equal(app.cards().length, 1);
});

test('delete all leaves items intact when saving the deletion fails', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp' }], cart: [{ id: 'B012345678', quantity: 1 }] });
  t.after(() => app.dom.window.close());
  const before = app.stored();
  await app.navigate('/settings');
  await app.until(() => app.q('[data-action="data:delete-all"]'), 'settings');
  app.click('[data-action="data:delete-all"]');
  const prototype = Object.getPrototypeOf(app.w.localStorage);
  const originalSetItem = prototype.setItem;
  prototype.setItem = () => { throw new Error('Quota exceeded'); };
  try { app.click('[data-action="data:confirm-delete-all"]'); }
  finally { prototype.setItem = originalSetItem; }
  assert.deepEqual(app.stored(), before);
  assert.equal(app.q('#dialog').open, true);
  assert.match(app.q('#delete-all-error').textContent, /Could not save/);
  assert.equal(app.q('#cart-count').textContent, '1');
  assert.equal(app.cards().length, 1);
});

test('a deletion from another tab empties visible products and closes stale dialogs', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp' }] }); t.after(() => app.dom.window.close());
  await app.navigate('/product/B012345678');
  await app.openForm('[data-action="delete-product"]', '[data-action="confirm-delete-product"]');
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
  await app.navigate('/product/B012345678');
  await app.openForm('[data-action="delete-product"]', '[data-action="confirm-delete-product"]');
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
  await app.openForm('[data-action="import"]');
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
  app.click('[data-action="list-menu"]');
  await app.openForm('[data-action="new-list"]', '#list-form');
  app.fill('[name="name"]', 'typing');
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify(again) }));
  assert.equal(app.q('#dialog').open, true);
  assert.equal(app.q('[name="name"]').value, 'typing');
});

test('Content-Security-Policy is declared and the app never emits inline styles or handlers', async t => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const privacy = await readFile(new URL('../public/privacy.html', import.meta.url), 'utf8');
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https:\/\/m\.media-amazon\.com https:\/\/images-na\.ssl-images-amazon\.com https:\/\/lh3\.googleusercontent\.com; connect-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'">/);
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.match(html, /<meta name="darkreader-lock">/);
  assert.doesNotMatch(html, /\sstyle=|\son[a-z]+=/);
  assert.doesNotMatch(privacy, /\sstyle=|\son[a-z]+=/);
  const app = await boot({ products: [{ id: 'B000000001', title: 'Saved', image: IMG }], cart: [{ id: 'B000000001', quantity: 1 }] }, {
    bridge: { search: async () => results([item(1, { badge: 'Best Seller', rating: 4, reviews: 5, listPrice: 40, price: 20 }), item(2, { sponsored: true })], { hasNext: true }), product: async () => productDto(), suggest: async () => ({ suggestions: ['one', 'two'] }) },
    fetch: async url => String(url).endsWith('privacy.html') ? new Response(privacy) : new Response('', { status: 404 }),
  });
  t.after(() => app.dom.window.close());
  const audit = label => {
    // Scripts may set styles through element.style (the policy allows it); markup may not carry them.
    const bad = app.qa('main *, #dialog *, #window *, #pop *, #suggest-list *, .top *').filter(node => (node.hasAttribute('style') && !node.matches('#window nav')) || [...node.attributes].some(a => a.name.startsWith('on')) || node.tagName === 'SCRIPT');
    assert.equal(bad.length, 0, `${label}: inline style/handler found on ${bad.map(n => n.outerHTML.slice(0, 80))}`);
  };
  await app.settle(); audit('home');
  app.fill('#search', 'x'); await app.until(() => app.qa('[role="option"]').length, 'suggest'); audit('suggest');
  for (const hash of ['/search?q=lamp', '/product/B000000001', '/cart', '/lists']) {
    await app.navigate(hash);
    await wait(60);
    audit(hash);
  }
  for (const path of ['/settings', '/how', '/privacy', '/diagnostics']) {
    await app.navigate(path);
    await app.until(() => app.q('#window').open && app.q('#window-body').textContent.length > 100, path);
    audit(path);
  }
  await app.navigate('/');
  app.click('[data-action="list-menu"]');
  audit('list menu');
});

// ---- Phase 2: persistent cache, prefetch, coupon, diagnostics ----
const MINUTE = 60 * 1000;
const makeClock = () => { const clock = { t: 1_700_000_000_000, now: () => clock.t }; return clock; };
const gated = () => { let release; const gate = new Promise(resolve => { release = resolve; }); return { gate, release }; };
const manyItems = n => Array.from({ length: n }, (_, i) => item(1, { asin: `B0000000${String(i + 1).padStart(2, '0')}`, title: `Item ${i + 1}` }));
const dtoFor = asin => productDto({ asin, variants: null });
const hover = (app, selector, type) => app.q(selector).dispatchEvent(new app.w.Event(type, { bubbles: type !== 'pointerenter' && type !== 'pointerleave' }));
const productRequests = app => app.requests.filter(r => r.type === 'product');

test('a stale product from the persistent cache paints at once, refreshes quietly, and re-renders when the price changed', async t => {
  const idb = fakeIDB(), clock = makeClock();
  const first = await boot(null, { idb, now: clock.now, bridge: { product: async () => productDto() } });
  await first.navigate('/product/B000000001');
  await first.until(() => first.q('.bullets li'), 'first load');
  first.dom.window.close();

  clock.t += 11 * MINUTE;
  const { gate, release } = gated();
  const app = await boot(null, { idb, now: clock.now, bridge: { product: async () => { await gate; return productDto({ price: 9.99, coupon: 'Save 10% with coupon' }); } } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/product/B000000001');
  await app.until(() => app.q('.bullets li'), 'stale page');
  assert.match(app.q('#detail .price').textContent, /\$12\.50/, 'the cached price stays visible');
  assert.equal(app.q('#sync').textContent, 'Checking for updates…');
  assert.equal(app.q('#sync').getAttribute('role'), 'status');
  assert.equal(app.q('.coupon'), null);
  assert.equal(app.q('.status'), null, 'no loading banner, so nothing jumps');
  const button = app.q('[data-action="add-cart"]');
  button.focus();
  release();
  await app.until(() => /9\.99/.test(app.q('#detail .price').textContent), 're-render');
  assert.equal(app.q('#sync').textContent, 'Updated just now');
  assert.equal(app.q('.coupon').textContent, 'Save 10% with coupon');
  assert.equal(app.w.document.activeElement.dataset.action, 'add-cart', 'a background refresh keeps keyboard focus');
  assert.equal(productRequests(app).length, 1);
});

test('a stale refresh with identical data leaves the page alone, and a fresh entry needs no request', async t => {
  const clock = makeClock();
  const app = await boot(null, { now: clock.now, bridge: { product: async () => productDto() } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/product/B000000001');
  await app.until(() => app.q('.bullets li'), 'load');
  await app.navigate('/');
  clock.t += 5 * MINUTE;
  await app.navigate('/product/B000000001');
  assert.equal(productRequests(app).length, 1, 'fresh for ten minutes');
  assert.equal(app.q('#sync').textContent, '');
  await app.navigate('/');
  clock.t += 6 * MINUTE;
  await app.navigate('/product/B000000001');
  const heading = app.q('h1');
  heading.dataset.mark = 'same node';
  await app.until(() => app.q('#sync').textContent === 'Updated just now', 'quiet refresh');
  assert.equal(app.q('h1').dataset.mark, 'same node', 'identical data is not re-rendered');
  assert.equal(productRequests(app).length, 2);
});

test('a refresh that lands after the user left is dropped without touching the new page', async t => {
  const idb = fakeIDB(), clock = makeClock();
  const first = await boot(null, { idb, now: clock.now, bridge: { product: async () => productDto() } });
  await first.navigate('/product/B000000001');
  await first.until(() => first.q('.bullets li'), 'first load');
  first.dom.window.close();
  clock.t += 30 * MINUTE;
  const { gate, release } = gated();
  const app = await boot(null, { idb, now: clock.now, bridge: { product: async ({ asin }) => { if (asin !== 'B000000001') return productDto({ asin, title: 'Another product', variants: null }); await gate; return productDto({ title: 'Changed title' }); } } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/product/B000000001');
  await app.until(() => app.q('.bullets li'), 'stale page');
  await app.navigate('/product/B000000002');
  await app.until(() => app.q('h1').textContent === 'Another product', 'the next page');
  release();
  await wait(60);
  assert.equal(app.w.document.title, 'Another product — Bare');
  assert.doesNotMatch(app.q('main').textContent, /Changed title/);
});

test('when a stale product cannot refresh, the cached page stays with a calm price warning', async t => {
  const idb = fakeIDB(), clock = makeClock();
  const first = await boot(null, { idb, now: clock.now, bridge: { product: async () => productDto() } });
  await first.navigate('/product/B000000001');
  await first.until(() => first.q('.bullets li'), 'first load');
  first.dom.window.close();
  clock.t += 2 * 60 * MINUTE;
  const app = await boot(null, { idb, now: clock.now, bridge: { product: async () => { throw 'verify'; } } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/product/B000000001');
  await app.until(() => /Prices may have changed/.test(app.q('#sync').textContent), 'warning');
  assert.equal(app.q('#sync').textContent, 'Prices may have changed. Amazon confirms the price at checkout.');
  assert.equal(app.q('.status'), null);
  assert.ok(app.q('.bullets li'));
  assert.match(app.q('#detail .price').textContent, /\$12\.50/);
});

test('entries older than seven days are ignored and deleted', async t => {
  const idb = fakeIDB(), clock = makeClock();
  const first = await boot(null, { idb, now: clock.now, bridge: { product: async () => productDto() } });
  await first.navigate('/product/B000000001');
  await first.until(() => first.q('.bullets li'), 'first load');
  first.dom.window.close();
  clock.t += 8 * 24 * 60 * MINUTE;
  const { gate, release } = gated();
  const app = await boot(null, { idb, now: clock.now, bridge: { product: async () => { await gate; return productDto(); } } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/product/B000000001');
  await wait(30);
  assert.ok(app.q('.bullets.waiting'), 'treated as a first visit');
  assert.equal(app.q('.bullets li'), null);
  release();
  await app.until(() => app.q('.bullets li'), 'fresh load');
});

test('search results are served stale from the cache and refreshed only when they changed', async t => {
  const idb = fakeIDB(), clock = makeClock();
  const first = await boot(null, { idb, now: clock.now, bridge: { search: async () => results([item(1), item(2)]) } });
  await first.navigate('/search?q=lamp');
  await first.until(() => first.cards().length === 2, 'cards');
  first.dom.window.close();
  clock.t += 20 * MINUTE;
  const { gate, release } = gated();
  const app = await boot(null, { idb, now: clock.now, bridge: { search: async () => { await gate; return results([item(1), item(2), item(3)]); } } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === 2, 'stale cards');
  assert.equal(app.q('#left-status').textContent, 'Checking for updates…');
  assert.equal(app.q('.skeleton'), null);
  release();
  await app.until(() => app.cards().length === 3, 'refreshed cards');
  assert.equal(app.q('#left-status').textContent, 'Updated just now');
  assert.equal(app.requests.filter(r => r.type === 'search').length, 1);
});

test('the persistent cache falls back to memory when IndexedDB is unavailable', async t => {
  const app = await boot(null, { bridge: { search: async () => results([item(1)]) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === 1, 'cards');
  await app.navigate('/diagnostics');
  await app.until(() => app.q('.facts'), 'diagnostics');
  assert.match(app.q('.facts').textContent, /1 of 300, this session only/);
});

test('coupon text is sanitized and shown only as a badge beside the product price', async () => {
  const dto = coupon => core.cleanProduct(productDto({ coupon }), 'B000000001').coupon;
  assert.equal(dto('  Save 10%   with coupon '), 'Save 10% with coupon');
  assert.equal(dto('x'.repeat(80)), 'x'.repeat(80));
  assert.equal(dto('x'.repeat(81)), null);
  assert.equal(dto(''), null);
  assert.equal(dto(12), null);
  assert.equal(dto({ toString: () => 'sneaky' }), null);
  assert.equal(core.cleanProduct(productDto(), 'B000000001').coupon, null, 'older extensions send no coupon');
  const app = await boot(null, { bridge: { search: async () => results([item(1, { coupon: 'Save big' })]), product: async () => productDto({ coupon: '<img src=x onerror=alert(1)>' }) } });
  try {
    await app.navigate('/search?q=lamp');
    await app.until(() => app.cards().length === 1, 'cards');
    assert.equal(app.q('.coupon'), null, 'search cards never show coupons');
    await app.navigate('/product/B000000001');
    await app.until(() => app.q('.coupon'), 'coupon');
    assert.equal(app.q('.price-row .coupon').textContent, '<img src=x onerror=alert(1)>');
    assert.equal(app.q('.coupon img'), null);
  } finally { app.dom.window.close(); }
});

async function boardWithCards(n, bridge, preload, before) {
  const app = await boot(null, { bridge: { search: async () => results(manyItems(n)), ...bridge }, ...preload && { preload }, before });
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === n, 'cards');
  return app;
}
const link = n => `a.product-title[href="#/product/B0000000${String(n).padStart(2, '0')}"]`;

test('prefetch warms a product on press, hover, touch and focus, with low priority, and silently', async t => {
  const app = await boardWithCards(6, { product: async ({ asin }) => dtoFor(asin) });
  t.after(() => app.dom.window.close());
  hover(app, link(1), 'pointerdown');
  await app.until(() => productRequests(app).length === 1, 'press');
  assert.deepEqual(productRequests(app)[0].payload, { asin: 'B000000001', priority: 'low' });
  hover(app, link(2), 'touchstart');
  hover(app, link(3), 'focusin');
  // One at a time: each gets its own wait.
  // At least: both can go through between two checks.
  await app.until(() => productRequests(app).length >= 2, 'focus, the newest');
  await app.until(() => productRequests(app).length >= 3, 'then touch');
  assert.deepEqual(productRequests(app).slice(1).map(r => r.payload.asin), ['B000000003', 'B000000002']);
  // A hover counts after 120 ms. (Timing checks only count when the machine did not oversleep the short waits.)
  hover(app, link(4), 'pointermove');
  const hovered = Date.now();
  await wait(60);
  hover(app, link(4), 'pointerleave');
  const stayed = Date.now() - hovered;
  await wait(120);
  if (stayed < 110) assert.equal(productRequests(app).length, 3, 'leaving before 120 ms cancels the hover');
  const next = productRequests(app).length === 3 ? 4 : 5; // a cold link for the next hover
  hover(app, link(next), 'pointermove');
  const entered = Date.now();
  await wait(60);
  if (Date.now() - entered < 110) assert.ok(!productRequests(app).some(r => r.payload.asin === `B00000000${next}`), 'not before 120 ms');
  await app.until(() => productRequests(app).some(r => r.payload.asin === `B00000000${next}`), 'hover');
  const count = productRequests(app).length;
  // Warm pages are not fetched again, and visiting one sends no further request.
  hover(app, link(1), 'pointerdown');
  await wait(30);
  await app.navigate('/product/B000000001');
  await app.until(() => app.q('.bullets li'), 'instant page');
  assert.equal(productRequests(app).length, count);
  assert.equal(app.q('.status'), null);
});

test('preloading goes one at a time, newest intent first, skips duplicates, and respects Save-Data', async t => {
  const { gate, release } = gated();
  const app = await boardWithCards(6, { product: async ({ asin }) => { await gate; return dtoFor(asin); } });
  t.after(() => app.dom.window.close());
  for (const n of [1, 1, 2, 3]) hover(app, link(n), 'pointerdown');
  await app.until(() => productRequests(app).length === 1, 'first preload');
  await wait(30);
  assert.deepEqual(productRequests(app).map(r => r.payload.asin), ['B000000003'], 'one at a time, the newest intent first');
  release();
  await app.until(() => productRequests(app).length === 3, 'the rest, in turn');
  assert.deepEqual(productRequests(app).map(r => r.payload.asin), ['B000000003', 'B000000002', 'B000000001']);
  hover(app, link(2), 'pointerdown');
  await wait(30);
  assert.equal(productRequests(app).length, 3, 'a warm product is not asked for again');
  const saver = await boardWithCards(2, { product: async ({ asin }) => dtoFor(asin) });
  t.after(() => saver.dom.window.close());
  Object.defineProperty(saver.w.navigator, 'connection', { value: { saveData: true }, configurable: true });
  hover(saver, link(1), 'pointerdown');
  await wait(40);
  assert.equal(productRequests(saver).length, 0);
});

const quick = { startMs: 20, gapMs: 5, retryMs: 20 };

test('after a search every result preloads in the background, one at a time, and the hovered one goes next', async t => {
  let active = 0, most = 0;
  // Each answer takes 150 ms, so the hover lands while the first preload is still out.
  const app = await boardWithCards(6, { product: async ({ asin }) => { most = Math.max(most, ++active); await wait(150); active--; return dtoFor(asin); } }, quick);
  t.after(() => app.dom.window.close());
  await app.until(() => productRequests(app).length >= 1, 'background preloading starts');
  hover(app, link(5), 'pointerdown');
  for (let n = 2; n <= 6; n++) await app.until(() => productRequests(app).length >= n, `result ${n}`); // one at a time: a wait each (each under 1 s)
  assert.deepEqual(productRequests(app).map(r => r.payload.asin), ['B000000001', 'B000000005', 'B000000002', 'B000000003', 'B000000004', 'B000000006']);
  assert.ok(productRequests(app).every(r => r.payload.priority === 'low'));
  assert.equal(most, 1, 'never two at once');
  // Opening a preloaded result is instant and asks Amazon nothing more.
  await app.navigate('/product/B000000004');
  await app.until(() => app.q('.bullets li'), 'instant page');
  assert.equal(app.q('.status'), null);
  await wait(40);
  assert.equal(productRequests(app).length, 6);
});

test('a hover crossing something inside a product link still counts, and leaving the link cancels it', async t => {
  const app = await boardWithCards(3, { product: async ({ asin }) => dtoFor(asin) });
  t.after(() => app.dom.window.close());
  const card = app.q(link(1)), inside = card.appendChild(app.w.document.createElement('b'));
  hover(app, link(1), 'pointermove');
  inside.dispatchEvent(new app.w.Event('pointermove', { bubbles: true }));
  inside.dispatchEvent(new app.w.Event('pointerleave')); // back onto the link's own edge: still on the link
  hover(app, link(1), 'pointermove');
  await app.until(() => productRequests(app).length === 1, 'hover through it');
  hover(app, link(2), 'pointermove');
  hover(app, link(2), 'pointerleave');
  await wait(200);
  assert.equal(productRequests(app).length, 1, 'leaving the link itself cancels');
  hover(app, link(3), 'pointerenter'); // a card drawn or scrolled under a resting pointer: no movement, no hover
  await wait(200);
  assert.deepEqual(productRequests(app).map(r => r.payload.asin), ['B000000001'], 'no hover without movement');
});

test('opening a product preloads the options its tiles lead to, in turn from each row, so choosing one is instant', async t => {
  const options = ['Red', 'Blue', 'Green'].flatMap((c, i) => ['S', 'M', 'L'].map((s, j) => ({ asin: `B00000001${i * 3 + j}`, values: [c, s] })));
  const variants = { dimensions: ['Color', 'Size'], options };
  const bridge = { product: async ({ asin }) => productDto({ asin, title: `Full ${asin}`, variants }) };
  const app = await boot(null, { bridge, preload: quick });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000010');
  await app.until(() => productRequests(app).length >= 5, 'the options');
  await wait(60);
  assert.deepEqual(productRequests(app).map(r => r.payload.asin), ['B000000010', 'B000000013', 'B000000011', 'B000000016', 'B000000012']);
  assert.ok(productRequests(app).slice(1).every(r => r.payload.priority === 'low'));
  app.click('.variant-tile[data-value="Blue"]');
  await app.until(() => app.q('h1').textContent === 'Full B000000013', 'the option');
  assert.equal(productRequests(app).filter(r => r.payload.asin === 'B000000013').length, 1);

  const slow = await boot(null, { bridge, preload: quick, before: w => Object.defineProperty(w.navigator, 'connection', { value: { effectiveType: '3g' } }) });
  t.after(() => slow.dom.window.close());
  await slow.navigate('/product/B000000010');
  await slow.until(() => slow.q('.variant-tile'), 'tiles');
  await wait(100);
  assert.equal(productRequests(slow).length, 1, 'no option preloading on 3G');
});

const family = n => ({ dimensions: ['Color'], options: Array.from({ length: n }, (_, i) => ({ asin: `B0000000${20 + i}`, values: [`C${i}`] })) });

test('option preloading stops at 12 and goes before search results', async t => {
  const app = await boot(null, { before: onDesktop, preload: quick, bridge: { search: async () => results(manyItems(2)), product: async ({ asin }) => productDto({ asin, variants: asin === 'B000000001' ? family(20) : null }) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp'); // side by side, the first result opens by itself
  await app.until(() => productRequests(app).some(r => r.payload.asin === 'B000000002'), 'the other result, last');
  await wait(60);
  const asked = productRequests(app).map(r => r.payload.asin);
  assert.equal(asked.filter(asin => asin >= 'B000000020').length, 12);
  assert.equal(asked.at(-1), 'B000000002');
});

test('option preloading pauses behind the settings window and, on phones, once the product is left', async t => {
  for (const [away, back] of [['/diagnostics', true], ['/cart', true], ['/', false]]) {
    const app = await boot(null, { preload: quick, bridge: { product: async ({ asin }) => { await wait(30); return productDto({ asin, variants: family(9) }); } } });
    t.after(() => app.dom.window.close());
    await app.navigate('/product/B000000020');
    await app.until(() => productRequests(app).length >= 2, 'the first option');
    await app.navigate(away);
    await wait(60); // one already on its way may finish
    const count = productRequests(app).length;
    await wait(200);
    assert.equal(productRequests(app).length, count, `nothing more at ${away}`);
    assert.ok(count < 9);
    if (!back) continue;
    await app.navigate('/product/B000000020');
    await app.until(() => productRequests(app).length > count, 'it resumes');
  }
});

test('small changes on the product page never cut a busy wait short', async t => {
  const app = await boot(null, { preload: { startMs: 20, gapMs: 5, retryMs: 400 }, bridge: { product: async ({ asin, priority }) => { if (priority === 'low') throw new Error('busy'); return productDto({ asin, variants: family(4) }); } } });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000020');
  await app.until(() => productRequests(app).length === 2, 'the first, busy, preload');
  const at = Date.now();
  app.q('#variant-0 strong').textContent = 'C1';
  await wait(200);
  if (Date.now() - at < 350) assert.equal(productRequests(app).length, 2);
  await app.until(() => productRequests(app).length === 3, 'the retry after its wait');
});

test('results on screen preload first, and slow connections skip the background queue but keep intent', async t => {
  let watched;
  const observe = w => { w.IntersectionObserver = class { constructor(fn) { watched = { fn, links: [] }; } observe(el) { watched.links.push(el); } disconnect() { watched.links = []; } }; };
  const app = await boardWithCards(6, { product: async ({ asin }) => dtoFor(asin) }, { ...quick, startMs: 60 }, observe);
  t.after(() => app.dom.window.close());
  await app.until(() => watched.links.length === 6, 'results watched');
  const shown = watched.links.filter(a => /0[45]$/.test(a.getAttribute('href')));
  watched.fn(shown.map(target => ({ target, isIntersecting: true })));
  for (let n = 1; n <= 6; n++) await app.until(() => productRequests(app).length >= n, `result ${n}`);
  assert.deepEqual(productRequests(app).map(r => r.payload.asin), ['B000000004', 'B000000005', 'B000000001', 'B000000002', 'B000000003', 'B000000006']);
  const body = app.q('#rows');
  body.innerHTML = body.innerHTML; // the same results drawn again: new card elements
  await app.until(() => watched.links.length === 6 && watched.links[0].isConnected, 'redrawn cards watched again');

  const slow = await boardWithCards(3, { product: async ({ asin }) => dtoFor(asin) }, quick, w => Object.defineProperty(w.navigator, 'connection', { value: { effectiveType: '3g' } }));
  t.after(() => slow.dom.window.close());
  await wait(100);
  assert.equal(productRequests(slow).length, 0, 'no background preloading on 3G');
  hover(slow, link(2), 'pointerdown');
  await slow.until(() => productRequests(slow).length === 1, 'intent still preloads');
});

test('the next page of results goes before product preloads, which share the one background slot', async t => {
  // Like Bare Bridge: one low-priority request at a time; others are told busy.
  let slot = null, searchWaiting = false, cutIn = 0;
  const preloaded = new Set();
  const take = (kind, ms, answer) => {
    if (slot) { if (kind === 'search') searchWaiting = true; return Promise.reject('busy'); }
    if (kind === 'product' && searchWaiting) cutIn++; // a product preload took the slot while a page preload waited
    slot = kind;
    return wait(ms).then(answer).finally(() => { slot = null; });
  };
  const pageItems = page => Array.from({ length: 12 }, (_, i) => item(1, { asin: `B0000${page}${String(i + 1).padStart(4, '0')}`, title: `Page ${page} item ${i + 1}` }));
  const answer = (q, page) => results(pageItems(page), { q, page, hasNext: true });
  const app = await boot(null, { preload: quick, bridge: {
    search: async ({ q, page, priority }) => priority === 'low' ? take('search', 20, () => { searchWaiting = false; preloaded.add(page); return answer(q, page); }) : answer(q, page),
    product: async ({ asin, priority }) => priority === 'low' ? take('product', 120, () => dtoFor(asin)) : dtoFor(asin),
  } });
  t.after(() => app.dom.window.close());
  const longUntil = async (check, message) => { for (let i = 0; i < 500; i++) { if (check()) return; await wait(10); } assert.fail(`Timed out waiting for ${message}`); };
  await app.navigate('/search?q=lamp');
  await longUntil(() => preloaded.has(2), 'page 2 preloaded');
  await longUntil(() => slot === 'product', 'a product preload holding the slot');
  app.click('a[rel="next"]');
  await app.until(() => /Page 2/.test(app.q('.product-title')?.textContent ?? ''), 'page 2');
  await longUntil(() => preloaded.has(3), 'page 3 preloaded');
  assert.equal(cutIn, 0, 'no product preload started while the next page waited for the slot');
  app.click('a[rel="next"]');
  await app.until(() => /Page 3/.test(app.q('.product-title')?.textContent ?? ''), 'page 3');
  assert.equal(app.requests.filter(r => r.type === 'search' && r.payload.page === 3 && r.payload.priority !== 'low').length, 0, 'page 3 came from the preload');
});

test('a next-page preload waiting for the slot gets it next, even before hovered products', async t => {
  let slot = null;
  const events = []; // slot acquisitions and refusals, in order
  const take = (what, ms, answer) => {
    if (slot) { events.push(`busy ${what}`); return Promise.reject('busy'); }
    events.push(what); slot = what;
    return wait(ms).then(answer).finally(() => { slot = null; });
  };
  const pageItems = page => Array.from({ length: 6 }, (_, i) => item(1, { asin: `B0000${page}${String(i + 1).padStart(4, '0')}`, title: `Page ${page} item ${i + 1}` }));
  const answer = (q, page) => results(pageItems(page), { q, page, hasNext: true });
  const app = await boot(null, { preload: quick, bridge: {
    search: async ({ q, page, priority }) => priority === 'low' ? take(`page ${page}`, 20, () => answer(q, page)) : answer(q, page),
    product: async ({ asin, priority }) => priority === 'low' ? take(asin, 150, () => dtoFor(asin)) : dtoFor(asin),
  } });
  t.after(() => app.dom.window.close());
  const longUntil = async (check, message) => { for (let i = 0; i < 500; i++) { if (check()) return; await wait(10); } assert.fail(`Timed out waiting for ${message}`); };
  await app.navigate('/search?q=lamp');
  await longUntil(() => events.includes('page 2'), 'page 2 preloaded');
  await longUntil(() => slot && slot.startsWith('B'), 'a product preload holding the slot');
  app.click('a[rel="next"]');
  await longUntil(() => events.includes('busy page 3'), 'the page 3 preload told busy');
  // The person points at products while page 3 waits: each would normally go next.
  for (const card of app.qa('#search-body a.product-art').slice(2, 5)) card.dispatchEvent(new app.w.Event('pointerdown', { bubbles: true }));
  await longUntil(() => events.includes('page 3'), 'page 3 preloaded');
  const waited = events.indexOf('busy page 3');
  const next = events.slice(waited + 1).find(e => !e.startsWith('busy'));
  assert.equal(next, 'page 3', `the slot went to page 3 first (${events.slice(waited).join(', ')})`);
});

test('after six busy answers in a row preloading rests, and resumes by itself even if a hover came meanwhile', async t => {
  let busy = true;
  const app = await boardWithCards(3, { product: async ({ asin }) => { if (busy) throw 'busy'; return dtoFor(asin); } }, { startMs: 20, gapMs: 5, retryMs: 5, restMs: 300 });
  t.after(() => app.dom.window.close());
  await app.until(() => productRequests(app).length === 6, 'six busy answers');
  await wait(60);
  assert.equal(productRequests(app).length, 6, 'resting');
  hover(app, link(3), 'pointerdown'); // a hover during the rest waits for it
  busy = false;
  await wait(60);
  assert.equal(productRequests(app).length, 6, 'still resting');
  for (let n = 7; n <= 9; n++) await app.until(() => productRequests(app).length >= n, `resumed ${n}`);
  assert.equal(productRequests(app)[6].payload.asin, 'B000000003', 'the hover goes first after the rest');
});

test('background preloading retries when busy, stops when Amazon asks for a check, and stops when the results are left', async t => {
  const tries = {};
  const busyOnce = await boardWithCards(3, { product: async ({ asin }) => { tries[asin] = (tries[asin] ?? 0) + 1; if (asin === 'B000000001' && tries[asin] === 1) throw 'busy'; return dtoFor(asin); } }, quick);
  t.after(() => busyOnce.dom.window.close());
  for (let n = 2; n <= 4; n++) await busyOnce.until(() => productRequests(busyOnce).length >= n, `request ${n}`);
  assert.equal(tries.B000000001, 2, 'busy waits and tries again');
  assert.equal(busyOnce.q('.status.error'), null);

  const checked = await boardWithCards(3, { product: async () => { throw 'verify'; } }, quick);
  t.after(() => checked.dom.window.close());
  await checked.until(() => productRequests(checked).length === 1, 'first preload');
  await wait(80);
  assert.equal(productRequests(checked).length, 1, 'no more after Amazon asks for a check');
  hover(checked, link(2), 'pointerdown');
  await wait(40);
  assert.equal(productRequests(checked).length, 1, 'nor on intent');
  assert.equal(checked.q('#toast').classList.contains('visible'), false, 'silent');

  const left = await boardWithCards(4, { product: async ({ asin }) => { await wait(60); return dtoFor(asin); } }, quick);
  t.after(() => left.dom.window.close());
  await left.until(() => productRequests(left).length >= 1, 'first preload');
  await left.navigate('/lists');
  const sent = productRequests(left).length;
  await wait(200);
  assert.equal(productRequests(left).length, sent, 'leaving the results stops the queue');
  assert.ok(sent < 4, 'it had not finished before leaving');
});

test('visiting a product that is being prefetched reuses the request in flight', async t => {
  const { gate, release } = gated();
  const app = await boardWithCards(2, { product: async ({ asin }) => { await gate; return dtoFor(asin); } });
  t.after(() => app.dom.window.close());
  hover(app, link(1), 'pointerdown');
  await app.until(() => productRequests(app).length === 1, 'prefetch');
  await app.navigate('/product/B000000001');
  await wait(30);
  assert.ok(app.q('.bullets.waiting'));
  assert.equal(productRequests(app).length, 1, 'no second request');
  release();
  await app.until(() => app.q('.bullets li'), 'page');
  assert.equal(productRequests(app).length, 1);
});

test('a failed prefetch is silent, and the page visit then asks normally', async t => {
  let calls = 0;
  const app = await boardWithCards(2, { product: async ({ asin, priority }) => { calls++; if (priority === 'low') throw 'busy'; return dtoFor(asin); } });
  t.after(() => app.dom.window.close());
  hover(app, link(1), 'pointerdown');
  await app.until(() => calls === 1, 'prefetch');
  await wait(30);
  assert.equal(app.q('.status.error'), null);
  assert.equal(app.q('#toast').classList.contains('visible'), false);
  await app.navigate('/product/B000000001');
  await app.until(() => app.q('.bullets li'), 'page');
  assert.deepEqual(productRequests(app).map(r => r.payload), [{ asin: 'B000000001', priority: 'low' }, { asin: 'B000000001' }]);
});

test('without the bridge, hovering a product sends nothing', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Desk lamp', price: 20 }] }); t.after(() => app.dom.window.close());
  const posted = [];
  app.w.addEventListener('message', event => { if (event.data?.direction === 'request') posted.push(event.data.type); });
  await app.settle();
  posted.length = 0;
  hover(app, 'a.product-title', 'pointerdown');
  hover(app, 'a.product-title', 'focusin');
  await wait(30);
  assert.deepEqual(posted, []);
});

test('diagnostics shows bridge status and a request log without queries or ASINs, and clears the cache', async t => {
  const app = await boot(null, { bridge: { search: async () => results([item(1)]), product: async () => productDto(), suggest: async () => { throw 'busy'; } } });
  t.after(() => app.dom.window.close());
  await app.settle();
  assert.equal(app.q('#menu a[href="#/diagnostics"]').textContent, 'Diagnostics');
  await app.navigate('/search?q=secret+walrus');
  await app.until(() => app.cards().length === 1, 'cards');
  await app.navigate('/product/B000000001');
  await app.until(() => app.q('.bullets li'), 'product');
  await app.navigate('/diagnostics');
  await app.until(() => app.q('.facts'), 'diagnostics');
  const text = app.q('#window').textContent;
  assert.match(text, /Connected/);
  assert.match(text, /2\.0\.0/);
  assert.deepEqual(app.qa('.log tbody tr').map(tr => [...tr.cells].map(c => c.textContent)).map(([type, ms, result]) => [type, /^\d+ ms$/.test(ms), result]), [['product', true, 'ok'], ['search', true, 'ok']]);
  assert.doesNotMatch(text, /walrus|B000000001|Item 1/);
  assert.match(app.q('.facts').textContent, /Cached Amazon pages[^]*[1-9]\d* of 300/);
  const before = app.requests.filter(r => r.type === 'search').length;
  app.click('[data-action="clear-cache"]');
  await app.until(() => /Cached Amazon pages0 of 300/.test(app.q('.facts')?.textContent ?? ''), 'cleared');
  app.click('#window nav a[href="#/how"]');
  await wait(30);
  app.click('#window nav a[href="#/diagnostics"]');
  await app.until(() => /Cached Amazon pages0 of 300/.test(app.q('.facts')?.textContent ?? ''), 'still cleared: nothing is asked for again behind the window');
  await app.navigate('/search?q=secret+walrus');
  await app.until(() => app.cards().length === 1, 'cards again');
  assert.equal(app.requests.filter(r => r.type === 'search').length, before + 1, 'the in-memory cache was cleared too');
});

test('diagnostics keeps only the last twenty requests and works without the bridge', async t => {
  const app = await boot(); t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/diagnostics');
  await app.until(() => app.q('.facts'), 'diagnostics');
  assert.match(app.q('.facts').textContent, /BridgeNot detected/);
  assert.match(app.q('#window').textContent, /None yet this session/);
  const bridge = await boot(null, { bridge: { suggest: async () => ({ suggestions: [] }) } }); t.after(() => bridge.dom.window.close());
  await bridge.settle();
  for (let i = 0; i < 25; i++) { bridge.fill('#search', `lamp ${i}`); await wait(5); }
  await bridge.navigate('/diagnostics');
  await bridge.until(() => bridge.q('.facts'), 'diagnostics');
  assert.ok(bridge.qa('.log tbody tr').length <= 20);
});

test('delete all items also clears cached Amazon data', async t => {
  const app = await boot({ products: [{ id: 'B000000001', title: 'Item 1' }] }, { bridge: { search: async () => results([item(1)]) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === 1, 'cards');
  await app.navigate('/settings');
  await app.until(() => app.q('[data-action="data:delete-all"]'), 'settings');
  app.click('[data-action="data:delete-all"]');
  app.click('[data-action="data:confirm-delete-all"]');
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === 1, 'cards again');
  assert.equal(app.requests.filter(r => r.type === 'search').length, 2);
});

// ---- Phase 0: backup file, restore, and cart links ----
const saved3 = () => ({
  products: [{ id: 'B000000001', title: 'Item 1', price: 11, image: IMG }, { id: 'B000000002', title: '<b>Item 2</b>', price: 12 }, { id: 'B000000003', title: 'Item 3' }],
  lists: [{ id: 'saved', name: 'Saved for later', items: ['B000000003'] }],
  cart: [{ id: 'B000000001', quantity: 2 }, { id: 'B000000002', quantity: 1 }],
});
const chooseFile = async (app, text, name = 'bare-backup.json') => {
  const input = app.q('#restore-file');
  Object.defineProperty(input, 'files', { configurable: true, value: [new app.w.File([text], name, { type: 'application/json' })] });
  input.dispatchEvent(new app.w.Event('change', { bubbles: true }));
  await wait(30);
};

test('Your data shows counts and downloads a backup file of everything saved', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  assert.equal(app.q('#menu a[href="#/settings"]').textContent, 'Your data');
  const downloads = [];
  let blob;
  app.w.URL.createObjectURL = value => { blob = value; return 'blob:http://localhost:3000/backup'; };
  app.w.URL.revokeObjectURL = () => {};
  app.w.HTMLAnchorElement.prototype.click = function () { downloads.push({ href: this.href, download: this.download, attached: this.isConnected }); };
  await app.navigate('/settings');
  await app.until(() => app.q('.data-tools'), 'settings');
  assert.equal(app.w.document.title, 'Your data — Bare');
  assert.match(app.q('.counts').textContent, /Products3[^]*Lists1[^]*Cart items3/);
  app.click('[data-action="data:backup-download"]');
  await app.until(() => downloads.length, 'download');
  assert.match(downloads[0].download, /^bare-backup-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(downloads[0].attached, true);
  const backup = JSON.parse(await blob.text());
  assert.equal(backup.format, 'bare-backup');
  assert.deepEqual(backup.data, core.normalizeState(saved3()));
  assert.match(app.q('#toast').textContent, /Backup downloaded/);
});

test('restoring a backup asks first, then merges or replaces', async t => {
  const app = await boot({ products: [{ id: 'B000000009', title: 'Already here' }], cart: [{ id: 'B000000009', quantity: 1 }] });
  t.after(() => app.dom.window.close());
  const backup = JSON.stringify(core.makeBackup(saved3()));
  await app.navigate('/settings');
  await app.until(() => app.q('#restore-file'), 'settings');
  await chooseFile(app, backup);
  assert.equal(app.q('#dialog-title').textContent, 'Restore this backup?');
  assert.match(app.q('#dialog').textContent, /3 products, 1 list and 2 cart items/);
  assert.equal(app.stored().products.length, 1, 'nothing changes before choosing');
  app.click('[data-action="data:restore-merge"]');
  assert.equal(app.q('#dialog').open, false);
  assert.deepEqual(app.stored().products.map(p => p.id), ['B000000009', 'B000000001', 'B000000002', 'B000000003']);
  assert.equal(app.q('#cart-count').textContent, '4');
  assert.match(app.q('#toast').textContent, /Added 3 products, 2 cart items\./);
  assert.match(app.q('.counts').textContent, /Products4/, 'the page re-rendered with the new counts');
  await chooseFile(app, backup);
  app.click('[data-action="data:restore-replace"]');
  assert.deepEqual(app.stored(), core.normalizeState(saved3()));
  assert.match(app.q('#toast').textContent, /Backup restored/);
});

test('a file that is not a backup, or is too large, changes nothing', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  await app.navigate('/settings');
  await app.until(() => app.q('#restore-file'), 'settings');
  await chooseFile(app, '{"products":[]}');
  assert.equal(app.q('#dialog').open, false);
  assert.match(app.q('#toast').textContent, /not a Bare backup/);
  await chooseFile(app, 'x'.repeat(core.MAX_BACKUP_BYTES + 1));
  assert.match(app.q('#toast').textContent, /too large/);
  assert.deepEqual(app.stored(), saved3());
});

test('a failed write during restore keeps the dialog open and the data unchanged', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  await app.navigate('/settings');
  await app.until(() => app.q('#restore-file'), 'settings');
  await chooseFile(app, JSON.stringify(core.makeBackup({ products: [{ id: 'B000000008', title: 'New' }] })));
  app.w.Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); };
  app.click('[data-action="data:restore-replace"]');
  assert.equal(app.q('#dialog').open, true);
  assert.match(app.q('#restore-error').textContent, /nothing changed/);
  assert.equal(app.q('#cart-count').textContent, '3');
});

test('a cart sent as a link is shown first, then added to the cart on another device', async t => {
  const sender = await boot(saved3()); t.after(() => sender.dom.window.close());
  await sender.navigate('/cart');
  sender.click('[data-action="data:share-cart"]');
  await sender.until(() => sender.q('#share-link'), 'share dialog');
  const link = sender.q('#share-link').value;
  assert.match(link, /^http:\/\/localhost:3000\/#\/import\?cart=v1\.[\w-]+$/);
  assert.match(sender.q('#dialog').textContent, /add 2 products/);
  sender.click('[data-action="data:copy-link"]');
  await sender.until(() => /copy the link/.test(sender.q('#toast').textContent), 'copy fallback');

  const receiver = await boot({ products: [{ id: 'B000000001', title: 'My own title' }], cart: [{ id: 'B000000001', quantity: 5 }] });
  t.after(() => receiver.dom.window.close());
  await receiver.navigate(new URL(link).hash.slice(1));
  await receiver.until(() => receiver.q('[data-action="data:confirm-import"]'), 'import question');
  assert.equal(receiver.w.document.title, 'Add to cart — Bare');
  assert.match(receiver.q('#dialog').textContent, /3 items from another device\. Nothing changes/);
  assert.equal(receiver.q('#dialog .name b'), null, 'titles from a link are text, not markup');
  assert.match(receiver.q('#dialog').textContent, /<b>Item 2<\/b>/);
  assert.equal(receiver.stored().cart.length, 1, 'nothing changes before confirming');
  receiver.click('[data-action="data:confirm-import"]');
  await wait(20);
  assert.equal(receiver.w.location.hash, '#/cart');
  assert.deepEqual(receiver.stored().cart, [{ id: 'B000000001', quantity: 5 }, { id: 'B000000002', quantity: 1 }]);
  assert.equal(receiver.stored().products.find(p => p.id === 'B000000001').title, 'My own title');
  assert.match(receiver.q('#toast').textContent, /Added 1 product to your cart/);
});

test('a damaged cart link explains itself and changes nothing', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  await app.navigate('/import?cart=v1.broken!!');
  await app.until(() => /didn’t work/.test(app.q('#dialog-title')?.textContent ?? ''), 'the explanation');
  assert.equal(app.q('[data-action="data:confirm-import"]'), null);
  assert.deepEqual(app.stored(), saved3());
  app.click('[data-action="close-dialog"]');
  assert.equal(app.w.location.hash, '#/', 'the damaged link leaves the address');
});

test('a link that only raises quantities says so, and a failed save adds nothing', async t => {
  const link = `/import?cart=${core.encodeCart([{ id: 'B000000001', quantity: 4 }], [{ id: 'B000000001', title: 'Item 1' }])}`;
  const app = await boot({ products: [{ id: 'B000000001', title: 'Item 1' }], cart: [{ id: 'B000000001', quantity: 1 }] });
  t.after(() => app.dom.window.close());
  await app.navigate(link);
  await app.until(() => app.q('[data-action="data:confirm-import"]'), 'import page');
  const setItem = app.w.Storage.prototype.setItem;
  app.w.Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); };
  app.click('[data-action="data:confirm-import"]');
  assert.match(app.q('#toast').textContent, /nothing changed/);
  assert.equal(app.q('#cart-count').textContent, '1');
  assert.ok(app.q('[data-action="data:confirm-import"]'), 'still on the import page');
  app.w.Storage.prototype.setItem = setItem;
  app.click('[data-action="data:confirm-import"]');
  assert.match(app.q('#toast').textContent, /Raised the quantity of 1 product\./);
  assert.deepEqual(app.stored().cart, [{ id: 'B000000001', quantity: 4 }]);
});

test('a change from another tab leaves the restore question open, and focus lands on the page after restoring', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  await app.navigate('/settings');
  await app.until(() => app.q('#restore-file'), 'settings');
  await chooseFile(app, JSON.stringify(core.makeBackup({ products: [{ id: 'B000000008', title: 'New' }] })));
  const next = JSON.stringify({ ...saved3(), cart: [] });
  app.w.localStorage.setItem(core.STORAGE_KEY, next);
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: next }));
  assert.equal(app.q('#dialog').open, true);
  app.click('[data-action="data:restore-merge"]');
  assert.equal(app.w.document.activeElement, app.q('#window-body'));
  assert.deepEqual(app.stored().cart, [], 'the merge started from the newest data');
  assert.ok(app.stored().products.some(p => p.id === 'B000000008'));
});

test('if the data tools fail to load, Bare says so and tries again next time', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  const real = app.w.__data;
  app.w.__data = { then(_, reject) { reject(new Error('offline')); } }; // the dynamic import rejects
  await app.navigate('/settings');
  await app.until(() => /Couldn’t load/.test(app.q('#toast').textContent), 'load error');
  app.w.__data = real;
  await app.navigate('/cart');
  await app.navigate('/settings');
  await app.until(() => app.q('.data-tools'), 'settings after retry');
});

// ---- Phase 1: optional sync with Google, end-to-end encrypted, against the real API handler and a fake D1 ----
const PASS = 'quiet ferret juggles 9 brass lamps';
function syncServer() {
  const env = { DB: fakeD1(), GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', SESSION_PEPPER: 'p', PUBLIC_ORIGIN: 'http://localhost:3000' };
  const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  const requests = [];
  const call = async (jar, path, init = {}) => {
    requests.push(`${init.method || 'GET'} ${path}`);
    const headers = new Headers(init.headers);
    headers.set('Origin', env.PUBLIC_ORIGIN);
    if (jar.size) headers.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = await handle(new Request(env.PUBLIC_ORIGIN + path, { ...init, headers }), env, { fetch: env.google });
    for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const at = pair.indexOf('='); if (/Max-Age=0/.test(line)) jar.delete(pair.slice(0, at)); else jar.set(pair.slice(0, at), pair.slice(at + 1)); }
    return res;
  };
  return {
    env, requests,
    async signIn(jar, sub = 'alice') {
      const start = await call(jar, '/auth/google/start');
      const params = new URL(start.headers.get('Location')).searchParams;
      env.google = async () => Response.json({ id_token: `x.${b64({ iss: 'https://accounts.google.com', aud: 'c', exp: Date.now() / 1000 + 600, sub, nonce: params.get('nonce') })}.y` });
      await call(jar, `/auth/google/callback?code=1&state=${params.get('state')}`);
    },
    fetchFor: jar => async (url, init) => call(jar, String(url).replace(/^\.\//, '/'), init),
    row: () => env.DB.rows('SELECT * FROM users')[0] ?? null,
  };
}
const syncStatus = app => app.q('.sync-status')?.textContent ?? '';
const syncError = app => app.q('#sync-error')?.textContent ?? '';
/** Back from Google on a device whose account has no encryption yet: choose a passphrase, confirm the recovery key. */
async function setUpSync(app, pass = PASS, { back = true } = {}) {
  if (back) await app.navigate('/settings?sync=signed-in'); // what Google's redirect does
  await app.until(() => app.q('#sync-form [name="pass"]'), 'passphrase form');
  app.fill('[name="pass"]', pass);
  app.fill('[name="again"]', pass);
  app.submit('#sync-form');
  await app.until(() => app.q('#recovery-key'), `recovery key (${syncError(app)}|${app.q('#sync-form [type=submit]')?.textContent})`);
  const key = app.q('#recovery-key').textContent;
  app.fill('[name="last"]', key.slice(-4).toLowerCase());
  app.submit('#sync-form');
  await app.until(() => /Up to date/.test(syncStatus(app)), 'synced');
  return key;
}
const PICTURE = 'https://lh3.googleusercontent.com/a/ACg8ocK-x_y=s96-c';
/** Boot options for the page load Google's redirect makes: the fragment, and the one-time cookie the callback set. */
const backFromGoogle = ({ picture, proof = 'proof-1', cookie = proof } = {}) => w => {
  w.history.replaceState(null, '', `#/settings?sync=signed-in&t=${proof}${picture ? `&picture=${encodeURIComponent(picture)}` : ''}`);
  let jar = cookie ? `__Host-bare_signin=${cookie}` : '';
  Object.defineProperty(w.document, 'cookie', { configurable: true, get: () => jar, set: value => { if (/^__Host-bare_signin=;.*Max-Age=0/.test(value)) jar = ''; } });
};
const header = app => ({ signIn: !app.q('#account-sign-in').hidden, avatar: app.q('#account-avatar').classList.contains('signed-in'), picture: app.q('#account-avatar img')?.getAttribute('src') ?? null });

async function unlockSync(app, secret = PASS) {
  await app.until(() => app.q('#sync-form [name="secret"]'), 'unlock form');
  app.fill('[name="secret"]', secret);
  app.submit('#sync-form');
}

test('without the sync server, Your data hides the sync section', async t => {
  const app = await boot(saved3(), { fetch: async () => new Response('', { status: 404 }) });
  t.after(() => app.dom.window.close());
  await app.navigate('/settings');
  await app.until(() => app.q('#sync-section')?.hidden === true, 'hidden sync section');
});

test('turning on sync asks for a strong passphrase and a saved recovery key, then uploads only ciphertext', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  await app.navigate('/settings');
  await app.until(() => app.q('#sync-section a[href="./auth/google/start"]'), 'sign-in link');
  assert.match(app.q('#sync-section').textContent, /never your email/);
  assert.match(app.q('#sync-section').textContent, /end-to-end encrypted/);
  await srv.signIn(jar); // what Google and the callback do in a real browser
  await app.navigate('/settings?sync=signed-in');
  await app.until(() => app.q('#sync-form [name="pass"]'), 'passphrase form');
  assert.equal(app.w.location.hash, '#/settings');
  app.fill('[name="pass"]', 'password1234');
  assert.match(app.q('#pass-strength').textContent, /Weak|weak/);
  app.fill('[name="again"]', 'password1234');
  app.submit('#sync-form');
  await app.until(() => syncError(app), 'weak passphrase refused');
  app.click('[data-action="data:sync-suggest"]');
  assert.match(app.q('[name="pass"]').value, /^[a-z]+(-[a-z]+){5}$/);
  assert.equal(app.q('[name="pass"]').type, 'text', 'a suggested passphrase is shown so it can be written down');
  app.fill('[name="pass"]', PASS);
  app.fill('[name="again"]', `${PASS}!`);
  app.submit('#sync-form');
  await app.until(() => /don’t match/.test(syncError(app)), 'mismatch refused');
  app.fill('[name="again"]', PASS);
  app.submit('#sync-form');
  await app.until(() => app.q('#recovery-key'), 'recovery key');
  const key = app.q('#recovery-key').textContent;
  assert.match(key, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){6}$/);
  assert.equal(srv.row().keys, null, 'nothing is saved before the recovery key is confirmed');
  app.fill('[name="last"]', 'XXXX');
  app.submit('#sync-form');
  await app.until(() => /doesn’t match/.test(syncError(app)), 'wrong group refused');
  app.fill('[name="last"]', key.slice(-4));
  app.submit('#sync-form');
  await app.until(() => /Up to date/.test(syncStatus(app)), 'synced');
  assert.match(app.q('#toast').textContent, /Sync is on/);
  const dump = JSON.stringify(srv.row());
  assert.ok(srv.row().blob, 'the items were uploaded');
  for (const secret of [...saved3().products.map(p => p.title), PASS, key]) assert.ok(!dump.includes(secret), `the server never sees ${secret}`);
});

test('signing out forgets the key: signing in again asks for the passphrase before anything syncs', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar);
  await setUpSync(app);
  app.click('[data-action="data:sync-signout"]');
  assert.match(app.q('#dialog').textContent, /forgets its encryption key/);
  assert.equal(app.qa('#dialog .form-actions button').map(b => b.textContent).join('|'), 'Cancel|Sign out', 'no "keep items" choice');
  assert.equal(app.w.document.activeElement.dataset.action, 'data:sync-signout-confirm');
  app.click('[data-action="data:sync-signout-confirm"]');
  await app.until(() => /signed out of sync/.test(app.q('#sync-section')?.textContent ?? ''), 'signed out');
  assert.equal(JSON.parse(app.w.localStorage.getItem('bare-sync-v1')).active, false);
  assert.equal(app.stored().products.length, 0, 'items removed from this browser');
  assert.ok(srv.row().blob, 'they’re in the synced account');
  await srv.signIn(jar);
  srv.requests.length = 0;
  await app.navigate('/settings?sync=signed-in');
  await app.until(() => app.q('#sync-form [name="secret"]'), 'unlock form, not a silent reconnect');
  assert.ok(!srv.requests.some(r => r.startsWith('PUT')), 'nothing was uploaded');
  await unlockSync(app, 'not my passphrase at all');
  await app.until(() => /doesn’t unlock/.test(syncError(app)), 'wrong passphrase');
  await unlockSync(app);
  await app.until(() => /Up to date/.test(syncStatus(app)), 'synced again');
});

test('a second device sees nothing of the account until it is unlocked, then merges', async t => {
  const srv = syncServer();
  const phoneJar = new Map(), deskJar = new Map();
  const phone = await boot(saved3(), { fetch: srv.fetchFor(phoneJar) });
  t.after(() => phone.dom.window.close());
  await srv.signIn(phoneJar);
  const key = await setUpSync(phone);
  const desk = await boot({ products: [{ id: 'B000000009', title: 'Desk lamp' }] }, { fetch: srv.fetchFor(deskJar) });
  t.after(() => desk.dom.window.close());
  await srv.signIn(deskJar);
  await desk.navigate('/settings?sync=signed-in');
  await desk.until(() => desk.q('#sync-form [name="secret"]'), 'unlock form');
  assert.deepEqual(desk.stored().products.map(p => p.id), ['B000000009'], 'signed in, but nothing synced yet');
  await unlockSync(desk, key.toLowerCase()); // the recovery key works too
  await desk.until(() => /Up to date/.test(syncStatus(desk)), 'desk synced');
  assert.equal(desk.stored().products.length, 4);
});

test('a device with sync on picks up changes from another device when it opens', async t => {
  const srv = syncServer();
  const idb = fakeIDB(); // this device's key store, kept across reloads
  const phoneJar = new Map(), deskJar = new Map();
  const phone = await boot(saved3(), { fetch: srv.fetchFor(phoneJar), before: w => { w.indexedDB = idb; } });
  t.after(() => phone.dom.window.close());
  await srv.signIn(phoneJar);
  await setUpSync(phone);
  const meta = phone.w.localStorage.getItem('bare-sync-v1');
  const desk = await boot(null, { fetch: srv.fetchFor(deskJar) });
  t.after(() => desk.dom.window.close());
  await srv.signIn(deskJar);
  await desk.navigate('/settings?sync=signed-in');
  await unlockSync(desk);
  await desk.until(() => /Up to date/.test(syncStatus(desk)), 'desk synced');
  const renamed = desk.stored();
  renamed.products[0].title = 'Renamed on the desktop';
  desk.w.localStorage.setItem(core.STORAGE_KEY, JSON.stringify(renamed));
  desk.w.dispatchEvent(new desk.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify(renamed) }));
  desk.click('[data-action="data:sync-now"]');
  await desk.until(() => /Up to date/.test(syncStatus(desk)) && JSON.parse(srv.row().rev) >= 3, 'desk pushed');
  const reopened = await boot(saved3(), { fetch: srv.fetchFor(phoneJar), before: w => { w.indexedDB = idb; w.localStorage.setItem('bare-sync-v1', meta); } });
  t.after(() => reopened.dom.window.close());
  await reopened.until(() => reopened.stored().products[0].title === 'Renamed on the desktop', 'pulled change');
  assert.match(reopened.q('#toast').textContent, /Updated from your other devices/);
});

test('items left by another account are not mixed in without asking', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar), before: w => w.localStorage.setItem('bare-sync-v1', JSON.stringify({ v: 1, accountId: 'someone-else', active: false })) });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar, 'bob');
  await app.navigate('/settings?sync=signed-in');
  await app.until(() => app.q('#sync-form [name="pass"]'), 'passphrase form');
  app.fill('[name="pass"]', PASS);
  app.fill('[name="again"]', PASS);
  app.submit('#sync-form');
  await app.until(() => app.q('#recovery-key'), 'recovery key');
  app.fill('[name="last"]', app.q('#recovery-key').textContent.slice(-4));
  app.submit('#sync-form');
  await app.until(() => app.q('[data-action="data:sync-merge"]'), 'choice dialog');
  assert.equal(srv.row().blob, null, 'nothing uploaded before choosing');
  app.click('[data-action="data:sync-replace"]');
  await app.until(() => /Up to date/.test(syncStatus(app)), 'synced');
  assert.deepEqual(app.stored().products, [], 'this device now matches the (empty) account');
});

test('signing out saves first, and won’t remove unsaved changes unless told to', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar);
  await setUpSync(app);
  const fetchOk = app.w.fetch;
  app.w.fetch = async () => { throw new TypeError('Failed to fetch'); };
  app.click('[data-action="data:sync-signout"]');
  app.click('[data-action="data:sync-signout-confirm"]');
  await app.until(() => /couldn’t save your latest changes/.test(syncError(app)), 'warned');
  assert.equal(app.stored().products.length, 3, 'nothing removed yet');
  assert.equal(JSON.parse(app.w.localStorage.getItem('bare-sync-v1')).active, true, 'still signed in');
  assert.equal(app.q('[data-action="data:sync-signout-confirm"]').textContent, 'Try again');
  assert.equal(app.q('[data-action="data:sync-signout-anyway"]').textContent, 'Sign out anyway');
  app.w.fetch = fetchOk;
  app.click('[data-action="data:sync-signout-confirm"]'); // back online: try again
  await app.until(() => /removed from this browser/.test(app.q('#toast').textContent), 'removed');
  assert.equal(app.stored().products.length, 0);
  assert.ok(srv.row().blob, 'still in the synced account');
  assert.match(app.q('#sync-section').textContent, /signed out of sync/);
});

test('deleting synced data asks first, removes it from the server, and keeps the items here', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar);
  await setUpSync(app);
  app.click('[data-action="data:sync-delete"]');
  assert.match(app.q('#dialog').textContent, /cannot be undone/);
  app.click('[data-action="data:sync-delete-confirm"]');
  await app.until(() => /was deleted/.test(app.q('#toast').textContent), 'deleted');
  assert.equal(srv.row(), null);
  assert.equal(app.w.localStorage.getItem('bare-sync-v1'), null);
  assert.equal(app.stored().products.length, 3);
  assert.ok(app.q('#sync-section a[href="./auth/google/start"]'));
});

test('local edits announce themselves for sync, including delete all', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  let changes = 0;
  app.w.addEventListener('bare-change', () => changes++);
  await app.navigate('/cart');
  app.click('[data-action="quantity"][data-delta="1"]');
  await app.navigate('/settings');
  await app.until(() => app.q('[data-action="data:delete-all"]'), 'settings');
  app.click('[data-action="data:delete-all"]');
  app.click('[data-action="data:confirm-delete-all"]');
  assert.ok(changes >= 2, `saw ${changes} change events`);
});

test('the header shows Sign in, then the Google picture, and its menu signs out', async t => {
  const srv = syncServer();
  const jar = new Map();
  let app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  assert.deepEqual(header(app), { signIn: true, avatar: false, picture: null });
  app.click('#account-sign-in');
  await app.until(() => app.q('#dialog').open && app.q('#dialog a[href="./auth/google/start"]'), 'sign-in question');
  assert.match(app.q('#dialog').textContent, /never your email/);
  assert.equal(app.w.document.activeElement, app.q('#dialog a[href="./auth/google/start"]'));
  app.click('[data-action="close-dialog"]');
  assert.equal(app.q('#dialog').open, false);
  const open = () => app.q('#menu').classList.contains('show') && app.q('#account-avatar').getAttribute('aria-expanded') === 'true';
  app.click('#account-avatar');
  assert.ok(open());
  assert.equal(app.w.document.activeElement, app.q('#account-sign-in'), 'signed out, the menu starts with Sign in');
  app.click('main'); // a click outside closes it
  assert.ok(!open());

  await srv.signIn(jar);
  app.dom.window.close();
  app = await boot(saved3(), { fetch: srv.fetchFor(jar), before: backFromGoogle({ picture: PICTURE }) }); // Google's redirect loads the page
  assert.deepEqual(header(app), { signIn: false, avatar: true, picture: PICTURE }, 'shown before the rest of Bare loads');
  assert.equal(app.w.document.cookie, '', 'the one-time proof is used up');
  await app.until(() => app.q('#sync-form [name="pass"]'), 'passphrase form');
  assert.deepEqual(JSON.parse(app.w.localStorage.getItem('bare-account-v1')), { picture: PICTURE }, 'only the picture link is kept');
  assert.equal(app.w.location.hash, '#/settings', 'the picture link leaves the address bar');
  await setUpSync(app, PASS, { back: false }); // the passphrase step is already open

  await app.navigate('/lists');
  app.click('#account-avatar');
  await app.until(() => open() && /Up to date/.test(app.q('#account-sync')?.textContent), 'sync status in the menu');
  assert.ok(app.q('#account-menu [data-action="data:sync-now"]'), 'Sync now');
  assert.equal(app.q('#account-sign-in').hidden, true);
  app.key('#account-menu button', 'Escape');
  assert.ok(!open(), 'Esc closes it');
  assert.equal(app.w.document.activeElement, app.q('#account-avatar'), 'and puts focus back on the picture');
  app.click('#account-avatar');
  app.click('#menu a[href="#/settings"]');
  assert.ok(!open());
  await app.until(() => app.q('#window').open && app.q('#sync-section .sync-status'), 'settings window');
  app.click('[data-action="close-window"]');
  await wait(30);

  app.click('#account-avatar');
  await app.until(() => open() && app.q('#account-menu [data-action="data:sync-signout"]'), 'account menu');
  app.click('#account-menu [data-action="data:sync-signout"]');
  assert.ok(!open(), 'a choice closes the menu');
  app.click('[data-action="data:sync-signout-confirm"]');
  await app.until(() => header(app).signIn, 'Sign in again');
  assert.deepEqual(header(app), { signIn: true, avatar: false, picture: null }, 'the picture is gone too');
  assert.equal(app.w.localStorage.getItem('bare-account-v1'), null);
  assert.equal(app.stored().products.length, 0, 'items removed after saving');
});

test('the header forgets an account whose session ran out, and ignores a picture from anywhere but Google', async t => {
  const srv = syncServer();
  const jar = new Map();
  const stale = await boot(saved3(), { fetch: srv.fetchFor(jar), before: w => w.localStorage.setItem('bare-account-v1', JSON.stringify({ picture: PICTURE })) });
  t.after(() => stale.dom.window.close());
  assert.equal(header(stale).avatar, true, 'shown at once from what this browser remembers');
  await stale.until(() => header(stale).signIn, 'session checked');
  assert.equal(stale.w.localStorage.getItem('bare-account-v1'), null);

  await srv.signIn(jar);
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar), before: backFromGoogle({ picture: 'https://evil.example/me.png' }) });
  t.after(() => app.dom.window.close());
  await app.until(() => header(app).avatar, 'signed in');
  assert.equal(header(app).picture, null, 'only lh3.googleusercontent.com pictures are shown');
  assert.ok(app.q('#account-avatar .icon'), 'the person icon instead');
});

test('a crafted sign-in link can’t set or clear the header picture', async t => {
  const srv = syncServer();
  const jar = new Map();
  await srv.signIn(jar);
  const OTHER = 'https://lh3.googleusercontent.com/a/someone-else=s96-c';
  for (const [name, options] of [['no proof cookie', { picture: OTHER, cookie: '' }], ['wrong proof', { picture: OTHER, cookie: 'other' }], ['no picture to wipe it', { cookie: 'other' }]]) {
    const app = await boot(saved3(), {
      fetch: srv.fetchFor(jar),
      before: w => { w.localStorage.setItem('bare-account-v1', JSON.stringify({ picture: PICTURE })); backFromGoogle(options)(w); },
    });
    t.after(() => app.dom.window.close());
    assert.equal(header(app).picture, PICTURE, `${name}: the real picture stays`);
    assert.doesNotMatch(app.w.location.hash, /picture=|t=/, `${name}: the address bar is cleaned anyway`);
    await app.until(() => app.q('#sync-form [name="pass"]'), `${name}: page still works`);
    assert.equal(JSON.parse(app.w.localStorage.getItem('bare-account-v1')).picture, PICTURE, `${name}: not overwritten later either`);
  }
});

test('the header shows the account for sync that was turned on before the account button existed', async t => {
  const app = await boot(saved3(), { before: w => w.localStorage.setItem('bare-sync-v1', JSON.stringify({ v: 1, accountId: 'abcdef0123456789', active: true })) });
  t.after(() => app.dom.window.close());
  assert.deepEqual(header(app), { signIn: false, avatar: true, picture: null });
});

test('a cancelled or failed Google sign-in leaves the sync section ready to try again', async t => {
  const srv = syncServer();
  const app = await boot(saved3(), { fetch: srv.fetchFor(new Map()) });
  t.after(() => app.dom.window.close());
  await app.navigate('/settings?sync=cancelled');
  await app.until(() => app.q('#sync-section a[href="./auth/google/start"]'), 'sign-in link, not "Checking sync…"');
  assert.equal(app.w.location.hash, '#/settings');
});

test('the account menu asks the server each time it opens, and follows a sign-out in another tab', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar);
  await setUpSync(app);
  app.click('#account-avatar');
  await app.until(() => !app.q('#account-menu').hidden && /Up to date/.test(app.q('#account-sync').textContent), 'signed-in menu');
  jar.clear(); // signed out elsewhere (another tab or device ended the session)
  app.w.localStorage.removeItem('bare-account-v1');
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: 'bare-account-v1' }));
  await app.until(() => header(app).signIn && app.q('#account-menu').hidden, 'the open menu shows Sign in, not "Signed in with Google"');
  app.click('#account-sign-in');
  await app.until(() => app.q('#dialog').open && app.q('#dialog a[href="./auth/google/start"]'), 'the sign-in question');
});

test('Sign out anyway clears the browser even when changes couldn’t be saved', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar);
  await setUpSync(app);
  app.w.fetch = async () => { throw new TypeError('Failed to fetch'); };
  app.click('[data-action="data:sync-signout"]');
  app.click('[data-action="data:sync-signout-confirm"]');
  await app.until(() => app.q('[data-action="data:sync-signout-anyway"]'), 'offered');
  app.click('[data-action="data:sync-signout-anyway"]');
  await app.until(() => app.stored().products.length === 0, 'removed');
  assert.match(app.q('#toast').textContent, /couldn’t reach its server to end your session/, 'honest: offline, the session is still open');
  assert.equal(JSON.parse(app.w.localStorage.getItem('bare-sync-v1')).active, false, 'sync is off here and the key is gone');
});

test('the passphrase is required: closing the first passphrase step signs out and deletes the new, empty account', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar);
  await app.navigate('/settings?sync=signed-in');
  await app.until(() => app.q('#sync-form [name="pass"]'), 'passphrase form');
  assert.match(app.q('#dialog').textContent, /closing this signs you out/);
  assert.ok(srv.row(), 'the account exists while signing in');
  app.click('#dialog [data-action="close-dialog"]');
  await app.until(() => header(app).signIn, 'signed out');
  assert.equal(srv.row(), null, 'the empty account is deleted from the server');
  assert.equal(jar.has('__Host-bare_session'), false, 'and the session ended');
  assert.match(app.q('#toast').textContent, /deleted the new account/);
  assert.equal(app.stored().products.length, 3, 'this device’s items were never in the account, so they stay');
  assert.ok(app.q('#sync-section a[href="./auth/google/start"]'), 'back to Sign in with Google');
});

test('the passphrase is required: closing the recovery-key step signs out too', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar);
  await app.navigate('/settings?sync=signed-in');
  await app.until(() => app.q('#sync-form [name="pass"]'), 'passphrase form');
  app.fill('[name="pass"]', PASS);
  app.fill('[name="again"]', PASS);
  app.submit('#sync-form');
  await app.until(() => app.q('#recovery-key'), 'recovery key');
  app.click('#dialog .form-actions [data-action="close-dialog"]'); // Cancel
  await app.until(() => header(app).signIn, 'signed out');
  assert.equal(srv.row(), null, 'no passphrase was saved, so the account is deleted');
});

test('the passphrase is required: closing the unlock step signs out but keeps an account that has one', async t => {
  const srv = syncServer();
  const phoneJar = new Map(), deskJar = new Map();
  const phone = await boot(saved3(), { fetch: srv.fetchFor(phoneJar) });
  t.after(() => phone.dom.window.close());
  await srv.signIn(phoneJar);
  await setUpSync(phone);
  const desk = await boot(null, { fetch: srv.fetchFor(deskJar) });
  t.after(() => desk.dom.window.close());
  await srv.signIn(deskJar);
  await desk.navigate('/settings?sync=signed-in');
  await desk.until(() => desk.q('#sync-form [name="secret"]'), 'unlock form');
  desk.click('#dialog [data-action="close-dialog"]');
  await desk.until(() => header(desk).signIn, 'signed out');
  assert.ok(srv.row()?.blob, 'the account and its synced items stay');
  assert.equal(deskJar.has('__Host-bare_session'), false);
  assert.equal(desk.stored()?.products.length ?? 0, 0, 'nothing synced reached this device');
  assert.match(desk.q('#toast').textContent, /needs your sync passphrase/);
});

test('the passphrase is required: a reload in the middle of signing in asks again', async t => {
  const srv = syncServer();
  const jar = new Map();
  await srv.signIn(jar);
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar), before: w => w.localStorage.setItem('bare-account-v1', JSON.stringify({ picture: '' })) });
  t.after(() => app.dom.window.close());
  await app.until(() => app.q('#sync-form [name="pass"]'), 'the passphrase step opens by itself');
});

test('the sign-in redirect asks for the passphrase once, not twice', async t => {
  const srv = syncServer();
  const jar = new Map();
  await srv.signIn(jar);
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar), before: backFromGoogle() });
  t.after(() => app.dom.window.close());
  await app.until(() => app.q('#sync-form [name="pass"]'), 'passphrase form');
  app.fill('[name="pass"]', 'typed before a second prompt could clobber it');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(srv.requests.filter(r => r === 'GET /api/state').length, 1, 'one account check');
  assert.equal(app.q('[name="pass"]').value, 'typed before a second prompt could clobber it');
});

test('a server failure on the recovery-key step can be retried', async t => {
  const srv = syncServer();
  const jar = new Map();
  let failKeys = true;
  const fetch = async (url, init) => {
    if (failKeys && init?.method === 'PUT' && /api\/keys/.test(url)) { failKeys = false; return new Response('', { status: 500 }); }
    return srv.fetchFor(jar)(url, init);
  };
  const app = await boot(saved3(), { fetch });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar);
  await app.navigate('/settings?sync=signed-in');
  await app.until(() => app.q('#sync-form [name="pass"]'), 'passphrase form');
  app.fill('[name="pass"]', PASS);
  app.fill('[name="again"]', PASS);
  app.submit('#sync-form');
  await app.until(() => app.q('#recovery-key'), 'recovery key');
  const key = app.q('#recovery-key').textContent;
  app.fill('[name="last"]', key.slice(-4));
  app.submit('#sync-form');
  await app.until(() => /server/.test(syncError(app)), 'the failure is shown');
  app.submit('#sync-form');
  await app.until(() => /Up to date/.test(syncStatus(app)), `synced on the second try (${syncError(app)})`);
  assert.ok(srv.row()?.keys, 'the keys were saved');
});

test('closing the unlock step while it is unlocking waits for it, so nothing is half signed out', async t => {
  const srv = syncServer();
  const phoneJar = new Map(), deskJar = new Map();
  const phone = await boot(saved3(), { fetch: srv.fetchFor(phoneJar) });
  t.after(() => phone.dom.window.close());
  await srv.signIn(phoneJar);
  await setUpSync(phone);
  let hold = null;
  const deskFetch = async (url, init) => {
    if (hold && /api\/state/.test(url)) { await hold.promise; hold = null; }
    return srv.fetchFor(deskJar)(url, init);
  };
  const desk = await boot(null, { fetch: deskFetch });
  t.after(() => desk.dom.window.close());
  await srv.signIn(deskJar);
  await desk.navigate('/settings?sync=signed-in');
  await desk.until(() => desk.q('#sync-form [name="secret"]'), 'unlock form');
  let release;
  hold = { promise: new Promise(resolve => { release = resolve; }) };
  desk.fill('[name="secret"]', PASS);
  desk.submit('#sync-form');
  desk.click('#dialog [data-action="close-dialog"]');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(srv.requests.includes('DELETE /api/account?unused=1'), false, 'not signed out while unlocking');
  release();
  await desk.until(() => /Up to date/.test(syncStatus(desk)), 'the passphrase was right, so sync is on');
  assert.equal(desk.stored().products.length, 3);
  assert.ok(header(desk).avatar);
});

test('a server failure while turning on sync offers to try again instead of signing out', async t => {
  const srv = syncServer();
  const phoneJar = new Map(), deskJar = new Map();
  const phone = await boot(saved3(), { fetch: srv.fetchFor(phoneJar) });
  t.after(() => phone.dom.window.close());
  await srv.signIn(phoneJar);
  await setUpSync(phone);
  let failState = false;
  const deskFetch = async (url, init) => {
    if (failState && /api\/state/.test(url)) { failState = false; return new Response('', { status: 503 }); }
    return srv.fetchFor(deskJar)(url, init);
  };
  // This device's items were synced with another account, so it asks whether to mix them in.
  const desk = await boot(saved3(), { fetch: deskFetch, before: w => w.localStorage.setItem('bare-sync-v1', JSON.stringify({ v: 1, accountId: 'someone-else', active: false })) });
  t.after(() => desk.dom.window.close());
  await srv.signIn(deskJar);
  await desk.navigate('/settings?sync=signed-in');
  await unlockSync(desk);
  await desk.until(() => desk.q('[data-action="data:sync-replace"]'), 'the choice');
  failState = true;
  desk.click('[data-action="data:sync-replace"]');
  await desk.until(() => /isn’t on yet/.test(desk.q('#dialog-title')?.textContent ?? ''), 'the failure is explained');
  assert.match(desk.q('#dialog').textContent, /Couldn’t reach Bare’s server/);
  assert.ok(desk.q('#dialog [data-action="data:sync-merge"]'), 'adding them instead is offered too');
  assert.equal(desk.w.document.activeElement.dataset.action, 'data:sync-replace', 'Try again is focused');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(header(desk).avatar, 'still signed in');
  assert.equal(srv.requests.includes('DELETE /api/account?unused=1') || !deskJar.has('__Host-bare_session'), false, 'not signed out');
  desk.click('#dialog [data-action="data:sync-replace"]');
  await desk.until(() => /Up to date/.test(syncStatus(desk)), 'sync is on after trying again');
});

test('closing the try-again step signs out, as the passphrase step does', async t => {
  const srv = syncServer();
  const phoneJar = new Map(), deskJar = new Map();
  const phone = await boot(saved3(), { fetch: srv.fetchFor(phoneJar) });
  t.after(() => phone.dom.window.close());
  await srv.signIn(phoneJar);
  await setUpSync(phone);
  let failState = false;
  const deskFetch = async (url, init) => {
    if (failState && /api\/state/.test(url)) { failState = false; return new Response('', { status: 503 }); }
    return srv.fetchFor(deskJar)(url, init);
  };
  const desk = await boot(saved3(), { fetch: deskFetch, before: w => w.localStorage.setItem('bare-sync-v1', JSON.stringify({ v: 1, accountId: 'someone-else', active: false })) });
  t.after(() => desk.dom.window.close());
  await srv.signIn(deskJar);
  await desk.navigate('/settings?sync=signed-in');
  await unlockSync(desk);
  await desk.until(() => desk.q('[data-action="data:sync-replace"]'), 'the choice');
  failState = true;
  desk.click('[data-action="data:sync-replace"]');
  await desk.until(() => /isn’t on yet/.test(desk.q('#dialog-title')?.textContent ?? ''), 'the failure is explained');
  desk.click('#dialog [data-action="close-dialog"]');
  await desk.until(() => header(desk).signIn, 'signed out');
  assert.ok(srv.row()?.blob, 'the account keeps its synced items');
  assert.equal(desk.stored().products.length, 3, 'this device’s items were never mixed in, so they stay');
});

/** A device with sync on whose key is gone (e.g. the browser cleared it): the same items and sync record, a fresh key store. */
async function lockedDevice(t, { edit } = {}) {
  const srv = syncServer();
  const jar = new Map();
  const first = await boot(saved3(), { fetch: srv.fetchFor(jar), before: w => { w.indexedDB = fakeIDB(); } });
  t.after(() => first.dom.window.close());
  await srv.signIn(jar);
  await setUpSync(first);
  const items = first.stored(), meta = first.w.localStorage.getItem('bare-sync-v1');
  if (edit) items.products[0].title = 'Changed here, never synced';
  first.dom.window.close();
  const app = await boot(items, { fetch: srv.fetchFor(jar), before: w => { w.indexedDB = fakeIDB(); w.localStorage.setItem('bare-sync-v1', meta); w.localStorage.setItem('bare-account-v1', '{"picture":""}'); } });
  t.after(() => app.dom.window.close());
  await app.until(() => app.q('#sync-form [name="secret"]'), 'a locked device asks for the passphrase by itself');
  return { srv, jar, app };
}

test('a locked device whose session ended shows Sign in, not the account, and keeps its items', async t => {
  const srv = syncServer();
  const jar = new Map();
  const first = await boot(saved3(), { fetch: srv.fetchFor(jar), before: w => { w.indexedDB = fakeIDB(); } });
  t.after(() => first.dom.window.close());
  await srv.signIn(jar);
  await setUpSync(first);
  const items = first.stored(), meta = first.w.localStorage.getItem('bare-sync-v1');
  first.dom.window.close();
  jar.clear(); // the session expired
  const app = await boot(items, { fetch: srv.fetchFor(jar), before: w => { w.indexedDB = fakeIDB(); w.localStorage.setItem('bare-sync-v1', meta); w.localStorage.setItem('bare-account-v1', '{"picture":""}'); } });
  t.after(() => app.dom.window.close());
  await app.until(() => header(app).signIn, 'the header shows Sign in');
  assert.equal(JSON.parse(app.w.localStorage.getItem('bare-sync-v1')).active, false, 'sync is off here');
  assert.equal(app.stored().products.length, 3, 'nothing was removed');
  assert.equal(app.q('#dialog').open, false, 'no passphrase prompt without a session');
});

test('New recovery key saves a key that replaces the old one', async t => {
  const srv = syncServer();
  const jar = new Map();
  const app = await boot(saved3(), { fetch: srv.fetchFor(jar) });
  t.after(() => app.dom.window.close());
  await srv.signIn(jar);
  const oldKey = await setUpSync(app);
  const before = srv.row().keys;
  app.click('[data-action="data:sync-new-recovery"]');
  await app.until(() => app.q('[data-action="data:sync-new-recovery-confirm"]'), 'confirm');
  app.click('[data-action="data:sync-new-recovery-confirm"]');
  await app.until(() => app.q('#recovery-key'), 'new recovery key');
  const key = app.q('#recovery-key').textContent;
  assert.notEqual(key, oldKey);
  app.fill('[name="last"]', key.slice(-4));
  app.submit('#sync-form');
  await app.until(() => /New recovery key saved/.test(app.q('#toast').textContent), `saved (${syncError(app)})`);
  assert.notEqual(srv.row().keys, before, 'the server has the new wrapped key');
});

test('closing the passphrase prompt on a locked device signs out and clears it when nothing would be lost', async t => {
  const { srv, app } = await lockedDevice(t);
  app.click('#dialog [data-action="close-dialog"]');
  await app.until(() => header(app).signIn, 'signed out');
  assert.equal(app.stored().products.length, 0, 'the browser is cleared');
  assert.ok(srv.row()?.blob, 'everything is still in the synced account');
  assert.match(app.q('#toast').textContent, /safe in your synced account/);
});

test('closing the passphrase prompt on a locked device with unsynced changes asks before deleting them', async t => {
  const { srv, app } = await lockedDevice(t, { edit: true });
  app.click('#dialog [data-action="close-dialog"]');
  await app.until(() => /only on this device/.test(app.q('#dialog-title')?.textContent ?? ''), 'warned');
  assert.equal(app.stored().products[0].title, 'Changed here, never synced', 'nothing deleted yet');
  assert.equal(app.w.document.activeElement.dataset.action, 'data:sync-unlock', 'unlocking is the default');
  const revBefore = srv.row().rev;
  app.click('[data-action="data:sync-unlock"]');
  await unlockSync(app);
  await app.until(() => JSON.parse(app.w.localStorage.getItem('bare-sync-v1')).base?.products?.[0]?.title === 'Changed here, never synced' && srv.row().rev > revBefore, 'the change reached the account after unlocking');
  assert.ok(header(app).avatar, 'still signed in');
});

test('a locked device with unsynced changes can still be signed out knowingly', async t => {
  const { app } = await lockedDevice(t, { edit: true });
  app.click('#dialog [data-action="close-dialog"]');
  await app.until(() => app.q('[data-action="data:sync-signout-anyway"]'), 'warned');
  app.click('[data-action="data:sync-signout-anyway"]');
  await app.until(() => header(app).signIn, 'signed out');
  assert.equal(app.stored().products.length, 0);
});

// ---- Three panels, the settings window, and small behaviors ----
/** A computer-sized window: the three panels are side by side. */
const onDesktop = w => { w.matchMedia = query => ({ matches: query.includes('min-width: 861px'), addEventListener() {}, removeEventListener() {} }); };

test('side by side, results stay beside the product, and the first one shows without adding a step to Back', async t => {
  const app = await boot(null, { before: onDesktop, bridge: { search: async ({ q }) => results([item(1), item(2), item(3, { sponsored: true })], { q }), product: async ({ asin }) => productDto({ asin, title: `Full ${asin}`, variants: null }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  app.fill('#search', 'lamp');
  app.submit('#search-form');
  await app.until(() => app.q('#detail h1')?.textContent === 'Full B000000001', 'the first result in the middle');
  assert.equal(app.w.location.hash, '#/search?q=lamp', 'showing it is not a move');
  assert.equal(app.q('.product-title[aria-current="true"]').textContent, 'Item 1');
  const [first, second] = app.cards(), steps = app.w.history.length;
  first.querySelector('.product-title').click();
  await wait(15);
  assert.equal(app.w.history.length, steps, 'choosing what is already open adds no step');
  second.querySelector('.product-title').focus();
  second.querySelector('.product-title').click();
  await app.until(() => app.q('#detail h1')?.textContent === 'Full B000000002', 'the second result');
  assert.equal(app.cards()[1], second, 'the results were not redrawn');
  assert.equal(app.w.document.activeElement, second.querySelector('.product-title'), 'focus stays in the results');
  assert.equal(app.q('.product-title[aria-current="true"]').textContent, 'Item 2');
  assert.equal(app.requests.filter(r => r.type === 'search').length, 1);
  app.w.history.back();
  await app.until(() => app.w.location.hash === '#/search?q=lamp', 'back');
  await app.until(() => app.q('#detail h1').textContent === 'Full B000000001', 'the first result again, as when the list opened');
  // The keyboard goes up and down the results.
  first.querySelector('.product-title').focus();
  app.key('.product-title', 'ArrowDown');
  assert.equal(app.w.document.activeElement, second.querySelector('.product-title'));
  // Another search starts over with its own first result.
  await app.navigate('/search?q=desk');
  await app.until(() => app.q('#detail h1')?.textContent === 'Full B000000001', 'its first result');
});

test('on a phone the Back links go back instead of piling up steps, and focus returns to the row', async t => {
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp', price: 20 }, { id: 'B087654321', title: 'Notebook', price: 5 }], cart: [{ id: 'B012345678', quantity: 1 }] });
  t.after(() => app.dom.window.close());
  const { w, q } = app, screen = () => w.document.body.dataset.screen;
  await app.navigate('/');
  assert.equal(screen(), 'list');
  assert.equal(q('#detail').textContent, '', 'nothing is opened by itself');
  const steps = w.history.length;
  app.click('.product-title[href="#/product/B087654321"]');
  await app.until(() => screen() === 'product', 'product screen');
  assert.equal(w.document.activeElement, q('#mid'));
  app.click('#back');
  await app.until(() => screen() === 'list', 'back to the list');
  await wait(15);
  assert.equal(w.history.length, steps + 1);
  assert.equal(w.document.activeElement.getAttribute('href'), '#/product/B087654321', 'the row that was opened');
  await app.navigate('/product/B012345678');
  app.click('#sumbar');
  await app.until(() => screen() === 'cart', 'cart screen');
  assert.equal(q('#close-cart').getAttribute('href'), '#/product/B012345678', 'closing the cart leads back to the product');
  app.click('#close-cart');
  await app.until(() => screen() === 'product', 'the product again');
});

test('the settings window opens over what was on screen, shares one step between its tabs, and closes back to it', async t => {
  const privacy = await readFile(new URL('../public/privacy.html', import.meta.url), 'utf8');
  const app = await boot({ products: [{ id: 'B012345678', title: 'Lamp', price: 20 }] }, { fetch: async url => String(url).endsWith('privacy.html') ? new Response(privacy) : new Response('', { status: 404 }) });
  t.after(() => app.dom.window.close());
  const { w, q } = app;
  await app.navigate('/product/B012345678');
  const steps = w.history.length;
  app.click('#menu a[href="#/settings"]');
  await app.until(() => q('#window').open && q('.data-tools'), 'Your data');
  assert.equal(w.document.title, 'Your data — Bare');
  assert.equal(q('#detail h1').textContent, 'Lamp', 'the product is still behind it');
  app.click('#window nav a[href="#/privacy"]');
  await app.until(() => q('#window-body .policy') && /Last updated/.test(q('#window-body').textContent), 'the privacy text');
  assert.equal(q('#window-title').textContent, 'Privacy');
  assert.match(q('#window-body').textContent, /end-to-end/i);
  assert.equal(q('#window-body h2'), null, 'its headings sit under the window’s title');
  assert.ok(app.qa('#window-body h4').length >= 10, 'subheadings and detail topics demote to h4');
  assert.ok(app.qa('#window-body a').every(a => a.target === '_blank'), 'links open beside Bare');
  app.click('#window nav a[href="#/how"]');
  await app.until(() => q('#window-body .steps'), 'How it works');
  assert.equal(q('#window nav [aria-current="page"]').textContent, 'How it works');
  assert.equal(w.history.length, steps + 1, 'the tabs share one step');
  app.click('[data-action="close-window"]');
  await app.until(() => w.location.hash === '#/product/B012345678', 'back to the product');
  assert.equal(q('#window').open, false);
  assert.equal(w.document.title, 'Lamp — Bare');
  // Opened by its own address, it closes to the start page.
  const direct = await boot(null, { before: win => win.history.replaceState(null, '', '#/how') });
  t.after(() => direct.dom.window.close());
  await direct.until(() => direct.q('#window').open && direct.q('.steps'), 'How it works by its address');
  direct.click('[data-action="close-window"]');
  await direct.until(() => direct.w.location.hash === '#/', 'the start page');
  assert.equal(direct.w.document.activeElement, direct.q('#left'), 'focus lands on what is shown');
});

test('the last one of a product leaves the cart with an Undo that puts it back in its place', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  const less = app.q('.cart-item[data-id="B000000001"] [data-delta="-1"]');
  assert.equal(less.getAttribute('aria-label'), 'Decrease quantity of Item 1');
  less.click();
  assert.equal(less.getAttribute('aria-label'), 'Remove Item 1 from cart');
  less.click();
  assert.deepEqual(app.stored().cart.map(c => c.id), ['B000000002']);
  assert.equal(app.w.document.activeElement.dataset.id, 'B000000002', 'focus moves to the next line');
  assert.match(app.q('#toast').textContent, /Removed from your cart\.Undo/);
  app.click('#toast [data-action="undo"]');
  assert.deepEqual(app.stored().cart, [{ id: 'B000000001', quantity: 1 }, { id: 'B000000002', quantity: 1 }]);
  assert.deepEqual(app.qa('.cart-item').map(el => el.dataset.id), ['B000000001', 'B000000002']);
  assert.equal(app.q('#toast').classList.contains('visible'), false);
  assert.equal(app.w.document.activeElement.getAttribute('aria-label'), 'Increase quantity of Item 1', 'focus goes to the line that came back');
});

const bin = id => `#rows [data-action="remove-saved"][data-id="${id}"]`;
test('a saved row can be removed from All, with an Undo that puts it back in its lists and the cart', async t => {
  const start = { ...saved3(), lists: [{ id: 'saved', name: 'Saved for later', items: ['B000000003', 'B000000001'] }, { id: 'desk', name: 'Desk', items: ['B000000001', 'B000000002'] }] };
  const app = await boot(start); t.after(() => app.dom.window.close());
  const before = app.stored() ?? start, ids = () => app.qa('#rows .add-cart').map(b => b.dataset.id);
  assert.equal(app.q(bin('B000000002')).getAttribute('aria-label'), 'Remove <b>Item 2</b> from saved');
  app.click(bin('B000000001'));
  await app.until(() => ids().length === 2, 'the row to go');
  assert.equal(app.q('#dialog').open, false, 'no question first');
  assert.deepEqual(app.stored().products.map(p => p.id), ['B000000002', 'B000000003']);
  assert.deepEqual(app.stored().lists.map(l => l.items), [['B000000003'], ['B000000002']]);
  assert.deepEqual(app.stored().cart.map(c => c.id), ['B000000002']);
  assert.equal(app.w.document.activeElement, app.q(bin('B000000002')), 'focus moves to the next row');
  assert.match(app.q('#toast').textContent, /Removed from saved and your cart\.Undo/);
  app.click('#toast [data-action="undo"]');
  assert.deepEqual(ids(), ['B000000001', 'B000000002', 'B000000003']);
  assert.deepEqual(app.stored().products.map(p => p.id), before.products.map(p => p.id));
  assert.deepEqual(app.stored().lists.map(l => l.items), before.lists.map(l => l.items));
  assert.deepEqual(app.stored().cart, before.cart);
  assert.equal(app.w.document.activeElement, app.q(bin('B000000001')), 'focus goes to the row that came back');
});

test('in a list, the same button only takes the product off that list', async t => {
  const app = await boot({ ...saved3(), lists: [{ id: 'desk', name: 'Desk', items: ['B000000001', 'B000000002'] }] }); t.after(() => app.dom.window.close());
  await app.navigate('/lists/desk');
  assert.equal(app.q(bin('B000000002')).getAttribute('aria-label'), 'Remove <b>Item 2</b> from Desk');
  app.click(bin('B000000002'));
  await app.until(() => app.cards().length === 1, 'the row to go');
  assert.deepEqual(app.stored().lists[0].items, ['B000000001']);
  assert.equal(app.stored().products.length, 3, 'still saved');
  assert.equal(app.stored().cart.length, 2, 'still in the cart');
  assert.equal(app.w.document.activeElement, app.q(bin('B000000001')), 'focus moves to the row before it');
  assert.match(app.q('#toast').textContent, /Removed from Desk\.Undo/);
  await app.navigate('/'); // Undo works from elsewhere too
  app.click('#toast [data-action="undo"]');
  assert.deepEqual(app.stored().lists[0].items, ['B000000001', 'B000000002']);
});

test('side by side, removing the open product shows the one beside it, and results have no remove button', async t => {
  const bridge = { search: async ({ q }) => results([item(1), item(2)], { q }), product: async ({ asin }) => productDto({ asin, title: `Full ${asin}`, variants: null }) };
  const app = await boot(saved3(), { before: onDesktop, bridge }); t.after(() => app.dom.window.close());
  const shows = id => () => app.q('#detail h1')?.textContent === `Full ${id}`;
  await app.until(shows('B000000001'), 'the first product');
  app.click(bin('B000000001'));
  await app.until(shows('B000000002'), 'the next product');
  await app.navigate('/product/B000000003'); // chosen, so it is in the address
  await app.until(shows('B000000003'), 'the chosen product');
  app.click(bin('B000000003'));
  await app.until(() => app.w.location.hash === '#/product/B000000002' && shows('B000000002')(), 'the row beside it');
  assert.equal(app.w.document.activeElement, app.q(bin('B000000002')));
  app.click(bin('B000000002'));
  await app.until(() => !app.cards().length, 'an empty list');
  assert.equal(app.stored().products.length, 0);
  assert.equal(app.w.document.activeElement, app.q('#left'));
  app.click('#toast [data-action="undo"]');
  await app.until(shows('B000000001'), 'the first product again');
  assert.equal(app.cards().length, 3, 'all three removals were undone');
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === 2, 'results');
  assert.equal(app.q('[data-action="remove-saved"]'), null);
});

test('removing several saved rows: a double-click counts once, and one Undo brings them all back', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  const start = saved3(), ids = () => app.stored().products.map(p => p.id);
  const press = (id, detail) => app.q(bin(id)).dispatchEvent(new app.w.MouseEvent('click', { bubbles: true, cancelable: true, detail }));
  press('B000000001', 1); press('B000000002', 1); // both before forms.js has loaded
  await app.until(() => ids().length === 1, 'both to go');
  press('B000000003', 2); // the second click of a double-click, on the row that moved up
  await wait(15);
  assert.deepEqual(ids(), ['B000000003']);
  assert.match(app.q('#toast').textContent, /Removed 2 products\.Undo/);
  app.click('#toast [data-action="undo"]');
  assert.deepEqual(ids(), start.products.map(p => p.id));
  assert.deepEqual(app.stored().cart, start.cart);
  assert.deepEqual(app.stored().lists[0].items, start.lists[0].items);
  press('B000000003', 1); // a new removal starts over
  await app.until(() => ids().length === 2, 'one to go');
  assert.match(app.q('#toast').textContent, /Removed from saved\.Undo/);
});

test('a removal can be undone when device storage is unavailable', async t => {
  const app = await boot(saved3()); t.after(() => app.dom.window.close());
  app.w.Storage.prototype.setItem = () => { throw new Error('full'); };
  app.click(bin('B000000001'));
  await app.until(() => app.cards().length === 2, 'the row to go');
  assert.match(app.q('#toast').textContent, /Device storage is unavailable.*Undo/);
  app.click('#toast [data-action="undo"]');
  assert.equal(app.cards().length, 3);
});

test('side by side, removing the open row in the middle of the list shows the one after it', async t => {
  const products = [1, 2, 3, 4].map(n => ({ id: `B00000000${n}`, title: `Item ${n}`, price: n }));
  const app = await boot({ products, lists: [{ id: 'desk', name: 'Desk', items: products.map(p => p.id) }] }, { before: onDesktop, bridge: { product: async ({ asin }) => productDto({ asin, title: `Full ${asin}`, variants: null }) } });
  t.after(() => app.dom.window.close());
  const shows = id => () => app.q('#detail h1')?.textContent === `Full ${id}`;
  await app.navigate('/product/B000000002');
  await app.until(shows('B000000002'), 'the second product');
  app.click(bin('B000000002'));
  await app.until(shows('B000000003'), 'the one after it');
  await app.navigate('/lists/desk'); // no product in the address: the first one shows
  await app.until(shows('B000000001'), 'the first product of the list');
  app.click(bin('B000000001'));
  await app.until(shows('B000000003'), 'the next in the list');
  const marked = () => app.qa('#rows [aria-current]').map(a => a.hash);
  assert.deepEqual(marked(), ['#/product/B000000003'], 'its row is marked as open');
  app.click(bin('B000000003'));
  app.click(bin('B000000004'));
  await app.until(() => !app.cards().length, 'an empty list');
  assert.match(app.q('#rows').textContent, /Good things go here/);
  app.click('#toast [data-action="undo"]');
  await app.until(() => app.cards().length === 4, 'all four again');
  assert.deepEqual(marked().map(hash => `Full ${hash.slice(10)}`), [app.q('#detail h1').textContent], 'the open product is the one marked');
});

test('a removal asked for twice counts once, and Undo restores the cart of a product saved again meanwhile', async t => {
  const app = await boot({ ...saved3(), lists: [{ id: 'desk', name: 'Desk', items: ['B000000001', 'B000000002'] }] }); t.after(() => app.dom.window.close());
  await app.navigate('/lists/desk');
  app.click(bin('B000000001')); app.click(bin('B000000001')); // Enter twice, before forms.js has loaded
  await app.until(() => app.cards().length === 1, 'the row to go');
  assert.match(app.q('#toast').textContent, /Removed from Desk\.Undo/);
  await app.navigate('/');
  app.click(bin('B000000002'));
  await app.until(() => app.cards().length === 2, 'the row to go');
  await app.navigate('/product/B000000002');
  app.click('#detail [data-action="save"]');
  app.click('.list-choice[data-list="desk"]');
  assert.deepEqual(app.stored().cart.map(c => c.id), ['B000000001']);
  app.click('#toast [data-action="undo"]');
  assert.deepEqual(app.stored().cart, saved3().cart);
  assert.deepEqual(app.stored().products.filter(p => p.id === 'B000000002').length, 1);
});

test('the total says when an item has no saved price', async t => {
  const app = await boot({ products: [{ id: 'B000000001', title: 'Priced', price: 10 }, { id: 'B000000002', title: 'Not priced' }], cart: [{ id: 'B000000001', quantity: 2 }, { id: 'B000000002', quantity: 1 }] });
  t.after(() => app.dom.window.close());
  await app.navigate('/cart');
  assert.match(app.q('.summary-total').textContent, /Known total\$20\.00/);
  assert.match(app.q('.summary').textContent, /1 item has no saved price and isn’t in this total/);
});

test('going back to results that have gone stale refreshes them quietly', async t => {
  const clock = makeClock();
  let price = 10;
  const app = await boot(null, { now: clock.now, bridge: { search: async () => results([item(1, { price })]), product: async () => productDto() } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.until(() => app.cards().length === 1, 'cards');
  await app.navigate('/product/B000000001');
  clock.t += 5 * MINUTE;
  await app.navigate('/search?q=lamp');
  assert.equal(app.requests.filter(r => r.type === 'search').length, 1, 'still fresh');
  await app.navigate('/product/B000000001');
  clock.t += 11 * MINUTE;
  price = 8;
  await app.navigate('/search?q=lamp');
  await app.until(() => /\$8\.00/.test(app.q('#rows .price').textContent), 'the new price');
  assert.equal(app.requests.filter(r => r.type === 'search').length, 2);
});

test('a Back link never leaves Bare: it goes back only when the step behind is where it leads', async t => {
  const start = hash => boot({ products: [{ id: 'B012345678', title: 'Lamp', price: 20 }], cart: [{ id: 'B012345678', quantity: 1 }] }, { before: win => win.history.replaceState(null, '', hash) });
  // A product opened by its own address, then a search, then the browser's Back: nothing of Bare is behind it now.
  const app = await start('#/product/B012345678'); t.after(() => app.dom.window.close());
  await app.navigate('/search?q=lamp');
  app.w.history.back();
  await app.until(() => app.w.location.hash === '#/product/B012345678', 'the product');
  await wait(15);
  const steps = [];
  app.w.history.back = () => steps.push('back');
  app.click('#back');
  await app.until(() => app.w.location.hash === '#/search?q=lamp', 'the results');
  assert.deepEqual(steps, [], 'by going there, not back');
  // The same for a cart opened by its own address.
  const cart = await start('#/cart'); t.after(() => cart.dom.window.close());
  await cart.navigate('/product/B012345678');
  cart.w.history.back();
  await cart.until(() => cart.w.location.hash === '#/cart', 'the cart');
  await wait(15);
  cart.w.history.back = () => steps.push('back');
  assert.equal(cart.q('#close-cart').getAttribute('href'), '#/');
  cart.click('#close-cart');
  await cart.until(() => cart.w.location.hash === '#/', 'the list');
  assert.deepEqual(steps, []);
});

test('the open product follows changes to the saved copy: an edited note, and a removal', async t => {
  const app = await boot({ products: [{ id: 'B000000001', title: 'Item 1', price: 20, note: 'old note' }] }, { before: onDesktop, bridge: { product: async () => productDto({ variants: null }) } });
  t.after(() => app.dom.window.close());
  await app.until(() => app.q('#detail .bullets li'), 'the product beside the list');
  await app.openForm('[data-action="edit-product"]');
  app.fill('[name="note"]', 'new note');
  app.submit('#import-form');
  await app.until(() => /new note/.test(app.q('.user-note').textContent), 'the new note');
  // On a phone: remove it on its own page, then go back to that page.
  const phone = await boot({ products: [{ id: 'B000000001', title: 'Item 1', price: 20, note: 'old note' }] }, { bridge: { product: async () => productDto({ variants: null }) } });
  t.after(() => phone.dom.window.close());
  await phone.navigate('/product/B000000001');
  await phone.until(() => phone.q('#detail .bullets li'), 'the product');
  await phone.openForm('[data-action="delete-product"]', '[data-action="confirm-delete-product"]');
  phone.click('[data-action="confirm-delete-product"]');
  await phone.until(() => phone.w.location.hash === '#/', 'the list');
  phone.w.history.back();
  await phone.until(() => phone.w.location.hash === '#/product/B000000001', 'the page again');
  await wait(15);
  assert.equal(phone.q('.user-note'), null);
  assert.equal(phone.q('[data-action="delete-product"]'), null);
});

/** A search whose brands add up like Amazon's: each option's link carries the choices already made. */
const brandSearch = names => async ({ q, rh = '' }) => {
  const on = rh.replace('p_123:', '').split('|').filter(Boolean);
  const link = set => set.length ? `p_123:${set.join('|')}` : '';
  return results([item(1), item(2, { sponsored: true })], { q, filters: [{ title: 'Brands', key: 'p_123', multi: true, clear: null, options: names.map((label, i) => {
    const id = String(i + 1), selected = on.includes(id);
    return { label, selected, rh: link(selected ? on.filter(x => x !== id) : [...on, id]), q: null };
  }) }] });
};

test('filters chosen quickly one after another all apply', async t => {
  const answer = brandSearch(['Anker', 'Belkin', 'Casio']);
  const app = await boot(null, { before: onDesktop, bridge: { search: async payload => { await wait(60); return answer(payload); }, product: async ({ asin }) => productDto({ asin, variants: null }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.openFilters();
  for (const name of ['Anker', 'Belkin', 'Casio']) { app.click(`#pop [data-key="p_123:${name}"]`); await wait(15); }
  await app.until(() => decodeURIComponent(app.w.location.hash).endsWith('p_123:1|2|3'), 'all three');
  await app.until(() => app.qa('#pop .filter-option[aria-current="true"]').length === 3 && app.cards().length, 'all three marked');
  // One still waiting when the person leaves the search is dropped.
  app.click('#pop [data-key="p_123:Anker"]'); await wait(15);
  app.click('#pop [data-key="p_123:Belkin"]');
  const left = app.w.location.hash;
  await app.navigate('/');
  await app.navigate(left.slice(1));
  await app.until(() => app.cards().length && app.q('.applied'), 'results');
  await wait(120);
  assert.equal(app.w.location.hash, left);
  // Nor does it pull anyone back from a product or the settings window.
  for (const away of ['/product/B000000002', '/how']) {
    await app.navigate(`/search?q=lamp+for${away.slice(0, 4)}&rh=p_123:1`); // nothing of it cached yet
    await app.until(() => app.cards().length && app.q('.applied'), 'results');
    if (!app.q('#pop').classList.contains('show')) await app.openFilters();
    app.click('#pop .filter-option[aria-current="false"]'); await wait(15);
    app.click('#pop .filter-option[aria-current="true"]');
    await app.navigate(away);
    await wait(150);
    assert.equal(app.w.location.hash, `#${away}`);
  }
});

test('Show sponsored never brings back results of another search', async t => {
  const answer = brandSearch(['Anker']);
  const app = await boot(null, { before: onDesktop, bridge: { search: async payload => { if (payload.rh) throw new Error('verify'); return answer(payload); }, product: async ({ asin }) => productDto({ asin, variants: null }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.openFilters();
  app.click('#pop [data-key="p_123:Anker"]');
  await app.until(() => app.q('#rows .status.error'), 'the error');
  app.click('#pop [data-action="toggle-sponsored"]');
  assert.ok(app.q('#rows .status.error'), 'the error stays');
  assert.equal(app.cards().length, 0);
});

test('a change from another tab leaves an open cart link question alone', async t => {
  const state = core.normalizeState({ products: [{ id: 'B012345678', title: 'Lamp', price: 20 }], cart: [{ id: 'B012345678', quantity: 1 }] });
  const app = await boot(state); t.after(() => app.dom.window.close());
  await app.navigate(`/import?cart=${core.encodeCart(state.cart, state.products)}`);
  await app.until(() => app.q('#dialog').open && app.q('#incoming'), 'the question');
  const next = { ...state, products: [{ ...state.products[0], note: 'Changed' }] };
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify(next) }));
  await wait(15);
  assert.equal(app.q('#dialog').open, true);
  assert.match(app.w.location.hash, /^#\/import/);
});

test('typing in the Saved search keeps its place for the tab and a reload', async t => {
  const app = await boot(saved3(), { before: onDesktop }); t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000002');
  app.fill('#saved-q', 'item 1');
  assert.equal(app.q('[data-tab="saved"]').getAttribute('href'), '#/?q=item+1');
  assert.equal(JSON.parse(app.w.sessionStorage.getItem('bare-left-v1')).left, '#/?q=item+1');
  app.click('[data-tab="saved"]');
  await wait(15);
  assert.equal(app.q('#saved-q').value, 'item 1');
  assert.equal(app.cards().length, 1);
});

test('the first add to cart keeps the button that shows it, and adds the Edit and Remove links', async t => {
  const app = await boot(null, { before: onDesktop, bridge: { search: async ({ q }) => results([item(1)], { q }), product: async () => productDto() } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.until(() => app.q('#detail .bullets li'), 'the product');
  const button = app.q('#detail .add-main');
  assert.equal(app.q('#detail .mine'), null);
  button.click();
  assert.equal(app.q('#detail .add-main'), button, 'not redrawn while its check draws itself');
  assert.ok(button.classList.contains('done'));
  assert.equal(app.qa('#detail .mine button').length, 2);
});

test('a refresh keeps the photo being looked at without fading it again', async t => {
  const app = await boot({ products: [{ id: 'B000000001', title: 'Item 1', price: 20 }] }, { bridge: { product: async () => productDto({ variants: null }) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000001');
  await app.until(() => app.qa('.thumb-btn').length === 3, 'photos');
  app.click('.thumb-btn[data-index="2"]');
  await app.openForm('[data-action="edit-product"]');
  app.fill('[name="note"]', 'A note');
  app.submit('#import-form');
  await app.until(() => app.q('.user-note'), 'the note');
  assert.equal(app.q('.thumb-btn[aria-pressed="true"]').dataset.index, '2');
  assert.equal(app.qa('.thumb-btn[aria-pressed="true"]').length, 1);
  assert.match(app.q('#gallery-main img').src, /91BBBBBB22/);
});

test('in the filter panel, Clear keeps focus inside, and a filter opened in a new tab changes nothing here', async t => {
  const app = await boot(null, { before: onDesktop, bridge: { search: brandSearch(['Anker', 'Belkin']), product: async ({ asin }) => productDto({ asin, variants: null }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp&rh=p_123:1');
  await app.openFilters();
  const other = app.q('#pop [data-key="p_123:Belkin"]');
  const event = new app.w.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
  app.w.document.addEventListener('click', e => e.preventDefault(), { once: true }); // jsdom would follow it here
  other.dispatchEvent(event);
  assert.equal(other.getAttribute('aria-current'), 'false');
  app.q('#pop summary[data-key="p_123"]').focus();
  await app.navigate('/search?q=lamp&rh=p_123:1|2');
  await app.until(() => app.qa('#pop .filter-option[aria-current="true"]').length === 2, 'both');
  assert.equal(app.w.document.activeElement, app.q('#pop summary[data-key="p_123"]'), 'a section title keeps focus through new results');
  app.q('#pop [data-key="clear"]').focus();
  app.click('#pop [data-key="clear"]');
  await app.until(() => !app.q('#pop [data-key="clear"]') && app.cards().length, 'unfiltered results');
  assert.ok(app.q('#pop').contains(app.w.document.activeElement), 'focus stays in the panel');
});

test('typing a price and keyboard focus on a row both survive new data', async t => {
  const answer = brandSearch(['Anker']);
  const price = { title: 'Price', key: 'p_36', multi: false, clear: null, options: [] };
  const app = await boot(null, { before: onDesktop, bridge: { search: async payload => { await wait(60); const r = await answer(payload); return { ...r, filters: [...r.filters, price] }; }, product: async ({ asin }) => productDto({ asin, variants: null }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.openFilters();
  app.click('#pop [data-key="p_123:Anker"]'); await wait(15);
  app.fill('#pop [name="min"]', '25');
  await app.until(() => app.q('.applied'), 'the filtered results');
  assert.equal(app.q('#pop [name="min"]').value, '25');
  // Saved: opening a product whose saved price is old redraws its row.
  const shelf = await boot(saved3(), { before: onDesktop, bridge: { product: async ({ asin }) => productDto({ asin, price: 99, variants: null }) } });
  t.after(() => shelf.dom.window.close());
  await shelf.settle();
  const row = '.product-title[href="#/product/B000000002"]';
  shelf.q(row).focus();
  shelf.click(row);
  await shelf.until(() => /99/.test(shelf.q(row).closest('.product').textContent), 'the new price');
  assert.equal(shelf.w.document.activeElement, shelf.q(row));
  // A cart line redrawn with a new title keeps focus on the same button, not the one that takes away.
  const more = () => shelf.q('.cart-item[data-id="B000000001"] [data-delta="1"]'), before = more();
  before.focus();
  const next = shelf.stored();
  next.products.find(p => p.id === 'B000000001').title = 'Another name';
  shelf.w.dispatchEvent(new shelf.w.StorageEvent('storage', { key: core.STORAGE_KEY, newValue: JSON.stringify(next) }));
  assert.notEqual(more(), before, 'redrawn');
  assert.equal(shelf.w.document.activeElement, more());
});

test('removing a saved product beside search results leaves focus on the page', async t => {
  const app = await boot({ products: [{ id: 'B000000001', title: 'Item 1', price: 5 }] }, { before: onDesktop, bridge: { search: async ({ q }) => results([item(1), item(2)], { q }), product: async ({ asin }) => productDto({ asin, variants: null }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  await app.navigate('/search?q=lamp');
  await app.until(() => app.q('#detail .bullets li') && app.q('[data-action="delete-product"]'), 'the saved product');
  app.q('[data-action="delete-product"]').focus();
  await app.openForm('[data-action="delete-product"]', '[data-action="confirm-delete-product"]');
  app.q('[data-action="confirm-delete-product"]').focus();
  app.click('[data-action="confirm-delete-product"]');
  await wait(15);
  assert.equal(app.w.document.activeElement, app.q('#mid'));
});

test('the side panels fold to a rail, stay folded after a reload, and a new search opens the results again', async t => {
  const bridge = { search: async ({ q }) => results([item(1), item(2)], { q }), product: async ({ asin }) => productDto({ asin, variants: null }) };
  const app = await boot(saved3(), { before: onDesktop, bridge }); t.after(() => app.dom.window.close());
  const { w, q } = app, folded = name => w.document.body.classList.contains(name);
  await app.settle();
  app.click('.left .fold');
  assert.ok(folded('fold-left'));
  assert.equal(w.document.activeElement, q('.left .rail'), 'focus goes to the button that opens it again');
  app.click('.tray .fold');
  assert.ok(folded('fold-cart'));
  assert.equal(q('#rail-count').textContent, q('#cart-count').textContent);
  const again = await boot(saved3(), { before: win => { onDesktop(win); win.localStorage.setItem('bare-panels-v1', w.localStorage.getItem('bare-panels-v1')); }, bridge });
  t.after(() => again.dom.window.close());
  assert.ok(again.w.document.body.classList.contains('fold-left') && again.w.document.body.classList.contains('fold-cart'));
  app.click('.tray .rail');
  assert.equal(folded('fold-cart'), false);
  assert.equal(w.document.activeElement, q('.tray .fold'));
  await app.settle();
  await app.navigate('/search?q=lamp');
  assert.equal(folded('fold-left'), false, 'a new search shows its results');
  await app.until(() => app.cards().length === 2, 'results');
  app.click('.left .fold');
  await app.navigate('/product/B000000002');
  w.history.back();
  await app.until(() => w.location.hash === '#/search?q=lamp', 'back');
  await wait(15);
  assert.ok(folded('fold-left'), 'going back to the same search leaves it folded');
  // Reloaded on a product, going back to the search behind it leaves it folded too.
  const reloaded = await boot(saved3(), { before: win => { onDesktop(win); win.localStorage.setItem('bare-panels-v1', '["fold-left"]'); win.history.replaceState({ behind: '#/search?q=lamp' }, '', '#/product/B000000002'); }, bridge });
  t.after(() => reloaded.dom.window.close());
  await reloaded.settle();
  await reloaded.navigate('/search?q=lamp');
  assert.ok(reloaded.w.document.body.classList.contains('fold-left'));
  await reloaded.navigate('/search?q=desk');
  assert.equal(reloaded.w.document.body.classList.contains('fold-left'), false);
  // Broken storage never breaks the page.
  const odd = await boot(null, { before: win => win.localStorage.setItem('bare-panels-v1', '{"a":1}') }); t.after(() => odd.dom.window.close());
  assert.equal(odd.w.document.body.className.includes('fold'), false);
});

test('the product fills the window until Escape, "/" or leaving it', async t => {
  const app = await boot(saved3(), { before: onDesktop, bridge: { product: async ({ asin }) => productDto({ asin }) } }); t.after(() => app.dom.window.close());
  const { w, q } = app, full = () => w.document.body.classList.contains('full');
  await app.settle();
  await app.navigate('/product/B000000001');
  await app.until(() => q('#detail .bullets li'), 'the product');
  app.click('.full-toggle');
  assert.ok(full());
  assert.equal(w.document.activeElement, q('.full-exit'));
  await app.navigate('/product/B000000002');
  assert.ok(full(), 'another option of it stays in full screen');
  q('#dialog').open = true;
  app.key('.full-exit', 'Escape');
  assert.ok(full(), 'Escape closes what is on top first');
  q('#dialog').open = false;
  app.key('.full-exit', 'Escape');
  assert.equal(full(), false);
  assert.equal(w.document.activeElement, q('.full-toggle'));
  app.click('.full-toggle');
  q('.full-exit').dispatchEvent(new w.KeyboardEvent('keydown', { key: '/', ctrlKey: true, bubbles: true, cancelable: true }));
  assert.ok(full(), 'Ctrl+/ is not ours');
  app.key('.full-exit', '/');
  assert.equal(full(), false);
  assert.equal(w.document.activeElement, q('#search'));
  app.click('.full-toggle');
  await app.navigate('/');
  assert.equal(full(), false, 'a list is never in full screen');
  assert.equal(JSON.parse(w.localStorage.getItem('bare-panels-v1') ?? '[]').length, 0, 'full screen is not remembered');
});

test('About this item and Details fold, and stay folded on the next product', async t => {
  const app = await boot(saved3(), { bridge: { product: async ({ asin }) => productDto({ asin, variants: null }) } }); t.after(() => app.dom.window.close());
  const { q } = app, about = () => q('[data-fold="about"]'), specs = () => q('[data-fold="specs"]');
  await app.navigate('/product/B000000001');
  await app.until(() => q('.bullets li'), 'the product');
  assert.ok(about().open && specs().open);
  assert.deepEqual(app.qa('.block h2').map(h => h.textContent), ['About this item', 'Details']);
  about().open = false;
  await app.until(() => app.w.localStorage.getItem('bare-panels-v1') === '["fold-about"]', 'remembered');
  await app.navigate('/product/B000000002');
  await app.until(() => q('.bullets li'), 'the next one');
  assert.equal(about().open, false);
  assert.equal(specs().open, true);
});

test('Amazon\'s "Frequently returned" warning shows on the product, as plain text, and only when it was sent', async t => {
  const clean = returns => core.cleanProduct(productDto({ returns }), 'B000000001').returns;
  assert.equal(clean(undefined), null, 'older extensions send none');
  assert.equal(clean({ note: 'x' }), null);
  assert.deepEqual(clean({ title: ' Frequently  returned item ', note: 5 }), { title: 'Frequently returned item', note: null });
  const app = await boot(null, { bridge: { product: async ({ asin }) => productDto({ asin, variants: null, returns: asin === 'B000000001' ? { title: 'Frequently returned due to <b>poor fit</b>', note: 'Check the reviews.' } : null }) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000001');
  await app.until(() => app.q('.returns'), 'the warning');
  assert.equal(app.q('.returns').textContent, 'Frequently returned due to <b>poor fit</b>Check the reviews.');
  await app.navigate('/product/B000000002');
  await app.until(() => app.q('.bullets li'), 'the next product');
  assert.equal(app.q('.returns'), null);
});

test('pointing at a thumbnail with a mouse shows its photo, which stays; a finger has to tap', async t => {
  const app = await boot(null, { before: w => { w.matchMedia = query => ({ matches: query.includes('hover: hover'), addEventListener() {}, removeEventListener() {} }); }, bridge: { product: async ({ asin }) => productDto({ asin }) } });
  t.after(() => app.dom.window.close());
  await app.navigate('/product/B000000001');
  await app.until(() => app.qa('.thumb-btn').length === 3, 'photos');
  await wait(20); // zoom.js
  const point = (i, pointerType) => app.q(`.thumb-btn[data-index="${i}"] img`).dispatchEvent(Object.assign(new app.w.Event('pointerover', { bubbles: true }), { pointerType }));
  const shown = () => [app.q('.thumb-btn[aria-pressed="true"]').dataset.index, app.q('#gallery-main img').getAttribute('src').includes('91BBBBBB22')];
  point(2, 'touch');
  assert.deepEqual(shown(), ['0', false]);
  point(2, 'mouse');
  assert.deepEqual(shown(), ['2', true]);
  app.q('#detail').dispatchEvent(new app.w.Event('pointerleave'));
  assert.deepEqual(shown(), ['2', true]);
});

test('a photo that was slow to load never replaces one shown after it, and only photos that loaded are kept on a repaint', async t => {
  const ready = [];
  const app = await boot(null, { bridge: { product: async ({ asin }) => productDto({ asin }) } }); t.after(() => app.dom.window.close());
  const { q } = app, src = () => q('#gallery-main img').getAttribute('src');
  await app.navigate('/product/B000000003'); // known already, so it is drawn at once later
  await app.until(() => q('.bullets li'), 'the other product');
  await app.navigate('/product/B000000001');
  await app.until(() => app.qa('.thumb-btn').length === 3 && q('.variant-tile[data-preview]'), 'photos and tiles');
  app.w.Image = function () { return { decode: () => new Promise(done => ready.push(done)) }; };
  app.click('.thumb-btn[data-index="2"]');
  q('.variant-tile[data-preview]').dispatchEvent(new app.w.Event('pointerover', { bubbles: true }));
  const preview = src();
  ready.shift()();
  await wait(5);
  assert.equal(src(), preview, 'the option pointed at stays');
  // The same <img> moves on to the next product; the photo still loading for the old one must not land on it.
  Object.defineProperties(q('#gallery-main img'), { complete: { value: true }, naturalWidth: { value: 600 } });
  q('.variant-tile[data-preview]').dispatchEvent(new app.w.Event('pointerout', { bubbles: true }));
  app.click('.thumb-btn[data-index="0"]');
  ready.shift()?.();
  await wait(5);
  const kept = q('#gallery-main img');
  app.click('.thumb-btn[data-index="1"]');
  await app.navigate('/product/B000000003');
  await app.until(() => app.w.location.hash.endsWith('3') && q('.bullets li'), 'the next product');
  assert.equal(q('#gallery-main img'), kept, 'a loaded photo is kept');
  const now = src();
  ready.shift()();
  await wait(5);
  assert.equal(src(), now);
});

/** Types into the search box the way a person does: focused, with an input event. */
const typeSearch = (app, text) => { app.q('#search').focus(); app.fill('#search', text); };
const searches = app => app.requests.filter(r => r.type === 'search').map(r => r.payload);
const instantOn = w => w.localStorage.setItem(core.INSTANT_KEY, 'on');

test('instant search is off by default: a pause while typing asks Amazon for suggestions only', async t => {
  const app = await boot(null, { bridge: { search: async () => results([item(1)]), suggest: async ({ q }) => ({ q, suggestions: [] }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  typeSearch(app, 'desk lamp');
  await wait(700);
  assert.deepEqual(searches(app), []);
  assert.ok(app.requests.some(r => r.type === 'suggest'));
});

test('instant search loads what is typed after a pause, and Enter shows it without asking again', async t => {
  const app = await boot(null, { before: instantOn, bridge: { search: async ({ q }) => results([item(1)], { q }), suggest: async ({ q }) => ({ q, suggestions: [] }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  typeSearch(app, 'de');
  await wait(600);
  assert.deepEqual(searches(app), [], 'two letters are too few');
  typeSearch(app, 'desk');
  await wait(100);
  typeSearch(app, 'desk lamp');
  await app.until(() => searches(app).length === 1, 'the early search');
  assert.deepEqual(searches(app), [{ q: 'desk lamp', page: 1, sort: '', priority: 'low' }], 'only once typing paused, in the background slot');
  assert.equal(app.w.location.hash, '', 'nothing on screen moves before Enter');
  await wait(30);
  app.submit('#search-form');
  await app.until(() => app.cards().length === 1, 'results');
  assert.equal(searches(app).length, 1);
});

test('Enter while the early search is on its way waits for that one instead of asking twice', async t => {
  let answer;
  const app = await boot(null, { before: instantOn, bridge: { search: ({ q }) => new Promise(resolve => { answer = () => resolve(results([item(1)], { q })); }), suggest: async ({ q }) => ({ q, suggestions: [] }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  typeSearch(app, 'desk lamp');
  await app.until(() => answer, 'the early search');
  app.submit('#search-form');
  await wait(60);
  assert.equal(searches(app).length, 1);
  answer();
  await app.until(() => app.cards().length === 1, 'results');
  assert.equal(searches(app).length, 1);
});

test('instant search stops when Amazon asks for a check, and does nothing once the box is left', async t => {
  const app = await boot(null, { before: instantOn, bridge: { search: () => Promise.reject('verify'), suggest: async ({ q }) => ({ q, suggestions: [] }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  typeSearch(app, 'left behind');
  app.q('#search').blur();
  await wait(600);
  assert.equal(searches(app).length, 0, 'the box was left');
  typeSearch(app, 'desk lamp');
  await app.until(() => searches(app).length === 1, 'the early search');
  typeSearch(app, 'floor lamp');
  await wait(700);
  assert.equal(searches(app).length, 1, 'no more after a check');
  assert.equal(app.q('#rows .status.error'), null, 'and nothing is said about it');
});

test('instant search asks at most ten times a minute', async t => {
  const app = await boot(null); t.after(() => app.dom.window.close());
  instantOn(app.w);
  const asked = [];
  searchModule.createSearchExtras({ win: app.w, searchKey: p => p.q, ready: async () => true, inflight: new Map(), searchCache: core.createCache(30, 1000), epoch: () => 0, store: { get: async () => null }, here: () => null, current: () => null,
    fetchSearch: async p => { asked.push(p.q); return { items: [], hasNext: false }; } }, null, { pauseMs: 1 });
  for (let i = 0; i < 14; i++) { typeSearch(app, `lamp ${i}`); await wait(8); }
  assert.equal(asked.length, 10);
});

/** Instant search on its own, with a scripted Amazon: `answers` holds one { q, done, fail } per search sent. */
async function instantAlone(t, options) {
  const app = await boot(null); t.after(() => app.dom.window.close());
  instantOn(app.w);
  const answers = [], searchCache = core.createCache(30, 60000);
  const extras = searchModule.createSearchExtras({ win: app.w, searchKey: p => p.q, ready: async () => true, inflight: new Map(), searchCache, epoch: () => 0, store: { get: async () => null }, here: () => null, current: () => null,
    fetchSearch: p => new Promise((resolve, reject) => answers.push({ q: p.q, done: () => resolve({ items: [], hasNext: false }), fail: code => reject(Object.assign(new Error(code), { code })) })) }, null, { pauseMs: 5, ...options });
  return { app, answers, extras, searchCache, sent: () => answers.map(a => a.q) };
}

test('early searches go one at a time, and only the newest text waits', async t => {
  const { app, answers, sent } = await instantAlone(t);
  for (const q of ['desk', 'desk l', 'desk lamp']) { typeSearch(app, q); await wait(30); }
  assert.deepEqual(sent(), ['desk']);
  answers[0].done();
  await wait(30);
  assert.deepEqual(sent(), ['desk', 'desk lamp']);
});

test('text still being typed is not sent when the search before it ends', async t => {
  const { app, answers, sent } = await instantAlone(t, { pauseMs: 80 });
  typeSearch(app, 'desk'); await wait(130);
  typeSearch(app, 'desk l'); await wait(130);
  typeSearch(app, 'desk la');
  answers[0].done();
  await wait(20);
  assert.deepEqual(sent(), ['desk']);
  await wait(130);
  assert.deepEqual(sent(), ['desk', 'desk la']);
});

test('a busy early search is retried only while exactly that text is typed', async t => {
  const { app, answers, extras, sent } = await instantAlone(t, { pauseMs: 80 });
  typeSearch(app, 'desk lamp'); await wait(130);
  answers[0].fail('busy'); await wait(10);
  typeSearch(app, 'coffee');
  assert.equal(extras.nextTurn(), null, 'the old text is dropped at once, so product preloads need not wait');
  await wait(130);
  assert.deepEqual(sent(), ['desk lamp', 'coffee']);
  answers[1].fail('busy'); await wait(10);
  assert.ok(extras.nextTurn());
  await wait(10);
  assert.deepEqual(sent(), ['desk lamp', 'coffee', 'coffee']);
});

test('early searches answered from the cache do not count toward the limit', async t => {
  const { app, searchCache, sent } = await instantAlone(t, { perMinute: 1 });
  for (const q of ['lamp one', 'lamp two']) { searchCache.set(q, { items: [], hasNext: false }); typeSearch(app, q); await wait(30); }
  typeSearch(app, 'lamp three'); await wait(30);
  assert.deepEqual(sent(), ['lamp three']);
});

test('a suggestion rested on, by arrow key or pointer, loads early; one that opens under a still pointer does not', async t => {
  const app = await boot(null, { before: instantOn, bridge: { search: async ({ q }) => results([item(1)], { q }), suggest: async ({ q }) => ({ q, suggestions: [`${q} led`, `${q} shade`] }) } });
  t.after(() => app.dom.window.close());
  await app.settle();
  typeSearch(app, 'lamp');
  await app.until(() => app.q('#suggest-1') && searches(app).length === 1, 'suggestions and the typed search');
  app.q('#suggest-1').dispatchEvent(new app.w.Event('pointerover', { bubbles: true }));
  await wait(250);
  assert.deepEqual(searches(app).map(s => s.q), ['lamp']);
  app.q('#search').dispatchEvent(new app.w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  await app.until(() => searches(app).length === 2, 'the highlighted suggestion');
  app.q('#suggest-1').dispatchEvent(new app.w.Event('pointermove', { bubbles: true }));
  await app.until(() => searches(app).length === 3, 'the suggestion pointed at');
  assert.deepEqual(searches(app).map(s => [s.q, s.priority]), [['lamp', 'low'], ['lamp led', 'low'], ['lamp shade', 'low']]);
  await wait(30);
  app.click('#suggest-1');
  await app.until(() => app.cards().length === 1, 'results');
  assert.equal(searches(app).length, 3, 'choosing it asks nothing more');
});

test('background product preloads leave the slot free while someone types, and only then', async t => {
  const { app, extras } = await instantAlone(t, { pauseMs: 5000, holdMs: 60 });
  assert.equal(extras.busy(), false);
  typeSearch(app, 'desk');
  assert.equal(extras.busy(), true);
  await wait(90);
  assert.equal(extras.busy(), false, 'typing ended');
  app.w.localStorage.removeItem(core.INSTANT_KEY);
  typeSearch(app, 'desk l');
  assert.equal(extras.busy(), false, 'Instant search is off');
});

test('the Instant search switch says what Amazon sees, and is remembered on this device', async t => {
  const app = await boot(null); t.after(() => app.dom.window.close());
  await app.navigate('/settings');
  await app.until(() => app.q('[data-action="data:instant"]'), 'the switch');
  const on = () => app.q('[data-action="data:instant"]').getAttribute('aria-checked');
  assert.equal(on(), 'false');
  assert.match(app.q('#instant-note').textContent, /typed or pointed at but never sent, linked to your Amazon session/);
  app.click('[data-action="data:instant"]');
  assert.equal(on(), 'true');
  assert.equal(app.w.localStorage.getItem(core.INSTANT_KEY), 'on');
  app.click('[data-action="data:instant"]');
  assert.equal(on(), 'false');
  assert.equal(app.w.localStorage.getItem(core.INSTANT_KEY), null);
});
