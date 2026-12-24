import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInThisContext } from 'node:vm';
import { JSDOM } from 'jsdom';

runInThisContext(await readFile(new URL('../extension/parse.js', import.meta.url), 'utf8'));
runInThisContext(await readFile(new URL('../extension/amazon-data.js', import.meta.url), 'utf8'));
const { parseSearch, parseFilters, parseProduct, productCutoff, detectBlock, money, count, rating } = globalThis.BareParse;
const fixture = name => readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const documentOf = html => new JSDOM(html).window.document;
// Snapshots from live Amazon US pages (Dec 2026), trimmed to the parts the parser reads.

test('search cards become clean DTOs with real titles, not brand headings', async () => {
  const result = parseSearch(documentOf(await fixture('search.html')), { q: 'anker usb c cable', page: 1, sort: '' });
  assert.equal(result.items.length, 4);
  assert.equal(result.hasNext, true);
  assert.deepEqual(result.items[0], {
    asin: 'B088NRLMPV', title: 'USB C to USB C Cable, 60W Fast Charging Cable (2-Pack, 6 ft, Black)', brand: 'Anker',
    price: 9.99, listPrice: null, rating: 4.7, reviews: 92800, image: '71k0d1eTetL', badge: 'Overall Pick', sponsored: false,
  });
  assert.equal(result.items[2].listPrice, 34.99);
  const unpriced = result.items[3];
  assert.equal(unpriced.brand, null);
  assert.equal(unpriced.price, null);
  assert.match(unpriced.title, /^Baratza Encore/);
});

test('sponsored cards are flagged and malformed cards are dropped', () => {
  const card = (asin, extra = '', cls = '') => `<div data-component-type="s-search-result" data-asin="${asin}" class="${cls}">
    <div data-cy="title-recipe"><a href="/dp/${asin}"><h2 aria-label="Thing ${asin}"><span>Thing</span></h2></a></div>${extra}</div>`;
  const doc = documentOf(card('B000000001', '<span class="puis-sponsored-label-text">Sponsored</span>') + card('B000000002', '', 'AdHolder') +
    card('B000000003') + card('B000000003') + card('bad"asin') + '<div data-component-type="s-search-result" data-asin="B000000004"></div>');
  const { items, hasNext } = parseSearch(doc, { q: 'x', sort: 'evil' });
  assert.deepEqual(items.map(item => [item.asin, item.sponsored]), [['B000000001', true], ['B000000002', true], ['B000000003', false]]);
  assert.equal(hasNext, false);
  assert.equal(parseSearch(doc, { q: 'x', sort: 'evil' }).sort, '');
});

test('product pages yield price, gallery, bullets, details, seller, and variants', async () => {
  const html = await fixture('product.html');
  const product = parseProduct(documentOf(html), html, 'B088NRLMPV');
  assert.equal(product.title, 'Anker USB C to USB C Cable, 60W Fast Charging Cable (2-Pack, 6 ft, Black)');
  assert.equal(product.brand, 'Anker');
  assert.equal(product.price, 9.99, 'uses the one-time price, not the per-unit or accordion prices');
  assert.equal(product.listPrice, null);
  assert.equal(product.rating, 4.7);
  assert.equal(product.reviews, 92809);
  assert.deepEqual(product.images.slice(0, 3), ['71k0d1eTetL', '71uYJy6BgzL', '51aEEE7pdHL']);
  assert.ok(product.images.every(id => /^[A-Za-z0-9+%-]{6,40}$/.test(id)));
  assert.equal(product.bullets.length, 6);
  assert.deepEqual(product.details[0], ['Brand', 'Anker']);
  assert.ok(product.details.every(([, value]) => !/function|P\.when/.test(value)), 'inline scripts never leak into text');
  assert.deepEqual(product.breadcrumbs.at(-1), 'USB Cables');
  assert.equal(product.availability, 'In Stock');
  assert.equal(product.buyable, true);
  assert.equal(product.soldBy, 'AnkerDirect');
  assert.equal(product.shipsFrom, 'Amazon');
  assert.deepEqual(product.variants.dimensions, ['Color', 'Size', 'Total product quantity']);
  assert.ok(product.variants.options.some(option => option.asin === 'B088NRLMPV'));
  assert.ok(product.variants.options.every(option => option.values.length === 3));
});

