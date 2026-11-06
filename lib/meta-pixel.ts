// Meta Pixel (2026-11-04). The storefront sends three browser events for ads: PageView, ViewContent (a product
// page) and AddToCart. Checkout and Purchase happen on Shopify's checkout and are reported there by Shopify's
// Facebook & Instagram app (same Pixel) — sending them here too would count them twice.
//
// OFF while the ID is empty. It never loads or sends for a visitor who opted out (lib/privacy-choice.ts: the
// cookie or the browser's Global Privacy Control signal) — checked on EVERY event, so opting out mid-visit stops
// it at once — nor in development, nor on the admin's /preview pages. Meta's automatic event detection
// (autoConfig: button clicks, page metadata) is switched off, so only these three events are ever sent, and no
// customer details (no advanced matching). /privacy-choices names the Pixel only while it's on.
//
// content_ids are product HANDLES (the cart only knows a line's handle + variant). Switch to the catalog's id
// format if a Meta catalog / dynamic ads ever use them.
import { optedOut } from "@/lib/privacy-choice";

/** The Pixel (dataset) ID from Events Manager. Public — it's in every page's source. "" = off. */
const PIXEL_ID = "1915331432969971";
/** NEXT_PUBLIC_META_PIXEL_ID (inlined at build) overrides it — for tests. */
export const META_PIXEL_ID = process.env.NEXT_PUBLIC_META_PIXEL_ID?.trim() || PIXEL_ID;

type Fbq = {
  (...args: unknown[]): void;
  callMethod?: (...args: unknown[]) => void;
  queue: unknown[][];
  push: Fbq;
  loaded: boolean;
  version: string;
};
type PixelWindow = Window & { fbq?: Fbq; _fbq?: Fbq };

function allowed(): boolean {
  return (
    !!META_PIXEL_ID &&
    typeof window !== "undefined" &&
    process.env.NODE_ENV === "production" &&
    !window.location.pathname.startsWith("/preview") &&
    !optedOut()
  );
}

let started = false;

/** Meta's base code, minus the inline <script>: a queueing fbq stub + fbevents.js. */
function start(w: PixelWindow) {
  if (started) return;
  started = true;
  if (!w.fbq) {
    const fbq = function (...args: unknown[]) {
      if (fbq.callMethod) fbq.callMethod(...args);
      else fbq.queue.push(args);
    } as Fbq;
    fbq.queue = [];
    fbq.push = fbq;
    fbq.loaded = true;
    fbq.version = "2.0";
    w.fbq = fbq;
    if (!w._fbq) w._fbq = fbq;
    const script = document.createElement("script");
    script.async = true;
    script.src = "https://connect.facebook.net/en_US/fbevents.js";
    document.head.appendChild(script);
  }
  w.fbq!("set", "autoConfig", false, META_PIXEL_ID);
  w.fbq!("init", META_PIXEL_ID);
}

export type PixelEvent = "PageView" | "ViewContent" | "AddToCart";

/** Sends one event (loading the Pixel on first use). A no-op whenever the Pixel isn't allowed. */
export function trackPixel(event: PixelEvent, params?: Record<string, unknown>) {
  if (!allowed()) return;
  const w = window as PixelWindow;
  start(w);
  if (params) w.fbq!("track", event, params);
  else w.fbq!("track", event);
}
