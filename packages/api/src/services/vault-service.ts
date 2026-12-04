import { db, Prisma } from "@onecli/db";
import type { AuthContext } from "../providers/types";
import { ServiceError } from "./errors";
import { requireWorkspaceManagement } from "./workspace-management-guard";
import { vaultLogoUrlOrNull } from "./vault-logo-service";
import { visibleWorkspacesWhere } from "./authorization-service";
import { teamHooksIfWired } from "../providers/hooks/team-hooks";
import type {
  VaultMemberTally,
  VaultMemberView,
} from "../providers/hooks/team-hooks";
import { canUseVault, roleOf } from "../providers/access-check";
import { LAST_SEEN_WINDOW_MS } from "../lib/agent-activity";
import { escapeLike } from "../lib/like-escape";
import { getApps } from "../apps/registry";
import type {
  PageDirection,
  PageOrderBy,
  PagePosition,
} from "../lib/openapi/cursor";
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
  /**
   * Whether the vault is the caller's personal vault: the vault row names
   * its person (`personal_user_id`). Nobody is shown another person's, so a
   * vault the caller sees with `true` is always their own.
   */
  personal: boolean;
  /** The vault's image, null when it has none (its lock or initials are
   *  drawn). */
  logoUrl: string | null;
  agentCount: number;
  itemCount: number;
  /** The newest gateway request on the vault, or use of one of its items
   *  not deleted. null: never used. */
  lastUsedAt: Date | null;
  createdAt: Date;
  /** The first few people who can use the vault, oldest binding first.
   *  `memberCount` is the whole number. */
  members: VaultMember[];
  memberCount: number;
}

export type VaultMember = VaultMemberView;

/** How many members a vault lists. The count carries the rest. */
export const VAULT_MEMBERS_SHOWN = 5;

/** The caller, as the vault reads need it. */
export type VaultCaller = Pick<
  AuthContext,
  "userId" | "organizationId" | "scope" | "workspaceId"
>;

const vaultSelect = {
  id: true,
  name: true,
  slug: true,
  personalUserId: true,
  createdAt: true,
  logo: { select: { key: true } },
  _count: { select: { agents: true } },
} satisfies Prisma.WorkspaceSelect;

type VaultRow = Prisma.WorkspaceGetPayload<{ select: typeof vaultSelect }>;

/**
 * Items held in each vault: its own secrets and app connections. An
 * organization credential is in no vault until the data move copies it in.
 */
interface ItemTally {
  count: number;
  lastUsedAt: Date | null;
}

const itemCounts = async (
  organizationId: string,
  vaultIds: string[],
): Promise<Map<string, ItemTally>> => {
  const counts = new Map<string, ItemTally>();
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
      _max: { lastUsedAt: true },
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
    });
  }
  // A request through the gateway uses the vault even when it names no
  // item. One index seek per vault on (vault_id, created_at).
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
    });
  }
  return counts;
};

const later = (a: Date | null, b: Date | null): Date | null =>
  a !== null && (b === null || a > b) ? a : b;

type MemberTally = VaultMemberTally;

/**
 * The people who can use each vault, from the edition's team hooks: the
 * personal vault's own person is added here, whatever the hooks say, so a
 * personal vault always shows its owner.
 */
const vaultMembers = async (
  organizationId: string,
  vaultIds: string[],
): Promise<Map<string, MemberTally>> => {
  if (vaultIds.length === 0) return new Map();
  // A host that did not wire the team hooks (a hosted-edition test app
  // that registers only the routes it proves) lists no members rather
  // than failing the whole list.
  const tallies =
    (await teamHooksIfWired()?.vaultMembers(
      organizationId,
      vaultIds,
      VAULT_MEMBERS_SHOWN,
    )) ?? new Map<string, MemberTally>();
  const personal = await db.workspace.findMany({
    where: {
      id: { in: vaultIds },
      organizationId,
      personalUserId: { not: null },
    },
    select: {
      id: true,
      personalUser: {
        select: { id: true, name: true, email: true, image: true },
      },
    },
  });
  for (const row of personal) {
    const u = row.personalUser;
    if (!u) continue;
    tallies.set(row.id, {
      members: [
        { id: u.id, name: u.name ?? u.email, email: u.email, image: u.image },
      ],
      count: 1,
    });
  }
  return tallies;
};

