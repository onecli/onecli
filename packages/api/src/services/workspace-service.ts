import { Prisma, db } from "@onecli/db";
import { ServiceError } from "./errors";
import { generateWorkspaceId } from "../lib/ids";
import {
  activeMembershipWhere,
  slugify,
  randomSlugTail,
} from "./organization-service";
import { visibleWorkspacesWhere } from "./authorization-service";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { createVaultInTx } from "./access-profile-service";
import { dropPrincipalFromPolicyInTx } from "./policy-service";
import type { OrgRole } from "../providers";
import { turnOffKeysInTx } from "./agent-session-end";

/**
 * Delete all child resources of a workspace inside an existing transaction.
 * Caller is responsible for wrapping in `db.$transaction`.
 *
 * Returns the organizations whose rules changed, for the caller to flush
 * from the gateway's cache after the commit.
 */
export const deleteWorkspaceContent = async (
  workspaceId: string,
  tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
): Promise<string[]> => {
  // First, before any row of the vault is locked by a delete below: a rule
  // of the organization that names only this vault's access record goes
  // with the vault. The record is deleted further down, the rule's
  // identity goes with it, and a rule left with no identity is for
  // everyone.
  const vault = await tx.workspace.findUnique({
    where: { id: workspaceId },
    select: { organizationId: true },
  });
  const organizationIds = vault
    ? await dropPrincipalFromPolicyInTx(tx, {
        kind: "vault",
        id: workspaceId,
        organizationId: vault.organizationId,
      })
    : [];
  await tx.requestLog.deleteMany({ where: { workspaceId } });
  await tx.agentSession.deleteMany({ where: { vaultId: workspaceId } });
  await tx.appConnection.deleteMany({ where: { workspaceId } });
  await tx.secret.deleteMany({ where: { workspaceId } });
  await tx.appConfig.deleteMany({ where: { workspaceId } });
  await tx.vaultConnection.deleteMany({ where: { workspaceId } });
  await tx.onboardingSurvey.deleteMany({ where: { workspaceId } });
  await tx.auditLog.deleteMany({ where: { workspaceId } });
  // An old key tied to this workspace is turned off,
  // not deleted: its row stays for the audit trail. It could reach only
  // this workspace, so it has nothing left to reach. Through the one
  // write that turns a key off: the sessions it started were on this
  // vault and went with it above, and any other ends here.
  await turnOffKeysInTx(tx, { legacyWorkspaceId: workspaceId }, new Date());
  // The vault's access profile goes with it. Deleting the vault would only
  // drop the link and leave the profile behind; deleting the profile takes
  // the link, its agent rows and its rule identities.
  await tx.accessProfile.deleteMany({
    where: { vault: { vaultId: workspaceId } },
  });
  await tx.workspace.delete({ where: { id: workspaceId } });
  return organizationIds;
};

export interface UserOrgWithWorkspaces {
  id: string;
  name: string;
  workspaces: { id: string; name: string | null }[];
}

/**
 * Lists the user's organizations, each with the workspaces they own in it. Used
 * by the CLI device-auth confirm screen so the user can pick which workspace to
 * connect a terminal to. Ordered oldest-first to match the dashboard.
 */
export const getUserOrgsWithWorkspaces = async (
  userId: string,
): Promise<UserOrgWithWorkspaces[]> => {
  const memberships = await db.organizationMember.findMany({
    where: { userId, ...activeMembershipWhere },
    select: { organization: { select: { id: true, name: true } } },
    orderBy: { createdAt: "asc" },
  });
  const orgIds = memberships.map((m) => m.organization.id);

  const workspaces = orgIds.length
    ? await db.workspace.findMany({
        where: { organizationId: { in: orgIds }, createdByUserId: userId },
        select: { id: true, name: true, organizationId: true },
        orderBy: { createdAt: "asc" },
      })
    : [];

  return memberships.map((m) => ({
    id: m.organization.id,
    name: m.organization.name,
    workspaces: workspaces
      .filter((p) => p.organizationId === m.organization.id)
      .map((p) => ({ id: p.id, name: p.name })),
  }));
};

const MIN_WORKSPACE_NAME_LEN = 2;
export const MAX_WORKSPACE_NAME_LEN = 50;

const validateWorkspaceName = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_WORKSPACE_NAME_LEN) {
    throw new Error(
      `Vault name must be at least ${MIN_WORKSPACE_NAME_LEN} characters`,
    );
  }
  if (trimmed.length > MAX_WORKSPACE_NAME_LEN) {
    throw new Error(
      `Vault name must be at most ${MAX_WORKSPACE_NAME_LEN} characters`,
    );
  }
  if (!/[a-z0-9]/i.test(trimmed)) {
    throw new Error("Vault name must contain at least one letter or number");
  }
  return trimmed;
};

