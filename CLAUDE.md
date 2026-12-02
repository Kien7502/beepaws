# CLAUDE.md — BeePaws Storefront

Guidance for Claude Code in this repository. This file holds **durable** facts only; session state (branch progress, pending decisions, experiment status) lives in auto-memory — read `project_beepaws_state.md` / `experiment_skill_redesign.md` there before starting work, and update them when state changes.

## Commands

```bash
npm run dev       # dev server (localhost:3000)
npm run build     # next build --webpack  (webpack forced for Next 16 compat)
npm run start     # serve production build
npm run lint      # eslint (eslint-config-next flat config)
npx tsc --noEmit  # type-check without emitting
```

No test framework exists. **`npx tsc --noEmit` and `npm run build` are the correctness gates before any commit.**

## Stack

Next.js 16 App Router · React 19 · TypeScript · Tailwind CSS v4 · Lucide icons · next-themes.

**Content icons (2026-09-15):** authored icon names (`beepaws.faq_items`, `product_bullets`, `comparison_rows`) resolve through `lib/content-icons.ts`, which maps lucide's **entire** `icons` catalog (~1700) so the admin picker can offer any of them without a hand-mirrored list going stale. That module is `server-only` **on purpose** — importing the catalog into a client component ships ~400KB of unused glyphs. A client component that needs an authored icon receives it as a rendered ReactNode from its server parent; `FAQSection` (server: data + glyphs) / `FAQAccordion` (client: open state only) is the pattern to copy.

## Architecture

### Data layer — Shopify Admin GraphQL API (server-only)

All catalog data flows through the **Admin API** (not the Storefront API) because it avoids the `published_status` restriction:

```
Server Component → lib/shopify/queries.ts → admin-catalog.ts → admin-graphql.ts
                                          → POST /admin/api/2025-04/graphql.json
```

| File | Role |
|---|---|
| `lib/shopify/queries.ts` | public façade: `getProducts`, `getProduct`, `getCollections`, `getFullProductForPage` |
| `lib/shopify/admin-catalog.ts` | GraphQL query strings + mapping to `types/shopify.ts` shapes |
| `lib/shopify/admin-graphql.ts` | low-level fetch with `X-Shopify-Access-Token`; defaults `cache: "no-store"`, callers opt into `force-cache` + `tags: ["products"]` |
| `lib/shopify/admin-credentials.ts` | token from `SHOPIFY_ADMIN_ACCESS_TOKEN` or client-credentials OAuth (cached in memory) |
| `lib/shopify/admin-product-page.ts` | rich PDP metafield data (the `beepaws.*` content schema) |
| `lib/shopify/bundle-contents.ts` | resolves a Shopify bundle's components/variants (bundle PDP + inline tier picker) |
| `lib/shopify/draft-preview.ts` | admin-tool draft preview: `fetchAdminDraft` + `beepawsFromDraft` |
| `lib/shopify/mutations.ts` + `cart-client.ts` | Storefront Cart API, browser-safe (`NEXT_PUBLIC_SHOPIFY_STOREFRONT_ACCESS_TOKEN`) |
| `lib/shopify/storefront-cart.ts` | server-side fresh-cart creation for checkout (`createCartWithLines`) |
| `lib/shopify/domain.ts` | `normalizeStorefrontApiHost` — requires the `.myshopify.com` host, throws on custom domains |

### Cart — two layers

1. `components/cart/CartProvider.tsx` — app-wide React context. Syncs to the Shopify Storefront Cart API when `NEXT_PUBLIC_SHOPIFY_STOREFRONT_ACCESS_TOKEN` is set; otherwise falls back to `localStorage` (`beepaws_local_cart_v1`). Exposes `drawerOpen / openDrawer / closeDrawer`.
2. `components/cart/CartDrawer.tsx` — right-edge slide panel, rendered once in `app/layout.tsx`. Quantity updates are debounced 600 ms before hitting the API.

`addItem()` is always optimistic: local state updates immediately, then the Shopify call reconciles.

### Caching / revalidation