/**
 * The name a vault is shown by: its name, else its slug, else its id. One
 * rule for every answer that names a vault, so a vault reads the same on its
 * own page and beside its agents.
 */
const shownVaultName = (row: {
  id: string;
  name: string | null;
  slug: string | null;
}): string => row.name ?? row.slug ?? row.id;

const toView = (
  row: VaultRow,
  items: Map<string, ItemTally>,
  members: Map<string, MemberTally>,
): VaultView => ({
  id: row.id,
  name: shownVaultName(row),
  slug: row.slug,
  personal: row.personalUserId !== null,
  logoUrl: vaultLogoUrlOrNull(row.id, row.logo),
  agentCount: row._count.agents,
  itemCount: items.get(row.id)?.count ?? 0,
  lastUsedAt: items.get(row.id)?.lastUsedAt ?? null,
  createdAt: row.createdAt,
  members: members.get(row.id)?.members ?? [],
  memberCount: members.get(row.id)?.count ?? 0,
});

/**
 * An old key made for one workspace reaches that workspace only, on `/v2`
 * as on `/v1`.
 */
const pinnedVault = (caller: VaultCaller): string | undefined =>
  caller.scope === "workspace" ? caller.workspaceId : undefined;

/**
 * The `where` for the vaults a caller can use in their organization. The
 * auth middleware has already checked the caller is an active member.
 */
export const usableVaultsWhere = async (
  caller: VaultCaller,
): Promise<Prisma.WorkspaceWhereInput> => {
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
 * label) the app's name, else the app's id, as an item reads in a vault.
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
 * contains `q`, or the vault holds a live item of its own (a key or an
 * app connection, not deleted) whose shown name contains `q`. So a person
 * who remembers the item but not the vault still finds the vault.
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
 * name contains it, or that hold a live item whose name does; `personal` to
 * the caller's personal vault (`true`) or to the others (`false`). Both only
 * ever narrow: the fence is `usableVaultsWhere`.
 */
