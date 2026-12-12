// "Your data" (#/settings), backup files, cart links (#/import?cart=…) and the optional sync with Google. Loaded on first
// use, so the main script stays small. Backups and cart links never touch a server: a backup is a file the user keeps,
// and a cart link carries the cart in the URL fragment, which browsers never send anywhere.
import { STORAGE_KEY, MAX_ITEMS, MAX_PRODUCTS, MAX_LISTS, MAX_BACKUP_BYTES, makeBackup, readBackup, mergeStates, encodeCart, decodeCart } from './core.js';
import { createSyncPanel } from './sync-ui.js';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const NO_STORAGE = 'Could not save on this device, so nothing changed. Allow device storage and try again.';

export function mergeMessage({ added, skipped }) {
  const parts = [added.products && plural(added.products, 'product'), added.lists && plural(added.lists, 'list'), added.cart && plural(added.cart, 'cart item')].filter(Boolean);
  const left = skipped.products + skipped.lists + skipped.cart + skipped.items;
  return `${parts.length ? `Added ${parts.join(', ')}.` : 'Nothing new to add.'}${left ? ` ${left} ${left === 1 ? 'entry' : 'entries'} didn’t fit within Bare’s limits.` : ''}`;
}

/** `app` is the main script's state and helpers. `app.state` is live; assigning it re-points the app at new state. */
export function createDataTools(app) {
  const { main, dialog, esc } = app;
  const win = app.win || globalThis; // tests pass a jsdom window
  const { document, location, navigator } = win;
  const $ = selector => document.querySelector(selector);
  /** Saves `next` before showing it, so a failed write never leaves the page claiming a change it did not keep. */
  const commit = next => {
    try { win.localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { return false; }
    app.state = next;
    return true;
  };
  let pendingRestore = null; // a parsed backup waiting for Merge or Replace
  let pendingImport = null; // cart items from a link waiting for confirmation

  // ---- Sync with Google (optional), in sync-ui.js ----
  const panel = createSyncPanel({ app, win, commit, maxText: () => `Your devices together hold more than Bare allows (${MAX_ITEMS} cart items, ${MAX_PRODUCTS.toLocaleString('en-US')} products, ${MAX_LISTS} lists). Remove some items on one device, then choose Sync now.` });

  function renderSettings() {
    const { state } = app;
    const counts = [['Saved products', state.products.length], ['Lists', state.lists.length], ['Cart items', state.cart.length]];
    main.innerHTML = `<div class="page-head"><div><div class="eyebrow muted">Yours to keep</div><h1>Your data.</h1><p>${panel.isActive() ? 'Bare keeps your products, lists and cart in this browser and syncs them, end-to-end encrypted, to every device where you sign in.' : 'Bare keeps your products, lists and cart in this browser only.'} A backup file keeps them safe if browser data is cleared, and moves them to another browser.</p></div></div>
      <dl class="diag">${counts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
      <div class="data-tools"><button class="button" data-action="data:backup-download">Download backup</button><label class="button secondary file-button">Restore from backup<input type="file" id="restore-file" class="sr-only" accept="application/json,.json"></label></div>
      <p class="muted data-note">The backup is a small file you keep. It holds your products, notes, lists and cart, and nothing else. To move only your cart, use <a class="text-button" href="#/cart">Send to another device</a> on the cart page.</p>
      <section id="sync-section" class="sync-section" aria-label="Sync with Google"></section>`;
    panel.render(app.route().params.get('sync'));
  }

  function downloadBackup() {
    const url = win.URL.createObjectURL(new win.Blob([JSON.stringify(makeBackup(app.state), null, 2)], { type: 'application/json' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: `bare-backup-${new Date().toLocaleDateString('en-CA')}.json` });
    document.body.append(link);
    link.click();
    link.remove();
    win.setTimeout(() => win.URL.revokeObjectURL(url), 1000);
    app.toast('Backup downloaded.');
  }

  async function chooseBackup(input) {
    const file = input.files?.[0];
    input.value = ''; // so choosing the same file again still works
    if (!file) return;
    if (file.size > MAX_BACKUP_BYTES) return app.toast('That file is too large to be a Bare backup.');
    try { pendingRestore = readBackup(await file.text()); } catch (error) { pendingRestore = null; return app.toast(error.message); }
    const b = pendingRestore;
    app.openDialog('Restore this backup?', `<p>It has ${plural(b.products.length, 'product')}, ${plural(b.lists.length, 'list')} and ${plural(b.cart.length, 'cart item')}.</p><p><strong>Merge</strong> adds what is new and keeps everything already here. <strong>Replace</strong> deletes what is on this device first, and cannot be undone.</p><p class="form-error" role="alert" id="restore-error"></p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button secondary danger" data-action="data:restore-replace">Replace</button><button class="button" data-action="data:restore-merge">Merge</button></div>`);
    dialog.querySelector('[data-action="data:restore-merge"]').focus();
  }

  function restoreBackup(mode) {
    if (!pendingRestore) return;
    const result = mode === 'replace' ? null : mergeStates(app.state, pendingRestore);
    if (!commit(result ? result.state : pendingRestore)) { $('#restore-error').textContent = NO_STORAGE; return; }
    pendingRestore = null;
    dialog.close();
    app.render({ focus: true }); // the file input that had focus is replaced
    app.toast(result ? mergeMessage(result) : 'Backup restored.');
  }

  function shareCartDialog() {
    const { state } = app;
    const count = state.cart.filter(c => app.productById(c.id)).length;
    if (!count) return;
    const url = `${location.origin}${location.pathname}#/import?cart=${encodeCart(state.cart, state.products)}`;
    app.openDialog('Send your cart to another device', `<p>Open this link on your other device to add ${plural(count, 'product')} to the cart there. No account needed. The cart travels inside the link itself, so anyone who has the link can see what is in it.</p><label>Link to your cart<input id="share-link" readonly value="${esc(url)}"></label><div class="form-actions">${navigator.share ? '<button class="button secondary" data-action="data:share-native">Share…</button>' : ''}<button class="button" data-action="data:copy-link">Copy link</button></div>`);
    dialog.querySelector('[data-action="data:copy-link"]').focus();
  }

  async function copyLink() {
    const input = $('#share-link');
    if (!input) return;
    try { await navigator.clipboard.writeText(input.value); app.toast('Link copied.'); }
    catch { input.focus(); input.select(); app.toast('Press Ctrl+C or ⌘C to copy the link.'); }
  }

  function shareNative() {
    const url = $('#share-link')?.value;
    if (url && navigator.share) navigator.share({ title: 'My Bare cart', url }).catch(() => { /* dismissed or unsupported */ });
  }

  function renderImport() {
    pendingImport = decodeCart(app.route().params.get('cart'));
    if (!pendingImport) {
      main.innerHTML = `<div class="page-head"><h1>This link didn’t work.</h1></div>${app.empty('The cart link is incomplete or damaged.', 'Ask for the link again, and make sure it was copied in full.', '<a class="button" href="#/">Back to browsing</a>', 'bag')}`;
      return;
    }
    const units = pendingImport.reduce((n, i) => n + i.quantity, 0);
    main.innerHTML = `<div class="page-head"><div><div class="eyebrow muted">From another device</div><h1>Add these to your cart?</h1><p>${plural(units, 'item')}. Nothing changes until you choose Add to my cart.</p></div></div>
      <section aria-label="Products in this link">${pendingImport.map(({ product: p, quantity }) => `
      <article class="cart-item">
        <div class="${app.artClass(p.image)}">${app.thumb(p.image)}</div>
        <div><p class="product-brand">ASIN ${p.id}</p><h3>${esc(p.title)}</h3><p class="muted import-quantity">Quantity ${quantity}</p></div>
        ${app.priceHtml(p, 'Price when sent')}
      </article>`).join('')}</section>
      <div class="form-actions import-actions"><a class="button secondary" href="#/">Cancel</a><button class="button accent" data-action="data:confirm-import">Add to my cart</button></div>`;
  }

  function confirmImport() {
    if (!pendingImport) return;
    const result = mergeStates(app.state, { products: pendingImport.map(i => i.product), cart: pendingImport.map(i => ({ id: i.product.id, quantity: i.quantity })) });
    if (!commit(result.state)) return app.toast(NO_STORAGE);
    pendingImport = null;
    location.replace('#/cart'); // also keeps the link out of history
    const { added, raised, skipped } = result;
    const done = [added.cart && `Added ${plural(added.cart, 'product')} to your cart.`, raised && `Raised the quantity of ${plural(raised, 'product')}.`].filter(Boolean).join(' ');
    app.toast(`${done || 'Your cart already had these.'}${skipped.cart ? ` ${skipped.cart} didn’t fit (up to ${MAX_ITEMS} products in the cart, ${MAX_PRODUCTS} saved).` : ''}`);
  }

  const actions = {
    'data:backup-download': downloadBackup,
    'data:restore-merge': () => restoreBackup('merge'),
    'data:restore-replace': () => restoreBackup('replace'),
    'data:share-cart': shareCartDialog,
    'data:copy-link': copyLink,
    'data:share-native': shareNative,
    'data:confirm-import': confirmImport,
    ...panel.actions,
  };
  return {
    render(path) {
      document.title = `${path === '/import' ? 'Add to cart' : 'Your data'} — Bare`;
      (path === '/import' ? renderImport : renderSettings)();
    },
    act: action => actions[action]?.(),
    chooseBackup,
    startSync: () => panel.start(),
  };
}
