"use client";

import { useState } from "react";
import { Button } from "@onecli/ui/components/button";
import {
  useApproveSignup,
  useDenySignup,
  useSignupPersonalVault,
  useSignupVaults,
} from "@/hooks/use-agent-signup";
import type { Me } from "@/lib/api/me";
import {
  SIGNUP_VAULTS_LIMIT,
  refusalText,
  type AgentSignup,
} from "@/lib/api/v2-agent-signups";
import { ChoiceList } from "./choice-list";
import { PhishingWarning } from "./phishing-warning";

export type SignupDecision =
  | { kind: "approved"; vaultName: string }
  | { kind: "denied" };

export interface DecideFormProps {
  signup: AgentSignup;
  userCode: string;
  organizations: Me["organizations"];
  organizationId: string;
  onOrganizationChange: (organizationId: string) => void;
  onDecided: (decision: SignupDecision) => void;
}

const itemsLine = (count: number): string =>
  count === 1
    ? "This agent will be able to use 1 item."
    : `This agent will be able to use ${String(count)} items.`;

/**
 * The second step: which agent asked, the vault to connect it to, what it
 * will be able to use, and approve or deny. The person's personal vault is
 * picked for them and listed first. Without one, a vault is picked only
 * when they can use exactly one.
 */
export const DecideForm = ({
  signup,
  userCode,
  organizations,
  organizationId,
  onOrganizationChange,
  onDecided,
}: DecideFormProps) => {
  const [picked, setPicked] = useState<string | null>(null);
  const vaults = useSignupVaults(organizationId);
  const personal = useSignupPersonalVault(organizationId);
  const approve = useApproveSignup();
  const deny = useDenySignup();

  const own = personal.data ?? null;
  // The personal vault first, whether or not it is in the first page.
  const list = own
    ? [own, ...(vaults.data?.data ?? []).filter((v) => v.id !== own.id)]
    : (vaults.data?.data ?? []);
  const more = vaults.data ? vaults.data.nextCursor !== null : false;
  const only = list.length === 1 && !more ? list[0] : undefined;
  const preset = own ?? only;
  const vault = list.find((v) => v.id === (picked ?? preset?.id));
  const busy = approve.isPending || deny.isPending;
  const refused = approve.isError
    ? approve.error
    : deny.isError
      ? deny.error
      : null;

  const changeOrganization = (next: string) => {
    setPicked(null);
    approve.reset();
    onOrganizationChange(next);
  };

  return (
    <div className="flex flex-col gap-5">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
        <dt className="text-muted-foreground">Agent</dt>
        <dd className="font-medium">
          {signup.name ?? "No name yet (one will be picked)"}
        </dd>
        <dt className="text-muted-foreground">Runs on</dt>
        <dd>{signup.runtime}</dd>
      </dl>

      {organizations.length > 1 ? (
        <ChoiceList
          label="Organization"
          choices={organizations.map((o) => ({ id: o.id, label: o.name }))}
          value={organizationId}
          onChange={changeOrganization}
          disabled={busy}
        />
      ) : null}

      {vaults.isPending || personal.isPending ? (
        // Both, so the vault picked for the person does not change under
        // them when the personal one arrives second.
        <p className="text-sm text-muted-foreground">Loading your vaults…</p>
      ) : vaults.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {refusalText(vaults.error)}
        </p>
      ) : list.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          You have no vault to connect an agent to here. Make one first, then
          ask the agent to start again.
        </p>
      ) : (
        <ChoiceList
          label="Connect it to this vault"
          choices={list.map((v) => ({ id: v.id, label: v.name }))}
          value={vault?.id ?? ""}
          onChange={setPicked}
          disabled={busy}
        />
      )}
      {more ? (
        <p className="text-sm text-muted-foreground">
          Showing your first {SIGNUP_VAULTS_LIMIT} vaults.
        </p>
      ) : null}

      {vault ? <p className="text-sm">{itemsLine(vault.itemCount)}</p> : null}

      <PhishingWarning />

      {refused ? (
        <p role="alert" className="text-sm text-destructive">
          {refusalText(refused)}
        </p>
      ) : null}

      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
        <Button
          variant="outline"
          className="max-sm:h-11"
          loading={deny.isPending}
          disabled={busy}
          onClick={() =>
            deny.mutate(
              { id: signup.id, userCode, organizationId },
              { onSuccess: () => onDecided({ kind: "denied" }) },
            )
          }
        >
          {deny.isPending ? "Denying…" : "Deny"}
        </Button>
        <Button
          className="max-sm:h-11"
          loading={approve.isPending}
          disabled={!vault || busy}
          onClick={() => {
            if (!vault) return;
            approve.mutate(
              { id: signup.id, userCode, vaultId: vault.id, organizationId },
              {
                onSuccess: () =>
                  onDecided({ kind: "approved", vaultName: vault.name }),
              },
            );
          }}
        >
          {approve.isPending ? "Approving…" : "Approve"}
        </Button>
      </div>
    </div>
  );
};
