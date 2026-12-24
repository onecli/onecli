"use client";

import { useLinkedVault } from "@/hooks/use-vault-link";
import type { McpAuthorization } from "@/lib/api/v2-mcp";
import { FieldRowSkeleton } from "@/lib/components/field-row-skeleton";
import { FixedField } from "@/lib/components/fixed-field";
import { AuthorizeCard } from "./authorize-card";
import { VAULT_NOT_YOURS } from "./authorize-words";

export interface AuthorizeOneVaultProps {
  request: McpAuthorization;
  /** The vault the request names: the app connected to its own address. */
  vaultId: string;
}

/**
 * A request for one vault: there is nothing to pick. The vault is found
 * in the person's organizations as a short link finds it, and named. One
 * the person cannot use is not named, and only Deny is offered.
 */
export const AuthorizeOneVault = ({
  request,
  vaultId,
}: AuthorizeOneVaultProps) => {
  const linked = useLinkedVault(vaultId);
  const vault = linked.data ?? null;
  return (
    <AuthorizeCard
      request={request}
      place={
        vault ? { organizationId: vault.orgId, vaultId: vault.vaultId } : null
      }
      finding={linked.isPending}
    >
      {linked.isPending ? (
        <FieldRowSkeleton label="Loading the vault" />
      ) : vault ? (
        <FixedField label="Vault" value={vault.name} />
      ) : (
        <p role="alert" className="text-destructive text-sm">
          {VAULT_NOT_YOURS}
        </p>
      )}
    </AuthorizeCard>
  );
};
