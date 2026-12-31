"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@onecli/ui/components/alert-dialog";
import { Button } from "@onecli/ui/components/button";
import { useConnectWindow } from "@/hooks/use-connect-window";
import type { Service } from "@/lib/api/v2-services";
import { connectProblem } from "@/lib/screens/add-service/add-service-words";
import { reconnectScope } from "./reconnect-scope";

/** What was pressed. Add permissions is a sign-in too: the person ticks
 *  what they left out the first time. */
export type ReconnectVerb = "Reconnect" | "Configure" | "Add permissions";

export interface ReconnectAppDialogProps {
  /** An app service: its id is its connection's id. */
  service: Pick<Service, "id" | "name" | "app" | "vaultId">;
  /** The app's name from the catalogue, for the words. */
  appName: string;
  /**
   * The connect window, opened in the press on Reconnect (so the browser
   * lets it through); null when the browser held it back. Read once, when
   * the dialog mounts: the page keys the dialog by each opening.
   */
  window: Window | null;
  /** A link asked for the reconnect: no window has opened yet, and the
   *  person's press on Reconnect opens the first one. */
  asked?: boolean;
  /** What was pressed, for the words: Reconnect, Configure for an app given
   *  its keys in a form, or Add permissions from the Permissions tab. */
  verb?: ReconnectVerb;
  /** The app connects with a sign-in. False for one given a key or account
   *  details in a form: its window asks for those again. */
  signsIn?: boolean;
  open: boolean;
  onClose: () => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * Sign in to a connected app again, or give it its keys again, for the same
 * connection in the same vault: new credentials, same service, same
 * permissions, same agents. The connect window
 * (`/app-connect/<app>?connectionId=`) does the work. This dialog only
 * waits on it: a window that posts `app-connected` for this app means the
 * new credentials are in, and a window that ends any other way closes the
 * dialog with nothing changed (and a toast, when there is a reason to give).
 * It is drawn by `useReconnect`, which reads the service again on each
 * answer of the window.
 */
export const ReconnectAppDialog = ({
  service,
  appName,
  window: given,
  asked = false,
  verb = "Reconnect",
  signsIn = true,
  open,
  onClose,
  onCloseAutoFocus,
}: ReconnectAppDialogProps) => {
  const adds = verb === "Add permissions";
  // No stop of its own: only the window's (blocked, closed, needs setup).
  const { waiting, stop, reopen, focus } = useConnectWindow<never>({
    appId: service.app ?? "",
    scope: reconnectScope(service, signsIn),
    given,
    onConnected: () => {
      toast.success(
        adds
          ? `${appName} permissions updated`
          : signsIn
            ? `${appName} reconnected`
            : `${appName} credentials saved`,
      );
      // What the sign-in changed is read again by `useReconnect`, which
      // hears this answer and every later one of the same window.
      onClose();
      return null;
    },
  });

  // Nothing has been tried until the person presses: nothing has stopped.
  const [untried, setUntried] = useState(asked);
  // A window that ended without the sign-in has no screen of its own: the
  // dialog closes, and the person is back where they pressed. A window they
  // closed themselves needs no word. Once per stop.
  const reported = useRef<typeof stop>(null);
  useEffect(() => {
    if (untried || !stop || reported.current === stop) return;
    reported.current = stop;
    // The words Add service says for the same stops. None for a window
    // the person closed. Neither of the two that are said names where the
    // app was going, so the service's name is never read.
    const words = connectProblem(stop, appName, service.name);
    if (words) toast.error(words);
    onClose();
  }, [untried, stop, appName, service.name, onClose]);

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (next || waiting) return;
        onClose();
      }}
    >
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {adds ? "Add permissions to" : verb} &ldquo;{service.name}&rdquo;
          </AlertDialogTitle>
          <AlertDialogDescription>
            {adds
              ? `Sign in to ${appName} again and tick the permissions you want to add. Nothing else about the service changes.`
              : `${
                  signsIn
                    ? `Sign in to ${appName} again.`
                    : `Enter the ${appName} credentials again.`
                } The service, its permissions and the agent sessions using it stay as they are: only the credentials are replaced.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <p role="status" aria-live="polite" className="text-sm">
          {waiting
            ? signsIn
              ? `Finish in the window that opened. This closes when ${appName} is signed in.`
              : `Finish in the window that opened. This closes when the ${appName} credentials are saved.`
            : ""}
        </p>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={waiting}>Cancel</AlertDialogCancel>
          {waiting ? (
            <Button variant="outline" onClick={focus}>
              Show the window
            </Button>
          ) : null}
          <Button
            variant="brand"
            onClick={() => {
              setUntried(false);
              reopen();
            }}
            disabled={waiting}
          >
            {waiting ? (
              <>
                <Loader2 className="animate-spin" aria-hidden="true" />
                Waiting…
              </>
            ) : (
              verb
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
