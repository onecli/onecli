"use client";

import { useCallback } from "react";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useSignedInUserId } from "@/providers/auth-provider";

/** Where this browser keeps whether the person's agent was signed in the
 *  last time a page asked: one per person and organization, so a second
 *  person on the same browser never gets the first one's shape. */
export const signedInMemoryKey = (orgId: string, userId: string): string =>
  `onecli:your-agent-signed-in:${orgId}:${userId}`;

/**
 * Whether the person's agent was signed in the last time this browser
 * asked, for this person and organization, and how to note it. The
 * placeholders take that shape while the answer loads, so a returning
 * person sees their signed-in line, not the sign-in card shrinking into
 * it. A first visit, and the server's render, read "not signed in". With
 * no organization (a page outside its routes) or no signed-in person
 * there is nothing to remember.
 */
export const useRememberedSignIn = (
  orgId: string | undefined,
): [boolean, (signedIn: boolean) => void] => {
  const userId = useSignedInUserId();
  const key = orgId && userId ? signedInMemoryKey(orgId, userId) : null;
  const [value, write] = useLocalStorage(key ?? "");
  const remembered = key !== null && value === "1";
  const remember = useCallback(
    (signedIn: boolean) => {
      if (key && signedIn !== (value === "1")) write(signedIn ? "1" : "0");
    },
    [key, value, write],
  );
  return [remembered, remember];
};
