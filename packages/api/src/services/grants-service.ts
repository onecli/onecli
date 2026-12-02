import { db, Prisma } from "@onecli/db";
import { ServiceError } from "./errors";
import { inTx } from "./audit-service";
import { getRuleActionGate } from "../providers";
import { getItemLinkHooks } from "../providers/hooks/item-link-hooks";
import {
  assertToolIdsValid,
  catalogToolIds,
} from "../apps/app-permissions/validate";
import type { AccessLimitInput } from "../validations/policy";
import { loadInjectionRules } from "./policy-simulate/load-rules";
import {
  agentProfilesOf,
  NO_ACCESS_PROFILE,
  principalsForAgent,
  resolvePrincipalSet,
} from "./policy-simulate/principal-set";
import { grantedSecretSelection } from "./policy-reflect/injection";
import {
  gatedActions,
  lockScope,
  PERMISSION_SOURCE,
  publishDraftInTx,
  type PolicyScopeBase,
} from "./policy-service";
import { defaultConnectionGrant, GRANT_SOURCE } from "./grants-compile";
import {
  assertPermissionWrite,
  deleteItemPermissionsInTx,
  itemPermissionsFrom,
  loadVaultPermissionRules,
  toolsWithOwnRow,
  writeItemPermissionsInTx,
  type ItemPermissions,
  type PermissionItem,
  type PermissionWrite,
} from "./permission-service";
import {
  connectionGrantToWrite,
  grantOfPermissions,
  permissionsOfWrite,
  RESOURCES_ON_PROFILE,
  samePermissions,
  writeOfPermissions,
} from "./grants-profile";
import { logger } from "../lib/logger";
import type {
  ConnectionGrantInput,
  ConnectionGrantRequest,
  UnlistedChoice,
} from "../validations/grants";

/**
 * The attach-model grants surface, on the vault model.
 *
 * An agent's grants are its vault's permissions: `source: "permission"`
 * rows on the vault's hidden access profile, shared by every agent on the
 * vault (`permission-service`). This keeps the `/v1` grant routes, the
 * attach toggles and the automatic attaches working: a grant write becomes
 * a permission write for the whole vault, and a grant read is the vault's
 * permissions in grant form (`grants-profile`). An agent with no profile
 * row has no access: it reads as holding nothing, and a write for it is
 * refused (409).
 *
 * Writes run in one transaction under the vault's advisory lock: delete the
 * item's permission rows, write the new ones behind every rule there, then
 * publish (`publishDraftInTx`), so a grant is enforced the moment the
 * request returns. A write that would leave the permissions as they are
 * writes nothing.
 *
 * Fencing: an item must be the vault's own, or an item of the organization
 * the build says is shared with the vault (`assertVaultOwn`). Anything else
 * is 404.
 */

type Tx = Prisma.TransactionClient;

export interface GrantScope {
  workspaceId: string;
  organizationId: string;
}

export interface AgentGrantConnection {
  connectionId: string;
  provider: string;
  label: string | null;
  scope: "workspace" | "organization";
  access: "full" | "custom";
  allow: string[];
  ask: string[];
  /** Requests the catalog does not describe: GET/HEAD ("All other reads")
   * and the rest ("All other writes"). "allow" on a full grant. */
  otherReads: UnlistedChoice;
  otherWrites: UnlistedChoice;
  /** The grant's session policy ("Resources" — repositories/folders the
   * injected credential may reach), read off the stack's allow rows; null =
   * unrestricted. */
  resources: AccessLimitInput | null;
}

export interface AgentGrantSecret {
  secretId: string;
  name: string;
  type: string;
  scope: "workspace" | "organization";
}

export interface AgentGrants {
  agentId: string;
  /** Always `"grants"` (the gateway is grants-only); the `"all"` arm stays
   * for wire compat. */
  mode: "all" | "grants";
  connections: AgentGrantConnection[];
  secrets: AgentGrantSecret[];
}

export interface ConnectionGrants {
  connectionId: string;
  agents: {
    agentId: string;
    access: "full" | "custom";
    allow: string[];
    ask: string[];
    otherReads: UnlistedChoice;
    otherWrites: UnlistedChoice;
    /** The grant's session policy, as on `AgentGrantConnection`. */
    resources: AccessLimitInput | null;
  }[];
}