test('account details, tokens, and form fields never reach the DTO (canary)', async () => {
  const canaries = `<div id="nav-global-location-slot"><span id="glow-ingress-line1">Deliver to Jane Canary</span><span id="glow-ingress-line2">Seattle 98101</span></div>
    <span id="nav-link-accountList-nav-line-1">Hello, Jane Canary</span>
    <form id="addToCart"><input type="hidden" name="anti-csrftoken-a2z" value="CANARY-CSRF-TOKEN"><input type="hidden" name="offerListingID" value="CANARY-OFFER">
    <input type="hidden" name="session-id" value="CANARY-SESSION"></form><div id="recently-viewed">Your orders: CANARY-ORDER</div>`;
  const html = (await fixture('product.html')).replace('<body>', `<body>${canaries}`);
  const serialized = JSON.stringify(parseProduct(documentOf(html), html, 'B088NRLMPV'));
  for (const secret of ['Jane', '98101', 'CANARY', 'csrf', 'session']) assert.ok(!serialized.includes(secret), `DTO leaked ${secret}`);
  const searchHtml = (await fixture('search.html')).replace('<body>', `<body>${canaries}`);
  const searchSerialized = JSON.stringify(parseSearch(documentOf(searchHtml), { q: 'x' }));
  for (const secret of ['Jane', '98101', 'CANARY']) assert.ok(!searchSerialized.includes(secret), `Search DTO leaked ${secret}`);
});

test('search photos are found however Amazon marks them up, skipping badge icons', () => {
  const I = 'https://m.media-amazon.com/images/I/';
  const card = (asin, art) => `<div data-component-type="s-search-result" data-asin="${asin}">${art}
    <div data-cy="title-recipe"><a href="/dp/${asin}"><h2 aria-label="Thing ${asin}"><span>Thing</span></h2></a></div></div>`;
  const doc = documentOf([
    card('B000000001', `<img class="s-image" src="${I}71aaaaaaaaL._AC_UL320_.jpg">`),
    card('B000000002', `<img class="s-image" src="data:image/gif;base64,R0lGOD" data-src="${I}71bbbbbbbbL._AC_UL320_.jpg">`),
    card('B000000003', `<img class="s-image" srcset="${I}71cc+cc-ccL._AC_UL320_.jpg 1x, ${I}71cc+cc-ccL._AC_UL640_QL65_.jpg 2x">`),
    card('B000000004', `<img class="s-image" src="//m.media-amazon.com/images/I/71ddddddddL._AC_UY218_.jpg">`),
    card('B000000005', `<img class="s-image" width="18px" height="18px" src="${I}111mHoVK0kL._SS200_FMpng_.png"><div class="s-product-image-container"><img data-a-dynamic-image='{"${I}71eeeeeeeeL._AC_UL320_.jpg":[320,320]}'></div>`),
    card('B000000006', `<img class="s-image" src="https://example.com/images/I/71ffffffffL.jpg">`),
  ].join(''));
  assert.deepEqual(parseSearch(doc, { q: 'x' }).items.map(item => item.image),
    ['71aaaaaaaaL', '71bbbbbbbbL', '71cc+cc-ccL', '71ddddddddL', '71eeeeeeeeL', null]);
});

