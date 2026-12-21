"use client";

import { useEffect, useState } from "react";
import { takeClaimLink, type ClaimLink } from "./claim-link";

/**
 * The link the claim page was opened with, read once the page is in the
 * browser. Null until then: a server never sees a fragment, so the first
 * picture is the same for every link.
 */
export const useClaimLink = (): ClaimLink | null => {
  const [link, setLink] = useState<ClaimLink | null>(null);
  useEffect(() => {
    setLink(takeClaimLink());
    // Another link opened in this tab changes the fragment alone, and the
    // page would stay on the old one: load it as the new page it is.
    const reopen = () => {
      if (window.location.hash !== "") window.location.reload();
    };
    window.addEventListener("hashchange", reopen);
    return () => window.removeEventListener("hashchange", reopen);
  }, []);
  return link;
};
