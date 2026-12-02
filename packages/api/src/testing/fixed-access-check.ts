import type { AccessCheck } from "../providers/access-check";
import type { OrgRole } from "../providers";

/**
 * An access check for tests that answers the same standing for everyone,
 * lets a person with any standing use every vault, and shows an admin or
 * owner the details of the organization's rules. `null`: nobody has
 * standing, so every gate refuses. Its vault lists and management follow
 * from standing alone (`vaultAnswersByStanding`).
 */
export const fixedAccessCheck = (role: OrgRole | null): AccessCheck => ({
  roleOf: async () => role,
  canUseVault: async () => role !== null,
  anotherOwnerOf: async () => null,
  seesOrgRules: async () => role === "owner" || role === "admin",
});
