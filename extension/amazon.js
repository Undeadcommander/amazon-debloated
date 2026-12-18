(async () => {
  const origin = 'https://www.amazon.com';
  const cartUrl = `${origin}/gp/cart/view.html`;
  const cartPaths = new Set(['/gp/cart/view.html', '/cart', '/cart/']);
  if (location.origin !== origin || !cartPaths.has(location.pathname)) return;

  const asinPattern = /^[A-Z0-9]{10}$/;
  const endpointPattern = /^\/cart\/add-to-cart(?:\/ref=[A-Za-z0-9_-]+)?$/;
  const quantityFields = ['quantity', 'items[0.base][quantity]'];
  const nativeFields = new Set([
    'anti-csrftoken-a2z', 'items[0.base][customerVisiblePrice][amount]',
    'items[0.base][customerVisiblePrice][currencyCode]', 'items[0.base][customerVisiblePrice][displayString]',
    'items[0.base][asin]', 'clientName', 'items[0.base][offerListingId]', 'pageLoadTimestampUTC',
    'offerListingID', 'session-id', 'ASIN', 'isMerchantExclusive', 'merchantID', 'isAddon', 'nodeID',
    'sellingCustomerID', 'qid', 'sr', 'storeID', 'tagActionCode', 'viewID', 'rebateId', 'ctaDeviceType',
    'ctaPageType', 'usePrimeHandler', 'smokeTestEnabled', 'rsid', 'sourceCustomerOrgListID',
    'sourceCustomerOrgListItemID', 'wlPopCommand', 'submit.add-to-cart', 'pipelineType',
    'isEligibilityLogicDisabled', ...quantityFields,
  ]);

  function element(tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }

  function overlay() {
    const panel = element('section');
    const title = element('h2', 'Bare cart transfer');
    const status = element('p', 'Preparing to add items to your Amazon cart…');
    const details = element('div');
    panel.id = 'bare-cart-transfer';
    title.id = 'bare-cart-transfer-title';
    panel.setAttribute('aria-labelledby', title.id);
    status.setAttribute('role', 'status');
    panel.append(title, status, details);
    document.body.append(panel);
    return { status, details };
  }

  function report(view, status, remaining) {
    view.status.textContent = status;
    const list = element('ul');
    for (const { id, quantity, reason } of remaining) {
      const row = element('li');
      const listing = element('a', `Open Amazon listing for ${id}`);
      listing.href = `${origin}/dp/${id}`;
      listing.target = '_blank';
      listing.rel = 'noopener noreferrer';
      row.append(`${quantity} × ${id} not confirmed. ${reason} `, listing);
      list.append(row);
    }
    const refresh = element('a', 'See refreshed Amazon cart');
    refresh.href = cartUrl;
    view.details.replaceChildren(list, refresh);
  }

  function amazonFetch(url, options = {}) {
    return fetch(url, {
      mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
      redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000),
      ...options,
    });
  }

  function cartFormCutoff() {
    let buttonAt = -1;
    let formEnd = -1;
    let scanned = 0;
    return html => {
      // If a Subscribe & Save accordion appears before the one-time buy box, don't cut off on it.
      if (buttonAt < 0) {
        let searchFrom = Math.max(0, scanned - 64);
        for (;;) {
          const at = html.indexOf('id="add-to-cart-button"', searchFrom);
          if (at < 0) break;
          const prior = html.slice(Math.max(0, at - 4096), at);
          const inSnsContext = /snsAccordion|subscribeAndSave|id="sns/i.test(prior) &&
            !/desktop_qualifiedBuyBox|oneTimeBuyBox|newAccordionRow_0/i.test(prior.slice(prior.search(/snsAccordion|subscribeAndSave|id="sns/i)));
          if (!inSnsContext) { buttonAt = at; break; }
          searchFrom = at + 23;
        }
      }
      if (buttonAt >= 0 && formEnd < 0) formEnd = html.indexOf('</form>', Math.max(buttonAt, Math.max(0, scanned - 64)));
      scanned = html.length;
      return formEnd >= 0 && html.length >= formEnd + 32768;
    };
  }

  async function readHtml(response, stopWhen) {
    if (!stopWhen || typeof response.body?.getReader !== 'function') return response.text();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let html = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        html += decoder.decode(value, { stream: true });
        if (stopWhen(html)) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
      html += decoder.decode();
      return html;
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }
  }

  // Amazon wants a person (robot check, sign-in, throttling): more requests now would only deepen the block.
  class AmazonBlock extends Error {}
  const blockedStatus = status => status === 503 || status === 429;

  // Sign-in, captcha, and the 200-status "Click the button below to continue shopping" page (a validateCaptcha form).
  function needsAttention(page) {
    return Boolean(page.querySelector('#ap_email, #signInSubmit, #captchacharacters, form[action*="validateCaptcha"]'));
  }

  // Error messages from here are shown to the person, so they say what Amazon actually did.
  async function readPage(url, acceptsPath, stopWhen) {
    let response;
    try {
      response = await amazonFetch(url);
    } catch (error) {
      throw new Error(error?.name === 'TimeoutError' ? 'Amazon took too long to answer'
        : 'Amazon redirected or blocked the request');
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new (blockedStatus(response.status) ? AmazonBlock : Error)(`Amazon answered with HTTP ${response.status}`);
    }
    const finalUrl = new URL(response.url);
    if (finalUrl.origin !== origin || !acceptsPath(finalUrl.pathname)) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('Amazon returned a different page');
    }
    const html = await readHtml(response, stopWhen);
    // Akamai's bm-verify interstitial is a script-only page, so check the markup as the worker's detectBlock does.
    if (/bm-verify|\/_sec\/verify|validateCaptcha|opfcaptcha/.test(html)) throw new AmazonBlock('Amazon asked for a verification');
    const page = new DOMParser().parseFromString(html, 'text/html');
    if (needsAttention(page)) throw new AmazonBlock('Amazon asked for a sign-in or verification');
    return page;
  }

  // Totals the active cart lines of the ASINs being transferred. Lines for other products are skipped
  // rather than validated: a signed-in cart can hold lines Bare can't read (bundles, gift cards,
  // unavailable items), and those must not block a transfer that doesn't touch them.
  function cartQuantities(page, ids) {
    if (needsAttention(page)) throw new AmazonBlock('Amazon asked for a sign-in or verification');
    const active = page.querySelector('#sc-active-cart');
    const rows = active?.querySelectorAll('[data-itemtype="active"]') ?? [];
    if (!rows.length) {
      if (page.querySelector('#sc-empty-cart')) return new Map();
      throw new Error('Amazon’s cart page wasn’t recognized');
    }
    const quantities = new Map();
    for (const row of rows) {
      const { asin, quantity } = row.dataset;
      if (!ids.has(asin)) continue;
      const count = Number(quantity);
      const total = (quantities.get(asin) ?? 0) + count;
      if (!/^\d+$/.test(quantity ?? '') || count < 1 || !Number.isSafeInteger(total)) {
        throw new Error(`Amazon’s cart line for ${asin} wasn’t readable`);
      }
      quantities.set(asin, total);
    }
    return quantities;
  }

  function isCartPage(page) {
    return Boolean(page.querySelector('#sc-active-cart, #sc-empty-cart'));
  }

  async function readCart(ids) {
    return cartQuantities(await readPage(cartUrl, path => cartPaths.has(path)), ids);
  }

  function isSubscribeNode(node) {
    return Boolean(node?.closest?.('[id*="sns" i], [id*="subscribe" i], [data-feature-name*="sns" i], [data-csa-c-slot-id*="sns" i]'));
  }

  function isSubscribeForm(form) {
    if (!form) return false;
    if (isSubscribeNode(form)) return true;
    const isSns = form.querySelector('input[name="isSNS"]')?.value;
    const delivery = form.querySelector('input[name="deliveryOption"]:checked, input[type="hidden"][name="deliveryOption"]')?.value;
    return /^(?:true|1)$/i.test(String(isSns ?? '')) || /^sns$/i.test(String(delivery ?? ''));
  }

  async function prepareItem({ id, quantity }) {
    const productPath = `/dp/${id}`;
    const productUrl = `${origin}${productPath}`;
    let page;
    try {
      page = await readPage(productUrl, path => path === productPath || path.startsWith(`${productPath}/ref=`), cartFormCutoff());
    } catch (error) {
      throw new (error instanceof AmazonBlock ? AmazonBlock : Error)(`Could not read the Amazon listing: ${error.message}.`);
    }

    const candidates = [...page.querySelectorAll('#add-to-cart-button, input[name="submit.add-to-cart"]')];
    const button = candidates.find(el => !el.matches(':disabled') && el.name === 'submit.add-to-cart' &&
      !isSubscribeNode(el) && !isSubscribeForm(el.form)) ??
      candidates.find(el => !isSubscribeNode(el) && !isSubscribeForm(el.form)) ??
      candidates[0];
    const form = button?.form;
    if (button && (isSubscribeNode(button) || isSubscribeForm(form))) {
      throw new Error('Amazon only offered Subscribe & Save for this listing.');
    }
    if (!form || button.matches(':disabled') || button.name !== 'submit.add-to-cart' ||
        (button.getAttribute('formmethod') ?? form.method).toLowerCase() !== 'post') {
      throw new Error('Amazon did not offer its standard Add to Cart form.');
    }

    const action = button.getAttribute('formaction') ?? form.getAttribute('action') ?? '';
    const endpoint = URL.parse(action, productUrl);
    if (!endpoint || endpoint.origin !== origin || endpoint.username || endpoint.password ||
        !endpointPattern.test(endpoint.pathname)) {
      throw new Error('Amazon returned an unexpected Add to Cart address.');
    }

    const data = new FormData(form, button);
    if (/^(?:true|1)$/i.test(String(data.get('isSNS') ?? '')) || /^sns$/i.test(String(data.get('deliveryOption') ?? ''))) {
      throw new Error('Amazon only offered Subscribe & Save for this listing.');
    }
    if (!['ASIN', 'items[0.base][asin]'].every(field =>
      data.getAll(field).length === 1 && data.get(field) === id) ||
      !data.get('anti-csrftoken-a2z') ||
      !(data.get('offerListingID') || data.get('items[0.base][offerListingId]'))) {
      throw new Error('Amazon returned an unexpected product or checkout form.');
    }

    const picker = form.querySelector('select#quantity[name="quantity"]');
    if (!picker || picker.matches(':disabled') || !Array.from(picker.options).some(option =>
      option.value === String(quantity) && !option.matches(':disabled') && !option.closest('optgroup[disabled]'))) {
      throw new Error(`Amazon did not offer a quantity of ${quantity}.`);
    }

    // Amazon's shared form can include isBuyNow=1 even for this Add to Cart button.
    // Forward only the approved cart fields, leaving the Buy Now flag out.
    const body = new URLSearchParams();
    for (const [key, value] of data) {
      if (nativeFields.has(key) && typeof value === 'string') body.append(key, value);
    }
    for (const field of quantityFields) body.set(field, String(quantity));
    return { url: `${origin}${endpoint.pathname}`, body };
  }

  // current: this tab's freshly loaded cart, usable as the baseline when no other transfer ran since it
  // loaded. Reading it saves a request, and a real page load gets through where a background fetch may not.
  async function transfer(view, items, current) {
    view.status.textContent = 'Checking your existing Amazon cart…';
    const ids = new Set(items.map(item => item.id));
    let baseline;
    try {
      baseline = current && isCartPage(current) ? cartQuantities(current, ids) : await readCart(ids);
    } catch (error) {
      return report(view, `Bare couldn’t read your Amazon cart (${error.message}). Nothing was submitted. Check Amazon for a sign-in or verification prompt.`,
        items.map(item => ({ ...item, reason: 'Not submitted.' })));
    }

    view.status.textContent = items.length > 1
      ? `Preparing ${items.length} items from Amazon…`
      : 'Preparing item from Amazon…';
    const prepared = new Array(items.length);
    const stopped = 'Not submitted: Amazon asked for a sign-in or verification. Open Amazon, then try again.';
    let blocked = false;
    let cursor = 0;
    const concurrency = Math.min(3, items.length);
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        const item = items[index];
        if (blocked) {
          prepared[index] = { item, error: stopped };
          continue;
        }
        try {
          prepared[index] = { item, request: await prepareItem(item) };
        } catch (error) {
          if (error instanceof AmazonBlock) blocked = true;
          prepared[index] = { item, error: error.message };
        }
      }
    }));

    const outcomes = [];
    for (const [index, entry] of prepared.entries()) {
      const { item, request, error } = entry;
      if (error || blocked) {
        outcomes.push({ ...item, submitted: false, reason: error ?? stopped });
        continue;
      }
      view.status.textContent = `Adding item ${index + 1} of ${items.length} to Amazon…`;
      let reason = 'Amazon did not show the full requested increase.';
      try {
        const response = await amazonFetch(request.url, { method: 'POST', body: request.body, redirect: 'manual' });
        if (blockedStatus(response.status)) blocked = true;
        if (!response.ok) reason = 'Amazon did not confirm the add request.';
      } catch {
        reason = 'The add request did not complete; check the cart before adding manually.';
      }
      outcomes.push({ ...item, submitted: true, reason });
    }

    view.status.textContent = 'Verifying quantities in your Amazon cart…';
    let final;
    try {
      final = await readCart(ids);
    } catch (error) {
      return report(view, `Bare couldn’t verify the updated Amazon cart (${error.message}). Check Amazon for a sign-in or verification prompt, and review your cart before adding manually.`,
        outcomes.map(item => item.submitted ? { ...item, reason: 'The result of the add request is unknown.' } : item));
    }

    const remaining = [];
    for (const item of outcomes) {
      const increase = (final.get(item.id) ?? 0) - (baseline.get(item.id) ?? 0);
      const verified = item.submitted ? Math.max(0, increase) : 0;
      if (verified < item.quantity) remaining.push({ ...item, quantity: item.quantity - verified });
    }
    if (remaining.length) {
      return report(view, 'Bare couldn’t confirm every requested quantity. Review your Amazon cart before adding the remaining items manually.', remaining);
    }
    view.status.textContent = 'All requested quantities verified. Refreshing your Amazon cart…';
    location.reload();
  }

  let job;
  try { job = await chrome.runtime.sendMessage({ type: 'bare-cart:claim' }); } catch { return; }
  const items = job?.items;
  if (!Array.isArray(items) || !items.length || items.some(item =>
    typeof item?.id !== 'string' || !asinPattern.test(item.id) ||
    !Number.isSafeInteger(item.quantity) || item.quantity < 1) ||
    new Set(items.map(item => item.id)).size !== items.length) return;

  // A Web Lock is held until the promise its callback returns settles. In Firefox, a content script's
  // navigator.locks can't read the promise its callback returns ("Permission denied to access property
  // 'then'"), so the request fails at once and the lock is dropped. There, call the page's own lock manager
  // with page-made options and an exported callback that returns a page-made promise.
  function requestLock(name, { ifAvailable = false, timeout }, callback) {
    const page = window.wrappedJSObject;
    if (!page?.navigator?.locks || typeof exportFunction !== 'function' || typeof cloneInto !== 'function') {
      return navigator.locks.request(name, timeout ? { signal: AbortSignal.timeout(timeout) } : { ifAvailable }, callback);
    }
    const options = cloneInto({ ifAvailable }, page);
    if (timeout) options.signal = page.AbortSignal.timeout(timeout);
    return page.navigator.locks.request(name, options, exportFunction(lock => {
      const task = callback(lock);
      return task ? new page.Promise(exportFunction(resolve => { task.then(() => resolve(), () => resolve()); }, page)) : null;
    }, page));
  }

  // Runs one transfer at a time across this browser's Amazon tabs.
  // This tab's cart page is a fresh baseline only if no transfer (in any Amazon tab) finished after it loaded:
  // one that ran between this page's load and this tab taking the lock has already changed the cart.
  const DONE_KEY = 'bare-cart-transfer-done';
  const loadedFresh = () => {
    try { return !(Number(localStorage.getItem(DONE_KEY)) >= performance.timeOrigin); } catch { return false; }
  };
  const markDone = () => { try { localStorage.setItem(DONE_KEY, String(Date.now())); } catch { /* baselines are re-read */ } };

  async function exclusive(run) {
    if (!navigator.locks) return run(loadedFresh() ? document : null).finally(markDone);
    let task = null;
    const request = async (options, fresh) => {
      try {
        // One run per tab, however often the callback is called: in Firefox the page's own scripts could wrap
        // the page's navigator.locks.request that requestLock uses there.
        await requestLock('bare-amazon-cart-transfer', options, lock => lock && !task
          ? (task = run(fresh && loadedFresh() ? document : null).finally(markDone)) : null);
      } catch (error) {
        // The transfer reports its own outcome; a lock failure after it started is not one.
        if (!task) throw error;
      }
    };
    await request({ ifAvailable: true }, true);
    if (!task) {
      // Another tab's transfer may change the cart while this one waits, so re-read it afterwards.
      view.status.textContent = 'Waiting for access to your Amazon cart…';
      await request({ timeout: 60000 }, false);
    }
    return task;
  }

  const view = overlay();
  let started = false;
  try {
    await exclusive(current => {
      started = true;
      return transfer(view, items, current);
    });
  } catch {
    report(view, started ? 'Bare couldn’t finish the transfer. Review your Amazon cart before adding manually.' :
      'Bare couldn’t access your Amazon cart. Nothing was submitted.', items.map(item => ({ ...item,
      reason: started ? 'Check the cart for the final quantity.' : 'Not submitted.',
    })));
  }
})();
