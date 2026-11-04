// Ad attribution (2026-11-04). The admin's Ads → Results matches Shopify orders to Meta ads by their
// utm_campaign / utm_term / utm_content (= campaign / ad set / ad name, the launcher's default URL tags).
// Shopify's own visit tracking (customerJourneySummary) may stay empty for a headless storefront, so the
// storefront carries the tags itself: a visitor who lands with utm_* in the URL gets them remembered in a
// first-party cookie, and every cart is stamped with them as attributes, which Shopify copies onto the
// order. Nothing here leaves our own store (no third party), so it isn't gated on the privacy opt-out.
//
// Last touch: a later landing WITH tags replaces the earlier ones; a landing without tags (direct, organic)
// keeps them. They expire after 7 days, Meta's default click window, so the two sides of Results count
// over the same span.

export const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;
export type UtmKey = (typeof UTM_KEYS)[number];
export type Utm = Partial<Record<UtmKey, string>>;

export const UTM_COOKIE = "beepaws_utm";
const SEVEN_DAYS = 60 * 60 * 24 * 7;
const MAX_LEN = 200; // ad names are short; this only stops a crafted URL from bloating every cart

function clean(raw: Record<string, unknown>): Utm | null {
  const out: Utm = {};
  for (const k of UTM_KEYS) {
    const v = raw[k];
    if (typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, MAX_LEN);
  }
  return Object.keys(out).length ? out : null;
}

/** The utm_* tags in a URL query string, or null when it has none. */
export function utmFromSearch(search: string): Utm | null {
  const params = new URLSearchParams(search);
  return clean(Object.fromEntries(UTM_KEYS.map((k) => [k, params.get(k) ?? ""])));
}

function decode(value: string | undefined): Utm | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(value));
    return parsed && typeof parsed === "object" ? clean(parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Server side: the remembered tags from a request's Cookie header. */
export function utmFromCookieHeader(header: string | null): Utm | null {
  const pair = (header ?? "").split(/;\s*/).find((c) => c.startsWith(`${UTM_COOKIE}=`));
  return decode(pair?.slice(UTM_COOKIE.length + 1));
}

/** Browser: the remembered tags. */
export function readUtm(): Utm | null {
  return typeof document === "undefined" ? null : utmFromCookieHeader(document.cookie);
}

/** Browser: remember the tags of the page the visitor landed on, if it has any. */
export function captureUtm(): void {
  if (typeof window === "undefined") return;
  const utm = utmFromSearch(window.location.search);
  if (!utm) return;
  document.cookie = `${UTM_COOKIE}=${encodeURIComponent(JSON.stringify(utm))}; Max-Age=${SEVEN_DAYS}; Path=/; SameSite=Lax; Secure`;
}

/** The tags as cart attributes (empty when there are none). */
export function utmAttributes(utm: Utm | null): { key: string; value: string }[] {
  return utm ? UTM_KEYS.filter((k) => utm[k]).map((k) => ({ key: k, value: utm[k]! })) : [];
}

/** True when the cart's attributes already carry exactly these tags. */
export function cartHasUtm(attributes: { key: string; value: string | null }[], utm: Utm): boolean {
  return UTM_KEYS.every((k) => (attributes.find((a) => a.key === k)?.value ?? undefined) === utm[k]);
}

/** The cart's attributes with its utm_* replaced by these (cartAttributesUpdate replaces ALL attributes). */
export function withUtm(attributes: { key: string; value: string | null }[], utm: Utm): { key: string; value: string }[] {
  const rest = attributes
    .filter((a) => !(UTM_KEYS as readonly string[]).includes(a.key))
    .map((a) => ({ key: a.key, value: a.value ?? "" }));
  return [...rest, ...utmAttributes(utm)];
}
