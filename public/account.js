// The menu button at the top right: a person icon, or the Google profile picture once signed in. The menu under it says
// "Sign in to sync", or how sync is doing.
// A small classic script right after the header, so it paints before the page shows. It reads only what this browser
// remembers (bare-account-v1: { picture }), which sync-ui.js keeps up to date and announces with a "bare-account" event.
// Clicks go to sync-ui.js through the main script's data:account action.
// Back from Google, the address is #/settings?sync=signed-in&t=…&picture=…: the picture is kept only when t matches the
// one-time __Host-bare_signin cookie the server set, so a crafted link can't change it; t and picture then leave the
// address bar at once, before the rest of Bare loads.
{
  const KEY = 'bare-account-v1';
  const PICTURE = /^https:\/\/lh3\.googleusercontent\.com\/[\w\-./=~%]+$/;
  const valid = picture => typeof picture === 'string' && picture.length <= 1000 && PICTURE.test(picture);
  const signIn = document.getElementById('account-sign-in'), avatar = document.getElementById('account-avatar'), menu = document.getElementById('account-menu');
  const read = key => { try { const value = JSON.parse(localStorage.getItem(key)); return value && typeof value === 'object' ? value : null; } catch { return null; } };
  const paint = () => {
    const account = read(KEY);
    const signedIn = Boolean(account || read('bare-sync-v1')?.active); // sync on: signed in, even from before this button
    signIn.hidden = signedIn;
    menu.hidden = !signedIn;
    avatar.classList.toggle('signed-in', signedIn);
    const picture = valid(account?.picture) ? account.picture : '';
    if ((avatar.dataset.picture ?? '') === picture) return;
    avatar.dataset.picture = picture;
    avatar.classList.remove('has-picture');
    avatar.querySelector('img')?.remove();
    if (!picture) return; // the person icon stays
    const image = Object.assign(new Image(), { alt: '', referrerPolicy: 'no-referrer', decoding: 'async' });
    image.addEventListener('load', () => { if (avatar.dataset.picture === picture) avatar.classList.add('has-picture'); });
    image.src = picture;
    avatar.append(image);
  };
  const [path, query = ''] = location.hash.split('?');
  const params = new URLSearchParams(query);
  if (params.has('t') || params.has('picture')) {
    const name = '__Host-bare_signin=';
    const proof = document.cookie.split('; ').find(part => part.startsWith(name))?.slice(name.length);
    if (proof && proof === params.get('t') && params.get('sync') === 'signed-in') {
      try { localStorage.setItem(KEY, JSON.stringify({ picture: valid(params.get('picture')) ? params.get('picture') : '' })); } catch { /* the menu shows Sign in */ }
    }
    document.cookie = `${name}; Path=/; Max-Age=0; Secure; SameSite=Lax`;
    params.delete('t');
    params.delete('picture');
    const rest = String(params);
    history.replaceState(history.state, '', `${path}${rest ? `?${rest}` : ''}`);
  }
  // On a phone the page opens on the right screen from its first frame (app.js keeps this up to date).
  document.body.dataset.screen = path === '#/cart' ? 'cart' : path.startsWith('#/product/') ? 'product' : 'list';
  if (signIn && avatar) {
    paint();
    addEventListener('bare-account', paint);
    addEventListener('storage', event => { if (event.key === KEY || event.key === 'bare-sync-v1' || event.key === null) paint(); });
  }
}
