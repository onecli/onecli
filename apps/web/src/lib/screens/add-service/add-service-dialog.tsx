"use client";

import { useState } from "react";
import { Dialog, DialogContent } from "@onecli/ui/components/dialog";
import { useSignedInAgain } from "@/hooks/use-services";
import type { PickedVault } from "@/lib/screens/services/vault-picker";
import { AddServiceBody } from "./add-service-body";
import {
  ADD_SERVICE_DIALOG_CLASS,
  keepEscapeForLine,
} from "./add-service-dialog-shell";
import type { AddServiceStart } from "./add-service-words";
import type { OwnAppLink } from "./own-app-links";
import { useConnectAnswers } from "./use-connect-answers";

export interface AddServiceDialogProps {
  /** The vault the dialog starts on: the one the person is looking at. */
  vault: PickedVault;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: put the keyboard back where it was. */
  onCloseAutoFocus?: (event: Event) => void;
  /**
   * The settings page of an app's OAuth app, for a person who may see it.
   * Left out, the dialog links to no settings and reads nothing for it.
   */
  ownAppLink?: (appId: string) => OwnAppLink | null;
  /** What a link asked for: the dialog's first opening starts on it. */
  start?: AddServiceStart;
}

/**
 * "Add to [vault]": connect an app, or add an API key or an LLM key. The
 * vault can be changed in the title. An added service closes the dialog with a
 * toast that names its vault.
 */
export const AddServiceDialog = ({
  vault,
  open,
  onOpenChange,
  onCloseAutoFocus,
  ownAppLink,
  start,
}: AddServiceDialogProps) => {
  const [busy, setBusy] = useState(false);
  useConnectAnswers(open, useSignedInAgain());
  const change = (next: boolean) => {
    // A call that is running finishes first: its answer is shown here.
    if (!next && busy) return;
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        className={ADD_SERVICE_DIALOG_CLASS}
        // The title and the tabs say what this is: no description.
        aria-describedby={undefined}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={keepEscapeForLine}
      >
        <AddServiceBody
          vault={vault}
          close={() => change(false)}
          done={() => {
            setBusy(false);
            onOpenChange(false);
          }}
          onBusy={setBusy}
          ownAppLink={ownAppLink}
          start={start}
        />
      </DialogContent>
    </Dialog>
  );
};
