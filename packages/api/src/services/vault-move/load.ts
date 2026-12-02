import { db, type Prisma } from "@onecli/db";
import type {
  MoveRule,
  OrganizationInput,
  OrganizationItem,
  SettledVault,
  VaultWithRowless,
  WorkspaceInput,
  WorkspaceItem,
} from "./plan";
import { POLICY_RULE_ORDER } from "../../lib/policy-rule-order";

/**
 * The reads of the vault data move, for one organization. Every query is
 * fenced by the organization: by its own `organization_id`, or by a
 * workspace id read from this organization's workspaces with the
 * workspace's organization in the same `WHERE`.
 *
 * Runs on the global client for the dry run, and on the transaction client
 * under the move's locks for the apply, which reads again and compares.
 */

type Reader = Prisma.TransactionClient | typeof db;

const RULE_SELECT = {
  id: true,
  logicalId: true,
  scope: true,
  workspaceId: true,
  priority: true,
  isDefault: true,
  enabled: true,
  source: true,
  name: true,
  description: true,
  action: true,
  rateLimit: true,
  rateLimitWindow: true,
  requireApproval: true,
  conditions: true,
  identities: {
    select: { agentId: true, userId: true, groupId: true, profileId: true },
    orderBy: { id: "asc" },
  },
  targets: {
    select: {
      kind: true,
      appProvider: true,
      appTools: true,
      appConnectionScope: true,
      appConnectionId: true,
      secretId: true,
      secretScope: true,
      hostPattern: true,
      pathPattern: true,
      method: true,
    },
    orderBy: { id: "asc" },
  },
} satisfies Prisma.PolicyRuleV2Select;

/** The latest published generation of one scope. */
const latestPublished = async (
  client: Reader,
  where: Prisma.PolicyRuleV2WhereInput,
): Promise<MoveRule[]> => {
  const agg = await client.policyRuleV2.aggregate({
    where: { ...where, status: "published" },
    _max: { generation: true },
  });
  const generation = agg._max.generation;
  if (generation === null) return [];
  return client.policyRuleV2.findMany({
    where: { ...where, status: "published", generation },
    select: RULE_SELECT,
    orderBy: POLICY_RULE_ORDER,
  });
};

/**
 * A workspace's connections whose key is borrowed from another workspace
 * or from the organization: the vault-only pool would lose it. Fenced by
 * the workspace's organization in the query. Exported so a test can hold
 * this read to its own fence.
 */
export const borrowedFromElsewhere = async (
  client: Reader,
  organizationId: string,
  workspaceId: string,
): Promise<string[]> => {
  const borrowing = await client.appConnection.findMany({
    where: {
      workspaceId,
      workspace: { organizationId },
      sourceConnectionId: { not: null },
    },
    select: { id: true, sourceConnection: { select: { workspaceId: true } } },
    orderBy: { id: "asc" },
  });
  return borrowing
    .filter((c) => c.sourceConnection?.workspaceId !== workspaceId)
    .map((c) => c.id);
};

/**
 * A workspace's own secrets and connections, each with whether it works
 * only there. Fenced by the workspace's organization in each of the two
 * queries.
 * Exported so a test can hold each read to its own fence.
 *
 * Tied to the workspace:
 * - a secret whose value is not stored inline: it is read through the
 *   workspace's external source;
 * - a connection that borrows a key, or that another connection borrows
 *   from;
 * - any connection while the workspace holds app credentials of its own:
 *   a connection with no link to app credentials finds them by its
 *   workspace's id when it is refreshed;
 * - a connection linked to app credentials. The link is by id, so it
 *   would still resolve from another vault of the organization: refused
 *   out of caution, because the credentials' own delete and replace paths
 *   look for their connections by workspace.
 */
