"use client";

import { refusalText } from "@/lib/api/v2-client";
import type { McpAuthorization } from "@/lib/api/v2-mcp";
import { FieldRowSkeleton } from "@/lib/components/field-row-skeleton";
import { PickField } from "@/lib/components/pick-field";
import { useVaultChoice } from "@/lib/connect/use-vault-choice";
import { VaultPickField } from "@/lib/connect/vault-pick-field";
import { AuthorizeCard } from "./authorize-card";
import { NO_ORGANIZATION } from "./authorize-words";

export interface AuthorizeAnyVaultProps {
  request: McpAuthorization;
}

/**
 * A request that names no vault: the person picks one of theirs. The
 * organization only when they have several, then the vault, as the claim
 * page asks for them. A person in no organization has no vault to give,
 * and is offered Deny alone.
 */
export const AuthorizeAnyVault = ({ request }: AuthorizeAnyVaultProps) => {
  const {
    me,
    organizations,
    organizationId,
    chooseOrganization,
    vaults,
    listed,
    vaultId,
    chooseVault,
  } = useVaultChoice();
  return (
    <AuthorizeCard
      request={request}
      place={
        organizationId !== undefined && vaultId !== ""
          ? { organizationId, vaultId }
          : null
      }
      finding={
        me.isPending || (organizationId !== undefined && vaults.isPending)
      }
    >
      {me.isPending ? (
        <FieldRowSkeleton label="Loading your organizations" />
      ) : me.isError ? (
        <p role="alert" className="text-destructive text-sm">
          {refusalText(me.error)}
        </p>
      ) : organizationId === undefined ? (
        <p role="alert" className="text-destructive text-sm">
          {NO_ORGANIZATION}
        </p>
      ) : (
        <>
          {organizations.length > 1 ? (
            <PickField
              label="Organization"
              choices={organizations.map((organization) => ({
                id: organization.id,
                label: organization.name,
              }))}
              value={organizationId}
              onChange={chooseOrganization}
            />
          ) : null}
          <VaultPickField
            vaults={vaults}
            offered={listed}
            value={vaultId}
            onChange={chooseVault}
          />
        </>
      )}
    </AuthorizeCard>
  );
};
