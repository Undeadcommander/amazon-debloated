// Folding panels and the product's full screen. On wide screens the products (left) and the cart fold to a slim rail,
// and the product can fill the window. The product's own sections (About this item, Details) fold on every screen.
// Each is a class on <body>; styles.css does the rest. What is folded is remembered on this device, full screen is not.
// A small classic script right after the header, so a folded panel is folded from the first frame.
{
  const KEY = 'bare-panels-v1', FOLDS = ['fold-left', 'fold-cart', 'fold-about', 'fold-specs'];
  const { body, documentElement: root } = document, on = name => body.classList.contains(name);
  try { for (const name of JSON.parse(localStorage.getItem(KEY)) ?? []) if (FOLDS.includes(name)) body.classList.add(name); } catch { /* everything stays open */ }
  const set = (name, value) => {
    body.classList.toggle(name, value);
    try { localStorage.setItem(KEY, JSON.stringify(FOLDS.filter(on))); } catch { /* only for this visit */ }
  };

  let moves = 0;
  /** Makes a change of layout; the panels glide to their new places where the browser can and motion is welcome. */
  function move(change) {
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return change();
    const id = ++moves;
    root.classList.add('moving');
    const transition = document.startViewTransition(change);
    transition.ready.catch(() => { /* skipped: the change itself still happened */ });
    transition.finished.finally(() => { if (id === moves) root.classList.remove('moving'); });
  }
  const focus = selector => document.querySelector(selector)?.focus({ preventScroll: true });
  const fold = (name, value) => move(() => {
    set(name, value);
    focus(`[data-action="${name}"][aria-expanded="${!value}"]`); // the button that undoes it
  });
  const full = value => move(() => {
    body.classList.toggle('full', value);
    focus(value ? '.full-exit' : '.full-toggle');
  });

  document.addEventListener('click', event => {
    const button = event.target.closest('button[data-action]'), action = button?.dataset.action;
    if (action === 'full') full(!on('full'));
    else if (action === 'fold-left' || action === 'fold-cart') fold(action, button.getAttribute('aria-expanded') === 'true');
    else if (event.target.closest('.brand')) set('fold-left', false);
  });
  document.addEventListener('toggle', event => { // the product's own sections
    const { dataset, open } = event.target;
    if (dataset?.fold && on(`fold-${dataset.fold}`) === open) set(`fold-${dataset.fold}`, !open);
  }, true);

  // A new search shows its results, and only a product stays in full screen.
  const query = hash => /^#\/search\?/.test(hash) ? new URLSearchParams(hash.slice(9)).get('q') : null;
  let last = query(location.hash) ?? query(history.state?.behind ?? ''); // after a reload on a product: the search behind it
  document.addEventListener('submit', event => { if (event.target.id === 'search-form' && on('fold-left')) set('fold-left', false); });
  addEventListener('hashchange', () => {
    const now = query(location.hash);
    if (now && now !== last && on('fold-left')) set('fold-left', false);
    last = now ?? last;
    if (!location.hash.startsWith('#/product/')) body.classList.remove('full');
  });
  // Before the app's own keys: "/" goes to the search box, which full screen hides.
  addEventListener('keydown', event => {
    if (!on('full') || document.querySelector('dialog[open], .pop.show')) return;
    if (event.key === 'Escape') { event.preventDefault(); full(false); }
    else if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) body.classList.remove('full');
  }, true);
  window.matchMedia?.('(min-width: 861px)').addEventListener?.('change', () => {
    if (!on('full')) return;
    const lost = document.activeElement === document.body || document.activeElement?.matches('.full-exit');
    body.classList.remove('full');
    if (lost) for (const pane of ['#mid', '#left']) focus(pane); // narrow windows show one of them, and no full screen button
  });
}