export interface GrantMutationResult {
  grants: AgentGrants;
  /** False when the desired state already existed — nothing was written or
   * published (the idempotent no-op). */
  changed: boolean;
  ruleIds: string[];
  generation: number | null;
}

const base = (scope: GrantScope): PolicyScopeBase => ({
  scope: "workspace",
  workspaceId: scope.workspaceId,
});

/** The attach pool: the workspace's own resources plus org-shared ones under the
 * acting org. Foreign and nonexistent ids miss this fence. */
const poolWhere = (scope: GrantScope) => ({
  OR: [
    { workspaceId: scope.workspaceId },
    { organizationId: scope.organizationId, scope: "organization" },
  ],
});

/** The vault's own items: what a vault permission may name without asking.
 * An organization item is in no vault. A vault may name one only when the
 * build says it is shared with that vault (`assertVaultOwn`). */
const vaultOwnWhere = (scope: GrantScope) => ({
  workspaceId: scope.workspaceId,
  scope: "workspace",
});

const isVaultOwn = (
  scope: GrantScope,
  row: { scope: string; workspaceId?: string | null },
) => row.scope === "workspace" && row.workspaceId === scope.workspaceId;

const NOT_IN_VAULT = "Not in this agent's vault.";

/**
 * On the profile path: the item must be the vault's own, or an item of the
 * vault's organization that the build says is shared with this vault.
 * Anything else is 404, with one
 * body, so a caller cannot tell an item that is not shared from one that
 * does not exist.
 *
 * Every caller has already found the item in the attach pool (the vault's
 * own, or the organization's), so an item of another organization never
 * gets here. The hook is asked with the organization and the vault, and
 * only for an item that is not the vault's own.
 */
const assertVaultOwn = async (
  scope: GrantScope,
  item: { table: "connection" | "secret"; id: string },
  client: Tx | typeof db = db,
): Promise<void> => {
  const where = { id: item.id, ...vaultOwnWhere(scope), deletedAt: null };
  const found =
    item.table === "connection"
      ? await client.appConnection.count({ where })
      : await client.secret.count({ where });
  if (found > 0) return;
  const linked = await getItemLinkHooks().linkedItemIds(client, {
    organizationId: scope.organizationId,
    vaultId: scope.workspaceId,
    table: item.table,
    ids: [item.id],
  });
  if (!linked.includes(item.id)) {
    throw new ServiceError("NOT_FOUND", NOT_IN_VAULT);
  }
};

const requireAgent = async (
  scope: GrantScope,
  agentId: string,
  client: Tx | typeof db = db,
) => {
  const agent = await client.agent.findFirst({
    where: { id: agentId, workspaceId: scope.workspaceId },
    select: { id: true, name: true },
  });
  if (!agent) throw new ServiceError("NOT_FOUND", "Agent not found.");
  return agent;
};

const requireConnection = async (
  scope: GrantScope,
  connectionId: string,
  client: Tx | typeof db = db,
) => {
  const connection = await client.appConnection.findFirst({
    where: { deletedAt: null, id: connectionId, ...poolWhere(scope) },
    select: {
      id: true,
      provider: true,
      label: true,
      scope: true,
      workspaceId: true,
      // The policy validator deep-checks a resources set against the
      // connection (e.g. repos exist on the GitHub installation).
      metadata: true,
    },
  });
  if (!connection) throw new ServiceError("NOT_FOUND", "Connection not found.");
  return connection;
};

const requireSecret = async (
  scope: GrantScope,
  secretId: string,
  client: Tx | typeof db = db,
) => {
  const secret = await client.secret.findFirst({
    where: { deletedAt: null, id: secretId, ...poolWhere(scope) },
    select: {
      id: true,
      name: true,
      type: true,
      scope: true,
      workspaceId: true,
    },
  });
  if (!secret) throw new ServiceError("NOT_FOUND", "Secret not found.");
  return secret;
};

// ── The vault's permissions ─────────────────────────────────────────────────
//
// An agent's grants are its vault's permissions: rows on the vault's hidden
// profile, the same for every agent on the vault. An agent with no
// `access_profile_agents` row has no access: its grants read as none, and a
// write for it is refused.
//
// The row is read again inside the write's transaction, under the vault's
// lock, so a write racing a change of the agent's vault is refused.

const log = logger.child({ service: "grants" });

/** The agent's vault, when the agent has a profile row and it is that
 * vault's profile. Fenced by organization and by the vault. */
