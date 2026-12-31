import { db, Prisma } from "@onecli/db";
import type { AuthContext } from "../providers/types";
import { ServiceError } from "./errors";
import { requireWorkspaceManagement } from "./workspace-management-guard";
import { vaultColorOf, type VaultColor } from "../lib/vault-colors";
import { vaultLogoUrlOrNull } from "./vault-logo-service";
import { visibleWorkspacesWhere } from "./authorization-service";
import { teamHooksIfWired } from "../providers/hooks/team-hooks";
import type {
  VaultMemberTally,
  VaultMemberView,
} from "../providers/hooks/team-hooks";
import { canUseVault, roleOf } from "../providers/access-check";
import { escapeLike } from "../lib/like-escape";
import { getApps } from "../apps/registry";
import { liveSessionWhere } from "./agent-session-live";
import type { IdentityOwner, IdentityPrincipal } from "./identity-auth";
import type { PageDirection, PageOrderBy } from "../lib/openapi/cursor";
import {
  createWorkspace,
  deleteOrgWorkspace,
  updateOrgWorkspace,
} from "./workspace-service";

/**
 * Vaults, read through the `Workspace` model: new names here, the old model
 * under them.
 *
 * Who sees a vault is the workspace rule: anyone who can use it. One vault:
 * `canUseVault`. A list: the same
 * predicate the `/v1` workspace list uses (`visibleWorkspacesWhere`), the
 * query form of that check. Every query carries the caller's organization.
 * A vault in another organization is `NOT_FOUND`, never `FORBIDDEN`, so its
 * id leaks nothing.
 */

/** A paged `findMany` slice, as `pageArgs` builds it: newest first unless
 *  the list asks for `asc`. */
export interface PageSlice<W, D extends PageDirection = "desc"> {
  where: W;
  orderBy: PageOrderBy<D>;
  take: number;
}

export interface VaultView {
  id: string;
  name: string;
  slug: string | null;
  /** The vault's image, null when it has none (its lock or initials are
   *  drawn). */
  logoUrl: string | null;
  /** The colour of its default tile, drawn when it has no image. */
  color: VaultColor;
  /** Live agent sessions on the vault. */
  sessionCount: number;
  serviceCount: number;
  /** One of its apps must be signed in to again: agent sessions cannot use
   *  that service until a person reconnects it. */
  needsAttention: boolean;
  /** When the newest of those apps was refused. null: none is. */
  needsAttentionSince: Date | null;
  /** The newest gateway request on the vault, or use of one of its services
   *  not deleted. null: never used. */
  lastUsedAt: Date | null;
  createdAt: Date;
  /** The first few people who can use the vault, oldest binding first.
   *  `memberCount` is the whole number. */
  members: VaultMember[];
  memberCount: number;
  /** The caller made this vault. Always false for an identity. */
  createdByYou: boolean;
}

export type VaultMember = VaultMemberView;

/** How many members a vault lists. The count carries the rest. */
export const VAULT_MEMBERS_SHOWN = 5;

/** The person or API key that called, as the vault reads need them. */
export type VaultCaller = Pick<
  AuthContext,
  "userId" | "organizationId" | "scope" | "workspaceId"
>;

/**
 * An identity that called with its auth key. Never a person. Its
 * organization is said once, beside it, under the name a person's caller
 * uses too.
 */
export interface CallingIdentity {
  identity: IdentityOwner &
    Pick<IdentityPrincipal, "identityId" | "authKeyId" | "name">;
  organizationId: string;
}

/**
 * Who may read vaults: a person, or an identity. An identity reads the
 * vaults it reaches and is shown no people. Every vault write takes a
 * `VaultCaller`: an identity changes no vault.
 */
export type VaultReader = VaultCaller | CallingIdentity;

export const isCallingIdentity = (
  caller: VaultReader,
): caller is CallingIdentity => "identity" in caller;

/** `sessionCount` counts the vault's agent sessions that are live at `now`. */
const vaultSelect = (now: Date) =>
  ({
    id: true,
    name: true,
    slug: true,
    color: true,
    createdAt: true,
    createdByUserId: true,
    logo: { select: { key: true } },
    _count: { select: { agentSessions: { where: liveSessionWhere(now) } } },
  }) satisfies Prisma.WorkspaceSelect;

type VaultRow = Prisma.WorkspaceGetPayload<{
  select: ReturnType<typeof vaultSelect>;
}>;

/**
 * Services held in each vault: its own secrets and app connections. An
 * organization credential is in no vault.
 */
interface ServiceTally {
  count: number;
  /** When the newest of its apps that must be signed in to again was
   *  refused. null: none must. */
  needsAttentionSince: Date | null;
  lastUsedAt: Date | null;
}

