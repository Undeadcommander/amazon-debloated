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
  The app treats an announce as "bridge available": Firefox injects a freshly installed add-on into open tabs,
  so a Bare tab that first saw no extension connects without a reload.

## Request types

| type | payload | data |
|---|---|---|
| `ping` | `{}` | `{ ready: true, version: '2.4.0' }` |
| `suggest` | `{ q }` (1–200 chars) | `{ q, suggestions: string[] }` (≤ 10) |
| `search` | `{ q, page = 1, sort = '', rh = '', priority? }` | `SearchResult` |
| `product` | `{ asin, priority? }` | `Product` |
| `cart:open` | `{ items: [{ id: ASIN, quantity: 1–99 }] }` (1–50, unique) | `{ opened: true }` |

`sort` is one of `''` (relevance), `'price-asc-rank'`, `'price-desc-rank'`, `'review-rank'`, `'date-desc-rank'`
(Amazon's own sort, so ordering is correct across all pages, not just one page of cards).

`rh` is Amazon's own refinement string (its `rh=` URL parameter, e.g. `'p_123:3271|234478,p_72:2661618011'`: terms joined by
`,`, values of one term by `|`). The app never composes it except for the price range (`p_36:<min cents>-<max cents>`, either end
may be empty); otherwise it sends back exactly the `rh` of a `FilterOption` that the extension read from Amazon's sidebar, so a
filtered search is the one amazon.com would show. It is a string of at most 1000 characters with no control characters, or
`bad-request`. Extensions before 2.2.0 ignore `rh` and send no `filters`; the app then says the results are not filtered.

### Priority (prefetching)

`search` and `product` accept an optional `priority: 'low'`. A low-priority request is a prefetch: the extension
answers from its own cache or **fails fast with `busy`** instead of queueing behind or ahead of real requests.
Omitting `priority` (or passing `'normal'`) means a normal request; other values fail with `bad-request`. The app treats any prefetch error silently
(no UI); if the user then opens the page, it asks again normally. The app preloads product pages one at a time
(`public/preload.js`): on hover (the pointer moving over a product link for 120 ms), press, touch or keyboard focus of a product link first, then up to 12 options (variants) the open product's tiles lead to, then every result of the
search page, those on or near the screen first, while that page is shown and the tab is visible (not on Save-Data; the background
queue also skips 3G-or-slower connections). `busy` waits and tries again
(backing off up to 15 s; after six in a row it rests two minutes, then resumes); `verify`, `signin`, `permission` or `no-bridge` stop preloading for at least five minutes (it picks up again on the next hover or search); other errors skip that product.
It also preloads the **next page of search results** (same `q`, `sort` and `rh`, `page + 1` up to 20) once a results page is
shown with fresh data and `hasNext`, and warms the first 8 card photos of that page; a page visit reuses a preload still in
flight. A preload that fails with `busy` is tried again, up to three times, while the person is still on the page before it: as soon
as the product preload holding the slot finishes (it goes before any other product preload, hovered ones included), or after
1.2 s otherwise. Product preloads hold off while it is in flight. With Instant search on (off by default), what is typed in the search box is
preloaded the same way after a pause, as is a suggestion someone rests on, and background product preloads hold off while they type. No kind runs when `navigator.connection.saveData` is set or when the bridge is not available.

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
interface SearchResult { q: string; page: number; sort: string; rh: string; items: SearchItem[]; hasNext: boolean;
  filters: SearchFilter[]; }       // rh and filters: since 2.2.0

