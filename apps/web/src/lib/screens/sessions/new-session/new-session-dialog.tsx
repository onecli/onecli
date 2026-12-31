"use client";

import { useRef, useState } from "react";
import { Dialog, DialogContent } from "@onecli/ui/components/dialog";
import { NewSessionFlow } from "./new-session-flow";
import type { NewSessionVault } from "./new-session-vault";

export interface NewSessionDialogProps {
  orgId: string;
  /** The vault the session is on: the one whose page opened the dialog. */
  vault: NewSessionVault;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * The shell of "New agent session": a dialog, no route. Each opening
 * starts its steps anew, even one while the last is still fading out, so
 * closing it drops everything they hold, a token or an auth key first.
 * While a call is on its way the dialog stays, and once a secret is on
 * screen a click beside the dialog does not throw it away.
 */
export const NewSessionDialog = ({
  orgId,
  vault,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: NewSessionDialogProps) => {
  // Refs, not state: nothing is drawn from them, and the steps keep their
  // own state through a change of either.
  const pending = useRef(false);
  const secretShown = useRef(false);
  // Counted on each opening: the steps' key.
  const [openings, setOpenings] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOpenings((n) => n + 1);
  }

  const close = (next: boolean) => {
    if (pending.current) return;
    if (!next) secretShown.current = false;
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        // Each step says what it is in its own words: no one description
        // fits them all.
        aria-describedby={undefined}
        className="sm:max-w-xl"
        onCloseAutoFocus={onCloseAutoFocus}
        onInteractOutside={(event) => {
          if (secretShown.current) event.preventDefault();
        }}
      >
        <NewSessionFlow
          key={openings}
          orgId={orgId}
          vault={vault}
          onSecretShown={() => {
            secretShown.current = true;
          }}
          onPendingChange={(busy) => {
            pending.current = busy;
          }}
          onDone={() => close(false)}
        />
      </DialogContent>
    </Dialog>
  );
};