const serviceCounts = async (
  organizationId: string,
  vaultIds: string[],
): Promise<Map<string, ServiceTally>> => {
  const counts = new Map<string, ServiceTally>();
  if (vaultIds.length === 0) return counts;
  const [secrets, connections] = await Promise.all([
    db.secret.groupBy({
      by: ["workspaceId"],
      where: {
        deletedAt: null,
        workspaceId: { in: vaultIds },
        scope: "workspace",
        workspace: { organizationId },
      },
      _count: { _all: true },
      _max: { lastUsedAt: true },
    }),
    db.appConnection.groupBy({
      by: ["workspaceId"],
      where: {
        deletedAt: null,
        workspaceId: { in: vaultIds },
        scope: "workspace",
        workspace: { organizationId },
      },
      _count: { _all: true },
      _max: { lastUsedAt: true, reauthRequiredAt: true },
    }),
  ]);
  for (const row of [...secrets, ...connections]) {
    if (!row.workspaceId) continue;
    const had = counts.get(row.workspaceId);
    const used = row._max.lastUsedAt;
    const last = had?.lastUsedAt ?? null;
    counts.set(row.workspaceId, {
      count: (had?.count ?? 0) + row._count._all,
      lastUsedAt: later(used, last),
      needsAttentionSince: null,
    });
  }
  // A key has no sign-in, so only the apps say this.
  for (const { workspaceId, _max } of connections) {
    const had = workspaceId ? counts.get(workspaceId) : undefined;
    if (had) had.needsAttentionSince = _max.reauthRequiredAt;
  }
  // A request through the gateway uses the vault even when it names no
  // service. One index seek per vault on (vault_id, created_at).
  const requests = await db.$queryRaw<{ id: string; at: Date | null }[]>(
    Prisma.sql`
      SELECT v.id, r.at
      FROM unnest(ARRAY[${Prisma.join(vaultIds)}]::text[]) AS v(id)
      CROSS JOIN LATERAL (
        SELECT max(created_at) AS at FROM request_logs
        WHERE vault_id = v.id
      ) r
    `,
  );
  for (const { id, at } of requests) {
    const had = counts.get(id);
    counts.set(id, {
      count: had?.count ?? 0,
      lastUsedAt: later(at, had?.lastUsedAt ?? null),
      needsAttentionSince: had?.needsAttentionSince ?? null,
    });
  }
  return counts;
};

const later = (a: Date | null, b: Date | null): Date | null =>
  a !== null && (b === null || a > b) ? a : b;

type MemberTally = VaultMemberTally;

/** The people who can use each vault, from the edition's team hooks. */
const vaultMembers = async (
  organizationId: string,
  vaultIds: string[],
): Promise<Map<string, MemberTally>> => {
  if (vaultIds.length === 0) return new Map();
  // A host that did not wire the team hooks (a hosted-edition test app
  // that registers only the routes it proves) lists no members rather
  // than failing the whole list.
  return (
    (await teamHooksIfWired()?.vaultMembers(
      organizationId,
      vaultIds,
      VAULT_MEMBERS_SHOWN,
    )) ?? new Map<string, MemberTally>()
  );
};

/** The people of these vaults, as this caller is shown them: an identity
 *  is shown none, so its answer says no members and a count of 0. */
const membersShownTo = async (
  caller: VaultReader,
  vaultIds: string[],
): Promise<Map<string, MemberTally>> =>
  isCallingIdentity(caller)
    ? new Map<string, MemberTally>()
    : vaultMembers(caller.organizationId, vaultIds);

/**
 * The name a vault is shown by: its name, else its slug, else its id. One
 * rule for every answer that names a vault, so a vault reads the same on its
 * own page and beside its agents.
 */
export const shownVaultName = (row: {
  id: string;
  name: string | null;
  slug: string | null;
}): string => row.name ?? row.slug ?? row.id;

/** The person who called, or null for an identity. */
const personOf = (caller: VaultReader): string | null =>
  isCallingIdentity(caller) ? null : caller.userId;

const toView = (
  caller: VaultReader,
  row: VaultRow,
  services: Map<string, ServiceTally>,
  members: Map<string, MemberTally>,
): VaultView => ({
  id: row.id,
  name: shownVaultName(row),
  slug: row.slug,
  logoUrl: vaultLogoUrlOrNull(row.id, row.logo),
  color: vaultColorOf(row.color),
  sessionCount: row._count.agentSessions,
  serviceCount: services.get(row.id)?.count ?? 0,
  needsAttention: Boolean(services.get(row.id)?.needsAttentionSince),
  needsAttentionSince: services.get(row.id)?.needsAttentionSince ?? null,
  lastUsedAt: services.get(row.id)?.lastUsedAt ?? null,
  createdAt: row.createdAt,
  members: members.get(row.id)?.members ?? [],
  memberCount: members.get(row.id)?.count ?? 0,
  createdByYou:
    row.createdByUserId !== null && row.createdByUserId === personOf(caller),
});

