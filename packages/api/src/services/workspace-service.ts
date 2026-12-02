import { Prisma, db } from "@onecli/db";
import { ServiceError } from "./errors";
import { generateWorkspaceId } from "../lib/ids";
import {
  activeMembershipWhere,
  slugify,
  randomSlugTail,
} from "./organization-service";
import { visibleWorkspacesWhere } from "./authorization-service";
import { vaultsManagedBy } from "../providers/access-check";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { createVaultInTx } from "./access-profile-service";
import { dropPrincipalFromPolicyInTx } from "./policy-service";
import type { OrgRole } from "../providers";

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
  await tx.agent.deleteMany({ where: { workspaceId } });
  await tx.appConnection.deleteMany({ where: { workspaceId } });
  await tx.secret.deleteMany({ where: { workspaceId } });
  await tx.appConfig.deleteMany({ where: { workspaceId } });
  await tx.vaultConnection.deleteMany({ where: { workspaceId } });
  await tx.onboardingSurvey.deleteMany({ where: { workspaceId } });
  await tx.auditLog.deleteMany({ where: { workspaceId } });
  // An old key tied to this workspace is turned off,
  // not deleted: its row stays for the audit trail. It could reach only
  // this workspace, so it has nothing left to reach.
  await tx.managingKey.updateMany({
    where: { legacyWorkspaceId: workspaceId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  // The vault's access profile goes with it. Deleting the vault would only
  // drop the link and leave the profile behind; deleting the profile takes
  // the link, its agent rows and its rule identities.
  await tx.accessProfile.deleteMany({
    where: { vault: { vaultId: workspaceId } },
  });
  await tx.workspace.delete({ where: { id: workspaceId } });
  return organizationIds;
};

export interface WorkspaceOwner {
  name: string | null;
  email: string | null;
  isCurrentUser: boolean;
}

export interface WorkspaceListItem {
  id: string;
  name: string | null;
  slug: string | null;
  createdAt: Date;
  agentCount: number;
  resourceCount: number;
  owner: WorkspaceOwner | null;
  /**
   * Whether the current user may manage the workspace (rename / delete / share),
   * as the access check answers it. Drives whether the card shows management
   * controls; the API enforces it independently.
   */
  canManage: boolean;
}

/**
 * Index `groupBy({ by: ["organizationId"] })` rows into an orgId→count map.
 * The null-org group can't occur here (we always filter on a concrete set of
 * org ids), but is dropped defensively so the map key stays a plain string.
 */
const countsByOrg = (
  groups: { organizationId: string | null; _count: { _all: number } }[],
): Map<string, number> =>
  new Map(
    groups.flatMap((g) =>
      g.organizationId ? [[g.organizationId, g._count._all] as const] : [],
    ),
  );

/**
 * Total resources a workspace can actually use: its own workspace-scoped secrets
 * and connected app connections, plus the organization-scoped ("global") ones
 * every workspace in the org inherits. Inherited counts are passed in as per-org
 * maps so a single org-level aggregation applies to all of an org's workspaces.
 */
export const sumWorkspaceResources = (
  workspace: {
    organizationId: string;
    secretCount: number;
    connectionCount: number;
  },
  orgSecretCounts: ReadonlyMap<string, number>,
  orgConnectionCounts: ReadonlyMap<string, number>,
): number =>
  workspace.secretCount +
  workspace.connectionCount +
  (orgSecretCounts.get(workspace.organizationId) ?? 0) +
  (orgConnectionCounts.get(workspace.organizationId) ?? 0);

/**
 * Resolve a workspace's owner (its creator) for display. Prefers the live
 * `createdByUser` relation for name/email, falling back to the denormalized
 * `createdByUserEmail` if the creator's user row is gone. Returns `null` for
 * legacy workspaces with no recorded creator, so callers can omit the indicator.
 */
export const resolveWorkspaceOwner = (
  workspace: {
    createdByUserId: string | null;
    createdByUserEmail: string | null;
    createdByUser: { name: string | null; email: string | null } | null;
  },
  currentUserId: string,
): WorkspaceOwner | null => {
  if (!workspace.createdByUserId) return null;
  return {
    name: workspace.createdByUser?.name ?? null,
    email:
      workspace.createdByUser?.email ?? workspace.createdByUserEmail ?? null,
    isCurrentUser: workspace.createdByUserId === currentUserId,
  };
};

/**
 * List the user's workspaces with a count of agents and of usable resources.
 * "Resources" folds workspace-scoped secrets + connected app connections together
 * with the organization-scoped (global) ones the workspace inherits, so the card
 * reflects what the workspace can actually access — not just what was created
 * directly on it. Scope rules mirror services/counts-service.ts (the source of
 * truth): workspace + organization scope, connected connections, all secret
 * types.
 */
export const listWorkspaces = async (
  userId: string,
  organizationId?: string,
  role?: OrgRole | null,
): Promise<WorkspaceListItem[]> => {
  let orgIds: string[];

  if (organizationId) {
    orgIds = [organizationId];
  } else {
    const memberships = await db.organizationMember.findMany({
      where: { userId, ...activeMembershipWhere },
      select: { organizationId: true },
    });
    if (memberships.length === 0) return [];
    orgIds = memberships.map((m) => m.organizationId);
  }

  const where: Prisma.WorkspaceWhereInput =
    organizationId !== undefined
      ? visibleWorkspacesWhere(userId, organizationId, role ?? null)
      : // Defensive multi-org fallback (the sole caller passes a defined org).
        // With no standing given, each organization is asked at the lowest
        // one, so the fallback never shows more than a plain member sees.
        {
          OR: orgIds.map((id) => visibleWorkspacesWhere(userId, id, "member")),
        };

  // Org-scoped secrets/connections are shared by every workspace in the org, so
  // aggregate them once per org rather than per workspace — three queries total,
  // no N+1, regardless of how many workspaces or orgs are involved.
  const [workspaces, orgSecretGroups, orgConnectionGroups] = await Promise.all([
    db.workspace.findMany({
      where,
      select: {
        id: true,
        name: true,
        slug: true,
        createdAt: true,
        organizationId: true,
        createdByUserId: true,
        createdByUserEmail: true,
        createdByUser: { select: { name: true, email: true } },
        _count: {
          select: {
            agents: true,
            secrets: true,
            appConnections: { where: { status: "connected" } },
          },
        },
      },
      orderBy: { createdAt: "asc" },
    }),
    db.secret.groupBy({
      by: ["organizationId"],
      where: {
        deletedAt: null,
        organizationId: { in: orgIds },
        scope: "organization",
      },
      _count: { _all: true },
    }),
    db.appConnection.groupBy({
      by: ["organizationId"],
      where: {
        deletedAt: null,
        organizationId: { in: orgIds },
        scope: "organization",
        status: "connected",
      },
      _count: { _all: true },
    }),
  ]);

  const orgSecretCounts = countsByOrg(orgSecretGroups);
  const orgConnectionCounts = countsByOrg(orgConnectionGroups);

  // Which of these the viewer may manage: the access check's answer, in one
  // read for the whole list (matches `canManageWorkspace` on the API).
  const managed = await vaultsManagedBy(
    userId,
    role ?? null,
    workspaces.map((p) => p.id),
  );

  return workspaces.map((p) => ({
    id: p.id,
    name: p.name,
    slug: p.slug,
    createdAt: p.createdAt,
    agentCount: p._count.agents,
    resourceCount: sumWorkspaceResources(
      {
        organizationId: p.organizationId,
        secretCount: p._count.secrets,
        connectionCount: p._count.appConnections,
      },
      orgSecretCounts,
      orgConnectionCounts,
    ),
    owner: resolveWorkspaceOwner(p, userId),
    canManage: managed.has(p.id),
  }));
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
const MAX_WORKSPACE_NAME_LEN = 50;

const validateWorkspaceName = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_WORKSPACE_NAME_LEN) {
    throw new Error(
      `Workspace name must be at least ${MIN_WORKSPACE_NAME_LEN} characters`,
    );
  }
  if (trimmed.length > MAX_WORKSPACE_NAME_LEN) {
    throw new Error(
      `Workspace name must be at most ${MAX_WORKSPACE_NAME_LEN} characters`,
    );
  }
  if (!/[a-z0-9]/i.test(trimmed)) {
    throw new Error(
      "Workspace name must contain at least one letter or number",
    );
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
  const base = slugify(name) || "workspace";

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
      "Could not give this workspace a free slug. Try again.",
    );
  }
};

