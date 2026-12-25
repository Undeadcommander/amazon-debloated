// The settings window: Your data, How it works, Privacy and Diagnostics, each at its own address (#/settings, #/how,
// #/privacy, #/diagnostics) over whatever was on screen. Loaded on first use. Your data itself is data.js; the privacy
// text comes from privacy.html, which is also a page of its own, so there is one copy of it.
import { how } from './guide.js';
import { diagnosticsHtml } from './diagnostics.js';

const TABS = [['/settings', 'Your data'], ['/how', 'How it works'], ['/privacy', 'Privacy'], ['/diagnostics', 'Diagnostics']];

/** `app`: { el (the dialog), esc, icon, put, arrive, replaceHash, withData, rawBridge, bridgeLog, store }. */
export function createSettings({ el, esc, icon, put, arrive, replaceHash, withData, rawBridge, bridgeLog, store, win = globalThis }) {
  const { document, location, navigator } = win;
  let shown = null, ticket = 0, policy = null;
  el.innerHTML = `<nav aria-label="Settings">${TABS.map(([path, name]) => `<a href="#${path}">${name}</a>`).join('')}</nav><div class="win-main"><div class="win-head"><h2 id="window-title"></h2><button class="sq" data-action="close-window" aria-label="Close settings">${icon('close')}</button></div><div class="win-body scroll" id="window-body" tabindex="-1"></div></div>`;
  const nav = el.querySelector('nav'), body = el.querySelector('#window-body');

  // Tabs replace the address instead of adding to it, so one step back leaves the window.
  nav.addEventListener('click', event => {
    const link = event.target.closest('a');
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if (location.hash !== link.hash) replaceHash(link.hash);
  });

  async function privacy(id) {
    try {
      policy ??= win.fetch('./privacy.html').then(async response => {
        if (!response.ok) throw new Error('unavailable');
        const page = new win.DOMParser().parseFromString(await response.text(), 'text/html'), text = page.querySelector('.policy');
        // One level down, h3 first, so its headings sit under the window's title.
        for (const level of [3, 2]) for (const heading of text.querySelectorAll(`h${level}`)) heading.outerHTML = `<h${level + 1}>${heading.innerHTML}</h${level + 1}>`;
        for (const link of text.querySelectorAll('a')) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
        return `<p class="muted">${esc(page.querySelector('#updated').textContent)}</p>${text.outerHTML}`;
      });
      const html = await policy;
      if (id === ticket) put(body, html);
    } catch {
      policy = null;
      if (id === ticket) put(body, '<p>Couldn’t load the privacy page here. <a class="text-button" href="./privacy.html" target="_blank" rel="noopener">Open it in a new tab</a>.</p>');
    }
  }
  async function diagnostics(id) {
    const [ping, entries, estimate] = await Promise.all([
      rawBridge.request('ping', {}, { timeout: 1500 }).catch(() => null),
      store.count(),
      Promise.resolve(navigator.storage?.estimate?.()).catch(() => null),
    ]);
    if (id === ticket) put(body, diagnosticsHtml({ ping, entries, estimate, persistent: store.persistent, log: bridgeLog }, esc));
  }

  return {
    /** Opens the window at `path`, or refreshes it. */
    show(path) {
      const id = ++ticket, at = TABS.findIndex(tab => tab[0] === path), moved = shown !== path || !el.open;
      shown = path;
      nav.style.setProperty('--at', at);
      [...nav.children].forEach((link, i) => { if (i === at) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current'); });
      el.querySelector('#window-title').textContent = TABS[at][1];
      document.title = `${TABS[at][1]} — Bare`;
      const opening = !el.open;
      if (moved && path !== '/settings') put(body, path === '/how' ? how() : '<p class="muted" role="status">Loading…</p>');
      if (path === '/settings') void withData(data => { if (id === ticket) data.render(path); });
      if (path === '/privacy') void privacy(id);
      if (path === '/diagnostics') void diagnostics(id);
      if (opening) { el.showModal(); (nav.offsetWidth ? nav.children[at] : body).focus({ preventScroll: true }); }
      if (moved) { body.scrollTop = 0; if (!opening) arrive(body); }
    },
  };
}
