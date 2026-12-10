/**
 * Where this browser keeps the vault the person last opened in an
 * organization, one per organization. `/o/<orgId>` forwards to it, and the
 * sidebar's vault rows lead to it from a page that names no vault.
 */
export const lastVaultKey = (orgId: string): string =>
  `onecli:last-vault:${orgId}`;
