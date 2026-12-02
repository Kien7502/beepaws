"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  hasStorefrontConfig,
  getCart,
  createCart as apiCreateCart,
  addCartLines,
  updateCartLine,
  removeCartLine,
  syncCartUtm,
  type ShopifyCart,
} from "@/lib/shopify/cart-client";
import { captureUtm, readUtm } from "@/lib/attribution";
import { trackPixel } from "@/lib/meta-pixel";

// ─── Storage keys ─────────────────────────────────────────────────────────────

const CART_ID_KEY = "beepaws_shopify_cart_id";
const LEGACY_KEY = "beepaws_local_cart_v1";
const BUNDLE_COMPONENTS_KEY = "beepaws_bundle_components_v1";
const VARIANT_GROUP_KEY = "beepaws_variant_group_v1";
const KIT_KEY = "beepaws_kit_v1";
/** Cart ids we know were already checked out — see markCartCompleted(). Shopify's
 * Cart API has no completedAt/equivalent field and keeps serving the same lines
 * for a cart id after its order completes (a documented platform gap, not
 * something this app can fix server-side), so the hydration restore path below
 * treats this locally-recorded ledger as the authoritative "already used" signal. */
const COMPLETED_CART_IDS_KEY = "beepaws_completed_cart_ids";
const MAX_COMPLETED_CART_IDS = 20;
const DEBOUNCE_MS = 600;

// ─── Types ────────────────────────────────────────────────────────────────────

export type BundleComponentLite = {
  quantity: number;
  title: string;
  imageUrl: string | null;
  /** Chosen option value(s) for this component (e.g. ["Green"]) — shown under
   * the component in the cart so the variant reads against its own product. */
  options?: string[];
};

export type LocalCartItem = {
  merchandiseId: string;
  productHandle: string;
  productTitle: string;
  variantTitle: string;
  imageUrl: string;
  currencyCode: string;
  unitPriceAmount: string;
  quantity: number;
  lineId?: string; // Shopify cart line GID — present when synced
  /** Subscribe & Save: the selling plan on this line. The SAME variant
   * subscribed and one-time are two DIFFERENT cart lines — every identity
   * operation in this file keys on cartLineKey(), never merchandiseId alone. */
  sellingPlanId?: string | null;
  sellingPlanName?: string | null;
  /** Line cost after automatic discounts (from the synced Shopify cart) —
   * the drawer's price of record when present; 0 renders as FREE. */
  lineTotalAmount?: string | null;
  /** For a real Shopify bundle: the components it expands into. Kept in a
   * side-map keyed by merchandiseId (see bundleComponentsById) so it survives
   * cart syncs that rebuild lines from Shopify (which omit this metadata).
   * Bundles never carry selling plans, so merchandiseId keying stays safe. */
  bundleComponents?: BundleComponentLite[];
  /** Variant-group (combined-listing) display override. A group member is a
   * SEPARATE Shopify product, so a synced line carries the member's own product
   * title (e.g. "PHANSTA…") — misleading, since on the PDP it was chosen as a
   * flavour of the primary. Kept in a side-map (variantGroupById) so it survives
   * the Shopify sync that rebuilds titles, and the drawer shows the primary +
   * the chosen option instead. Display-only: at Shopify checkout the merchandise
   * really is the member product, so its name shows there. */
  variantGroup?: {
    primaryTitle: string;
    primaryHandle: string;
    label: string;
    value: string;
  };
  /** A bundle sold as a product page's pricing tier. Its own title is
   * "{product} — {tier}" (admin naming convention) — long, and the product
   * part repeats — so the drawer shows the tier name as the heading with the
   * product (linked to the page it came from) underneath. Side-mapped
   * (kitById) like bundleComponents; display-only — checkout shows the
   * bundle's own title. */
  kit?: {
    name: string;
    productTitle: string;
    productHandle: string;
    /** The kit's picture: the bundle's own image, else the product's photo in
     * the chosen colour. Kept here because a synced line carries the bundle's
     * image from Shopify, which is empty for a bundle without one. */
    imageUrl?: string | null;
  };
};

