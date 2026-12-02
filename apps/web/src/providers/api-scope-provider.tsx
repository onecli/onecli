"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import {
  apiScopeOf,
  commitApiScope,
  NO_SCOPE,
  type ApiScope,
} from "@/lib/api/api-scope";

const ApiScopeContext = createContext<ApiScope>(NO_SCOPE);

/**
 * The organization of the page React is drawing, read from the router's
 * pathname, for every query key below (`useQueryKeys`).
 *
 * Never `window.location` for a key: Next writes the new address only once
 * a navigation commits, so a component drawn for organization B (the
 * sidebar, which outlives the page) would otherwise still read A's address
 * and show A's cached answer, with nothing to draw it again.
 *
 * Once a page commits, its scope is also what the API client sends
 * (`committedApiScope`), so a request always names the organization of the
 * key its answer is stored under.
 */
export const ApiScopeProvider = ({ children }: { children: ReactNode }) => {
  const { organizationId, workspaceId } = apiScopeOf(usePathname());
  const scope = useMemo<ApiScope>(
    () => ({ organizationId, workspaceId }),
    [organizationId, workspaceId],
  );
  // A layout effect: it runs before any query of the new page subscribes
  // and fetches (those are passive effects).
  useLayoutEffect(() => {
    commitApiScope(scope);
    return () => commitApiScope(null);
  }, [scope]);
  return (
    <ApiScopeContext.Provider value={scope}>
      {children}
    </ApiScopeContext.Provider>
  );
};

/** The scope of the page being drawn. Outside the provider: none. */
export const useApiScope = (): ApiScope => useContext(ApiScopeContext);
