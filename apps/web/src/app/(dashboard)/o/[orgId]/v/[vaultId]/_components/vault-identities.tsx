"use client";

import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { PageHeader } from "@dashboard/page-header";
import type { Vault } from "@/lib/api/v2-vaults";
import { vaultPath } from "@/lib/navigation";
import { IDENTITIES_INTRO } from "@/lib/screens/identities/identity-words";
import { NewIdentityDialog } from "@/lib/screens/identities/new-identity-dialog";
import { VaultComputers } from "./vault-computers";
import { VaultIdentityList } from "./vault-identity-list";

export interface VaultIdentitiesProps {
  orgId: string;
  vault: Pick<Vault, "id" | "canManage">;
}

/** Where the page's two lists are: each has its own page in the URL. */
interface Place {
  /** `?cursor=`: the page of the vault's identities. */
  identities: string | null;
  /** `?computers=`: the page of the computers under them. */
  computers: string | null;
}

/**
 * The Identities page of a vault that has answered: the identities made
 * for it, with New identity for whoever manages the vault, then the
 * computers of the people who can use it.
 */
export const VaultIdentities = ({ orgId, vault }: VaultIdentitiesProps) => {
  const params = useSearchParams();
  const place: Place = {
    identities: params.get("cursor") || null,
    computers: params.get("computers") || null,
  };
  const hrefOf = (next: Place): string => {
    const query = new URLSearchParams();
    if (next.identities) query.set("cursor", next.identities);
    if (next.computers) query.set("computers", next.computers);
    const qs = query.toString();
    const base = vaultPath(orgId, vault.id, "identities");
    return qs ? `${base}?${qs}` : base;
  };

  // One dialog for the page, whichever button opened it: the header's, or
  // the empty list's. The keyboard goes back to the one on the page.
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const newIdentity = vault.canManage ? (
    <Button
      ref={(node) => {
        if (node) button.current = node;
      }}
      variant="brand"
      onClick={() => setOpen(true)}
    >
      <Plus aria-hidden="true" />
      New identity
    </Button>
  ) : null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Identities"
        description={IDENTITIES_INTRO}
        action={newIdentity}
      />
      <VaultIdentityList
        orgId={orgId}
        vaultId={vault.id}
        cursor={place.identities}
        hrefOf={(cursor) => hrefOf({ ...place, identities: cursor })}
        canManage={vault.canManage}
        onNewIdentity={() => setOpen(true)}
      />
      <VaultComputers
        vaultId={vault.id}
        cursor={place.computers}
        hrefOf={(cursor) => hrefOf({ ...place, computers: cursor })}
      />
      {vault.canManage ? (
        <NewIdentityDialog
          orgId={orgId}
          vaultId={vault.id}
          open={open}
          onOpenChange={setOpen}
          onCloseAutoFocus={(event) => {
            if (!button.current?.isConnected) return;
            event.preventDefault();
            button.current.focus();
          }}
        />
      ) : null}
    </div>
  );
};