Catalog queries use `cache: "force-cache"` + `next: { tags: ["products"] }`. The webhook at `app/api/revalidate/route.ts` verifies the Shopify HMAC (or the admin's derived key) then calls `revalidateTag(tag, { expire: 0 })` — **immediate expiry, not `"max"`** (2026-10-12). With `"max"` (stale-while-revalidate) the caller's own warm-up request was served the OLD data while the refresh ran in the background: the admin's preview showed a bundle price the owner had just fixed until a second visit. Every caller here is an outside system announcing a change that already happened, which is exactly the case Next's docs give `{ expire: 0 }` for. Measured locally: with `"max"` the first visit after a refresh was as fast as the second (served stale); with `{ expire: 0 }` it waits for fresh data. Production keeps `"max"` until this branch deploys. Pages declare `export const revalidate = 3600` as ISR fallback; pages still on `force-dynamic` bypass all caching.

**A failed Shopify read must THROW, never return "nothing" (found 2026-10-21).** `unstable_cache` stores whatever its function returns, and the readers in `lib/shopify/queries.ts` and `lib/shopify/listicles.ts` used to catch errors and return `[]`/`null`. One connect timeout during a build was cached as "no content": the flagship PDP rendered its Lorem placeholders and the listicle 404'd, and every later build reused it (until `.next/cache` was cleared). Vercel keeps that cache between deploys too. Now: only a real "not found" returns empty; an error skips the cache, is retried uncached (3 tries, 0.5s/1s backoff), then THROWS — a build stops (the previous deploy stays live) and an ISR revalidation keeps serving the last good page. `getProduct`, `getFullProductForPage` and `getListicle` throw; `getProducts` and `getListicleSlugs` (prebuild lists, collection pages) still degrade to `[]` for that request, uncached. Any new cached reader must follow the same rule. The component-level Lorem defaults still show when a product genuinely has NO content (the spray pages, 2026-10-21) — see the launch checklist.

### Checkout

Two paths, both meaning "check out exactly these lines":
1. Cart drawer uses `cart.checkoutUrl` from the synced Storefront cart directly when available; otherwise it POSTs all items to `app/api/shopify/cart/checkout/route.ts`.
2. PDP "Buy It Now" (`VariantSelector`) POSTs its lines to the same route.

The route always creates a **fresh** Shopify cart via `createCartWithLines` and returns its `checkoutUrl`. Never reintroduce a persistent server-side cart with line merging — the old cookie-cart merge flow made every buy-now stack onto up to 14 days of earlier lines at checkout (bug fixed 2026-07-18); the route deletes the legacy `shopify_storefront_cart_id` cookie on each hit.

### Ad attribution — utm_* on the cart (2026-11-04)

The admin's Ads → Results matches Shopify orders to Meta ads by `utm_campaign` / `utm_term` / `utm_content` (campaign / ad set / ad name — the ad launcher's default URL tags). A headless store may get nothing in Shopify's own `customerJourneySummary`, so `lib/attribution.ts` carries them: landing with `utm_*` in the URL stores them in the first-party cookie `beepaws_utm` (7 days = Meta's default click window; last touch — a later landing WITH tags replaces them, one without keeps them), and every cart gets them as attributes (`utm_source`…`utm_content`), which Shopify copies onto the order. Three paths: the client `createCart` adds them; the checkout route reads the cookie from the request for Buy it now's fresh cart; and a cart made BEFORE the ad visit is updated by `syncCartUtm` (CartProvider, once per cart + tag set). **`cartAttributesUpdate` replaces ALL attributes**, so writers read first and write everything back (`withUtm`, kit-shipping's `setCartRecord`), and the client runs both on ONE chain (`cartAttrChain`) so they never interleave; checkout awaits it via `syncKitShipping`. First-party only (nothing goes to Meta), so it isn't gated on the privacy opt-out — the Meta Pixel will be. Verified 2026-11-04 on a production build against the real store: landing → cookie, a plain page keeps it, Add to cart → all five tags + `return_url`, an older cart picks up a NEW ad's tags (stale ones dropped), Buy it now's cart carries them; live Cart API checks also showed the kit record survives the sync.

### Bundles

Real Shopify bundles (created by the sibling admin tool, always tagged `bundle`): they are hidden from collection listings; a bundle's own PDP renders a "What's included" section from `lib/shopify/bundle-contents.ts`; a regular product's pricing tier can link a bundle via `beepaws.bundle_tiers[i].bundle`, which drives an inline bundle picker in `VariantSelector` (Add/Buy adds the chosen bundle variant). Contract doc: `docs/bundles-from-admin.md`.

**Decision 2026-10-11 (owner): BUNDLES ARE THE KIT MECHANISM; composed kits scrapped — BUILT 2026-10-12 on `experiment/apple-design`.** Found while testing: every tier on the flagship silently fell back to the code-defined `TIERS` composition (device + spray as separate lines, $74.90) — the published Complete Care kit pointed at the spray's OLD handle, and the linked `bundle` product is a Draft on no sales channel. The rule (owner-approved, header comment in `VariantSelector.tsx`): a tier WITH a bundle link sells that bundle; the FIRST tier WITHOUT one sells the product alone (Starter Kit = device); any later unlinked tier, or one whose bundle can't be sold, is HIDDEN, never faked; with one visible tier the tier cards drop and the colour picker + button are the buy box; a product with NO tiers keeps quantity mode (the spray). Complete Care (index 1) is pre-selected when visible. Tier `badge` is authored (no hardcoded "Best value"). Tier gifts KEPT (owner) — product-alone tiers only, since the gift discount fires on the main product's line. Removed: `tierKits`/kit pickers/kit deals/kit subscriptions, the code-defined `TIERS` fallback and its add-on pool (two fewer Shopify queries per PDP render), the per-unit Family Pack pickers. Verified 2026-10-12 against live data: flagship shows only the device (its live tiers have no bundle links until the owner Pushes), cart gets 1 device; spray unchanged. Prices: the admin's `docs/beepaws-pdp-revision-2026-10-05.md` is the source of truth.
**Calm Start Protocol section (2026-10-13, revision doc §3):** `components/product/CalmStart.tsx`, right after Mechanism (its callout is about the first use) on a cream band — waves toffee → cream → card; without content the band and its waves are skipped and the old toffee → card wave returns. Laid out as a JOURNEY, not an article (owner: the first cut — centred text over three equal cards — read "bland, like a boring article"; the redesign was "much, much better"): pitch on the left (heading via withAccent, intro), and on the right a timeline `<ol>` whose stops are the days (authored lucide icon via contentIcon — server component — plus a "dose" tag that shows the routine growing) and whose LAST stop is the closing line in a dark cocoa card with a couch icon; the path is drawn per segment so it ends exactly at the last stop. The email guide is a honey card, level with the finale on desktop (`md:self-end`), last on phones. **Only claim what exists:** the guide email promises the routine and tips for nervous dogs — the doc's "short video walkthrough" was dropped (owner, 2026-10-13: no video). The middle of the left column is the slot for an optional illustration if the owner wants one. Content: `beepaws.calm_start_intro` + `beepaws.calm_start_days` (read by both readers: `admin-product-page.ts`, `draft-preview.ts`). Renders nothing without a heading or a day — no placeholder copy.
**No free-shipping claims anywhere (owner, 2026-10-13).** Every "Free shipping over $50" is gone — the header banner (every page), the buy-box trust line, the homepage strips, and the PDP's closing small print (content, admin draft). Each slot now carries something stronger: the banner leads with the **60-day** risk-free guarantee + "No anesthesia, no vet bill" (phones show only the guarantee — the full line wrapped and stranded "Shop now"); the buy box says "No anesthesia needed"; elsewhere "Real-person support". Adjacent "30-day" text became 60-day (revision doc 2026-10-05). Also removed: "Safe & vet-approved" on the homepage strip (no vet behind the claim) → "No anesthesia needed". Don't reintroduce a shipping promise unless the store's shipping rules actually back it.

