"use client";

import { useMemo } from "react";
import { queryKeysFor, type QueryKeys } from "@/lib/api/keys";
import { useApiScope } from "@/providers/api-scope-provider";

/**
 * The query keys of the page being drawn: scoped by the organization its
 * route names (`ApiScopeProvider`). Every hook builds its keys from these,
 * at render and in its callbacks, so a write started in one organization
 * refreshes that organization's answers even if it lands after a switch.
 *
 * `organizationId`: an organization the page's address does not name, read
 * by name (the page that approves a chat app reads the vault's own). The
 * keys are the ones that organization's own pages use, so a write made
 * there asks the read again.
 */
export const useQueryKeys = (organizationId?: string): QueryKeys => {
  const page = useApiScope();
  return useMemo(
    () =>
      queryKeysFor(organizationId === undefined ? page : { organizationId }),
    [page, organizationId],
  );
};