export const createWorkspace = async (
  userId: string,
  userEmail: string,
  rawName: string,
  organizationId: string,
) => {
  const name = validateWorkspaceName(rawName);

  const baseSlug = slugify(name) || "workspace";
  const slug = `${baseSlug}-${randomSlugTail()}`;

  // One transaction: the build's "vault was made" step lands with the vault.
  return db.$transaction(async (tx) => {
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
  });
};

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
} as const;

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
  if (!workspace) throw new ServiceError("NOT_FOUND", "Workspace not found");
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

/**
 * A personal vault keeps its name and is never deleted by hand: it goes
 * only when its person leaves the organization. The words a refusal says.
 */
export const PERSONAL_VAULT_FIXED =
  "A personal vault cannot be renamed or deleted.";

export const updateOrgWorkspace = async (
  organizationId: string,
  targetId: string,
  input: { name?: string },
) => {
  const workspace = await db.workspace.findFirst({
    where: { id: targetId, organizationId },
    select: { id: true, slug: true, personalUserId: true },
  });
  if (!workspace) throw new ServiceError("NOT_FOUND", "Workspace not found");
  if (workspace.personalUserId !== null) {
    throw new ServiceError("FORBIDDEN", PERSONAL_VAULT_FIXED);
  }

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

export const deleteOrgWorkspace = async (
  organizationId: string,
  targetId: string,
) => {
  const workspace = await db.workspace.findFirst({
    where: { id: targetId, organizationId },
    select: { id: true, personalUserId: true },
  });
  if (!workspace) throw new ServiceError("NOT_FOUND", "Workspace not found");
  if (workspace.personalUserId !== null) {
    throw new ServiceError("FORBIDDEN", PERSONAL_VAULT_FIXED);
  }

  const count = await db.workspace.count({ where: { organizationId } });
  if (count <= 1) {
    throw new ServiceError(
      "BAD_REQUEST",
      "Cannot delete the only workspace in the organization",
    );
  }

  await deleteWorkspaceAndFlushCache(targetId);
};