test('the product gallery is read entry by entry in either quote style, or from the thumbnail strip', () => {
  const I = 'https://m.media-amazon.com/images/I/';
  const title = '<span id="productTitle">Lamp</span>';
  // Double-quoted data with keys in another order; large is a smaller copy, so each entry counts once.
  const json = `${title}<img id="landingImage" data-old-hires="${I}81aaaaaaaaL._SL1500_.jpg" src="${I}41aaaaaaaaL._AC_SY355_.jpg">
    <script>var data = {"colorImages": {"initial": [{"large":"${I}41aaaaaaaaL.jpg","main":{"${I}81aaaaaaaaL._SY342_.jpg":[342,342]},"hiRes":"${I}81aaaaaaaaL._SL1500_.jpg"},
    {"thumb":"${I}41bbbbbbbbL._SX38_.jpg","large":"${I}41bbbbbbbbL.jpg","hiRes":null},{"large":"${I}41ccccccccL.jpg","hiRes":"${I}81ccccccccL._SL1500_.jpg"}]}, "colorToAsin": {}};</script>`;
  assert.deepEqual(parseProduct(documentOf(json), json, 'B000000001').images, ['81aaaaaaaaL', '41bbbbbbbbL', '81ccccccccL']);
  // No gallery data: the thumbnails (not the video) name the other photos.
  const strip = `${title}<img id="landingImage" data-old-hires="${I}81aaaaaaaaL._SL1500_.jpg"><div id="altImages"><ul>
    <li class="a-spacing-small item imageThumbnail"><img src="${I}41aaaaaaaaL._AC_US40_.jpg"></li>
    <li class="a-spacing-small item imageThumbnail"><img src="${I}41bbbbbbbbL._AC_US40_.jpg"></li>
    <li class="a-spacing-small item videoThumbnail"><img src="${I}41vvvvvvvvL._AC_US40_.jpg"></li>
    <li class="a-spacing-small item imageThumbnail"><img src="${I}41ccccccccL._AC_US40_.jpg"></li></ul></div>`;
  assert.deepEqual(parseProduct(documentOf(strip), strip, 'B000000001').images, ['81aaaaaaaaL', '41bbbbbbbbL', '41ccccccccL']);
});

test('product pages without a title or buy box degrade safely', () => {
  assert.equal(parseProduct(documentOf('<p>Nothing</p>'), '', 'B000000001'), null);
  const html = '<span id="productTitle">Old speaker</span><div id="availability"><span>Currently unavailable.</span></div>';
  const product = parseProduct(documentOf(html), html, 'B000000001');
  assert.equal(product.buyable, false);
  assert.equal(product.price, null);
  assert.equal(product.variants, null);
  assert.equal(product.availability, 'Currently unavailable.');
});

test('blocked pages are classified and never treated as results', () => {
  const ok = { status: 200, url: 'https://www.amazon.com/s?k=lamp', html: '<html>results</html>' };
  assert.equal(detectBlock(ok), null);
  assert.equal(detectBlock({ ...ok, html: '<meta http-equiv="refresh" content="5; URL=\'/s?k=lamp&bm-verify=AAQ\'">' }), 'verify');
  assert.equal(detectBlock({ ...ok, html: '<form action="/errors/validateCaptcha">' }), 'verify');
  assert.equal(detectBlock({ ...ok, url: 'https://www.amazon.com/ap/signin?openid=x' }), 'signin');
  assert.equal(detectBlock({ ...ok, status: 404 }), 'not-found');
  assert.equal(detectBlock({ ...ok, status: 503 }), 'busy');
  assert.equal(detectBlock({ ...ok, status: 500 }), 'unavailable');
  // What a browser with no Amazon session gets (trimmed from a live response): opening Amazon once fixes it.
  const noSession = '<!-- To discuss automated access to Amazon data please contact api-services-support@amazon.com. --><!doctype html><html><head><title>Sorry! Something went wrong!</title></head><body><a href="/ref=cs_503_logo"></a></body></html>';
  assert.equal(detectBlock({ ...ok, status: 503, html: noSession }), 'verify');
  // The comment only counts on an error response.
  assert.equal(detectBlock({ ...ok, html: `<html>results ${noSession}</html>` }), null);
});

