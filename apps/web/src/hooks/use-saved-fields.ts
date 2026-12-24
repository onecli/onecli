"use client";

import { useQuery } from "@tanstack/react-query";
import type { ConnectFormField } from "@onecli/api/apps/types";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { readSavedFields } from "@/lib/api/connect-prefill";
import type { SavedFieldsScope } from "@/lib/api/connect-prefill";

export interface UseSavedFieldsOptions {
  /** The connection being connected again. Absent: a new one, nothing asked. */
  connectionId: string | undefined;
  /** The vault the connection is in, as the window was told. */
  vaultId: string | undefined;
  /** The organization, for a connection that is the organization's own. */
  orgId: string | undefined;
  fields: ConnectFormField[];
}

/**
 * What a connection already holds for the fields its form starts from on a
 * reconnect (`readSavedFields`). Asked once, for a form with such a field,
 * and kept only while the form is up: nothing of the popup is cached.
 *
 * The organization wins when the window names one, as it does for the
 * connect itself. With neither named, nothing is asked.
 */
export const useSavedFields = ({
  connectionId,
  vaultId,
  orgId,
  fields,
}: UseSavedFieldsOptions) => {
  const queryKeys = useQueryKeys();
  const scope: SavedFieldsScope | null = orgId
    ? { kind: "organization", organizationId: orgId }
    : vaultId
      ? { kind: "vault", vaultId }
      : null;
  return useQuery<Record<string, string>>({
    queryKey: queryKeys.connectFields.one(
      { vaultId, orgId },
      connectionId ?? "-",
    ),
    queryFn: async ({ signal }) => {
      if (!scope || !connectionId) return {};
      const answer = await readSavedFields({ connectionId, scope, signal });
      // Only a field that asks, and never a secret one, whatever the
      // answer holds: the form takes and reads nothing else.
      return Object.fromEntries(
        fields.flatMap((f) => {
          const value = answer[f.name];
          return f.prefill && !f.secret && value ? [[f.name, value]] : [];
        }),
      );
    },
    enabled:
      !!connectionId &&
      scope !== null &&
      fields.some((f) => f.prefill && !f.secret),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
};
