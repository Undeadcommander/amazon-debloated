import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM, VirtualConsole } from 'jsdom';

const script = await readFile(new URL('../extension/amazon.js', import.meta.url), 'utf8');
const origin = 'https://www.amazon.com';
const cart = `${origin}/gp/cart/view.html`;
const add = `${origin}/cart/add-to-cart/ref=dp_start-bbf_1_glance`;
const notebook = 'B00MNV8E0C';
const charger = 'B0787D6SGQ';
const unrelated = 'B012345678';

const job = (...items) => ({ items: items.map(([id, quantity]) => ({ id, quantity })) });
const row = ([id, quantity]) => `<div data-itemtype="active" data-asin="${id}" data-quantity="${quantity}"></div>`;
const cartPage = (...rows) => rows.length ?
  `<form id="activeCartViewForm"><div id="sc-active-cart">${rows.map(row).join('')}</div></form>` :
  '<div id="sc-empty-cart">Your Amazon Cart is empty</div>';
const listing = (id, { action = `${add}?tag=not-bare-20`, quantities = [1, 2, 3], actual = id, submitter = 'submit.add-to-cart' } = {}) => `
  <form method="post" action="/gp/product/handle-buy-box">
    <input type="hidden" name="anti-csrftoken-a2z" value="csrf1">
    <input type="hidden" name="anti-csrftoken-a2z" value="csrf2">
    <input type="hidden" name="items[0.base][asin]" value="${id}">
    <input type="hidden" name="ASIN" value="${actual}">
    <input type="hidden" name="offerListingID" value="amazon-native-offer">
    <input type="hidden" name="items[0.base][offerListingId]" value="amazon-native-offer">
    <input type="hidden" name="items[0.base][quantity]" value="1">
    <input type="hidden" name="tag" value="not-bare-20">
    <input type="hidden" name="linkCode" value="ll1">
    <input type="hidden" name="referrer" value="https://www.amazon.com/?tag=not-bare-20">
    <input type="hidden" name="isBuyNow" value="1">
    <select id="quantity" name="quantity">${quantities.map(value => `<option>${value}</option>`).join('')}</select>
    <input type="submit" name="submit.buy-now" value="Buy Now">
    <input type="submit" id="add-to-cart-button" name="${submitter}" value="Add to Cart" formaction="${action}">
  </form>`;

const page = (html, url) => ({ url, ok: true, text: async () => html });

async function boot(t, { value, url = cart, html = '<main>Amazon cart</main>', fetchMock, lock, stored = {} } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error));
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', virtualConsole });
  t.after(() => dom.window.close());
  const { window } = dom;
  for (const [key, item] of Object.entries(stored)) window.localStorage.setItem(key, item);
  const calls = [];
  const messages = [];
  window.chrome = { runtime: { async sendMessage(message) { messages.push({ ...message }); return value; } } };
  if (lock) Object.defineProperty(window.navigator, 'locks', { value: { request: lock } });
  window.fetch = async (url, options) => {
    calls.push({ url, ...options });
    if (!fetchMock) throw new Error('Unmocked fetch');
    return fetchMock(url, options);
  };
  await window.eval(script);
  const panel = window.document.querySelector('#bare-cart-transfer');
  return { panel, status: panel?.querySelector('[role="status"]').textContent, calls, messages, errors };
}

test('claims once and takes no action when there is no job', async t => {
  const result = await boot(t, { url: `${origin}/cart` });
  assert.deepEqual(result.messages, [{ type: 'bare-cart:claim' }]);
  assert.deepEqual(result.calls, []);
  assert.equal(result.panel, null);
});

test('does not claim on a non-cart URL', async t => {
  const result = await boot(t, { url: `${origin}/gp/checkout`, value: job([notebook, 2]) });
  assert.deepEqual(result.messages, []);
  assert.deepEqual(result.calls, []);
  assert.equal(result.panel, null);
});

