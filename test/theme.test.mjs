import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const source = await readFile(new URL('../public/theme.js', import.meta.url), 'utf8');
const css = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
const key = 'bare-theme-v1';

function boot(t, { saved, dark = false, unavailableStorage = false, url = 'https://example.test/amazon-debloated/', shopping = '{"cart":[{"id":"B012345678","quantity":2}]}' } = {}) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  let onSystemChange;
  const media = { matches: dark, addEventListener: (name, callback) => { if (name === 'change') onSystemChange = callback; } };
  w.matchMedia = () => media;
  if (saved !== undefined) w.localStorage.setItem(key, saved);
  if (shopping !== null) w.localStorage.setItem('bare-shopping-v1', shopping);
  if (unavailableStorage) Object.defineProperty(w, 'localStorage', { get() { throw new Error('Storage denied'); } });
  w.eval(source);
  const initialTheme = w.document.documentElement.dataset.theme;
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  const swatches = [...w.document.querySelectorAll('[data-theme-choice]')];
  return {
    w, initialTheme, shopping,
    theme: () => w.document.documentElement.dataset.theme,
    chosen: () => swatches.filter(s => s.getAttribute('aria-pressed') === 'true').map(s => s.dataset.themeChoice).join(),
    choose(value) { swatches.find(s => s.dataset.themeChoice === value).click(); },
    system(value) { media.matches = value; onSystemChange(); },
  };
}

test('defaults to system appearance and follows live system changes', t => {
  const app = boot(t, { dark: true });
  assert.equal(app.initialTheme, 'dark');
  assert.equal(app.chosen(), 'system');
  app.system(false);
  assert.equal(app.theme(), 'light');
  app.choose('dark');
  app.system(true); app.system(false);
  assert.equal(app.theme(), 'dark');
  app.choose('system');
  assert.equal(app.theme(), 'light');
});

test('every explicit theme persists, restores before page rendering, and preserves cart data', t => {
  for (const theme of ['light', 'dark', 'sand', 'black']) {
    const app = boot(t);
    app.choose(theme);
    assert.equal(app.theme(), theme);
    assert.equal(app.w.localStorage.getItem(key), theme);
    assert.equal(app.w.localStorage.getItem('bare-shopping-v1'), app.shopping);
    const reload = boot(t, { saved: theme, dark: true });
    assert.equal(reload.initialTheme, theme);
    assert.equal(reload.chosen(), theme);
    // The browser's own bars match the page: theme.js repeats each theme's --bg from styles.css.
    const block = theme === 'light' ? css.slice(css.indexOf(':root {')) : css.slice(css.indexOf(`:root[data-theme="${theme}"]`));
    assert.equal(reload.w.document.querySelector('meta[name="theme-color"]').content, block.match(/--bg: (#[a-f0-9]{6})/)[1]);
  }
});

test('theme storage events sync other tabs and clearing preferences restores system appearance', t => {
  const app = boot(t, { saved: 'sand', dark: true });
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key, newValue: 'black' }));
  assert.equal(app.theme(), 'black');
  assert.equal(app.chosen(), 'black');
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: 'unrelated', newValue: 'light' }));
  assert.equal(app.theme(), 'black');
  app.w.dispatchEvent(new app.w.StorageEvent('storage', { key: null, newValue: null }));
  assert.equal(app.theme(), 'dark');
  assert.equal(app.chosen(), 'system');
});

test('a saved Ocean choice, from before Black replaced it, opens as Black', t => {
  const app = boot(t, { saved: 'ocean' });
  assert.equal(app.initialTheme, 'black');
  assert.equal(app.chosen(), 'black');
});

test('invalid saved values and unavailable storage leave theme controls usable', t => {
  for (const saved of ['__proto__', 'invalid']) {
    const app = boot(t, { saved, dark: true });
    assert.equal(app.theme(), 'dark');
    assert.equal(app.chosen(), 'system');
  }
  const app = boot(t, { unavailableStorage: true });
  assert.equal(app.theme(), 'light');
  assert.doesNotThrow(() => app.choose('black'));
  assert.equal(app.theme(), 'black');
});

test('image preconnect runs only when Amazon photos may show, never on the privacy page', t => {
  const withPhoto = '{"products":[{"id":"B012345678","image":"71k0d1eTetL"}]}';
  const preconnect = app => app.w.document.head.querySelector('link[rel="preconnect"]')?.href ?? null;
  assert.equal(preconnect(boot(t)), null);
  assert.equal(preconnect(boot(t, { shopping: withPhoto })), 'https://m.media-amazon.com/');
  assert.equal(preconnect(boot(t, { url: 'https://example.test/#/search?q=lamp' })), 'https://m.media-amazon.com/');
  assert.equal(preconnect(boot(t, { url: 'https://example.test/#/product/B012345678' })), 'https://m.media-amazon.com/');
  assert.equal(preconnect(boot(t, { url: 'https://example.test/#/settings', shopping: withPhoto })), 'https://m.media-amazon.com/', 'saved photos show behind the window');
  assert.equal(preconnect(boot(t, { url: 'https://example.test/#/diagnostics' })), null, 'nothing saved, nothing to show');
  for (const url of ['https://example.test/privacy.html', 'https://example.test/privacy']) {
    assert.equal(preconnect(boot(t, { url, shopping: withPhoto })), null, url);
  }
});