test('numbers are parsed strictly', () => {
  assert.equal(money('$1,099.00'), 1099);
  assert.equal(money('$9.9'), 9.9);
  assert.equal(money('$1000.00'), 1000);
  assert.equal(money('$1234.56'), 1234.56);
  assert.equal(money('Price on request'), null);
  assert.equal(count('(92.8K)'), 92800);
  assert.equal(count('(1,036,450)'), 1036450);
  assert.equal(count('500 meters'), 500);
  assert.equal(rating('4.7 out of 5 stars'), 4.7);
  assert.equal(rating('9 out of 5 stars'), null);
});

test('variant names come from the twister block, not an earlier "dimensions" key', async () => {
  const html = (await fixture('product.html')).replace('<body>', '<body><script>var ad = { "dimensions": "300x250", "other": 1 };</script>');
  const product = parseProduct(documentOf(html), html, 'B088NRLMPV');
  assert.deepEqual(product.variants.dimensions, ['Color', 'Size', 'Total product quantity']);
});

test('variant tiles keep Amazon\'s order and photos, and each option gets its main photo', () => {
  const tile = (value, id) => `<li data-asin="B00000000X"><span class="a-button"><img alt="${value}" src="https://m.media-amazon.com/images/I/${id}._SS64_.jpg" class="swatch-image"></span></li>`;
  const html = `<html><body><span id="productTitle">Toy</span>
    <div id="inline-twister-dim-title-color_name">Color: Blue</div><div id="inline-twister-dim-title-size_name">Size: Large</div>
    <ul id="inline-twister-expander-content-color_name">${tile('Blue', '41BLUETILE')}${tile('Red/Pig', '41REDTILE1')}${tile('Blue', '41BLUETILE')}${tile('Gone', '41GONETILE')}</ul>
    <ul id="inline-twister-expander-content-size_name"><li><span class="swatch-title-text-display"> Large </span></li></ul>
    <script>var data = { "dimensions" : ["color_name","size_name"], "variationValues" : {"size_name":["Small","Large"],"color_name":["Blue","Red/Pig"]},
      "dimensionValuesDisplayData" : {"B000000001":["Red/Pig","Small"],"B000000002":["Blue","Large"],"B000000003":["Blue","Small"]} };</script>
    <script>P.register('ImageBlockBTF', { "colorToAsin":{"Red\\/Pig Small":{"asin":"B000000001"},"Blue Large":{"asin":"B000000002"}},
      "colorImages":{"Red\\/Pig Small":[{"large":"https://m.media-amazon.com/images/I/41REDLARGE._AC_.jpg","hiRes":"https://m.media-amazon.com/images/I/61REDHIRES._AC_SL1500_.jpg","variant":"MAIN"}],
      "Blue Large":[{"large":"https://m.media-amazon.com/images/I/41BLUEBACK._AC_.jpg","hiRes":null,"variant":"PT01"},{"large":"https://m.media-amazon.com/images/I/41BLUEMAIN._AC_.jpg","hiRes":null,"variant":"MAIN"}]} });</script></body></html>`;
  const { variants } = parseProduct(documentOf(html), html, 'B000000002');
  assert.deepEqual(variants.dimensions, ['Color', 'Size']);
  assert.deepEqual(variants.choices, [
    [{ value: 'Blue', image: '41BLUETILE' }, { value: 'Red/Pig', image: '41REDTILE1' }],
    [{ value: 'Large', image: null }, { value: 'Small', image: null }],
  ]);
  assert.deepEqual(variants.options.map(o => [o.asin, o.image ?? null]), [['B000000001', '61REDHIRES'], ['B000000002', '41BLUEMAIN'], ['B000000003', null]]);
});

