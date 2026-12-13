"use client";

import { useMemo } from "react";
import { queryKeysFor, type QueryKeys } from "@/lib/api/keys";
import { useApiScope } from "@/providers/api-scope-provider";

/**
 * The query keys of the page being drawn: scoped by the organization its
 * route names (`ApiScopeProvider`). Every hook builds its keys from these,
 * at render and in its callbacks, so a write started in one organization
 * refreshes that organization's answers even if it lands after a switch.
 */
export const useQueryKeys = (): QueryKeys => {
  const scope = useApiScope();
  return useMemo(() => queryKeysFor(scope), [scope]);
};