**Free shipping on kits (2026-10-15, owner; admin CLAUDE.md → Decisions has the full story).** Shopify can't target free shipping at products, so `lib/shopify/kit-shipping.ts` gives each cart that holds a kit its own single-use, expiring free-shipping code (minimum spend = that cart's kit total) through the Admin API. Wired in three places: the cart provider syncs after every cart change **Shopify has confirmed** (400ms debounce) and exposes `kitShipping`/`syncKitShipping`; the drawer awaits a sync (≤8s) before checkout and shows "Free standard shipping on your kit"; the Buy it now route (`app/api/shopify/cart/checkout`) attaches it before returning the checkout URL. Settings come from the shop metafield `beepaws.kit_shipping` (cached 60s), written by the admin's Discounts card; OFF until the owner switches it on. Never blocks a purchase: any failure just means no code. **Badge:** while it's on, a selected kit lists "Free standard shipping" (truck icon) with its contents — `kitShippingEnabled()` reads the switch through the data cache under the `products` tag so the PDP stays ISR (`●`); the admin card refreshes that tag on save. **Limits:** a store-wide cap on live codes (`maxLiveCodes`, default 500; count = Shopify's, refreshed every 30s, + codes made here in the last 2 min, because Shopify's search lags) and a per-IP throttle on `/api/cart/kit-shipping` (30/min, 429 beyond). **Broke silently once (found 2026-10-26):** Shopify began rejecting `$codes: [String!]` for `cartDiscountCodesUpdate(discountCodes:)` ("Nullability mismatch"; the argument is `[String!]!`) some time after the 2026-10-15 test, same API version — every kit cart made a code that never reached the cart. **Declare GraphQL variables with the argument's own nullability**; a failed attach now deletes the fresh code, so a fault like this can't pile up codes. **Lagged one change behind (found 2026-12-02, live test carts after the store move):** the provider synced on the cart's lines as SHOWN, which the optimistic update changes before Shopify has the line — so adding a kit to a non-empty cart made the server read the old cart (device, then a kit → no code; + a second kit → a code for the first kit's total), and Shopify's answer, with the same lines, never asked again. Checkout re-synced but waited only 4s, and replacing a code took 4.9s live. Now a counter bumped after every Shopify-confirmed change (restore, add, quantity, remove) drives the sync; the route deletes replaced codes and sweeps expired ones in `after()` (`ensureKitShippingCode(cartId, after)`), past the answer; the drawer waits up to 8s. **Never key a server-side sync on the optimistic cart.** Verified 2026-12-02 on a local production build against the new store: device → no code, + Complete Care → $59.95, + Family Pack → $169.90 (the replaced code deleted after the answer).

**Rotating announcement bar (revision round 2 #1, 2026-10-14, admin `docs/beepaws-pdp-revision-round2-2026-10-14.md`):** `components/layout/AnnouncementBar.tsx` — three positioning messages (60-day guarantee · no anesthesia/no vet bill/under $50 · quiet in the air), one at a time every 4.5s, **no CTA** (the bar positions, the page sells). One grid cell, so no layout shift; pauses on hover/focus and when the tab is hidden; reduced motion = first message only; inactive messages aria-hidden. Every message fits one line at 390px (measured). The review's variant bank includes "Free shipping on bundles" — don't add it until the shipping rules back it (round 2 #4 is the open question).
**Kit naming + cart (2026-10-12):** bundles are titled "{product} — {tier}" (admin convention + one-click rename; the title is what checkout shows). The cart drawer heads a tier bundle's line with the tier NAME and the product (linked to its page) underneath — `kit` on `LocalCartItem`, side-mapped by merchandiseId (`beepaws_kit_v1`) like the bundle components. **The same product twice:** the Family Pack can hold the device as two components so each has its own colour; the admin names the later copy's option "<title> Color (2nd)", which the tier card shows as its own picker ("Color (2nd)") while the top picker keeps the first device; the cart maps an ordinal option to that copy, and the "what's included" list folds copies into one row ("2× device"). **Kit picture (owner, 2026-10-12):** a bundle without its own image shows the product's photo in the picked colour — in the cart drawer (stored on `kit.imageUrl`, since a synced line carries Shopify's empty bundle image) and the floating bar. `TierBundle.imageUrl` is null when the bundle has none. Checkout still shows the bundle's own image. **Fixed the same day:** in dev, every reload wiped the cart's side-maps (bundle contents, flavour labels, tier names) — `useStoredState` wrote its initial `{}` over the stored value before reading it, and React's dev double-run of effects then read that `{}` back. It now writes only after the read. Production doesn't run effects twice, so it most likely wasn't affected there (not measured).

