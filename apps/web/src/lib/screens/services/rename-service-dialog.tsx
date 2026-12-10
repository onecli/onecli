"use client";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useRenameService } from "@/hooks/use-services";
import type { Service } from "@/lib/api/v2-services";
import { NameForm } from "@/lib/components/name-form";
import { NAME_MAX } from "@/lib/screens/add-service/add-service-words";
import { serviceWriteProblem } from "./service-writes";

export interface RenameServiceDialogProps {
  service: Pick<Service, "id" | "name" | "kind">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
}

/** The field's own rule, checked before anything is sent. */
const nameProblem = (name: string): string | null => {
  const trimmed = name.trim();
  if (trimmed === "") return "Give the service a name.";
  if (trimmed.length > NAME_MAX)
    return `Use ${NAME_MAX} characters or fewer for the name.`;
  return null;
};

/**
 * "Rename service", from the service's menu. The field starts with the service's
 * name each time the dialog opens (its content is mounted only while
 * open). The same name is no change: nothing is sent.
 */
export const RenameServiceDialog = ({
  service,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: RenameServiceDialogProps) => {
  const rename = useRenameService();

  const close = (next: boolean) => {
    if (rename.isPending) return;
    if (!next) rename.reset();
    onOpenChange(next);
  };

  const submit = (name: string) => {
    if (name === service.name) return close(false);
    rename
      .mutateAsync({ id: service.id, name })
      .then(() => {
        rename.reset();
        onOpenChange(false);
      })
      .catch(() => undefined);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Rename service</DialogTitle>
          <DialogDescription>
            {service.kind === "app"
              ? "Only the name shown here changes. The connection stays as it is."
              : "Only the name changes. Agents keep using the key as before."}
          </DialogDescription>
        </DialogHeader>
        <NameForm
          initialName={service.name}
          nameProblem={nameProblem}
          submitLabel="Save"
          pendingLabel="Saving…"
          submitVariant="brand"
          pending={rename.isPending}
          problem={
            rename.isError ? serviceWriteProblem(rename.error, "rename") : null
          }
          onSubmit={submit}
          onEdit={() => rename.reset()}
          onCancel={() => close(false)}
        />
      </DialogContent>
    </Dialog>
  );
};