test('variant photos survive apostrophes in Amazon\'s parseJSON(\'…\') image block, and far-off value lists are ignored', () => {
  // As on live pages: the per-variant galleries are JSON inside a single-quoted string, so "Men's" is written Men\'s.
  const block = `{"colorToAsin":{"Men\\'s Black":{"asin":"B000000001"},"Blue\\\\/Gray":{"asin":"B000000002"}},` +
    `"colorImages":{"Men\\'s Black":[{"hiRes":"https://m.media-amazon.com/images/I/61MENSHIRES._AC_SL1500_.jpg","variant":"MAIN"}],` +
    `"Blue\\\\/Gray":[{"hiRes":null,"large":"https://m.media-amazon.com/images/I/41BLUEGRAY._AC_.jpg","variant":"MAIN"}]}}`;
  const html = `<html><body><span id="productTitle">Shirt</span><script>var data = { "dimensions" : ["color_name"],
    "dimensionValuesDisplayData" : {"B000000001":["Men's Black"],"B000000002":["Blue/Gray"]} };</script>
    <script>var obj = jQuery.parseJSON('${block}');</script>${' '.repeat(25000)}<script>var other = { "variationValues": {"color_name":["Blue/Gray","Men's Black"]} };</script></body></html>`;
  const { variants } = parseProduct(documentOf(html), html, 'B000000001');
  assert.deepEqual(variants.options.map(o => o.image), ['61MENSHIRES', '41BLUEGRAY']);
  // No tiles and no value list near the twister data: the values keep the options' order.
  assert.deepEqual(variants.choices, [[]]);
});

test('productCoupon extracts one-time coupons, strips Terms, and ignores hidden or Subscribe & Save coupons', () => {
  const wrap = inner => `<html><body><span id="productTitle">Coffee Pods</span><div id="apex_desktop">${inner}</div></body></html>`;
  const oneTime = wrap(`<div id="promoPriceBlockMessage_feature_div">
    <span id="donepctch1" class="aok-hidden">$1.98 off coupon applied Terms</span>
    <span id="couponTextpctch1" class="a-color-success couponLabelText">Apply $1.98 coupon Terms</span>
  </div>`);
  assert.equal(parseProduct(documentOf(oneTime), oneTime, 'B0CB1R8MHC').coupon, 'Apply $1.98 coupon');

  // On live Amazon, #promoPriceBlockMessage_feature_div is often a sibling of #apex_desktop, not inside it.
  const siblingPromo = `<html><body><span id="productTitle">Coffee Pods</span><div id="apex_desktop"><span>$25.97</span></div>
    <div id="promoPriceBlockMessage_feature_div"><span id="couponTextpctch9" class="couponLabelText">Apply $1.98 coupon Terms</span></div></body></html>`;
  assert.equal(parseProduct(documentOf(siblingPromo), siblingPromo, 'B0CB1R8MHC').coupon, 'Apply $1.98 coupon');

  const clipped = wrap(`<div id="promoPriceBlockMessage_feature_div">
    <span id="donepctch2">$2.50 off coupon applied Terms</span>
    <span id="couponTextpctch2" class="aok-hidden couponLabelText">Apply $2.50 coupon Terms</span>
  </div>`);
  assert.equal(parseProduct(documentOf(clipped), clipped, 'B0CB1R8MHC').coupon, '$2.50 off coupon applied');

  const snsOnly = wrap(`<div id="promoPriceBlockMessage_feature_div">
    <span id="couponTextpctch3" class="couponLabelText">Save 25%: Coupon available when you select Subscribe &amp; Save . Shop items | Terms</span>
  </div><div id="snsAccordionRowMiddle"><div id="promoPriceBlockMessage_feature_div">
    <span id="couponTextpctch4" class="couponLabelText">Save an extra 25% on your first Subscribe and Save order. Shop items | Terms</span>
  </div></div>`);
  assert.equal(parseProduct(documentOf(snsOnly), snsOnly, 'B07NYQ6ML7').coupon, null);
});

