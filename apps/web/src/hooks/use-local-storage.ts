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

/** `null` forgets the key. */
const write = (key: string, value: string | null): void => {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    if (value === null) memory.delete(key);
    else memory.set(key, value);
  }
  for (const listener of listeners) listener();
};

/**
 * Forgets `key` when it holds `value`, outside a component (a mutation's
 * callback). Every reader of the key sees it at once.
 */
export const forgetStored = (key: string, value: string): void => {
  if (read(key) === value) write(key, null);
};

/**
 * A text this browser remembers under `key`, and how to change it. Every
 * reader of the key, in this tab and in the others, sees a change at once.
 * Where the browser refuses storage, a change lasts until the page goes.
 * The server cannot know it, so it renders `null`, as a first visit does.
 * The setter keeps its identity while the key does. Given `null` it
 * forgets the key.
 */
export const useLocalStorage = (
  key: string,
): [string | null, (value: string | null) => void] => [
  useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null,
  ),
  useCallback((value: string | null) => write(key, value), [key]),
];