export const listVaults = async (
  caller: VaultCaller,
  filters: { q?: string; personal?: boolean },
  page: PageSlice<Prisma.WorkspaceWhereInput, "asc">,
): Promise<VaultView[]> => {
  const rows = await db.workspace.findMany({
    where: {
      AND: [
        page.where,
        await usableVaultsWhere(caller),
        filters.q ? vaultMatches(filters.q) : {},
        filters.personal === undefined
          ? {}
          : filters.personal
            ? { personalUserId: caller.userId }
            : { personalUserId: null },
      ],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: vaultSelect,
  });
  const ids = rows.map((r) => r.id);
  const [items, members] = await Promise.all([
    itemCounts(caller.organizationId, ids),
    vaultMembers(caller.organizationId, ids),
  ]);
  return rows.map((row) => toView(row, items, members));
};

const vaultNotFound = () => new ServiceError("NOT_FOUND", "Vault not found.");

/**
 * Checks the caller may use one vault of their organization. `NOT_FOUND`
 * when it is not in their organization, `FORBIDDEN` when they cannot use it.
 */
export const assertVaultAccess = async (
  caller: VaultCaller,
  vaultId: string,
): Promise<void> => {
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
  caller: VaultCaller,
  vaultId: string,
): Promise<VaultView> => {
  await assertVaultAccess(caller, vaultId);
  const row = await db.workspace.findFirst({
    where: { id: vaultId, organizationId: caller.organizationId },
    select: vaultSelect,
  });
  if (!row) throw vaultNotFound();
  const [items, members] = await Promise.all([
    itemCounts(caller.organizationId, [row.id]),
    vaultMembers(caller.organizationId, [row.id]),
  ]);
  return toView(row, items, members);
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

/**
 * Who may change a vault's image: anyone who may manage it, as renaming,
 * and on a personal vault its own person. Nobody manages a personal vault,
 * but its person is the only one who can use it, so they may dress it.
 */
export const assertVaultLogoAccess = async (
  caller: VaultCaller,
  vaultId: string,
): Promise<void> => {
  await assertVaultAccess(caller, vaultId);
  const row = await db.workspace.findFirst({
    where: { id: vaultId, organizationId: caller.organizationId },
    select: { personalUserId: true },
  });
  if (row?.personalUserId === caller.userId) return;
  await requireWorkspaceManagement(caller, vaultId);
};

/**
 * Deletes a vault the caller may manage, through `deleteOrgWorkspace`: its
 * agents, items, rules and access record go, and its keys are flushed from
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

// ── Agents on a vault ───────────────────────────────────────────────────

/** Who made an agent. A label: nothing is allowed or refused by it. */
export interface AgentCreatedBy {
  via: "key" | "session" | "connect" | "signup";
  /**
   * The member's name, else their email. For `connect`: the person who
   * made the token. null: no longer a member, or not known.
   */
  person: string | null;
  /** The key's name: for `key`, and for `connect` when a key made the token. */
  keyName: string | null;
  /**
   * For `key`, when that key is the caller's own. While it is `live` its
   * holder can connect the agent again, until the caller revokes it.
   * `login`: `onecli login` made it, and `agentKind` is the agent that
   * signed in with it. null otherwise, so nobody learns another person's
   * key id.
   */
  yourKey: {
    id: string;
    login: boolean;
    agentKind: string | null;
    live: boolean;
  } | null;
}

/** The vault an agent is on, as the caller sees it. */
export interface AgentVaultView {
  id: string;
  /** The shown name: as `VaultView.name`. */
  name: string;
  /** The caller's own personal vault. Nobody can use another person's,
   * so no agent of one is ever read. */
  personal: boolean;
  /** As `VaultView.logoUrl`. */
  logoUrl: string | null;
}

export interface VaultAgentView {
  id: string;
  name: string;
  vaultId: string;
  vault: AgentVaultView;
  /** What the agent runs on. null for an agent from before 3.0. */
  runtime: string | null;
  /** A short lowercase label. null: not known. */
  provider: string | null;
  /** Which agent this is, as it said itself. null: not known. */
  kind: string | null;
  /** null for an agent from before 3.0, which has no credential row. */
  createdBy: AgentCreatedBy | null;
  lastSeenAt: Date | null;
  createdAt: Date;
  /** When the agent's credential stops by itself. null: it does not. */
  expiresAt: Date | null;
  /** `expired`: its credential's expiry has passed. It stays listed. */
  status: "active" | "expired";
}

const agentSelect = {
  id: true,
  name: true,
  workspaceId: true,
  runtime: true,
  provider: true,
  kind: true,
  createdAt: true,
  // The agent's vault, for its name. No read below answers before the
  // caller is checked for that vault, so naming it tells nothing new.
  workspace: {
    select: {
      id: true,
      name: true,
      slug: true,
      personalUserId: true,
      logo: { select: { key: true } },
    },
  },
  // The agent's credentials, oldest first: the first says who made the
  // agent, the one not turned off is live. Never a hash.
  credentials: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      expiresAt: true,
      revokedAt: true,
      createdVia: true,
      createdBy: true,
    },
  },
} satisfies Prisma.AgentSelect;

type AgentRow = Prisma.AgentGetPayload<{ select: typeof agentSelect }>;

const CREATED_VIA = ["key", "session", "connect", "signup"] as const;

const isCreatedVia = (value: string): value is AgentCreatedBy["via"] =>
  CREATED_VIA.some((via) => via === value);

/**
 * Who made each agent, from its first credential. Three reads at most,
 * each fenced by the organization in its own `where`: the connect tokens,
 * the keys and the members the credentials name. A token, key or person
 * of another organization is not found, and reads as not known. A key is
 * the caller's own (`yourKey`) only when it is their user's.
 */
