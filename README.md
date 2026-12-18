# Bare — Amazon, simplified

A fast, quiet, affiliate-free way to shop Amazon US. Bare is a tiny static web app (plain HTML, CSS, and JavaScript; no framework, analytics, third-party fonts, or runtime dependencies) plus an optional browser extension, **Bare Bridge**, that gives it live Amazon search, real product pages, and one-click cart handoff.

No account needed, no API key, no ads, no affiliate tags.

## How it works

```
Bare web app (static)  ──postMessage──▶  bridge.js (content script, Bare origin only)
                                              │ chrome.runtime messages
                                              ▼
                                         worker.js  — validates senders & payloads, rate limits,
                                              │       circuit breaker, in-flight dedupe, short cache
                                              ▼
                       offscreen.html (Chromium) / event page (Firefox)
                         amazon-data.js — fetches allowlisted Amazon pages with YOUR browser session
                         parse.js       — turns HTML into small JSON summaries (DTOs)
```

- The extension fetches only `www.amazon.com/s`, `/dp/<ASIN>`, the cart, and `completion.amazon.com` suggestions.
- Parsing happens **inside the extension**. Raw HTML, cookies, CSRF tokens, delivery address, and account details never reach the page (enforced by canary tests).
- If Amazon asks the browser to verify itself (bot check / CAPTCHA), Bare stops, backs off, and asks you to open Amazon once. It never tries to solve a challenge.
- Without the extension, Bare still works as a local list/cart workspace with links out to Amazon.

The message contract between the app and the extension is documented in [docs/bridge-protocol.md](docs/bridge-protocol.md).

## Optional sync with Google

Sync is off by default and end-to-end encrypted. Bare asks Google for the `openid` and `profile` scopes: `openid` to know which account is yours (rows in Cloudflare D1 are keyed by an HMAC of your Google account ID), and `profile` only for the picture in the header's account button. The server ignores the name, never asks for the email, and stores neither name nor picture: the picture link reaches the page in the URL fragment, is kept only if it matches a one-time `__Host-bare_signin` cookie from the callback (so a crafted link can't set it), stays in that browser until sign-out, and is loaded straight from Google with no referrer (`public/account.js`). Your saved products, notes, lists and cart are encrypted on the device (AES-256-GCM, one envelope bound to the account, key and revision) with a random data key. The server stores that key only wrapped by your **sync passphrase** (PBKDF2-SHA-256, 600k iterations) and by a **recovery key** shown once at setup, so Google sign-in alone never reveals anything: a device must be unlocked with one of the two, and signing out forgets its key. The passphrase is required: sign-in goes straight to choosing or entering it, closing that step signs out, and an account that never got a passphrase is deleted (`DELETE /api/account?unused=1`). The design is ported from Dosely's `syncCrypto` (`public/crypto.js`); the passphrase rules and generator are in `public/passphrase.js`.

