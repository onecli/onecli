"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@onecli/ui/components/alert-dialog";
import { PendingLabel } from "@/lib/components/pending-label";
import { useRemoveOrgApp } from "@/hooks/use-org-apps";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { removeEffect, removeProblem } from "./org-app-words";

export interface RemoveOrgAppDialogProps {
  provider: string;
  /** The app's name, or its group's: "GitHub", "Google". */
  name: string;
  /** The connected accounts the removal disconnects, as the API counted. */
  count: number;
  /** Whether this server has an OAuth app of its own to go back to. */
  serverApp: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The API removed it. */
  onRemoved: () => void;
}

/**
 * "Remove your GitHub OAuth app?". Nothing is sent before the person
 * confirms here, and the dialog stays open until the API answers.
 */
export const RemoveOrgAppDialog = ({
  provider,
  name,
  count,
  serverApp,
  open,
  onOpenChange,
  onRemoved,
}: RemoveOrgAppDialogProps) => {
  const removeApp = useRemoveOrgApp(provider);
  const problem = removeApp.isError ? removeProblem(removeApp.error) : null;

  const close = (next: boolean) => {
    if (removeApp.isPending) return;
    if (!next) removeApp.reset();
    onOpenChange(next);
  };

  // `isPending` is set at once by `mutate`, and the button is disabled on
  // it: a second click cannot send a second call.
  const confirm = () => {
    if (removeApp.isPending) return;
    removeApp
      .mutateAsync()
      .then(() => {
        removeApp.reset();
        onOpenChange(false);
        onRemoved();
      })
      // The refusal is drawn from `removeApp.error` below.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">
            Remove your {name} OAuth app?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {removeEffect(count, name, serverApp)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={removeApp.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={removeApp.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={removeApp.isPending}
              busy="Removing…"
              idle="Remove"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