test('posts native quantities once, preserves existing cart quantities, and refreshes only after verification', async t => {
  let reads = 0;
  const locks = [];
  const result = await boot(t, {
    value: job([notebook, 2], [charger, 3]),
    lock: async (name, options, callback) => { locks.push([name, JSON.stringify(options)]); return callback({ name }); },
    fetchMock(url, options) {
      if (url === cart) {
        return page(reads++ ? cartPage([notebook, 1], [notebook, 4], [unrelated, 7], [charger, 3]) :
          cartPage([notebook, 3], [unrelated, 7]), url);
      }
      if (options.method === 'POST') return { ok: true };
      if (url === `${origin}/dp/${notebook}`) return page(listing(notebook), url);
      if (url === `${origin}/dp/${charger}`) return page(listing(charger), url);
      throw new Error('Unexpected request');
    },
  });
  assert.deepEqual(result.messages, [{ type: 'bare-cart:claim' }]);
  assert.deepEqual(locks, [['bare-amazon-cart-transfer', '{"ifAvailable":true}']]);
  assert.deepEqual(result.calls.map(call => call.url), [cart, `${origin}/dp/${notebook}`, `${origin}/dp/${charger}`, add, add, cart]);
  for (const call of result.calls) {
    assert.equal(call.mode, 'same-origin');
    assert.equal(call.credentials, 'same-origin');
    assert.equal(call.referrerPolicy, 'no-referrer');
    assert.equal(call.cache, 'no-store');
    assert.equal(call.signal.aborted, false);
    assert.equal(call.redirect, call.method === 'POST' ? 'manual' : 'error');
  }
  const posts = result.calls.filter(call => call.method === 'POST');
  for (const [index, id] of [notebook, charger].entries()) {
    const { body } = posts[index];
    assert.equal(body.get('ASIN'), id);
    assert.equal(body.get('items[0.base][asin]'), id);
    assert.equal(body.get('offerListingID'), 'amazon-native-offer');
    assert.deepEqual(body.getAll('anti-csrftoken-a2z'), ['csrf1', 'csrf2']);
    assert.equal(body.get('submit.add-to-cart'), 'Add to Cart');
    assert.deepEqual(body.getAll('quantity'), [String(index + 2)]);
    assert.deepEqual(body.getAll('items[0.base][quantity]'), [String(index + 2)]);
    assert.equal(body.has('isBuyNow'), false);
    assert.equal(body.has('submit.buy-now'), false);
    assert.doesNotMatch(body.toString(), /not-bare|linkCode|referrer/);
  }
  assert.match(result.status, /all requested quantities verified/i);
  assert.equal(result.panel.querySelector('li'), null);
  assert.ok(result.errors.some(error => /navigation/i.test(error.message)));
});

test('continues past a quantity cap and reports only the quantities not verified', async t => {
  let reads = 0;
  const result = await boot(t, {
    value: job([notebook, 3], [charger, 3]),
    fetchMock(url, options) {
      if (url === cart) return page(reads++ ? cartPage([charger, 5]) : cartPage([charger, 4]), url);
      if (options.method === 'POST') return { ok: true };
      if (url.endsWith(notebook)) return page(listing(notebook, { quantities: [1, 2] }), url);
      return page(listing(charger), url);
    },
  });
  const posts = result.calls.filter(call => call.method === 'POST');
  assert.deepEqual(posts.map(call => call.body.get('ASIN')), [charger]);
  assert.match(result.status, /couldn’t confirm every requested quantity/i);
  const items = [...result.panel.querySelectorAll('li')];
  assert.match(items[0].textContent, new RegExp(`3 × ${notebook}.*did not offer a quantity of 3`));
  assert.match(items[1].textContent, new RegExp(`2 × ${charger}.*did not show the full requested increase`));
  assert.deepEqual([...result.panel.querySelectorAll('a')].map(link => link.href),
    [`${origin}/dp/${notebook}`, `${origin}/dp/${charger}`, cart]);
  assert.deepEqual(result.errors, []);
});

test('rejects non-cart endpoints and mismatched or buy-now forms without posting', async t => {
  for (const [name, fields, reason = /unexpected/i] of [
    ['third-party action', { action: 'https://example.com/cart/add-to-cart' }],
    ['wrong Amazon endpoint', { action: '/gp/product/handle-buy-box' }],
    ['wrong ASIN', { actual: unrelated }],
    ['buy-now submitter', { submitter: 'submit.buy-now' }, /standard Add to Cart form/i],
  ]) {
    await t.test(name, async subtest => {
      const result = await boot(subtest, { value: job([notebook, 2]), fetchMock: url =>
        page(url === cart ? cartPage() : listing(notebook, fields), url) });
      assert.equal(result.calls.filter(call => call.method === 'POST').length, 0);
      assert.match(result.panel.querySelector('li').textContent, reason);
      assert.deepEqual(result.errors, []);
    });
  }
});

