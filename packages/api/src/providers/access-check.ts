import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { createEditionSlot } from "./edition-state";
import { ROLE_ORDER } from "./types";
import type { OrgRole, WorkspaceRef } from "./types";

/**
 * The access check: the questions shared code asks about a person.
 * Shared code calls only these, and never reads a membership's standing or
 * a vault's people itself.
 *
 * Both answers come from the database at call time, for the organization the
 * caller names from its own auth context or from the vault row it read. A
 * value the client sent is never the organization.
 */
export interface AccessCheck {
  /**
   * The person's standing in an organization. `null` when they have none:
   * not a member, or a member who is suspended. A `null` closes every gate.
   */
  roleOf(userId: string, organizationId: string): Promise<OrgRole | null>;
  /**
   * Whether the person may use a vault. `vault.organizationId` is the
   * vault's own organization, read from its row by the caller.
   */
  canUseVault(userId: string, vault: WorkspaceRef): Promise<boolean>;
  /**
   * An owner of the organization who is not this person, or `null` when
   * there is none. Rows a leaving person wrote for the organization pass to
   * that owner.
   */
  anotherOwnerOf(
    userId: string,
    organizationId: string,
  ): Promise<string | null>;
  /**
   * Whether the person may read the details of the organization's rules
   * (a rule's name and id in the activity log and the policy reflections).
   * Its own question, not `roleOf`: the default reads every member as the
   * owner, and that must not show a member more than they saw before.
   */
  seesOrgRules(userId: string, organizationId: string): Promise<boolean>;
  /**
   * The `where` for the vaults of one organization the person may use,
   * given the standing `roleOf` gave them there. Every list of vaults a
   * person is shown is built on it. The caller has already checked that
   * they are an active member of `organizationId`: the answer adds the
   * organization, never removes it. A standing it does not know, or none,
   * matches no vault.
   *
   * This and the two below are optional. A check without them is answered
   * by standing alone (`vaultAnswersByStanding`): an admin or owner reaches
   * every vault, anyone else none. That is never more than the check gives.
   */
  usableVaultsWhere?(
    userId: string,
    organizationId: string,
    role: OrgRole | null,
  ): Prisma.WorkspaceWhereInput;
  /**
   * Whether the person may manage a vault (rename it, delete it, change who
   * may use it). `vault.organizationId` is the vault's own organization,
   * read from its row by the caller, who has already checked the person is
   * an active member of it.
   */
  canManageVault?(userId: string, vault: WorkspaceRef): Promise<boolean>;
  /**
   * Which of these vaults the person may manage, for a list that marks
   * each one. `vaultIds` come from a list the caller already fenced to
   * organizations the person is an active member of, and `role` is their
   * standing there (`null` when the list spans several organizations).
   * The same answer as `canManageVault`, one vault at a time.
   */
  vaultsManagedBy?(
    userId: string,
    role: OrgRole | null,
    vaultIds: readonly string[],
  ): Promise<ReadonlySet<string>>;
  /**
   * Which of these people may use one vault: the answer `canUseVault`
   * gives each of them, read for all of them at once. Optional: a check
   * without it is asked `canUseVault` a person at a time.
   */
  usersWhoCanUseVault?(
    vault: WorkspaceRef,
    userIds: readonly string[],
  ): Promise<ReadonlySet<string>>;
}

/**
 * A `where` that matches no vault, for a standing that reaches none. An
 * empty `in` list: Prisma sends it as a condition that is never true.
 */
export const NO_VAULT: Prisma.WorkspaceWhereInput = { id: { in: [] } };

/** The three vault answers, as a check must give them. */
type VaultAnswers = Required<
  Pick<AccessCheck, "usableVaultsWhere" | "canManageVault" | "vaultsManagedBy">
>;

