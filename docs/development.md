# Developing Bare

Bare is a tiny static web app (plain HTML, CSS, and JavaScript; no framework, analytics,
or runtime dependencies; its one font, Schibsted Grotesk, is self-hosted) plus an optional browser extension, **Bare Bridge**.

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

The message contract between the app and the extension is documented in [bridge-protocol.md](bridge-protocol.md).

Bare keeps the pages it has fetched in IndexedDB (up to 300 entries): under 10 minutes old is used as is, up to 7 days old is shown immediately and refreshed in the background, and older is dropped. It preloads product pages one at a time: on hover, press, touch or focus first, then up to 12 options of the open product, then every search result in the background, those on screen first (never on Save-Data, not in the background on 3G or slower, and paused while Amazon asks for a check or the settings window is open). `#/diagnostics` shows the bridge status, the last 20 requests (no queries or product numbers), and a **Clear cached Amazon data** button.

## Instant search

Off by default; the switch in Your data sets `bare-instant-v1` on this device. With it on, a 400 ms pause while typing three or more letters loads that search before Enter (`public/search.js`), and so does resting 150 ms on a suggestion (pointer or arrow keys), as a low-priority request: one at a time, at most ten a minute, none for five minutes after Amazon asks for a check or a sign-in. It uses the person's Amazon session, so Amazon can see searches that were typed or pointed at but never sent. Background product preloads pause while someone types (four seconds after the last key), because they share the extension's one low-priority slot. Keep it off by default, and keep the switch and `privacy.html` saying so.

## Sync

Sync is off by default and end-to-end encrypted. Bare asks Google for the `openid` and `profile` scopes: `openid` to know which account is yours (rows in Cloudflare D1 are keyed by an HMAC of your Google account ID), and `profile` only for the picture in the header's account button. The server ignores the name, never asks for the email, and stores neither name nor picture: the picture link reaches the page in the URL fragment, is kept only if it matches a one-time `__Host-bare_signin` cookie from the callback (so a crafted link can't set it), stays in that browser until sign-out, and is loaded straight from Google with no referrer (`public/account.js`).

Saved products, notes, lists and cart are encrypted on the device (AES-256-GCM, one envelope bound to the account, key and revision) with a random data key. The server stores that key only wrapped by the **sync passphrase** (PBKDF2-SHA-256, 600k iterations) and by a **recovery key** shown once at setup, so Google sign-in alone never reveals anything. The passphrase is required: sign-in goes straight to choosing or entering it, closing that step signs out, and an account that never got a passphrase is deleted (`DELETE /api/account?unused=1`). The design is ported from Dosely's `syncCrypto` (`public/crypto.js`); the passphrase rules and generator are in `public/passphrase.js`.

The server code lives in `server/api.js`, run by `functions/` (Cloudflare Pages Functions), with the schema in `migrations/`. Requests are rate-limited per network (20 sign-ins and 120 API calls a minute, keyed by an HMAC of the IP address): Pages Functions can't hold a rate-limiting binding, so the `bare-rate-limit` Worker in `workers/rate-limit/` holds it, with no public URL, and the Pages project reaches it through the `RATE_LIMITER` service binding in `wrangler.toml` (preview and production only; local dev and tests run unlimited, and a failing limiter lets requests through). Deploy it with `npx wrangler@4 deploy` from that folder before a Pages deployment that binds it.

## Layout

Bare is three panels: products on the left (**Results** or **Saved**), the chosen product in the middle, and the cart on the right. The address decides what each shows: `#/search?q=…`, `#/` and `#/lists/<id>` fill the left panel, `#/product/<ASIN>` the middle, and the others keep what they had, so nothing reloads while you move around. On a list just opened, the middle shows its first product without adding a step to Back. At 860px and below, each panel is a screen of its own (`body[data-screen]`), and `#/cart` is the cart's. `#/settings`, `#/how`, `#/privacy` and `#/diagnostics` open the settings window over the panels; its tabs share one step in the history, so Back closes it. On wide screens the left panel and the cart fold to a rail, and the product can fill the window (`public/panels.js`); a new search opens the left panel again, and leaving the product ends the full screen. Folding is classes on `<body>` (`fold-left`, `fold-cart`, `fold-about`, `fold-specs`), remembered in `bare-panels-v1`; full screen (`full`) is not remembered. The product lays itself out by its panel's width (container queries), not the window's. `privacy.html` stays a page of its own, and the Privacy tab reads its text from there.

## Run locally

Install Node.js 22 (22.22.2 or newer) or 24 (24.15 or newer), as the tests need, then:

```sh
npm ci
npm run dev                 # http://127.0.0.1:3000, restarts on change
npm run dev:extension       # writes .dev/extension (also allowed on 127.0.0.1 / localhost)
npm run dev:sync            # Pages Functions + local D1 on port 8788
```