The **Your data** page has sign in, unlock, change passphrase, show or replace the recovery key, start over (when both secrets are lost), sign out (saves first, then removes this device's items, cached pages and key) and delete-my-synced-data. Details are in [public/privacy.html](public/privacy.html), served at `/privacy.html`. The server code lives in `server/api.js`, run by `functions/` (Cloudflare Pages Functions), with the schema in `migrations/`. Requests are rate-limited per network (20 sign-ins and 120 API calls a minute, keyed by an HMAC of the IP address): Pages Functions can't hold a rate-limiting binding, so the `bare-rate-limit` Worker in `workers/rate-limit/` holds it, with no public URL, and the Pages project reaches it through the `RATE_LIMITER` service binding in `wrangler.toml` (preview and production only; local dev and tests run unlimited, and a failing limiter lets requests through). Deploy it with `npx wrangler@4 deploy` from that folder before a Pages deployment that binds it.

## Run locally

Install Node.js 22 or newer, then:

```sh
npm ci
npm run dev                 # http://127.0.0.1:3000, restarts on change
npm run dev:extension       # writes .dev/extension (also allowed on 127.0.0.1 / localhost)
```

Load `.dev/extension` as an unpacked extension (`chrome://extensions` or `edge://extensions` → Developer mode → Load unpacked). Never distribute the dev build: it lets local web servers talk to the extension.

On the Windows machine used to build this project, run `./start.ps1` in PowerShell if Node is not on PATH.

## Using Bare Bridge

**Firefox (desktop):** install [Bare Bridge from Firefox Add-ons](https://addons.mozilla.org/firefox/addon/bare-bridge/) and allow it on amazon.com when asked. Bare's **Set up** dialog links there on Firefox, and an open Bare tab connects as soon as the add-on is installed.

**Chrome, Edge, Brave:** until those store listings are live, install it manually:

1. In Bare, choose **Set up** and download `bare-cart-helper.zip`. Extract it.
2. Open `chrome://extensions` or `edge://extensions`, turn on **Developer mode**, choose **Load unpacked**, and select the extracted folder.
3. Refresh Bare. Search now runs live against Amazon US, with Amazon's own filters for each search (brand, price, reviews, delivery, size, and the rest) and the next page of results loaded ahead; product pages show photos, prices, ratings, highlights, and options; **Continue to Amazon** adds your cart quantities to your Amazon cart and verifies them.

Bare keeps the pages it has fetched in your browser (IndexedDB, up to 300 entries) so repeat visits are instant: under 10 minutes old is used as is, up to 7 days old is shown immediately and refreshed in the background, and older is dropped. It also quietly warms product pages when you hover, press, touch or focus a product link (at most 2 at a time and 12 a minute, never on Save-Data). Product pages show Amazon's coupon line when there is one. `#/diagnostics` (linked from the footer) shows the bridge status, the last 20 requests (no queries or product numbers), and a **Clear cached Amazon data** button.

Your products, lists and cart live only in this browser. **Your data** (`#/settings`, linked from the footer) downloads them as a backup file and restores one, either merged with what is already there or replacing it. **Send to another device** on the cart page makes a link that carries the cart inside the URL fragment (`#/import?cart=…`), so it never reaches a server; opening it shows the products first and adds them only when you confirm. Both work without an account and without Bare Bridge, so a cart started on a phone can be finished on a desktop with the extension.

Amazon can still require choosing an option or seller; use **View on Amazon** for those items. The local cart holds up to 50 distinct products and 99 units each.

## Verify

```sh
npm run check
npm test
```

Tests cover the parsers (against trimmed snapshots of live Amazon pages), the extension worker's sender/payload validation, rate limiting and circuit breaker, the cart transfer, HTTP delivery and security headers, and DOM shopping flows through jsdom with a fake bridge. No test contacts Amazon. jsdom tests do not replace checking the real extension against live Amazon in a browser.

## Deploy

`public/` is the whole site. `npm run package:extension` builds `public/bare-cart-helper.zip` from `extension/`.

- **Cloudflare Pages** (https://bare-shop.pages.dev): connected to this GitHub repo; every push to `main` runs `npm ci && npm run check && npm test && npm run package:extension` and publishes `public/` (branches get preview URLs). Node is pinned by `.node-version`. `public/_headers` sets CSP (including `frame-ancestors 'none'`), `nosniff`, `no-referrer`, and related headers at the edge. The `bridge.js` content-script `matches` in `extension/manifest.json` (exact origins, no wildcards) is the extension's only allowlist of Bare origins, so preview URLs cannot drive the extension.
- **GitHub Actions**: `.github/workflows/ci.yml` runs `npm run check`, `npm run package:extension`, and `npm test` on pushes to `main` and on pull requests. It does not deploy.

`server.mjs` applies the same `_headers` rules locally.

## Structure

| Path | Purpose |
| --- | --- |
| `public/index.html` | App shell, meta CSP, accessible navigation |
| `public/app.js` | Hash routes, live search, product pages, lists, cart |
| `public/search.js` | Search filters and next-page preload (loaded when a search starts) |
| `public/zoom.js` | Product image zoom: hover magnifier and full-screen viewer (loaded with a product's photos) |
| `public/bridge.js` | Page-side client for the Bare Bridge protocol |
| `public/core.js` | Validation, state normalization, and cart logic |
| `public/styles.css`, `public/theme.js` | Responsive UI and System/Light/Dark/Sand/Ocean themes |
| `public/_headers` | Edge security headers (Cloudflare Pages) |
| `extension/` | Bare Bridge (MV3: Chrome, Edge, Brave; Firefox via [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/bare-bridge/)) |
| `scripts/package-extension.mjs` | Reproducible extension ZIP and dev build |
| `server.mjs` | Zero-dependency static server with gzip, ETags, and the `_headers` rules |
| `docs/bridge-protocol.md` | App ⇄ extension contract |
| `test/` | Unit, parser, worker, HTTP, and DOM tests (`test/fixtures` holds trimmed Amazon snapshots) |
