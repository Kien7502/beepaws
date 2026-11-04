"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { trackPixel } from "@/lib/meta-pixel";

/** PageView on every page, including client-side navigations (lib/meta-pixel.ts decides
 *  whether anything is sent). Rendered once in the root layout. */
export function MetaPixel() {
  const pathname = usePathname();
  useEffect(() => {
    trackPixel("PageView");
  }, [pathname]);
  return null;
}

/** ViewContent for a product page. */
export function PixelViewContent({
  handle,
  name,
  value,
  currency,
}: {
  handle: string;
  name: string;
  value: number;
  currency: string;
}) {
  useEffect(() => {
    trackPixel("ViewContent", {
      content_ids: [handle],
      content_type: "product",
      content_name: name,
      value,
      currency,
    });
  }, [handle, name, value, currency]);
  return null;
}
