// Small movements that explain a change: a number moves the way it went, a new cart line slides in, the others make room
// for it. Most motion is plain CSS (styles.css); these few need the old and the new value. Everything here is skipped
// when the browser asks for reduced motion, and the page is already in its final state before anything moves.
const EASE = 'cubic-bezier(.2, .8, .3, 1)';
const still = el => !el.animate || Boolean(el.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

function play(el, frames, duration, more) { return still(el) ? null : el.animate(frames, { duration, easing: EASE, ...more }); }

/** Shows `text` in `el`. When it changed, the new value slides the last bit into place: up when it grew, down when it shrank. */
export function roll(el, text, up = true) {
  const next = String(text);
  if (el.textContent === next) return;
  const first = el.textContent === '';
  el.textContent = next;
  if (!first) play(el, [{ transform: `translateY(${up ? 22 : -22}%)`, opacity: .55 }, { transform: 'none', opacity: 1 }], 180);
}

const shiftOf = el => new (el.ownerDocument.defaultView.DOMMatrix)(el.ownerDocument.defaultView.getComputedStyle(el).transform).m42;
/**
 * Changes a list with `change()`, then slides the lines that moved from where they were to where they are, so nothing
 * is squashed or cut. Lines given to `leave` during the change fade where they stood; new ones fade in at full size,
 * or once those are gone when the list was emptied. Returns what `change` did; it must not scroll the list.
 */
export function reflow(list, change) {
  if (still(list)) return change();
  const before = new Map([...list.children].map(el => [el, el.getBoundingClientRect().top]));
  const result = change(), moves = [];
  for (const el of list.children) {
    if ('leaving' in el.dataset) { // where it stood, however many left with it
      if (before.has(el)) el.style.top = `${parseFloat(el.style.top) + before.get(el) - el.getBoundingClientRect().top}px`;
      continue;
    }
    if (!before.has(el)) { moves.push([el, null]); continue; }
    const by = before.get(el) - el.getBoundingClientRect().top;
    if (Math.abs(by) > .5) moves.push([el, by + shiftOf(el)]);
  }
  const emptied = moves.length === 1 && moves[0][0].matches('.cart-empty') && list.querySelector('[data-leaving]');
  for (const [el, by] of moves) {
    if (by == null) play(el, [{ opacity: 0, transform: 'translateX(18px)' }, { opacity: 1, transform: 'none' }], 260, emptied ? { delay: 150, fill: 'backwards' } : null);
    else play(el, [{ transform: `translateY(${by}px)` }, { transform: 'none' }], 260);
  }
  return result;
}
/** Scrolls a line into view, smoothly where motion is welcome. */
export const reveal = el => el.scrollIntoView?.({ block: 'nearest', behavior: still(el) ? 'auto' : 'smooth' });
/** Takes a line out of its list: it stops counting and taking up room at once, and fades out where it stood. */
export function leave(el) {
  if (still(el)) return el.remove();
  const { offsetTop, offsetLeft, offsetWidth } = el;
  el.dataset.leaving = '';
  el.setAttribute('inert', '');
  Object.assign(el.style, { position: 'absolute', top: `${offsetTop}px`, left: `${offsetLeft}px`, width: `${offsetWidth}px` });
  const motion = play(el, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(18px)' }], 160);
  motion.onfinish = motion.oncancel = () => el.remove();
}

/** A soft arrival for content that replaced other content in the same place. */
export const arrive = el => play(el, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], 220);
/** Redraws `root` with `draw()`, moving photos that had already loaded into the new markup so they don't blink. */
export function keepPhotos(root, draw) {
  const key = img => `${img.src} ${img.className}`, photos = new Map();
  for (const img of root.querySelectorAll('img')) if (img.complete && img.naturalWidth) photos.set(key(img), img);
  draw();
  for (const img of root.querySelectorAll('img')) {
    const had = photos.get(key(img));
    if (!had || had === img) continue;
    photos.delete(key(img));
    had.alt = img.alt;
    img.replaceWith(had);
  }
}
/** A small hop, for something that just switched on. */
export const bump = el => play(el, [{ transform: 'none' }, { transform: 'scale(1.3)', offset: .4 }, { transform: 'none' }], 280);

const ticks = new WeakMap();
/** Turns a button's label into its "done" state (a check that draws itself) for a moment. */
export function tick(button) {
  const win = button.ownerDocument.defaultView;
  win.clearTimeout(ticks.get(button));
  button.classList.add('done');
  ticks.set(button, win.setTimeout(() => button.classList.remove('done'), 1300));
}
