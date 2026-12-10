/**
 * For suites that mock `@onecli/db`: the `accessProfileVault.findFirst`
 * answer that gives the asked vault a profile of its own,
 * `profileOf(vaultId)`, in `organizationId`. A rule reaches an agent session
 * only through its vault's profile, so fixtures name `profileOf(vaultId)`.
 */
export const profileOf = (vaultId: string): string => `profile:${vaultId}`;

interface ProfileLinkRead {
  where?: { vaultId?: string };
}

export const vaultProfileLink =
  (organizationId: string, defaultVaultId: string) => (args: unknown) => {
    const where = (args as ProfileLinkRead | undefined)?.where ?? {};
    const vaultId = where.vaultId ?? defaultVaultId;
    return {
      organizationId,
      vault: { organizationId },
      profile: { id: profileOf(vaultId), organizationId },
    };
  };