const createdByOf = async (
  caller: Pick<VaultCaller, "organizationId" | "userId">,
  rows: AgentRow[],
): Promise<Map<string, AgentCreatedBy>> => {
  const { organizationId } = caller;
  const made = new Map<string, AgentCreatedBy>();
  const first = rows.flatMap((row) => {
    const credential = row.credentials[0];
    return credential && isCreatedVia(credential.createdVia)
      ? [
          {
            agentId: row.id,
            via: credential.createdVia,
            by: credential.createdBy,
          },
        ]
      : [];
  });
  if (first.length === 0) return made;
  const ids = (via: AgentCreatedBy["via"]) => [
    ...new Set(first.filter((f) => f.via === via).map((f) => f.by)),
  ];

  const tokenIds = ids("connect");
  const tokens =
    tokenIds.length === 0
      ? []
      : await db.connectToken.findMany({
          where: { organizationId, tokenId: { in: tokenIds } },
          select: {
            tokenId: true,
            createdByUserId: true,
            createdByKeyId: true,
          },
        });
  const tokenById = new Map(tokens.map((t) => [t.tokenId, t]));

  const keyIds = [
    ...new Set([
      ...ids("key"),
      ...tokens.flatMap((t) => (t.createdByKeyId ? [t.createdByKeyId] : [])),
    ]),
  ];
  const keys =
    keyIds.length === 0
      ? []
      : await db.managingKey.findMany({
          where: { organizationId, id: { in: keyIds } },
          select: {
            id: true,
            name: true,
            userId: true,
            createdVia: true,
            agentKind: true,
            revokedAt: true,
            expiresAt: true,
          },
        });
  const keyById = new Map(keys.map((k) => [k.id, k]));
  const now = new Date();
  const yourKeyOf = (
    key: (typeof keys)[number] | undefined,
  ): AgentCreatedBy["yourKey"] =>
    key && key.userId === caller.userId
      ? {
          id: key.id,
          login: key.createdVia === "cli_login",
          agentKind: key.agentKind,
          live:
            key.revokedAt === null &&
            (key.expiresAt === null || key.expiresAt > now),
        }
      : null;

  const userIds = [
    ...new Set([
      ...ids("session"),
      ...ids("signup"),
      ...keys.map((k) => k.userId),
      ...tokens.flatMap((t) => (t.createdByUserId ? [t.createdByUserId] : [])),
    ]),
  ];
  const members =
    userIds.length === 0
      ? []
      : await db.organizationMember.findMany({
          where: { organizationId, userId: { in: userIds } },
          select: {
            userId: true,
            userEmail: true,
            user: { select: { name: true } },
          },
        });
  const personById = new Map(
    members.map((m) => [m.userId, m.user.name?.trim() || m.userEmail]),
  );
  const person = (userId: string | null | undefined) =>
    (userId ? personById.get(userId) : undefined) ?? null;

  for (const { agentId, via, by } of first) {
    if (via === "connect") {
      const token = tokenById.get(by);
      const key = token?.createdByKeyId
        ? keyById.get(token.createdByKeyId)
        : undefined;
      made.set(agentId, {
        via,
        person: person(token?.createdByUserId),
        keyName: key?.name ?? null,
        // An agent made with a token never held the key.
        yourKey: null,
      });
    } else if (via === "key") {
      const key = keyById.get(by);
      made.set(agentId, {
        via,
        person: person(key?.userId),
        keyName: key?.name ?? null,
        yourKey: yourKeyOf(key),
      });
    } else {
      made.set(agentId, {
        via,
        person: person(by),
        keyName: null,
        yourKey: null,
      });
    }
  }
  return made;
};

/** Who is asking for the agents they made: a key, or a person. */
export interface AgentMaker {
  userId: string;
  /**
   * Set when the caller used a key: only that key's agents are theirs.
   * Unset for a session, which answers for its person.
   */
  keyId?: string;
}

