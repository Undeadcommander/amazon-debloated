// Product image zoom, loaded with the first product page that has photos.
// - Hover (mouse or trackpad): a lens follows the pointer and a large pane beside the photo shows that spot
//   from the full-size image, like Amazon's. Where there is no room beside the photo, the photo zooms in place.
// - Hover a thumbnail: its photo takes the big one's place.
// - Click, tap, Enter or Space on the photo: a full-screen viewer. A click zooms in where you point and then the
//   photo follows the mouse; a tap zooms in and dragging pans. Pinch, the wheel, and + / − / 0 zoom too (then
//   dragging pans with the mouse as well). ← and → switch photos.
// Positions are set through element.style (CSSOM), which the page's Content-Security-Policy allows.

import { imageUrl } from './core.js';

const HOVER = '(hover: hover) and (pointer: fine)';
const ARROW = '<svg class="icon" aria-hidden="true"><use href="#i-arrow"/></svg>';
const MAX_SCALE = 5;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** Where an object-fit: contain image actually draws inside its box, in client coordinates. */
function contentRect(img) {
  const box = img.getBoundingClientRect();
  const style = img.ownerDocument.defaultView.getComputedStyle(img);
  const left = box.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
  const top = box.top + parseFloat(style.paddingTop) + parseFloat(style.borderTopWidth);
  const width = img.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height = img.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const ratio = img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1;
  const w = Math.min(width, height * ratio), h = w / ratio;
  return { left: left + (width - w) / 2, top: top + (height - h) / 2, width: w, height: h };
}

/** Starts downloading the full-size image once and reports when it is ready. */
const loaded = new Map();
function preload(url, win) {
  if (!loaded.has(url)) {
    const image = Object.assign(new win.Image(), { decoding: 'async', referrerPolicy: 'no-referrer' });
    loaded.set(url, new Promise(resolve => {
      image.onload = () => resolve(image);
      image.onerror = () => { loaded.delete(url); resolve(null); };
    }));
    image.src = url;
    if (loaded.size > 40) loaded.delete(loaded.keys().next().value);
  }
  return loaded.get(url);
}
const cssUrl = url => `url("${url.replace(/["\\\n]/g, '')}")`;