const profileVaultOf = async (
  client: Tx | typeof db,
  scope: GrantScope,
  agentId: string,
): Promise<string | null> => {
  const row = await client.agentProfile.findFirst({
    where: { agentId, organizationId: scope.organizationId },
    select: { profile: { select: { vault: { select: { vaultId: true } } } } },
  });
  if (!row) return null;
  const vaultId = row.profile.vault?.vaultId;
  if (vaultId !== scope.workspaceId) {
    // An agent linked to another vault's profile, or to none: never write
    // on its behalf. The data move keeps the two in step.
    throw new ServiceError("CONFLICT", "This agent's vault does not match.");
  }
  return vaultId;
};

/** The refusal of a grant write for an agent with no profile row. */
const NOT_ON_VAULT = "This agent is not on a vault.";

/** The agent, when it is on this vault's profile. 409 otherwise. */
const requireVaultAgent = async (
  scope: GrantScope,
  agentId: string,
  client: Tx | typeof db = db,
) => {
  const agent = await requireAgent(scope, agentId, client);
  if (!(await profileVaultOf(client, scope, agent.id))) {
    throw new ServiceError("CONFLICT", NOT_ON_VAULT);
  }
  return agent;
};

/** Under the lock: the agent is still on the vault the outer read found. */
const assertStillOnVault = async (
  tx: Tx,
  scope: GrantScope,
  agentId: string,
): Promise<void> => {
  if ((await profileVaultOf(tx, scope, agentId)) === null) {
    throw new ServiceError(
      "CONFLICT",
      "This agent's access changed. Refresh and try again.",
    );
  }
};

const connectionItem = (connection: {
  id: string;
  provider: string;
}): PermissionItem => ({
  table: "connection",
  id: connection.id,
  provider: connection.provider,
});

/** The vault's live permissions on one item. */
const vaultPermissionsOf = async (
  scope: GrantScope,
  item: PermissionItem,
  client: Tx | typeof db = db,
): Promise<ItemPermissions> =>
  itemPermissionsFrom(
    item,
    await loadVaultPermissionRules(
      scope.organizationId,
      scope.workspaceId,
      client,
    ),
  );

/**
 * A grant's permission write, with a row of its own for every tool the
 * grant lists as needing approval. The short form leaves such a row out
 * where the item needs approval too, as it reads the same. But an approval
 * card names a tool only when the rule that held the request lists it, so
 * without the row that tool's card would never offer "Always allow".
 * Only a tool of the app's catalog gets one.
 */
const withAskRows = (
  provider: string,
  grant: ConnectionGrantInput,
  write: PermissionWrite,
): PermissionWrite => {
  if (grant.access !== "custom" || write.item !== "ask") return write;
  const has = new Set(write.tools.map((t) => t.tool));
  const asked = new Set(grant.ask);
  return {
    item: write.item,
    tools: [
      ...write.tools,
      ...catalogToolIds(provider)
        .filter((tool, i, all) => all.indexOf(tool) === i)
        .filter((tool) => asked.has(tool) && !has.has(tool))
        .map((tool) => ({ tool, level: "ask" as const })),
    ],
  };
};

/** Replace one item's permissions on the vault, unless they already read
 * the same. Plan-gated on ask like every grant. */
const writeProfilePermissions = async (
  scope: GrantScope,
  agentId: string,
  item: PermissionItem,
  write: PermissionWrite,
  userId: string | null,
  outer?: Tx,
): Promise<{ changed: boolean; generation: number | null }> => {
  assertPermissionWrite(item, write);
  const current = await vaultPermissionsOf(scope, item, outer ?? db);
  if (samePermissions(current, permissionsOfWrite(item, write))) {
    return { changed: false, generation: null };
  }
  if (write.item === "ask" || write.tools.some((t) => t.level === "ask")) {
    await getRuleActionGate().assertAllowed(
      base(scope),
      gatedActions({ requireApproval: true }),
    );
  }
  const scopeBase = base(scope);
  return inTx(outer, async (tx) => {
    await lockScope(tx, scopeBase);
    await assertStillOnVault(tx, scope, agentId);
    // Asked again under the lock: an item moved out of the vault, or taken
    // away from it, between the caller's check and this write is refused.
    await assertVaultOwn(scope, item, tx);
    await deleteItemPermissionsInTx(tx, scope.workspaceId, item);
    await writeItemPermissionsInTx(
      tx,
      scope.organizationId,
      scope.workspaceId,
      item,
      write,
      userId,
    );
    const { generation } = await publishDraftInTx(tx, scopeBase, userId);
    return { changed: true, generation };
  });
};

