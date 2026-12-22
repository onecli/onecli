"use client";

import { buildConnectPrompt } from "./connect-prompt";
import { useBrowserApiOrigin } from "./use-browser-api-origin";

export interface ConnectPrompt {
  /** False on the server and in the first client render. */
  hydrated: boolean;
  /** The prompt, or null before hydration or for an address the prompt
   *  cannot carry safely. */
  prompt: string | null;
}

/** The sign-in prompt for the address this browser reaches the API on
 *  (`useBrowserApiOrigin`): none until hydration. */
export const useConnectPrompt = (): ConnectPrompt => {
  const origin = useBrowserApiOrigin();
  return {
    hydrated: origin !== null,
    prompt: origin === null ? null : buildConnectPrompt(origin),
  };
};
