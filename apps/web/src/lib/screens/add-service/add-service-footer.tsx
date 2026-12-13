"use client";

import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { HelpLink } from "@private/help";
import type { AddServiceProblem } from "./add-service-words";

export interface AddServiceFooterProps {
  pending: boolean;
  /** Why the last try was refused. */
  problem: AddServiceProblem | null;
  onCancel: () => void;
  /** The words of the button that leaves: "Cancel", or "Close" where the
   *  tab's lines add for themselves and there is nothing to cancel. */
  cancelLabel?: string;
  /**
   * The button that goes on. Unset: "Add service", the submit of the form the
   * footer ends. `null`: none, for a tab whose lines add for themselves.
   */
  action?: React.ReactNode;
}

/**
 * The foot of every Add service tab: the last refusal, then "Need help?" at the
 * left and Cancel with the tab's own action at the right.
 */
export const AddServiceFooter = ({
  pending,
  problem,
  onCancel,
  cancelLabel = "Cancel",
  action,
}: AddServiceFooterProps) => (
  <>
    {problem ? (
      <p role="alert" className="text-destructive text-sm">
        {problem.message}
        <RequestIdLine requestId={problem.requestId} />
      </p>
    ) : null}
    <DialogFooter className="mt-auto pt-6 sm:justify-between">
      <HelpLink className="self-center" />
      <div className="flex flex-col-reverse gap-2 sm:flex-row">
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={onCancel}
        >
          {cancelLabel}
        </Button>
        {action === undefined ? (
          <Button type="submit" variant="brand" loading={pending}>
            {pending ? "Adding…" : "Add service"}
          </Button>
        ) : (
          action
        )}
      </div>
    </DialogFooter>
  </>
);
