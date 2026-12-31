import { db, type Prisma } from "@onecli/db";

// The shared twin of the gateway's connect-time `find_principal_set` CTE,
// kept in lockstep with it: the principals the policy engine matches an
// agent's requests against. Those are the humans the agent inherits from its
// vault's access rows (direct users, plus members of groups granted the
// vault, active organization members only) and every group those humans
// belong to. Presence-only (roles do not matter) and fenced to the
// organization on every arm, so a group or membership of ANOTHER
// organization never leaks in. One resolution covers every agent of the
// vault.
//
// It stays shared on every build: deny rules match against this set, so an
// answer with less in it would let a blocked agent through. Credential
// injection, grants summaries and the reflections all read it. It moves
// only together with the gateway's twin.

export interface PrincipalSet {
  userIds: string[];
  groupIds: string[];
  /**
   * The vault's profile, when the caller asks how an agent session on the
   * vault is matched: see `principalsForVault`. A profile identity matches
   * only this id. Absent for a view that names no vault's sessions.
   */
  profileId?: string;
}

export const resolvePrincipalSet = async (
  workspaceId: string,
  organizationId: string,
): Promise<PrincipalSet> => {
  // WorkspaceAccess rows: direct users + candidate granted groups.
  const accessRows = await db.workspaceAccess.findMany({
    where: { workspaceId },
    select: { userId: true, groupId: true },
  });
  const directUserIds = accessRows.flatMap((r) => (r.userId ? [r.userId] : []));
  const groupCandidates = accessRows.flatMap((r) =>
    r.groupId ? [r.groupId] : [],
  );

  // direct_groups: org-fenced — a granted group must belong to this org.
  const directGroups = groupCandidates.length
    ? (
        await db.group.findMany({
          where: { id: { in: groupCandidates }, organizationId },
          select: { id: true },
        })
      ).map((g) => g.id)
    : [];

  // candidate_users: direct WorkspaceAccess users ∪ members of the direct groups.
  const groupMemberUserIds = directGroups.length
    ? (
        await db.groupMember.findMany({
          where: { groupId: { in: directGroups } },
          select: { userId: true },
        })
      ).map((m) => m.userId)
    : [];
  const candidateUserIds = [
    ...new Set([...directUserIds, ...groupMemberUserIds]),
  ];

  // all_users: only ACTIVE org members contribute — a suspended member is
  // excluded, mirroring the people-gate `user_can_manage_workspace`.
  const userIds = candidateUserIds.length
    ? (
        await db.organizationMember.findMany({
          where: {
            userId: { in: candidateUserIds },
            organizationId,
            status: { not: "suspended" },
          },
          select: { userId: true },
        })
      ).map((m) => m.userId)
    : [];

  // all_groups: the direct grants ∪ every group the inherited users belong to —
  // org-fenced, because a user can belong to OTHER orgs' groups.
  const userGroupIds = userIds.length
    ? (
        await db.groupMember.findMany({
          where: { userId: { in: userIds }, group: { organizationId } },
          select: { groupId: true },
        })
      ).map((m) => m.groupId)
    : [];
  const groupIds = [...new Set([...directGroups, ...userGroupIds])];

  return { userIds, groupIds };
};

/**
 * A profile id no rule can name (profile ids are uuids): what an agent
 * reads as when it has no `access_profile_agents` row, or a broken one.
 * With it the agent matches no user or group either (see
 * `principalsForVault`) and no profile rule, so it reads as having no
 * access, as the gateway refuses it at connect.
 */
export const NO_ACCESS_PROFILE = "";

/**
 * The vault's access profile, as the gateway resolves it for an agent
 * session on the vault: the profile id when the vault's link and its
 * profile are both in the organization, and `NO_ACCESS_PROFILE` when the
 * vault has no link or a broken one. Fenced by organization and vault.
 */
export const vaultProfileOf = async (
  workspaceId: string,
  organizationId: string,
): Promise<string> => {
  const link = await db.accessProfileVault.findFirst({
    where: { vaultId: workspaceId },
    select: {
      organizationId: true,
      vault: { select: { organizationId: true } },
      profile: { select: { id: true, organizationId: true } },
    },
  });
  const ok =
    link !== null &&
    link.organizationId === organizationId &&
    link.vault.organizationId === organizationId &&
    link.profile.organizationId === organizationId;
  return ok ? link.profile.id : NO_ACCESS_PROFILE;
};

/**
 * The principal set as an agent session on the vault is matched: with the
 * vault's profile. The only way the readers build one, so a vault with no
 * profile or a broken one reads the same in each: no users, no groups and
 * a profile nothing names, as the gateway refuses its sessions.
 */
export const principalsForVault = (
  principals: PrincipalSet,
  profileId: string,
): PrincipalSet => {
  if (profileId === NO_ACCESS_PROFILE) {
    return { userIds: [], groupIds: [], profileId: NO_ACCESS_PROFILE };
  }
  return { ...principals, profileId };
};

/**
 * Never outside the vault, the twin of the gateway's connect: an agent
 * draws only from its vault's own secrets and connections and the
 * organization's services shared with the vault. True for every set from
 * `principalsForVault`. False only for a view that names no vault's sessions.
 */
export const vaultOnly = (principals: PrincipalSet): boolean =>
  principals.profileId !== undefined;

/**
 * The credential pool an agent may draw from, as a `where` that fits both
 * the secrets and the connections tables (both carry `workspaceId`,
 * `organizationId` and `scope`): the vault's own rows and, of the
 * organization's, only `linkedIds`, the services of this table shared with
 * the vault (the service link hook's answer). The gateway's fence keeps the
 * same rows. Required, so no caller forgets to ask; an empty list adds
 * nothing.
 */
export const credentialPoolWhere = (
  workspaceId: string,
  organizationId: string,
  linkedIds: readonly string[],
): Prisma.SecretWhereInput & Prisma.AppConnectionWhereInput => ({
  OR: [
    { workspaceId },
    {
      organizationId,
      scope: "organization",
      id: { in: [...linkedIds] },
    },
  ],
});
