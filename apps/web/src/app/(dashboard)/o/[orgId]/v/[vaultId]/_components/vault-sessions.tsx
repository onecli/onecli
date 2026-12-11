"use client";

import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { PageHeader } from "@dashboard/page-header";
import type { Vault } from "@/lib/api/v2-vaults";
import { vaultPath } from "@/lib/navigation";
import { NewSessionDialog } from "@/lib/screens/sessions/new-session-dialog";
import { SessionList } from "@/lib/screens/sessions/session-list";
import { sessionPlaceFrom } from "@/lib/screens/sessions/session-words";

export const VaultSessions = ({
  orgId,
  vault,
}: {
  orgId: string;
  vault: Vault;
}) => {
  const params = useSearchParams();
  // One dialog for the page, whichever button opened it: the toolbar's
  // button goes when the list turns out empty, and the empty block's goes
  // when a session starts. The dialog must outlive both.
  const [open, setOpen] = useState(false);
  // The button on the page now. The list draws it again when its rows
  // change (a session has just started), so the one that opened the
  // dialog may be gone when it closes: the keyboard goes to this one.
  const button = useRef<HTMLButtonElement | null>(null);
  // An element for each place the list may draw it, so the two never
  // share one: whichever is on the page records itself as the button.
  const newSession = () => (
    <Button
      ref={(node) => {
        if (node) button.current = node;
      }}
      onClick={() => setOpen(true)}
    >
      <Plus aria-hidden="true" />
      New agent session
    </Button>
  );
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Agent sessions" />
      <SessionList
        orgId={orgId}
        vaultId={vault.id}
        place={sessionPlaceFrom(params)}
        hrefOf={(place) =>
          vaultPath(orgId, vault.id, "sessions", {
            status: place.state === "ended" ? "ended" : null,
            q: place.q,
            cursor: place.cursor,
          })
        }
        start={newSession()}
        toolbarEnd={newSession()}
      />
      <NewSessionDialog
        orgId={orgId}
        vault={{ id: vault.id, name: vault.name }}
        open={open}
        onOpenChange={setOpen}
        onCloseAutoFocus={(event) => {
          if (!button.current) return;
          event.preventDefault();
          button.current.focus();
        }}
      />
    </div>
  );
};
