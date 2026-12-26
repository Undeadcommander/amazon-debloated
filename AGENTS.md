# Bare (amazon-debloated) — Project Agent Guide

Lightweight, keyless Amazon US shopping workspace (`public/` static app + optional `server.mjs` + MV3 Chrome/Edge extension in `extension/`). Deployed to Cloudflare Pages (`https://bare-shop.pages.dev`) from `main`.

## Commands & Verification
- `npm run check` — `node --check` syntax verification across server, web app, and extension files.
- `npm test` — Node + jsdom unit tests (`test/*.test.mjs`).
- `npm run dev` — Local server (`node --watch server.mjs`).
- `npm run dev:extension` / `npm run package:extension` — dev unpacked extension in `.dev/extension` / production ZIP in `public/`, then the deployable site in `dist/`.

## Project Gotchas
- **Deploy target:** Cloudflare Pages (`main`) is the only live site—do not deploy to ChatGPT Sites or re-add GitHub Pages unless explicitly asked. `.github/workflows/ci.yml` runs `npm run check`, `npm run package:extension`, and `npm test` (CI only, no deploy).
- **Mocks vs live Amazon DOM:** jsdom tests only verify URL strings and mocked forms. Amazon endpoints often return 503/bot checks to unauthenticated Node `fetch` and include hidden `Buy Now` fields inside shared cart forms—verify real cart-transfer/DOM changes in a real browser (`playwright` MCP) rather than relying on mocks alone.
- **Affiliate-free constraint:** Keep Bare affiliate-free unless the user explicitly provides an Associates tag.
- **Hosting:** Cloudflare Pages project `bare-shop` (https://bare-shop.pages.dev, root path, Git-connected to `main`, build `npm ci && npm run check && npm test && npm run package:extension`, output `dist`, set in `wrangler.toml`) gives Bare its own isolated origin. `public/_headers` is the single source of security headers (`server.mjs` reads it too). Keep app asset paths relative. Edit `public/`; `scripts/build-site.mjs` copies it to `dist/` with scripts and styles in `/v/<content hash>/`, the only folder browsers keep for good.
- **Bare Bridge architecture:** App ⇄ extension contract lives in `docs/bridge-protocol.md`. The `bridge.js` content-script `matches` in `extension/manifest.json` is the ONLY allowlist of Bare origins (the worker derives its sender check from it). Never add localhost/127.0.0.1 to the production manifest; use `npm run dev:extension` (`.dev/extension`).
- **Never bypass Amazon bot checks:** a browser with no Amazon session gets a "Click the button below to continue shopping" page in a tab (or an Akamai `bm-verify` interstitial), and the extension's own fetches get a bare 503 "Sorry! Something went wrong!" page carrying the `api-services-support@amazon.com` comment. All of these are `verify`, never `busy`. The extension must return `verify`, back off (a person's own retry may pass a `verify` backoff after 5 s), and ask the user to open Amazon once—never solve or automate the challenge.
- **Live-Amazon E2E:** The MCP Playwright browser can't load extensions. Use `playwright-core` with the bundled Chromium (`%LOCALAPPDATA%\ms-playwright\chromium-*`) or Brave, `launchPersistentContext` with `--load-extension=.dev/extension`, a throwaway profile in a temp dir, and one real visit to amazon.com before fetching.
- **Firefox live E2E:** the portable Firefox is `%LOCALAPPDATA%\amazon-debloated-tools\firefox-162\core\firefox.exe`. Launch it with `-profile <temp dir> -no-remote --remote-debugging-port=<port>`, then use WebDriver BiDi: `webExtension.install` (`archivePath` for an XPI, `path` for `extension/`), `browsingContext.create` a tab, and `script.evaluate` bridge requests from a bare-shop.pages.dev tab. Firefox relaunches under a new PID on Windows, so close it by matching the profile path in the process command line, never by the spawned PID. Never touch the user's real Firefox profile.