/** A connection grant on a profile agent, as its vault's permissions. */
const setProfileConnectionGrant = async (
  scope: GrantScope,
  agentId: string,
  connection: { id: string; provider: string },
  grant: ConnectionGrantInput,
  opts: { stricterCatchAll: boolean },
  userId: string | null,
  tx?: Tx,
) =>
  writeProfilePermissions(
    scope,
    agentId,
    connectionItem(connection),
    withAskRows(
      connection.provider,
      grant,
      connectionGrantToWrite(connection.provider, grant, opts),
    ),
    userId,
    tx,
  );

/** The `/v1` read of a profile agent: its vault's permissions as grants.
 * Grant rows naming it are ignored (none exist before the move; one would
 * mean a bad move), and logged by id. */
const getProfileAgentGrants = async (
  scope: GrantScope,
  agentId: string,
  client: Tx | typeof db = db,
): Promise<AgentGrants> => {
  const [rules, leftover, connections, secrets] = await Promise.all([
    loadVaultPermissionRules(scope.organizationId, scope.workspaceId, client),
    client.policyRuleV2.count({
      where: {
        ...base(scope),
        status: "draft",
        source: GRANT_SOURCE,
        identities: { some: { agentId } },
      },
    }),
    client.appConnection.findMany({
      where: { ...vaultOwnWhere(scope), deletedAt: null },
      select: { id: true, provider: true, label: true, scope: true },
      orderBy: { id: "asc" },
    }),
    client.secret.findMany({
      where: { ...vaultOwnWhere(scope), deletedAt: null },
      select: { id: true, name: true, type: true, scope: true },
      orderBy: { id: "asc" },
    }),
  ]);
  if (leftover > 0) {
    log.warn(
      { agentId, workspaceId: scope.workspaceId, rows: leftover },
      "grant rows on an agent with a profile row: read from the profile",
    );
  }
  return {
    agentId,
    mode: "grants",
    connections: connections.flatMap((c) => {
      const grant = grantOfPermissions(
        c.provider,
        itemPermissionsFrom(connectionItem(c), rules),
      );
      return grant
        ? [
            {
              connectionId: c.id,
              provider: c.provider,
              label: c.label,
              scope:
                c.scope === "organization"
                  ? ("organization" as const)
                  : ("workspace" as const),
              ...grant,
              resources: null,
            },
          ]
        : [];
    }),
    secrets: secrets.flatMap((s) =>
      itemPermissionsFrom({ table: "secret", id: s.id }, rules).item === "allow"
        ? [
            {
              secretId: s.id,
              name: s.name,
              type: s.type,
              scope:
                s.scope === "organization"
                  ? ("organization" as const)
                  : ("workspace" as const),
            },
          ]
        : [],
    ),
  };
};

/** The agents of this vault that have a profile row. */
const profileAgentIdsOf = async (scope: GrantScope): Promise<string[]> =>
  (
    await db.agentProfile.findMany({
      where: {
        organizationId: scope.organizationId,
        agent: { workspaceId: scope.workspaceId },
        profile: { vault: { vaultId: scope.workspaceId } },
      },
      select: { agentId: true },
      orderBy: { agentId: "asc" },
    })
  ).map((r) => r.agentId);

// ── Public surface ───────────────────────────────────────────────────────────

/**
 * Always allow on a profile agent: those tools move to allow
 * on the vault's profile, and nothing else in the item's permissions moves.
 * Callers have checked the held request against the permission rule.
 */
