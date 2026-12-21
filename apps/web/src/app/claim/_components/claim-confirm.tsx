"use client";

import { useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useCatalogApps, useVaultPick } from "@/hooks/use-vault-pick";
import { useMe } from "@/hooks/use-me";
import { useClaimSignup } from "@/hooks/use-signup-claim";
import { useWrongCodeLock } from "@/hooks/use-wrong-code-lock";
import { refusalText } from "@/lib/api/v2-client";
import { isBoundElsewhere } from "@/lib/api/v2-signups";
import type {
  ClaimProof,
  ClaimedAs,
  ClaimedSignup,
  SignupClaim,
} from "@/lib/api/v2-signups";
import { PickField } from "@/lib/components/pick-field";
import { ClaimAdvanced } from "./claim-advanced";
import { ClaimAsked } from "./claim-asked";
import { ClaimManageSwitch } from "./claim-manage-switch";
import { ClaimSignedInAs } from "./claim-signed-in-as";
import { ClaimUses } from "./claim-uses";
import { ClaimVaultField } from "./claim-vault-field";
import {
  NEW_VAULT,
  claimVaultOf,
  claimableVaults,
  vaultPick,
} from "./claim-vaults";
import {
  agentLabel,
  boundElsewhere,
  newVaultLabel,
  runsOnLine,
} from "./claim-words";

export interface ClaimConfirmProps {
  signup: SignupClaim;
  /** What proves the claim: the link's token, or the code the person
   *  typed. It goes in the body of the claim and nothing else. */
  proof: ClaimProof;
  onClaimed: (claimed: ClaimedSignup) => void;
}

/**
 * The step of a signed-in person, one card: the code and the folded
 * details, one line of what the agent becomes, then the organization (when
 * they have several), the vault, the logos of what it will use there, and
 * for a device the one switch, whether it may manage OneCLI as them.
 *
 * The agent said whose computer it runs on: its own makes a machine of the
 * vault, the person's one of their devices. The Advanced fold switches it,
 * and names a machine. A machine goes only into a vault the person
 * manages. The field starts on the oldest vault the person made, and a
 * new vault named after the agent is always offered.
 */
export const ClaimConfirm = ({
  signup,
  proof,
  onClaimed,
}: ClaimConfirmProps) => {
  const me = useMe();
  const [pickedOrganization, setPickedOrganization] = useState<string | null>(
    null,
  );
  const [pickedVault, setPickedVault] = useState<string | null>(null);
  const [as, setAs] = useState<ClaimedAs>(
    signup.computer === "agent" ? "machine" : "device",
  );
  const [name, setName] = useState(signup.name ?? "");
  const [manage, setManage] = useState(true);

  const organizations = me.data?.organizations ?? [];
  // The one picked here, else the one the sign-in names, else the first.
  const organizationId =
    pickedOrganization ?? me.data?.activeOrganizationId ?? organizations[0]?.id;
  const vaults = useVaultPick(organizationId);
  const apps = useCatalogApps(organizationId);
  const claim = useClaimSignup();
  // Too many wrong codes: the API says how long to wait.
  const { locked, lockFrom } = useWrongCodeLock();

  const agent = agentLabel(signup);
  const offered = claimableVaults(vaults.data?.vaults ?? [], as);
  const pick = vaultPick(
    offered,
    pickedVault,
    claimableVaults(vaults.data?.firstPageVaults ?? [], as),
  );
  const busy = claim.isPending || locked;

  const submit = () => {
    if (busy || organizationId === undefined || !vaults.isSuccess) return;
    const machineName = name.trim();
    claim.mutate(
      {
        id: signup.id,
        proof,
        choice:
          as === "machine"
            ? {
                as,
                vault: claimVaultOf(pick),
                ...(machineName ? { name: machineName } : {}),
              }
            : {
                as,
                vault: claimVaultOf(pick),
                manage: manage && !signup.useOnly,
              },
        organizationId,
      },
      { onSuccess: onClaimed, onError: lockFrom },
    );
  };

  return (
    <form
      noValidate
      className="flex min-w-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <ClaimAsked signup={signup} apps={apps.data} typed={"code" in proof} />

      <div className="flex min-w-0 flex-col gap-5 p-5">
        {me.isPending ? (
          <div
            aria-busy="true"
            className="flex items-center justify-between gap-4"
          >
            <span className="sr-only">Loading your organizations</span>
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-9 w-56" />
          </div>
        ) : me.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {refusalText(me.error)}
          </p>
        ) : organizationId === undefined ? (
          <p role="alert" className="text-sm text-destructive">
            Join an organization first. The agent works in a vault of one.
          </p>
        ) : (
          <>
            <p className="text-sm font-medium wrap-anywhere" translate="no">
              {runsOnLine(agent, as)}
            </p>
            {organizations.length > 1 ? (
              <PickField
                label="Organization"
                choices={organizations.map((o) => ({
                  id: o.id,
                  label: o.name,
                }))}
                value={organizationId}
                onChange={(next) => {
                  setPickedOrganization(next);
                  setPickedVault(null);
                  claim.reset();
                }}
                disabled={busy}
              />
            ) : null}
            <ClaimVaultField
              vaults={vaults}
              offered={offered}
              value={pick}
              onChange={(next) => {
                setPickedVault(next);
                claim.reset();
              }}
              newLabel={newVaultLabel(signup)}
              disabled={busy}
            />
            <ClaimUses
              agent={agent}
              organizationId={organizationId}
              vaultId={pick === NEW_VAULT ? undefined : pick}
            />
            {as === "device" ? (
              <ClaimManageSwitch
                checked={manage}
                onCheckedChange={setManage}
                useOnly={signup.useOnly}
                disabled={busy}
              />
            ) : null}
            <ClaimAdvanced
              as={as}
              onAsChange={(next) => {
                setAs(next);
                claim.reset();
              }}
              name={name}
              onNameChange={setName}
              disabled={busy}
            />
          </>
        )}

        {claim.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {signup.email && isBoundElsewhere(claim.error)
              ? boundElsewhere(signup.email)
              : refusalText(claim.error)}
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-3 border-t bg-muted/40 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <ClaimSignedInAs />
        <Button
          type="submit"
          variant="brand"
          className="max-sm:h-11 sm:ms-auto sm:shrink-0"
          loading={claim.isPending}
          disabled={busy || organizationId === undefined || !vaults.isSuccess}
        >
          {claim.isPending ? "Approving…" : "Approve this agent"}
        </Button>
      </div>
    </form>
  );
};