const SLUG_TAIL_LEN = 6;

/** True when `slug` is `base` plus a tail `randomSlugTail` made. */
const isTailedSlug = (slug: string, base: string) => {
  if (!slug.startsWith(`${base}-`)) return false;
  const tail = slug.slice(base.length + 1);
  return tail.length === SLUG_TAIL_LEN && /^[a-z0-9]+$/.test(tail);
};

const isSlugTaken = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError &&
  err.code === "P2002" &&
  JSON.stringify(err.meta ?? {}).includes("slug");

/**
 * Runs `write` with a slug no other vault of the organization holds.
 *
 * Two vaults of one organization may share a name. Their slugs never match:
 * the unique key on (organization, slug) stays, because the CLI finds a vault
 * by its slug. The slug is `slugify(name)` when that is free. When another
 * vault holds it, the slug gets a random tail.
 *
 * `self` is the vault being renamed. When its slug already fits the new name
 * (the plain slug, or the plain slug with a tail), it keeps that slug: a
 * rename that changes only the case or a symbol, "Ops" to "OPS!", does not
 * change the handle a script uses, and never gains a tail.
 *
 * The check and the write are two statements. When another write takes the
 * slug in between, the unique key refuses ours, and we try once more with a
 * fresh tail. A second refusal is `CONFLICT`, never a 500.
 */
const writeWithFreeSlug = async <T>(
  organizationId: string,
  name: string,
  self: { id: string; slug: string | null } | null,
  write: (slug: string) => Promise<T>,
): Promise<T> => {
  const base = slugify(name) || "vault";

  let slug = base;
  if (self?.slug && (self.slug === base || isTailedSlug(self.slug, base))) {
    slug = self.slug;
  } else {
    const holder = await db.workspace.findFirst({
      where: {
        organizationId,
        slug: base,
        ...(self ? { NOT: { id: self.id } } : {}),
      },
      select: { id: true },
    });
    if (holder) slug = `${base}-${randomSlugTail()}`;
  }

  try {
    return await write(slug);
  } catch (err) {
    if (!isSlugTaken(err)) throw err;
  }
  try {
    return await write(`${base}-${randomSlugTail()}`);
  } catch (err) {
    if (!isSlugTaken(err)) throw err;
    throw new ServiceError(
      "CONFLICT",
      "Could not give this vault a free slug. Try again.",
    );
  }
};

/**
 * Makes a vault in the caller's open transaction: the build's "vault was
 * made" step lands with the vault, and so does whatever else the caller
 * writes (a claim that makes a vault for its agent).
 */
export const createWorkspaceInTx = async (
  tx: Prisma.TransactionClient,
  userId: string,
  userEmail: string,
  rawName: string,
  organizationId: string,
) => {
  const name = validateWorkspaceName(rawName);

  const baseSlug = slugify(name) || "vault";
  const slug = `${baseSlug}-${randomSlugTail()}`;

  const made = await createVaultInTx(tx, organizationId, {
    id: generateWorkspaceId(),
    name,
    slug,
    createdByUserId: userId,
    createdByUserEmail: userEmail,
    // The creator's owner row, written atomically with the workspace. The
    // shared principal lookup reads it, so deny rules match the creator on
    // every build. createdByUserId left null marks it a system write,
    // matching the migration seed.
    accessBindings: { create: { userId, role: "owner" } },
  });
  return { id: made.id, name: made.name, slug: made.slug };
};

export const createWorkspace = (
  userId: string,
  userEmail: string,
  rawName: string,
  organizationId: string,
) =>
  db.$transaction((tx) =>
    createWorkspaceInTx(tx, userId, userEmail, rawName, organizationId),
  );

/**
 * Delete a workspace (in a transaction) and flush it from the gateway's
 * cache. The flush runs first: the gateway finds what to drop by reading
 * the workspace's row, so once the row is deleted a flush drops nothing and
 * the cached entries would be served until their TTL. A request that lands
 * between the flush and the commit is cached again and ends with that TTL.
 * Shared by both delete entry points: `deleteWorkspace` (the cascade helper run
 * when a member or whole org is removed) and the `deleteOrgWorkspace` API route.
 */
const deleteWorkspaceAndFlushCache = async (workspaceId: string) => {
  await flushGatewayCache({ workspaceId });
  const organizationIds = await db.$transaction((tx) =>
    deleteWorkspaceContent(workspaceId, tx),
  );
  // A rule of the organization went with the vault: every other vault of
  // the organization read it. Never rejects.
  await Promise.all(
    organizationIds.map((organizationId) =>
      flushGatewayCache({ organizationId }),
    ),
  );
};