test('buyable is false for Subscribe & Save-only listings and true when a one-time Add to Cart button exists', () => {
  const snsOnly = `<html><body><span id="productTitle">Pods</span>
    <div id="snsAccordionRowMiddle"><form><input type="submit" id="add-to-cart-button" name="submit.add-to-cart"></form></div></body></html>`;
  assert.equal(parseProduct(documentOf(snsOnly), snsOnly, 'B000000001').buyable, false);

  const snsHiddenField = `<html><body><span id="productTitle">Pods</span>
    <form><input type="hidden" name="deliveryOption" value="sns"><input type="submit" id="add-to-cart-button" name="submit.add-to-cart"></form></body></html>`;
  assert.equal(parseProduct(documentOf(snsHiddenField), snsHiddenField, 'B000000001').buyable, false);

  const both = `<html><body><span id="productTitle">Pods</span>
    <div id="snsAccordionRowMiddle"><form><input type="submit" id="add-to-cart-button" name="submit.add-to-cart"></form></div>
    <div id="desktop_qualifiedBuyBox"><form><input type="submit" id="add-to-cart-button" name="submit.add-to-cart"></form></div></body></html>`;
  assert.equal(parseProduct(documentOf(both), both, 'B000000001').buyable, true);
});

test('product details include the #prodDetails expander tables most listings now use', () => {
  const row = (label, value) => `<tr><th class="a-color-secondary a-size-base prodDetSectionEntry">${label}</th><td class="a-size-base prodDetAttrValue">‎${value}</td></tr>`;
  const html = `<html><body><span id="productTitle">Cordless drill</span><div id="prodDetails">
    <table class="a-keyvalue prodDetTable">${row('Voltage', '20 Volts')}${row('Brand Name', 'DEKOPRO')}${row('Customer Reviews', '4.5 out of 5 stars')}</table>
    <table id="productDetails_feedback_sections" class="a-keyvalue prodDetTable"></table>
    <table class="a-keyvalue prodDetTable">${row('Best Sellers Rank', '#1 in Tools')}${row('Item Weight', '12.47 pounds')}${row('Voltage', '18 Volts')}</table>
  </div></body></html>`;
  assert.deepEqual(parseProduct(documentOf(html), html, 'B0CJ2S6ZTG').details,
    [['Voltage', '20 Volts'], ['Brand Name', 'DEKOPRO'], ['Item Weight', '12.47 pounds']]);
});

test('productCutoff stops after "Important information" and accepts the overview on pages without bullets', () => {
  const margin = '<!-- section -->'.repeat(9000); // > 128 KB
  const book = `<div id="productOverview_feature_div"></div><script>'colorImages': {}</script><div id="importantInformation_feature_div"></div>`;
  const cutoff = productCutoff();
  assert.equal(cutoff(book), false, 'waits for the margin after the last marker');
  assert.equal(cutoff(book + margin), true);
  const noGallery = productCutoff();
  assert.equal(noGallery('<div id="feature-bullets"></div><div id="importantInformation_feature_div"></div>' + margin), false);
});

