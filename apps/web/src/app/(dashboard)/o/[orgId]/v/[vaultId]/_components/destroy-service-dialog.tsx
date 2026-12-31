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
import { useDestroyService } from "@/hooks/use-services";
import type { Service } from "@/lib/api/v2-services";
import { destroyServiceWarning } from "@/lib/screens/services/service-words";
import { serviceWriteProblem } from "@/lib/screens/services/service-writes";

export interface DestroyServiceDialogProps {
  service: Pick<Service, "id" | "name">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * "Delete forever?": its own confirm, apart from Restore, because this one
 * cannot be taken back. It stays open until the API answers, so a refusal
 * shows here.
 */
export const DestroyServiceDialog = ({
  service,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: DestroyServiceDialogProps) => {
  const destroyService = useDestroyService();
  const problem = destroyService.isError
    ? serviceWriteProblem(destroyService.error, "destroy")
    : null;

  const close = (next: boolean) => {
    if (destroyService.isPending) return;
    if (!next) destroyService.reset();
    onOpenChange(next);
  };

  // `isPending` is set at once by `mutate`, and the button is disabled on
  // it: a second click cannot send a second destroy.
  const confirm = () => {
    if (destroyService.isPending) return;
    destroyService
      .mutateAsync(service.id)
      .then(() => {
        destroyService.reset();
        onOpenChange(false);
      })
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {service.name} forever?</AlertDialogTitle>
          <AlertDialogDescription>
            {destroyServiceWarning(service.name)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            {problem.requestId ? (
              <span className="mt-1 block text-xs">
                Request id:{" "}
                <span className="font-mono">{problem.requestId}</span>
              </span>
            ) : null}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={destroyService.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={destroyService.isPending}
            onClick={(event) => {
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={destroyService.isPending}
              busy="Deleting forever…"
              idle="Delete forever"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