**Cart "already sold out" (fixed 2026-10-11):** after the 2026-09-08 store move every cart line came back quantity 0 / $0 (`MERCHANDISE_OUT_OF_STOCK`) although Shopify showed stock + continue-selling: the stock sits at the HyperSKU app location, which wasn't in the shipping setup. Shopify had also moved the store to shipping-by-market, where the app location couldn't be added; the owner switched back to shipping profiles and added Hypersku. If carts start refusing everything again (e.g. when Shopify re-applies market shipping), check that first — ask the Storefront API for `cartCreate { warnings }`.

### Admin draft preview

`app/preview/products/[handle]/page.tsx` (guarded, `force-dynamic`) renders the shared `components/product/ProductPageView.tsx` with the `beepaws.*` content (+ tags) overridden by a live draft fetched server-side from the admin tool at `BEEPAWS_ADMIN_URL` (default `http://localhost:3000`); price/images/variants stay from Shopify.

### Design tokens

All colors and shadows are CSS variables in `app/globals.css` under `@theme inline` (Tailwind v4 syntax). Use `var(--color-primary)` etc. in classes — never hardcoded hex. No dark mode (next-themes was never wired up and was removed in the 2026-10-10 sweep).

### Gesture + buy-box pass (apple-design skill, 2026-10-10/11, branch `experiment/apple-design`, NOT yet merged)

- **Motion:** `lib/motion.ts` holds the shared spring (damping 1, response 0.38s), momentum projection, rubber band and the 8px direction lock. `useSwipeTrack` (`components/product/Slider.tsx`) drives the gallery, card sliders and comparison table (1:1 swipe, flick projection, velocity handed to the spring, catch mid-settle) via one CSS variable `--drag`; the before/after divider uses the same maths (scroll-safe on phones, glides on tap, grabbable knob).
- **Floating add-to-cart bar MIRRORS the buy box** (`components/product/BuyBoxSync.tsx`): `VariantSelector` publishes what its button would add; the bar shows that and runs the same add. The buy box's "Added to cart!" note shows only for its own button (from the bar it shifted the page above the viewport).
- **Press feedback:** real `<button>`s dip via the base rule; links styled as buttons use the `pressable` utility (`globals.css`). Slider dots are 24×40 buttons, arrows 40px.
- Running list + remaining items: `docs/pdp-visual-plan.md`. Verified with headless Chrome + CDP touch emulation; touch `:active` can't be driven there — check press feedback on a real phone.

### Key types

`types/shopify.ts` defines `Product`, `ProductVariant`, `Collection`, `Image`, `Money` — all catalog components use these shapes.

## Environment variables

