"use client";

import { useState } from "react";
import { Dialog, DialogContent } from "@onecli/ui/components/dialog";
import type { PickedVault } from "@/lib/screens/items/vault-picker";
import { AddItemBody } from "./add-item-body";
import {
  ADD_ITEM_DIALOG_CLASS,
  keepEscapeForLine,
} from "./add-item-dialog-shell";
import type { OwnAppLink } from "./own-app-links";

export interface AddItemDialogProps {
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
}

/**
 * "Add to [vault]": connect an app, or add an API key or an LLM key. The
 * vault can be changed in the title. An added item closes the dialog with a
 * toast that names its vault.
 */
export const AddItemDialog = ({
  vault,
  open,
  onOpenChange,
  onCloseAutoFocus,
  ownAppLink,
}: AddItemDialogProps) => {
  const [busy, setBusy] = useState(false);
  const change = (next: boolean) => {
    // A call that is running finishes first: its answer is shown here.
    if (!next && busy) return;
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        className={ADD_ITEM_DIALOG_CLASS}
        // The title and the tabs say what this is: no description.
        aria-describedby={undefined}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={keepEscapeForLine}
      >
        <AddItemBody
          vault={vault}
          close={() => change(false)}
          done={() => {
            setBusy(false);
            onOpenChange(false);
          }}
          onBusy={setBusy}
          ownAppLink={ownAppLink}
        />
      </DialogContent>
    </Dialog>
  );
};
