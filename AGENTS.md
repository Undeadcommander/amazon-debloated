# Bare (amazon-debloated) — Project Agent Guide

Lightweight, keyless Amazon US shopping workspace (`public/` static app + optional `server.mjs` + MV3 Chrome/Edge extension in `extension/`). Deployed to GitHub Pages (`https://undeadcommander.github.io/amazon-debloated/`) from `main` via `.github/workflows/pages.yml`.

## Commands & Verification
- `npm run check` — `node --check` syntax verification across server, web app, and extension files.
- `npm test` — Node + jsdom unit tests (`test/*.test.mjs`).
- `npm run dev` — Local server (`node --watch server.mjs`).
- `npm run dev:extension` / `npm run package:extension` — dev unpacked extension in `.dev/extension` / production ZIP in `public/`.

## Project Gotchas
- **Deploy target:** GitHub Pages (`main`) is the live site—do not deploy to ChatGPT Sites unless explicitly asked. `.github/workflows/pages.yml` runs `npm run check` and `npm test` and builds `public/bare-cart-helper.zip` with `npm run package:extension`.
- **Mocks vs live Amazon DOM:** jsdom tests only verify URL strings and mocked forms. Amazon endpoints often return 503/bot checks to unauthenticated Node `fetch` and include hidden `Buy Now` fields inside shared cart forms—verify real cart-transfer/DOM changes in a real browser (`playwright` MCP) rather than relying on mocks alone.
- **Affiliate-free constraint:** Keep Bare affiliate-free unless the user explicitly provides an Associates tag.
- **Hosting:** Cloudflare Pages project `bare-shop` (https://bare-shop.pages.dev, root path, Git-connected to `main`, build `npm ci && npm run check && npm test && npm run package:extension`, output `public`) gives Bare its own isolated origin. GitHub Pages remains as a secondary deploy. `public/_headers` is the single source of security headers (`server.mjs` reads it too). Keep app asset paths relative.
- **Bare Bridge architecture:** App ⇄ extension contract lives in `docs/bridge-protocol.md`. The `bridge.js` content-script `matches` in `extension/manifest.json` is the ONLY allowlist of Bare origins (the worker derives its sender check from it). Never add localhost/127.0.0.1 to the production manifest; use `npm run dev:extension` (`.dev/extension`).
- **Never bypass Amazon bot checks:** a cookie-less session gets an Akamai `bm-verify` interstitial. The extension must return `verify`, back off, and ask the user to open Amazon once—never solve or automate the challenge.
- **Live-Amazon E2E:** The MCP Playwright browser can't load extensions. Use `playwright-core` with the bundled Chromium (`%LOCALAPPDATA%\ms-playwright\chromium-*`) or Brave, `launchPersistentContext` with `--load-extension=.dev/extension`, a throwaway profile in a temp dir, and one real visit to amazon.com before fetching.
