// The "Sync with Google" part of Your data: sign-in, the sync passphrase and recovery key, unlocking, and signing out.
// Signing in with Google only proves who you are; a device reads nothing synced until the passphrase or the recovery
// key unlocks it, and signing out forgets that key again.
import { emptyState } from './core.js';
import { createSync, SyncCryptoError } from './sync.js';
import { ratePassphrase, generatePassphrase, MIN_PASSPHRASE_LENGTH } from './passphrase.js';

const FAILURES = {
  'signed-out': 'You were signed out. Sign in again to continue.',
  'account-changed': 'A different Google account was signed in, maybe in another tab, so nothing was saved. Reload the page and try again.',
  'not-set-up': 'Sync isn’t set up for this account yet. Close this and choose Turn on sync.',
  'already-set-up': 'Sync was just set up on another device. Unlock with the passphrase chosen there.',
  'changed-elsewhere': 'Your sync settings were just changed on another device. Close this and try again.',
  'forget-failed': 'Signed out, but this browser wouldn’t let Bare delete its copy of the key. Signing in again still asks for your passphrase; to remove the key completely, clear this site’s data in your browser settings.',
  unreadable: 'Bare couldn’t read your synced items, so nothing on this device changed. Try again, or choose Add them to this account.',
  offline: 'You’re offline. Connect to the internet and try again.',
  server: 'Couldn’t reach Bare’s server. Try again in a moment.',
};
const ACCOUNT_KEY = 'bare-account-v1'; // what the header (account.js) shows: { picture } while signed in
const PICTURE = /^https:\/\/lh3\.googleusercontent\.com\/[\w\-./=~%]+$/; // same check as account.js and the server
const validPicture = picture => typeof picture === 'string' && picture.length <= 1000 && PICTURE.test(picture);
const PRIVACY = 'Google shares your account ID, name and profile picture with Bare, never your email. Bare keeps only a scrambled form of the ID, ignores your name, and shows your picture at the top of the page, loaded straight from Google.';
/** A problem with what was typed, shown as is. */
class Shown extends Error {}
const failure = error => error instanceof SyncCryptoError || error instanceof Shown ? error.message : FAILURES[error?.code] || FAILURES.server;
const fail = message => { throw new Shown(message); };