export function createZoom({ main, dialog, openDialog, product, pick, win = window }) {
  const document = win.document;
  const load = url => preload(url, win);
  // ---- Hover magnifier -----------------------------------------------------------------------
  const hover = win.matchMedia?.(HOVER) ?? { matches: false };
  let lens = null, pane = null, active = null;

  function hide() {
    lens?.remove(); pane?.remove();
    lens = pane = active = null;
  }

  // The photo the page shows: the pressed gallery thumbnail, or the first photo when there are no thumbnails.
  function shown() {
    const thumbs = [...main.querySelectorAll('.gallery .thumb-btn')];
    return Math.max(0, thumbs.findIndex(button => button.getAttribute('aria-pressed') === 'true'));
  }

  function show(frame, event) {
    const img = frame.querySelector('img');
    const image = product()?.images[shown()];
    const url = image && imageUrl(image, 'zoom');
    if (!img || !url || !img.naturalWidth) return hide();
    const rect = contentRect(img);
    const inside = event.clientX >= rect.left && event.clientX <= rect.left + rect.width &&
      event.clientY >= rect.top && event.clientY <= rect.top + rect.height;
    if (!inside || rect.width < 40) return hide();
    const detail = frame.closest('.detail');
    const frameBox = frame.getBoundingClientRect();
    const detailBox = detail.getBoundingClientRect();
    const gap = 24;
    const room = detailBox.right - frameBox.right - gap;
    const beside = room >= 240;

    if (!pane?.isConnected || active?.frame !== frame || active?.url !== url) {
      hide();
      pane = Object.assign(document.createElement('div'), { className: beside ? 'zoom-pane' : 'zoom-pane inline' });
      pane.setAttribute('aria-hidden', 'true');
      if (beside) {
        lens = Object.assign(document.createElement('div'), { className: 'zoom-lens' });
        lens.setAttribute('aria-hidden', 'true');
        frame.append(lens);
      }
      (beside ? detail : frame).append(pane);
      active = { frame, url, source: img.currentSrc || img.src, natural: 0 };
      pane.style.backgroundImage = cssUrl(active.source);
      void load(url).then(full => {
        if (!full || active?.url !== url || active.frame !== frame || !frame.isConnected || !pane) return;
        active.source = url;
        active.natural = full.naturalWidth;
        pane.style.backgroundImage = cssUrl(url);
        show(frame, active.last ?? event);
      });
    }
    active.last = { clientX: event.clientX, clientY: event.clientY };

    // Pane size: beside the photo it matches the photo's height and fills the free column; in place it is the frame.
    const paneW = beside ? Math.min(room, frameBox.height * 1.15) : frameBox.width;
    const paneH = frameBox.height;
    // Show the full-size image at about its own pixels, within 2×–4× of the photo on screen.
    const scale = clamp((active.natural || img.naturalWidth * 1.5) / rect.width, 2, 4);
    const viewW = Math.min(rect.width, paneW / scale), viewH = Math.min(rect.height, paneH / scale);
    const x = clamp(event.clientX - rect.left - viewW / 2, 0, rect.width - viewW);
    const y = clamp(event.clientY - rect.top - viewH / 2, 0, rect.height - viewH);

    if (beside) {
      Object.assign(pane.style, {
        left: `${frameBox.right - detailBox.left + gap}px`, top: `${frameBox.top - detailBox.top}px`,
        width: `${paneW}px`, height: `${paneH}px`,
      });
      Object.assign(lens.style, {
        left: `${rect.left - frameBox.left + x}px`, top: `${rect.top - frameBox.top + y}px`,
        width: `${viewW}px`, height: `${viewH}px`,
      });
    }
    // Beside the photo the pane shows exactly the lens area. In place, the pointer's spot on the photo picks
    // the same spot on the zoomed image. Either way the zoomed image is centred when smaller than the pane.
    const fullW = rect.width * scale, fullH = rect.height * scale;
    const fx = clamp((event.clientX - rect.left) / rect.width, 0, 1), fy = clamp((event.clientY - rect.top) / rect.height, 0, 1);
    const place = (lensAt, fraction, full, size) => full <= size ? (size - full) / 2
      : clamp(beside ? -lensAt * scale : -fraction * (full - size), size - full, 0);
    const bgX = place(x, fx, fullW, paneW), bgY = place(y, fy, fullH, paneH);
    pane.style.backgroundSize = `${fullW}px ${fullH}px`;
    pane.style.backgroundPosition = `${bgX}px ${bgY}px`;
  }

  main.addEventListener('pointermove', event => {
    if (event.pointerType !== 'mouse' || !hover.matches) return;
    const frame = event.target.closest?.('#gallery-main');
    if (frame?.querySelector('.zoom-open')) show(frame, event); else if (active) hide();
  });
  // Pointing at a thumbnail shows that photo, as on Amazon; it stays when the pointer leaves.
  main.addEventListener('pointerover', event => {
    if (event.pointerType !== 'mouse' || !hover.matches) return;
    const thumb = event.target.closest?.('.gallery .thumb-btn');
    if (thumb && thumb.getAttribute('aria-pressed') !== 'true') pick?.(thumb);
  });
  main.addEventListener('pointerleave', hide);
  main.addEventListener('pointerout', event => {
    if (active && !active.frame.contains(event.relatedTarget)) hide();
  });
  win.addEventListener('scroll', hide, { passive: true, capture: true }); // the product's panel scrolls, not the page
  win.addEventListener('hashchange', hide);

  // ---- Full-screen viewer ----------------------------------------------------------------------
  let view = null; // { images, index, title, scale, x, y, pointers, moved }

  function render() {
    const { images, index, title } = view;
    const count = images.length;
    dialog.querySelector('#dialog-title').textContent = count > 1 ? `Photo ${index + 1} of ${count}` : 'Photo';
    const img = dialog.querySelector('.viewer-img');
    const full = imageUrl(images[index], 'zoom');
    img.alt = title;
    img.src = imageUrl(images[index], 'detail'); // already cached from the page, so it appears at once
    void load(full).then(ok => { if (ok && view?.index === index) img.src = full; });
    dialog.querySelectorAll('.viewer-thumb').forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
    reset();
  }

  function stage() { return dialog.querySelector('.viewer-stage'); }
  function apply() {
    const s = stage();
    const img = s?.querySelector('.viewer-img');
    if (!img) return;
    img.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
    s.dataset.zoomed = String(view.scale > 1.01);
    s.dataset.following = String(Boolean(view.following));
  }
  // Keeps the photo covering the stage when it is bigger than the stage, and centred when it is not.
  function bound() {
    const s = stage(), img = s.querySelector('.viewer-img');
    const box = s.getBoundingClientRect();
    const ratio = img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1;
    const cw = Math.min(box.width, box.height * ratio), ch = cw / ratio;
    const c0x = (box.width - cw) / 2, c0y = (box.height - ch) / 2;
    const axis = (t, size, c0, c) => view.scale * c <= size ? (size - view.scale * c) / 2 - view.scale * c0
      : clamp(t, size - view.scale * (c0 + c), -view.scale * c0);
    view.x = axis(view.x, box.width, c0x, cw);
    view.y = axis(view.y, box.height, c0y, ch);
    return { box, cw, ch, c0x, c0y };
  }
  function zoomAt(scale, clientX, clientY) {
    const box = stage().getBoundingClientRect();
    const px = clientX - box.left, py = clientY - box.top;
    const next = clamp(scale, 1, MAX_SCALE);
    view.x = px - (px - view.x) * (next / view.scale);
    view.y = py - (py - view.y) * (next / view.scale);
    view.scale = next;
    bound(); apply();
  }
  function reset() {
    if (!view) return;
    Object.assign(view, { scale: 1, x: 0, y: 0, pointers: new Map(), pinch: null, following: false });
    bound(); apply();
  }
  // Mouse "follow" panning: the pointer's place on the stage picks the same place on the zoomed photo.
  function follow(clientX, clientY) {
    const { box, cw, ch, c0x, c0y } = bound();
    const fx = clamp((clientX - box.left - c0x) / cw, 0, 1), fy = clamp((clientY - box.top - c0y) / ch, 0, 1);
    if (view.scale * cw > box.width) view.x = -(view.scale * c0x) - fx * (view.scale * cw - box.width);
    if (view.scale * ch > box.height) view.y = -(view.scale * c0y) - fy * (view.scale * ch - box.height);
    bound(); apply();
  }
  function go(index) {
    view.index = (index + view.images.length) % view.images.length;
    // Keep the page's gallery on the same photo, through its own thumbnail button.
    if (product()?.images === view.images) main.querySelector(`.gallery .thumb-btn[data-index="${view.index}"]`)?.click();
    render();
  }

  function open(images, index, title) {
    if (!images.length) return;
    openDialog('Photo', `<div class="viewer-stage" tabindex="0" role="img"><img class="viewer-img" alt="" draggable="false" referrerpolicy="no-referrer" decoding="async"></div>
      ${images.length > 1 ? `<div class="viewer-bar"><button class="sq" data-viewer="prev" aria-label="Previous photo">${ARROW}</button><div class="viewer-thumbs" role="group" aria-label="Photos">${images.map((image, i) => `<button class="thumb-btn viewer-thumb" data-viewer="go" data-index="${i}" aria-label="Photo ${i + 1} of ${images.length}"><img class="thumb" src="${imageUrl(image, 'thumb')}" width="64" height="64" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"></button>`).join('')}</div><button class="sq" data-viewer="next" aria-label="Next photo">${ARROW}</button></div>` : ''}`);
    dialog.classList.add('viewer');
    stage().setAttribute('aria-label', `${title}. Click or press + to zoom in, − to zoom out.`);
    view = { images, index: clamp(index, 0, images.length - 1), title, scale: 1, x: 0, y: 0, pointers: new Map() };
    const img = dialog.querySelector('.viewer-img');
    img.addEventListener('load', () => { if (view) { bound(); apply(); } });
    render();
    stage().focus();
  }

  // The layout stays while the closed viewer fades out, and goes at once when the dialog shows something else.
  const plain = () => { if (!view) dialog.classList.remove('viewer'); };
  const leave = () => { view = null; win.setTimeout(plain, 250); };
  dialog.addEventListener('close', leave);
  // Another part of Bare may put its own content in the shared dialog while the viewer is open (sync's sign-in
  // can): the viewer then steps aside at once, so its layout and keys never apply to that dialog.
  new win.MutationObserver(() => { if (!dialog.querySelector('.viewer-stage')) { view = null; plain(); } }).observe(dialog, { childList: true });
  // The photo on the product page is a button that opens the viewer on the photo it shows.
  main.addEventListener('click', event => {
    const p = product();
    if (!event.target.closest('.zoom-open') || !p?.images.length) return;
    hide();
    open(p.images, shown(), p.title);
  });
  dialog.addEventListener('click', event => {
    if (!view) return;
    const button = event.target.closest('[data-viewer]');
    if (!button) return;
    if (button.dataset.viewer === 'prev') go(view.index - 1);
    if (button.dataset.viewer === 'next') go(view.index + 1);
    if (button.dataset.viewer === 'go') go(Number(button.dataset.index));
  });
  dialog.addEventListener('keydown', event => {
    // Leave browser and system shortcuts (Ctrl/⌘ + − 0 page zoom, Alt+← back) alone.
    if (!view || event.ctrlKey || event.metaKey || event.altKey || event.target.closest('input, select, textarea')) return;
    const box = stage().getBoundingClientRect();
    const cx = box.left + box.width / 2, cy = box.top + box.height / 2;
    if (event.key === 'ArrowLeft' && view.images.length > 1) go(view.index - 1);
    else if (event.key === 'ArrowRight' && view.images.length > 1) go(view.index + 1);
    else if (event.key === '+' || event.key === '=') zoomAt(view.scale * 1.5, cx, cy);
    else if (event.key === '-' || event.key === '_') zoomAt(view.scale / 1.5, cx, cy);
    else if (event.key === '0') reset();
    else if ((event.key === 'Enter' || event.key === ' ') && event.target.classList.contains('viewer-stage')) zoomAt(view.scale > 1.01 ? 1 : 2.5, cx, cy);
    else return;
    view.following = false;
    apply();
    event.preventDefault();
  });
  dialog.addEventListener('wheel', event => {
    if (!view || !event.target.closest('.viewer-stage')) return;
    event.preventDefault();
    view.following = false;
    zoomAt(view.scale * Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.002)), event.clientX, event.clientY);
  }, { passive: false });

  dialog.addEventListener('pointerdown', event => {
    if (!view || !event.target.closest('.viewer-stage') || (event.pointerType === 'mouse' && event.button !== 0)) return;
    stage().setPointerCapture?.(event.pointerId);
    view.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY });
    // A gesture starts with its first pointer; a second finger makes it a pinch, which never toggles zoom.
    if (view.pointers.size === 1) { view.moved = false; view.multi = false; }
    if (view.pointers.size === 2) {
      const [a, b] = view.pointers.values();
      view.multi = true;
      view.following = false;
      view.pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale: view.scale };
    }
  });
  dialog.addEventListener('pointermove', event => {
    if (!view || !event.target.closest?.('.viewer-stage')) return;
    const point = view.pointers.get(event.pointerId);
    if (!point) { if (view.following && view.scale > 1.01) follow(event.clientX, event.clientY); return; }
    const dx = event.clientX - point.x, dy = event.clientY - point.y;
    point.x = event.clientX; point.y = event.clientY;
    if (Math.hypot(point.x - point.startX, point.y - point.startY) > 6) view.moved = true;
    if (view.pointers.size === 2 && view.pinch) {
      const [a, b] = view.pointers.values();
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      zoomAt(view.pinch.scale * distance / view.pinch.distance, (a.x + b.x) / 2, (a.y + b.y) / 2);
    } else if (view.following && view.scale > 1.01) {
      follow(event.clientX, event.clientY);
    } else if (view.scale > 1.01) {
      view.x += dx; view.y += dy; bound(); apply();
    }
  });
  const release = event => {
    if (!view?.pointers.has(event.pointerId)) return;
    view.pointers.delete(event.pointerId);
    if (view.pointers.size < 2) view.pinch = null;
    // A click or tap without a drag toggles zoom at that spot.
    if (event.type === 'pointerup' && !view.moved && !view.multi && view.pointers.size === 0) {
      if (view.scale > 1.01) reset();
      else {
        zoomAt(2.5, event.clientX, event.clientY);
        // Like Amazon's viewer, a mouse click-zoom then follows the pointer; touch pans by dragging.
        if (event.pointerType === 'mouse') { view.following = true; follow(event.clientX, event.clientY); }
      }
    }
  };
  dialog.addEventListener('pointerup', release);
  dialog.addEventListener('pointercancel', release);
  win.addEventListener('resize', () => { if (view) { bound(); apply(); } if (active) hide(); });

  // ---- Gallery warm-up: once the shown photo has loaded, fetch the rest so switching photos is instant ----
  let warmed = null;
  async function warmGallery() {
    const p = product();
    const key = p?.images?.join(' ');
    if (!key || warmed === key || win.navigator.connection?.saveData || !main.querySelector('.gallery')) return;
    warmed = key;
    await load(imageUrl(p.images[0], 'detail'));
    if (warmed === key) p.images.slice(1).forEach(id => load(imageUrl(id, 'detail')));
  }
  new win.MutationObserver(() => void warmGallery()).observe(main, { childList: true });
  void warmGallery();

  return { open, hide, preload: load };
}
