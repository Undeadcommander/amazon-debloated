# Bare Bridge protocol (web app ⇄ extension)

The Bare web app never talks to Amazon directly. When the **Bare Bridge** extension is
installed, a tiny content script (`extension/bridge.js`) runs on Bare's own origin and relays
`window.postMessage` requests to the extension, which fetches Amazon with the user's own
browser session, parses the HTML **inside the extension**, and returns small JSON DTOs.
Raw Amazon HTML, cookies, CSRF tokens, and account details never reach the page.

## Transport

Page → content script:

```js
window.postMessage({ channel: 'bare-bridge', direction: 'request', id, type, payload }, location.origin);
```

Content script → page (exactly one response per request `id`):

```js
{ channel: 'bare-bridge', direction: 'response', id, ok: true, data }
{ channel: 'bare-bridge', direction: 'response', id, ok: false, error }   // error is a code below
```

- `id`: string, unique per request (e.g. `crypto.randomUUID()`).
- The page must ignore messages whose `event.source !== window`, whose `event.origin !== location.origin`,
  or whose `channel`/`direction` do not match.
- Detection: the app sends `ping`; no response within ~700 ms means "no extension" (Tier 0).
  The content script also posts `{ channel: 'bare-bridge', direction: 'announce', version }` once at load.

## Request types

| type | payload | data |
|---|---|---|
| `ping` | `{}` | `{ ready: true, version: '2.0.0' }` |
| `suggest` | `{ q }` (1–200 chars) | `{ q, suggestions: string[] }` (≤ 10) |
| `search` | `{ q, page = 1, sort = '' }` | `SearchResult` |
| `product` | `{ asin }` | `Product` |
| `cart:open` | `{ items: [{ id: ASIN, quantity: 1–99 }] }` (1–50, unique) | `{ opened: true }` |

`sort` is one of `''` (relevance), `'price-asc-rank'`, `'price-desc-rank'`, `'review-rank'`, `'date-desc-rank'`
(Amazon's own sort, so ordering is correct across all pages, not just one page of cards).

## DTOs

```ts
type ImageId = string;               // /^[A-Za-z0-9+%-]{6,40}$/, e.g. '71k0d1eTetL'
// Build URLs in the app, never accept raw URLs:
//   card:   https://m.media-amazon.com/images/I/${id}._AC_UL320_.jpg   (2x: _AC_UL640_)
//   detail: https://m.media-amazon.com/images/I/${id}._AC_SL1000_.jpg  (thumb: _AC_US100_)

interface SearchItem {
  asin: string;            // /^[A-Z0-9]{10}$/
  title: string;           // ≤ 300 chars
  brand: string | null;    // ≤ 80
  price: number | null;    // USD dollars, e.g. 9.99
  listPrice: number | null;// strike-through "List/Typical" price when shown
  rating: number | null;   // 0–5
  reviews: number | null;  // integer count (approximate when Amazon shows "92.8K")
  image: ImageId | null;
  badge: string | null;    // e.g. 'Best Seller', 'Overall Pick' (≤ 40)
  sponsored: boolean;      // true only for ads; the app hides these by default
}
interface SearchResult { q: string; page: number; sort: string; items: SearchItem[]; hasNext: boolean; }

interface Product {
  asin: string;
  title: string;
  brand: string | null;
  price: number | null;
  listPrice: number | null;
  rating: number | null;
  reviews: number | null;
  images: ImageId[];                // ≤ 10, first is the main image
  bullets: string[];                // ≤ 10, each ≤ 500 chars ("About this item")
  details: [string, string][];      // ≤ 12 label/value pairs (product overview)
  breadcrumbs: string[];            // ≤ 6 category names
  availability: string | null;      // ≤ 120, e.g. 'In Stock', 'Currently unavailable.'
  buyable: boolean;                 // Amazon offers a standard one-time Add to Cart for this ASIN
  soldBy: string | null;
  shipsFrom: string | null;
  variants: null | {
    dimensions: string[];           // e.g. ['Color', 'Length', 'Size']
    options: { asin: string; values: string[] }[];   // ≤ 80; values align with dimensions
  };
}
```

## Error codes

| code | meaning | app behavior |
|---|---|---|
| `no-bridge` | (app-side) extension absent / timed out | Tier 0: link out to Amazon |
| `verify` | Amazon asked this browser to verify (bot check / CAPTCHA) | "Open Amazon once, then try again" — link to `https://www.amazon.com/`. **Never** try to solve it. |
| `signin` | Amazon redirected to sign-in | "Sign in on Amazon, then try again" |
| `permission` | the browser has not granted (or the user revoked) Bare Bridge's amazon.com host access — mainly Firefox | "Allow Bare Bridge on amazon.com from the extensions menu, then try again" |
| `busy` | rate limiter / circuit breaker open | show cached data if any; "Amazon is busy, try again in a minute" |
| `not-found` | 404 / no such product | "This product is no longer on Amazon" |
| `unavailable` | network failure, 5xx, or parse failure | "Couldn't reach Amazon" + Open on Amazon link |
| `bad-request` | payload failed validation | programming error |
