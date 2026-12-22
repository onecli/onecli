"use client";

import { useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import type { Vault } from "@/lib/api/v2-vaults";
import { TabsAction } from "@/lib/components/tabs-action";
import { giveFocusBack } from "@/lib/focus-back";
import { accessPath } from "@/lib/navigation";
import { MACHINES_INTRO } from "@/lib/screens/machines/machine-words";
import { NewMachineDialog } from "@/lib/screens/machines/new-machine-dialog";
import { VaultMachineList } from "./vault-machine-list";

export interface VaultMachinesProps {
  orgId: string;
  vault: Pick<Vault, "id" | "canManage">;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
}

/**
 * The Machines tab of a vault's Access page: the machine identities made
 * for the vault, with New machine, at the end of the tabs' line, for
 * whoever manages it.
 */
export const VaultMachines = ({ orgId, vault, cursor }: VaultMachinesProps) => {
  const hrefOf = (next: string | null): string => {
    const base = accessPath(orgId, vault.id, "machines");
    return next ? `${base}&cursor=${encodeURIComponent(next)}` : base;
  };

  // One dialog for the tab, whichever button opened it: the tab's, or the
  // empty list's. The keyboard goes back to the one on the page.
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);

  return (
    <div className="flex flex-col gap-4">
      <p className="text-muted-foreground max-w-prose text-sm">
        {MACHINES_INTRO}
      </p>
      {vault.canManage ? (
        <TabsAction alone="flex justify-end">
          <Button
            ref={(node) => {
              if (node) button.current = node;
            }}
            variant="brand"
            onClick={() => setOpen(true)}
          >
            <Plus aria-hidden="true" />
            New machine
          </Button>
        </TabsAction>
      ) : null}
      <VaultMachineList
        orgId={orgId}
        vaultId={vault.id}
        cursor={cursor}
        hrefOf={hrefOf}
        canManage={vault.canManage}
        onNewMachine={() => setOpen(true)}
      />
      {vault.canManage ? (
        <NewMachineDialog
          orgId={orgId}
          vaultId={vault.id}
          open={open}
          onOpenChange={setOpen}
          onCloseAutoFocus={(event) => giveFocusBack(event, button.current)}
        />
      ) : null}
    </div>
  );
};