/** `ctx`: { app, win, commit(next) → saved? }. Returns { paint, render(outcome), start, actions }. */
export function createSyncPanel({ app, win, commit, maxText }) {
  const { dialog, esc } = app;
  const { document } = win;
  const $ = selector => document.querySelector(selector);
  let sync = null;
  let account = null; // the last /api/session answer: { available, signedIn, accountId }
  let pending = null; // keys made but not saved yet: { mode, bundle | keys, recoveryKey, keyRev }
  let accountEpoch = 0, leaving = false; // a session check started before a sign-in or sign-out must not undo it
  let refreshing = null; // the session check under way: { epoch, promise }
  let gate = null; // signed in but sync not on here yet: closing the passphrase step without finishing signs out.
  // gate.busy counts steps under way (a form being sent, connecting); closing during one waits for it to end.
  let prompted = false; // a locked device asks for the passphrase once per page load by itself
  let beginning = null; // the begin() under way: a second Continue, or start() racing the sign-in redirect, joins it
  let menuTicket = 0; // the latest open or close of the account menu; an older open that finishes late does nothing
  /** Explains an error; one that says the session is gone also updates the header and the section. */
  const explain = error => { if (error?.code === 'signed-out') void refreshAccount(); return failure(error); };
  /** Opens a dialog; the account menu closes first, so the two never fight over focus or Esc. */
  const openDialog = (title, body) => { closeMenu(); app.openDialog(title, body); };
  const syncOnHere = () => { const meta = sync?.readMeta(); return Boolean(meta?.active && meta.accountId === account?.accountId); };
  const getSync = () => sync ??= createSync({
    win,
    getState: () => app.state,
    apply(next, fromSync) {
      if (!commit(next)) return false;
      app.render();
      if (fromSync) app.toast('Updated from your other devices.');
      return true;
    },
    storageBroken: () => app.storageProblem,
    status() {
      paint();
      // Signed out elsewhere, or the session ran out: find out, so the header stops showing the account.
      if (sync?.status.state === 'signed-out') win.dispatchEvent(new win.Event('bare-account')); // the header counts sync as signed in
      if (sync?.status.state === 'signed-out' && !leaving && account?.signedIn !== false) void refreshAccount();
      // The passphrase is needed to do anything: a locked device asks for it at once (closing that signs out, after
      // making sure nothing exists only on this device).
      if (sync?.status.state === 'locked' && !prompted && !dialog.open && account?.signedIn) { prompted = true; void begin(); }
      // The session check failed (offline at load) but sync now reaches the server: check again.
      if (sync?.status.state === 'synced' && account && !account.available) void refreshAccount();
    },
  });

  const savedAccount = () => { try { return Boolean(win.localStorage.getItem(ACCOUNT_KEY)); } catch { return false; } };
  const savedPicture = () => { try { const picture = JSON.parse(win.localStorage.getItem(ACCOUNT_KEY))?.picture; return validPicture(picture) ? picture : ''; } catch { return ''; } };
  /** Keeps the header in step with the session: the picture while signed in, nothing once signed out. */
  function rememberAccount(signedIn, picture = savedPicture()) {
    try {
      if (signedIn) win.localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ picture: validPicture(picture) ? picture : '' }));
      else win.localStorage.removeItem(ACCOUNT_KEY);
    } catch { /* storage is off: the header shows Sign in */ }
    win.dispatchEvent(new win.Event('bare-account'));
  }

  // ---- The section on Your data ----
  const ago = at => {
    if (!at) return '';
    const minutes = Math.round((Date.now() - at) / 60000);
    return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  const STATUS = {
    syncing: () => 'Syncing…',
    synced: at => `Up to date${at ? ` · last synced ${ago(at)}` : ''}.`,
    offline: () => 'You’re offline. Changes will sync when you’re back online.',
    error: () => 'Couldn’t reach Bare’s server. Bare will try again shortly.',
    storage: () => 'This browser isn’t letting Bare save, so sync is paused.',
    damaged: () => 'The synced copy couldn’t be decrypted, so Bare changed nothing. If this keeps happening, choose Start over.',
    rollback: () => 'Bare’s server sent an older copy than this device has already seen, so sync is paused to keep your newer items safe. Choose Sync now to try again later.',
    unsupported: () => 'Your items were synced by a newer version of Bare. Reload the page to update.',
    limits: maxText,
    'too-large': () => 'Your saved items are larger than sync allows (about 1 MB). Shorten some notes or remove a few products, then choose Sync now.',
  };
  const LOCKED = {
    unlock: 'Sync is locked on this device. Enter your sync passphrase or recovery key to unlock it.',
    'key-changed': 'Your sync passphrase was reset on another device. Unlock with the new passphrase to keep syncing. Items on this device are safe.',
    setup: 'Your synced items were deleted on another device. Choose a new sync passphrase to sync again. Items on this device are safe.',
  };
  const button = (action, label, kind = 'secondary') => `<button class="button ${kind}" data-action="data:${action}">${label}</button>`;

  function paint() {
    if (menu()?.hidden === false) paintMenu();
    const box = $('#sync-section');
    if (!box) return;
    const previous = box.dataset.layout;
    box.dataset.layout = '';
    if (!account?.available) { box.hidden = Boolean(account); box.innerHTML = account ? '' : '<p class="muted">Checking sync…</p>'; return; }
    box.hidden = false;
    const meta = getSync().readMeta(), status = getSync().status;
    const head = '<h2 class="diag-title">Sync with Google <span class="muted">(optional)</span></h2>';
    if (meta?.active && account.signedIn && meta.accountId === account.accountId) {
      if (status.state === 'locked') {
        const fix = status.reason === 'setup' ? button('sync-start-over', 'Choose a passphrase', '') : button('sync-unlock', 'Unlock', '');
        box.innerHTML = `${head}<p class="sync-status" role="status">${LOCKED[status.reason] || LOCKED.unlock}</p><div class="data-tools">${fix}${button('sync-signout', 'Sign out')}</div>`;
        return;
      }
      const text = (STATUS[status.reason] || STATUS[status.state] || STATUS.syncing)(status.at);
      const startOver = status.reason === 'damaged' ? button('sync-start-over', 'Start over') : '';
      const layout = `on:${Boolean(startOver)}`;
      if (previous === layout) { // only the status changed: keep the buttons, and the focus on them
        box.querySelector('.sync-status').textContent = text;
        box.dataset.layout = layout;
        return;
      }
      box.dataset.layout = layout;
      box.innerHTML = `${head}<p class="sync-status" role="status">${esc(text)}</p><p class="muted data-note">Your products, notes, lists and cart stay the same on every device where you sign in and unlock. Deleting something here deletes it there too.</p>
        <div class="data-tools">${button('sync-now', 'Sync now')}${startOver}${button('sync-signout', 'Sign out')}</div>
        <h3 class="sync-subhead">End-to-end encrypted</h3><p class="muted data-note">Your items are encrypted on this device before they’re sent. Bare’s server and Google can’t read them; only your devices with your sync passphrase or recovery key can.</p>
        <div class="data-tools">${button('sync-change-pass', 'Change passphrase')}${button('sync-show-recovery', 'Show recovery key')}${button('sync-new-recovery', 'New recovery key')}${startOver ? '' : button('sync-start-over', 'Start over')}${button('sync-delete', 'Delete synced data', 'secondary danger')}</div>`;
      return;
    }
    const was = meta && !meta.active ? '<p class="muted">You’re signed out of sync on this device. Your items are still here.</p>' : '';
    const go = account.signedIn ? `${button('sync-connect', 'Continue', '')}${button('account-signout', 'Sign out')}` : '<a class="button" href="./auth/google/start">Sign in with Google</a>';
    const finish = account.signedIn ? '<p class="sync-status" role="status">You’re signed in. Enter your sync passphrase, or choose one, to finish: Bare needs it before it can do anything with your account.</p>' : '';
    box.innerHTML = `${head}${account.signedIn ? finish : was}<p class="data-note">Keep your products, lists and cart the same on your phone and computer. They’re end-to-end encrypted with a sync passphrase only you know. ${PRIVACY} <a class="text-button" href="./privacy.html">What Bare stores</a></p><div class="data-tools">${go}</div>`;
  }

  function refreshAccount() {
    const epoch = accountEpoch;
    if (refreshing?.epoch === epoch) return refreshing.promise; // one check at a time
    const promise = (async () => {
      const next = await getSync().session();
      if (epoch !== accountEpoch) return; // signed in or out meanwhile; that answer is newer
      account = next;
      if (account.available) rememberAccount(account.signedIn);
      const meta = getSync().readMeta();
      // Sync on here: it finds out whether it is locked. Its session is gone: sync stops here (the items stay), even
      // when locked, which never asks the server.
      if (meta?.active && account.available) void (account.signedIn ? getSync().start() : getSync().sessionEnded());
      paint();
    })().finally(() => { if (refreshing?.promise === promise) refreshing = null; });
    refreshing = { epoch, promise };
    return promise;
  }

  // ---- The account menu: the Sign in button or profile picture at the top right ----
  /** What the menu says about sync on this device, and the one button that moves it on. */
  function summary() {
    const meta = getSync().readMeta(), status = getSync().status;
    if (!(meta?.active && meta.accountId === account.accountId)) return { text: 'Enter your sync passphrase, or choose one, to finish signing in.', next: button('sync-connect', 'Continue', '') };
    if (status.state === 'locked') return { text: LOCKED[status.reason] || LOCKED.unlock, next: status.reason === 'setup' ? button('sync-start-over', 'Choose a passphrase', '') : button('sync-unlock', 'Unlock', ''), on: true };
    return { text: (STATUS[status.reason] || STATUS[status.state] || STATUS.syncing)(status.at), next: button('sync-now', 'Sync now', ''), on: true };
  }

  // A dropdown under the button, not a dialog: it closes on a click outside it, on Esc, on any choice and on navigation.
  const menu = () => $('#account-menu');
  const triggers = () => [...document.querySelectorAll('#account-sign-in, #account-avatar')];
  function showMenu(html, layout) {
    const el = menu();
    if (!el) return;
    const hadFocus = el.contains(document.activeElement);
    el.innerHTML = html;
    el.dataset.layout = layout;
    const opening = el.hidden;
    el.hidden = false;
    triggers().forEach(b => b.setAttribute('aria-expanded', 'true'));
    if (opening || hadFocus) el.querySelector('button, a')?.focus();
    const image = el.querySelector('.account-head img');
    image?.addEventListener('load', () => image.parentNode.classList.add('has-picture'));
    if (image?.complete && image.naturalWidth) image.parentNode.classList.add('has-picture');
  }
  /** Fills the menu from what is known now. When only the sync status changed, only that text changes (focus stays). */
  function paintMenu() {
    if (!account?.available) {
      const known = savedAccount();
      return showMenu(`<p class="account-menu-title">${known ? 'Your account' : 'Sign in'}</p><p class="muted">Can’t reach Bare’s server right now. Check your connection and try again. Your items are safe on this device.</p>${known ? '<div class="account-links"><button class="menu-item" data-action="data:account-settings">Account settings</button></div>' : ''}`, 'unavailable');
    }
    if (!account.signedIn) {
      return showMenu(`<p class="account-menu-title">Sync with Google</p><p>Keep your products, lists and cart the same on your phone and computer, end-to-end encrypted with a sync passphrase only you know.</p><p class="muted">${PRIVACY} <a class="text-button" href="./privacy.html">What Bare stores</a></p><div class="account-actions"><a class="button" href="./auth/google/start">Continue with Google</a></div>`, 'out');
    }
    const picture = savedPicture(), { text, next, on } = summary();
    const layout = `in:${next}:${on}:${picture}`;
    if (menu().dataset.layout === layout && !menu().hidden) { $('#account-sync').textContent = text; return; }
    showMenu(`<div class="account-head"><span class="avatar"><svg class="icon" aria-hidden="true"><use href="./icons.svg#user"/></svg>${picture ? `<img src="${esc(picture)}" alt="" referrerpolicy="no-referrer">` : ''}</span><div><strong>Signed in with Google</strong><p class="muted" id="account-sync" role="status">${esc(text)}</p></div></div>
      <div class="account-actions">${next}</div>
      <div class="account-links"><button class="menu-item" data-action="data:account-settings">Account settings</button><button class="menu-item sign-out" data-action="data:${on ? 'sync-signout' : 'account-signout'}">Sign out</button></div>`, layout);
  }
  function closeMenu(focus = false) {
    menuTicket++; // an open still waiting for the server is cancelled
    const el = menu();
    if (!el || el.hidden) return;
    el.hidden = true; // emptied on the next open, so a link clicked just now still follows
    triggers().forEach(b => b.setAttribute('aria-expanded', 'false'));
    if (focus) triggers().find(b => !b.hidden)?.focus();
  }
  document.addEventListener('click', event => {
    const el = menu();
    if (!el || event.target.closest?.('#account-sign-in, #account-avatar')) return; // the button toggles it
    if (el.hidden || !el.contains(event.target) || event.target.closest('a, button')) closeMenu(); // hidden: cancels a late open
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !dialog.open && menu()?.hidden === false) { event.preventDefault(); closeMenu(true); } });
  win.addEventListener('hashchange', () => closeMenu());
  win.addEventListener('online', () => { if (account && !account.available) void refreshAccount(); });
  // Another tab signed in or out: what this tab knew is stale, so ask again (the header itself is repainted by account.js).
  win.addEventListener('storage', event => {
    if (event.key === 'bare-sync-v1') return paint(); // sync turned on or off in another tab
    if (event.key !== ACCOUNT_KEY && event.key !== null) return;
    closeMenu();
    accountEpoch++;
    void refreshAccount();
  });

  async function openAccount() {
    if (menu()?.hidden === false) return closeMenu(true);
    const ticket = ++menuTicket;
    await refreshAccount(); // always ask: another tab, or an expired session, may have changed it
    if (ticket !== menuTicket || dialog.open) return; // closed, navigated or a dialog opened meanwhile
    paintMenu();
  }
  function openSettings() {
    closeMenu();
    if (app.route().path === '/settings') $('#sync-section')?.scrollIntoView({ block: 'start' });
    else win.location.hash = '/settings';
  }

  // ---- Dialogs ----
  /** Opens a dialog whose form is handled here, not by the main script. */
  function form(title, body, onSubmit) {
    openDialog(title, `<form id="sync-form" novalidate>${body}<p class="form-error" role="alert" id="sync-error"></p></form>`);
    const el = dialog.querySelector('#sync-form');
    el.addEventListener('submit', async event => {
      event.preventDefault();
      const submit = el.querySelector('[type="submit"]'), label = submit.textContent;
      if (submit.disabled) return;
      $('#sync-error').textContent = '';
      submit.disabled = true;
      submit.textContent = submit.dataset.busy || 'Working…';
      const held = hold(); // closing while this runs signs out only once it ends, so a key saved late is forgotten too
      try { await onSubmit(new win.FormData(el), el); }
      catch (error) { if ($('#sync-error')) $('#sync-error').textContent = explain(error); }
      finally { release(held); if (submit.isConnected) { submit.disabled = false; submit.textContent = label; } }
    });
    el.addEventListener('change', event => {
      if (event.target.name === 'show') for (const input of el.querySelectorAll('[data-secret]')) input.type = event.target.checked ? 'text' : 'password';
    });
    return el;
  }
  const showToggle = '<label class="check-label"><input type="checkbox" name="show"> Show what I type</label>';

  /** Another account signed in (another tab) since this page asked: start again from what the server says now. */
  async function switched() {
    gate = null; // this sign-in is over, but signing out now would end the other account's new session
    if (dialog.open) dialog.close();
    await refreshAccount();
    app.toast(FAILURES['account-changed']);
  }

  /** Turn on sync (after Google sign-in): set up encryption on the first device, or unlock on the others. */
  function begin() {
    return beginning ??= beginNow().finally(() => { beginning = null; });
  }
  async function beginNow() {
    let remote;
    try { remote = await getSync().fetchAccount(); } catch (error) { return app.toast(explain(error)); }
    if (remote.accountId !== account.accountId) return switched();
    if (!syncOnHere()) gate ??= { busy: 0 }; // from here, closing without finishing signs out
    else if (getSync().status.state === 'locked') gate ??= { busy: 0, locked: true }; // closing signs out too, safely
    if (!remote.keys) return passphraseForm('setup', remote.keyRev);
    const meta = getSync().readMeta();
    if (meta?.active && meta.accountId === account.accountId && await getSync().hasKey(account.accountId)) return afterUnlock();
    await getSync().forgetKeys().catch(() => {}); // a key left from before a sign-out never unlocks a new sign-in
    unlockForm();
  }

  function passphraseForm(mode, keyRev) {
    const intro = {
      setup: '<p>Bare encrypts your items with this passphrase on this device before they’re sent, so nobody else can read them: not Bare, not Google, not anyone who gets into your Google account.</p><p class="muted">You’ll type it once on each new device. Bare can’t reset it, but a recovery key (next step) can stand in for it. Bare needs a passphrase to use your account: closing this signs you out.</p>',
      reset: '<p>Choose a new sync passphrase. The encrypted copy on Bare’s server is replaced with the items on this device.</p>',
      change: '<p>Choose a new sync passphrase. Your other devices stay unlocked, and your recovery key keeps working.</p>',
    }[mode];
    const el = form(mode === 'change' ? 'Change your sync passphrase' : 'Choose a sync passphrase', `${intro}
      <label>Sync passphrase<input name="pass" type="password" data-secret autocomplete="new-password" maxlength="200" required aria-describedby="pass-strength"></label>
      <p class="muted pass-strength" id="pass-strength" aria-live="polite">At least ${MIN_PASSPHRASE_LENGTH} characters. A few unrelated words work well.</p>
      <label>Type it again<input name="again" type="password" data-secret autocomplete="new-password" maxlength="200" required></label>
      ${showToggle}
      <div class="form-actions"><button class="button secondary" type="button" data-action="data:sync-suggest">Suggest one</button><button class="button" type="submit" data-busy="Encrypting…">${mode === 'change' ? 'Change passphrase' : 'Continue'}</button></div>`,
    async data => {
      const pass = String(data.get('pass'));
      const rating = ratePassphrase(pass);
      if (!rating.ok) fail(`${rating.label} passphrase. ${rating.hint}`);
      if (pass !== String(data.get('again'))) fail('The two passphrases don’t match.');
      if (mode === 'change') {
        await getSync().changePassphrase(pass);
        dialog.close();
        return app.toast('Passphrase changed. Your other devices stay unlocked.');
      }
      const accountId = account.accountId; // the keys are bound to this account; another tab may sign in meanwhile
      const bundle = await getSync().prepareKeys(accountId, pass);
      pending = { mode, bundle, recoveryKey: bundle.recoveryKey, keyRev, accountId };
      recoveryForm();
    });
    el.addEventListener('input', event => {
      if (event.target.name !== 'pass') return;
      const { label, hint, ok } = ratePassphrase(event.target.value);
      $('#pass-strength').textContent = event.target.value ? `${label}.${ok ? '' : ` ${hint}`}` : '';
    });
  }

  function suggest() {
    const pass = generatePassphrase();
    for (const name of ['pass', 'again']) { const input = dialog.querySelector(`[name="${name}"]`); input.value = pass; input.type = 'text'; }
    dialog.querySelector('[name="show"]').checked = true;
    dialog.querySelector('[name="pass"]').dispatchEvent(new win.Event('input', { bubbles: true }));
    dialog.querySelector('[name="pass"]').focus();
  }

  /** Shows the recovery key once; nothing is saved until the person shows they kept it. */
  function recoveryForm() {
    const key = pending.recoveryKey, last = key.slice(-4);
    form('Save your recovery key', `<p>If you forget your sync passphrase, this recovery key unlocks your synced items instead. Keep it somewhere safe, like a password manager or on paper. Bare can’t show it to anyone who hasn’t unlocked a device.</p>
      <p class="recovery-key"><code id="recovery-key">${esc(key)}</code></p>
      <div class="data-tools"><button class="button secondary" type="button" data-action="data:sync-copy-recovery">Copy</button><button class="button secondary" type="button" data-action="data:sync-download-recovery">Download as a file</button></div>
      <label>To confirm you saved it, type its last 4 characters<input name="last" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="4" required></label>
      <div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">Cancel</button><button class="button" type="submit" data-busy="Saving…">${pending.mode === 'regen' ? 'Use the new key' : 'Turn on sync'}</button></div>`,
    async data => {
      if (String(data.get('last')).trim().toUpperCase().replace(/O/g, '0') !== last) fail(`That doesn’t match. The last 4 characters are the group after the last dash.`);
      const { mode, bundle, keys, keyRev, accountId } = pending;
      if (accountId !== account.accountId) { pending = null; return switched(); } // signed in as someone else meanwhile
      if (mode === 'regen') {
        await getSync().saveKeys({ keys, keyRev, accountId });
        pending = null;
        dialog.close();
        return app.toast('New recovery key saved. The old one no longer works.');
      }
      try { await getSync().install(accountId, bundle, keyRev); }
      catch (error) {
        if (error.code !== 'already-set-up' || mode !== 'setup') throw error; // kept: Turn on sync can be tried again
        pending = null;
        return unlockForm(FAILURES['already-set-up']);
      }
      pending = null;
      if (mode === 'reset') return connect('merge'); // this device's items become the new synced copy
      await afterUnlock();
    });
  }

  function unlockForm(note = '') {
    form('Unlock sync on this device', `${note ? `<p>${esc(note)}</p>` : ''}<p>Enter your sync passphrase or recovery key. This device remembers it until you sign out.</p>${syncOnHere() ? '' : '<p class="muted">Bare needs it to use your account here: closing this signs you out.</p>'}
      <label>Passphrase or recovery key<input name="secret" type="password" data-secret autocomplete="current-password" maxlength="200" required></label>
      ${showToggle}
      <div class="form-actions"><button class="button secondary" type="button" data-action="data:sync-start-over">Forgot both?</button><button class="button" type="submit" data-busy="Unlocking…">Unlock</button></div>`,
    async data => {
      const secret = String(data.get('secret'));
      if (!secret.trim()) fail('Enter your sync passphrase or recovery key.');
      await getSync().unlock(account.accountId, secret);
      await afterUnlock();
    });
  }

  /** This device has the key: ask before mixing in another account's items, then sync. */
  async function afterUnlock() {
    if (getSync().needsChoice(account.accountId)) {
      openDialog('This device has someone else’s items', '<p>The items on this device were synced with a different Google account. Add them to this account too, or switch this device to this account’s items?</p><p class="muted">Switching deletes this device’s items first. Download a backup if you want to keep a copy.</p><div class="form-actions"><button class="button secondary" data-action="data:sync-replace">Use this account’s items</button><button class="button" data-action="data:sync-merge">Add them to this account</button></div>');
      dialog.querySelector('[data-action="data:sync-merge"]').focus();
      return;
    }
    await connect('merge');
  }

  async function connect(mode) {
    const held = hold();
    if (dialog.open) dialog.close();
    try { await getSync().connect(account.accountId, mode); } catch (error) {
      // Signing in isn't finished: say what went wrong and offer to try again (closing that signs out, as before).
      if (held && error?.code !== 'signed-out' && !dialog.open) connectFailed(mode, explain(error));
      else app.toast(explain(error));
    }
    finally { release(held); }
    if (!syncOnHere()) return;
    app.render(); // the page's intro changes once sync is on
    if (getSync().status.state === 'synced') app.toast('Sync is on. Your items are end-to-end encrypted.');
  }

  function connectFailed(mode, message) {
    const other = mode === 'replace' ? button('sync-merge', 'Add them to this account') : '';
    openDialog('Sync isn’t on yet', `<p>${esc(message)}</p><p class="muted">Bare needs this step to finish before it can use your account: closing this signs you out.</p><div class="form-actions">${other}<button class="button" data-action="data:sync-${mode}">Try again</button></div>`);
    dialog.querySelector(`[data-action="data:sync-${mode}"]`).focus();
  }

  function confirmStartOver() {
    openDialog('Start over with a new passphrase?', '<p>Without your sync passphrase or recovery key, nobody can read the encrypted copy on Bare’s server, not even Bare. Starting over deletes it and uploads the items on this device instead, encrypted with a new passphrase.</p><p class="muted">Your other devices keep their own items and ask for the new passphrase; once unlocked, they add their items back in.</p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button accent" data-action="data:sync-start-over-confirm">Start over</button></div>');
    dialog.querySelector('[data-action="close-dialog"]').focus();
  }
  async function startOver() {
    let remote;
    try { remote = await getSync().fetchAccount(); } catch (error) { return app.toast(explain(error)); }
    if (remote.accountId !== account.accountId) return switched();
    passphraseForm('reset', remote.keyRev);
  }

  async function showRecovery() {
    let key;
    try { key = await getSync().recoveryKey(); } catch (error) { return app.toast(explain(error)); }
    pending = { recoveryKey: key };
    openDialog('Your recovery key', `<p>It unlocks your synced items if you forget your sync passphrase. Keep it private.</p><p class="recovery-key"><code id="recovery-key">${esc(key)}</code></p><div class="form-actions"><button class="button secondary" data-action="data:sync-copy-recovery">Copy</button><button class="button" data-action="close-dialog">Done</button></div>`);
  }
  function confirmNewRecovery() {
    openDialog('Make a new recovery key?', '<p>Your current recovery key will stop working. Your passphrase and your unlocked devices aren’t affected.</p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button" data-action="data:sync-new-recovery-confirm">Make a new key</button></div>');
  }
  async function newRecovery() {
    try { pending = { mode: 'regen', ...await getSync().prepareRecoveryKey() }; } catch (error) { return app.toast(explain(error)); }
    recoveryForm();
  }
  async function copyRecovery() {
    const key = $('#recovery-key')?.textContent;
    if (!key) return;
    try { await win.navigator.clipboard.writeText(key); app.toast('Recovery key copied.'); } catch { app.toast('Select the key and copy it yourself.'); }
  }
  function downloadRecovery() {
    const key = $('#recovery-key')?.textContent;
    if (!key) return;
    const text = `Bare sync recovery key\n\n${key}\n\nThis key unlocks your synced Bare items if you forget your sync passphrase.\nKeep it somewhere safe and private. Anyone with it and your Google sign-in can read your synced items.\n`;
    const url = win.URL.createObjectURL(new win.Blob([text], { type: 'text/plain' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: 'bare-recovery-key.txt' });
    document.body.append(link);
    link.click();
    link.remove();
    win.setTimeout(() => win.URL.revokeObjectURL(url), 1000);
  }

  // ---- Finishing sign-in: the passphrase is required ----
  // Closing the passphrase, recovery key or unlock step before sync is on here signs out; an account that never got a
  // passphrase is deleted from the server too, so nothing is left behind.
  dialog.addEventListener('close', () => { if (gate) win.setTimeout(checkGate, 0); }); // after any next step opens
  /** Marks a step under way; returns the gate it holds (or null), for release(). */
  const hold = () => { if (gate) gate.busy++; return gate; };
  const release = held => { if (!held) return; held.busy--; if (held === gate) void checkGate(); };
  async function checkGate() {
    if (!gate || gate.busy || dialog.open) return; // a next step is showing, or a step is still under way
    const { locked } = gate;
    if (syncOnHere() && getSync().status.state !== 'locked') { gate = null; return; } // finished: sync is on here
    gate = null;
    await (locked ? leaveLocked() : cancelSignIn());
  }
  /** The passphrase prompt of a locked device was closed: sign out and clear the browser, unless that would lose items. */
  async function leaveLocked() {
    if (await getSync().safeToClear()) return leave(true);
    onlyHere();
  }
  /** Some items may exist only on this device: unlock to save them, or delete them knowingly. */
  function onlyHere() {
    openDialog('Some items are only on this device', '<p>Bare can’t confirm that everything here is in your synced account. Changes made before this device locked, or items from before you chose Start over on another device, may exist only on this device.</p><p class="muted">Unlock with your sync passphrase or recovery key to save them to your account. Signing out without unlocking deletes them from this browser for good.</p><div class="form-actions"><button class="button secondary danger" data-action="data:sync-signout-anyway">Sign out and delete them</button><button class="button" data-action="data:sync-unlock">Unlock to save them</button></div>');
    dialog.querySelector('[data-action="data:sync-unlock"]').focus();
  }
  async function cancelSignIn() {
    gate = null;
    if (dialog.open) dialog.close();
    accountEpoch++;
    leaving = true;
    let deleted = false, reached = true;
    try { deleted = await getSync().abandon(); } catch { reached = false; } finally { leaving = false; accountEpoch++; } // a check started meanwhile is stale
    account = { ...account, signedIn: !reached && Boolean(account?.signedIn) };
    rememberAccount(account.signedIn);
    app.toast(!reached ? 'Couldn’t reach Bare’s server to sign out. Try again when you’re back online.'
      : deleted ? 'Signed out. You didn’t choose a sync passphrase, so Bare deleted the new account.'
      : 'Signed out. Bare needs your sync passphrase before it can use your account.');
    app.render();
  }

  // ---- Signing out ----
  // With sync on, signing out saves first, then removes this device's items and key: nothing is left in the browser,
  // and nothing is lost. Signed in with sync never turned on here, this device's items aren't in the account, so they stay.
  function confirmSignOut() {
    openDialog('Sign out on this device?', '<p>Bare first saves your latest changes to your synced account. Then it removes your products, lists and cart from this browser and forgets its encryption key.</p><p class="muted">To get them back, sign in again and enter your sync passphrase.</p><p class="form-error" role="alert" id="sync-error"></p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button" data-action="data:sync-signout-confirm">Sign out</button></div>');
    dialog.querySelector('[data-action="data:sync-signout-confirm"]').focus();
  }
  async function signOut(force = false) {
    if (!force) {
      const go = dialog.querySelector('[data-action="data:sync-signout-confirm"]');
      const buttons = [...dialog.querySelectorAll('.form-actions button')];
      buttons.forEach(b => { b.disabled = true; });
      if (go) go.textContent = 'Saving your changes…';
      await getSync().syncNow(); // only remove what is safely in the account
      const safe = getSync().inSync() || await getSync().safeToClear(); // a locked device may still have nothing to lose
      const checked = JSON.stringify(app.state); // what was found safe to remove
      buttons.forEach(b => { b.disabled = false; });
      if (!dialog.open || !go?.isConnected) return; // closed or replaced meanwhile: do nothing
      if (!safe) {
        go.textContent = 'Try again';
        const note = $('#sync-error');
        if (note) note.textContent = getSync().status.state === 'locked'
          ? 'This device is locked, so Bare can’t save its latest changes. Unlock it first, or sign out anyway and lose any changes made here since it last synced.'
          : 'Bare couldn’t save your latest changes to your synced account, so it hasn’t signed out: removing them now would lose them. Check your connection and try again, or sign out anyway and lose those changes.';
        if (!dialog.querySelector('[data-action="data:sync-signout-anyway"]')) go.insertAdjacentHTML('beforebegin', '<button class="button secondary danger" data-action="data:sync-signout-anyway">Sign out anyway</button>');
        return;
      }
      return leave(true, checked);
    }
    await leave(true);
  }
  /** Ends the session and forgets the key; `remove` also empties this browser (items and cached Amazon pages).
   * `checked`: the items found safe to remove; if they changed meanwhile (another tab), they're kept instead. */
  async function leave(remove, checked) {
    if (dialog.open) dialog.close();
    let reached = true;
    let warning = '';
    accountEpoch++;
    leaving = true;
    try { await getSync().signOut(); } catch (error) {
      if (error.code === 'forget-failed') warning = explain(error);
      else reached = false; // the key is gone from this device; only the server session may outlive this
    } finally { leaving = false; accountEpoch++; } // a session check started meanwhile is stale
    account = { ...account, signedIn: !reached && Boolean(account?.signedIn) };
    rememberAccount(account.signedIn);
    if (remove && checked !== undefined && JSON.stringify(app.state) !== checked) {
      app.render();
      return app.toast('Signed out. Items changed in another tab just now weren’t saved to your account, so Bare left this device’s items here.');
    }
    if (remove) {
      void Promise.resolve(app.clearCache?.()).catch(() => {}); // product pages viewed here
      if (!commit(emptyState())) { app.render(); return app.toast('Signed out, but Bare couldn’t remove the items on this device. Use Delete all items instead.'); }
    }
    const unreached = 'but Bare couldn’t reach its server to end your session. Sign out again when you’re back online.';
    app.toast(warning || (!reached ? (remove ? `Your items were removed from this browser, ${unreached}` : `This device forgot its key, ${unreached}`) : remove ? 'Signed out. Your items were removed from this browser; they’re safe in your synced account.' : 'Signed out.'));
    app.render();
  }

  function confirmDelete() {
    openDialog('Delete your synced data?', '<p>This deletes everything Bare stores on its server for your account, including your encrypted items and keys, and signs out every device. Items on this device stay here. This cannot be undone.</p><div class="form-actions"><button class="button secondary" data-action="close-dialog">Cancel</button><button class="button accent" data-action="data:sync-delete-confirm">Delete synced data</button></div>');
    dialog.querySelector('[data-action="close-dialog"]').focus();
  }
  async function deleteAccount() {
    dialog.close();
    accountEpoch++;
    leaving = true;
    try { await getSync().deleteAccount(); account = { ...account, signedIn: false }; rememberAccount(false); paint(); app.toast('Your synced data was deleted. Items on this device are unchanged.'); }
    catch (error) {
      if (getSync().readMeta()?.active) void getSync().start(); // sync stays on: show its real status again
      paint();
      app.toast(`Couldn’t delete your synced data. ${explain(error)}`);
    }
    finally { leaving = false; accountEpoch++; }
  }

  /** Runs when Google sends the person back to #/settings?sync=… */
  async function finishSignIn(outcome) {
    win.history.replaceState(null, '', '#/settings');
    if (outcome !== 'signed-in') {
      if (!account) void refreshAccount(); // so the section stops saying "Checking sync…"
      return app.toast(outcome === 'cancelled' ? 'Sign-in cancelled. Nothing changed.' : outcome === 'busy' ? 'Too many sign-in attempts from your network. Wait a minute, then try again.' : 'Sign-in didn’t work. Please try again.');
    }
    const epoch = ++accountEpoch;
    await refreshAccount();
    if (epoch !== accountEpoch) return; // signed out (or in again) meanwhile
    if (!account?.signedIn) return app.toast('Sign-in didn’t work. Please try again.');
    rememberAccount(true); // keeps the picture account.js took from Google's redirect
    await begin();
  }

  return {
    paint,
    isActive: () => getSync().readMeta()?.active === true,
    /** Paints the section; `outcome` is the ?sync=… that Google's redirect carried, if any. */
    render(outcome) {
      paint();
      if (outcome) void finishSignIn(outcome);
      else if (!account) void refreshAccount();
    },
    /** On page load, when sync is on or someone signed in here: check the session, then sync or ask for the passphrase. */
    async start() {
      await refreshAccount(); // starts sync when it is on here
      if (!account?.available && getSync().readMeta()?.active) void getSync().start(); // offline: sync says so, and retries
      if (account?.signedIn && !syncOnHere() && !gate && !dialog.open && app.route().params.get('sync') == null) await begin();
    },
    actions: {
      'data:account': openAccount,
      'data:account-settings': openSettings,
      'data:sync-now': () => { void getSync().syncNow(); },
      'data:sync-connect': begin,
      'data:sync-unlock': begin, // checks what the account needs now: unlock, or a new passphrase
      'data:sync-merge': () => connect('merge'),
      'data:sync-replace': () => connect('replace'),
      'data:sync-suggest': suggest,
      'data:sync-copy-recovery': copyRecovery,
      'data:sync-download-recovery': downloadRecovery,
      'data:sync-start-over': confirmStartOver,
      'data:sync-start-over-confirm': startOver,
      'data:sync-change-pass': () => passphraseForm('change'),
      'data:sync-show-recovery': showRecovery,
      'data:sync-new-recovery': confirmNewRecovery,
      'data:sync-new-recovery-confirm': newRecovery,
      'data:sync-signout': confirmSignOut,
      'data:sync-signout-confirm': () => signOut(),
      'data:sync-signout-anyway': () => signOut(true),
      'data:account-signout': cancelSignIn, // sync not on here yet: nothing of this device's is in the account
      'data:sync-delete': confirmDelete,
      'data:sync-delete-confirm': deleteAccount,
    },
  };
}