/**
 * The vault answers that follow from standing alone: an admin or owner
 * reaches and manages every vault of the organization, and anyone else,
 * no standing included, reaches and manages none. The public build's
 * answer (its one active member is the owner), and the answer for a check
 * that leaves these out.
 */
export const vaultAnswersByStanding = (
  roleOfIn: AccessCheck["roleOf"],
): VaultAnswers => ({
  usableVaultsWhere: (_userId, organizationId, role) =>
    roleAtLeast(role, "admin")
      ? { organizationId }
      : { AND: [{ organizationId }, NO_VAULT] },
  canManageVault: async (userId, vault) =>
    roleAtLeast(await roleOfIn(userId, vault.organizationId), "admin"),
  vaultsManagedBy: async (_userId, role, vaultIds) =>
    new Set(roleAtLeast(role, "admin") ? vaultIds : []),
});

/** The check's own vault answers, or those of standing alone. */
const vaultAnswersOf = (check: AccessCheck): VaultAnswers => {
  const byStanding = vaultAnswersByStanding(check.roleOf);
  return {
    usableVaultsWhere:
      check.usableVaultsWhere?.bind(check) ?? byStanding.usableVaultsWhere,
    canManageVault:
      check.canManageVault?.bind(check) ?? byStanding.canManageVault,
    vaultsManagedBy:
      check.vaultsManagedBy?.bind(check) ?? byStanding.vaultsManagedBy,
  };
};

/** Whether the person is a member of the organization and not suspended. */
const isActiveMember = async (
  userId: string,
  organizationId: string,
): Promise<boolean> => {
  const membership = await db.organizationMember.findFirst({
    where: { userId, organizationId, status: { not: "suspended" } },
    select: { userId: true },
  });
  return membership !== null;
};

/**
 * The default: a person is the owner of their own organization. An active
 * member reads as `owner` and may use every vault of that organization.
 * Anyone else, a suspended member included, has no standing and no vault.
 *
 * Two answers do not follow from "owner", so that an organization which
 * already holds several members behaves as it did before this check:
 * who inherits a leaving person's rows is read from the membership rows, and
 * nobody is shown the details of an organization's rules.
 */
export const ownerOfOwnOrganization: AccessCheck = {
  roleOf: async (userId, organizationId) =>
    (await isActiveMember(userId, organizationId)) ? "owner" : null,
  canUseVault: (userId, vault) => isActiveMember(userId, vault.organizationId),
  // Not an access decision: it only names who inherits. The oldest active
  // owner of that organization who is not this person.
  anotherOwnerOf: async (userId, organizationId) => {
    const owner = await db.organizationMember.findFirst({
      where: {
        organizationId,
        role: "owner",
        status: { not: "suspended" },
        userId: { not: userId },
      },
      select: { userId: true },
      orderBy: { createdAt: "asc" },
    });
    return owner?.userId ?? null;
  },
  // Fails safe: the details stay hidden from everyone.
  seesOrgRules: async () => false,
  // `canUseVault` for many people: the active members among them.
  usersWhoCanUseVault: async (vault, userIds) => {
    const members = await db.organizationMember.findMany({
      where: {
        organizationId: vault.organizationId,
        userId: { in: [...userIds] },
        status: { not: "suspended" },
      },
      select: { userId: true },
    });
    return new Set(members.map((member) => member.userId));
  },
  // Its vault answers are those of standing alone: an active member is the
  // owner and reaches every vault of their organization, and anyone else
  // reaches none (`vaultAnswersByStanding`).
};

// A build may pass its own check to `ensureEditionDefaults()`. Without one
// the default above serves. This file reads the database, so the providers
// barrel exports only its type: import the calls from this file directly,
// and only from code that already runs on the server.
const slot = createEditionSlot<AccessCheck>(
  "accessCheck",
  ownerOfOwnOrganization,
);

/** Override for a host or a test. `null` goes back to the default. */
export const initAccessCheck = (check: AccessCheck | null) => slot.init(check);