export const allowToolsOnProfile = async (
  scope: GrantScope,
  agentId: string,
  connectionId: string,
  toolIds: string[],
  userId: string | null,
  tx?: Tx,
): Promise<{ changed: boolean }> => {
  const client = tx ?? db;
  const connection = await requireConnection(scope, connectionId, client);
  if (!(await profileVaultOf(client, scope, agentId))) {
    throw new ServiceError("CONFLICT", "This agent's access changed.");
  }
  await assertVaultOwn(
    scope,
    { table: "connection", id: connection.id },
    client,
  );
  const item = connectionItem(connection);
  const rules = await loadVaultPermissionRules(
    scope.organizationId,
    scope.workspaceId,
    client,
  );
  const permissions = itemPermissionsFrom(item, rules);
  const current = writeOfPermissions(permissions);
  const flip = new Set(toolIds);
  // A tool with an "ask" row of its own keeps it, even where the item
  // needs approval too. `writeOfPermissions` leaves such a row out, as it
  // reads the same, but an approval card names a tool only when the rule
  // that held the request lists it: without these rows the first click
  // would take "Always allow" off every other tool's card. Only rows that
  // exist are kept. None is added.
  const named = toolsWithOwnRow(item, rules);
  const stillAsk =
    current.item === "ask"
      ? permissions.tools.flatMap((t) =>
          t.level === "ask" && named.has(t.tool) && !flip.has(t.tool)
            ? [{ tool: t.tool, level: "ask" as const }]
            : [],
        )
      : [];
  const tools = [
    ...current.tools.filter((t) => !flip.has(t.tool)),
    ...stillAsk,
    ...(current.item === "allow"
      ? []
      : toolIds.map((tool) => ({ tool, level: "allow" as const }))),
  ];
  const { changed } = await writeProfilePermissions(
    scope,
    agentId,
    item,
    { item: current.item, tools },
    userId,
    tx,
  );
  return { changed };
};

export const getAgentGrants = async (
  scope: GrantScope,
  agentId: string,
  client: Tx | typeof db = db,
): Promise<AgentGrants> => {
  const agent = await requireAgent(scope, agentId, client);
  if (await profileVaultOf(client, scope, agent.id)) {
    return getProfileAgentGrants(scope, agent.id, client);
  }
  // No profile row: no access, so no grants.
  return { agentId: agent.id, mode: "grants", connections: [], secrets: [] };
};

export const getConnectionGrants = async (
  scope: GrantScope,
  connectionId: string,
): Promise<ConnectionGrants> => {
  const connection = await requireConnection(scope, connectionId);
  const profileAgents = await profileAgentIdsOf(scope);
  // Every agent on the vault's profile shares one entry: the vault's.
  // An org-shared connection is in no vault: no profile entry for it.
  const shared =
    profileAgents.length > 0 && isVaultOwn(scope, connection)
      ? grantOfPermissions(
          connection.provider,
          await vaultPermissionsOf(scope, connectionItem(connection)),
        )
      : null;
  return {
    connectionId,
    agents: shared
      ? profileAgents.map((agentId) => ({
          agentId,
          ...shared,
          resources: null,
        }))
      : [],
  };
};

export const setConnectionGrant = async (
  scope: GrantScope,
  agentId: string,
  connectionId: string,
  request: ConnectionGrantRequest,
  userId: string | null,
  tx?: Tx,
): Promise<GrantMutationResult> => {
  const client = tx ?? db;
  const [agent, connection] = await Promise.all([
    requireVaultAgent(scope, agentId, client),
    requireConnection(scope, connectionId, client),
  ]);
  // `default` is the attach toggles' request, resolved here per provider to
  // the shape every new attach gets (`defaultConnectionGrant`). It names its
  // catch-alls explicitly, so it never inherits a stored choice.
  const input: ConnectionGrantInput =
    request.access === "default"
      ? {
          ...defaultConnectionGrant(connection.provider),
          resources: request.resources,
        }
      : request;
  if (input.access === "custom") {
    assertToolIdsValid(connection.provider, [...input.allow, ...input.ask]);
  }
  await assertVaultOwn(
    scope,
    { table: "connection", id: connection.id },
    client,
  );
  // Resources have no permission form: set is refused, clear and keep
  // are fine (there is nothing to keep).
  if (input.resources) {
    throw new ServiceError("UNPROCESSABLE", RESOURCES_ON_PROFILE);
  }
  const { changed, generation } = await setProfileConnectionGrant(
    scope,
    agent.id,
    connection,
    input,
    // The attach toggles' default: two catch-alls become the stricter.
    { stricterCatchAll: request.access === "default" },
    userId,
    tx,
  );
  return {
    grants: await getAgentGrants(scope, agentId, client),
    changed,
    ruleIds: [],
    generation,
  };
};