/**
 * An old key made for one workspace reaches that workspace only, on `/v2`
 * as on `/v1`.
 */
const pinnedVault = (caller: VaultCaller): string | undefined =>
  caller.scope === "workspace" ? caller.workspaceId : undefined;

/**
 * The vaults an identity reaches in its organization. A machine identity:
 * its one vault. A device: what its person can use now, asked each time,
 * so it follows its person.
 */
const identityVaultsWhere = async (
  caller: CallingIdentity,
): Promise<Prisma.WorkspaceWhereInput> => {
  const { identity, organizationId } = caller;
  if (identity.kind === "machine") {
    return { id: identity.vaultId, organizationId };
  }
  const role = await roleOf(identity.userId, organizationId);
  return {
    AND: [
      visibleWorkspacesWhere(identity.userId, organizationId, role),
      { organizationId },
    ],
  };
};

/**
 * The `where` for the vaults a caller can use in their organization. The
 * one place that says what a caller reaches: the vault reads and the agent
 * session rules are built on it. The auth middleware has already checked
 * that a person is an active member, and that an identity's key works.
 */
export const usableVaultsWhere = async (
  caller: VaultReader,
): Promise<Prisma.WorkspaceWhereInput> => {
  if (isCallingIdentity(caller)) return identityVaultsWhere(caller);
  const role = await roleOf(caller.userId, caller.organizationId);
  const visible = visibleWorkspacesWhere(
    caller.userId,
    caller.organizationId,
    role,
  );
  const pinned = pinnedVault(caller);
  return pinned
    ? { AND: [visible, { id: pinned, organizationId: caller.organizationId }] }
    : { AND: [visible, { organizationId: caller.organizationId }] };
};

/**
 * Which of these vaults the caller can use now, in no order: the fence of
 * every vault read (`usableVaultsWhere`), asked about a few ids. A vault of
 * another organization, or one the caller cannot use, is left out.
 */
export const usableVaultsAmong = async (
  caller: VaultReader,
  vaultIds: readonly string[],
): Promise<string[]> => {
  if (vaultIds.length === 0) return [];
  const vaults = await db.workspace.findMany({
    where: {
      AND: [await usableVaultsWhere(caller), { id: { in: [...vaultIds] } }],
    },
    select: { id: true },
  });
  return vaults.map((vault) => vault.id);
};

/**
 * "Contains this text, any case", as a Prisma string filter. The text is
 * what a person typed, so its `%`, `_` and `\` are escaped: Prisma passes a
 * `contains` value to LIKE as it is.
 */
const containsText = (q: string) =>
  ({ contains: escapeLike(q), mode: "insensitive" }) as const;

/**
 * The `where` for vaults whose shown name contains `q`, any case. The shown
 * name is the one `toView` picks: the name, else the slug, else the id. So
 * a search never finds a vault by text the person cannot see on it.
 */
const vaultNameContains = (q: string): Prisma.WorkspaceWhereInput => {
  const contains = containsText(q);
  return {
    OR: [
      { name: contains },
      { name: null, slug: contains },
      { name: null, slug: null, id: contains },
    ],
  };
};

/**
 * The app connections whose shown name contains `q`: its label, else (no
 * label) the app's name, else the app's id, as a service reads in a vault.
 */
const connectionNameContains = (q: string): Prisma.AppConnectionWhereInput => {
  const needle = q.toLocaleLowerCase();
  const providers = getApps()
    .filter((app) => app.name.toLocaleLowerCase().includes(needle))
    .map((app) => app.id);
  return {
    OR: [
      { label: containsText(q) },
      { label: null, provider: { in: providers } },
      { label: null, provider: containsText(q) },
    ],
  };
};

/**
 * The `where` for vaults that match a search: the vault's own shown name
 * contains `q`, or the vault holds a live service of its own (a key or an
 * app connection, not deleted) whose shown name contains `q`. So a person
 * who remembers the service but not the vault still finds the vault.
 */
const vaultMatches = (q: string): Prisma.WorkspaceWhereInput => ({
  OR: [
    vaultNameContains(q),
    {
      secrets: {
        some: { deletedAt: null, scope: "workspace", name: containsText(q) },
      },
    },
    {
      appConnections: {
        some: {
          deletedAt: null,
          scope: "workspace",
          ...connectionNameContains(q),
        },
      },
    },
  ],
});

/**
 * The vaults the caller can use, oldest first, so a new vault lands at the
 * end and the first one made stays on top. `q` narrows to the ones whose
 * name contains it, or that hold a live service whose name does. It only
 * ever narrows: the fence is `usableVaultsWhere`.
 */