// Amazon's refinement sidebar for this search, in Amazon's order (≤ 40 sections, ≤ 40 options each).
interface SearchFilter {
  title: string;                   // ≤ 60, e.g. 'Brands', 'Customer Reviews', 'Price', 'Delivery Day', "Men's Shoe Size"
  key: string;                     // Amazon's refinement key, e.g. 'p_123', 'p_72', 'p_36' (price); '' when unknown
  multi: boolean;                  // Amazon shows checkboxes (several values can combine)
  clear: string | null;            // rh of Amazon's "Clear" link for this section, when shown
  options: FilterOption[];
}
interface FilterOption {
  label: string;                   // ≤ 80, e.g. 'Anker', '4 Stars & Up', 'Up to $10', 'Black'
  selected: boolean;               // in effect now; its rh then removes it, as on Amazon
  rh: string;                      // the search's full refinement string after choosing this option
  q?: string;                      // only when Amazon's link searches other words ("Popular Shopping Ideas")
}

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
  coupon: string | null;            // ≤ 80, e.g. 'Save 10% with coupon', 'Apply $5 coupon'. Optional: older
                                    // extensions omit it and the app treats a missing or invalid value as null.
  returns?: null | {                // Amazon's "Frequently returned item" warning. Optional (2.4.0+): older extensions omit it.
    title: string;                  // ≤ 80, e.g. 'Frequently returned item', 'Frequently returned due to poor fit'
    note: string | null;            // ≤ 160, Amazon's line under it, when there is one
  };
  variants: null | {
    dimensions: string[];           // e.g. ['Color', 'Length', 'Size']
    options: { asin: string; values: string[]; image?: ImageId }[];   // ≤ 300; values align with dimensions;
                                    // image is that variant's main photo (from the page's per-variant galleries)
    choices?: { value: string; image: ImageId | null }[][];  // per dimension, each value in the order Amazon's
                                    // tiles show it, with the tile's photo or null. Optional (2.3.0+): older
                                    // extensions omit it and option images; the app then lists values in option order.
  };
}
```

## Client-side caching (app only, no protocol change)

The app keeps the already-cleaned DTOs of searches and products in IndexedDB (`bare-cache`, ≤ 300 entries, oldest
evicted first; in memory when IndexedDB is unavailable). Under 10 minutes old they are used without asking the
extension; up to 7 days old they are shown immediately and refreshed in the background; older ones are discarded.
If a background refresh of a product fails, the cached page stays with "Prices may have changed. Amazon confirms
the price at checkout." Everything is cleared by **Clear cached Amazon data** on `#/diagnostics` and by "Delete all items".

## Error codes

| code | meaning | app behavior |
|---|---|---|
| `no-bridge` | (app-side) extension absent / timed out | Tier 0: link out to Amazon |
| `verify` | Amazon asked this browser to verify (bot check / CAPTCHA), or answered with its automated-traffic 503 because the browser has no Amazon session yet (fresh profile: Amazon shows a "Continue shopping" page) | "Open Amazon once, then try again" — link to `https://www.amazon.com/`. **Never** try to solve it. |
| `signin` | Amazon redirected to sign-in | "Sign in on Amazon, then try again" |
| `permission` | the browser has not granted (or the user revoked) Bare Bridge's amazon.com host access — mainly Firefox | "Allow Bare Bridge on amazon.com from the extensions menu, then try again" |
| `busy` | rate limiter / circuit breaker open, or a `priority: 'low'` request that could not be answered from cache | show cached data if any; "Amazon didn't answer. Open Amazon once, then try again in a minute" with an Open Amazon link (older extensions report a no-session 503 as `busy`); silent for prefetches |
| `not-found` | 404 / no such product | "This product is no longer on Amazon" |
| `unavailable` | network failure, 5xx, or parse failure | "Couldn't reach Amazon" + Open on Amazon link |
| `bad-request` | payload failed validation | programming error |

A `verify` or `busy` failure opens a circuit breaker (15 s or 30 s, doubling up to 10 min) that answers with the same code
without contacting Amazon. During a `verify` backoff, one normal-priority request (a person's search, product page or
**Try again**) may reach Amazon once 5 s have passed since the last attempt, so "Open Amazon once, then try again" works
right away; low-priority prefetches always wait the backoff out. Any success closes the breaker.
