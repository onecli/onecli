"use client";

import { useSyncExternalStore } from "react";
import { API_ORIGIN } from "@/lib/api-fetch";

const noopSubscribe = () => () => {};

/**
 * The address this browser reaches the API on, or null on the server and
 * in the first client render. Only the browser knows it (a dev stack and a
 * tunnel answer on the address the page was opened at), so text built
 * from it waits for hydration, the server HTML matches the first client
 * render, and nothing offers a copy before it is right.
 */
export const useBrowserApiOrigin = (): string | null =>
  useSyncExternalStore(
    noopSubscribe,
    () => API_ORIGIN,
    () => null,
  );
