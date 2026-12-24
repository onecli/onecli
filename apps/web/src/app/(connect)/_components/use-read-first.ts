"use client";

import { useEffect, useState } from "react";

/** How long a card keeps its buttons off from when it is first drawn. */
const UNREAD_MS = 1_000;

/**
 * Whether what `key` names has been on screen long enough to be read: one
 * second. A card's Deny and Approve stay off until then, so a click meant
 * for something else never answers what the person has not read. A page
 * of this group can appear under such a click: a tool or an app opens it
 * by itself, in front of what the person was doing. A new `key` starts
 * the second again.
 */
export const useReadFirst = (key: string): boolean => {
  const [read, setRead] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setRead(key), UNREAD_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return read === key;
};