export const removeConnectionGrant = async (
  scope: GrantScope,
  agentId: string,
  connectionId: string,
  userId: string | null,
  tx?: Tx,
): Promise<GrantMutationResult> => {
  const client = tx ?? db;
  const agent = await requireVaultAgent(scope, agentId, client);
  // Detach clears the item's permissions on the vault, for every agent on
  // it. Fenced to the vault's pool (a deleted connection's rows went with
  // it).
  const connection = await requireConnection(scope, connectionId, client);
  await assertVaultOwn(
    scope,
    { table: "connection", id: connection.id },
    client,
  );
  const { changed, generation } = await writeProfilePermissions(
    scope,
    agent.id,
    connectionItem(connection),
    { item: null, tools: [] },
    userId,
    tx,
  );
  return {
    grants: await getAgentGrants(scope, agentId, client),
    changed,
    ruleIds: [],
    generation,
  };
};

export const setSecretGrant = async (
  scope: GrantScope,
  agentId: string,
  secretId: string,
  userId: string | null,
  tx?: Tx,
): Promise<GrantMutationResult> => {
  const client = tx ?? db;
  const [agent, secret] = await Promise.all([
    requireVaultAgent(scope, agentId, client),
    requireSecret(scope, secretId, client),
  ]);
  await assertVaultOwn(scope, { table: "secret", id: secret.id }, client);
  const { changed, generation } = await writeProfilePermissions(
    scope,
    agent.id,
    { table: "secret", id: secret.id },
    { item: "allow", tools: [] },
    userId,
    tx,
  );
  return {
    grants: await getAgentGrants(scope, agentId, client),
    changed,
    ruleIds: [],
    generation,
  };
};

/**
 * The automatic secret attach: what `setSecretGrant` writes, but never over
 * a choice someone made. `held` says whether the agent can use the key
 * once this returns.
 *
 * An agent with no profile row has no access: nothing is written and the
 * key is not held.
 *
 * An agent on its vault's profile shares the vault's permission with every
 * other agent there, so this is ADD-ONLY, decided under the vault's lock:
 *  - the key has no permission rule on the vault: "allow" is written, and
 *    the key is then allowed for every agent on the vault;
 *  - it has one (allow, ask or never, switched on or off): nothing is
 *    written, and `held` is true only when the live level is "allow".
 * A key that is not the vault's own (an organization's) is not in the
 * vault: nothing is written and it is not held.
 *
 * Fenced like every grant write: the agent must be the workspace's own and
 * the secret in the workspace and organization pool (404 otherwise).
 */
export const attachDefaultSecretGrant = async (
  scope: GrantScope,
  agentId: string,
  secretId: string,
  userId: string | null,
): Promise<{ held: boolean; changed: boolean }> => {
  const [agent, secret] = await Promise.all([
    requireAgent(scope, agentId),
    requireSecret(scope, secretId),
  ]);
  if (!(await profileVaultOf(db, scope, agent.id))) {
    return { held: false, changed: false };
  }
  if (!isVaultOwn(scope, secret)) return { held: false, changed: false };
  const item: PermissionItem = { table: "secret", id: secret.id };
  const scopeBase = base(scope);
  return db.$transaction(async (tx) => {
    await lockScope(tx, scopeBase);
    await assertStillOnVault(tx, scope, agent.id);
    // Any rule counts, switched off too: it is someone's choice.
    const set = await tx.policyRuleV2.count({
      where: {
        ...scopeBase,
        status: "draft",
        source: PERMISSION_SOURCE,
        targets: { some: { secretId: secret.id } },
      },
    });
    if (set > 0) {
      const live = await vaultPermissionsOf(scope, item, tx);
      return { held: live.item === "allow", changed: false };
    }
    await writeItemPermissionsInTx(
      tx,
      scope.organizationId,
      scope.workspaceId,
      item,
      { item: "allow", tools: [] },
      userId,
    );
    await publishDraftInTx(tx, scopeBase, userId);
    return { held: true, changed: true };
  });
};

export const removeSecretGrant = async (
  scope: GrantScope,
  agentId: string,
  secretId: string,
  userId: string | null,
  tx?: Tx,
): Promise<GrantMutationResult> => {
  const client = tx ?? db;
  const agent = await requireVaultAgent(scope, agentId, client);
  const secret = await requireSecret(scope, secretId, client);
  await assertVaultOwn(scope, { table: "secret", id: secret.id }, client);
  const { changed, generation } = await writeProfilePermissions(
    scope,
    agent.id,
    { table: "secret", id: secret.id },
    { item: null, tools: [] },
    userId,
    tx,
  );
  return {
    grants: await getAgentGrants(scope, agentId, client),
    changed,
    ruleIds: [],
    generation,
  };
};

