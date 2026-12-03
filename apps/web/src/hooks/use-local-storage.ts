"use client";

import { useCallback, useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
/** What this page wrote where the browser refuses storage (a blocked
 *  site): read only while storage stays refused, and gone with the page. */
const memory = new Map<string, string>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
};

const read = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return memory.get(key) ?? null;
  }
};

const write = (key: string, value: string): void => {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    memory.set(key, value);
  }
  for (const listener of listeners) listener();
};

/**
 * A text this browser remembers under `key`, and how to change it. Every
 * reader of the key, in this tab and in the others, sees a change at once.
 * Where the browser refuses storage, a change lasts until the page goes.
 * The server cannot know it, so it renders `null`, as a first visit does.
 * The setter keeps its identity while the key does.
 */
export const useLocalStorage = (
  key: string,
): [string | null, (value: string) => void] => [
  useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null,
  ),
  useCallback((value: string) => write(key, value), [key]),
];
