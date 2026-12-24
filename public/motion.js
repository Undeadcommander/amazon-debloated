// Small movements that explain a change: a number rolls the way it went, a new cart line opens up, a removed one folds
// away. Most motion is plain CSS (styles.css); these few need the old and the new value. Everything here is skipped
// when the browser asks for reduced motion, and the page is already in its final state before anything moves.
const EASE = 'cubic-bezier(.2, .8, .3, 1)';
const still = el => !el.animate || Boolean(el.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

function play(el, frames, duration) { return still(el) ? null : el.animate(frames, { duration, easing: EASE }); }

/** Shows `text` in `el`. When it changed, the new value rolls in: from below when it went up, from above when it went down. */
export function roll(el, text, up = true) {
  const next = String(text);
  if (el.textContent === next) return;
  const first = el.textContent === '';
  el.textContent = next;
  if (!first) play(el, [{ transform: `translateY(${up ? 45 : -45}%)`, opacity: 0 }, { transform: 'none', opacity: 1 }], 200);
}

const folded = { height: '0', paddingBlock: '0', opacity: 0 };
/** Opens up a line that was just added, then calls `done` (with whether it moved). */
export function enter(el, done = () => {}) {
  if (still(el)) return done(false);
  el.classList.add('moving');
  const motion = play(el, [folded, { height: `${el.offsetHeight}px`, opacity: 1 }], 240);
  motion.onfinish = motion.oncancel = () => { el.classList.remove('moving'); done(true); };
}
/** Folds a line away, then removes it. It stops counting as part of the list at once (data-leaving). */
export function leave(el) {
  if (still(el)) return el.remove();
  el.dataset.leaving = '';
  el.setAttribute('inert', '');
  el.classList.add('moving');
  const motion = play(el, [{ height: `${el.offsetHeight}px`, opacity: 1 }, folded], 200);
  motion.onfinish = motion.oncancel = () => el.remove();
}

/** A soft arrival for content that replaced other content in the same place. */
export const arrive = el => play(el, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], 220);
/** A quick crossfade, for a photo that changed in place. */
export const fade = el => play(el, [{ opacity: .25 }, { opacity: 1 }], 160);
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
