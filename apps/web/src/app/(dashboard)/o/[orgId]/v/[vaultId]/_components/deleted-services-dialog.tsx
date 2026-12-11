"use client";

import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import { useDeletedServices } from "@/hooks/use-services";
import { RESTORE_DAYS } from "@/lib/screens/services/service-words";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { DeletedServicesTable } from "./deleted-services-table";

export interface DeletedServicesDialogProps {
  vault: { id: string; name: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Recently deleted: a vault's deleted services, the last deleted first, each
 * with Restore and Delete forever. A dialog over the vault, opened from its
 * menu, not a tab: it is a place to fix a mistake, not a part of the vault
 * you work in. The list asks for nothing until the dialog opens; "Show
 * more" adds the next page under the rows already there.
 */
export const DeletedServicesDialog = ({
  vault,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: DeletedServicesDialogProps) => {
  const deleted = useDeletedServices(vault.id, { enabled: open });
  const rows = deleted.data?.pages.flatMap((page) => page.data);

  const body = () => {
    if (deleted.isError)
      return (
        <ScreenError
          title="Could not load this vault's deleted services"
          requestId={requestIdOf(deleted.error)}
          onRetry={() => void deleted.refetch()}
          retrying={deleted.isFetching}
        />
      );
    if (rows?.length === 0)
      return (
        <Empty className="rounded-lg border">
          <EmptyHeader>
            <EmptyTitle>Nothing deleted</EmptyTitle>
            <EmptyDescription>
              A service deleted from this vault stays here for {RESTORE_DAYS}{" "}
              days, and can be restored until then.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    return (
      <div className="flex flex-col items-center gap-4">
        <div className="w-full">
          <DeletedServicesTable services={rows} />
        </div>
        {deleted.hasNextPage ? (
          <Button
            variant="outline"
            loading={deleted.isFetchingNextPage}
            onClick={() => void deleted.fetchNextPage()}
          >
            {deleted.isFetchingNextPage ? "Loading more…" : "Show more"}
          </Button>
        ) : null}
      </div>
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex flex-col sm:max-w-3xl"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Recently deleted</DialogTitle>
          <DialogDescription className="break-words">
            Deleted from {vault.name}. Agent sessions cannot use these services.
            Each can be restored, with the permissions it had, until it is
            deleted forever {RESTORE_DAYS} days after it was deleted.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>{body()}</DialogBody>
      </DialogContent>
    </Dialog>
  );
};
