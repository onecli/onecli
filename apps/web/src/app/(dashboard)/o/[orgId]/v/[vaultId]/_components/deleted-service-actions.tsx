"use client";

import { useRef, useState } from "react";
import { Loader2, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { useRestoreService } from "@/hooks/use-services";
import type { Service } from "@/lib/api/v2-services";
import { serviceWriteProblem } from "@/lib/screens/services/service-writes";
import { DestroyServiceDialog } from "./destroy-service-dialog";

export interface DeletedServiceActionsProps {
  service: Pick<Service, "id" | "name">;
}

/**
 * A deleted service's two buttons. Restore acts at once: it takes nothing
 * away. Delete forever is a second, separate button that asks first. A
 * refused restore says why under the buttons. Side by side once the table
 * they sit in (its `@container`) has the room, else one above the other.
 */
export const DeletedServiceActions = ({
  service,
}: DeletedServiceActionsProps) => {
  const restoreService = useRestoreService();
  const [destroyOpen, setDestroyOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const problem = restoreService.isError
    ? serviceWriteProblem(restoreService.error, "restore")
    : null;

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-col items-end gap-2 @md:flex-row @md:items-center">
        <Button
          variant="outline"
          size="sm"
          disabled={restoreService.isPending}
          aria-label={`Restore ${service.name}`}
          onClick={() => {
            if (!restoreService.isPending) restoreService.mutate(service.id);
          }}
        >
          {restoreService.isPending ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <RotateCcw aria-hidden="true" />
          )}
          {restoreService.isPending ? "Restoring…" : "Restore"}
        </Button>
        <Button
          ref={opener}
          variant="ghost"
          size="sm"
          className="text-destructive hover:text-destructive"
          disabled={restoreService.isPending}
          aria-label={`Delete ${service.name} forever`}
          onClick={() => setDestroyOpen(true)}
        >
          <Trash2 aria-hidden="true" />
          Delete forever
        </Button>
      </div>
      {problem ? (
        <p
          role="alert"
          className="text-destructive max-w-xs text-right text-xs"
        >
          {problem.message}
          {problem.requestId ? (
            <span className="mt-1 block">
              Request id: <span className="font-mono">{problem.requestId}</span>
            </span>
          ) : null}
        </p>
      ) : null}
      <DestroyServiceDialog
        service={service}
        open={destroyOpen}
        onOpenChange={setDestroyOpen}
        onCloseAutoFocus={(event) => {
          // The row is gone after a destroy: then focus goes where it may.
          if (!opener.current?.isConnected) return;
          event.preventDefault();
          opener.current.focus();
        }}
      />
    </div>
  );
};
