"use client";

import { useCallback, useRef, useState } from "react";
import {
  useAppMessages,
  type AppConnectedEvent,
} from "@/hooks/use-app-connected";
import { useWindowClosed } from "@/hooks/use-window-closed";
import {
  openConnectPopup,
  type ConnectPopupOptions,
} from "@/lib/connect-popup";

/** Why the connect window stopped without connecting, as far as the window
 *  itself can tell. */
export type ConnectWindowStop = "blocked" | "closed" | "needs_setup";

export interface UseConnectWindowOptions<S extends string> {
  /** The app the window connects: messages for any other are not ours. */
  appId: string;
  /** What the window is told: where the app goes, or which connection. */
  scope: ConnectPopupOptions;
  /**
   * The window, opened in the press that led here (so the browser let it
   * through); null when the browser held it back. Read once, on mount.
   */
  given: Window | null;
  /**
   * The window said it connected this app. Returns a stop to show, null
   * when it is done, or undefined to keep waiting while the caller checks
   * what it made (it calls `end` when it knows). The closed window is not
   * watched any more either way: it has said its word.
   */
  onConnected: (event: AppConnectedEvent) => S | null | undefined;
}

/**
 * The connect window (`/app-connect/<app>`) as a screen waits on it, for
 * Add service's connect step and Reconnect: whether it is open, why it
 * stopped, and a way to open it again. A window closed without a word, or
 * one that says the app needs setting up, ends the wait with a stop.
 */
export const useConnectWindow = <S extends string = never>({
  appId,
  scope,
  given,
  onConnected,
}: UseConnectWindowOptions<S>) => {
  const popup = useRef<Window | null>(given);
  const [waiting, setWaiting] = useState(given !== null);
  const [stop, setStop] = useState<ConnectWindowStop | S | null>(
    given ? null : "blocked",
  );

  /** The wait is over: with a stop, or null when it went through. */
  const end = useCallback((why: ConnectWindowStop | S | null) => {
    popup.current = null;
    setWaiting(false);
    setStop(why);
  }, []);

  // A window closed without a word from it: the connect did not finish.
  useWindowClosed(popup, waiting, () => end("closed"));

  useAppMessages({
    onConnected: (event) => {
      if (!waiting || event.provider !== appId) return;
      popup.current = null;
      const why = onConnected(event);
      if (why !== undefined) end(why);
    },
    onConfigure: (provider) => {
      if (!waiting || provider !== appId) return;
      end("needs_setup");
    },
  });

  /** Opens the window again, after a stop. */
  const reopen = () => {
    const opened = openConnectPopup(appId, scope);
    if (!opened) {
      end("blocked");
      return;
    }
    popup.current = opened;
    setStop(null);
    setWaiting(true);
  };

  return {
    waiting,
    stop,
    end,
    reopen,
    /** Brings the open window to the front. */
    focus: () => popup.current?.focus(),
  };
};
