// "Your data" (the first tab of the settings window), backup files, cart links (#/import?cart=…) and the optional sync with Google. Loaded on first
// use, so the main script stays small. Backups and cart links never touch a server: a backup is a file the user keeps,
// and a cart link carries the cart in the URL fragment, which browsers never send anywhere.
import { STORAGE_KEY, INSTANT_KEY, MAX_ITEMS, MAX_PRODUCTS, MAX_LISTS, MAX_BACKUP_BYTES, makeBackup, readBackup, mergeStates, encodeCart, decodeCart } from './core.js';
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
  const { dialog, esc } = app;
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
    const counts = [['Products', state.products.length], ['Lists', state.lists.length], ['Cart items', state.cart.reduce((n, item) => n + item.quantity, 0)]];
    app.put($('#window-body'), `<dl class="counts">${counts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
      <section id="sync-section" class="boxy" aria-label="Sync with Google"></section>
      <section class="boxy"><button class="opt switch" role="switch" data-action="data:instant" aria-checked="${instant()}" aria-describedby="instant-note"><strong>Instant search</strong><i></i></button><p class="muted" id="instant-note">Pause while typing, or on a suggestion, and Bare asks Amazon for that search early, so results can be ready when you choose it. Amazon can then see searches you typed or pointed at but never sent, linked to your Amazon session, and they may affect your history or recommendations there. This setting stays on this device.</p></section>
      <section><h3>Backup</h3><p class="muted">${panel.isActive() ? 'Bare keeps your items in this browser and syncs them, end-to-end encrypted, to every device where you sign in.' : 'Bare keeps your items in this browser only.'} A backup is a small file with your products, notes, lists and cart. It keeps them safe if browser data is cleared, and moves them to another browser.</p></section>
      <div class="data-tools"><button class="button secondary" data-action="data:backup-download">Download backup</button><label class="button secondary file-button">Restore from backup<input type="file" id="restore-file" class="sr-only" accept="application/json,.json"></label></div>
      ${state.products.length ? '<button class="text-button danger delete-all" data-action="data:delete-all">Delete all items</button>' : ''}`);
    panel.render(app.route().params.get('sync'));
  }

  const instant = () => { try { return win.localStorage.getItem(INSTANT_KEY) === 'on'; } catch { return false; } };
  function toggleInstant() {
    try { if (instant()) win.localStorage.removeItem(INSTANT_KEY); else win.localStorage.setItem(INSTANT_KEY, 'on'); } catch { app.toast(NO_STORAGE); }
    $('[data-action="data:instant"]')?.setAttribute('aria-checked', instant());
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
    app.render();
    $('#window-body')?.focus({ preventScroll: true }); // the button that opened the question was drawn again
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

  /** A cart link asks in a dialog over the app. Repainting behind an open question leaves it alone. */
  function renderImport() {
    const link = location.hash;
    if (dialog.open && dialog.querySelector('#incoming')?.dataset.link === link) return;
    pendingImport = decodeCart(app.route().params.get('cart'));
    if (!pendingImport) return app.openDialog('This link didn’t work.', `<p id="incoming" data-link="${esc(link)}">The cart link is incomplete or damaged. Ask for the link again, and make sure it was copied in full.</p><div class="form-actions"><button class="button" data-action="close-dialog">Back to browsing</button></div>`);
    const units = pendingImport.reduce((n, i) => n + i.quantity, 0);
    app.openDialog('Add these to your cart?', `<ul class="incoming" id="incoming" data-link="${esc(link)}" aria-label="Products in this link">${pendingImport.map(({ product: p, quantity }) => `<li><span class="${app.artClass(p.image)}">${app.thumb(p.image, 'card', true)}</span><div><p class="name">${esc(p.title)}</p>${quantity > 1 ? `<p class="muted">Quantity ${quantity}</p>` : ''}</div><b class="price">${app.priceText(p)}</b></li>`).join('')}</ul>
      <p class="muted">${plural(units, 'item')} from another device. Nothing changes until you choose Add to my cart.</p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button accent" data-action="data:confirm-import">Add to my cart</button></div>`);
    dialog.querySelector('[data-action="data:confirm-import"]').focus();
  }

  function confirmImport() {
    if (!pendingImport) return;
    const result = mergeStates(app.state, { products: pendingImport.map(i => i.product), cart: pendingImport.map(i => ({ id: i.product.id, quantity: i.quantity })) });
    if (!commit(result.state)) return app.toast(NO_STORAGE);
    pendingImport = null;
    app.replaceHash('#/cart'); // also keeps the link out of history
    const { added, raised, skipped } = result;
    const done = [added.cart && `Added ${plural(added.cart, 'product')} to your cart.`, raised && `Raised the quantity of ${plural(raised, 'product')}.`].filter(Boolean).join(' ');
    app.toast(`${done || 'Your cart already had these.'}${skipped.cart ? ` ${skipped.cart} didn’t fit (up to ${MAX_ITEMS} products in the cart, ${MAX_PRODUCTS} saved).` : ''}`);
  }

  function deleteAllDialog() {
    app.openDialog('Delete all items?', `<p>This permanently removes all ${plural(app.state.products.length, 'saved product')} and empties every list and your local cart on this device. This cannot be undone.</p><p class="muted">Your list names and theme will stay. Your Amazon cart is unaffected.</p><p class="form-error" id="delete-all-error" role="alert"></p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button accent" data-action="data:confirm-delete-all">Delete all items</button></div>`);
    dialog.querySelector('.form-actions [data-action="close-dialog"]').focus();
  }

  function deleteAll() {
    const { state } = app;
    if (!commit({ ...state, products: [], cart: [], lists: state.lists.map(l => ({ ...l, items: [] })) })) { $('#delete-all-error').textContent = 'Could not save the deletion. Your items are still here. Allow device storage and try again.'; return; }
    app.startOver();
    app.toast('All items deleted.');
  }

  const actions = {
    'data:delete-all': deleteAllDialog,
    'data:confirm-delete-all': deleteAll,
    'data:instant': toggleInstant,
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
      if (path === '/import') document.title = 'Add to cart — Bare';
      (path === '/import' ? renderImport : renderSettings)();
    },
    act: action => actions[action]?.(),
    chooseBackup,
    startSync: () => panel.start(),
  };
}
