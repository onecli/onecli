import { db, Prisma } from "@onecli/db";
import { generateWorkspaceId, generateOrganizationId } from "../lib/ids";
import { getNewOrgPolicySeeder } from "../providers";
import { getProductEvents } from "../providers/hooks/product-events";
import { createVaultInTx } from "./access-profile-service";
import { logger } from "../lib/logger";
import { ServiceError } from "./errors";
import { orgNameFromEmail } from "../lib/email-org-name";
import { DISPLAY_NAME_MAX_LEN } from "../validations/display-name";

export const slugify = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/**
 * Membership filter every ACCESS-GRANTING read applies: suspended members are
 * treated as non-members by all authorization checks (the write-side lives in
 * the EE team service; nothing sets "suspended" in OSS, so this is inert
 * there). Deliberately NOT applied to display lists, seat counts, or the
 * provisioning/JIT existence guards — filtering those would re-mint
 * memberships for suspended users.
 */
export const activeMembershipWhere = {
  status: { not: "suspended" },
} as const;

/**
 * The first organization a person is an active member of, oldest membership
 * first. The organization of a request that names none. A person who joined
 * an organization has one here and may have no vault in it.
 */
export const findUserFirstOrganizationId = async (
  userId: string,
  client: Prisma.TransactionClient = db,
): Promise<string | null> => {
  const membership = await client.organizationMember.findFirst({
    where: { userId, ...activeMembershipWhere },
    select: { organizationId: true },
    orderBy: [{ createdAt: "asc" }, { organizationId: "asc" }],
  });
  return membership?.organizationId ?? null;
};

/**
 * Resolve the user's default workspace: first organization → first workspace.
 * Returns null when the user has no organization or no workspace (pre-bootstrap).
 *
 * Used by `resolveUser()`, `resolveApiAuth()`, and the session route to map
 * an authenticated user to a workspace without creating anything.
 *
 * Both reads order by creation time, then by id. Two rows made in the same
 * instant would otherwise come back in whichever order the database chose,
 * and the gateway, which asks the same question in SQL, could pick the
 * other one.
 */
