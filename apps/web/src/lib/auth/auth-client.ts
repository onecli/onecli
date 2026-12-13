"use client";

import { createAuthClient } from "better-auth/react";
import { BETTER_AUTH_BASE_PATH } from "@onecli/api/lib/better-auth-contract";
import { API_ORIGIN } from "@/lib/api-fetch";

/**
 * The browser's half of the self-hosted identity layer.
 *
 * Auth lives on the API origin, not this one, so the client is pointed there
 * explicitly; it sends credentials by default, which is the same cookie
 * posture the rest of the dashboard's API calls use.
 *
 * Built lazily by the provider rather than at module scope: the API origin is
 * injected into the page at runtime (a prebuilt image cannot bake a
 * deployment's URL), so reading it at import time can see the fallback value.
 */
export const createOnpremAuthClient = () => {
  const client = createAuthClient({
    baseURL: API_ORIGIN,
    basePath: BETTER_AUTH_BASE_PATH,
  });
  // One listener for the client's whole life. The session store starts
  // itself, and fetches the session, whenever it is read with no listener,
  // then stops a second later. React's subscription lands only after the
  // first renders, so without this every early render on the sign-in pages
  // started it again: hundreds of session requests in two seconds, which
  // used up the API's rate limit for everyone. With it the store starts
  // once, and the session is fetched once.
  client.$store.atoms.session?.listen(() => {});
  return client;
};

export type OnpremAuthClient = ReturnType<typeof createOnpremAuthClient>;

let tabClient: OnpremAuthClient | undefined;

/**
 * The page's one client, for the provider.
 *
 * In the browser it is built on the first call and kept for the tab. React
 * may render the provider many times before it first commits (a hydration
 * that starts over), and each of those renders is thrown away with its
 * memo, so a client built per render meant a session request per render:
 * hundreds on the sign-in pages. A client per tab makes those renders free.
 *
 * On the server it is never kept: a module there is shared by every
 * request, and a kept client would carry one person's session store into
 * another's render. Each call gets a fresh one.
 */
export const getOnpremAuthClient = (): OnpremAuthClient => {
  if (typeof window === "undefined") return createOnpremAuthClient();
  tabClient ??= createOnpremAuthClient();
  return tabClient;
};
