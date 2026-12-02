"use client";

import { useCallback } from "react";
import { useLocalStorage } from "@/hooks/use-local-storage";

/** Where this browser keeps whether the person's agent was signed in the
 *  last time a page asked, one per organization. */
export const signedInMemoryKey = (orgId: string): string =>
  `onecli:your-agent-signed-in:${orgId}`;

/**
 * Whether the person's agent was signed in the last time this browser
 * asked, for the organization, and how to note it. The placeholders take
 * that shape while the answer loads, so a returning person sees their
 * agent's line, not the sign-in card shrinking into it. A first visit, and
 * the server's render, read "not signed in". With no organization (a page
 * outside its routes) there is nothing to remember.
 */
export const useRememberedSignIn = (
  orgId: string | undefined,
): [boolean, (signedIn: boolean) => void] => {
  const [value, write] = useLocalStorage(signedInMemoryKey(orgId ?? ""));
  const remembered = Boolean(orgId) && value === "1";
  const remember = useCallback(
    (signedIn: boolean) => {
      if (orgId && signedIn !== (value === "1")) write(signedIn ? "1" : "0");
    },
    [orgId, value, write],
  );
  return [remembered, remember];
};
