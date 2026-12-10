import { orgHomePath, shortVaultPath, vaultPath } from "@/lib/navigation";

/**
 * The page a vault or an org opens on. Both are plain addresses: the page
 * itself asks `/v2` and turns a non-member away, so there is nothing to
 * look up first. Async so the callers that await it keep their shape.
 *
 * With the vault's organization known, the address is the vault's own page,
 * which draws at once. Without it, the short link, which finds the
 * organization and forwards.
 */
export const vaultLanding = (
  vaultId: string,
  orgId?: string,
): Promise<string> =>
  Promise.resolve(orgId ? vaultPath(orgId, vaultId) : shortVaultPath(vaultId));

export const orgLanding = (orgId: string): Promise<string> =>
  Promise.resolve(orgHomePath(orgId));