test('productCutoff and BareData stop streaming product HTML early without losing fields', async () => {
  const cutoff = productCutoff();
  assert.equal(cutoff('<div id="feature-bullets"></div>'), false);
  const fullHtml = await fixture('product.html');
  const padding = '<!-- reviews and recommendations -->'.repeat(5000);
  const streamed = `${fullHtml}<div id="customer-reviews_feature_div">Reviews</div>${padding}`;
  const encoder = new TextEncoder();
  const bytes = encoder.encode(streamed);
  const chunkSize = 32768;
  let cancelled = false;
  let chunksRead = 0;
  let pos = 0;

  const prevFetch = globalThis.fetch;
  const prevDOMParser = globalThis.DOMParser;
  try {
    globalThis.DOMParser = new JSDOM('').window.DOMParser;
    globalThis.fetch = async url => ({
      status: 200,
      url,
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
    });
    const product = await globalThis.BareData.fetchAndParse('product', { asin: 'B088NRLMPV' });
    assert.equal(cancelled, true, 'stream should cancel early after markers + margin');
    assert.ok(chunksRead < Math.ceil(bytes.length / chunkSize), 'should not download trailing review/recommendation chunks');
    assert.equal(product.title, 'Anker USB C to USB C Cable, 60W Fast Charging Cable (2-Pack, 6 ft, Black)');
    assert.equal(product.price, 9.99);
    assert.equal(product.buyable, true);

    // 404 short-circuits before reading body
    let bodyRead = false;
    let bodyCancelled = false;
    globalThis.fetch = async url => ({
      status: 404,
      url,
      body: {
        getReader: () => ({ async read() { bodyRead = true; return { done: true }; } }),
        async cancel() { bodyCancelled = true; },
      },
    });
    await assert.rejects(() => globalThis.BareData.fetchAndParse('product', { asin: 'B088NRLMPV' }), err => err.code === 'not-found');
    assert.equal(bodyRead, false);
    assert.equal(bodyCancelled, true);

    // HTTP 503 with a CAPTCHA body is classified as 'verify', not 'busy'.
    globalThis.fetch = async url => ({
      status: 503,
      url,
      text: async () => '<html><form action="/errors/validateCaptcha"><input id="captchacharacters"></form></html>',
    });
    await assert.rejects(() => globalThis.BareData.fetchAndParse('product', { asin: 'B088NRLMPV' }), err => err.code === 'verify');

    // A plain no-session 503 is 'verify' too, through the same fetch path searches use.
    globalThis.fetch = async url => ({
      status: 503,
      url,
      text: async () => '<!-- To discuss automated access to Amazon data please contact api-services-support@amazon.com. --><html><title>Sorry! Something went wrong!</title></html>',
    });
    await assert.rejects(() => globalThis.BareData.fetchAndParse('search', { q: 'lamp', page: 1, sort: '' }), err => err.code === 'verify');
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.DOMParser = prevDOMParser;
  }
});

test('Amazon\'s filter sidebar becomes sections of options carrying only Amazon\'s own k and rh', async () => {
  const doc = documentOf(await fixture('search-filters.html'));
  const filters = parseFilters(doc, 'usb c cable');
  assert.deepEqual(filters, [
    { title: 'Popular Shopping Ideas', key: '', multi: false, clear: null, options: [
      { label: '6ft', selected: false, rh: '', q: '6ft usb c cable' },
      { label: 'Same words', selected: false, rh: '' },
    ] },
    { title: 'Eligible for Free Shipping', key: 'p_76', multi: true, clear: null, options: [
      { label: 'Free Shipping by Amazon', selected: false, rh: 'p_123:3271,p_76:1249137011' },
    ] },
    { title: 'Brands', key: 'p_123', multi: true, clear: '', options: [
      { label: 'Anker', selected: true, rh: '' },
      { label: 'Amazon Basics', selected: false, rh: 'p_123:3271|234478' },
      { label: 'Belkin', selected: false, rh: 'p_123:3271|157711' },
    ] },
    { title: 'Customer Review', key: 'p_72', multi: false, clear: null, options: [{ label: '4 Stars & Up', selected: false, rh: 'p_123:3271,p_72:2661618011' }] },
    { title: 'Color', key: 'p_n_g-1001308730111', multi: false, clear: null, options: [{ label: 'Black', selected: false, rh: 'p_123:3271,p_n_g-1001308730111:2569815011' }] },
    { title: 'Deals & Discounts', key: 'p_n_deal_type', multi: false, clear: null, options: [{ label: 'All Discounts', selected: false, rh: 'p_123:3271,p_n_deal_type:23566065011' }] },
    { title: 'Price', key: 'p_36', multi: false, clear: null, options: [{ label: 'Up to $10', selected: false, rh: 'p_123:3271,p_36:-1000' }] },
  ]);
  // Tracking parameters (qid, ref, ds, rnid) never reach the DTO.
  assert.doesNotMatch(JSON.stringify(filters), /qid|ref=|ds=|rnid|evil/);
  const result = parseSearch(doc, { q: 'usb c cable', page: 1, sort: '', rh: 'p_123:3271' });
  assert.equal(result.rh, 'p_123:3271');
  assert.equal(result.filters.length, 7);
  assert.equal(parseSearch(doc, { q: 'x', rh: 'a\u0000b' }).rh, '');
  assert.deepEqual(parseFilters(documentOf('<p>No sidebar</p>'), 'x'), []);
  // Price stays even when Amazon shows only the slider (no preset price links), so the custom min/max box stays usable.
  assert.deepEqual(parseFilters(documentOf('<div id="s-refinements"><div id="filter-p_36"><div class="sf-refinement-heading">Price</div></div></div>'), 'lamp'), [
    { title: 'Price', key: 'p_36', multi: false, clear: null, options: [] },
  ]);
});

