"use client";

import { useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Service } from "@/lib/api/v2-services";
import { openConnectPopup } from "@/lib/connect-popup";
import { giveFocusBack } from "@/lib/focus-back";
import { reconnectScope } from "./reconnect-scope";
import { ReconnectAppDialog } from "./reconnect-app-dialog";
import type { ReconnectAppDialogProps } from "./reconnect-app-dialog";

export interface UseReconnectOptions extends Pick<
  ReconnectAppDialogProps,
  "verb" | "asked"
> {
  service: Pick<Service, "id" | "name" | "app" | "vaultId">;
  /** The app's name from the catalogue. Null while it is not known: the
   *  service's own name stands in. */
  appName: string | null;
  /** The app connects with a sign-in (`ReconnectAppDialog`). Null while it
   *  is not known: which window to open is not either. */
  signsIn: boolean | null;
}

/** One reconnect: the window its press opened, which opening this is (the
 *  dialog starts over for each), and whether the dialog is still up. */
interface Reconnect {
  window: Window | null;
  nth: number;
  open: boolean;
}

/**
 * Connecting an app again, wherever it is offered: `start` opens the
 * connect window and the dialog that waits on it, and `dialog` is that
 * dialog, to draw beside the control. With `asked` (a link asked for it)
 * the dialog is up on arrival, and the window waits for the person's press:
 * a browser lets none open before. While how the app connects is not known,
 * `start` is null and an asked dialog waits, so neither the wrong window nor
 * the wrong words are shown.
 */
export const useReconnect = ({
  service,
  appName,
  signsIn,
  verb,
  asked = false,
}: UseReconnectOptions): {
  start: ((opener: HTMLElement | null) => void) | null;
  dialog: ReactNode;
} => {
  const [reconnect, setReconnect] = useState<Reconnect | null>(
    asked ? { window: null, nth: 0, open: true } : null,
  );
  // What was pressed: the keyboard goes back to it.
  const pressed = useRef<HTMLElement | null>(null);

  if (signsIn === null) return { start: null, dialog: null };

  const start = (opener: HTMLElement | null) => {
    pressed.current = opener;
    // Opened in this press, so the browser lets it through.
    const opened = openConnectPopup(
      service.app ?? "",
      reconnectScope(service, signsIn),
    );
    setReconnect((last) => ({
      window: opened,
      nth: (last?.nth ?? 0) + 1,
      open: true,
    }));
  };

  return {
    start,
    dialog: reconnect ? (
      <ReconnectAppDialog
        key={reconnect.nth}
        service={service}
        appName={appName ?? service.name}
        verb={verb}
        signsIn={signsIn}
        window={reconnect.window}
        asked={asked && reconnect.nth === 0}
        open={reconnect.open}
        onClose={() =>
          setReconnect((last) => (last ? { ...last, open: false } : null))
        }
        onCloseAutoFocus={(event) => giveFocusBack(event, pressed.current)}
      />
    ) : null,
  };
};