/** Cart line identity: variant + selling plan. Plain merchandiseId for
 * one-time lines keeps every pre-subscription key (bundle side-map,
 * localStorage carts) valid. */
export function cartLineKey(i: {
  merchandiseId: string;
  sellingPlanId?: string | null;
}): string {
  return i.sellingPlanId ? `${i.merchandiseId}::${i.sellingPlanId}` : i.merchandiseId;
}

/** The Shopify cart id currently active in this browser, if any — read by the
 * /thank-you return route before it clears the cart, so it can record which
 * id just completed. */
export function getStoredCartId(): string | null {
  return readCartId();
}

/** Record that a cart id has been checked out. Call this (then clearCart())
 * from the post-purchase return route — see the COMPLETED_CART_IDS_KEY
 * comment above for why this locally-tracked ledger exists at all. Exported
 * at module scope (not through context) since it's a plain storage op, not
 * React state. */
export function markCartCompleted(cartId: string): void {
  recordCompletedCartId(cartId);
}

type CartContextValue = {
  // ── Backwards-compatible API ──────────────────────────────────────────
  items: LocalCartItem[];
  itemCount: number;
  subtotalAmount: number;
  subtotalCurrency: string;
  hydrated: boolean;
  lastAddedAt: number;
  lastAddedQuantity: number;
  isCartOpen: boolean;
  openCart: () => void;
  closeCart: () => void;
  addItem: (item: LocalCartItem) => void;
  /** Both take a cartLineKey(item) — NOT a bare merchandiseId — so a
   * subscribed line and its one-time twin stay independent. */
  updateQuantity: (lineKey: string, quantity: number) => void;
  removeItem: (lineKey: string) => void;
  clearCart: () => void;
  // ── Phase 4 ───────────────────────────────────────────────────────────
  drawerOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
  checkoutUrl: string;
  isCartLoading: boolean;
  /** The cart's free-shipping-on-kits code — present while the cart holds a
   *  kit and the feature is on (lib/shopify/kit-shipping.ts). */
  kitShipping: { code: string; endsAt: string } | null;
  /** Bring that code up to date now; checkout awaits it before leaving. */
  syncKitShipping: () => Promise<void>;
};

const CartContext = createContext<CartContextValue | null>(null);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function readCartId(): string | null {
  try {
    return localStorage.getItem(CART_ID_KEY);
  } catch {
    return null;
  }
}

function writeCartId(id: string) {
  try {
    localStorage.setItem(CART_ID_KEY, id);
  } catch {}
}

function clearCartId() {
  try {
    localStorage.removeItem(CART_ID_KEY);
    localStorage.removeItem(LEGACY_KEY);
  } catch {}
}

