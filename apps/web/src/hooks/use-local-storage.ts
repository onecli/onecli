"use client";

import { useCallback, useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
/** What this page wrote where the browser refused the write (a blocked
 *  site, or storage that is full): read first, and gone with the page,
 *  with the next write the browser takes, or with another tab's write. */
const memory = new Map<string, string>();

/** Another tab wrote to storage: what it wrote is newer than what this
 *  page kept. `key` is null when that tab cleared the whole storage. */
const forgetKept = (event: StorageEvent) => {
  if (event.key === null) memory.clear();
  else memory.delete(event.key);
};

const subscribe = (listener: () => void) => {
  const onStorage = (event: StorageEvent) => {
    forgetKept(event);
    listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
};

const read = (key: string): string | null => {
  // A full storage reads but refuses writes: the write kept here wins.
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

/** `null` forgets the key. */
const write = (key: string, value: string | null): void => {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
    memory.delete(key);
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
 * Where the browser refuses the write (storage blocked or full), a change
 * lasts until the page goes.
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