/**
 * Permanently delete a workspace and all of its data — agents,
 * secrets, connections, rules, audit log, etc. Runs in a single transaction
 * so a partial delete can't leave the DB in a broken state.
 */
export const deleteWorkspace = async (workspaceId: string) => {
  await deleteWorkspaceAndFlushCache(workspaceId);
};

// ── API-facing functions (org-scoped, used by workspace CRUD routes) ──────

const API_WORKSPACE_SELECT = {
  id: true,
  name: true,
  slug: true,
  createdAt: true,
} as const satisfies Prisma.WorkspaceSelect;

export const getWorkspaceById = async (
  userId: string,
  organizationId: string,
  targetId: string,
  role: OrgRole | null,
) => {
  const workspace = await db.workspace.findFirst({
    where: {
      ...visibleWorkspacesWhere(userId, organizationId, role),
      id: targetId,
    },
    select: API_WORKSPACE_SELECT,
  });
  if (!workspace) throw new ServiceError("NOT_FOUND", "Vault not found");
  return workspace;
};

export const listOrgWorkspaces = async (organizationId: string) => {
  return db.workspace.findMany({
    where: { organizationId },
    select: API_WORKSPACE_SELECT,
    orderBy: { createdAt: "asc" },
  });
};

/**
 * Org workspace list scoped to what the caller may see: all workspaces for
 * admins/owners, only their own for members. Used by the workspace list API.
 */
export const listOrgWorkspacesForUser = async (
  userId: string,
  organizationId: string,
  role: OrgRole | null,
) => {
  return db.workspace.findMany({
    where: visibleWorkspacesWhere(userId, organizationId, role),
    select: API_WORKSPACE_SELECT,
    orderBy: { createdAt: "asc" },
  });
};

export const createOrgWorkspace = async (
  organizationId: string,
  userId: string,
  input: { name: string },
) => {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  const userEmail = user?.email ?? "";

  const name = input.name.trim();

  // Each try is its own transaction: a write the unique key refused has
  // ended its transaction, so the second try cannot reuse it.
  const newWorkspace = await writeWithFreeSlug(
    organizationId,
    name,
    null,
    (slug) =>
      db.$transaction(async (tx) => {
        const made = await createVaultInTx(tx, organizationId, {
          id: generateWorkspaceId(),
          name,
          slug,
          createdByUserId: userId,
          createdByUserEmail: userEmail,
          // The creator's owner row, written with the workspace (see above).
          accessBindings: { create: { userId, role: "owner" } },
        });
        // The fields of API_WORKSPACE_SELECT, and no more.
        return {
          id: made.id,
          name: made.name,
          slug: made.slug,
          createdAt: made.createdAt,
        };
      }),
  );

  return {
    ...newWorkspace,
    // No key is handed out here any more: a key is made by name and shown
    // once, at `/v2/keys`. The field stays, empty, for clients that read it.
    apiKey: null,
  };
};

export const updateOrgWorkspace = async (
  organizationId: string,
  targetId: string,
  input: { name?: string },
) => {
  const workspace = await db.workspace.findFirst({
    where: { id: targetId, organizationId },
    select: { id: true, slug: true },
  });
  if (!workspace) throw new ServiceError("NOT_FOUND", "Vault not found");

  if (input.name === undefined) {
    return db.workspace.update({
      where: { id: targetId },
      data: {},
      select: API_WORKSPACE_SELECT,
    });
  }

  const name = input.name.trim();
  return writeWithFreeSlug(organizationId, name, workspace, (slug) =>
    db.workspace.update({
      where: { id: targetId },
      data: { name, slug },
      select: API_WORKSPACE_SELECT,
    }),
  );
};

/** Why an organization's last vault is not deleted, as a client reads it. */
export const LAST_VAULT_ISSUE = "last_vault";
export const LAST_VAULT_MESSAGE =
  "This is the organization's last vault, so it cannot be deleted.";

export const deleteOrgWorkspace = async (
  organizationId: string,
  targetId: string,
) => {
  const workspace = await db.workspace.findFirst({
    where: { id: targetId, organizationId },
    select: { id: true },
  });
  if (!workspace) throw new ServiceError("NOT_FOUND", "Vault not found");

  const count = await db.workspace.count({ where: { organizationId } });
  if (count <= 1) {
    throw new ServiceError("CONFLICT", LAST_VAULT_MESSAGE, [
      { field: "id", issue: LAST_VAULT_ISSUE, message: LAST_VAULT_MESSAGE },
    ]);
  }

  await deleteWorkspaceAndFlushCache(targetId);
};