**Local keys are encrypted (2026-11-19, owner).** On this machine `.env.local` exists only as `.env.local.enc`
(Windows DPAPI, CurrentUser scope + an app "entropy", via PowerShell, no native module): `tools/env-vault.mjs`.
`npm run dev` = `node tools/env-vault.mjs run next dev` decrypts in memory and passes the keys to Next as environment
variables (a variable set in the shell wins, like Next's own rule); no plain file is written. `npm run keys -- lock |
unlock | list`. **Local production checks: `npm run build:local` + `npm run start:local -- -p 3005`** (plain `next
build` / `next start` would run WITHOUT the keys here). `npm run build` is unchanged for Vercel and CI. Another
machine / Windows account / reset profile can't decrypt the file: the keys come back from the password manager or
Shopify (Dev Dashboard client secret; the admin's Settings → Provisioning → Ensure storefront token). Why: `.env.local`
held the Shopify Admin client secret of the app the admin tool also uses (customer + order scopes) in plain text.
Lives in `tools/`, not `scripts/` (gitignored). Verified: 20 checks on fake keys (round trip, quotes, shell
precedence, exit codes, merge after unlock, a damaged vault refuses to start, pass-through without a vault), then the
real file locked (7 keys) and the product page rendered from Shopify through `npm run dev` on :3007.

| Variable | Required | Purpose |
|----------|----------|---------|
| `NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN` | Yes | `*.myshopify.com` — hostname for both Admin and Storefront APIs |
| `SHOPIFY_ADMIN_ACCESS_TOKEN` | Yes* | `shpat_…` static admin token (server-only) |
| `SHOPIFY_ADMIN_CLIENT_ID` + `SHOPIFY_ADMIN_CLIENT_SECRET` | Yes* | Alternative OAuth client credentials |
| `NEXT_PUBLIC_SHOPIFY_STOREFRONT_ACCESS_TOKEN` | Optional | Enables live Shopify cart sync + drawer checkout URL |
| `NEXT_PUBLIC_SITE_URL` | Optional | Canonical URL base for SEO metadata / og:url |
| `NEXT_PUBLIC_META_PIXEL_ID` | Optional | Overrides the Pixel ID in `lib/meta-pixel.ts` (tests); the real ID lives in that file |
| `NEXT_PUBLIC_SHOPIFY_ONLINE_STORE_URL` | Optional | Custom storefront domain for cart-permalink fallback |
| `SHOPIFY_WEBHOOK_SECRET` | Optional | HMAC secret for the `/api/revalidate` webhook |
| `REVALIDATE_SECRET` | Optional | Token for manual `POST /api/revalidate?secret=…` |
| `BEEPAWS_ADMIN_URL` | Optional | Admin tool base URL for the draft-preview route (default `:3000`) |

\* One of the two admin credential options is required for the catalog to work.

`NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN` must be the `.myshopify.com` host, not the public storefront domain — `lib/shopify/domain.ts` throws otherwise.

## Admin handoffs (post-launch wiring)

The BeePaws Admin tool (sibling repo `../beepaws-admin`) now authors several shop-level
documents into `beepaws.*` metafields **ahead of** the storefront reading them. Each has a
contract in `docs/admin-handoff-*.md`. All are **additive** — an absent/empty metafield
renders today's built-in defaults — so wiring them is post-launch, not a blocker.

- **Homepage** (`docs/admin-handoff-homepage.md`) — ✅ **WIRED** (`a6012a8`).
  `lib/shopify/homepage.ts` reads + validates `beepaws.homepage`; the markup lives in
  `components/home/HomePageView.tsx` (blocks passed in as a prop) and each slot looks up
  its block **by key** with per-field fallbacks, so an absent metafield renders today's
  hardcoded page. Keys consumed (`HOMEPAGE_KEYS`): `hero`, `healthy-home`, `why-scene`,
  `proof-1/2/3`, `dental-spotlight` — published back to the admin repo's copy of the doc.
  Real photos are still placeholders; publishing blocks is how they land.
  **`/` is NOT the homepage at launch (owner, 2026-10-21):** `app/page.tsx` redirects (307) to
  `/products/beepaws-ultrasonic-plaque-remover`. The interim hardcoded homepage it replaced was the
  original grooming-store template (fake press logos, ratings, testimonials, a 15%-off signup wired to
  nothing) and was DELETED with its CSS block. To bring a homepage back: render `<HomePageView>` in
  `app/page.tsx` once the admin's `dental-spotlight` image is in and the pillar line "real photos —
  never stock fur" is reworded (the images are AI).
- **US-only signals + shared policy facts** (owner, 2026-10-21): `lib/store-policy.ts` holds the shipping/refund
  numbers (US only, 2–4 days handling since 2026-10-27 — HyperSKU's 1–3 plus the 24-hour cancel window, auto-pay off —
  5–9 days transit, $10 standard — the only option since 2026-10-21, no Express, and no free-over-$X threshold (dropped on purpose: kits ship free via the kit-shipping switch) — and the refund policy's numbers: 60-day promise,
  24-hour cancel, 7-day damage claims, refunds within 7 days, 20%/90-day change-of-mind code); the shipping, returns
  and FAQ pages AND the PDP's JSON-LD (`shippingDetails`) read them — change them there. **Refund policy (owner
  approved 2026-10-27, admin `docs/shopify-policies.md`):** `/returns` carries the same text as Shopify's refund
  policy — change both together. Refunds are made WITHOUT a return (no return address), so the JSON-LD has no
  `hasMerchantReturnPolicy` any more. **Wording rule:** never "money-back guarantee", "satisfaction guarantee",
  "risk-free" or "no questions" (FTC 16 CFR 239.3: those promise a full refund on request; a change of mind gets a
  code here) — say "60-day promise" and state the condition. US spelling in customer copy (color, canceled). `<html lang="en-US">`. Visitors abroad: `/api/geo` returns Vercel's `x-vercel-ip-country`
  (null locally); the AnnouncementBar then shows a fixed "We currently ship to the United States only" (same grid
  cell, no height change; cached per session). Google can't be told to hide organic results abroad; Merchant
  Center isn't used (owner runs Meta ads).
- **Hidden product pages** (owner, 2026-10-21): product metafield `beepaws.page_hidden` (boolean, set by the
  admin editor's "Page shown / hidden" switch) → `Product.pageHidden` (admin-catalog fragment). A hidden
  product keeps SELLING (stays Active, e.g. inside kits) but its PDP redirects (307) to `/`, it's left out of
  generateStaticParams, the collection grids and the "More from BeePaws" picks, and kit contents
  (`BundleContents`, `VariantSelector`) name it without a link (`BundleComponent.pageHidden`). Launch state: both
  sprays hidden (their pages have no content yet). Cart-drawer lines still link (client side; the link redirects).
- **Legal policies** (2026-10-21): `/policies/privacy-policy` and `/policies/terms-of-service` render Shopify's
  own texts (Settings → Policies) via `lib/shopify/policies.ts` (Storefront API, cached, `revalidate: 3600` since
  no refresh fires on a Shopify edit — `shopifyFetch` grew a `revalidate` option for this). Unset → 404, and the
  root layout passes the footer only the links that exist (Footer is a client component). Styling for
  Shopify's HTML is `.policy-body` in globals.css. Shipping + returns stay our own pages (/shipping, /returns).
- **Newsletter** (2026-10-26; the footer form used to be a button wired to nothing): `components/layout/NewsletterForm.tsx`
  → `POST /api/newsletter` → `lib/shopify/newsletter.ts`: the email becomes a Shopify customer with email-marketing
  consent (single opt-in, tag `newsletter`; an existing customer just gets consent switched on), so Shopify Email can
  send now and Klaviyo imports the subscribers later. Same answer whether or not the address was already a customer
  (no "who shops here" leak). Guards: honeypot field `company` (fake success), 5 tries/min per IP. **Needs the app's
  `read_customers` + `write_customers` scopes** — without them the form shows "We couldn't sign you up just now".
  The Admin token is cached until it expires (~a day): restart the dev server after a scope change.
- **Your privacy choices** (2026-10-26): `/privacy-choices` is the opt-out the privacy policy promises. Shopify's
  text links "here" to `/pages/data-sharing-opt-out` on the Shopify-hosted store; the redirect theme keeps the path,
  and `next.config.ts` redirects it to our page. One-click opt-out saved in this browser (cookie `beepaws_optout`),
  Global Privacy Control honoured automatically, email route for everywhere else; linked last in the footer's legal
  row (always shown). **Rule: the page says the site runs no trackers and that any added later won't run for
  opted-out visitors — so ANY tracker/pixel (Meta is planned) must be gated on `optedOut()` from
  `lib/privacy-choice.ts`, and the page text updated when one is added.** Phones: the legal row wraps onto two
  lines (`max-w-[17rem]`) — one row ran under the fixed scroll-to-top button.
- **Meta Pixel** (2026-11-04, `lib/meta-pixel.ts` + `components/analytics/MetaPixel.tsx`): PageView (every page,
  client navigations included), ViewContent (PDP) and AddToCart (CartProvider `addItem`). **No InitiateCheckout /
  Purchase here** — those happen on Shopify's checkout and Shopify's Facebook & Instagram app reports them to the
  same Pixel; sending them too would count them twice. **ON since 2026-11-06: `PIXEL_ID` = `1915331432969971`** (dataset "BeePaws"; "" = off)
  (the owner's Pixel ID is public — paste it there; `NEXT_PUBLIC_META_PIXEL_ID` overrides it, for tests). Never
  loads/sends when `optedOut()` (checked on EVERY event, so the opt-out button stops it at once), in development,
  or on `/preview/*`. `autoConfig` off (no automatic button-click/metadata events), no advanced matching.
  `/privacy-choices` names the Pixel (and that Shopify's checkout reports purchases, outside this opt-out) only
  while the ID is set. content_ids = product handles. Verified 2026-11-04 on production builds with every Meta
  request blocked (fbq queue inspected): dummy ID → autoConfig off before init, PageView ×2 across a client
  navigation, ViewContent $49.95, AddToCart $49.95, privacy text; opted-out cookie, GPC and the mid-visit opt-out
  → nothing; no ID → no fbq, no request, "no trackers" text. **Real Pixel verified 2026-11-06** (production build on
  localhost, owner's browser): Events Manager → Test events showed PageView, ViewContent and AddToCart, all "Processed",
  from Browser. Test events refuses a localhost URL for its button, but events still arrived. Repeat on www.beepaws.com
  after the launch merge.
- **Store details** (2026-10-21) — `beepaws.store_info` shop metafield (admin Settings → Store
  details): the contact page's support email, read by `lib/shopify/store-info.ts` under the `store`
  cache tag (allowed by `/api/revalidate`); no address → the page points to the order confirmation email.
  **Preview** (`f36cb17`): `/preview/homepage` renders the admin's unsaved draft,
  `?mode=published` renders the live metafield UNCACHED (so a draft-vs-live compare can't
  show stale ISR content); the PDP preview gained the same `?mode=published`. Both are
  dev-gated (404 in prod without `BEEPAWS_PREVIEW_ENABLED=1`).
- **Theme** (`docs/admin-handoff-theme-editor.md`) — visual composer → `beepaws.theme`
  (accents-only palette + per-section bg/ink/texture + placed decoration sprites).
- **Variant groups** (`docs/admin-handoff-variant-groups.md`) — combined listings.

Treat every metafield as untrusted: re-apply the admin's validation (drop unknown keys, clamp
ranges, verify CDN hosts) rather than trusting the stored JSON.

## PDP performance (flagged from admin-side review, 2026-08-19)

The product page feels slow to load (also visible as a slow preview pane in the admin tool).
Grounding: the real PDP is ISR-cached (`revalidate = 3600`) and the data layer uses
`unstable_cache` + `revalidateTag("products")`, so **warm** loads are fine. The cost is the
**cold render** (cache miss / post-revalidation) and the **`/preview/*` routes** — those are
`force-dynamic` by design, so they never cache and always pay full price. The admin's preview
pane renders that uncached draft route, so its slowness is largely expected, not a bug.

**UPDATE 2026-08-19 pt.2 — the REAL cause was missing caching (`f3c9224`).** After the
waterfall fix the owner still saw multi-second spikes. Measurement showed every request
hit Shopify even in production: `adminGraphqlFetch` defaults to `cache: "no-store"` and
the catalog call sites never opted into `force-cache`, which also defeats the
`unstable_cache` wrapper in `queries.ts` (a no-store fetch inside it caches nothing). All
8 call sites now pass `force-cache` + tags. Production warm requests went **1.2–2.0s →
~0.07s (~20x)** and Shopify quota for 20 renders **~1492 → ~95 points**; dev went
1.64s → 0.85s. Rate limiting was ruled out first (bucket 2000, restore 100/s, ~26/render).
⚠ **Consequence:** catalog data is cached until `revalidateTag("products")`. The
`/api/revalidate` webhook fires that, but `SHOPIFY_WEBHOOK_SECRET` / `REVALIDATE_SECRET`
are NOT set locally — **set them at deploy**, or published changes lag up to the 1h ISR
window. Admin draft previews stay live regardless (the draft is fetched `no-store`).

**UPDATE 2026-08-19 — the waterfall is FIXED (`8760433`).** `ProductPageView` made
~8 top-level awaits in sequence; they were mutually independent, so they now resolve in
one `Promise.all` (dependent work — tierGifts — still follows it).
Measured on dev (passthrough caching = every fetch real): median **2.65s → 1.64s**, and
the spread tightened from 1.05s to 0.31s. Rendered markup verified byte-identical.
The remaining items below are still open.

Where to optimise the cold render further:
- Audit how many **sequential** Shopify round-trips the PDP makes on a miss (product +
  variant-groups + discounts + recommendations + reviews + …). Run independent fetches in
  `Promise.all` to kill waterfalls, and wrap each sub-fetch in `unstable_cache` with its own
  tag so one revalidation doesn't re-fetch everything (variant-groups / discounts / homepage
  already do this — audit the main product fetch + any per-request ones).
- Optional UX: Suspense/streaming so the shell + hero paint while slower bands (reviews,
  recommendations) stream in; a light skeleton in the preview route so it feels responsive
  despite being deliberately uncached.

## Mobile card sliders (planned 2026-09-15, BUILT 2026-09-16)

**Status 2026-09-16:** built as planned — `components/product/Slider.tsx` (`useSlider`, `SliderArrow`, `SliderDots`,
`SliderControls`, `CardSlider`), ComparisonSlider refit onto it. Verified on a production build: phone screenshots of all
sliders; desktop geometry identical to the pre-change build. Follow-ups the same day (owner feedback):
- **Arrows must stay in view on tall content.** UseCaseCards passes `overlayArrowsAt` (side arrows centred on the square
  image via `50cqw`, hidden at either end; dots stay below). The comparison table's arrows flank the column title at the
  top (`‹ icon ›`). Short text cards (pain points, mechanism steps) keep arrows + dots below — overlaid arrows would cover
  their text.
- **Relative moves use `step(delta)`** (functional update), never `go(active ± 1)`: computing from the render's closure
  dropped a tap when two landed before a re-render. Dots keep absolute `go(i)`.

Owner wants the **PainPoints**, **Mechanism steps** and **UseCaseCards** sections on phones to use
the same slider as the comparison table (`components/product/ComparisonSlider.tsx`: arrows, dots,
swipe, one item per slide) instead of stacking three full-width cards.

- **Targets:** `PainPoints.tsx` (card grid ~L56), `Mechanism.tsx` (the numbered STEPS grid ~L161
  only — not the diagram/copy row), `UseCaseCards.tsx` (~L65). All three are server components
  whose cards sit in `grid md:grid-cols-3`, i.e. one stacked column below md.
- **Plan:** pull the slider behaviour out of ComparisonSlider into shared pieces (a `useSlider`
  hook for active index + swipe — 40px threshold with a horizontal-axis check — and a
  `SliderControls` arrows+dots component), then build a client `CardSlider` on them with a
  translated track (420ms `cubic-bezier(0.22,0.61,0.36,1)`, same as ProductGallery). Refit
  ComparisonSlider onto the same pieces so the behaviour has one implementation.
- **Cards stay server-rendered** and arrive as `ReactNode` slides. That's mandatory, not style:
  `lib/content-icons.ts` is `server-only`, and it also keeps `next/image` rendering on the server.
- **Render the cards ONCE and let CSS switch layouts:** below md the track is a translated flex
  strip plus controls; at md+ it becomes the existing `grid-cols-3`, controls hidden and the
  transform cleared (`md:!transform-none` — the transform is an inline style, so it needs the
  important modifier). Don't copy the comparison table's phone-copy + desktop-copy approach
  here: it would duplicate every card, and for UseCaseCards/Mechanism every image.
- **Keep:** equal card heights (a flex track stretches slides to the tallest), `aria-hidden` on
  off-screen slides, desktop pixel-identical. Verify with screenshots at 390px and 1280px
  (method: admin repo memory "storefront screenshot harness").

## Listicles — /journal/<slug> (2026-10-06)

Editorial ad landing pages authored in the admin app (contract: `docs/admin-handoff-listicles.md`). One shop
metafield per listicle (`beepaws_listicles`, key = slug, value = our own JSON — portable to WooCommerce);
`lib/shopify/listicles.ts` reads + re-sanitizes it (KEEP IN SYNC with the admin's `lib/listicle.ts`),
`components/journal/ListicleView.tsx` renders it to the owner's visual reference: one 720px column, "01."
reason headings in Fraunces, thin gold rules, sand callouts/quotes that become a left gold border on phones,
full-bleed images on phones, a card stack and a timeline (line + dots on desktop only), a product card whose
price is read live by handle; reason numbers in clay; optional white/honey section bands (light only —
sand and dark were dropped for readability). `StickyCta` = the floating pill: from the first reason, steps aside
while an in-article button OR the soft text link is on screen, gone from the product card on. The draft preview
shows dashed placeholders for empty image slots (live pages skip them). 2026-10-07: `==highlight==` (thin 4px
band under the text, colour from the listicle's `highlight` via `--hl`), a trust row in the product card, and a
collapsed plain-text Sources block (no links — readers stay on the page). `withInline`
(`lib/inline-format.tsx`) renders `**bold**`, `*italic*`, `[label](url)` — never HTML. ISR like the PDP, tag
`listicles` (accepted by `/api/revalidate`). **No site header/footer/back-to-top on journal pages**
(`components/layout/SiteChrome.tsx`): single-purpose pages, the guide bans nav/popups there. Draft preview:
`/preview/listicles/[draft id]?admin=<port>`. Verified on a production build at 1280 + 390 (2026-10-06).

## Print styles (2026-10-02, for the admin's PDF export)

The admin tool's preview pane has a **PDF** button: Chromium prints the page onto US Letter, a faithful snapshot of
the screen layout (`../beepaws-admin/electron/main.cjs` `renderPagePdf`; it also hides `position: fixed` overlays and
un-sticks sticky bars itself). This repo's half is `@media print` at the end of `app/globals.css` plus `print:` classes:
reveal-on-scroll content (`.ds-reveal`, `.ds-reveal-in > *`, `.ds-stagger > *`) forced visible — without it, sections
printed as empty coloured bands; animations/transitions off; pictures, cards (`article`, block links), quotes and list
items never split across pages; slider arrows/dots `print:hidden` (Slider.tsx, BeforeAfterSlider); a phone CardSlider
stacks every card; the comparison prints the full desktop table at any width. **Keep:** a new scroll-triggered effect
must start visible in print; a new slider needs its controls hidden and its slides laid out flat in print.

## Section eyebrows: deliberately NOT rendered (2026-07-05, `78b04ab`)

Every below-fold section still receives an `eyebrow` (and Mechanism an `introEyebrow`) from ProductPageView, and every
one of them ignores it **on purpose**. The same uppercase tracked kicker above all seven sections read as AI-scaffolding
grammar (brand-register critique); each section leads with its display heading instead, and the background-colour rhythm
carries the "new section" signal. **The hero pill is the one deliberate eyebrow on the page.** The props were kept only so
a single named kicker could return one day.

Do not "fix" the unused props — the authored copy in `*_intro.eyebrow` is intentionally dormant. (Re-added 2026-09-19 by
mistake, reverted the same day: a heading reading flat is a typographic problem, not a missing kicker.)

## Hero copy decisions (2026-09-18, owner)

- **No price in the hero and no vet-bill anchor box.** Every purchase option shows its own price and the CTA carries the
  selected one, so the hero number was a second source for the same fact; the box's opening also repeated the headline.
  `DynamicHeroPrice` is unused but kept — restoring the price row is one line.
- **Two FAQs sit under the buy box** (hero doc §8), collapsed `<details>`, pulled from the product's own `faq_items` by
  keyword (scared/freak, slip/hurt) rather than retyped — edit the FAQ copy and both places follow. No match renders nothing.
- **Still open:** the `tagline` metafield (the two-line text under a title on product CARDS — /collections/all, each
  collection, and the PDP's "More from BeePaws") still holds the old anchor sentence and truncates mid-sentence.

## Phone hero sizing (2026-09-16, owner-approved)

Set by measurement on a production build, not by eye — re-measure (admin memory "storefront screenshot harness") before
changing any of these:
- **H1 is `text-pretty`, never `text-balance`.** Balance shortens every line of a multi-line headline, so it stopped well
  short of the column edge (longest line 72–89% of the width) and read as squished left.
- **H1 is 28px below md** (40px from md). The full-sentence headline is 5 lines on 360–430px phones at any size from 24 to
  33px (Fraunces is wide) — so size buys height, not lines. Draft B would be 4 lines at 28px on a 390px phone.
- **Stacked hero grid gap is 20px below md** (`gap-5 md:gap-10`) — 40px left a hole under the thumbnails.
- **Gallery thumbs target 56px when the gallery is < 480px wide** (`THUMB_MIN_PHONE` / `PHONE_GALLERY_MAX` in
  ProductGallery; the pre-measure reserve mirrors it with `@min-[480px]`). 480 sits under the narrowest desktop gallery
  column (~503px at 1024px), so tablet/desktop thumbs are unchanged.
- Result at 390px: headline ends 794px down (was 889px). Remaining lever if it must clear real phone browser chrome: a
  shorter main image on phones (e.g. 4:3), which contradicts the hero doc's 4:5 recommendation.

## Security posture (public storefront)

Different profile than the admin tool (which is personal-use, local-only). The architecture
already covers the big items — keep enforcing rather than adding:
- **Server-only secrets:** `SHOPIFY_ADMIN_ACCESS_TOKEN` / client credentials must never reach
  the client bundle (server components / route handlers only). `NEXT_PUBLIC_SHOPIFY_STOREFRONT_ACCESS_TOKEN`
  is public by design (scoped). Verify no admin token leaks client-side.
- **Untrusted admin-authored metafields are the main injection surface:** render `beepaws.*`
  as PLAIN TEXT (no `dangerouslySetInnerHTML`), CDN-host-only images, sanitised/clamped — as the
  handoff contracts mandate. A bad metafield value must never become executable markup.
- **Route protection:** `/preview/*` dev-gated (404 in prod without `BEEPAWS_PREVIEW_ENABLED=1`)
  and `/api/revalidate` secret-gated — keep both.
- **Checkout is Shopify's** (PCI/card handling out of scope; no card data touches the storefront).
  No user accounts today → minimal auth surface; revisit if login/accounts are ever added.
- Net: no big "add auth" task — it's a public catalog. Ongoing discipline = server-secret
  hygiene + treating metafields as untrusted.
