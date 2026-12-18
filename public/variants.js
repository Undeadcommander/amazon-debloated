// Variant tiles, like Amazon's, loaded with the first product page that has variants:
// - One row of tiles per dimension (Color, Size, …): a photo tile when Amazon's tile has a photo, otherwise a text tile.
// - Each tile links to the option with that value that keeps as many of the other current choices as it can; a
//   dashed tile has no option with all of them, so choosing it changes another choice too.
// - Hovering or focusing a tile previews that option's main photo in the gallery and its name in the label;
//   leaving puts back the photo the gallery has selected.
// - Long rows show the first tiles (and always the current one) with "Show all N".
// - Tiles keep the order of the first variant page seen, so they don't move while you go from one to the next.

import { imageUrl } from './core.js';

const SHOWN = { photo: 14, text: 24 };

/** The option with `value` in dimension `i` that matches the most other values of `now`, and whether it matches all. */
export function variantTarget(options, now, i, value) {
  let best = null, score = -1;
  for (const o of options) {
    if (o.values[i] !== value) continue;
    const s = o.values.reduce((n, v, j) => n + (j !== i && v === now[j] ? 1 : 0), 0);
    if (s > score) { best = o; score = s; }
  }
  return best && { option: best, exact: score === now.length - 1 };
}

export function createVariants({ main, esc, product }) {
  const doc = main.ownerDocument;
  const opened = new Set(); // dimensions whose "Show all" was used; stays open from one variant to the next
  // Amazon moves the current value to the front, so each variant's page orders tiles differently. The first order
  // seen for a set of values is kept, so tiles stay put (and under the pointer) while moving between variants.
  const orders = new Map();
  function stable(choices) {
    const key = choices.map(c => c.value).sort().join('\u0001');
    const known = orders.get(key);
    if (!known) {
      orders.set(key, choices.map(c => c.value));
      if (orders.size > 30) orders.delete(orders.keys().next().value);
      return choices;
    }
    return known.map(value => choices.find(c => c.value === value));
  }

  function html(p) {
    const v = p.variants;
    if (!v) return '';
    const now = v.options.find(o => o.asin === p.id)?.values ?? [];
    return `<div class="variants">${v.dimensions.map((dim, i) => {
      const choices = stable(v.choices?.[i] ?? [...new Set(v.options.map(o => o.values[i]))].map(value => ({ value, image: null })));
      const photos = choices.some(c => c.image);
      const limit = SHOWN[photos ? 'photo' : 'text'];
      const open = opened.has(dim) || choices.length <= limit + 2;
      const tiles = choices.map((c, n) => {
        const target = variantTarget(v.options, now, i, c.value);
        if (!target) return '';
        const selected = now[i] === c.value;
        const exact = target.exact || selected;
        const preview = target.option.image || c.image;
        const photo = c.image || preview;
        const inner = photos && photo ? `<img src="${imageUrl(photo, 'swatch')}" width="80" height="80" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : `<span>${esc(c.value)}</span>`;
        return `<a class="variant-tile${photos ? ' photo' : ''}${exact ? '' : ' other'}" href="#/product/${target.option.asin}" data-dim="${i}" data-value="${esc(c.value)}"${preview ? ` data-preview="${preview}"` : ''}${selected ? ' aria-current="true"' : ''} aria-label="${esc(`${dim}: ${c.value}${exact ? '' : ' (changes other options)'}`)}" title="${esc(c.value)}"${!open && n >= limit && !selected ? ' hidden' : ''}>${inner}</a>`;
      }).join('');
      const more = open ? '' : `<button class="text-button variant-more" data-action="variant-more" data-dim="${esc(dim)}">Show all ${choices.length}</button>`;
      return `<div class="variant" role="group" aria-labelledby="variant-${i}"><p class="variant-label" id="variant-${i}">${esc(dim)}: <strong data-shown="${esc(now[i] ?? '')}">${esc(now[i] ?? '')}</strong></p><div class="variant-tiles">${tiles}</div>${more}</div>`;
    }).join('')}</div>`;
  }

  function more(button) {
    opened.add(button.dataset.dim);
    const group = button.closest('.variant');
    const hidden = [...group.querySelectorAll('.variant-tile[hidden]')];
    hidden.forEach(tile => { tile.hidden = false; });
    button.remove();
    hidden[0]?.focus();
  }

  /** Shows `tile`'s photo and name, or (no tile) the gallery's selected photo and the current names. */
  function preview(tile) {
    const label = tile ? main.querySelector(`#variant-${tile.dataset.dim} strong`) : null;
    main.querySelectorAll('.variant-label strong').forEach(s => { if (s !== label) s.textContent = s.dataset.shown; });
    if (label) label.textContent = tile.dataset.value;
    const big = main.querySelector('#gallery-main img');
    const p = product();
    if (!big || !p) return;
    const pressed = main.querySelector('.thumb-btn[aria-pressed="true"]');
    const src = imageUrl(tile?.dataset.preview || p.images[Number(pressed?.dataset.index ?? 0)], 'detail');
    if (src && big.getAttribute('src') !== src) big.src = src;
  }

  // Choosing a tile opens that variant where you are: the app doesn't scroll to the top, and focus returns to the
  // same tile (dimension and value) once the new page has its tiles, unless focus has gone somewhere else meanwhile.
  let chosen = null, refocusTo = null;
  function arrived(hash) {
    const here = chosen === hash;
    chosen = null;
    if (!here) refocusTo = null;
    return here;
  }
  function refocus() {
    const active = doc.activeElement;
    const tile = refocusTo && [...main.querySelectorAll(`.variant-tile[data-dim="${refocusTo.dim}"]`)].find(t => t.dataset.value === refocusTo.value);
    if (tile && (!active || active === doc.body || active === main)) { refocusTo = null; tile.focus({ preventScroll: true }); }
  }

  const tileOf = node => node?.closest?.('.variant-tile') ?? null;
  doc.addEventListener('click', event => {
    const tile = tileOf(event.target);
    if (!tile || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
    chosen = tile.getAttribute('href');
    refocusTo = { dim: tile.dataset.dim, value: tile.dataset.value };
  }, true);
  doc.addEventListener('pointerover', event => { const tile = tileOf(event.target); if (tile) preview(tile); });
  doc.addEventListener('pointerout', event => { const tile = tileOf(event.target); if (tile && !tile.contains(event.relatedTarget)) preview(tileOf(event.relatedTarget)); });
  doc.addEventListener('focusin', event => { const tile = tileOf(event.target); if (tile) preview(tile); });
  doc.addEventListener('focusout', event => { if (tileOf(event.target) && !tileOf(event.relatedTarget)) preview(null); });

  return { html, more, arrived, refocus };
}
