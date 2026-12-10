"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useVault } from "@/hooks/use-vaults";
import { lastVaultKey } from "@/lib/last-vault";
import { screensOrgId, screensVaultId } from "@/lib/navigation";
import { V2ApiError } from "@/lib/api/v2-client";
import { isNotYours } from "@/lib/screens/refusals";

/**
 * The vault the shell is about: the one the URL names, else the one the
 * person last opened in this organization, in this browser. Null when
 * neither is known (a first visit that landed on an organization page).
 *
 * The remembered one is checked before anything links to it: a vault that
 * was deleted, or that this person cannot use (a browser someone else
 * used), is forgotten, and the shell then names no vault, so its links go
 * to the organization's home and never to a page that is Not found.
 *
 * An organization that refuses the person altogether (401: a suspended
 * member) names no vault either, for as long as it refuses. That one is
 * not forgotten: it is theirs again when they are restored.
 */
export const useOpenVaultId = (orgId: string): string | null => {
  const pathname = usePathname();
  const [last, store] = useLocalStorage(lastVaultKey(orgId));
  const onOrg = screensOrgId(pathname) === orgId;
  const named = onOrg ? screensVaultId(pathname) : null;
  // The vault the address names is its own page's to answer for
  // (`RememberVault`). A page that names no organization (`/account`)
  // reads nothing: the API client would send no organization there.
  const check = onOrg && named === null && last !== null;
  const remembered = useVault(last ?? "", { enabled: check });
  const gone = check && isNotYours(remembered.error);
  const shutOut =
    check &&
    remembered.error instanceof V2ApiError &&
    remembered.error.status === 401;
  useEffect(() => {
    if (gone) store(null);
  }, [gone, store]);
  return named ?? (gone || shutOut ? null : last);
};