function readCompletedCartIds(): string[] {
  try {
    const raw = localStorage.getItem(COMPLETED_CART_IDS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function isCartIdCompleted(cartId: string): boolean {
  return readCompletedCartIds().includes(cartId);
}

/** Record a cart id as already checked out. Capped so a browser that never
 * clears storage doesn't grow this list forever — only the most recent ids
 * matter for catching a stale restore/race. */
function recordCompletedCartId(cartId: string) {
  try {
    const ids = readCompletedCartIds().filter((id) => id !== cartId);
    ids.push(cartId);
    localStorage.setItem(
      COMPLETED_CART_IDS_KEY,
      JSON.stringify(ids.slice(-MAX_COMPLETED_CART_IDS)),
    );
  } catch {}
}

function readLegacyItems(): LocalCartItem[] {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as LocalCartItem[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (i) => typeof i?.merchandiseId === "string" && typeof i?.quantity === "number" && i.quantity > 0,
    );
  } catch {
    return [];
  }
}

function writeLegacyItems(items: LocalCartItem[]) {
  try {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(items));
  } catch {}
}

function mapShopifyToLocal(cart: ShopifyCart): LocalCartItem[] {
  return cart.lines.map((line) => ({
    lineId: line.lineId,
    merchandiseId: line.merchandiseId,
    productHandle: line.productHandle,
    productTitle: line.productTitle,
    variantTitle: line.variantTitle,
    imageUrl: line.imageUrl,
    currencyCode: line.currencyCode,
    unitPriceAmount: line.unitPriceAmount,
    quantity: line.quantity,
    sellingPlanId: line.sellingPlanId ?? null,
    sellingPlanName: line.sellingPlanName ?? null,
    lineTotalAmount: line.lineTotalAmount ?? null,
  }));
}

// Reorder Shopify response lines to match the local order. Shopify returns
// lines in its own (cursor) order, which doesn't always match the order the
// user just saw — committing the response as-is causes a visible "jump" on
// add. We preserve current display order; unknown lines (rare — server-side
// adds) go at the end.
function reorderLikePrev(
  updated: ShopifyCart,
  prev: ShopifyCart | null,
): ShopifyCart {
  if (!prev || prev.lines.length === 0) return updated;
  const orderIndex = new Map(
    prev.lines.map((l, i) => [cartLineKey(l), i]),
  );
  const lines = [...updated.lines].sort((a, b) => {
    const ai = orderIndex.get(cartLineKey(a)) ?? Number.POSITIVE_INFINITY;
    const bi = orderIndex.get(cartLineKey(b)) ?? Number.POSITIVE_INFINITY;
    return ai - bi;
  });
  return { ...updated, lines };
}

function mergeLocalItem(prev: LocalCartItem[], next: LocalCartItem): LocalCartItem[] {
  const key = cartLineKey(next);
  const found = prev.find((p) => cartLineKey(p) === key);
  if (!found) return [...prev, next];
  return prev.map((p) =>
    cartLineKey(p) === key
      ? { ...p, quantity: Math.min(99, p.quantity + next.quantity) }
      : p,
  );
}

// ─── Provider ─────────────────────────────────────────────────────────────────

/** State mirrored to localStorage. It is loaded AFTER hydration: the server
 *  can't see localStorage, so reading it into the initial state would make the
 *  first client render disagree with the server's HTML.
 *
 *  Nothing is written until the stored value has been read. The first commit
 *  still holds `initial`, and writing it overwrote what was stored; in dev,
 *  React runs effects twice, so the second read found that `{}` and kept it —
 *  every reload wiped the cart's side-maps (measured 2026-10-12). */
function useStoredState<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(initial);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(key);
      // Syncing from browser storage is what this effect is for.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (raw) setValue(JSON.parse(raw) as T);
    } catch {}
    setLoaded(true);
  }, [key]);
  useEffect(() => {
    if (!loaded) return;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }, [key, value, loaded]);
  return [value, setValue] as const;
}

