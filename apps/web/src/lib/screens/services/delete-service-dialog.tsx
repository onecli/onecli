"use client";

import type { Service } from "@/lib/api/v2-services";
import { ConfirmWriteDialog } from "./confirm-write-dialog";
import {
  serviceWriteProblem,
  type ServiceWriteProblem,
  type ScreenWrite,
} from "./service-writes";

export interface DeleteServiceDialogProps {
  service: Pick<Service, "id" | "name">;
  /** What the delete takes away, and from whom. */
  warning: string;
  /** The screen's delete, sent the service's id. */
  write: ScreenWrite<string>;
  /** The refusal in words. A vault's service's, unless the screen has its own. */
  problemOf?: (error: unknown) => ServiceWriteProblem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
  /** The service is gone. The dialog has already closed. */
  onDeleted: () => void;
}

const deleteProblem = (error: unknown) => serviceWriteProblem(error, "delete");

const DELETE_ACTION = {
  idle: "Delete service",
  busy: "Deleting…",
  variant: "destructive",
} as const;

/** "Delete service?", with the screen's words for what it takes away. */
export const DeleteServiceDialog = ({
  service,
  warning,
  problemOf = deleteProblem,
  onDeleted,
  ...dialog
}: DeleteServiceDialogProps) => (
  <ConfirmWriteDialog
    {...dialog}
    title={`Delete ${service.name}?`}
    description={warning}
    input={service.id}
    problemOf={problemOf}
    action={DELETE_ACTION}
    onDone={onDeleted}
  />
);