export const workspaceItems = async (
  client: Reader,
  organizationId: string,
  workspaceId: string,
): Promise<WorkspaceItem[]> => {
  const [secrets, connections] = await Promise.all([
    client.secret.findMany({
      where: { workspaceId, workspace: { organizationId } },
      select: { id: true, valueSource: true },
      orderBy: { id: "asc" },
    }),
    client.appConnection.findMany({
      where: { workspaceId, workspace: { organizationId } },
      select: {
        id: true,
        appConfigId: true,
        sourceConnectionId: true,
        derivedConnections: { select: { id: true }, take: 1 },
        workspace: {
          select: { appConfigs: { select: { id: true }, take: 1 } },
        },
      },
      orderBy: { id: "asc" },
    }),
  ]);
  return [
    ...secrets.map(
      (s): WorkspaceItem => ({
        id: s.id,
        kind: "secret",
        tiedToWorkspace: s.valueSource !== "inline",
      }),
    ),
    ...connections.map(
      (c): WorkspaceItem => ({
        id: c.id,
        kind: "app_connection",
        tiedToWorkspace:
          (c.workspace?.appConfigs.length ?? 0) > 0 ||
          c.appConfigId !== null ||
          c.sourceConnectionId !== null ||
          c.derivedConnections.length > 0,
      }),
    ),
  ];
};

/**
 * The ids of a workspace's old keys: the live rows that reach this one
 * workspace. Fenced by the workspace's organization.
 */
export const workspaceApiKeyIds = async (
  client: Reader,
  organizationId: string,
  workspaceId: string,
): Promise<string[]> => {
  const keys = await client.managingKey.findMany({
    where: {
      organizationId,
      legacyWorkspaceId: workspaceId,
      createdVia: "migrated",
      revokedAt: null,
    },
    select: { id: true },
  });
  return keys.map((k) => k.id).sort();
};

const loadWorkspace = async (
  client: Reader,
  organizationId: string,
  workspace: { id: string; name: string | null },
): Promise<WorkspaceInput> => {
  const workspaceId = workspace.id;
  const scope: Prisma.PolicyRuleV2WhereInput = {
    scope: "workspace",
    workspaceId,
    workspace: { organizationId },
  };
  const [agents, draft, published, borrowed, items, apiKeyIds] =
    await Promise.all([
      client.agent.findMany({
        where: { workspaceId, workspace: { organizationId } },
        select: {
          id: true,
          name: true,
          createdAt: true,
          profile: { select: { agentId: true } },
        },
        orderBy: { id: "asc" },
      }),
      client.policyRuleV2.findMany({
        where: { ...scope, status: "draft" },
        select: RULE_SELECT,
        orderBy: POLICY_RULE_ORDER,
      }),
      latestPublished(client, scope),
      borrowedFromElsewhere(client, organizationId, workspaceId),
      workspaceItems(client, organizationId, workspaceId),
      workspaceApiKeyIds(client, organizationId, workspaceId),
    ]);
  return {
    id: workspaceId,
    name: workspace.name,
    agents: agents.map((a) => ({
      id: a.id,
      name: a.name,
      createdAt: a.createdAt,
      hasProfile: a.profile !== null,
    })),
    draft,
    published,
    borrowedFromElsewhere: borrowed,
    items,
    apiKeyIds,
  };
};

/**
 * Agents made the old way in a vault of this organization (`createAgent`
 * writes no profile row): left alone they would stay on the deprecated
 * path. Fenced by the workspace's organization in the query. Exported so a
 * test can hold this read to its own fence: the caller also matches the
 * rows against this organization's workspaces, which would hide a missing
 * one.
 */
export const rowlessAgentsInVaults = (
  client: Reader,
  organizationId: string,
): Promise<{ id: string; workspaceId: string }[]> =>
  client.agent.findMany({
    where: {
      workspace: { organizationId, accessProfile: { isNot: null } },
      profile: { is: null },
    },
    select: { id: true, workspaceId: true },
    orderBy: { id: "asc" },
  });

/**
 * A vault's draft rules and its latest published ones. Fenced by the
 * vault's organization in the query. Exported so a test can hold this read
 * to its own fence: the caller passes only ids read from this
 * organization's workspaces, which would hide a missing one.
 */
