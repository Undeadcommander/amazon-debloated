// Bare Bridge parsers: turn Amazon HTML documents into small, validated DTOs (see docs/bridge-protocol.md).
// Pure functions over a DOM Document, shared by the offscreen document (Chromium), the event page
// (Firefox) and the Node tests. Nothing here reads cookies, forms, tokens, or account details.
(function (root) {
  const ASIN = /^[A-Z0-9]{10}$/;
  const IMAGE_ID = /^[A-Za-z0-9+%-]{6,40}$/;
  const SORTS = ['', 'price-asc-rank', 'price-desc-rank', 'review-rank', 'date-desc-rank'];

  const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const clip = (value, max) => {
    const text = clean(value);
    return text ? (text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text) : null;
  };

  // Visible text only: skips <script>, <style>, and <noscript> content that Amazon inlines everywhere.
  function text(node) {
    if (!node) return '';
    let out = '';
    const walk = current => {
      for (const child of current.childNodes) {
        if (child.nodeType === 3) out += child.nodeValue;
        else if (child.nodeType === 1 && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(child.tagName)) walk(child);
      }
    };
    walk(node);
    return clean(out);
  }
  const first = (scope, selectors) => {
    for (const selector of selectors) {
      for (const node of scope.querySelectorAll(selector)) {
        const value = text(node);
        if (value) return value;
      }
    }
    return '';
  };

  function money(value) {
    const match = clean(value).match(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/);
    if (!match) return null;
    const amount = Number(match[1].replace(/,/g, '') + '.' + (match[2] ?? '0').padEnd(2, '0'));
    return Number.isFinite(amount) && amount >= 0 && amount < 1e7 ? amount : null;
  }
  function priceFrom(scope, selectors) {
    for (const selector of selectors) {
      for (const node of scope.querySelectorAll(selector)) {
        const amount = money(text(node));
        if (amount != null) return amount;
      }
    }
    return null;
  }
  function rating(value) {
    const match = clean(value).match(/(\d(?:\.\d)?) out of 5/);
    const stars = match ? Number(match[1]) : NaN;
    return stars >= 0 && stars <= 5 ? stars : null;
  }
  function count(value) {
    const match = clean(value).replace(/[()]/g, '').match(/(\d[\d,]*(?:\.\d+)?)\s*(?:([KM])\b)?/i);
    if (!match) return null;
    const scale = { k: 1e3, m: 1e6 }[match[2]?.toLowerCase()] ?? 1;
    const total = Math.round(Number(match[1].replace(/,/g, '')) * scale);
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
  }
  function imageId(url) {
    const match = String(url ?? '').trim().match(/^(?:https:)?\/\/(?:m\.media-amazon\.com|images-na\.ssl-images-amazon\.com)\/images\/I\/([A-Za-z0-9+%-]{6,40})\./);
    return match ? match[1] : null;
  }
  // The first Amazon photo an <img> names in any of the attributes Amazon has used for it (src, lazy-load
  // data-src, srcset candidates, hi-res, or the data-a-dynamic-image URL → size map).
  const IMAGE_ATTRS = ['src', 'data-src', 'srcset', 'data-srcset', 'data-old-hires', 'data-a-hires'];
  function imgId(img) {
    for (const attr of IMAGE_ATTRS) {
      for (const candidate of (img.getAttribute(attr) ?? '').split(/,\s+/)) {
        const id = imageId(candidate.trim().split(/\s/)[0]);
        if (id) return id;
      }
    }
    try {
      for (const url of Object.keys(JSON.parse(img.getAttribute('data-a-dynamic-image') || '{}'))) {
        const id = imageId(url);
        if (id) return id;
      }
    } catch {}
    return null;
  }

  // ---- Page classification -------------------------------------------------------------------
  // Returns an error code from the protocol, or null for a normal page. Never attempts to solve a challenge.
  function detectBlock({ status, url, html }) {
    let path = '';
    try { path = new URL(url).pathname; } catch { /* keep empty */ }
    if (path.startsWith('/ap/signin') || path.startsWith('/ap/cvf')) return 'signin';
    if (status === 404) return 'not-found';
    if (/bm-verify|\/_sec\/verify|validateCaptcha|captchacharacters|opfcaptcha/.test(html)) return 'verify';
    // A browser with no Amazon session gets a bare 503 "Sorry! Something went wrong!" page carrying Amazon's
    // automated-traffic comment (the same one as on the "Continue shopping" interstitial). Opening Amazon once
    // fixes it, so it is 'verify', not 'busy'. Real result pages never carry the comment; check errors only.
    if ((status < 200 || status >= 300) && html.includes('api-services-support@amazon.com')) return 'verify';
    if (status === 503 || status === 429) return 'busy';
    if (status < 200 || status >= 300) return 'unavailable';
    return null;
  }

  // ---- Search --------------------------------------------------------------------------------
  // The product photo comes first in a card; tiny images (badge and brand icons, 18px) are skipped.
  const CARD_IMAGES = '[data-component-type="s-product-image"] img, .s-product-image-container img, img.s-image';
  function cardImage(card) {
    for (const img of card.querySelectorAll(CARD_IMAGES)) {
      const width = parseInt(img.getAttribute('width') ?? '', 10);
      if (width > 0 && width < 64) continue;
      const id = imgId(img);
      if (id) return id;
    }
    return null;
  }

  function parseSearchCard(card) {
    const asin = card.getAttribute('data-asin');
    if (!ASIN.test(asin ?? '')) return null;
    // The first <h2> on many cards is the brand; the real title is the heading inside the /dp/ link.
    const brandHeading = card.querySelector('[data-cy="title-recipe"] .a-color-secondary h2');
    const titleHeading = card.querySelector('[data-cy="title-recipe"] a h2') || card.querySelector('a h2') ||
      [...card.querySelectorAll('h2')].find(heading => heading !== brandHeading);
    const title = clip(titleHeading?.getAttribute('aria-label') || text(titleHeading), 300);
    if (!title) return null;
    const brand = brandHeading && brandHeading !== titleHeading ? clip(text(brandHeading), 80) : null;
    const image = cardImage(card);
    const badgeNode = card.querySelector('.a-badge-text, .rio-badge-label [aria-label], .rio-badge-label');
    const sponsored = card.classList.contains('AdHolder') ||
      Boolean(card.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text, a[href*="/sspa/click"]'));
    return {
      asin, title, brand,
      price: priceFrom(card, ['[data-cy="price-recipe"] .a-price:not([data-a-strike]) .a-offscreen', '.a-price:not([data-a-strike]) .a-offscreen']),
      listPrice: priceFrom(card, ['.a-price[data-a-strike] .a-offscreen']),
      rating: rating(first(card, ['[data-cy="reviews-ratings-slot"]', '.a-icon-star-small .a-icon-alt', '.a-icon-alt'])),
      reviews: count(first(card, ['[data-cy="reviews-block"] .s-underline-text', 'a[href*="customerReviews"] .s-underline-text'])),
      image,
      badge: clip(badgeNode?.getAttribute('aria-label') || text(badgeNode), 40),
      sponsored,
    };
  }

  // ---- Search filters (Amazon's own refinement sidebar) ----------------------------------------
  // Each option keeps only the k and rh of Amazon's own link, so applying it asks Amazon for exactly what
  // amazon.com would show. Tracking parameters (qid, ref, ds, rnid, dc) are dropped.
  const FILTER_KEY = /^[\w-]{1,60}$/;
  const validRh = value => typeof value === 'string' && value.length <= 1000 && !/[\u0000-\u001f\u007f]/.test(value);
  function refineFrom(href, q) {
    let url;
    try { url = new URL(href ?? '', 'https://www.amazon.com'); } catch { return null; }
    if (url.origin !== 'https://www.amazon.com' || url.pathname !== '/s') return null;
    const k = clean(url.searchParams.get('k')).slice(0, 200);
    const rh = url.searchParams.get('rh') ?? '';
    if (!k || !validRh(rh)) return null;
    return k.toLowerCase() === clean(q).toLowerCase() ? { rh } : { rh, q: k };
  }
  function optionLabel(link) {
    // Amazon names each option "Apply <label> filter to narrow results"; visible text can include popover copy.
    const named = clean(link.getAttribute('aria-label')).match(/^(?:Apply|Remove)\s+(.+?)\s+filter\b/i)?.[1];
    return clip(named || text(link) || link.getAttribute('title'), 80);
  }
  function parseFilters(doc, q) {
    const root = doc.querySelector('#s-refinements');
    if (!root) return [];
    const sections = [];
    let current = null;
    for (const node of root.querySelectorAll('[role="heading"], .sf-refinement-heading, a.s-navigation-item, a.s-navigation-clear-link')) {
      if (node.closest('#s-refinements-a11y-summary')) continue;
      if (node.matches('[role="heading"], .sf-refinement-heading')) {
        const title = clip(text(node), 60);
        const hint = node.id.replace(/-title$/, '') || node.closest('[id^="filter-"]')?.id.slice(7) || '';
        current = title ? { title, key: FILTER_KEY.test(hint) ? hint : '', multi: false, clear: null, options: [] } : null;
        if (current) sections.push(current);
        continue;
      }
      if (!current) continue;
      const refine = refineFrom(node.getAttribute('href'), q);
      if (!refine) continue;
      if (node.classList.contains('s-navigation-clear-link')) { if (current.clear == null && !refine.q) current.clear = refine.rh; continue; }
      const label = optionLabel(node);
      if (!label || current.options.length >= 40 || current.options.some(option => option.label === label)) continue;
      const key = node.closest('li[id]')?.id.split('/')[0];
      if (!current.key && FILTER_KEY.test(key ?? '')) current.key = key;
      const box = node.querySelector('input[type="checkbox"]');
      if (box || node.querySelector('.a-checkbox')) current.multi = true;
      const selected = node.getAttribute('aria-current') === 'true' || Boolean(box?.checked) || /^Remove\s/i.test(node.getAttribute('aria-label') ?? '');
      current.options.push({ label, selected, ...refine });
    }
    return sections.filter(section => section.options.length || section.key === 'p_36').slice(0, 40);
  }

  function parseSearch(doc, { q = '', page = 1, sort = '', rh = '' } = {}) {
    const items = [];
    const seen = new Set();
    for (const card of doc.querySelectorAll('[data-component-type="s-search-result"][data-asin]')) {
      const item = parseSearchCard(card);
      if (!item || seen.has(item.asin)) continue;
      seen.add(item.asin);
      items.push(item);
      if (items.length >= 60) break;
    }
    const next = doc.querySelector('.s-pagination-next');
    const hasNext = Boolean(next && !next.classList.contains('s-pagination-disabled') && next.tagName === 'A');
    return { q: String(q).slice(0, 200), page, sort: SORTS.includes(sort) ? sort : '', rh: validRh(rh) ? rh : '', items, hasNext, filters: parseFilters(doc, q) };
  }

  // ---- Product -------------------------------------------------------------------------------
  // Extract a balanced {...} or [...] literal that follows `key` in an inline script, then JSON.parse it.
  function jsonAfter(html, key, open, from = 0, limit = 200000) {
    const at = html.indexOf(key, from);
    if (at < 0) return null;
    const start = html.indexOf(open, at + key.length);
    if (start < 0 || start - at > key.length + 8) return null;
    const close = open === '{' ? '}' : ']';
    let depth = 0, inString = false;
    for (let i = start; i < html.length && i < start + limit; i++) {
      const c = html[i];
      if (inString) {
        if (c === '\\') i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === open) depth++;
      else if (c === close && --depth === 0) {
        const json = html.slice(start, i + 1);
        try { return JSON.parse(json); } catch { /* maybe inside a single-quoted script string */ }
        // Amazon's image block is JSON inside jQuery.parseJSON('…'), where an apostrophe ("Men's Black") is \'.
        try { return JSON.parse(json.replace(/(^|[^\\])((?:\\\\)*)\\'/g, "$1$2'")); } catch { return null; }
      }
    }
    return null;
  }

  function productImages(doc, html) {
    const ids = [];
    const add = id => { if (id && IMAGE_ID.test(id) && !ids.includes(id) && ids.length < 10) ids.push(id); };
    const landing = doc.querySelector('#landingImage, #imgBlkFront');
    const main = landing ? imageId(landing.getAttribute('data-old-hires')) || imgId(landing) : null;
    add(main);
    // Each gallery entry has hiRes (may be null) and large; large can be a different, smaller copy, so one per entry.
    for (const entry of galleryEntries(html)) {
      add(imageId(entry.match(/\\?"hiRes\\?":\\?"([^"\\]+)/)?.[1]) || imageId(entry.match(/\\?"large\\?":\\?"([^"\\]+)/)?.[1]));
    }
    if (ids.length <= 1) {
      // No gallery data: the thumbnail strip (video thumbnails skipped) names the same photos in a smaller size.
      const thumbs = [...doc.querySelectorAll('#altImages li.imageThumbnail img, #altImages li.item:not(.videoThumbnail) img')]
        .map(imgId).filter(Boolean);
      if (thumbs.length > 1) {
        ids.length = 0;
        add(main);
        thumbs.slice(1).forEach(add);
      }
    }
    return ids;
  }

  /** The text of each top-level object in the colorImages 'initial' array, in either quote style. */
  function galleryEntries(html) {
    const at = html.search(/['"]colorImages\\?['"]\s*:\s*\{\s*\\?['"]initial\\?['"]/);
    if (at < 0) return [];
    const open = html.indexOf('[', at);
    if (open < 0 || open - at > 120) return [];
    const entries = [];
    let depth = 0, inString = false, start = -1;
    for (let i = open + 1; i < html.length && i < open + 300000; i++) {
      const c = html[i];
      if (inString) {
        if (c === '\\') i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{') { if (depth++ === 0) start = i; }
      else if (c === '}') { if (--depth === 0) entries.push(html.slice(start, i + 1)); }
      else if (c === ']' && depth === 0) break;
    }
    return entries.slice(0, 20);
  }

  function productVariants(doc, html) {
    // Read both keys from the same twister data block, not from whatever "dimensions" appears first in the page.
    const block = html.indexOf('"dimensionValuesDisplayData"');
    if (block < 0) return null;
    const map = jsonAfter(html, '"dimensionValuesDisplayData"', '{', block);
    const nearby = Math.max(0, block - 20000);
    const keysAt = html.lastIndexOf('"dimensions"', block) >= nearby ? html.lastIndexOf('"dimensions"', block) : html.indexOf('"dimensions"', block);
    const keys = keysAt >= 0 && Math.abs(keysAt - block) < 20000 ? jsonAfter(html, '"dimensions"', '[', keysAt) : null;
    if (!map || typeof map !== 'object' || !Array.isArray(keys) || !keys.length || keys.length > 4) return null;
    const names = keys.map(key => {
      const label = /^[a-z_]{1,40}$/.test(key) ? text(doc.querySelector(`#inline-twister-dim-title-${key}`)).split(':')[0] : '';
      return clip(label || String(key).replace(/_name$/, '').replace(/_/g, ' ').replace(/\w/g, c => c.toUpperCase()), 40);
    });
    if (names.some(name => !name)) return null;
    const photos = variantPhotos(html, block);
    const options = [];
    for (const [asin, values] of Object.entries(map)) {
      if (!ASIN.test(asin) || !Array.isArray(values) || values.length !== names.length) continue;
      const option = { asin, values: values.map(value => clip(value, 80) ?? '') };
      if (photos.has(asin)) option.image = photos.get(asin);
      options.push(option);
      if (options.length >= MAX_VARIANTS) break;
    }
    if (options.length <= 1) return null;
    const before = html.lastIndexOf('"variationValues"', block), after = html.indexOf('"variationValues"', block);
    const orderAt = before >= nearby ? before : after >= 0 && after - block < 20000 ? after : -1;
    const ordered = orderAt >= 0 ? jsonAfter(html, '"variationValues"', '{', orderAt) : null;
    const choices = keys.map((key, i) => variantChoices(doc, key, new Set(options.map(o => o.values[i])), ordered?.[key]));
    return { dimensions: names, options, choices };
  }
  const MAX_VARIANTS = 300;

  /**
   * Each value of one dimension in the order Amazon shows it, with the photo on its tile when the tile has one:
   * the twister tiles first, then Amazon's own value list. Only values some option has are kept.
   */
  function variantChoices(doc, key, known, ordered) {
    const choices = [];
    const add = (value, image) => {
      value = clip(value, 80);
      const seen = value && choices.find(choice => choice.value === value);
      if (seen) { seen.image ??= image; return; }
      if (value && known.has(value) && choices.length < MAX_VARIANTS) choices.push({ value, image: image ?? null });
    };
    if (/^[a-z_]{1,40}$/.test(key)) {
      for (const tile of doc.querySelectorAll(`#inline-twister-expander-content-${key} li, #variation_${key} li`)) {
        const img = tile.querySelector('img');
        add(img?.getAttribute('alt') || text(tile.querySelector('.swatch-title-text-display, .swatch-title-text')) || tile.getAttribute('title')?.replace(/^Click to select /, ''), img ? imgId(img) : null);
      }
    }
    if (Array.isArray(ordered)) ordered.forEach(value => typeof value === 'string' && add(value, null));
    return choices;
  }

  /**
   * ASIN → the main photo of that variant, from the image block's per-variant galleries ("colorImages", keyed by
   * the variant's joined values, and "colorToAsin", which maps the same keys to ASINs). Empty when a page has neither.
   */
  function variantPhotos(html, near) {
    const photos = new Map();
    const at = html.indexOf('"colorToAsin"', Math.max(0, near - 400000));
    if (at < 0) return photos;
    const asins = jsonAfter(html, '"colorToAsin"', '{', at);
    const galleries = jsonAfter(html, '"colorImages"', '{', at, 3000000);
    if (!asins || typeof asins !== 'object' || !galleries || typeof galleries !== 'object') return photos;
    for (const [key, entry] of Object.entries(asins)) {
      const asin = entry?.asin, gallery = galleries[key];
      if (!ASIN.test(asin ?? '') || !Array.isArray(gallery) || photos.has(asin)) continue;
      const photo = gallery.find(image => image?.variant === 'MAIN') ?? gallery[0];
      const id = imageId(photo?.hiRes) || imageId(photo?.large);
      if (id) photos.set(asin, id);
    }
    return photos;
  }

  function productDetails(doc) {
    const rows = [];
    const push = (label, value) => {
      label = clip(label?.replace(/[:‎‏]/g, ''), 60);
      value = clip(value?.replace(/\s*See more$/, '').replace(/[‎‏]/g, ''), 300);
      if (label && value && !/customer reviews|best sellers rank/i.test(label) && !rows.some(([existing]) => existing === label) &&
          rows.length < 12) rows.push([label, value]);
    };
    for (const row of doc.querySelectorAll('#productOverview_feature_div tr')) {
      const cells = row.querySelectorAll('td');
      if (cells.length >= 2) push(text(cells[0]), text(cells[1]));
    }
    // Most listings now put their specs in #prodDetails expander tables, which carry no section ids.
    for (const row of doc.querySelectorAll('#productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr, #prodDetails table.prodDetTable tr')) {
      push(text(row.querySelector('th')), text(row.querySelector('td')));
    }
    for (const item of doc.querySelectorAll('#detailBullets_feature_div li')) {
      const spans = item.querySelectorAll('.a-list-item > span');
      if (spans.length >= 2) push(text(spans[0]), text(spans[1]));
    }
    return rows;
  }

  function isSubscribeNode(node) {
    return Boolean(node?.closest?.('[id*="sns" i], [id*="subscribe" i], [data-feature-name*="sns" i], [data-csa-c-slot-id*="sns" i]'));
  }

  function productCoupon(doc) {
    const roots = ['#promoPriceBlockMessage_feature_div', '#apex_desktop', '#corePriceDisplay_desktop_feature_div', '#desktop_buybox', '#buybox'];
    const leaf = 'span[id^="couponText"]:not(.aok-hidden), label[id^="couponText"]:not(.aok-hidden), .couponLabelText:not(.aok-hidden), span[id^="donepctch"]:not(.aok-hidden)';
    for (const rootSel of roots) {
      for (const container of doc.querySelectorAll(rootSel)) {
        if (isSubscribeNode(container) || container.closest('.aok-hidden')) continue;
        for (const node of container.querySelectorAll(leaf)) {
          if (isSubscribeNode(node) || node.closest('.aok-hidden')) continue;
          const raw = text(node)
            .replace(/(?:\s*\.\s*)?(?:Shop items\s*\|\s*)?Terms\.?$/i, '')
            .replace(/^Coupon:\s*/i, '')
            .trim();
          if (!raw || /subscribe\s*(?:&|and)\s*save/i.test(raw)) continue;
          if (!/(?:coupon|save|apply|\$|%)/i.test(raw)) continue;
          return clip(raw, 80);
        }
      }
    }
    return null;
  }

  /**
   * Amazon's "Frequently returned item" warning. The page carries one hidden badge per offer (NEW_1_ripers_badge,
   * USED_1_…) and a script shows the chosen offer's, so `aok-hidden` says nothing; the new offer's is the one to read.
   */
  function productReturns(doc) {
    const places = '#buyingOptionRipersBadge_feature_div, #buyingOptionRipersInlineBadge_feature_div, #productNostosBadge_feature_div';
    for (const place of doc.querySelectorAll(places)) {
      const offers = [...place.querySelectorAll('[id$="_ripers_badge"]')];
      for (const badge of offers.length ? offers.filter(offer => offer.id.startsWith('NEW')) : [place]) {
        const heading = badge.querySelector('[class*="badge-title"]');
        const title = clip(text(heading) || text(badge), 80);
        if (!title || !/^frequently returned/i.test(title)) continue;
        let note = '';
        for (let node = heading?.nextElementSibling; node; node = node.nextElementSibling) note += ` ${text(node)}`;
        return { title, note: clip(note, 160) };
      }
    }
    return null;
  }

  function isOneTimeBuyable(doc) {
    for (const button of doc.querySelectorAll('#add-to-cart-button, input[name="submit.add-to-cart"]')) {
      if (button.disabled || button.getAttribute('name') !== 'submit.add-to-cart') continue;
      if (isSubscribeNode(button)) continue;
      const form = button.form;
      if (form) {
        if (isSubscribeNode(form)) continue;
        const isSns = form.querySelector('input[name="isSNS"]')?.value;
        const delivery = form.querySelector('input[name="deliveryOption"]:checked, input[type="hidden"][name="deliveryOption"]')?.value;
        if (/^(?:true|1)$/i.test(String(isSns ?? '')) || /^sns$/i.test(String(delivery ?? ''))) continue;
      }
      return true;
    }
    return false;
  }

  function parseProduct(doc, html, asin) {
    const title = clip(text(doc.querySelector('#productTitle')), 300);
    if (!title) return null;
    const byline = text(doc.querySelector('#bylineInfo'));
    const details = productDetails(doc);
    const brand = clip(byline.replace(/^Visit the\s+/i, '').replace(/\s+Store$/i, '').replace(/^Brand:\s*/i, ''), 80) ??
      details.find(([label]) => label === 'Brand')?.[1] ?? null;
    // The first "price to pay" is the one-time price; skip per-unit prices and later accordion offers.
    const priceSelectors = [
      '#corePriceDisplay_desktop_feature_div .apex-pricetopay-value',
      '#corePrice_feature_div .apex-pricetopay-value',
      '#corePriceDisplay_desktop_feature_div .priceToPay',
      '#corePrice_feature_div .a-price:not([data-a-strike]):not(.apex-priceperunit-value)',
      '#corePrice_desktop .a-price:not([data-a-strike]):not(.apex-priceperunit-value)',
      '#apex_desktop .a-price:not([data-a-strike]):not(.apex-priceperunit-value)',
      '#tp_price_block_total_price_ww',
    ];
    let price = null;
    for (const selector of priceSelectors) {
      const node = doc.querySelector(selector);
      price = money(text(node?.querySelector('.a-offscreen')) || text(node));
      if (price != null) break;
    }
    let listPrice = priceFrom(doc, ['#corePriceDisplay_desktop_feature_div .apex-basisprice-value .a-offscreen', '.basisPrice .a-offscreen', '#corePrice_desktop .a-text-price[data-a-strike] .a-offscreen']);
    if (listPrice != null && (price == null || listPrice <= price)) listPrice = null;

    const bullets = [];
    for (const node of doc.querySelectorAll('#feature-bullets li:not(#replacementPartsFitmentBullet) span.a-list-item, #productFactsDesktopExpander li span.a-list-item')) {
      const bullet = clip(text(node), 500);
      if (bullet && !bullets.includes(bullet) && bullets.length < 10) bullets.push(bullet);
    }
    const availabilityNode = doc.querySelector('#availability');
    const availability = clip(first(doc, ['#availability > span', '#availability .a-color-success', '#availability .a-color-price', '#outOfStock .a-color-price']) || text(availabilityNode), 120);
    // One-time buyability is verified via isOneTimeBuyable() to exclude Subscribe & Save forms.
    const offer = name => clip(first(doc, [
      `.offer-display-feature-text[offer-display-feature-name="desktop-${name}-info"] .offer-display-feature-text-message`,
      `.offer-display-feature-text[offer-display-feature-name="desktop-${name}-info"]`,
    ]), 80);

    return {
      asin, title, brand,
      price, listPrice,
      coupon: productCoupon(doc),
      returns: productReturns(doc),
      rating: rating(doc.querySelector('#acrPopover')?.getAttribute('title') || text(doc.querySelector('#acrPopover .a-icon-alt'))),
      reviews: count(text(doc.querySelector('#acrCustomerReviewText'))),
      images: productImages(doc, html),
      bullets,
      details,
      breadcrumbs: [...doc.querySelectorAll('#wayfinding-breadcrumbs_feature_div li a')].map(node => clip(text(node), 60)).filter(Boolean).slice(0, 6),
      availability,
      buyable: isOneTimeBuyable(doc),
      soldBy: offer('merchant'),
      shipsFrom: offer('fulfiller'),
      variants: productVariants(doc, html),
    };
  }

  // Product pages are 2–3 MB, but everything parseProduct needs sits in the first 55–65%: the buy box,
  // gallery data, overview, twister, bullets, then the detail specs. "Important information" and then customer
  // reviews follow the specs, so any of them marks the end. Returns a check for the growing HTML that says when
  // to stop downloading: once all three groups have appeared, plus a margin so the last sections close. Pages
  // missing any group are read to the end, so unusual layouts lose nothing. Books have no bullets, so the
  // overview (next to them on every layout) stands in for the first group.
  const PRODUCT_MARKERS = [['id="feature-bullets"', 'id="productFactsDesktopExpander"', 'id="productOverview_feature_div"'],
    ["'colorImages'"],
    ['id="detailBullets_feature_div"', 'id="productDetails_techSpec_section_1"', 'id="productDetails_detailBullets_sections1"',
      'id="importantInformation_feature_div"', 'id="customer-reviews_feature_div"']];
  const PRODUCT_MARGIN = 128 * 1024;
  function productCutoff() {
    const found = PRODUCT_MARKERS.map(() => -1);
    let scanned = 0;
    return html => {
      const from = Math.max(0, scanned - 64);
      scanned = html.length;
      PRODUCT_MARKERS.forEach((options, i) => {
        if (found[i] >= 0) return;
        for (const marker of options) {
          const at = html.indexOf(marker, from);
          if (at >= 0) { found[i] = at; return; }
        }
      });
      return found.every(at => at >= 0) && html.length >= Math.max(...found) + PRODUCT_MARGIN;
    };
  }

  root.BareParse = { parseSearch, parseFilters, parseProduct, productCutoff, detectBlock, money, rating, count, imageId, text, validRh, SORTS, ASIN, IMAGE_ID };
})(globalThis);
