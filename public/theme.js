(() => {
  const key = 'bare-theme-v1';
  const colors = { light: '#dfe4d8', dark: '#0f1412', sand: '#e9d9b8', black: '#050505' }; // --bg in styles.css
  // Ocean was replaced by Black, so a saved Ocean choice opens as Black.
  const normalize = value => value === 'ocean' ? 'black' : value === 'system' || Object.hasOwn(colors, value) ? value : 'system';
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  let preference = 'system';
  try { preference = normalize(localStorage.getItem(key)); } catch { /* Use system appearance when storage is unavailable. */ }

  function apply() {
    const theme = preference === 'system' ? (media?.matches ? 'dark' : 'light') : preference;
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', colors[theme]);
    for (const choice of document.querySelectorAll('[data-theme-choice]')) choice.setAttribute('aria-pressed', String(choice.dataset.themeChoice === preference));
  }

  // Apply in the head so returning visitors see their saved colors immediately.
  apply();

  // Pictures come from Amazon's image server. When some are about to show, open that connection now, while the app's
  // scripts download, instead of after the first render. Nothing is sent: a preconnect carries no URL, cookie or referrer.
  try {
    const hash = location.hash;
    if (!/\/privacy(\.html)?$/i.test(location.pathname) && (
        /^#\/(search|product)/.test(hash) || localStorage.getItem('bare-shopping-v1')?.includes('"image":"'))) {
      document.head.append(Object.assign(document.createElement('link'), { rel: 'preconnect', href: 'https://m.media-amazon.com' }));
    }
  } catch { /* storage unavailable: images connect when they load */ }
  document.addEventListener('DOMContentLoaded', apply, { once: true });
  document.addEventListener('click', event => {
    const choice = event.target.closest?.('[data-theme-choice]');
    if (!choice) return;
    preference = normalize(choice.dataset.themeChoice);
    // The colors crossfade where the browser can, unless it asks for less motion.
    if (document.startViewTransition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) document.startViewTransition(apply); else apply();
    try { localStorage.setItem(key, preference); } catch { /* Keep the selected theme for this session. */ }
  });
  media?.addEventListener('change', () => { if (preference === 'system') apply(); });
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    preference = normalize(event.newValue);
    apply();
  });
})();