/**
 * Give ONE agent the product-default attach on ONE connection
 * (`defaultConnectionGrant`, exactly what the attach toggles write), unless it
 * already holds a stack for it. The connect-from-an-agent writer
 * (`agent-connect-grant-service`): a connection added from an agent's context
 * is on for that agent from the start.
 *
 * ADD-ONLY, unlike `setConnectionGrant`: a vault that already has
 * permissions on the item keeps them, so re-adding an account the vault
 * already narrowed never flattens it back to the default. An agent with no
 * profile row has no access: nothing is written.
 *
 * Fenced like every grant write: the agent must be the workspace's own and
 * the connection in the workspace+org pool (404 otherwise).
 */
export const attachDefaultConnectionGrant = async (
  scope: GrantScope,
  agentId: string,
  connectionId: string,
  userId: string | null,
): Promise<{ changed: boolean }> => {
  const [agent, connection] = await Promise.all([
    requireAgent(scope, agentId),
    requireConnection(scope, connectionId),
  ]);
  if (!(await profileVaultOf(db, scope, agent.id))) return { changed: false };
  await assertVaultOwn(scope, { table: "connection", id: connection.id });
  const current = await vaultPermissionsOf(scope, connectionItem(connection));
  if (
    writeOfPermissions(current).item !== null ||
    current.tools.some((t) => t.level !== null)
  ) {
    return { changed: false };
  }
  const { changed } = await setProfileConnectionGrant(
    scope,
    agent.id,
    connection,
    defaultConnectionGrant(connection.provider),
    { stricterCatchAll: true },
    userId,
  );
  return { changed };
};

/** One agent's standing on one secret: the per-agent rows of the secret's
 * "choose agents" window. */
export interface SecretAgentAccessEntry {
  agentId: string;
  name: string;
  /** A workspace grant (the switch's own state): detachable. */
  granted: boolean;
  /** Injected by an ORG rule with no workspace grant: on, and locked. */
  orgGranted: boolean;
}

export interface SecretAgentAccess {
  secretId: string;
  agents: SecretAgentAccessEntry[];
}

/**
 * Every agent of the workspace against one secret, the reverse view the
 * custom connection's "choose agents" window toggles over (the secret twin of
 * the connection's agent-access dialog). An agent on the vault's profile is
 * granted when the vault allows the secret. `orgGranted` follows the
 * injection law the agent page's Custom tab reads (`grantedSecretSelection`
 * over the PUBLISHED org rules), so a switch here never disagrees with that
 * tab: each agent is matched with its vault profile (`principalsForAgent`),
 * so an org rule that names the vault's profile counts. An agent with no
 * profile row has no access: neither is set.
 *
 * Constant query count however many agents: one agent list, one profile
 * read, one org rule load and one principal-set resolution, then a pure
 * in-memory walk per agent.
 */
export const getSecretAgentAccess = async (
  scope: GrantScope,
  secretId: string,
): Promise<SecretAgentAccess> => {
  const secret = await requireSecret(scope, secretId);
  const [agents, orgRows, principals, rules] = await Promise.all([
    db.agent.findMany({
      where: { workspaceId: scope.workspaceId },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    loadInjectionRules(
      { scope: "organization", organizationId: scope.organizationId },
      "published",
    ),
    resolvePrincipalSet(scope.workspaceId, scope.organizationId),
    loadVaultPermissionRules(scope.organizationId, scope.workspaceId),
  ]);
  const profiles = await agentProfilesOf(
    scope.workspaceId,
    scope.organizationId,
    agents.map((agent) => agent.id),
  );
  const vaultGranted =
    isVaultOwn(scope, secret) &&
    itemPermissionsFrom({ table: "secret", id: secretId }, rules).item ===
      "allow";
  const level = secret.scope === "organization" ? "organization" : "workspace";
  return {
    secretId,
    agents: agents.map((agent) => {
      const matched = principalsForAgent(principals, profiles, agent.id);
      if (matched.profileId === NO_ACCESS_PROFILE) {
        return {
          agentId: agent.id,
          name: agent.name,
          granted: false,
          orgGranted: false,
        };
      }
      const viaOrg = grantedSecretSelection(orgRows, matched);
      return {
        agentId: agent.id,
        name: agent.name,
        granted: vaultGranted,
        orgGranted:
          !vaultGranted &&
          (viaOrg.ids.includes(secretId) || viaOrg.levels.has(level)),
      };
    }),
  };
};