export const listVaults = async (
  caller: VaultReader,
  filters: { q?: string },
  page: PageSlice<Prisma.WorkspaceWhereInput, "asc">,
): Promise<VaultView[]> => {
  const rows = await db.workspace.findMany({
    where: {
      AND: [
        page.where,
        await usableVaultsWhere(caller),
        filters.q ? vaultMatches(filters.q) : {},
      ],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: vaultSelect(new Date()),
  });
  const ids = rows.map((r) => r.id);
  const [services, members] = await Promise.all([
    serviceCounts(caller.organizationId, ids),
    membersShownTo(caller, ids),
  ]);
  return rows.map((row) => toView(caller, row, services, members));
};

const vaultNotFound = () => new ServiceError("NOT_FOUND", "Vault not found.");

/**
 * Checks the caller may use one vault of their organization. For a person:
 * `NOT_FOUND` when it is not in their organization, `FORBIDDEN` when they
 * cannot use it. For an identity there is one answer, `NOT_FOUND`, for
 * every vault it does not reach: it is told nothing about the rest of the
 * organization.
 */
export const assertVaultAccess = async (
  caller: VaultReader,
  vaultId: string,
): Promise<void> => {
  if (isCallingIdentity(caller)) {
    const reached = await db.workspace.count({
      where: {
        AND: [
          await identityVaultsWhere(caller),
          { id: vaultId, organizationId: caller.organizationId },
        ],
      },
    });
    if (reached === 0) throw vaultNotFound();
    return;
  }
  const vault = await db.workspace.findFirst({
    where: { id: vaultId, organizationId: caller.organizationId },
    select: { id: true, organizationId: true },
  });
  if (!vault) throw vaultNotFound();
  const pinned = pinnedVault(caller);
  if (
    (pinned !== undefined && pinned !== vault.id) ||
    !(await canUseVault(caller.userId, vault))
  ) {
    throw new ServiceError("FORBIDDEN", "You cannot use this vault.");
  }
};

export const getVault = async (
  caller: VaultReader,
  vaultId: string,
): Promise<VaultView> => {
  await assertVaultAccess(caller, vaultId);
  const row = await db.workspace.findFirst({
    where: { id: vaultId, organizationId: caller.organizationId },
    select: vaultSelect(new Date()),
  });
  if (!row) throw vaultNotFound();
  const [services, members] = await Promise.all([
    serviceCounts(caller.organizationId, [row.id]),
    membersShownTo(caller, [row.id]),
  ]);
  return toView(caller, row, services, members);
};

// ── Vault writes ─────────────────────────────────────────────────────────

/**
 * Makes a vault in the caller's organization, through `createWorkspace`:
 * the creator's own binding and the vault's access record come in the same
 * create. Anyone who can sign in to the organization may make one.
 */
export const createVault = async (
  caller: VaultCaller & { userEmail: string },
  name: string,
): Promise<VaultView> => {
  // A key made for one workspace reaches that workspace only.
  if (pinnedVault(caller) !== undefined) {
    throw new ServiceError(
      "FORBIDDEN",
      "This key reaches one vault only and cannot make another.",
    );
  }
  const made = await createWorkspace(
    caller.userId,
    caller.userEmail,
    name,
    caller.organizationId,
  );
  return getVault(caller, made.id);
};

/**
 * Renames a vault the caller can use. Another vault may hold the same name:
 * the two keep different slugs.
 */
export const renameVault = async (
  caller: VaultCaller,
  vaultId: string,
  name: string,
): Promise<VaultView> => {
  await assertVaultAccess(caller, vaultId);
  // Renaming is managing, not using: an owner sharing row or an org admin,
  // as on `/v1`. 403 for a plain shared-in member.
  await requireWorkspaceManagement(caller, vaultId);
  await updateOrgWorkspace(caller.organizationId, vaultId, { name });
  return getVault(caller, vaultId);
};

/** Who may change a vault's image: anyone who may manage it, as renaming. */
export const assertVaultLogoAccess = async (
  caller: VaultCaller,
  vaultId: string,
): Promise<void> => {
  await assertVaultAccess(caller, vaultId);
  await requireWorkspaceManagement(caller, vaultId);
};

/**
 * Deletes a vault the caller may manage, through `deleteOrgWorkspace`: its
 * agent sessions, services, rules and access record go, and its keys are flushed from
 * the gateway. The organization's last vault cannot go.
 */
export const deleteVault = async (
  caller: VaultCaller,
  vaultId: string,
): Promise<{ id: string; name: string }> => {
  const vault = await getVault(caller, vaultId);
  // Deleting is managing, not using: as rename above.
  await requireWorkspaceManagement(caller, vaultId);
  await deleteOrgWorkspace(caller.organizationId, vaultId);
  return { id: vault.id, name: vault.name };
};