export const vaultRules = async (
  client: Reader,
  organizationId: string,
  vaultId: string,
): Promise<{ draft: MoveRule[]; published: MoveRule[] }> => {
  const scope: Prisma.PolicyRuleV2WhereInput = {
    scope: "workspace",
    workspaceId: vaultId,
    workspace: { organizationId },
  };
  return {
    draft: await client.policyRuleV2.findMany({
      where: { ...scope, status: "draft" },
      select: RULE_SELECT,
      orderBy: POLICY_RULE_ORDER,
    }),
    published: await latestPublished(client, scope),
  };
};

/** Every row the move's plan for one organization is computed from. */
export const loadOrganization = async (
  client: Reader,
  organizationId: string,
): Promise<OrganizationInput> => {
  const [
    workspaces,
    organizationRules,
    organizationDraft,
    secrets,
    connections,
    rowless,
  ] = await Promise.all([
    client.workspace.findMany({
      where: { organizationId },
      select: {
        id: true,
        name: true,
        accessProfile: { select: { vaultId: true, profileId: true } },
      },
      orderBy: { id: "asc" },
    }),
    latestPublished(client, { scope: "organization", organizationId }),
    client.policyRuleV2.findMany({
      where: { scope: "organization", organizationId, status: "draft" },
      select: RULE_SELECT,
      orderBy: POLICY_RULE_ORDER,
    }),
    client.secret.findMany({
      where: { organizationId, scope: "organization", deletedAt: null },
      select: { id: true, valueSource: true },
      orderBy: { id: "asc" },
    }),
    client.appConnection.findMany({
      where: { organizationId, scope: "organization", deletedAt: null },
      select: { id: true },
      orderBy: { id: "asc" },
    }),
    rowlessAgentsInVaults(client, organizationId),
  ]);
  const unlinked = workspaces.filter((w) => w.accessProfile === null);
  const loaded: WorkspaceInput[] = [];
  for (const w of unlinked) {
    loaded.push(await loadWorkspace(client, organizationId, w));
  }
  const vaultsWithRowless: VaultWithRowless[] = [];
  const settledVaults: SettledVault[] = [];
  for (const w of workspaces) {
    const agentIds = rowless
      .filter((a) => a.workspaceId === w.id)
      .map((a) => a.id);
    if (w.accessProfile === null) continue;
    const rules = await vaultRules(client, organizationId, w.id);
    if (agentIds.length === 0) {
      settledVaults.push({ vaultId: w.id, ...rules });
      continue;
    }
    vaultsWithRowless.push({
      vaultId: w.id,
      profileId: w.accessProfile.profileId,
      agentIds,
      ...rules,
      borrowedFromElsewhere: await borrowedFromElsewhere(
        client,
        organizationId,
        w.id,
      ),
    });
  }
  return {
    organizationId,
    linkedWorkspaceIds: workspaces
      .filter((w) => w.accessProfile !== null)
      .map((w) => w.id),
    workspaces: loaded,
    organizationRules,
    organizationDraft,
    vaultsWithRowless,
    settledVaults,
    organizationItems: [
      ...secrets.map(
        (s): OrganizationItem => ({
          id: s.id,
          kind: "secret",
          storedInline: s.valueSource === "inline",
        }),
      ),
      ...connections.map(
        (c): OrganizationItem => ({
          id: c.id,
          kind: "app_connection",
          storedInline: false,
        }),
      ),
    ],
    workspaceNames: workspaces.flatMap((w) =>
      w.name === null ? [] : [w.name],
    ),
  };
};

/** Every organization id, sorted: the move's outer loop. */
export const listOrganizationIds = async (
  client: Reader = db,
): Promise<string[]> =>
  (
    await client.organization.findMany({
      select: { id: true },
      orderBy: { id: "asc" },
    })
  ).map((o) => o.id);
