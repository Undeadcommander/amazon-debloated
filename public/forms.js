// The product form ("Add product", "Edit details") and the list name form ("New list", "Rename"). Loaded on first use,
// so they stay out of app.js's size budget.
import { MAX_PRODUCTS, parseAsin, snapshot } from './core.js';

/** `app` is the main script's state and helpers. `app.state` is live. */
export function createForms(app) {
  const { esc, icon } = app;

  function product(product) {
    app.openDialog(product ? 'Edit your product' : 'A good find? Keep it.', `<p>Paste an Amazon US product link or ASIN. Add a name to make it easy to find later. Details stay on this device.</p><form id="import-form" data-edit="${product?.id || ''}"><label>Amazon link or ASIN<input name="link" required maxlength="2000" placeholder="https://www.amazon.com/dp/…" value="${product?.id || ''}" ${product ? 'readonly' : ''}><small>Short links like a.co need to be opened first.</small></label><label>Product name <span class="muted">(optional)</span><input name="title" maxlength="180" placeholder="e.g. The headphones I’ve been looking for" value="${esc(product?.title || '')}"></label><label>Reference price in USD <span class="muted">(optional)</span><input name="price" type="number" inputmode="decimal" min="0" max="1000000" step="0.01" placeholder="0.00" value="${product?.price ?? ''}"></label><label>A note for later <span class="muted">(optional)</span><textarea name="note" maxlength="500" placeholder="Color, size, or why you liked it…">${esc(product?.note || '')}</textarea></label><p class="form-error" role="alert" id="form-error"></p><div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button><button class="button" type="submit">${product ? 'Save changes' : 'Add product'} ${icon('arrow')}</button></div></form>`);
  }

  function list(list, productId = '') {
    app.openDialog(list ? 'Rename your list' : 'Make a little space.', `<form id="list-form" data-id="${list?.id || ''}" data-product="${productId}"><label>List name<input name="name" required maxlength="60" placeholder="e.g. A better desk" value="${esc(list?.name || '')}"></label><p class="form-error" role="alert" id="form-error"></p><div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button><button class="button" type="submit">${list ? 'Save name' : 'Create list'}</button></div></form>`);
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

  return { product, list, submit };
}