/**
 * A bounded page of the caller's made agents, before access filtering.
 * SQL keysets over maker matches, never all visible agents. Every table
 * read is fenced by organization; Prisma remains the vault-access authority.
 */
const agentPageMadeBy = async (
  organizationId: string,
  maker: AgentMaker,
  position: PagePosition | undefined,
  take: number,
  filters: { vaultId?: string; q?: string; since?: Date },
): Promise<PagePosition[]> => {
  const madeWhere =
    maker.keyId !== undefined
      ? Prisma.sql`
        (c.created_via = 'key' AND c.created_by = ${maker.keyId})
        OR (c.created_via = 'connect' AND EXISTS (
          SELECT 1 FROM connect_tokens t
          WHERE t.token_id = c.created_by
            AND t.organization_id = ${organizationId}
            AND t.created_by_key_id = ${maker.keyId}
            AND t.single_use = true
        ))`
      : Prisma.sql`
        (c.created_via IN ('session', 'signup') AND c.created_by = ${maker.userId})
        OR (c.created_via = 'key' AND EXISTS (
          SELECT 1 FROM managing_keys k
          WHERE k.id = c.created_by
            AND k.organization_id = ${organizationId}
            AND k.user_id = ${maker.userId}
        ))
        OR (c.created_via = 'connect' AND EXISTS (
          SELECT 1 FROM connect_tokens t
          WHERE t.token_id = c.created_by
            AND t.organization_id = ${organizationId}
            AND t.created_by_user_id = ${maker.userId}
        ))`;
  return db.$queryRaw<PagePosition[]>(Prisma.sql`
    SELECT DISTINCT a.id, a.created_at AS "createdAt"
    FROM agent_credentials c
    JOIN agents a ON a.id = c.agent_id
    JOIN vaults w ON w.id = a.vault_id
      AND w.organization_id = ${organizationId}
    WHERE c.organization_id = ${organizationId}
      AND (${madeWhere})
    ${position ? Prisma.sql`AND (a.created_at, a.id) < (${position.createdAt.toISOString().slice(0, 23)}::timestamp, ${position.id})` : Prisma.empty}
    ${filters.vaultId ? Prisma.sql`AND a.vault_id = ${filters.vaultId}` : Prisma.empty}
    ${filters.q ? Prisma.sql`AND a.name ILIKE ${`%${escapeLike(filters.q)}%`}` : Prisma.empty}
    ${filters.since ? Prisma.sql`AND a.created_at >= ${filters.since.toISOString().slice(0, 23)}::timestamp` : Prisma.empty}
    ORDER BY a.created_at DESC, a.id DESC
    LIMIT ${take}
  `);
};

/**
 * The newest gateway request of each agent inside the last-seen window,
 * the same bounded read as the `/v1` agent list.
 */
const lastSeenOf = async (
  rows: AgentRow[],
): Promise<Map<string, Date | null>> => {
  const seen = new Map<string, Date | null>();
  if (rows.length === 0) return seen;
  const groups = await db.requestLog.groupBy({
    by: ["agentId"],
    where: {
      agentId: { in: rows.map((r) => r.id) },
      // The agents were read inside the caller's organization, so their
      // vault ids are its vaults.
      workspaceId: { in: [...new Set(rows.map((r) => r.workspaceId))] },
      createdAt: { gte: new Date(Date.now() - LAST_SEEN_WINDOW_MS) },
    },
    _max: { createdAt: true },
  });
  for (const g of groups) seen.set(g.agentId, g._max?.createdAt ?? null);
  return seen;
};

