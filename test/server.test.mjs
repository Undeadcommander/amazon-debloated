import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer } from '../server.mjs';
import { packageExtension } from '../scripts/package-extension.mjs';
import { once } from 'node:events';
import { request } from 'node:http';

test('server serves the app, compression, conditional requests, and safe paths', async t => {
  // The ZIP is a build artifact (gitignored); build it so a clean checkout serves it too.
  await packageExtension();
  const server = await createAppServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await fetch(base);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Amazon, simplified/);
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(home.headers.get('content-security-policy'), /img-src 'self' data: https:\/\/m\.media-amazon\.com/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(home.headers.get('cross-origin-opener-policy'), 'same-origin');
  const js = await fetch(`${base}/app.js`);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.equal(js.headers.get('content-encoding'), 'gzip');
  assert.ok((await js.text()).includes("from './core.js'"));
  const cached = await fetch(`${base}/app.js`, { headers: { 'If-None-Match': js.headers.get('etag') } });
  assert.equal(cached.status, 304);
  const head = await fetch(`${base}/styles.css`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(base + '/bare-cart-helper.zip')).headers.get('content-type'), 'application/zip');
  for (const path of ['/_headers', '/_routes.json', '/.env', '/package.json', '/server.mjs', '/..%2fpackage.json', '/missing']) assert.equal((await fetch(base + path)).status, 404);
  assert.equal((await fetch(base, { method: 'POST' })).status, 405);
  const compressed = await new Promise(resolve => {
    request(`${base}/app.js`, { headers: { 'Accept-Encoding': 'gzip' } }, res => {
      let size = 0;
      res.on('data', chunk => size += chunk.length);
      res.on('end', () => resolve(size));
    }).end();
  });
  const font = await fetch(`${base}/fonts/schibsted-grotesk.woff2`);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.ok(Number((await font.arrayBuffer()).byteLength) < 50000, 'the one font file stays small');
  assert.ok(compressed < 22000, `App script is ${compressed} bytes gzipped`); // features too big for this budget load lazily (data.js, settings.js, guide.js, forms.js, search.js, zoom.js, variants.js)
});