/** Package-internal: the edition-defaults injector. */
export const setDefaultAccessCheck = (check: AccessCheck) =>
  slot.setCloudDefault(check);

export const getAccessCheck = (): AccessCheck => slot.get();

/** The person's standing in an organization, or `null` when they have none. */
export const roleOf = (
  userId: string,
  organizationId: string,
): Promise<OrgRole | null> => getAccessCheck().roleOf(userId, organizationId);

/** Whether the person may use a vault. The build's check decides. */
export const canUseVault = (
  userId: string,
  vault: WorkspaceRef,
): Promise<boolean> => getAccessCheck().canUseVault(userId, vault);

/** People asked at once, where a check answers one person at a time. */
const PEOPLE_AT_ONCE = 5;

/**
 * Which of these people may use a vault. One read where the build's check
 * answers for many people at once, else `canUseVault` for each, a few at a
 * time. Only people who were asked about come back, whatever the check
 * answers.
 */
export const usersWhoCanUseVault = async (
  vault: WorkspaceRef,
  userIds: readonly string[],
): Promise<ReadonlySet<string>> => {
  if (userIds.length === 0) return new Set();
  const check = getAccessCheck();
  if (check.usersWhoCanUseVault) {
    const usable = await check.usersWhoCanUseVault(vault, userIds);
    return new Set(userIds.filter((userId) => usable.has(userId)));
  }
  const usable = new Set<string>();
  for (let at = 0; at < userIds.length; at += PEOPLE_AT_ONCE) {
    const some = userIds.slice(at, at + PEOPLE_AT_ONCE);
    const can = await Promise.all(
      some.map((userId) => check.canUseVault(userId, vault)),
    );
    some.forEach((userId, index) => {
      if (can[index]) usable.add(userId);
    });
  }
  return usable;
};

/** An owner of the organization who is not this person, or `null`. */
export const anotherOwnerOf = (
  userId: string,
  organizationId: string,
): Promise<string | null> =>
  getAccessCheck().anotherOwnerOf(userId, organizationId);

/** Whether the person may read the details of the organization's rules. */
export const seesOrgRules = (
  userId: string,
  organizationId: string,
): Promise<boolean> => getAccessCheck().seesOrgRules(userId, organizationId);

/**
 * The `where` for the vaults of one organization the person may use. The
 * organization is added here as well, so no check can widen a list past it.
 */
export const usableVaultsWhere = (
  userId: string,
  organizationId: string,
  role: OrgRole | null,
): Prisma.WorkspaceWhereInput => ({
  AND: [
    { organizationId },
    role === null
      ? NO_VAULT
      : vaultAnswersOf(getAccessCheck()).usableVaultsWhere(
          userId,
          organizationId,
          role,
        ),
  ],
});

/**
 * Whether the person may manage a vault (rename it, delete it, change who
 * may use it).
 */
export const canManageVault = (
  userId: string,
  vault: WorkspaceRef,
): Promise<boolean> =>
  vaultAnswersOf(getAccessCheck()).canManageVault(userId, vault);

/**
 * Which of these vaults the person may manage. Only ids that were asked
 * about come back, whatever the check answers.
 */
export const vaultsManagedBy = async (
  userId: string,
  role: OrgRole | null,
  vaultIds: readonly string[],
): Promise<ReadonlySet<string>> => {
  if (vaultIds.length === 0) return new Set();
  const managed = await vaultAnswersOf(getAccessCheck()).vaultsManagedBy(
    userId,
    role,
    vaultIds,
  );
  return new Set(vaultIds.filter((id) => managed.has(id)));
};

/**
 * Whether a standing meets a minimum. No standing (`null`) meets none, so a
 * caller that forgets to handle `null` still refuses.
 */
export const roleAtLeast = (role: OrgRole | null, minimum: OrgRole): boolean =>
  role !== null && ROLE_ORDER[role] >= ROLE_ORDER[minimum];
