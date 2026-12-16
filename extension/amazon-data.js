// Bare Bridge data layer: fetch an allowlisted Amazon page with the user's own session and parse it
// into a DTO. Runs where DOMParser exists: the offscreen document (Chromium) or the event page (Firefox).
(function (root) {
  const ORIGIN = 'https://www.amazon.com';
  const { parseSearch, parseProduct, productCutoff, detectBlock, validRh, SORTS, ASIN } = root.BareParse;

  class BridgeError extends Error {
    constructor(code) { super(code); this.code = code; }
  }

  function pageUrl(kind, params) {
    if (kind === 'search') {
      const query = new URLSearchParams({ k: params.q });
      if (params.rh && validRh(params.rh)) query.set('rh', params.rh);
      if (params.page > 1) query.set('page', String(params.page));
      if (params.sort && SORTS.includes(params.sort)) query.set('s', params.sort);
      return `${ORIGIN}/s?${query}`;
    }
    if (kind === 'product' && ASIN.test(params.asin)) return `${ORIGIN}/dp/${params.asin}`;
    throw new BridgeError('bad-request');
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

  async function fetchPage(url, stopWhen) {
    let response;
    try {
      response = await fetch(url, { credentials: 'include', redirect: 'follow', signal: AbortSignal.timeout(15000) });
    } catch {
      throw new BridgeError('unavailable');
    }
    if (new URL(response.url).origin !== ORIGIN) {
      await response.body?.cancel?.().catch(() => {});
      throw new BridgeError('unavailable');
    }
    const earlyBlock = detectBlock({ status: response.status, url: response.url, html: '' });
    // On 503/429 we still read the small HTML body so CAPTCHA/verify pages aren't misclassified as 'busy'.
    if (earlyBlock && earlyBlock !== 'busy') {
      await response.body?.cancel?.().catch(() => {});
      throw new BridgeError(earlyBlock);
    }
    const html = await readHtml(response, earlyBlock ? null : stopWhen).catch(() => { throw new BridgeError('unavailable'); });
    const blocked = detectBlock({ status: response.status, url: response.url, html });
    if (blocked) throw new BridgeError(blocked);
    return { html, doc: new DOMParser().parseFromString(html, 'text/html') };
  }

  async function fetchAndParse(kind, params) {
    const { html, doc } = await fetchPage(pageUrl(kind, params), kind === 'product' ? productCutoff() : null);
    const data = kind === 'search' ? parseSearch(doc, params) : parseProduct(doc, html, params.asin);
    if (!data) throw new BridgeError(kind === 'product' ? 'not-found' : 'unavailable');
    return data;
  }

  root.BareData = { fetchAndParse, BridgeError };
})(globalThis);