test('a filtered search asks Amazon with its refinement string', async () => {
  const prevFetch = globalThis.fetch;
  const prevDOMParser = globalThis.DOMParser;
  const urls = [];
  try {
    globalThis.DOMParser = new JSDOM('').window.DOMParser;
    globalThis.fetch = async url => { urls.push(url); return { status: 200, url, text: async () => '<html><body></body></html>' }; };
    const result = await globalThis.BareData.fetchAndParse('search', { q: 'usb c cable', page: 2, sort: 'price-asc-rank', rh: 'p_123:3271|234478,p_36:-1000' });
    assert.deepEqual(result.filters, []);
    await globalThis.BareData.fetchAndParse('search', { q: 'lamp', page: 1, sort: '' });
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.DOMParser = prevDOMParser;
  }
  const url = new URL(urls[0]);
  assert.equal(url.origin + url.pathname, 'https://www.amazon.com/s');
  assert.deepEqual(Object.fromEntries(url.searchParams), { k: 'usb c cable', rh: 'p_123:3271|234478,p_36:-1000', page: '2', s: 'price-asc-rank' });
  assert.equal(urls[1], 'https://www.amazon.com/s?k=lamp');
});

test('the "Frequently returned" warning is read from Amazon\'s hidden per-offer badge, and nothing else counts', () => {
  const badge = (id, inner) => `<div id="${id}" class="a-section a-spacing-none aok-hidden"><div class="a-box ripers-hrr-badge-with-icon"><div class="a-box-inner"><div class="ripers-hrr-badge-icon"><img alt="" src="x.png"></div><div class="a-section ripers-hrr-badge-text-container"><h2 class="a-spacing-none ripers-hrr-badge-title">${inner}</div></div></div></div>`;
  const read = (inner, asin = 'B0CM2ZG9TX') => { const html = `<html><body><span id="productTitle">Watch</span><div id="productNostosBadge_feature_div"> </div><div id="buyingOptionRipersBadge_feature_div">${inner}</div><p>Low Returns: customers usually keep items from this brand</p></body></html>`; return parseProduct(documentOf(html), html, asin).returns; };
  const plain = '<p><span class="a-text-bold">Frequently returned item</span></p> </h2> <div><p><span class="a-text-italic">Check the product details and customer reviews to learn more about this item.</span></p></div>';
  const fit = '<p><span class="a-text-bold">Frequently returned</span><span> due to poor fit</span></p></h2>';
  assert.deepEqual(read(badge('NEW_1_ripers_badge', plain)), { title: 'Frequently returned item', note: 'Check the product details and customer reviews to learn more about this item.' });
  assert.deepEqual(read(badge('NEW_1_ripers_badge', fit)), { title: 'Frequently returned due to poor fit', note: null });
  assert.equal(read(badge('USED_1_ripers_badge', plain)), null, 'only the used offer has it');
  assert.equal(read(badge('RENEWED_1_ripers_badge', plain)), null);
  assert.equal(read(`</div><div id="buyingOptionRipersInlineBadge_feature_div">${badge('USED_1_ripers_badge', plain)}`), null, 'nor in the inline place');
  assert.equal(read(badge('USED_1_ripers_badge', plain) + badge('NEW_1_ripers_badge', fit))?.title, 'Frequently returned due to poor fit');
  assert.equal(read(badge('NEW_1_ripers_badge', '<p>Customers usually keep this item</p></h2>')), null);
  assert.equal(read(''), null);
});
