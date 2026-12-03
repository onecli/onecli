"use client";

import { useQueryClient } from "@tanstack/react-query";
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
import type { Item } from "@/lib/api/v2-items";

export interface ReconnectAppDialogProps {
  /** An app item: its id is its connection's id. */
  item: Pick<Item, "id" | "name" | "service" | "vaultId">;
  /** The app's name from the catalogue, for the words. */
  appName: string;
  /**
   * The connect window, opened in the press on Reconnect (so the browser
   * lets it through); null when the browser held it back. Read once, when
   * the dialog mounts: the page keys the dialog by each opening.
   */
  window: Window | null;
  open: boolean;
  onClose: () => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * Sign in to a connected app again, for the same connection in the same
 * vault: new credentials, same item, same permissions, same agents. The
 * connect window (`/app-connect/<app>?connectionId=`) does the work; this
 * dialog waits on it and says where things stand. A window that posts
 * `app-connected` for this app means the sign-in went through.
 */
export const ReconnectAppDialog = ({
  item,
  appName,
  window: given,
  open,
  onClose,
  onCloseAutoFocus,
}: ReconnectAppDialogProps) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  const { waiting, stop, reopen, focus } = useConnectWindow({
    appId: item.service ?? "",
    scope: { connectionId: item.id, workspaceId: item.vaultId },
    given,
    onConnected: () => {
      toast.success(`${appName} reconnected`);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.v2.items.detail(item.id),
      });
      onClose();
      return null;
    },
  });

  const problem =
    stop === "blocked"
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
            Reconnect &ldquo;{item.name}&rdquo;
          </AlertDialogTitle>
          <AlertDialogDescription>
            Sign in to {appName} again. The item, its permissions and its agents
            stay as they are: only the credentials are replaced.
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
          <Button variant="brand" onClick={reopen} disabled={waiting}>
            {waiting ? (
              <>
                <Loader2 className="animate-spin" aria-hidden="true" />
                Waiting…
              </>
            ) : (
              "Try again"
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
