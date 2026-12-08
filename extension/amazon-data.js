// Bare Bridge data layer: fetch an allowlisted Amazon page with the user's own session and parse it
// into a DTO. Runs where DOMParser exists: the offscreen document (Chromium) or the event page (Firefox).
(function (root) {
  const ORIGIN = 'https://www.amazon.com';
  const { parseSearch, parseProduct, detectBlock, SORTS, ASIN } = root.BareParse;

  class BridgeError extends Error {
    constructor(code) { super(code); this.code = code; }
  }

  function pageUrl(kind, params) {
    if (kind === 'search') {
      const query = new URLSearchParams({ k: params.q });
      if (params.page > 1) query.set('page', String(params.page));
      if (params.sort && SORTS.includes(params.sort)) query.set('s', params.sort);
      return `${ORIGIN}/s?${query}`;
    }
    if (kind === 'product' && ASIN.test(params.asin)) return `${ORIGIN}/dp/${params.asin}`;
    throw new BridgeError('bad-request');
  }

  async function fetchPage(url) {
    let response;
    try {
      response = await fetch(url, { credentials: 'include', redirect: 'follow', signal: AbortSignal.timeout(15000) });
    } catch {
      throw new BridgeError('unavailable');
    }
    const html = await response.text().catch(() => { throw new BridgeError('unavailable'); });
    if (new URL(response.url).origin !== ORIGIN) throw new BridgeError('unavailable');
    const blocked = detectBlock({ status: response.status, url: response.url, html });
    if (blocked) throw new BridgeError(blocked);
    return { html, doc: new DOMParser().parseFromString(html, 'text/html') };
  }

  async function fetchAndParse(kind, params) {
    const { html, doc } = await fetchPage(pageUrl(kind, params));
    const data = kind === 'search' ? parseSearch(doc, params) : parseProduct(doc, html, params.asin);
    if (!data) throw new BridgeError(kind === 'product' ? 'not-found' : 'unavailable');
    return data;
  }

  root.BareData = { fetchAndParse, BridgeError };
})(globalThis);