test('reads the baseline from the freshly loaded cart page and skips unrelated lines it cannot read', async t => {
  const odd = '<div data-itemtype="active" data-asin="GIFTCARD" data-quantity=""></div>' +
    `<div data-itemtype="active" data-asin="${unrelated}"></div>`;
  const result = await boot(t, {
    value: job([notebook, 1]),
    html: `<form id="activeCartViewForm"><div id="sc-active-cart">${row([notebook, 1])}${odd}</div></form>`,
    lock: async (name, options, callback) => callback({ name }),
    fetchMock(url, options) {
      if (url === cart) return page(`<div id="sc-active-cart">${row([notebook, 2])}${odd}</div>`, url);
      if (options.method === 'POST') return { ok: true };
      return page(listing(notebook), url);
    },
  });
  assert.deepEqual(result.calls.map(call => call.url), [`${origin}/dp/${notebook}`, add, cart]);
  assert.match(result.status, /all requested quantities verified/i);
});

test('re-reads the cart instead of trusting the loaded page after waiting for another transfer', async t => {
  let reads = 0;
  const result = await boot(t, {
    value: job([notebook, 1]),
    html: `<div id="sc-active-cart">${row([notebook, 1])}</div>`,
    lock: async (name, options, callback) => callback(options.ifAvailable ? null : { name }),
    fetchMock(url, options) {
      if (url === cart) return page(`<div id="sc-active-cart">${row([notebook, reads++ ? 3 : 2])}</div>`, url);
      if (options.method === 'POST') return { ok: true };
      return page(listing(notebook), url);
    },
  });
  assert.deepEqual(result.calls.map(call => call.url), [cart, `${origin}/dp/${notebook}`, add, cart]);
  assert.match(result.status, /all requested quantities verified/i);
});

test('finishes without a false error when the lock request fails after starting the transfer (Firefox)', async t => {
  let reads = 0;
  const result = await boot(t, {
    value: job([notebook, 1]),
    // Firefox's page-owned lock manager can't read a content-script promise and rejects at once.
    lock: async (name, options, callback) => { callback({ name }); throw new Error('Permission denied to access property "then"'); },
    fetchMock(url, options) {
      if (url === cart) return page(cartPage([notebook, reads++ ? 2 : 1]), url);
      if (options.method === 'POST') return { ok: true };
      return page(listing(notebook), url);
    },
  });
  assert.match(result.status, /all requested quantities verified/i);
  assert.equal(result.panel.querySelector('li'), null);
});

test('stops requesting listings and posting once Amazon starts asking for verification', async t => {
  const ids = ['B000000001', 'B000000002', 'B000000003', 'B000000004', 'B000000005', 'B000000006'];
  const result = await boot(t, {
    value: job(...ids.map(id => [id, 1])),
    async fetchMock(url, options) {
      if (url === cart) return page(cartPage(), url);
      if (options.method === 'POST') return { ok: true };
      if (url.endsWith(ids[0])) return { url, ok: false, status: 503 };
      await new Promise(resolve => setTimeout(resolve, 10));
      return page(listing(url.slice(-10)), url);
    },
  });
  const listings = result.calls.filter(call => call.url.includes('/dp/'));
  assert.ok(listings.length <= 3, `fetched ${listings.length} listings after the block`);
  assert.equal(result.calls.filter(call => call.method === 'POST').length, 0);
  const rows = [...result.panel.querySelectorAll('li')].map(li => li.textContent);
  assert.equal(rows.length, ids.length);
  assert.match(rows[0], /HTTP 503/);
  assert.ok(rows.slice(1).every(text => /not submitted.*verification/i.test(text)));
});

test('re-reads the cart when another tab finished a transfer after this cart page loaded', async t => {
  const result = await boot(t, {
    value: job([notebook, 1]),
    html: `<div id="sc-active-cart">${row([notebook, 1])}</div>`,
    stored: { 'bare-cart-transfer-done': String(Date.now() + 60_000) },
    lock: async (name, options, callback) => callback({ name }),
    fetchMock(url, options) {
      if (url === cart) return page(`<div id="sc-active-cart">${row([notebook, 2])}</div>`, url);
      if (options.method === 'POST') return { ok: true };
      return page(listing(notebook), url);
    },
  });
  // The loaded page said 1, but the cart already held 2; with a POST that added nothing, a stale baseline would
  // have reported success.
  assert.deepEqual(result.calls.map(call => call.url), [cart, `${origin}/dp/${notebook}`, add, cart]);
  assert.match(result.status, /couldn’t confirm every requested quantity/i);
});

