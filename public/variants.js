// Variant tiles, like Amazon's, loaded with the first product page that has variants:
// - One row of tiles per dimension (Color, Size, …): a photo tile when Amazon's tile has a photo, otherwise a text tile.
// - Each tile links to the option with that value that keeps as many of the other current choices as it can; a
//   dashed tile has no option with all of them, so choosing it changes another choice too.
// - Hovering or focusing a tile previews that option's main photo in the gallery and its name in the label;
//   leaving puts back the photo the gallery has selected.
// - Long rows show the first tiles (and always the current one) with "Show all N".
// - Tiles keep the order of the first variant page seen, so they don't move while you go from one to the next.
// - An option whose own page is still on its way shows what its family's last loaded page tells about it (standIn).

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
  // No current values (a parent ASIN, or one past the option cap): nothing to keep, so no tile changes anything.
  return best && { option: best, exact: !now.length || score === now.length - 1 };
}

export function createVariants({ main, esc, product }) {
  const doc = main.ownerDocument;
  // Both are per product family (its set of ASINs) and dimension, so they carry from one variant to the next only:
  // - opened: rows whose "Show all" was used.
  // - orders: Amazon moves the current value to the front, so each variant's page orders tiles differently. The
  //   first order seen is kept, so tiles stay put (and under the pointer) while moving between variants.
  const opened = new Set();
  const orders = new Map();
  let family = null; // the last loaded product with variants
  const familyOf = v => v.options.map(o => o.asin).sort().join();
  function stable(key, choices) {
    const known = orders.get(key);
    if (!known) {
      orders.set(key, choices.map(c => c.value));
      if (orders.size > 30) orders.delete(orders.keys().next().value);
      return choices;
    }
    const byValue = new Map(choices.map(c => [c.value, c]));
    const kept = known.filter(value => byValue.has(value)).map(value => byValue.get(value));
    return kept.length === choices.length ? kept : choices;
  }

  function html(p) {
    const v = p.variants;
    if (!v) return '';
    if (!p.partial) family = p;
    const now = v.options.find(o => o.asin === p.id)?.values ?? [];
    const kin = familyOf(v);
    return `<div class="variants">${v.dimensions.map((dim, i) => {
      const key = `${i}|${kin}`;
      const choices = stable(key, v.choices?.[i] ?? [...new Set(v.options.map(o => o.values[i]))].map(value => ({ value, image: null })));
      const photos = choices.some(c => c.image);
      const limit = SHOWN[photos ? 'photo' : 'text'];
      const open = opened.has(key) || choices.length <= limit + 2;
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
      const more = open ? '' : `<button class="text-button variant-more" data-action="variant-more" data-dim="${i}">Show all ${choices.length}</button>`;
      return `<div class="variant" role="group" aria-labelledby="variant-${i}"><p class="variant-label" id="variant-${i}">${esc(dim)} <strong data-shown="${esc(now[i] ?? '')}">${esc(now[i] ?? '')}</strong></p><div class="variant-tiles">${tiles}</div>${more}</div>`;
    }).join('')}</div>`;
  }

  /**
   * `p` (a saved copy, a search card, or only a number) filled in with what is known about that option before its own page arrives: the family's name, brand, category and tiles, the
   * option's own choices, and its photo. Never a price or specs, which differ between options. A stranger stays as it is.
   * With no photo of its own the family's stands in on the page (`p.partial`), but is never saved as the option's.
   * Its name isn't saved either (lookup in app.js): refreshSaved adds the option's own once it arrives.
   */
  function standIn(p) {
    const kin = family ?? product(); // after a cleared cache: only what is still on screen
    const v = kin?.variants, option = v?.options.find(o => o.asin === p.id);
    if (!option) return p;
    const tile = v.dimensions.map((_, i) => v.choices?.[i]?.find(c => c.value === option.values[i])?.image).find(Boolean);
    const photo = option.image || tile || (p.partial && kin.images[0]);
    return { ...p, title: p.title === `Amazon product ${p.id}` ? kin.title : p.title, brand: p.brand || kin.brand,
      breadcrumbs: kin.breadcrumbs, images: p.images.length || !photo ? p.images : [photo],
      details: v.dimensions.map((dim, i) => [dim, option.values[i]]).filter(([, value]) => value), variants: v };
  }

  /** Cached data was cleared: nothing of it stays here. */
  function forget() { family = null; opened.clear(); orders.clear(); }

  function more(button) {
    const v = product()?.variants;
    if (v) opened.add(`${button.dataset.dim}|${familyOf(v)}`);
    const group = button.closest('.variant');
    const hidden = [...group.querySelectorAll('.variant-tile[hidden]')];
    hidden.forEach(tile => { tile.hidden = false; });
    button.remove();
    quietly(hidden[0]); // keeps the keyboard's place without previewing a variant nobody chose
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
  // Focus the page moves itself (after "Show all" or a repaint) doesn't preview; tabbing or hovering does.
  let chosen = null, landed = false, refocusTo = null, quiet = false, focused = null;
  function quietly(tile) {
    if (!tile) return;
    quiet = true;
    try { tile.focus({ preventScroll: true }); } finally { quiet = false; }
  }
  function arrived(hash) {
    const here = landed = chosen === hash;
    chosen = null;
    if (!here) refocusTo = null;
    return here;
  }
  /** Whether the last move came from a tile, which keeps the focus. Answers once. */
  function placed() { const was = landed; landed = false; return was; }
  /** After a repaint: `before` is what had focus before it; a tile that had it (or was just chosen) gets it back. */
  function refocus(before) {
    if (tileOf(before) && !before.isConnected) refocusTo = { dim: before.dataset.dim, value: before.dataset.value };
    const active = doc.activeElement;
    const tile = refocusTo && [...main.querySelectorAll(`.variant-tile[data-dim="${refocusTo.dim}"]`)].find(t => t.dataset.value === refocusTo.value);
    if (tile && (!active || active === doc.body || active === main)) { refocusTo = null; quietly(tile); }
  }

  const tileOf = node => node?.closest?.('.variant-tile') ?? null;
  doc.addEventListener('click', event => {
    const tile = tileOf(event.target);
    if (!tile || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
    chosen = tile.getAttribute('href');
    refocusTo = { dim: tile.dataset.dim, value: tile.dataset.value };
  }, true);
  doc.addEventListener('pointerover', event => { const tile = tileOf(event.target); if (tile) preview(tile); });
  // Leaving a tile with the pointer goes back to the tile the keyboard is previewing, if there is one.
  doc.addEventListener('pointerout', event => {
    const tile = tileOf(event.target);
    if (tile && !tile.contains(event.relatedTarget)) preview(tileOf(event.relatedTarget) ?? (focused === doc.activeElement ? focused : null));
  });
  // Only keyboard focus previews: a click (e.g. Ctrl+click to open a tab) also focuses the tile, but not visibly.
  const visible = tile => { try { return tile.matches(':focus-visible'); } catch { return true; } };
  doc.addEventListener('focusin', event => { const tile = tileOf(event.target); if (tile && !quiet && visible(tile)) { focused = tile; preview(tile); } });
  doc.addEventListener('focusout', event => {
    if (tileOf(event.target) === focused) focused = null;
    if (tileOf(event.target) && !tileOf(event.relatedTarget)) preview(null);
  });

  return { html, standIn, forget, more, arrived, placed, refocus };
}