const toAgentView = (
  row: AgentRow,
  seen: Map<string, Date | null>,
  made: Map<string, AgentCreatedBy>,
  now: Date = new Date(),
): VaultAgentView => {
  const expiresAt =
    row.credentials.find((c) => c.revokedAt === null)?.expiresAt ?? null;
  return {
    id: row.id,
    name: row.name,
    // Until the data move writes the links, `agents.vault_id` is the
    // agent's vault: the column keeps meaning the vault.
    vaultId: row.workspaceId,
    vault: {
      id: row.workspace.id,
      name: shownVaultName(row.workspace),
      personal: row.workspace.personalUserId !== null,
      logoUrl: vaultLogoUrlOrNull(row.workspace.id, row.workspace.logo),
    },
    runtime: row.runtime,
    provider: row.provider,
    kind: row.kind,
    createdBy: made.get(row.id) ?? null,
    lastSeenAt: seen.get(row.id) ?? null,
    createdAt: row.createdAt,
    expiresAt,
    status:
      expiresAt !== null && expiresAt.getTime() <= now.getTime()
        ? "expired"
        : "active",
  };
};

/**
 * Agents on the vaults the caller can use, newest first. `vaultId` narrows
 * to one vault (checked like `getVault`), `q` to names that contain it,
 * `since` to the agents made at or after it, `madeBy` to the agents that
 * caller made. `madeBy` only narrows: an agent on a vault the caller cannot
 * use is never listed.
 */
export const listVaultAgents = async (
  caller: VaultCaller,
  filters: { vaultId?: string; q?: string; since?: Date; madeBy?: AgentMaker },
  page: PageSlice<Prisma.AgentWhereInput>,
  position?: PagePosition,
): Promise<VaultAgentView[]> => {
  if (filters.vaultId) await assertVaultAccess(caller, filters.vaultId);
  const usable = await usableVaultsWhere(caller);
  const where: Prisma.AgentWhereInput = {
    AND: [
      page.where,
      {
        workspace: {
          AND: [usable, { organizationId: caller.organizationId }],
        },
      },
      filters.vaultId ? { workspaceId: filters.vaultId } : {},
      filters.q ? { name: containsText(filters.q) } : {},
      filters.since ? { createdAt: { gte: filters.since } } : {},
    ],
  };
  let rows: AgentRow[];
  if (filters.madeBy) {
    rows = [];
    // Drive from this maker's credentials, with cursor/order/LIMIT in SQL.
    // Only a bounded candidate page crosses the wire. Prisma applies the
    // exact existing vault-access predicate before any candidate is shown.
    // Continue only if access filtering dropped rows from a full batch.
    let after = position;
    while (rows.length < page.take) {
      const candidates = await agentPageMadeBy(
        caller.organizationId,
        filters.madeBy,
        after,
        page.take,
        filters,
      );
      if (candidates.length === 0) break;
      const allowed = await db.agent.findMany({
        where: {
          AND: [where, { id: { in: candidates.map((row) => row.id) } }],
        },
        orderBy: page.orderBy,
        take: page.take,
        select: agentSelect,
      });
      rows.push(...allowed.slice(0, page.take - rows.length));
      const last = candidates.at(-1);
      if (!last || candidates.length < page.take) break;
      after = last;
    }
  } else {
    rows = await db.agent.findMany({
      where,
      orderBy: page.orderBy,
      take: page.take,
      select: agentSelect,
    });
  }
  const [seen, made] = await Promise.all([
    lastSeenOf(rows),
    createdByOf(caller, rows),
  ]);
  return rows.map((row) => toAgentView(row, seen, made));
};

/**
 * One agent. `NOT_FOUND` outside the caller's organization, `FORBIDDEN`
 * when they cannot use its vault.
 */
export const getVaultAgent = async (
  caller: VaultCaller,
  agentId: string,
): Promise<VaultAgentView> => {
  const row = await db.agent.findFirst({
    where: {
      id: agentId,
      workspace: { organizationId: caller.organizationId },
    },
    select: agentSelect,
  });
  if (!row) throw new ServiceError("NOT_FOUND", "Agent not found.");
  await assertVaultAccess(caller, row.workspaceId);
  // After the access check: who made an agent is told only to a caller
  // who can use its vault.
  const [seen, made] = await Promise.all([
    lastSeenOf([row]),
    createdByOf(caller, [row]),
  ]);
  return toAgentView(row, seen, made);
};
