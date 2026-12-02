/**
 * For suites that mock `@onecli/db`: the `agentProfile.findMany` answer that
 * puts every asked agent on a vault profile of its own, `profileOf(agentId)`,
 * linked to the vault the read is fenced to. Since 3.0 an agent with no
 * profile row has no access, so a rule reaches an agent only through its
 * profile: fixtures name `profileOf(agentId)` where they once named the
 * agent.
 */
export const profileOf = (agentId: string): string => `profile:${agentId}`;

interface ProfileRead {
  where?: {
    agentId?: string | { in?: string[] };
    agent?: { workspaceId?: string };
  };
}

export const vaultProfileRows =
  (organizationId: string, defaultWorkspaceId: string) => (args: unknown) => {
    const where = (args as ProfileRead | undefined)?.where ?? {};
    const ids =
      typeof where.agentId === "string"
        ? [where.agentId]
        : (where.agentId?.in ?? []);
    const vaultId = where.agent?.workspaceId ?? defaultWorkspaceId;
    return ids.map((agentId) => ({
      agentId,
      organizationId,
      profileId: profileOf(agentId),
      profile: {
        id: profileOf(agentId),
        organizationId,
        vault: { vaultId, organizationId },
      },
    }));
  };