export const findUserDefaultWorkspace = async (
  userId: string,
  client: Prisma.TransactionClient = db,
): Promise<{ id: string; organizationId: string } | null> => {
  const organizationId = await findUserFirstOrganizationId(userId, client);
  if (!organizationId) return null;

  return client.workspace.findFirst({
    where: {
      organizationId,
      createdByUserId: userId,
    },
    select: { id: true, organizationId: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
};

/** The naming derivations every org-bootstrap arm shares. */
const bootstrapNames = (
  userId: string,
  userEmail: string,
  displayName?: string,
) => {
  const orgName = displayName || orgNameFromEmail(userEmail) || "Personal";
  const baseSlug = slugify(orgName) || "personal";
  return {
    orgName,
    orgSlug: `${baseSlug}-${userId.slice(0, 8)}`,
  };
};

/**
 * The name a person's first vault is born with: the first word of their
 * name and "'s vault" ("Dana's vault"). With no name, the part of their
 * email before the `@`. When the organization already has a vault of that
 * name, compared without case, a number is added ("Dana's vault 2").
 * `taken` is the names the organization's vaults have now.
 */
export const firstVaultName = (
  userName: string | null | undefined,
  userEmail: string,
  taken: readonly (string | null)[],
): string => {
  const suffix = "'s vault";
  // The first word of the name. A name that is an email address (a sign-in
  // that knew no name) and the email itself both give the part before the @.
  const first = (text: string) => text.trim().split(/\s+/)[0]?.split("@")[0];
  // Room is kept for the suffix and a number, so the name always passes
  // the rules a vault's name is held to. The clamp counts UTF-16 units, so
  // the half of a split pair that is left over is dropped.
  const word = (first(userName ?? "") || first(userEmail) || "")
    .slice(0, DISPLAY_NAME_MAX_LEN - suffix.length - 4)
    .replace(/[\uD800-\uDBFF]$/, "");
  const base = word ? `${word}${suffix}` : "Vault";
  const held = new Set(taken.map((name) => (name ?? "").toLowerCase()));
  let name = base;
  for (let n = 2; held.has(name.toLowerCase()); n++) name = `${base} ${n}`;
  return name;
};

/**
 * Makes the vault a new organization starts with, in the caller's open
 * transaction. It is an ordinary vault: made by the one vault maker, owned
 * by the person who made the organization (their own sharing row comes
 * with it, like every vault a person makes), and named after them
 * (`firstVaultName`). They may rename it, share it and delete it like any
 * other, and the build's access check decides who else sees it.
 *
 * The vault is born with no key. A fresh organization seeds a Test key
 * after its bootstrap commits.
 *
 * The slug is the name's, as for a vault made by hand. One that is taken
 * gets six random characters on the end.
 */
const createFirstVaultInTx = async (
  client: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
  userEmail: string,
) => {
  const [user, vaults] = await Promise.all([
    client.user.findUnique({ where: { id: userId }, select: { name: true } }),
    client.workspace.findMany({
      where: { organizationId },
      select: { name: true, slug: true },
    }),
  ]);
  const name = firstVaultName(
    user?.name,
    userEmail,
    vaults.map((v) => v.name),
  );
  const ownSlug = slugify(name) || "vault";
  const taken = vaults.some((v) => v.slug === ownSlug);
  return createVaultInTx(client, organizationId, {
    id: generateWorkspaceId(),
    name,
    slug: taken ? `${ownSlug}-${randomSlugTail()}` : ownSlug,
    createdByUserId: userId,
    createdByUserEmail: userEmail,
    // The person's own owner row, written with the vault. The shared
    // principal lookup reads it, so deny rules match the person on every
    // build.
    accessBindings: { create: { userId, role: "owner" } },
  });
};

/**
 * Brings a user's organization into existence: the org with its owner
 * membership, then the owner's first vault, in the caller's open
 * transaction. Both callers pass one, so a crash or a lost race cannot leave
 * a membership without its vault — the state that used to wedge every
 * subsequent session sync on the org-slug unique constraint. The vault is its
 * own write, not nested under the org, so that it goes through
 * `createVaultInTx` like every other vault.
 *
 * A new organization starts with that one vault. Every other vault is made
 * by hand.
 *
 * `unclaimedUntil` marks the organization as an unclaimed account an agent
 * made (`agent-signup-service.ts`), with its end. Every other caller leaves
 * it out.
 *
 * Seed what it made once the transaction committed (`seedNewOrganization`).
 */
export const createOrgWithDefaultWorkspace = async (
  client: Prisma.TransactionClient,
  args: {
    userId: string;
    userEmail: string;
    orgName: string;
    orgSlug: string;
    unclaimedUntil?: Date;
  },
) => {
  const { userId, userEmail, orgName, orgSlug, unclaimedUntil } = args;
  // Made here, not inline, because the vault's access profile names it.
  const organizationId = generateOrganizationId();
  const org = await client.organization.create({
    data: {
      id: organizationId,
      name: orgName,
      slug: orgSlug,
      unclaimedUntil,
      members: { create: { userId, userEmail, role: "owner" } },
    },
    select: { id: true },
  });
  const vault = await createFirstVaultInTx(client, org.id, userId, userEmail);
  return {
    workspace: { id: vault.id, organizationId: vault.organizationId },
    organization: { id: org.id },
  };
};

/**
 * Create an organization with a default workspace and API key for a user who has
 * no organization yet. Returns the created workspace.
 *
 * Direct callers:
 *   - `createOrganization()` (EE "New organization" flow) — which RELIES on a
 *     P2002 slug collision propagating from here to answer 409 for a
 *     duplicate org name; never swallow it.
 * The auto-provision sites (`GET /v1/auth/session`,
 * `resolveAuthenticatedUser()`) go through `ensureUserOrganization` below,
 * which serializes concurrent syncs and converges instead of throwing.
 *
 * `displayName` names the ORGANIZATION (the "New organization" flow passes
 * the user-typed org name here, not the person's name). The owner's first
 * vault is named after the person (`firstVaultName`).
 */
export const bootstrapOrganization = async (
  userId: string,
  userEmail: string,
  displayName?: string,
) => {
  const names = bootstrapNames(userId, userEmail, displayName);

  // One transaction: the organization, its vault and the build's "vault was
  // made" step land together or not at all.
  const result = await db.$transaction((tx) =>
    createOrgWithDefaultWorkspace(tx, {
      userId,
      userEmail,
      ...names,
    }),
  );

  await seedNewOrganization(
    result.organization.id,
    result.workspace.id,
    userId,
    userEmail,
  );
  return result;
};

/**
 * What a new organization is given once its bootstrap committed: its first
 * published policy, then a Test key in its first vault. Both are best
 * effort, so a hiccup never fails the sign-in that made the organization.
 * Answers whether the Test key is there, for the one caller that needs it:
 * an agent's sign-up proves itself with that key.
 */
export const seedNewOrganization = async (
  organizationId: string,
  workspaceId: string,
  userId: string,
  userEmail: string,
): Promise<boolean> => {
  await seedNewOrgPolicy(organizationId, workspaceId);
  return seedNewOrgTestKey(organizationId, workspaceId, userId, userEmail);
};

/**
 * Seed a new org's initial published policy (cloud: an allow-posture org
 * Default Rule). Best-effort — a hiccup must not fail onboarding; the org then
 * has no published generation and the engine allows until one is authored. OSS
 * default is a no-op. Must run AFTER the bootstrap commit: the seeder opens
 * its own transaction and advisory lock.
 */
const seedNewOrgPolicy = async (
  organizationId: string,
  workspaceId: string,
) => {
  try {
    await getNewOrgPolicySeeder().seed(organizationId, workspaceId);
  } catch (err) {
    logger.warn({ err, organizationId }, "new-org policy seed failed");
  }
};

/**
 * A first key in a person's new organization, best effort like its policy
 * seed. Lazy import keeps the secret/service graph out of the bootstrap's
 * module-load path. Runs only after the bootstrap committed, never on a
 * converge, a repair, or when a member joins an existing organization.
 * Answers whether the key was seeded.
 */
const seedNewOrgTestKey = async (
  organizationId: string,
  workspaceId: string,
  userId: string,
  userEmail: string,
): Promise<boolean> => {
  try {
    const { seedTestKey } = await import("./test-key-seed");
    await seedTestKey(organizationId, workspaceId, userId, userEmail);
    return true;
  } catch (err) {
    logger.warn({ err, organizationId }, "new-org test key seed failed");
    return false;
  }
};

/**
 * Advisory-lock key serializing one user's auto-provisioning. Exported so the
 * proof suite can hold the lock and pin the blocked-then-converge interleaving.
 */
export const orgBootstrapLockKey = (userId: string) =>
  `org-bootstrap:${userId}`;

export interface EnsuredOrganization {
  organization: { id: string };
  /**
   * The vault the person made in that organization. `null` for a person
   * who joined an organization and made no vault there: joining makes none.
   */
  workspace: { id: string; organizationId: string } | null;
  /**
   * Whether THIS call bootstrapped a brand-new organization. The session route
   * feeds it to `onUserCreated` — a converging loser or a repair must not
   * re-announce a signup (duplicate welcome email).
   */
  created: boolean;
}

/**
 * Ensure a user has an organization and their default workspace — the
 * concurrency-safe, self-healing entry point for the auto-provision sites.
 *
 * Concurrent session syncs for the same user (signup redirect + dashboard
 * mount, two tabs) used to race `bootstrapOrganization` into a P2002 on the
 * deterministic org slug and surface as a 500 on first registration. Here the
 * per-user advisory lock serializes them, and whoever loses the race simply
 * converges on the winner's rows.
 *
 * Arms, checked under the lock:
 *  - converge: the default workspace exists → return it, create nothing;
 *  - repair: the exact crashed-bootstrap state (owner membership whose org
 *    has ZERO workspaces — org+membership commit was atomic, the workspace
 *    write never ran; only pre-atomicity databases can carry it) → create
 *    just the missing workspace;
 *  - member: any other active membership (a person who joined an
 *    organization, or whose own vaults are gone) → their organization and
 *    no vault. Nothing is made: joining makes no vault, and a second
 *    organization is never made for someone who has one;
 *  - fresh: no active membership → full bootstrap.
 */
export const ensureUserOrganization = async (
  userId: string,
  userEmail: string,
): Promise<EnsuredOrganization> => {
  const names = bootstrapNames(userId, userEmail);

  let outcome: EnsuredOrganization & { seed: boolean };
  try {
    outcome = await db.$transaction(
      async (tx) => {
        // Serialize per user. Everything below re-reads AFTER the lock is
        // granted, which under READ COMMITTED (the Postgres default — do not
        // pass an isolationLevel here) sees a concurrent winner's commit; a
        // stricter level would pin the snapshot to before the wait and
        // re-create the race this exists to end.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgBootstrapLockKey(userId)}))`;

        const existing = await findUserDefaultWorkspace(userId, tx);
        if (existing) {
          return {
            workspace: existing,
            organization: { id: existing.organizationId },
            created: false,
            seed: false,
          };
        }

        const membership = await tx.organizationMember.findFirst({
          where: { userId, ...activeMembershipWhere },
          select: { organizationId: true, role: true },
          orderBy: { createdAt: "asc" },
        });
        if (membership?.role === "owner") {
          const workspaces = await tx.workspace.count({
            where: { organizationId: membership.organizationId },
          });
          if (workspaces === 0) {
            const vault = await createFirstVaultInTx(
              tx,
              membership.organizationId,
              userId,
              userEmail,
            );
            return {
              workspace: {
                id: vault.id,
                organizationId: vault.organizationId,
              },
              organization: { id: membership.organizationId },
              // The crashed bootstrap never reached the seeder (it runs last),
              // so the repaired org still needs its policy seed.
              created: false,
              seed: true,
            };
          }
        }

        // A member of an organization they did not start has one already.
        // They get no second organization and no vault: they use what is
        // shared with them, or make a vault themselves.
        if (membership) {
          return {
            workspace: null,
            organization: { id: membership.organizationId },
            created: false,
            seed: false,
          };
        }

        const result = await createOrgWithDefaultWorkspace(tx, {
          userId,
          userEmail,
          ...names,
        });
        return { ...result, created: true, seed: true };
      },
      // The loser's lock wait burns its own transaction budget; Prisma's 5s
      // default is too tight for a cold-start winner (policy-service precedent).
      { timeout: 15_000, maxWait: 5_000 },
    );
  } catch (err) {
    // A unique-constraint loss can still happen against writers that don't
    // take the lock (the membership writers a build adds).
    // The transaction is already aborted, so recovery must happen out here:
    // if the user now has a default workspace, that IS the converged answer.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      const existing = await findUserDefaultWorkspace(userId);
      if (existing) {
        return {
          workspace: existing,
          organization: { id: existing.organizationId },
          created: false,
        };
      }
    }
    throw err;
  }

  // `seed` marks the two arms that made a vault here. A sync that found one
  // made by another says nothing.
  if (outcome.seed && outcome.workspace) {
    getProductEvents().vaultCreated({
      userId,
      vaultId: outcome.workspace.id,
      origin: "signup",
    });
    await seedNewOrgPolicy(
      outcome.workspace.organizationId,
      outcome.workspace.id,
    );
  }
  if (outcome.created && outcome.workspace) {
    await seedNewOrgTestKey(
      outcome.workspace.organizationId,
      outcome.workspace.id,
      userId,
      userEmail,
    );
  }
  return {
    workspace: outcome.workspace,
    organization: outcome.organization,
    created: outcome.created,
  };
};

export const validateOrgName = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255) {
    throw new Error("Organization name must be 1-255 characters");
  }
  return trimmed;
};

