"use client";

import { useRouter } from "next/navigation";
import { Button } from "@onecli/ui/components/button";
import { useCatalogApps } from "@/hooks/use-vault-pick";
import { refusalText } from "@/lib/api/v2-client";
import { PickField } from "@/lib/components/pick-field";
import { type ConnectAsk, vaultLinkQuery } from "@/lib/dashboard/vault-link";
import { vaultConnectPath } from "@/lib/navigation";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ConnectPending } from "./connect-pending";
import { useVaultChoice } from "./use-vault-choice";

export interface VaultLinkPickProps {
  /** What the link adds. */
  ask: ConnectAsk;
}

/**
 * A connect link whose vault the person cannot find (not in any of their
 * organizations): the smallest pick of where it goes, then the connect.
 * The organization only when they have several, then the vault, starting
 * on the oldest one they made on the first page (a later page adds
 * choices, never a new start). The address it goes to is built from the
 * ids the API listed, never from the link's vault, and leaves out the
 * agent session the link named: a session is of its own vault.
 */
export const VaultLinkPick = ({ ask }: VaultLinkPickProps) => {
  const router = useRouter();
  const {
    me,
    organizations: orgs,
    organizationId: orgId,
    chooseOrganization,
    vaults,
    listed,
    vaultId,
    chooseVault,
  } = useVaultChoice();
  const apps = useCatalogApps(ask.kind === "add_app" ? orgId : undefined);

  if (me.isPending) return <ConnectPending label="Loading your vaults" />;
  if (orgs.length === 0 || orgId === undefined) return <ScreenNotFound />;

  const what =
    ask.kind === "add_host"
      ? `a key for ${ask.host}`
      : (apps.data?.find((app) => app.id === ask.app)?.name ?? "the app");

  return (
    <div className="flex w-full max-w-sm flex-col gap-5 rounded-2xl border bg-card p-6 shadow-lg">
      <h1 className="text-base font-semibold text-balance">
        Where should {what} go?
      </h1>
      {orgs.length > 1 ? (
        <PickField
          label="Organization"
          choices={orgs.map((org) => ({ id: org.id, label: org.name }))}
          value={orgId}
          onChange={chooseOrganization}
        />
      ) : null}
      {vaults.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {refusalText(vaults.error)}
        </p>
      ) : vaults.isPending ? (
        <ConnectPending label="Loading your vaults" />
      ) : listed.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          You have no vault here yet.
        </p>
      ) : (
        <PickField
          label="Vault"
          choices={listed.map((vault) => ({ id: vault.id, label: vault.name }))}
          value={vaultId}
          onChange={chooseVault}
        />
      )}
      <Button
        variant="brand"
        disabled={vaultId === ""}
        onClick={() =>
          router.push(
            vaultConnectPath(
              orgId,
              vaultId,
              vaultLinkQuery({ ...ask, session: null }),
            ),
          )
        }
      >
        Continue
      </Button>
    </div>
  );
};
