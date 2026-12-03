import { db, Prisma } from "@onecli/db";
import { generateWorkspaceId, generateOrganizationId } from "../lib/ids";
import { getNewOrgPolicySeeder } from "../providers";
import { createVaultInTx } from "./access-profile-service";
import { logger } from "../lib/logger";
import { ServiceError } from "./errors";
import { orgNameFromEmail } from "../lib/email-org-name";
import {
  validateDisplayName,
  DISPLAY_NAME_MAX_LEN,
} from "../validations/display-name";

export const slugify = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/**
 * The name an auto-created workspace is born with: the owner's display name,
 * falling back to their email (clamped) when the name is missing or wouldn't
 * pass the workspace-name rules. The single naming law for every provision
 * site (bootstrap, member provisioning, org-switch auto-create) — never a
 * generic "Default" again.
 *
 * The output always satisfies `validateDisplayName`, so it can be fed to the
 * validating create paths without ever throwing. The truthiness guards matter:
 * `validateDisplayName("")` is `null` (valid) by design — empty means
 * "optional field not provided" to the UI — so emptiness must be rejected
 * here explicitly.
 */
export const workspaceNameForOwner = (
  ownerName: string | null | undefined,
  ownerEmail: string,
): string => {
  const name = (ownerName ?? "").trim();
  if (name && validateDisplayName(name) === null) return name;
  const email = ownerEmail
    .trim()
    .slice(0, DISPLAY_NAME_MAX_LEN)
    // The clamp counts UTF-16 units; drop a split surrogate pair's leftover
    // high half so an SMTPUTF8 email can never yield an ill-formed name.
    .replace(/[\uD800-\uDBFF]$/, "")
    .trim();
  if (email && validateDisplayName(email) === null) return email;
  return "Personal";
};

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
  const membership = await client.organizationMember.findFirst({
    where: { userId, ...activeMembershipWhere },
    select: { organizationId: true },
    orderBy: [{ createdAt: "asc" }, { organizationId: "asc" }],
  });
  if (!membership) return null;

  return client.workspace.findFirst({
    where: {
      organizationId: membership.organizationId,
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
 * The name every personal vault is born with. Fixed: a personal vault is
 * never renamed, so the word is the same for everyone and in every
 * organization.
 */
export const PERSONAL_VAULT_NAME = "Personal";

/**
 * Makes `userId`'s personal vault in `organizationId`, in the caller's open
 * transaction: the vault row names its person (`personal_user_id`), and the
 * person's own sharing row comes with it, like every vault a person makes.
 * Only that person and their agents use it. Admins do not reach it, it is
 * never shared, renamed or deleted by hand, and it goes when the person
 * leaves (`departingPersonalVaults`). The one maker of a person's own vault:
 * a new organization's owner and every joining member get theirs here.
 *
 * One per person per organization: the unique key on
 * (organization_id, personal_user_id) refuses a second with P2002, and the
 * callers' transactions roll back whole on it.
 *
 * The vault itself is born with no key or agent. A fresh organization
 * seeds a Test key after its bootstrap commits. A joining member's vault
 * stays empty, and agents are made only when someone connects one.
 *
 * The slug is `personal-` and the start of the user id. A slug in the
 * organization that already holds it (a vault someone named that way) gets
 * six random characters on the end.
 */
export const createPersonalVaultInTx = async (
  client: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
  userEmail: string,
) => {
  const ownSlug = `personal-${userId.slice(0, 8)}`;
  const taken = await client.workspace.findUnique({
    where: { organizationId_slug: { organizationId, slug: ownSlug } },
    select: { id: true },
  });
  return createVaultInTx(client, organizationId, {
    id: generateWorkspaceId(),
    name: PERSONAL_VAULT_NAME,
    slug: taken ? `${ownSlug}-${randomSlugTail()}` : ownSlug,
    personalUserId: userId,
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
 * membership, then the owner's personal vault, in the caller's open
 * transaction. Both callers pass one, so a crash or a lost race cannot leave
 * a membership without its vault — the state that used to wedge every
 * subsequent session sync on the org-slug unique constraint. The vault is its
 * own write, not nested under the org, so that it goes through
 * `createVaultInTx` like every other vault.
 *
 * A new organization starts with the owner's personal vault only. Vaults for
 * others are made by hand.
 */
const createOrgWithDefaultWorkspace = async (
  client: Prisma.TransactionClient,
  args: {
    userId: string;
    userEmail: string;
    orgName: string;
    orgSlug: string;
  },
) => {
  const { userId, userEmail, orgName, orgSlug } = args;
  // Made here, not inline, because the vault's access profile names it.
  const organizationId = generateOrganizationId();
  const org = await client.organization.create({
    data: {
      id: organizationId,
      name: orgName,
      slug: orgSlug,
      members: { create: { userId, userEmail, role: "owner" } },
    },
    select: { id: true },
  });
  const vault = await createPersonalVaultInTx(
    client,
    org.id,
    userId,
    userEmail,
  );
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
 * the user-typed org name here, not the person's name). The owner's vault is
 * their personal vault, named "Personal".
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

  await seedNewOrgPolicy(result.organization.id, result.workspace.id);
  await seedNewOrgTestKey(
    result.organization.id,
    result.workspace.id,
    userId,
    userEmail,
  );
  return result;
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
 * seed. Lazy import keeps the secret/item graph out of the bootstrap's
 * module-load path. Runs only after the bootstrap committed, never on a
 * converge, a repair, or when a member joins an existing organization.
 */
const seedNewOrgTestKey = async (
  organizationId: string,
  workspaceId: string,
  userId: string,
  userEmail: string,
): Promise<void> => {
  try {
    const { seedTestKey } = await import("./test-key-seed");
    await seedTestKey(organizationId, workspaceId, userId, userEmail);
  } catch (err) {
    logger.warn({ err, organizationId }, "new-org test key seed failed");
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
  workspace: { id: string; organizationId: string };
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
 *  - fresh: no active membership → full bootstrap.
 * Any other membership-without-workspace shape (deleted workspaces, multi-org
 * members) deliberately falls through to fresh — minting resources inside an
 * org an admin manages is not this function's call.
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
            const vault = await createPersonalVaultInTx(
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

  if (outcome.seed) {
    await seedNewOrgPolicy(
      outcome.workspace.organizationId,
      outcome.workspace.id,
    );
  }
  if (outcome.created) {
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
 * hand always gets them, a joining member's only when their slug is taken.
 */
export const randomSlugTail = () => Math.random().toString(36).slice(2, 8);

/**
 * Makes a user an org member with their own personal vault. Shared by every
 * path a build adds that places a person in an existing organization.
 * `client` MUST be an open transaction: a member row can never exist without
 * its vault, and the slug check in `createPersonalVaultInTx` has to read in
 * the transaction that inserts.
 *
 * A person who was a member before and was removed lost their personal vault
 * with the removal (`departingPersonalVaults`), so a rejoin makes a new,
 * empty one. Nothing of the old one is handed back.
 *
 * Order matters: the member row goes in first. Two joins of one person to
 * one organization meet on its key, so the second waits and then fails
 * there, before it reads any slug; the first commits whole.
 */
export const provisionMemberWithWorkspace = async (
  organizationId: string,
  userId: string,
  userEmail: string,
  role: string,
  client: Prisma.TransactionClient,
): Promise<void> => {
  await client.organizationMember.create({
    data: {
      organizationId,
      userId,
      userEmail,
      role,
    },
  });
  await createPersonalVaultInTx(client, organizationId, userId, userEmail);
};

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
