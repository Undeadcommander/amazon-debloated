import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const worker = await readFile(new URL('../extension/worker.js', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
const EXTENSION_ID = 'bare-bridge-test';
const bare = { id: EXTENSION_ID, url: 'https://bare-shop.pages.dev/#/cart', frameId: 0, tab: { id: 3 } };
const amazon = { id: EXTENSION_ID, url: 'https://www.amazon.com/gp/cart/view.html', tab: { id: 7 }, frameId: 0 };
const items = [{ id: 'B012345678', quantity: 2 }, { id: 'B087654321', quantity: 3 }];
const request = (type, payload = {}) => ({ type: 'bare:request', request: { type, payload } });
const claim = { type: 'bare-cart:claim' };

function launchWorker({ data, fetch: fetchImpl, permissions, session, manifest: reported = manifest } = {}) {
  const listeners = {};
  const on = key => ({ addListener: callback => { listeners[key] = callback; } });
  const storage = session ?? {};
  const tabs = [];
  const calls = [];
  const context = { URL, URLSearchParams, AbortSignal, setTimeout, Promise, JSON, Date, Math, Number, Array, Set, Map, Error, RegExp, Object,
    fetch: fetchImpl ?? (async () => { throw new Error('offline'); }),
    chrome: {
      runtime: { id: EXTENSION_ID, onMessage: on('internal'), getManifest: () => reported },
      ...(permissions ? { permissions } : {}),
      storage: { session: {
        async get(key) { return { [key]: storage[key] }; },
        async set(values) { Object.assign(storage, structuredClone(values)); },
        async remove(key) { delete storage[key]; },
      } },
      tabs: {
        onRemoved: on('removed'),
        async create({ url }) { tabs.push(url); return { id: 7 }; },
        async update(id, { url }) {
          assert.equal(id, 7);
          assert.ok(storage['bare-cart:7'], 'The job must be ready before Amazon loads');
          tabs.push(url);
        },
        async remove() {},
      },
    } };
  // Firefox-style background: parsing happens in-process through BareData.
  if (data) context.BareData = { async fetchAndParse(kind, params) { calls.push([kind, params]); return data(kind, params); } };
  context.globalThis = context;
  runInNewContext(worker, context);
  const send = (message, sender) => new Promise(resolve => {
    if (!listeners.internal(message, sender, reply => resolve(structuredClone(reply)))) resolve(undefined);
  });
  return { send, tabs, calls, storage, close: () => listeners.removed(7) };
}

test('only the opened Amazon cart can claim the quantities and it can claim them once', async () => {
  const helper = launchWorker();
  assert.deepEqual(await helper.send(request('cart:open', { items }), bare), { ok: true, data: { opened: true } });
  assert.deepEqual(helper.tabs, ['about:blank', amazon.url]);
  assert.equal(await helper.send(claim, { ...amazon, tab: { id: 8 } }), null);
  assert.equal(await helper.send(claim, { ...amazon, url: 'https://www.amazon.com/cart/add-to-cart' }), undefined);
  assert.equal(await helper.send(claim, { ...amazon, id: 'another-extension' }), undefined);
  const replies = await Promise.all([helper.send(claim, amazon), helper.send(claim, amazon)]);
  assert.deepEqual(replies.filter(Boolean), [{ items }]);
  assert.equal(await helper.send(claim, amazon), null);
  await helper.send(request('cart:open', { items }), bare);
  helper.close();
  assert.equal(await helper.send(claim, amazon), null);
});

test('the worker answers only top-level Bare pages listed in the manifest bridge script', async () => {
  const helper = launchWorker();
  for (const sender of [
    { ...bare, url: 'https://another.example/amazon-debloated/' },
    { ...bare, url: 'https://undeadcommander.github.io/amazon-debloated/' },
    { ...bare, url: 'http://127.0.0.1:3000/' },
    { ...bare, url: 'https://preview-branch.bare-shop.pages.dev/' },
    { ...bare, url: 'https://bare-shop.pages.dev.evil.example/' },
    { ...bare, url: 'http://bare-shop.pages.dev/' },
    { ...bare, origin: 'https://another.example' },
    { ...bare, frameId: 1 },
    { ...bare, id: 'another-extension' },
    { ...bare, tab: undefined },
  ]) assert.equal(await helper.send(request('ping'), sender), undefined);
  assert.deepEqual(await helper.send(request('ping'), bare), { ok: true, data: { ready: true, version: manifest.version } });
  assert.deepEqual(await helper.send(request('ping'), { ...bare, url: 'https://bare-shop.pages.dev/#/search?q=lamp' }), { ok: true, data: { ready: true, version: manifest.version } });
  for (const bad of [[], [{ id: 'sample-1', quantity: 1 }], [{ id: 'B012345678', quantity: 0 }], [items[0], items[0]]]) {
    assert.deepEqual(await helper.send(request('cart:open', { items: bad }), bare), { ok: false, error: 'bad-request' });
  }
  assert.deepEqual(helper.tabs, []);
  assert.ok(!manifest.content_scripts.flatMap(script => script.matches).some(match => /localhost|127\.0\.0\.1/.test(match)),
    'Production manifest must not let local servers drive the extension');
  assert.equal(manifest.externally_connectable, undefined);
});

test('the Bare page allowlist also works with Firefox absolute script URLs', async () => {
  const base = 'moz-extension://49c68bb1-d444-438b-bde1-cb13ae6540b0/';
  const firefox = { ...manifest, content_scripts: manifest.content_scripts.map(script => ({ ...script, js: script.js.map(path => base + path) })) };
  const helper = launchWorker({ manifest: firefox });
  assert.deepEqual(await helper.send(request('ping'), bare), { ok: true, data: { ready: true, version: manifest.version } });
  assert.equal(await helper.send(request('ping'), { ...bare, url: 'https://another.example/' }), undefined);
  const lookalike = { ...manifest, content_scripts: [{ matches: ['https://bare-shop.pages.dev/*'], js: [base + 'not-bridge.js'] }] };
  assert.equal(await launchWorker({ manifest: lookalike }).send(request('ping'), bare), undefined);
});

test('search and product requests are validated, deduplicated, cached, and parsed in the extension', async () => {
  const helper = launchWorker({ data: (kind, params) => kind === 'search'
    ? { q: params.q, page: params.page, sort: params.sort, items: [], hasNext: false }
    : { asin: params.asin, title: 'Lamp' } });
  for (const bad of [request('search', { q: '' }), request('search', { q: 'x'.repeat(201) }), request('search', { q: 'lamp', page: 0 }),
    request('search', { q: 'lamp', sort: 'evil' }), request('search', { q: 'lamp', rh: 7 }), request('search', { q: 'lamp', rh: 'x'.repeat(1001) }),
    request('search', { q: 'lamp', rh: 'p_72:1\nX' }), request('product', { asin: 'not-an-asin' }), request('nope')]) {
    assert.deepEqual(await helper.send(bad, bare), { ok: false, error: 'bad-request' });
  }
  const [a, b] = await Promise.all([
    helper.send(request('search', { q: '  desk   lamp ', page: 2, sort: 'price-asc-rank' }), bare),
    helper.send(request('search', { q: 'desk lamp', page: 2, sort: 'price-asc-rank' }), bare),
  ]);
  assert.deepEqual(a, { ok: true, data: { q: 'desk lamp', page: 2, sort: 'price-asc-rank', items: [], hasNext: false } });
  assert.deepEqual(b, a);
  await helper.send(request('search', { q: 'desk lamp', page: 2, sort: 'price-asc-rank' }), bare);
  assert.equal(helper.calls.length, 1, 'concurrent and repeated searches share one Amazon fetch');
  assert.deepEqual(await helper.send(request('product', { asin: 'B012345678' }), bare), { ok: true, data: { asin: 'B012345678', title: 'Lamp' } });
  // Filters travel to the parser as Amazon's refinement string, and filtered searches are cached apart.
  await helper.send(request('search', { q: 'desk lamp', page: 2, sort: 'price-asc-rank', rh: 'p_123:3271,p_72:1' }), bare);
  assert.deepEqual(JSON.parse(JSON.stringify(helper.calls.at(-1))), ['search', { q: 'desk lamp', page: 2, sort: 'price-asc-rank', rh: 'p_123:3271,p_72:1' }]);
  assert.equal(helper.calls.length, 3);
});

test('a verification page opens the circuit breaker instead of retrying Amazon', async () => {
  let attempts = 0;
  const helper = launchWorker({ data: () => {
    attempts++;
    throw Object.assign(new Error('verify'), { code: 'verify' });
  } });
  assert.deepEqual(await helper.send(request('product', { asin: 'B012345678' }), bare), { ok: false, error: 'verify' });
  assert.deepEqual(await helper.send(request('search', { q: 'lamp' }), bare), { ok: false, error: 'verify' });
  assert.equal(attempts, 1);
});

test('suggestions are fetched without cookies and cleaned', async () => {
  const seen = [];
  const helper = launchWorker({ fetch: async (url, options) => {
    seen.push([url, options.credentials]);
    return { ok: true, json: async () => ({ suggestions: [{ value: 'usb c cable' }, { value: 'usb c cable' }, { value: '  usb   c hub ' }, { nope: 1 }] }) };
  } });
  assert.deepEqual(await helper.send(request('suggest', { q: 'usb c' }), bare), { ok: true, data: { q: 'usb c', suggestions: ['usb c cable', 'usb c hub'] } });
  assert.match(seen[0][0], /^https:\/\/completion\.amazon\.com\/api\/2017\/suggestions\?mid=ATVPDKIKX0DER&alias=aps&prefix=usb\+c/);
  assert.equal(seen[0][1], 'omit');
});

test('a success clears the breaker, and an active backoff survives a worker restart', async () => {
  let mode = 'verify';
  const data = () => { if (mode === 'verify') throw Object.assign(new Error('verify'), { code: 'verify' }); return { asin: 'B012345678', title: 'Lamp' }; };
  const first = launchWorker({ data });
  assert.deepEqual(await first.send(request('product', { asin: 'B012345678' }), bare), { ok: false, error: 'verify' });
  // A restarted worker reads the saved backoff and does not hit Amazon again.
  const restarted = launchWorker({ data, session: first.storage });
  assert.deepEqual(await restarted.send(request('product', { asin: 'B012345678' }), bare), { ok: false, error: 'verify' });
  assert.equal(restarted.calls.length, 0);
  // Once the backoff ends, one success fully clears it.
  first.storage['bare-breaker'].until = 0;
  mode = 'ok';
  const later = launchWorker({ data, session: first.storage });
  assert.equal((await later.send(request('product', { asin: 'B012345678' }), bare)).ok, true);
  assert.deepEqual(first.storage['bare-breaker'], { until: 0, code: null, strikes: 0, tried: 0 });
});

test('after "Open Amazon once", a person\'s retry gets through a verify backoff; prefetches still wait', async () => {
  let mode = 'verify';
  const data = (kind, params) => {
    if (mode === 'verify') throw Object.assign(new Error('verify'), { code: 'verify' });
    return kind === 'search' ? { q: params.q, page: 1, sort: '', items: [], hasNext: false } : { asin: params.asin, title: 'Lamp' };
  };
  const first = launchWorker({ data });
  assert.deepEqual(await first.send(request('search', { q: 'lamp' }), bare), { ok: false, error: 'verify' });
  // Straight away, nothing reaches Amazon.
  assert.deepEqual(await first.send(request('search', { q: 'lamp' }), bare), { ok: false, error: 'verify' });
  assert.equal(first.calls.length, 1);
  // The person opens Amazon, passes its check, and comes back more than 5 s later (simulated via a restart).
  mode = 'ok';
  first.storage['bare-breaker'].tried -= 6_000;
  const later = launchWorker({ data, session: first.storage });
  assert.deepEqual(await later.send(request('product', { asin: 'B012345678', priority: 'low' }), bare), { ok: false, error: 'verify' });
  assert.equal(later.calls.length, 0, 'prefetches never use the retry');
  assert.equal((await later.send(request('search', { q: 'lamp' }), bare)).ok, true);
  assert.equal(later.calls.length, 1);
  assert.deepEqual(first.storage['bare-breaker'], { until: 0, code: null, strikes: 0, tried: 0 });
});

test('a retry that is still blocked re-arms the backoff and allows only one attempt per gap', async () => {
  const first = launchWorker({ data: () => { throw Object.assign(new Error('verify'), { code: 'verify' }); } });
  await first.send(request('search', { q: 'lamp' }), bare);
  first.storage['bare-breaker'].tried -= 6_000;
  const later = launchWorker({ data: () => { throw Object.assign(new Error('verify'), { code: 'verify' }); }, session: first.storage });
  const results = await Promise.all([later.send(request('search', { q: 'lamp' }), bare), later.send(request('search', { q: 'desk' }), bare)]);
  assert.deepEqual(results, [{ ok: false, error: 'verify' }, { ok: false, error: 'verify' }]);
  assert.equal(later.calls.length, 1, 'parallel requests share one retry');
  assert.equal(first.storage['bare-breaker'].strikes, 2);
});

test('withheld Amazon host access is reported as permission, without tripping the breaker', async () => {
  const helper = launchWorker({ data: () => ({ asin: 'B012345678', title: 'Lamp' }), permissions: { contains: async () => false } });
  assert.deepEqual(await helper.send(request('product', { asin: 'B012345678' }), bare), { ok: false, error: 'permission' });
  assert.deepEqual(await helper.send(request('suggest', { q: 'lamp' }), bare), { ok: false, error: 'permission' });
  assert.equal(helper.calls.length, 0);
  assert.equal(helper.storage['bare-breaker'], undefined);
});

test('low-priority prefetches use cache/in-flight, fail fast with busy when busy, and never trip the breaker', async () => {
  const pending = [];
  const helper = launchWorker({
    data: (kind, params) => new Promise(resolve => {
      pending.push({ kind, params, resolve });
    }),
  });

  // Invalid priority is rejected.
  assert.deepEqual(await helper.send(request('product', { asin: 'B012345678', priority: 'urgent' }), bare), { ok: false, error: 'bad-request' });
  assert.deepEqual(await helper.send(request('search', { q: 'lamp', priority: 'high' }), bare), { ok: false, error: 'bad-request' });

  // Fill both active concurrency slots with normal requests.
  const first = helper.send(request('product', { asin: 'B000000001' }), bare);
  const second = helper.send(request('product', { asin: 'B000000002' }), bare);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(pending.length, 2);

  // A low-priority request for an in-flight ASIN shares the existing promise.
  const shared = helper.send(request('product', { asin: 'B000000001', priority: 'low' }), bare);
  // A low-priority request for a new ASIN fails fast with busy without queueing or tripping the breaker.
  assert.deepEqual(await helper.send(request('product', { asin: 'B000000003', priority: 'low' }), bare), { ok: false, error: 'busy' });
  assert.equal(helper.storage['bare-breaker'], undefined);

  pending[0].resolve({ asin: 'B000000001', title: 'One' });
  pending[1].resolve({ asin: 'B000000002', title: 'Two' });
  assert.deepEqual(await first, { ok: true, data: { asin: 'B000000001', title: 'One' } });
  assert.deepEqual(await shared, { ok: true, data: { asin: 'B000000001', title: 'One' } });
  assert.deepEqual(await second, { ok: true, data: { asin: 'B000000002', title: 'Two' } });
  assert.equal(helper.calls.length, 2);

  // A low-priority request for a cached ASIN succeeds from cache even when tokens are low.
  assert.deepEqual(await helper.send(request('product', { asin: 'B000000001', priority: 'low' }), bare), { ok: true, data: { asin: 'B000000001', title: 'One' } });
  assert.equal(helper.calls.length, 2);

  // One more normal request drops burst tokens below 2 (leaving headroom only for user clicks).
  const third = helper.send(request('product', { asin: 'B000000004' }), bare);
  await new Promise(resolve => setTimeout(resolve, 10));
  pending[2].resolve({ asin: 'B000000004', title: 'Four' });
  await third;
  assert.deepEqual(await helper.send(request('product', { asin: 'B000000005', priority: 'low' }), bare), { ok: false, error: 'busy' });
  assert.equal(helper.calls.length, 3);
  assert.equal(helper.storage['bare-breaker'], undefined);

  // A normal request arriving concurrently with a low-priority request that fast-fails with 'busy' succeeds instead of inheriting 'busy'.
  const lowP = helper.send(request('product', { asin: 'B000000006', priority: 'low' }), bare);
  const normalP = helper.send(request('product', { asin: 'B000000006' }), bare);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(pending.length, 4);
  pending[3].resolve({ asin: 'B000000006', title: 'Six' });
  assert.deepEqual(await lowP, { ok: false, error: 'busy' });
  assert.deepEqual(await normalP, { ok: true, data: { asin: 'B000000006', title: 'Six' } });
});

test('prefetches never make a person wait: two clicks get slots even while a prefetch is running', async () => {
  const pending = [];
  const helper = launchWorker({ data: (kind, params) => new Promise(resolve => pending.push({ params, resolve })) });
  const tick = () => new Promise(resolve => setTimeout(resolve, 10));
  const low = helper.send(request('product', { asin: 'B000000001', priority: 'low' }), bare);
  await tick();
  assert.equal(pending.length, 1);
  // Only one prefetch at a time: a second is refused at once rather than taking a person's slot.
  assert.deepEqual(await helper.send(request('product', { asin: 'B000000009', priority: 'low' }), bare), { ok: false, error: 'busy' });

  const click = helper.send(request('product', { asin: 'B000000003' }), bare);
  const second = helper.send(request('product', { asin: 'B000000004' }), bare);
  await tick();
  assert.deepEqual(pending.map(entry => entry.params.asin), ['B000000001', 'B000000003', 'B000000004'], 'both clicks start at once');

  // A third click waits for one of the two clicks (people's requests keep two pages in flight).
  const third = helper.send(request('product', { asin: 'B000000005' }), bare);
  await tick();
  assert.equal(pending.length, 3);
  pending[1].resolve({ asin: 'B000000003', title: 'Three' });
  await click;
  await tick();
  assert.equal(pending.length, 4, 'the waiting click takes the freed slot');

  for (const [i, entry] of pending.entries()) if (i !== 1) entry.resolve({ asin: entry.params.asin, title: 'x' });
  for (const reply of await Promise.all([low, second, third])) assert.equal(reply.ok, true);
});