export function CartProvider({ children }: { children: React.ReactNode }) {
  const [shopifyCart, setShopifyCart] = useState<ShopifyCart | null>(null);
  const [localItems, setLocalItems] = useState<LocalCartItem[]>([]);
  // Bundle components keyed by merchandiseId. Stored separately from the cart
  // lines so they survive Shopify syncs (mapShopifyToLocal rebuilds lines and
  // can't recover our component metadata). Persisted to localStorage.
  const [bundleComponentsById, setBundleComponentsById] = useStoredState<
    Record<string, BundleComponentLite[]>
  >(BUNDLE_COMPONENTS_KEY, {});
  // Variant-group display overrides keyed by merchandiseId — same rationale as
  // bundleComponentsById: survives Shopify syncs that would otherwise stamp the
  // member product's own title onto the line. Persisted to localStorage.
  const [variantGroupById, setVariantGroupById] = useStoredState<
    Record<string, NonNullable<LocalCartItem["variantGroup"]>>
  >(VARIANT_GROUP_KEY, {});
  // Pricing-tier display (tier name + the product it was sold from), keyed by
  // the bundle's merchandiseId — same rationale again. Persisted to localStorage.
  const [kitById, setKitById] = useStoredState<
    Record<string, NonNullable<LocalCartItem["kit"]>>
  >(KIT_KEY, {});
  const [hydrated, setHydrated] = useState(false);
  const [isCartLoading, setIsCartLoading] = useState(false);
  // Free shipping on kits: after every cart change SHOPIFY HAS CONFIRMED, the
  // server attaches, renews or removes this cart's code (app/api/cart/kit-shipping).
  // Calls run one at a time, so two can't each create a code for the same cart.
  // The ad-tag sync below rides the same chain: both rewrite ALL of the cart's
  // attributes (read, then write back), so they must never interleave.
  const [kitShipping, setKitShipping] = useState<{ cartId: string; code: string; endsAt: string } | null>(null);
  const cartAttrChain = useRef<Promise<void>>(Promise.resolve());
  const kitCartId = shopifyCart?.id ?? null;
  // Bumped each time Shopify confirms a change to the cart (restore, add,
  // quantity, remove): the kit-shipping sync below keys on it. It used to key on
  // the cart's lines as SHOWN, which change at once (the optimistic update) — so
  // the server read the cart before the new kit had reached Shopify, and when
  // Shopify's answer arrived the lines looked the same and nothing asked again.
  // Measured live 2026-12-02: device, then a kit → no code; + a second kit → a
  // code for the first kit's total. Checkout re-syncs, but a shopper who added
  // a kit to a non-empty cart could reach it without free shipping.
  const [confirmedRev, setConfirmedRev] = useState(0);
  const syncKitShipping = useCallback((): Promise<void> => {
    const run = cartAttrChain.current.then(async () => {
      // The cart id as of NOW (a sync queued behind another may run after the
      // cart was replaced or cleared), not as of when the sync was asked for.
      const cartId = readCartId();
      if (!cartId) return;
      try {
        const res = await fetch("/api/cart/kit-shipping", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cartId }),
        });
        const data = (await res.json()) as { kitShipping?: { code: string; endsAt: string } | null };
        setKitShipping(data.kitShipping ? { cartId, ...data.kitShipping } : null);
      } catch {
        /* keep what we had — no code just means standard shipping */
      }
    });
    cartAttrChain.current = run;
    return run;
  }, []);
  // Ad attribution (lib/attribution.ts): remember the landing page's utm_* tags,
  // and put them on a cart made before this visit (new carts get them when
  // created). Checkout awaits syncKitShipping, which queues behind this.
  useEffect(() => {
    captureUtm();
  }, []);
  const utmSynced = useRef<string | null>(null);
  useEffect(() => {
    const utm = readUtm();
    if (!kitCartId || !utm) return;
    const sig = `${kitCartId}|${JSON.stringify(utm)}`;
    if (utmSynced.current === sig) return;
    utmSynced.current = sig;
    cartAttrChain.current = cartAttrChain.current.then(() =>
      syncCartUtm(kitCartId, utm).catch(() => {
        utmSynced.current = null; // try again on the next cart change
      }),
    );
  }, [kitCartId]);
  // 400ms after the last confirmed change, so a burst of changes makes one call.
  useEffect(() => {
    if (!confirmedRev) return;
    const t = setTimeout(() => void syncKitShipping(), 400);
    return () => clearTimeout(t);
  }, [confirmedRev, syncKitShipping]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [lastAddedAt, setLastAddedAt] = useState(0);
  const [lastAddedQuantity, setLastAddedQuantity] = useState(0);
  const [isCartOpen, setIsCartOpen] = useState(false);
  const openCart = useCallback(() => setIsCartOpen(true), []);
  const closeCart = useCallback(() => setIsCartOpen(false), []);

  // Stable refs for stale-closure-safe debounce callbacks
  const shopifyCartRef = useRef<ShopifyCart | null>(null);
  const localItemsRef = useRef<LocalCartItem[]>([]);
  useLayoutEffect(() => {
    shopifyCartRef.current = shopifyCart;
    localItemsRef.current = localItems;
  });

  const debounceTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // Per-line sequence guard: each updateQuantity bumps the line's seq. A
  // debounced sync only commits its Shopify response if its captured seq is
  // still the latest — so a slow response for an old quantity can't override a
  // newer one the user has since set (the 1→2→1 "jump back" bug).
  const quantityOpSeq = useRef<Map<string, number>>(new Map());

  // Operation queue — serializes cart API mutations so add/remove/update
  // can't race each other. Without this, removing an item mid-add could
  // skip syncing the removal (lineId not yet known), and the in-flight add
  // would then push the removed item back into Shopify state.
  const cartOpQueue = useRef<Promise<unknown>>(Promise.resolve());
  // Counts ops that have been enqueued but not yet completed. Used by each
  // op's success handler: only commit Shopify's response when no LATER op
  // is queued. Otherwise the response is stale w.r.t. the user's intent —
  // e.g. removing A then B in quick succession: A's response still contains
  // B, and committing it would visibly resurrect B until B's op finishes
  // (the "reappear-then-disappear" flicker).
  const inFlightCount = useRef(0);
  function queueCartOp(op: () => Promise<unknown>): void {
    inFlightCount.current++;
    cartOpQueue.current = cartOpQueue.current
      .catch(() => {}) // one failing op shouldn't block the queue
      .then(async () => {
        try {
          await op();
        } finally {
          inFlightCount.current--;
        }
      });
  }

  // addItem buffer — multiple addItem calls fired in the same tick (e.g. a
  // bundle that adds 4 products at once) are coalesced into a single
  // addCartLines request. Without this, each item took a separate round-trip
  // and each response clobbered the optimistic state, making items visibly
  // appear in the cart one by one.
  const pendingAddsRef = useRef<
    { merchandiseId: string; quantity: number; sellingPlanId?: string | null }[]
  >([]);
  const flushScheduledRef = useRef(false);

  // Derived: use Shopify cart items when available, else localStorage items.
  // Decorate each from the side-maps (bundle components + variant-group display
  // override) so the drawer keeps that metadata even after a Shopify sync
  // rebuilds the lines.
  const items = useMemo<LocalCartItem[]>(() => {
    const base = shopifyCart ? mapShopifyToLocal(shopifyCart) : localItems;
    return base.map((it) => {
      const bc = bundleComponentsById[it.merchandiseId];
      const vg = variantGroupById[it.merchandiseId];
      const kit = kitById[it.merchandiseId];
      if (!bc && !vg && !kit) return it;
      return {
        ...it,
        ...(bc ? { bundleComponents: bc } : {}),
        ...(vg ? { variantGroup: vg } : {}),
        ...(kit ? { kit } : {}),
      };
    });
  }, [shopifyCart, localItems, bundleComponentsById, variantGroupById, kitById]);

  // ── Hydration: restore cart on mount ────────────────────────────────────

  useEffect(() => {
    async function restore() {
      if (hasStorefrontConfig()) {
        const cartId = readCartId();
        if (cartId) {
          if (isCartIdCompleted(cartId)) {
            // Already checked out (recorded by the /thank-you return route or a
            // same-id sync that raced past it) — Shopify would happily keep
            // serving these same lines, so don't resurrect a purchased cart.
            clearCartId();
          } else {
            const cart = await getCart(cartId);
            if (cart) {
              setShopifyCart(cart);
              setConfirmedRev((n) => n + 1);
            } else {
              // Cart expired on Shopify's side
              clearCartId();
            }
          }
        }
      } else {
        // Storefront API not configured → use legacy localStorage
        setLocalItems(readLegacyItems());
      }
      setHydrated(true);
    }
    restore();
  }, []);

  // Keep legacy storage in sync when operating in non-Shopify mode
  useEffect(() => {
    if (hydrated && !hasStorefrontConfig()) {
      writeLegacyItems(localItems);
    }
  }, [hydrated, localItems]);


  // ── addItem ───────────────────────────────────────────────────────────────

  const addItem = useCallback((next: LocalCartItem) => {
    const addedQty = Math.max(1, next.quantity || 1);
    setLastAddedAt(Date.now());
    setLastAddedQuantity(addedQty);
    setDrawerOpen(true);
    // Meta Pixel (lib/meta-pixel.ts) — a no-op while it's off or the visitor opted out.
    trackPixel("AddToCart", {
      content_ids: [next.productHandle],
      content_type: "product",
      content_name: next.productTitle,
      contents: [{ id: next.productHandle, quantity: addedQty }],
      value: Number(next.unitPriceAmount) * addedQty,
      currency: next.currencyCode,
    });

    // Remember a bundle line's components (keyed by merchandiseId) so the cart
    // can list them; survives the Shopify sync that rebuilds the lines.
    if (next.bundleComponents?.length) {
      const components = next.bundleComponents;
      setBundleComponentsById((prev) => ({ ...prev, [next.merchandiseId]: components }));
    }

    // Remember a pricing-tier bundle's tier name + source product. Set or
    // cleared on every bundle add, so a bundle re-added from somewhere without
    // a tier name doesn't keep a stale one.
    if (next.bundleComponents?.length) {
      const kit = next.kit;
      setKitById((prev) => {
        if (kit) return { ...prev, [next.merchandiseId]: kit };
        if (!(next.merchandiseId in prev)) return prev;
        const rest = { ...prev };
        delete rest[next.merchandiseId];
        return rest;
      });
    }

    // Remember a variant-group member's display override (keyed by
    // merchandiseId) so the drawer shows the primary + flavour even after sync.
    if (next.variantGroup) {
      const vg = next.variantGroup;
      setVariantGroupById((prev) => ({ ...prev, [next.merchandiseId]: vg }));
    }

    // Optimistic local update — visible immediately regardless of sync mode.
    setLocalItems((prev) => mergeLocalItem(prev, next));

    // Mirror the optimistic add into shopifyCart too. The `items` selector
    // picks shopifyCart over localItems when present, so without this the
    // new item stays invisible until Shopify responds (~hundreds of ms felt
    // like the cart was "slow"). lineId is filled in by the eventual API
    // response; until then it's an empty string.
    setShopifyCart((prev) => {
      if (!prev) return prev;
      const nextKey = cartLineKey(next);
      const idx = prev.lines.findIndex((l) => cartLineKey(l) === nextKey);
      const lines =
        idx === -1
          ? [
              ...prev.lines,
              {
                lineId: "",
                merchandiseId: next.merchandiseId,
                productHandle: next.productHandle,
                productTitle: next.productTitle,
                variantTitle: next.variantTitle,
                imageUrl: next.imageUrl,
                currencyCode: next.currencyCode,
                unitPriceAmount: next.unitPriceAmount,
                quantity: next.quantity,
                sellingPlanId: next.sellingPlanId ?? null,
                sellingPlanName: next.sellingPlanName ?? null,
              },
            ]
          : prev.lines.map((l, i) =>
              i === idx
                ? { ...l, quantity: Math.min(99, l.quantity + next.quantity) }
                : l,
            );
      const subtotalAmount = lines
        .reduce(
          (sum, l) => sum + parseFloat(l.unitPriceAmount || "0") * l.quantity,
          0,
        )
        .toFixed(2);
      return { ...prev, lines, subtotalAmount };
    });

    if (!hasStorefrontConfig()) return;

    setIsCartLoading(true);

    // Buffer this line and schedule a single flush at end of the current tick.
    pendingAddsRef.current.push({
      merchandiseId: next.merchandiseId,
      quantity: next.quantity,
      sellingPlanId: next.sellingPlanId ?? null,
    });

    if (flushScheduledRef.current) return;
    flushScheduledRef.current = true;

    queueMicrotask(() => {
      flushScheduledRef.current = false;
      const batch = pendingAddsRef.current;
      pendingAddsRef.current = [];
      if (batch.length === 0) {
        setIsCartLoading(false);
        return;
      }

      // Coalesce repeated lines (same variant + same plan) into one API line.
      const counts = new Map<
        string,
        { merchandiseId: string; sellingPlanId?: string | null; quantity: number }
      >();
      for (const l of batch) {
        const key = cartLineKey(l);
        const existing = counts.get(key);
        if (existing) existing.quantity += l.quantity;
        else counts.set(key, { ...l });
      }
      const lines = Array.from(counts.values(), (l) => ({
        merchandiseId: l.merchandiseId,
        quantity: l.quantity,
        sellingPlanId: l.sellingPlanId ?? null,
      }));

      queueCartOp(async () => {
        try {
          const existingId = readCartId();
          let updated: ShopifyCart;

          if (existingId) {
            // No client-side merging needed: the Storefront Cart API merges
            // duplicate merchandise+plan lines itself (verified live
            // 2026-07-19 — cartCreate AND cartLinesAdd both collapse a
            // repeated variant into one line with summed quantity). The
            // duplicate-id error seen in kit testing comes from the online
            // store CART PERMALINK, deduped in cart-permalink.ts.
            try {
              updated = await addCartLines(existingId, lines);
            } catch {
              updated = await apiCreateCart(lines);
            }
          } else {
            updated = await apiCreateCart(lines);
          }

          writeCartId(updated.id);
          setConfirmedRev((n) => n + 1);
          // Only commit if no later op is pending — see inFlightCount note.
          if (inFlightCount.current <= 1) {
            const ordered = reorderLikePrev(updated, shopifyCartRef.current);
            setShopifyCart(ordered);
            setLocalItems(mapShopifyToLocal(ordered));
          }
        } catch (e) {
          console.error("[Cart] addItem sync failed:", e);
        } finally {
          setIsCartLoading(false);
        }
      });
    });
  }, [setBundleComponentsById, setVariantGroupById, setKitById]);

  // ── updateQuantity (optimistic + debounced API) ───────────────────────────

  const updateQuantity = useCallback(
    (lineKey: string, quantity: number) => {
      // Immediate optimistic update
      setLocalItems((prev) =>
        quantity <= 0
          ? prev.filter((i) => cartLineKey(i) !== lineKey)
          : prev.map((i) =>
              cartLineKey(i) === lineKey ? { ...i, quantity } : i,
            ),
      );
      if (shopifyCartRef.current) {
        setShopifyCart((prev) =>
          prev
            ? {
                ...prev,
                lines:
                  quantity <= 0
                    ? prev.lines.filter((l) => cartLineKey(l) !== lineKey)
                    : prev.lines.map((l) =>
                        cartLineKey(l) === lineKey ? { ...l, quantity } : l,
                      ),
              }
            : prev,
        );
      }

      // Invalidate any in-flight sync for this line — the user just changed it,
      // so an earlier op's response (if still pending) must not be committed.
      const seq = (quantityOpSeq.current.get(lineKey) ?? 0) + 1;
      quantityOpSeq.current.set(lineKey, seq);

      // Debounced Shopify sync
      const cartId = readCartId();
      if (!cartId || !hasStorefrontConfig()) return;

      const item = localItemsRef.current.find(
        (i) => cartLineKey(i) === lineKey,
      );
      if (!item?.lineId) return;

      const lineId = item.lineId;

      const prev = debounceTimers.current.get(lineKey);
      if (prev) clearTimeout(prev);

      const timer = setTimeout(() => {
        debounceTimers.current.delete(lineKey);
        // Route through the same operation queue so quantity changes can't
        // race with concurrent add/remove on the same cart.
        queueCartOp(async () => {
          try {
            const updated =
              quantity <= 0
                ? await removeCartLine(cartId, lineId)
                : await updateCartLine(cartId, lineId, quantity);
            setConfirmedRev((n) => n + 1);
            // Skip a stale response: a newer updateQuantity for this line has
            // superseded us (its own op commits the latest state). Without this,
            // an old quantity's response briefly overrides the user's new value.
            if (quantityOpSeq.current.get(lineKey) !== seq) return;
            if (inFlightCount.current <= 1) {
              const ordered = reorderLikePrev(updated, shopifyCartRef.current);
              setShopifyCart(ordered);
              setLocalItems(mapShopifyToLocal(ordered));
            }
          } catch (e) {
            console.error("[Cart] updateQuantity sync failed:", e);
          }
        });
      }, DEBOUNCE_MS);

      debounceTimers.current.set(lineKey, timer);
    },
    [],
  );

  // ── removeItem (immediate) ────────────────────────────────────────────────

  const removeItem = useCallback((lineKey: string) => {
    // Optimistic removal — local state is the user's intent, applied immediately.
    setLocalItems((prev) => prev.filter((i) => cartLineKey(i) !== lineKey));
    // Bundle components are keyed by merchandiseId; bundles never carry a
    // selling plan, so their lineKey IS the merchandiseId and this stays safe.
    setBundleComponentsById((prev) => {
      if (!(lineKey in prev)) return prev;
      const next = { ...prev };
      delete next[lineKey];
      return next;
    });
    setKitById((prev) => {
      if (!(lineKey in prev)) return prev;
      const next = { ...prev };
      delete next[lineKey];
      return next;
    });
    setShopifyCart((prev) =>
      prev
        ? { ...prev, lines: prev.lines.filter((l) => cartLineKey(l) !== lineKey) }
        : prev,
    );

    if (!hasStorefrontConfig()) return;

    // Queue the Shopify-side removal so it can't race with a pending add. The
    // queue ensures the previous add (if any) has already given us a lineId
    // by the time we run; if not, we refetch the cart to find it.
    queueCartOp(async () => {
      const cartId = readCartId();
      if (!cartId) return;

      // Look up lineId — first from our cached Shopify cart, otherwise refetch.
      // The refetch path is the important fix: previously, a missing lineId
      // skipped the sync entirely, leaving the item alive in Shopify and
      // letting it reappear on the next addItem refresh.
      let lineId = shopifyCartRef.current?.lines.find(
        (l) => cartLineKey(l) === lineKey,
      )?.lineId;

      if (!lineId) {
        try {
          const fresh = await getCart(cartId);
          if (fresh) lineId = fresh.lines.find((l) => cartLineKey(l) === lineKey)?.lineId;
        } catch (e) {
          console.error("[Cart] removeItem refetch failed:", e);
          return;
        }
      }

      if (!lineId) return; // Item genuinely not in Shopify cart — nothing to remove.

      try {
        const updated = await removeCartLine(cartId, lineId);
        setConfirmedRev((n) => n + 1);
        if (inFlightCount.current <= 1) {
          const ordered = reorderLikePrev(updated, shopifyCartRef.current);
          setShopifyCart(ordered);
          setLocalItems(mapShopifyToLocal(ordered));
        }
      } catch (e) {
        console.error("[Cart] removeItem sync failed:", e);
      }
    });
  }, [setBundleComponentsById, setKitById]);

  // ── clearCart ─────────────────────────────────────────────────────────────

  const clearCart = useCallback(() => {
    setLocalItems([]);
    setShopifyCart(null);
    setBundleComponentsById({});
    setVariantGroupById({});
    setKitById({});
    clearCartId();
  }, [setBundleComponentsById, setVariantGroupById, setKitById]);

  // ── Derived values ────────────────────────────────────────────────────────

  const value = useMemo<CartContextValue>(() => {
    const itemCount = items.reduce((sum, i) => sum + i.quantity, 0);
    const subtotalAmount = shopifyCart
      ? parseFloat(shopifyCart.subtotalAmount || "0")
      : items.reduce(
          (sum, i) => sum + parseFloat(i.unitPriceAmount || "0") * i.quantity,
          0,
        );
    const subtotalCurrency =
      shopifyCart?.subtotalCurrency ??
      items[0]?.currencyCode ??
      "USD";
    const checkoutUrl = shopifyCart?.checkoutUrl ?? "";

    return {
      items,
      itemCount,
      subtotalAmount,
      subtotalCurrency,
      hydrated,
      lastAddedAt,
      lastAddedQuantity,
      isCartOpen,
      openCart,
      closeCart,
      addItem,
      updateQuantity,
      removeItem,
      clearCart,
      drawerOpen,
      openDrawer: () => setDrawerOpen(true),
      closeDrawer: () => setDrawerOpen(false),
      checkoutUrl,
      isCartLoading,
      // Only the current cart's code counts (a cleared or replaced cart's
      // state may still be here until the next sync lands).
      kitShipping:
        kitShipping && shopifyCart && kitShipping.cartId === shopifyCart.id
          ? { code: kitShipping.code, endsAt: kitShipping.endsAt }
          : null,
      syncKitShipping,
    };
  }, [
    items,
    shopifyCart,
    hydrated,
    lastAddedAt,
    lastAddedQuantity,
    isCartOpen,
    openCart,
    closeCart,
    addItem,
    updateQuantity,
    removeItem,
    clearCart,
    drawerOpen,
    isCartLoading,
    kitShipping,
    syncKitShipping,
  ]);

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error("useCart must be used inside CartProvider");
  return ctx;
}