/**
 * Six random characters for the end of a slug. The one way a slug is made
 * unique when its plain form may be taken: a workspace a person creates by
 * hand always gets them, a person's first vault only when its slug is taken.
 */
export const randomSlugTail = () => Math.random().toString(36).slice(2, 8);

/**
 * The roles a member may be given, whether on joining or by a later role
 * change. `owner` is deliberately absent: it is conferred by creating the
 * organization, never assigned.
 */
export const ASSIGNABLE_MEMBER_ROLES = new Set(["admin", "member"]);

/**
 * Renames an organization, for its owner only. The `/v2/org` route asks
 * for the owner role on the organization of the call, and this checks the
 * stored membership again: the default access check (no private code) reads
 * every active member as an owner, and the old rename refused anyone whose
 * row did not say owner. The id is the auth context's, never input.
 */
export const renameOrganization = async (
  organizationId: string,
  userId: string,
  name: string,
) => {
  const membership = await db.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { role: true, status: true },
  });
  if (
    !membership ||
    membership.status === "suspended" ||
    membership.role !== "owner"
  ) {
    throw new ServiceError(
      "FORBIDDEN",
      "Only the organization's owner can rename it.",
    );
  }
  return db.organization.update({
    where: { id: organizationId },
    data: { name: validateOrgName(name) },
    select: { id: true, name: true, slug: true },
  });
};