test('runs the transfer once even if the lock callback is called again', async t => {
  let reads = 0;
  const result = await boot(t, {
    value: job([notebook, 1]),
    lock: async (name, options, callback) => { const first = callback({ name }); callback({ name }); return first; },
    fetchMock(url, options) {
      if (url === cart) return page(reads++ ? cartPage([notebook, 1]) : cartPage(), url);
      if (options.method === 'POST') return { ok: true };
      return page(listing(notebook), url);
    },
  });
  assert.equal(result.calls.filter(call => call.method === 'POST').length, 1);
});

test('treats Amazon\'s "continue shopping" interstitial as a block and stops', async t => {
  const result = await boot(t, {
    value: job(['B000000001', 1], ['B000000002', 1], ['B000000003', 1], ['B000000004', 1]),
    async fetchMock(url, options) {
      if (url === cart) return page(cartPage(), url);
      if (options.method === 'POST') return { ok: true };
      if (url.endsWith('B000000001')) return page('<form method="get" action="/errors/validateCaptcha"><button>Continue shopping</button></form>', url);
      await new Promise(resolve => setTimeout(resolve, 10));
      return page(listing(url.slice(-10)), url);
    },
  });
  assert.equal(result.calls.filter(call => call.method === 'POST').length, 0);
  assert.match(result.panel.querySelector('li').textContent, /verification/i);
});

test('names what Amazon did when the cart cannot be read', async t => {
  const result = await boot(t, { value: job([notebook, 2]), fetchMock: url => ({ url, ok: false, status: 503 }) });
  assert.deepEqual(result.calls.map(call => call.url), [cart]);
  assert.match(result.status, /HTTP 503.*nothing was submitted/i);
});

test('does not post when Amazon sign-in prevents reading the baseline', async t => {
  const result = await boot(t, { value: job([notebook, 2]), fetchMock: url =>
    page('<input id="ap_email">', url) });
  assert.deepEqual(result.calls.map(call => call.url), [cart]);
  assert.match(result.status, /nothing was submitted.*sign-in/i);
  assert.deepEqual(result.errors, []);
});

test('does not retry an ambiguous POST or declare success when sign-in prevents verification', async t => {
  let reads = 0;
  const result = await boot(t, {
    value: job([notebook, 2]),
    fetchMock(url, options) {
      if (url === cart) return reads++ ? page('<input id="ap_email">', `${origin}/ap/signin`) : page(cartPage(), url);
      if (options.method === 'POST') throw new Error('Timeout');
      return page(listing(notebook), url);
    },
  });
  assert.deepEqual(result.calls.map(call => call.url), [cart, `${origin}/dp/${notebook}`, add, cart]);
  assert.match(result.status, /couldn’t verify.*review your cart before adding manually/i);
  assert.match(result.panel.querySelector('li').textContent, /result of the add request is unknown/i);
  assert.deepEqual(result.errors, []);
});

test('prepares up to three items in parallel while keeping POSTs strictly sequential', async t => {
  const ids = ['B000000001', 'B000000002', 'B000000003', 'B000000004', 'B000000005'];
  let activeGets = 0, maxGets = 0, activePosts = 0, maxPosts = 0, reads = 0;
  const postOrder = [];
  const result = await boot(t, {
    value: job(...ids.map(id => [id, 1])),
    async fetchMock(url, options) {
      if (url === cart) return page(reads++ ? cartPage(...ids.map(id => [id, 1])) : cartPage(), url);
      if (options.method === 'POST') {
        activePosts++;
        maxPosts = Math.max(maxPosts, activePosts);
        postOrder.push(options.body.get('ASIN'));
        await new Promise(resolve => setTimeout(resolve, 10));
        activePosts--;
        return { ok: true };
      }
      activeGets++;
      maxGets = Math.max(maxGets, activeGets);
      await new Promise(resolve => setTimeout(resolve, 25));
      activeGets--;
      const id = url.slice(-10);
      return page(listing(id), url);
    },
  });
  assert.equal(maxGets, 3, 'prepareItem should run up to 3 listings concurrently');
  assert.equal(maxPosts, 1, 'add-to-cart POSTs must stay strictly sequential');
  assert.deepEqual(postOrder, ids, 'POSTs preserve original cart item order');
  assert.match(result.status, /all requested quantities verified/i);
});

