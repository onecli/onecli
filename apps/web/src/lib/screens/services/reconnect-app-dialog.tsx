"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
import { useQueryKeys } from "@/hooks/use-query-keys";
import type { Service } from "@/lib/api/v2-services";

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
  open: boolean;
  onClose: () => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * Sign in to a connected app again, for the same connection in the same
 * vault: new credentials, same service, same permissions, same agents. The
 * connect window (`/app-connect/<app>?connectionId=`) does the work; this
 * dialog waits on it and says where things stand. A window that posts
 * `app-connected` for this app means the sign-in went through.
 */
export const ReconnectAppDialog = ({
  service,
  appName,
  window: given,
  asked = false,
  open,
  onClose,
  onCloseAutoFocus,
}: ReconnectAppDialogProps) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  const { waiting, stop, reopen, focus } = useConnectWindow({
    appId: service.app ?? "",
    scope: { connectionId: service.id, vaultId: service.vaultId },
    given,
    onConnected: () => {
      toast.success(`${appName} reconnected`);
      // The service, and the vault's list: a row reconnected from the list
      // drops its "Sign in again" as the panel does.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.detail(service.id),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.lists(),
      });
      onClose();
      return null;
    },
  });

  // Nothing has been tried until the person presses: no problem to show.
  const [untried, setUntried] = useState(asked);
  const problem = untried
    ? null
    : stop === "blocked"
      ? "The browser blocked the connect window. Allow pop-ups for this site, then try again."
      : stop === "closed"
        ? `The window was closed before ${appName} was signed in again. Nothing changed.`
        : stop === "needs_setup"
          ? `${appName} needs to be set up for this organization before it can connect.`
          : null;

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
            Reconnect &ldquo;{service.name}&rdquo;
          </AlertDialogTitle>
          <AlertDialogDescription>
            Sign in to {appName} again. The service, its permissions and the
            agent sessions using it stay as they are: only the credentials are
            replaced.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <p role="status" aria-live="polite" className="text-sm">
          {waiting
            ? `Finish in the window that opened. This closes when ${appName} is signed in.`
            : ""}
        </p>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem}
          </p>
        ) : null}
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
            ) : untried ? (
              "Reconnect"
            ) : (
              "Try again"
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
