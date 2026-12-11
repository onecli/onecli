"use client";

import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { NEW_PARAM } from "@/lib/get-started";
import { replaceUrl } from "@/lib/shallow-url";

/**
 * Opens a page's "new" dialog when its address asks for it (`?new=1`), as
 * Get started's links do, then takes the mark off the address: a
 * reload, or Back, does not open the dialog again. It works on a page
 * that is already open too, since the link only changes the address.
 */
export const useOpenFromLink = (open: () => void): void => {
  const pathname = usePathname();
  const params = useSearchParams();
  const asked = params.get(NEW_PARAM) === "1";
  const latest = useRef(open);
  useEffect(() => {
    latest.current = open;
  });
  // The address without the mark, as the page reads it now.
  const rest = new URLSearchParams(params);
  rest.delete(NEW_PARAM);
  const qs = rest.toString();
  const without = qs ? `${pathname}?${qs}` : pathname;
  useEffect(() => {
    if (!asked) return;
    latest.current();
    replaceUrl(without);
  }, [asked, without]);
};
