"use client";

import { useSyncExternalStore } from "react";
import { API_ORIGIN } from "@/lib/api-fetch";
import { buildConnectPrompt } from "./connect-prompt";

const noopSubscribe = () => () => {};

export interface ConnectPrompt {
  /** False on the server and in the first client render. */
  hydrated: boolean;
  /** The prompt, or null before hydration or for an address the prompt
   *  cannot carry safely. */
  prompt: string | null;
}

/**
 * The sign-in prompt for the address this browser reaches the API on. Only
 * the browser knows that address (a dev stack and a tunnel answer on the
 * address the page was opened at), so until hydration there is no prompt,
 * the server HTML matches the first client render, and nothing offers a
 * copy before it works. `signedInAs`: the account this person's terminal
 * signed in as, which the prompt then names (`buildConnectPrompt`).
 */
export const useConnectPrompt = (
  signedInAs: string | null = null,
): ConnectPrompt => {
  const origin = useSyncExternalStore(
    noopSubscribe,
    () => API_ORIGIN,
    () => null,
  );
  return {
    hydrated: origin !== null,
    prompt: origin === null ? null : buildConnectPrompt(origin, signedInAs),
  };
};
