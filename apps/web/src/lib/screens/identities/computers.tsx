"use client";

import { useRef, useState } from "react";
import type { Identity } from "@/lib/api/v2-identities";
import { ComputersTable } from "./computers-table";
import { DeleteIdentityDialog } from "./delete-identity-dialog";
import { PauseIdentityDialog } from "./pause-identity-dialog";

export interface ComputersProps {
  /** The rows. `undefined` while the first answer is on its way. */
  computers: Identity[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** Whether each row names its person. */
  showOwner: boolean;
}

type Acting = { what: "pause" | "remove"; computer: Identity } | null;

/**
 * A list of computers with what a person may do to one: Pause, Turn on
 * and Remove, on the rows the API lets them change. The same in a vault's
 * Identities and in the person's own Settings.
 */
export const Computers = ({ computers, stale, showOwner }: ComputersProps) => {
  // The rows are judged against the time the list was opened.
  const [now] = useState(() => Date.now());
  // The computer a dialog is about stays while the dialog fades out.
  const [acting, setActing] = useState<Acting>(null);
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const act =
    (what: NonNullable<Acting>["what"]) =>
    (computer: Identity, from: HTMLElement | null) => {
      opener.current = from;
      setActing({ what, computer });
      setOpen(true);
    };
  // The row is gone once its computer was removed: nothing to go back to.
  const returnFocus = (event: Event) => {
    if (!opener.current?.isConnected) return;
    event.preventDefault();
    opener.current.focus();
  };

  return (
    <>
      <ComputersTable
        computers={computers}
        stale={stale}
        showOwner={showOwner}
        now={now}
        onPause={act("pause")}
        onRemove={act("remove")}
      />
      <PauseIdentityDialog
        identity={acting?.what === "pause" ? acting.computer : null}
        open={open && acting?.what === "pause"}
        onOpenChange={setOpen}
        onCloseAutoFocus={returnFocus}
      />
      <DeleteIdentityDialog
        identity={acting?.what === "remove" ? acting.computer : null}
        open={open && acting?.what === "remove"}
        onOpenChange={setOpen}
        onCloseAutoFocus={returnFocus}
      />
    </>
  );
};