Load `.dev/extension` as an unpacked extension (`chrome://extensions` or `edge://extensions` → Developer mode → Load unpacked). Never distribute the dev build: it lets local web servers talk to the extension.

On Windows, run `./start.ps1` in PowerShell if Node is not on PATH.

## Verify

```sh
npm run check
npm test
```

Tests cover the parsers (against trimmed snapshots of live Amazon pages), the extension worker's sender/payload validation, rate limiting and circuit breaker, the cart transfer, HTTP delivery and security headers, and DOM shopping flows through jsdom with a fake bridge. No test contacts Amazon. jsdom tests do not replace checking the real extension against live Amazon in a browser.

## Deploy

`public/` is the whole site. `npm run package:extension` builds `public/bare-cart-helper.zip` from `extension/`, then `dist/`, what Pages serves: `public/` with its scripts and styles in `/v/<hash of their contents>/`. Browsers keep that folder for good, so a repeat visit checks only the HTML. Requests for a folder that is gone get a real 404 that is never kept, and a tab left open across a deploy already has the parts it loads on first use (they are fetched two seconds after the page loads).

- **Cloudflare Pages** (https://bare-shop.pages.dev): connected to this GitHub repo; every push to `main` runs `npm ci && npm run check && npm test && npm run package:extension` and publishes `dist/` (branches get preview URLs). Node is pinned by `.node-version`. `public/_headers` sets CSP (including `frame-ancestors 'none'`), `nosniff`, `no-referrer`, and related headers at the edge. The `bridge.js` content-script `matches` in `extension/manifest.json` (exact origins, no wildcards) is the extension's only allowlist of Bare origins, so preview URLs cannot drive the extension.
- **GitHub Actions**: `.github/workflows/ci.yml` runs `npm run check`, `npm run package:extension`, and `npm test` on pushes to `main` and on pull requests. It does not deploy.

`server.mjs` applies the same `_headers` rules locally.

A push to `main` does not do these:

- **Database migrations.** Apply new files in `migrations/` to production before pushing code that needs them:
  `npx wrangler@4 d1 migrations apply bare-sync --env production --remote`. For the preview database, use
  `bare-sync-preview --env preview --remote`. `npm run dev:sync` migrates only the local copy.
- **Firefox add-on.** Firefox users install Bare Bridge from its
  [Firefox Add-ons listing](https://addons.mozilla.org/firefox/addon/bare-bridge/), not from the ZIP on the site, so a
  new extension version reaches them only after it is submitted there. Raise `version` in `extension/manifest.json`
  first. The listing can be behind this repo.

## Structure

| Path | Purpose |
| --- | --- |
| `public/index.html` | The three panels, the menu, icons, meta CSP |
| `public/app.js` | Hash routes, live search, products, saved lists, cart, popovers |
| `public/panels.js` | Folding panels and product sections, and the product's full screen (a small classic script, so folded panels are folded from the first frame) |
| `public/motion.js` | The few animations that need script (rolling numbers, cart lines making room, photos kept across a redraw); the rest is CSS |
| `public/settings.js` | The settings window: Your data (`data.js`, `sync-ui.js`), How it works (`guide.js`), Privacy (read from `privacy.html`), Diagnostics (`diagnostics.js`) |
| `public/forms.js` | Add or edit a product, name a list (loaded on first use) |
| `public/search.js` | Search filters and next-page preload (loaded when a search starts) |
| `public/preload.js` | Product preloading: intent (hover, touch, focus) first, then the open product's options, then every search result in the background (loaded with the bridge) |
| `public/zoom.js` | Product image zoom: hover magnifier and full-screen viewer (loaded with a product's photos) |
| `public/variants.js` | Option tiles on a product with hover previews (loaded with a product's options) |
| `public/bridge.js` | Page-side client for the Bare Bridge protocol |
| `public/core.js` | Validation, state normalization, and cart logic |
| `public/styles.css`, `public/theme.js` | Responsive UI and System/Light/Dark/Sand/Black themes |
| `public/fonts/` | Schibsted Grotesk (variable, Latin) and its license (SIL OFL 1.1) |
| `public/_headers` | Edge security headers (Cloudflare Pages) |
| `extension/` | Bare Bridge (MV3: Chrome, Edge, Brave, Firefox) |
| `scripts/build-site.mjs` | Builds `dist/` from `public/` with versioned scripts and styles |
| `scripts/package-extension.mjs` | Reproducible extension ZIP and dev build |
| `server.mjs` | Zero-dependency static server with gzip, ETags, and the `_headers` rules |
| `server/`, `functions/`, `migrations/`, `workers/` | Optional sync API, Pages Functions, D1 schema, rate-limit Worker |
| `docs/bridge-protocol.md` | App ⇄ extension contract |
| `test/` | Unit, parser, worker, HTTP, and DOM tests (`test/fixtures` holds trimmed Amazon snapshots) |