test('Subscribe & Save guard picks one-time Add to Cart and rejects Subscribe & Save-only forms', async t => {
  // Page with both an SNS accordion button and a one-time button uses the one-time form only.
  let reads = 0;
  const mixedHtml = `<div id="snsAccordionRowMiddle">${listing(notebook, { action: '/cart/add-to-cart' })}</div>
    <div id="desktop_qualifiedBuyBox">${listing(notebook)}</div>`;
  const mixed = await boot(t, {
    value: job([notebook, 2]),
    fetchMock(url, options) {
      if (url === cart) return page(reads++ ? cartPage([notebook, 2]) : cartPage(), url);
      if (options.method === 'POST') return { ok: true };
      return page(mixedHtml, url);
    },
  });
  assert.equal(mixed.calls.filter(c => c.method === 'POST').length, 1);
  assert.match(mixed.status, /all requested quantities verified/i);

  // SNS-only container is rejected without posting.
  const snsContainer = `<div id="snsAccordionRowMiddle">${listing(notebook)}</div>`;
  const rejected1 = await boot(t, {
    value: job([notebook, 2]),
    fetchMock: url => page(url === cart ? cartPage() : snsContainer, url),
  });
  assert.equal(rejected1.calls.filter(c => c.method === 'POST').length, 0);
  assert.match(rejected1.panel.querySelector('li').textContent, /Subscribe & Save/i);

  // Form with deliveryOption=sns is rejected without posting.
  const snsField = listing(notebook).replace('</form>', '<input type="hidden" name="deliveryOption" value="sns"></form>');
  const rejected2 = await boot(t, {
    value: job([notebook, 2]),
    fetchMock: url => page(url === cart ? cartPage() : snsField, url),
  });
  assert.equal(rejected2.calls.filter(c => c.method === 'POST').length, 0);
  assert.match(rejected2.panel.querySelector('li').textContent, /Subscribe & Save/i);
});

test('prepareItem stops streaming product HTML early once the Add to Cart form closes', async t => {
  let reads = 0, cancelled = false, chunksRead = 0;
  const full = listing(notebook) + '<!-- trailing page -->'.repeat(5000);
  const bytes = new TextEncoder().encode(full);
  const chunkSize = 16384;
  const result = await boot(t, {
    value: job([notebook, 2]),
    fetchMock(url, options) {
      if (url === cart) return page(reads++ ? cartPage([notebook, 2]) : cartPage(), url);
      if (options.method === 'POST') return { ok: true };
      let pos = 0;
      return {
        url,
        ok: true,
        body: {
          getReader: () => ({
            async read() {
              if (pos >= bytes.length) return { done: true, value: undefined };
              chunksRead++;
              const slice = bytes.slice(pos, pos + chunkSize);
              pos += chunkSize;
              return { done: false, value: slice };
            },
            async cancel() { cancelled = true; },
          }),
        },
      };
    },
  });
  assert.equal(cancelled, true, 'prepareItem stream should cancel after </form> + margin');
  assert.ok(chunksRead < Math.ceil(bytes.length / chunkSize));
  assert.match(result.status, /all requested quantities verified/i);
});

test('prepareItem stream cutoff skips an earlier Subscribe & Save form and reaches a later one-time form', async t => {
  let reads = 0;
  const full = `<div id="snsAccordionRowMiddle">${listing(notebook)}</div>` +
    '<!-- filler between accordions -->'.repeat(2000) +
    `<div id="desktop_qualifiedBuyBox">${listing(notebook)}</div>` +
    '<!-- trailing page -->'.repeat(3000);
  const bytes = new TextEncoder().encode(full);
  const result = await boot(t, {
    value: job([notebook, 2]),
    fetchMock(url, options) {
      if (url === cart) return page(reads++ ? cartPage([notebook, 2]) : cartPage(), url);
      if (options.method === 'POST') return { ok: true };
      let pos = 0;
      return {
        url,
        ok: true,
        body: {
          getReader: () => ({
            async read() {
              if (pos >= bytes.length) return { done: true, value: undefined };
              const slice = bytes.slice(pos, pos + 16384);
              pos += 16384;
              return { done: false, value: slice };
            },
            async cancel() {},
          }),
        },
      };
    },
  });
  assert.equal(result.calls.filter(c => c.method === 'POST').length, 1);
  assert.match(result.status, /all requested quantities verified/i);
});
