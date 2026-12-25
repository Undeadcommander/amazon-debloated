// The product form ("Add product", "Edit details") and the list name form ("New list", "Rename"), and
// the questions before a product or list is removed. Loaded on first use,
// so they stay out of app.js's size budget.
import { MAX_ITEMS, MAX_PRODUCTS, emptyState, parseAsin, snapshot } from './core.js';
import { keepPhotos } from './motion.js';

/** `app` is the main script's state and helpers. `app.state` is live. */
export function createForms(app) {
  const { esc } = app;
  const actions = submit => `<p class="form-error" role="alert" id="form-error"></p><div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button><button class="button" type="submit">${submit}</button></div>`;

  function product(product) {
    const optional = product ? '' : ' <span class="muted">(optional)</span>';
    app.openDialog(product ? 'Edit your product' : 'Add a product', `<form id="import-form" data-edit="${product?.id || ''}">${product ? `<input name="link" type="hidden" value="${product.id}">` : '<p>Paste an Amazon US product link or ASIN. Add a name to make it easy to find later.</p><label>Amazon link or ASIN<input name="link" required maxlength="2000" placeholder="https://www.amazon.com/dp/…"><small>Short links like a.co need to be opened first.</small></label>'}<label><span>Product name${optional}</span><input name="title" maxlength="180" placeholder="The headphones I’ve been looking for" value="${esc(product?.title || '')}"></label><label><span>Reference price in USD${optional}</span><input name="price" type="number" inputmode="decimal" min="0" max="1000000" step="0.01" placeholder="0.00" value="${product?.price ?? ''}"></label><label><span>A note for later${optional}</span><textarea name="note" maxlength="500" placeholder="Color, size, or why you liked it…">${esc(product?.note || '')}</textarea></label>${actions(product ? 'Save changes' : 'Add product')}</form>`);
  }

  function list(list, productId = '') {
    app.openDialog(list ? 'Rename your list' : 'New list', `<form id="list-form" data-id="${list?.id || ''}" data-product="${productId}"><label>List name<input name="name" required maxlength="60" placeholder="A better desk" value="${esc(list?.name || '')}"></label>${actions(list ? 'Save name' : 'Create list')}</form>`);
  }

  function saveList(form) {
    const { state } = app;
    const name = form.elements.name.value.trim();
    const error = text => { form.querySelector('#form-error').textContent = text; };
    if (!name) return error('Give your list a name.');
    if (!form.dataset.id && state.lists.length >= 100) return error('You can keep up to 100 lists on this device.');
    if (state.lists.some(l => l.name.toLowerCase() === name.toLowerCase() && l.id !== form.dataset.id)) return error('A list already has that name.');
    if (form.dataset.product && !app.ensureSaved(form.dataset.product)) return;
    const list = form.dataset.id ? state.lists.find(l => l.id === form.dataset.id) : { id: crypto.randomUUID(), name, items: [] };
    if (!list) return error('This list was removed.');
    list.name = name;
    if (form.dataset.product && !list.items.includes(form.dataset.product)) list.items.push(form.dataset.product);
    if (!form.dataset.id) state.lists.push(list);
    app.persist(); app.dialog.close(); app.render();
    if (!app.storageProblem) app.toast(form.dataset.product ? `Saved to ${name}.` : 'List saved.');
  }

  /** Asks before a product or a list is removed. */
  function removal(kind, id) {
    app.openDialog(`Remove this ${kind}?`, `<p>${kind === 'list' ? 'The products will stay in your saved products and cart.' : 'It will also be removed from your lists and local cart.'}</p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button accent" data-action="confirm-delete-${kind}" data-id="${id}">Remove</button></div>`);
  }
  function removeProduct(id) {
    const { state } = app;
    state.products = state.products.filter(p => p.id !== id);
    state.cart = state.cart.filter(c => c.id !== id);
    state.lists.forEach(l => l.items = l.items.filter(item => item !== id));
    app.persist(); app.dialog.close();
    removed();
    app.toast('Product removed.');
  }
  /** After the open product was removed from the saved ones. */
  function removed() {
    if (!app.isList(app.route().path) && !app.leftHash.startsWith('#/search')) app.location.hash = app.leftHash;
    else { app.render(); app.mid.focus({ preventScroll: true }); }
  }

  let last = null; // the removals the Undo on screen brings back: { entries, undo }
  const bins = () => [...app.rows.querySelectorAll('[data-action="remove-saved"]')];
  const binOf = id => bins().find(b => b.dataset.id === id);
  /** The bin on a saved row: out of the list `listId`, or without one out of everything. No question first, but an Undo. */
  function removeSaved(id, listId) {
    const { state } = app, list = state.lists.find(l => l.id === listId), product = app.savedProduct(id);
    if (!product || (listId && !list?.items.includes(id))) return;
    const places = (list ? [list] : state.lists).map(l => [l.id, l.items.indexOf(id)]).filter(([, i]) => i >= 0);
    const cartAt = list ? -1 : state.cart.findIndex(c => c.id === id), line = state.cart[cartAt];
    const entry = { id, product, places, cartAt, line, at: list ? -1 : state.products.indexOf(product) };
    const entries = [...last && app.undo === last.undo ? last.entries : [], entry]; // several in a row share one Undo
    if (list) list.items = list.items.filter(item => item !== id);
    else {
      state.products = state.products.filter(p => p !== product);
      state.cart = state.cart.filter(c => c.id !== id);
      state.lists.forEach(l => l.items = l.items.filter(item => item !== id));
    }
    const here = bins().findIndex(b => b.dataset.id === id);
    app.persist();
    app.renderSaved(binOf(id)?.closest('.product'));
    const rest = bins(), next = rest[here] ?? rest[here - 1];
    if (here >= 0) (next ?? app.left).focus({ preventScroll: true });
    if (list || app.route().path.toUpperCase() !== `/PRODUCT/${id}`) app.renderMid();
    else if (next) app.location.hash = `/product/${next.dataset.id}`; // its own page has nothing left to show
    else removed();
    last = { entries, undo: () => restore(entries) };
    const text = entries.length > 1 ? `Removed ${entries.length} products.` : `Removed from ${list ? list.name : line ? 'saved and your cart' : 'saved'}.`;
    app.toast(app.storageProblem ? `${text} Device storage is unavailable, so this lasts only for this session.` : text, last.undo);
  }
  /** Puts removed products back where they were, the last one first. The state may have been replaced meanwhile, by sync. */
  function restore(entries) {
    const { state } = app;
    let problem = '';
    for (const { id, product, places, cartAt, line, at } of [...entries].reverse()) {
      if (!app.savedProduct(id)) {
        if (at < 0) { problem = 'That product is no longer saved.'; continue; }
        if (state.products.length >= MAX_PRODUCTS) { problem = 'Couldn’t undo: this device already has 1,000 products.'; continue; }
        state.products.splice(at, 0, product);
      }
      if (line && !state.cart.some(c => c.id === id)) {
        if (state.cart.length < MAX_ITEMS) state.cart.splice(cartAt, 0, line); else problem = 'Saved again, but your cart is full.';
      }
      for (const [listId, i] of places) {
        const items = state.lists.find(l => l.id === listId)?.items;
        if (items && !items.includes(id)) items.splice(i, 0, id);
      }
    }
    app.persist();
    keepPhotos(app.rows, app.renderSaved);
    app.renderMid();
    binOf(entries.at(-1).id)?.focus({ preventScroll: true });
    if (problem) app.toast(problem);
  }
  function removeList(id) {
    const { state } = app;
    state.lists = state.lists.filter(l => l.id !== id);
    if (!state.lists.length) state.lists = emptyState().lists;
    app.persist(); app.dialog.close();
    if (app.location.hash === '#/') app.render(); else app.location.hash = '#/';
  }

  function submit(form) {
    if (form.id === 'list-form') return saveList(form);
    const field = name => form.elements[name].value; // not FormData, so tests can pass a jsdom form
    const { state } = app;
    try {
      const id = parseAsin(field('link'));
      const existing = app.savedProduct(id);
      if (!existing && state.products.length >= MAX_PRODUCTS) throw new Error('This device already has 1,000 products. Remove a product before adding another.');
      const known = existing || (app.lookup(id) && snapshot(app.lookup(id)));
      const priceText = field('price').trim();
      const price = priceText ? Number(priceText) : null;
      if (price != null && (!Number.isFinite(price) || price < 0 || price > 1000000)) throw new Error('Enter a valid price between 0 and 1,000,000.');
      const editing = Boolean(form.dataset.edit);
      const product = snapshot({ id, title: field('title').trim() || (editing ? `Amazon product ${id}` : known?.title || `Amazon product ${id}`), brand: known?.brand ?? null, image: known?.image ?? null, price: !editing && !priceText && known ? known.price : price == null ? null : Math.round(price * 100) / 100 }, field('note').trim() || (!editing ? existing?.note || '' : ''));
      if (existing) Object.assign(existing, product); else state.products.unshift(product);
      app.persist(); app.dialog.close();
      if (app.route().path === `/product/${id}`) app.render(); else app.location.hash = `/product/${id}`;
      if (!app.storageProblem) app.toast(existing ? 'Product updated.' : 'Your product is ready.');
    } catch (error) { form.querySelector('#form-error').textContent = error.message; }
  }

  /** Buttons, by their data-action. A name added here also needs a match in app.js's click listener. */
  const ACTIONS = {
    import: () => product(),
    'edit-product'(id) { const p = app.savedProduct(id); if (p) product(p); },
    'new-list': (id, button) => list(null, button.dataset.product),
    'rename-list'(id) { const l = app.state.lists.find(x => x.id === id); if (l) list(l); },
    'delete-list': id => removal('list', id),
    'confirm-delete-list': removeList,
    'delete-product': id => removal('product', id),
    'confirm-delete-product': removeProduct,
  };
  return { act: (action, id, button) => ACTIONS[action]?.(id, button), removeSaved, submit };
}
