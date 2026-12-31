"use client";

import { useLiveChanges } from "@/hooks/use-live-changes";

/**
 * Keeps every screen of the organization live (`useLiveChanges`). It draws
 * nothing: the layout mounts it once, beside the screens.
 */
export const LiveChanges = () => {
  useLiveChanges();
  return null;
};
