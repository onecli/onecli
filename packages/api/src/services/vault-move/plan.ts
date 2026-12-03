import type { Prisma } from "@onecli/db";
import { asciiLower, hostMatches } from "../../lib/path-match";
import { comparePolicyRules } from "../../lib/policy-rule-order";

/**
 * The pure half of the vault data move: from the
 * rows one organization holds, decide per workspace what the move does, or
 * why it refuses. No database access here. `load.ts` reads the rows, and
 * `apply.ts` writes the plan this file returns.
 *
 * A workspace whose agents all have the same live grants stays one vault:
 * the workspace row is kept as the vault, its profile and link are made,
 * each agent gets its profile row, and the grants become the vault's
 * permissions. A workspace whose agents differ is split, one vault per
 * group. A split that would need an item in two vaults is not made: the
 * workspace stays one vault and its permissions are the merge of its
 * agents' grants (`mergePermissions`). Anything else the move cannot do
 * without changing a decision is refused, with ids only.
 *
 * Two more things happen here. Every agent with no profile row in a vault
 * is attached to the vault's profile (`planVault`). And a rule after a
 * grant is refused only when the two can decide one request differently
 * (`reorderCanChange`).
 *
 * Agents from before 3.0 cannot authenticate after it. So the move does
 * not keep what each old agent decides. It keeps what each vault gives
 * the agents connected to it later.
 */

/** A rule row as the move reads it: the columns that decide a request. */
export interface MoveRule {
  id: string;
  logicalId: string;
  scope: string;
  workspaceId: string | null;
  priority: number;
  isDefault: boolean;
  enabled: boolean;
  source: string;
  name: string;
  description: string | null;
  action: string;
  rateLimit: number | null;
  rateLimitWindow: string | null;
  requireApproval: boolean;
  conditions: Prisma.JsonValue;
  identities: {
    agentId: string | null;
    userId: string | null;
    groupId: string | null;
    profileId: string | null;
  }[];
  targets: MoveTarget[];
}

export interface MoveTarget {
  kind: string;
  appProvider: string | null;
  appTools: string[];
  appConnectionScope: string | null;
  appConnectionId: string | null;
  secretId: string | null;
  secretScope: string | null;
  hostPattern: string | null;
  pathPattern: string | null;
  method: string | null;
}

export interface MoveAgent {
  id: string;
  /** A group of one names its new vault after its agent. */
  name: string;
  createdAt: Date;
  /** The agent already has an `access_profile_agents` row. */
  hasProfile: boolean;
}

/** A secret or a connection a workspace holds. */
export interface WorkspaceItem {
  id: string;
  kind: "secret" | "app_connection";
  /** It works only in this workspace: a secret whose value is read from
   * the workspace's external source, a connection that borrows a key or
   * lends its own, or a connection made with app credentials the workspace
   * holds. */
  tiedToWorkspace: boolean;
}

/** One workspace with no vault link yet, and what it holds. */
export interface WorkspaceInput {
  id: string;
  agents: MoveAgent[];
  /** The workspace's draft rules. */
  draft: MoveRule[];
  /** Its latest published generation (what the gateway reads). */
  published: MoveRule[];
  /** Its connections that borrow a key from a connection elsewhere. */
  borrowedFromElsewhere: string[];
  name: string | null;
  /** Its own secrets and connections. */
  items: WorkspaceItem[];
  /** Its API keys, by id: after a split they reach only the kept vault. */
  apiKeyIds: string[];
}

/** A vault (a linked workspace) that holds agents with no profile row:
 * the old `/v1` create path. */
export interface VaultWithRowless {
  vaultId: string;
  /** The vault's access profile. */
  profileId: string;
  /** Its agents with no `access_profile_agents` row, sorted. */
  agentIds: string[];
  draft: MoveRule[];
  published: MoveRule[];
  /** Its connections that borrow a key from a connection elsewhere. */
  borrowedFromElsewhere: string[];
}

/**
 * A vault whose agents all have their profile row. The move writes
 * nothing in one. Its rules are read only to refuse a change elsewhere
 * that they would reach.
 */
export interface SettledVault {
  vaultId: string;
  draft: MoveRule[];
  published: MoveRule[];
}

/** A secret or a connection the organization holds, in no vault. */
export interface OrganizationItem {
  id: string;
  kind: "secret" | "app_connection";
  /** A secret whose value is stored in its own row. Never true for a
   * connection, or for a secret read from an external source. */
  storedInline: boolean;
}

/** What the build that runs the move can do. */
export interface PlanOptions {
  /**
   * Whether a vault can be given an organization's item where it is, with
   * nothing copied. Off, an organization that holds such an item is not
   * moved. On, the plan names for each vault the organization's items its
   * agents are given today (`sharedItemIds`), and refuses what it cannot
   * keep equal.
   *
   * The apply writes a row for each of those through the build's hook,
   * and stops when the build has none. The agent's readers and the
   * gateway read those rows, so a vault is given exactly what its agents
   * held. The product's command plans with this on when the build has the
   * hook. On its own it changes no item: an item a workspace holds stays
   * the workspace's (`promotesWorkspaceItems`).
   */
  linksOrganizationItems: boolean;
  /**
   * Whether a workspace's item that the agents of several new vaults use
   * may become the organization's, given to each of those vaults. Only
   * with `linksOrganizationItems` on. Off (the product, always), such an
   * item refuses the split as "an item used by several groups". It stays
   * off until every reader that lists the organization's items to a
   * workspace, and the lookup behind a connection's rename and delete,
   * reach such an item only from a vault it is given to.
   */
  promotesWorkspaceItems?: boolean;
  /**
   * Whether the build has no way at all to give a vault an organization's
   * item. On, the organization is planned as if it held none: its items
   * stay where they are, in no vault, and no agent of a moved
   * organization draws from them afterwards. The plan names them
   * (`unusedOrganizationItemIds`) and writes nothing about them.
   *
   * Absent or off, an organization that holds such an item is not moved,
   * unless `linksOrganizationItems` is on. It has no effect when that one
   * is on.
   */
  leavesOrganizationItems?: boolean;
}

/** Everything the move reads for one organization. */
export interface OrganizationInput {
  organizationId: string;
  /** Workspaces that already have a vault link: never touched again. */
  linkedWorkspaceIds: string[];
  workspaces: WorkspaceInput[];
  /** The organization's latest published rules. */
  organizationRules: MoveRule[];
  /** The organization's draft rules. */
  organizationDraft: MoveRule[];
  /** Vaults holding agents with no profile row, sorted by id. */
  vaultsWithRowless: VaultWithRowless[];
  /** Every other vault, sorted by id. */
  settledVaults: SettledVault[];
  /** The organization's own secrets and connections. */
  organizationItems: OrganizationItem[];
  /** The name of every workspace of the organization: a new vault's name
   * must differ from each. */
  workspaceNames: string[];
}

/** Why a workspace or an organization is not moved. */
export type RefusalReason =
  | "not supported yet: an item used by several groups"
  | "not supported yet: an item that cannot change vault"
  | "not supported yet: a split with a rule naming a user or a group"
  | "not supported yet: a split with a rule for everyone that names an item"
  | "not supported yet: a split with a rule on every item of a level"
  | "malformed: a workspace rule naming an agent of another workspace"
  | "not supported yet: an organization rule naming an agent"
  | "refused: the split would change what an agent may do"
  | "not supported yet: organization credentials"
  | "not supported yet: a grant on every organization credential"
  | "not supported yet: a rule naming a user or a group that gives an organization credential"
  | "not supported yet: a rule outside its vault naming an item that would become the organization's"
  | "not supported yet: borrowed key"
  | "refused: rules after a grant"
  | "refused: rules that share a priority and can decide differently"
  | "refused: unpublished draft"
  | "malformed: grant not naming one agent"
  | "malformed: rows of the new model without a link";

export interface Refusal {
  reason: RefusalReason;
  /** Ids only: the rows that caused it. */
  ids: string[];
}

/** One permission row the vault's profile gets, copied from a grant. */
export interface PermissionCopy {
  /** The draft grant row it is copied from: the representative's, or in a
   * merge the first row with what this copy decides. */
  fromRuleId: string;
  action: string;
  requireApproval: boolean;
  rateLimit: number | null;
  rateLimitWindow: string | null;
  conditions: Prisma.JsonValue;
  targets: MoveTarget[];
}

/** One rule other than a grant, copied into a new vault. */
export interface RuleCopy {
  /** The draft rule in the workspace it is copied from. */
  fromRuleId: string;
  /** The rule named agents of this group: the copy names the new vault's
   * profile, and no one else. Otherwise it names no one, as the original. */
  named: boolean;
}

/**
 * A group of agents whose access differs from the group that keeps the
 * workspace: it gets a vault of its own. The vault's id is made when the
 * plan is applied, so the plan names it by `ref`.
 */
export interface VaultSplit {
  workspaceId: string;
  /** 2, 3, ... in the order of each group's oldest agent. */
  number: number;
  /** `<workspace id>#<number>`: what the plan calls the new vault. */
  ref: string;
  name: string;
  /** Sorted. They move to the new vault. */
  agentIds: string[];
  representativeId: string;
  /** The representative's grants, in their order. */
  permissions: PermissionCopy[];
  /** In the workspace's rule order. */
  ruleCopies: RuleCopy[];
  /** Every draft grant row naming one of its agents, on or off. They go
   * with their agent, off, so a later delete of the agent finds them in
   * the agent's own vault. Sorted. */
  grantRuleIds: string[];
  /** Those of them that are on: the move turns them off. Sorted. */
  enabledGrantRuleIds: string[];
  /** Items only this group uses: they move to the new vault. Sorted. */
  secretIds: string[];
  connectionIds: string[];
  /** The organization's items its agents are given today, and the
   * workspace's items of `scopeChanges` they use. Sorted. Empty unless the
   * build links such items (`PlanOptions`). */
  sharedItemIds: string[];
}

/** What the move does to one workspace: the vault that keeps its row, and
 * a new vault for every other group of its agents. */
export interface WorkspaceMove {
  workspaceId: string;
  /** The agents that stay, sorted by id. */
  agentIds: string[];
  /** The agent whose grants are copied: the oldest. */
  representativeId: string | null;
  /** Its agents differ and a split would need an item in two vaults, so
   * the workspace stays one vault with every agent, and `permissions` is
   * the merge of their grants (`mergePermissions`). */
  merged: boolean;
  /** In the grants' order, or the merge's order. */
  permissions: PermissionCopy[];
  /** Copies the merge made ask that some agent held as an allow or a
   * block. Zero unless `merged`. */
  permissionsMadeAsk: number;
  /** Every agent's enabled draft grant rows, disabled by the move. Sorted. */
  grantRuleIds: string[];
  /** Sorted by number. Empty when the workspace stays one vault. */
  splits: VaultSplit[];
  /** Draft rules whose every identity is an agent now in a new vault:
   * each such vault holds its copy, and the rule is removed here.
   * Sorted. */
  movedRuleIds: string[];
  /** With a split: the workspace's API keys, which reach only the kept
   * vault. Sorted. */
  apiKeyIds: string[];
  /** The organization's items the agents that stay are given today, and
   * the workspace's items of `scopeChanges` they use. Sorted. Empty unless
   * the build links such items (`PlanOptions`). */
  sharedItemIds: string[];
  /** The workspace's items the agents of several of its groups use: each
   * becomes the organization's, where it is, and every vault whose agents
   * use it is given it. Sorted by id. Empty unless the build links such
   * items (`PlanOptions`). */
  scopeChanges: ScopeChange[];
}

/** A workspace's item that becomes the organization's. */
export interface ScopeChange {
  id: string;
  kind: WorkspaceItem["kind"];
}

/**
 * A workspace's rule other than a grant that names moved agents: on the
 * same rule, each such agent identity is replaced by its vault's profile
 * identity, one per vault, so the rule keeps matching the same agents.
 *
 * Never an organization's rule, and the type has no room for one: a vault
 * can be deleted, its identity goes with it, and an organization rule left
 * with no identity is for everyone.
 */
export interface IdentityRewrite {
  /** The draft rule's id. */
  ruleId: string;
  scope: "workspace";
  /** The rule's workspace. */
  workspaceId: string;
  /** The agent identities replaced, sorted. */
  agentIds: string[];
  /** The vaults whose profile identities replace them, sorted. */
  vaultIds: string[];
  /** Whether the rule is on. One that is off is still rewritten, and is
   * listed: turned on later it applies to every agent of the vault. */
  enabled: boolean;
}

/**
 * Agents with no profile row in a vault: they get the row, and their
 * grants are disabled. A vault whose profile has no permission rows yet
 * gets the merge of their grants, and the organization's items they hold.
 */
export interface VaultAttach {
  vaultId: string;
  profileId: string;
  /** Sorted. */
  agentIds: string[];
  /** Their enabled draft grant rows, disabled by the move. Sorted. */
  grantRuleIds: string[];
  /** The merge of their grants, empty when the profile has permission
   * rows already. */
  permissions: PermissionCopy[];
  /** As `WorkspaceMove.permissionsMadeAsk`. */
  permissionsMadeAsk: number;
  /** The organization's items they hold, given to the vault. Empty when
   * the profile has permission rows already, or the build links no such
   * item. Sorted. */
  sharedItemIds: string[];
}

export interface OrganizationPlan {
  organizationId: string;
  /** Workspaces already vaults, sorted. */
  skippedWorkspaceIds: string[];
  moves: WorkspaceMove[];
  /** Sorted by vault id. */
  attaches: VaultAttach[];
  /** Sorted by rule id. */
  rewrites: IdentityRewrite[];
  /** The organization's items that no vault of this plan is given.
   * Sorted. An earlier run may have given one to another vault: this list
   * is about this plan only. Empty unless the build links such items. */
  unlinkedOrganizationItemIds: string[];
  /** The organization's items this plan leaves where they are, unused by
   * the organization's agents once it is moved. Sorted. Named on every
   * plan that is not refused, also one with nothing left to move, so a
   * second run names the same items. Empty unless the build cannot give a
   * vault such an item. */
  unusedOrganizationItemIds: string[];
  /** Empty when the organization can be moved. */
  refusals: Refusal[];
}

export const GRANT = "grant";
const DEFAULT = "default";
const PERMISSION = "permission";

const sortedUnique = (ids: Iterable<string>): string[] =>
  [...new Set(ids)].sort();

/** The engine's own order, so the move plans what the engine decides. */
const byPriority = (a: MoveRule, b: MoveRule) => comparePolicyRules(a, b);

const namesAgent = (rule: MoveRule, agentId?: string) =>
  rule.identities.some(
    (i) =>
      i.agentId !== null && (agentId === undefined || i.agentId === agentId),
  );

const targetKey = (t: MoveTarget): string =>
  JSON.stringify([
    t.kind,
    t.appProvider,
    [...t.appTools].sort(),
    t.appConnectionScope,
    t.appConnectionId,
    t.secretId,
    t.secretScope,
    t.hostPattern,
    t.pathPattern,
    t.method,
  ]);

/** What a rule decides, without its id, name or identities. */
const decisionKey = (r: MoveRule): string =>
  JSON.stringify([
    r.action,
    r.requireApproval,
    r.rateLimit,
    r.rateLimitWindow,
    r.conditions,
    r.targets.map(targetKey).sort(),
  ]);

/** A draft or published row compared across the two: every column the
 * publish copies, by its stable id. */
const snapshotKey = (r: MoveRule): string =>
  JSON.stringify([
    r.logicalId,
    r.priority,
    r.isDefault,
    r.enabled,
    r.source,
    r.name,
    r.description,
    decisionKey(r),
    r.identities
      .map((i) => `${i.agentId}|${i.userId}|${i.groupId}|${i.profileId}`)
      .sort(),
  ]);

const sameSnapshot = (draft: MoveRule[], published: MoveRule[]) => {
  const a = draft.map(snapshotKey).sort();
  const b = published.map(snapshotKey).sort();
  return a.length === b.length && a.every((k, i) => k === b[i]);
};

/**
 * The item a grant row is about: its targets without the tools, method
 * and path that narrow it. The grant writer writes one item's rows
 * together, so rows with one item key are one stack.
 */
const itemKey = (r: { targets: MoveTarget[] }): string =>
  JSON.stringify(
    r.targets
      .map((t) =>
        JSON.stringify([
          t.kind,
          t.appProvider,
          t.appConnectionScope,
          t.appConnectionId,
          t.secretId,
          t.secretScope,
          t.hostPattern,
        ]),
      )
      .sort(),
  );

/**
 * Grant rows in an order that does not depend on when each was made: by
 * item, items sorted, and the rows of one item in their given order. Two
 * agents given the same items in a different order read the same.
 */
const grantsByItem = <T extends { targets: MoveTarget[] }>(
  grants: T[],
): T[] => {
  const byItem = new Map<string, T[]>();
  for (const g of grants) {
    const key = itemKey(g);
    byItem.set(key, [...(byItem.get(key) ?? []), g]);
  }
  return [...byItem.keys()].sort().flatMap((k) => byItem.get(k) ?? []);
};

/**
 * The grouping key of one agent: every live rule that names it, of any
 * source and either scope. Rules other than grants are in the order the
 * evaluator meets them. Grants are by item (`grantsByItem`), so the order
 * the grants were made in does not split two agents.
 */
export const groupingKey = (
  agentId: string,
  workspaceLive: MoveRule[],
  organizationLive: MoveRule[],
): string => {
  const named = [...organizationLive, ...workspaceLive].filter((r) =>
    namesAgent(r, agentId),
  );
  const isGrant = (r: MoveRule) =>
    r.scope === "workspace" && r.source === GRANT;
  return JSON.stringify([
    named
      .filter((r) => !isGrant(r))
      .map((r) => [r.scope, r.source, decisionKey(r)]),
    grantsByItem(named.filter(isGrant)).map((r) => decisionKey(r)),
  ]);
};

const live = (rules: MoveRule[]) =>
  rules.filter((r) => r.enabled).sort(byPriority);

const hasPrincipal = (r: MoveRule) =>
  r.identities.some((i) => i.userId !== null || i.groupId !== null);

/**
 * Whether `rule` can reach the requests of `who`, as the evaluator matches
 * it (`identity_matches`): no identity matches anyone, a user or group is
 * the same set for every agent of one vault, an agent identity matches
 * only that agent while it has no profile row, and a profile identity
 * only that profile's agents.
 */
const seenBy = (
  rule: MoveRule,
  who: { agentId: string } | { profileId: string },
) =>
  rule.identities.length === 0 ||
  hasPrincipal(rule) ||
  rule.identities.some((i) =>
    "agentId" in who
      ? i.agentId === who.agentId
      : i.profileId === who.profileId,
  );

/** A grant and a permission row are the same thing on two paths. */
const accessSource = (source: string) =>
  source === GRANT || source === PERMISSION ? "access" : source;

// ── When a rule after a grant can change a decision ──────────────────────
// Permission rows publish behind every other rule, so a grant before a
// later rule ends up after it. That changes a decision only for a request
// both match, and only when they decide it differently. Each test below
// answers "cannot" only when it is provable; anything else counts as
// "can", so a refusal is never lost.

const KNOWN_TARGET_KINDS = new Set(["network", "app", "connection", "secret"]);

const hostsCanOverlap = (a: string | null, b: string | null): boolean => {
  if (a === null || b === null) return true;
  const wildA = a.includes("*");
  const wildB = b.includes("*");
  // A literal host matches only itself (case-insensitive, `host_matches`).
  if (!wildA && !wildB) return asciiLower(a) === asciiLower(b);
  if (!wildA) return hostMatches(a, b);
  if (!wildB) return hostMatches(b, a);
  return true;
};

/** Whether one request can match both targets. Provably not only for two
 * connections (a request has one winning connection) and two network
 * hosts that cannot meet. */
export const targetsCanOverlap = (a: MoveTarget, b: MoveTarget): boolean => {
  if (!KNOWN_TARGET_KINDS.has(a.kind) || !KNOWN_TARGET_KINDS.has(b.kind)) {
    return true;
  }
  if (a.kind === "connection" && b.kind === "connection") {
    return (
      a.appConnectionId === null ||
      b.appConnectionId === null ||
      a.appConnectionId === b.appConnectionId
    );
  }
  if (a.kind === "network" && b.kind === "network") {
    return hostsCanOverlap(a.hostPattern, b.hostPattern);
  }
  return true;
};

/** Whether the later rule can reach an agent of the workspace. The grant
 * becomes a permission on the vault's profile, so it reaches all of them. */
const identitiesCanOverlap = (
  later: MoveRule,
  agentIds: ReadonlySet<string>,
): boolean =>
  later.identities.length === 0 ||
  later.identities.some(
    (i) =>
      i.userId !== null ||
      i.groupId !== null ||
      i.profileId !== null ||
      (i.agentId !== null && agentIds.has(i.agentId)),
  );

/** Whether the two can decide one request differently: the action, a
 * modifier whose effect depends on which rule matched (an approval names
 * its rule, a rate limit counts per rule), or the conditions (of two allow
 * rules naming one connection, the later one's conditions bound the
 * credential, `inject_select.rs`). */
const decisionsCanDiffer = (a: MoveRule, b: MoveRule): boolean =>
  a.action !== b.action ||
  a.requireApproval ||
  b.requireApproval ||
  a.rateLimit !== null ||
  b.rateLimit !== null ||
  JSON.stringify(a.conditions) !== JSON.stringify(b.conditions);

/** Whether moving `grant` behind `later` can change a decision. */
export const reorderCanChange = (
  grant: MoveRule,
  later: MoveRule,
  agentIds: ReadonlySet<string>,
): boolean =>
  identitiesCanOverlap(later, agentIds) &&
  grant.targets.some((g) =>
    later.targets.some((l) => targetsCanOverlap(g, l)),
  ) &&
  decisionsCanDiffer(grant, later);

/** Whether one caller can match both rules. Provably not only when each
 * names agents alone and they share none. */
const callersCanOverlap = (a: MoveRule, b: MoveRule): boolean => {
  const agentsOnly = (r: MoveRule) =>
    r.identities.length > 0 && r.identities.every((i) => i.agentId !== null);
  if (!agentsOnly(a) || !agentsOnly(b)) return true;
  const named = new Set(a.identities.map((i) => i.agentId));
  return b.identities.some((i) => named.has(i.agentId));
};

/**
 * The live rules of one scope that share a priority with another rule
 * that can decide one request differently, by id, sorted.
 *
 * Rules that share a priority are read in the order of their row ids, and
 * a publish gives every row a new id. So the move's publish can swap two
 * such rules, and with them the decision of a request both match. A scope
 * the move publishes is refused while it holds such a pair. A pair that
 * cannot meet on one request, or that decides it the same way, is left
 * alone. The default rule is no part of the order.
 */
export const tiedRulesThatCanDiffer = (rules: MoveRule[]): string[] => {
  const ordered = live(rules).filter((r) => !r.isDefault);
  const ids: string[] = [];
  for (const [index, a] of ordered.entries()) {
    for (const b of ordered.slice(index + 1)) {
      if (b.priority !== a.priority) break;
      if (
        callersCanOverlap(a, b) &&
        a.targets.some((t) => b.targets.some((u) => targetsCanOverlap(t, u))) &&
        decisionsCanDiffer(a, b)
      ) {
        ids.push(a.id, b.id);
      }
    }
  }
  return sortedUnique(ids);
};

// ── A workspace whose agents fall into several groups ────────────────────

const oldestFirst = (a: MoveAgent, b: MoveAgent) =>
  a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1);

const MAX_VAULT_NAME = 50;

/** The product's own rule for a vault's name. */
const validVaultName = (name: string) =>
  name.length >= 2 && name.length <= MAX_VAULT_NAME && /[a-z0-9]/i.test(name);

const foldName = (name: string) => name.trim().toLowerCase();

/**
 * A name no workspace of the organization has: `wanted` when it is free,
 * else the stem and a number, counting up until one is free. The stem is
 * cut first, so the number always shows. `taken` gains the name.
 */
const freeVaultName = (
  wanted: string | null,
  base: string,
  from: number,
  taken: Set<string>,
): string => {
  if (wanted !== null && !taken.has(foldName(wanted))) {
    taken.add(foldName(wanted));
    return wanted;
  }
  const stem = wanted ?? base;
  for (let n = wanted === null ? from : 2; ; n++) {
    const suffix = ` ${n}`;
    const name = `${stem.slice(0, MAX_VAULT_NAME - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(foldName(name))) {
      taken.add(foldName(name));
      return name;
    }
  }
};

const namedAgentIds = (rule: MoveRule): string[] =>
  rule.identities.flatMap((i) => (i.agentId === null ? [] : [i.agentId]));

/**
 * A rule that gives a credential to those its identities name: on, an
 * allow, and not the default rule. Each caller asks who it names: a rule
 * that names no one gives no one a credential, whatever it allows.
 */
const givesCredentials = (r: MoveRule) =>
  r.enabled && !r.isDefault && r.action === "allow";

/** The item a target names by id: a secret, or a connection. */
const itemNamedBy = (
  t: MoveTarget,
): { kind: OrganizationItem["kind"]; id: string } | null => {
  if (t.kind === "secret" && t.secretId) {
    return { kind: "secret", id: t.secretId };
  }
  if (t.kind === "connection" && t.appConnectionId) {
    return { kind: "app_connection", id: t.appConnectionId };
  }
  return null;
};

/**
 * The organization's items one agent with no profile row is given today,
 * sorted: each item a live allow rule names by id, when the rule names
 * the agent itself. This is how the 2.x product picked an agent's
 * credentials. The vault is given what its agents held this way.
 *
 * Not counted here, and refused by the plan where it matters: an item the
 * agent gets through a rule that names a user or a group, and a rule on
 * every item of the organization's level.
 */
export const organizationItemsGivenTo = (
  agentId: string,
  rules: MoveRule[],
  items: OrganizationItem[],
): string[] => {
  const held = new Set(items.map((i) => `${i.kind}\n${i.id}`));
  return sortedUnique(
    rules
      .filter((r) => givesCredentials(r) && namesAgent(r, agentId))
      .flatMap((r) =>
        r.targets.flatMap((t) => {
          const named = itemNamedBy(t);
          return named !== null && held.has(`${named.kind}\n${named.id}`)
            ? [named.id]
            : [];
        }),
      ),
  );
};

const permissionCopy = (r: MoveRule): PermissionCopy => ({
  fromRuleId: r.id,
  action: r.action,
  requireApproval: r.requireApproval,
  rateLimit: r.rateLimit,
  rateLimitWindow: r.rateLimitWindow,
  conditions: r.conditions,
  targets: r.targets,
});

const permissionCopies = (
  draftGrants: MoveRule[],
  agentId: string,
): PermissionCopy[] =>
  draftGrants.filter((r) => namesAgent(r, agentId)).map(permissionCopy);

/** A row narrowed to some tools, a method or a path: it goes before its
 * item's catch-all. */
const narrowed = (r: { targets: MoveTarget[] }) =>
  r.targets.some(
    (t) => t.appTools.length > 0 || t.method !== null || t.pathPattern !== null,
  );

/** A row that only limits the rate: it neither gives nor takes access. */
const rateLimitOnly = (r: MoveRule) =>
  r.rateLimit !== null && r.action !== "allow" && r.action !== "block";

/**
 * The merge of several agents' grants into one vault's permissions, rule
 * (a). Old agents cannot authenticate after 3.0, so the merge gives the
 * agents connected later the vault's shared access and asks for the rest:
 *
 * - a row every agent has (the same decision) is copied as it is;
 * - a row only some agents have becomes ask (allow with approval), an
 *   allow or a block alike, so no one gains silent access or loses an
 *   item outright;
 * - a row that only limits the rate is copied as it is;
 * - copies that become equal are written once;
 * - by item, items sorted, and within one item the rows narrowed to
 *   tools, a method or a path before the catch-all, so a narrower ask is
 *   never shadowed by a broader allow.
 *
 * `draftGrants` are in the evaluator's order. `agentIds` are every agent
 * the vault takes. Returns the copies and how many the merge made ask.
 */
export const mergePermissions = (
  draftGrants: MoveRule[],
  agentIds: readonly string[],
): { permissions: PermissionCopy[]; madeAsk: number } => {
  const holders = new Map<string, Set<string>>();
  const first = new Map<string, MoveRule>();
  for (const agentId of agentIds) {
    for (const r of draftGrants.filter((g) => namesAgent(g, agentId))) {
      const key = decisionKey(r);
      if (!first.has(key)) first.set(key, r);
      holders.set(key, (holders.get(key) ?? new Set()).add(agentId));
    }
  }
  const copies = new Map<string, { copy: PermissionCopy; asked: boolean }>();
  const ordered = grantsByItem([...first.values()]);
  for (const r of ordered) {
    const shared = holders.get(decisionKey(r))?.size === agentIds.length;
    const toAsk = !shared && !rateLimitOnly(r);
    // Counted only when the merge changed it: a row that asked already
    // stays as it was.
    const asked = toAsk && !(r.action === "allow" && r.requireApproval);
    const copy: PermissionCopy = toAsk
      ? { ...permissionCopy(r), action: "allow", requireApproval: true }
      : permissionCopy(r);
    const key = JSON.stringify([
      copy.action,
      copy.requireApproval,
      copy.rateLimit,
      copy.rateLimitWindow,
      copy.conditions,
      copy.targets.map(targetKey).sort(),
    ]);
    const seen = copies.get(key);
    // Written once. Counted as made ask when any of its sources was.
    if (seen) seen.asked ||= asked;
    else copies.set(key, { copy, asked });
  }
  // Within one item, narrowed rows first. The sort is stable, so each
  // keeps its place among its own kind.
  const byItemThenNarrow = new Map<
    string,
    { copy: PermissionCopy; asked: boolean }[]
  >();
  for (const c of copies.values()) {
    const key = itemKey(c.copy);
    byItemThenNarrow.set(key, [...(byItemThenNarrow.get(key) ?? []), c]);
  }
  const result = [...byItemThenNarrow.keys()]
    .sort()
    .flatMap((k) =>
      [...(byItemThenNarrow.get(k) ?? [])].sort(
        (a, b) => Number(!narrowed(a.copy)) - Number(!narrowed(b.copy)),
      ),
    );
  return {
    permissions: result.map((c) => c.copy),
    madeAsk: result.filter((c) => c.asked).length,
  };
};

/**
 * Why a workspace whose agents fall into several groups cannot be split
 * yet. Each is a case where the agents of a new vault would decide
 * differently than they do today, so it refuses, with ids only:
 *
 * - a rule naming a user or a group: refused out of caution. A new vault
 *   gets a copy of the workspace's sharing rows, so such a rule could go
 *   with it, and that is not built;
 * - a rule on every item of a level: the set differs in each vault;
 * - a rule that names an item and no agent: the item lands in one vault,
 *   and the rule would stop applying in the others;
 * - an item used by the agents of several groups: it would need a copy.
 *   A build that can give a vault an item where it is (`canShare`) plans
 *   it as the organization's instead, given to each of those groups;
 * - an item that would move but works only in its workspace
 *   (`WorkspaceItem.tiedToWorkspace`);
 * - a grant row, on or off, that does not name exactly one agent: it
 *   could not go with one group.
 *
 * Returns the refusals, for each item that moves its group's index, and
 * for each item that becomes the organization's the groups that use it.
 */
const planItems = (
  ws: WorkspaceInput,
  groups: MoveAgent[][],
  kept: MoveAgent[],
  rules: MoveRule[],
  canShare: boolean,
): {
  refusals: Refusal[];
  groupOfItem: Map<string, number>;
  sharedBy: Map<string, Set<number>>;
} => {
  const refusals: Refusal[] = [];
  const add = (reason: RefusalReason, ids: Iterable<string>) => {
    const list = sortedUnique(ids);
    if (list.length > 0) refusals.push({ reason, ids: list });
  };
  add(
    "not supported yet: a split with a rule naming a user or a group",
    rules.filter(hasPrincipal).map((r) => r.id),
  );
  add(
    "not supported yet: a split with a rule on every item of a level",
    rules
      .filter((r) =>
        r.targets.some(
          (t) => t.appConnectionScope !== null || t.secretScope !== null,
        ),
      )
      .map((r) => r.id),
  );
  add(
    "malformed: grant not naming one agent",
    ws.draft
      .filter(
        (r) =>
          r.source === GRANT &&
          !(r.identities.length === 1 && r.identities[0]?.agentId),
      )
      .map((r) => r.id),
  );
  const items = new Map(ws.items.map((i) => [i.id, i]));
  const groupOfAgent = new Map<string, number>();
  groups.forEach((g, index) => {
    for (const a of g) groupOfAgent.set(a.id, index);
  });
  const usedBy = new Map<string, Set<number>>();
  const forEveryone: string[] = [];
  for (const rule of rules) {
    const named = rule.targets.flatMap((t) =>
      [t.secretId, t.appConnectionId].flatMap((id) =>
        id !== null && items.has(id) ? [id] : [],
      ),
    );
    if (named.length === 0) continue;
    const users = new Set(
      namedAgentIds(rule).flatMap((id) => {
        const g = groupOfAgent.get(id);
        return g === undefined ? [] : [g];
      }),
    );
    // No agent of this workspace: the rule is about the item for everyone
    // it reaches, wherever the item lands.
    if (users.size === 0) forEveryone.push(rule.id);
    for (const id of named) {
      const set = usedBy.get(id) ?? new Set<number>();
      for (const g of users) set.add(g);
      usedBy.set(id, set);
    }
  }
  add(
    "not supported yet: a split with a rule for everyone that names an item",
    forEveryone,
  );
  const groupOfItem = new Map<string, number>();
  const sharedBy = new Map<string, Set<number>>();
  const several: string[] = [];
  const stuck: string[] = [];
  const keptIndex = groups.indexOf(kept);
  for (const [id, users] of usedBy) {
    if (users.size > 1) {
      if (!canShare) several.push(id);
      // It would leave its workspace, and works only there.
      else if (items.get(id)?.tiedToWorkspace !== false) stuck.push(id);
      else sharedBy.set(id, users);
      continue;
    }
    const [group] = [...users];
    if (group === undefined || group === keptIndex) continue;
    const item = items.get(id);
    if (item === undefined || item.tiedToWorkspace) {
      stuck.push(id);
      continue;
    }
    groupOfItem.set(id, group);
  }
  add("not supported yet: an item used by several groups", several);
  add("not supported yet: an item that cannot change vault", stuck);
  return { refusals, groupOfItem, sharedBy };
};

/**
 * What one agent (or one profile's agents) meets, in two parts: the rules
 * other than access rows, in order, and the access rows, in order. The
 * move puts access rows behind every other rule, which is checked apart
 * (`reorderCanChange`), so the two parts are compared one by one.
 */
const viewParts = (
  rules: MoveRule[],
  who: { agentId: string } | { profileId: string },
): string => {
  const seen = rules.filter((r) => seenBy(r, who));
  const isAccess = (r: MoveRule) => accessSource(r.source) === "access";
  // Access rows by item, as the grouping key reads them: a group's
  // agents may hold one item's grants in another order than its
  // representative, whose copies are what the vault gets.
  return JSON.stringify([
    seen.filter((r) => !isAccess(r)).map((r) => [r.scope, decisionKey(r)]),
    grantsByItem(seen.filter(isAccess)).map((r) => [r.scope, decisionKey(r)]),
  ]);
};

const profileIdentity = (profileId: string) => ({
  agentId: null,
  userId: null,
  groupId: null,
  profileId,
});

/**
 * The agents of a split workspace that would meet other rules after the
 * move than before it. The plan is replayed on the live rules: each vault
 * (named by the workspace's id, or a new vault's `ref`, which stands in
 * for its profile here) gets the rules the plan gives it, and every agent
 * is compared with itself. Empty when the plan is right; anything else
 * refuses, so a mistake in the plan cannot widen or narrow an agent.
 * Exported for its test.
 */
export const agentsChangedBySplit = (
  ws: WorkspaceInput,
  move: WorkspaceMove,
  organizationLive: MoveRule[],
  vaultOf: ReadonlyMap<string, string>,
  ownSplits: ReadonlySet<string>,
): string[] => {
  const before = [...organizationLive, ...live(ws.published)];
  // Rules that share a priority are read by their stable id, then by row
  // id. The move's copies get new stable ids, so the replay takes today's
  // live order for them.
  const liveRank = new Map(
    live(ws.published).map((r, index) => [r.logicalId, index]),
  );
  const rankOf = (r: MoveRule) => liveRank.get(r.logicalId) ?? liveRank.size;
  // The move never changes an organization's rule. One that names an
  // agent keeps naming the agent itself, and stops matching it once the
  // agent has its profile row. The replay shows exactly that, so an agent
  // such a rule decides for is reported as changed.
  const organizationAfter = organizationLive;
  const draftLive = live(ws.draft).sort(
    (a, b) => rankOf(a) - rankOf(b) || byPriority(a, b),
  );
  const byId = new Map(draftLive.map((r) => [r.id, r]));
  const removed = new Set(move.movedRuleIds);
  const access = (vault: string, copies: PermissionCopy[]): MoveRule[] =>
    copies.flatMap((c) => {
      const from = byId.get(c.fromRuleId);
      return from
        ? [
            {
              ...from,
              source: PERMISSION,
              identities: [profileIdentity(vault)],
            },
          ]
        : [];
    });
  const kept: MoveRule[] = [
    ...draftLive
      .filter((r) => r.source !== GRANT && !removed.has(r.id))
      .map((r) => ({
        ...r,
        identities: r.identities.flatMap((i) => {
          if (i.agentId === null) return [i];
          const vault = vaultOf.get(i.agentId);
          if (vault === undefined) return [i];
          return ownSplits.has(vault) ? [] : [profileIdentity(vault)];
        }),
      })),
    ...access(ws.id, move.permissions),
  ];
  const changed: string[] = [];
  const compare = (vault: string, rules: MoveRule[], agentIds: string[]) => {
    const after = viewParts([...organizationAfter, ...rules], {
      profileId: vault,
    });
    for (const agentId of agentIds) {
      if (viewParts(before, { agentId }) !== after) changed.push(agentId);
    }
  };
  compare(ws.id, kept, move.agentIds);
  for (const split of move.splits) {
    compare(
      split.ref,
      [
        ...split.ruleCopies.flatMap((c) => {
          const from = byId.get(c.fromRuleId);
          return from
            ? [
                {
                  ...from,
                  identities: c.named ? [profileIdentity(split.ref)] : [],
                },
              ]
            : [];
        }),
        ...access(split.ref, split.permissions),
      ],
      split.agentIds,
    );
  }
  return sortedUnique(changed);
};

/**
 * The removed rules of one workspace that do not have a copy in every new
 * vault the plan named for them. `copies` are the rule copies written so
 * far, each from its source rule to the new row. Any id returned means the
 * rule must not be removed.
 */
export const removedRulesWithoutCopy = (
  move: WorkspaceMove,
  copies: readonly { sourceId: string; targetId: string }[],
): string[] =>
  move.movedRuleIds.filter((id) => {
    const wanted = move.splits.filter((s) =>
      s.ruleCopies.some((c) => c.fromRuleId === id && c.named),
    ).length;
    const made = copies.filter(
      (c) => c.sourceId === id && c.targetId !== id,
    ).length;
    return wanted === 0 || made !== wanted;
  });

/**
 * A workspace whose split would need an item in two vaults, or an item to
 * leave the workspace it works in: it stays one vault instead, with the
 * merge of its agents' grants. Any other refusal still refuses the
 * organization.
 */
const MERGE_REASONS: ReadonlySet<RefusalReason> = new Set([
  "not supported yet: an item used by several groups",
  "not supported yet: an item that cannot change vault",
]);

/**
 * A workspace kept as one vault with every agent, as a one-group move:
 * each agent gets its profile row, every grant is disabled, and rules
 * naming its agents are rewritten to the profile. The permissions are the
 * merge of the grants (`mergePermissions`), and the vault is given every
 * organization item any of its agents holds.
 */
const mergedMove = (
  ws: WorkspaceInput,
  organizationLive: MoveRule[],
  linkable: OrganizationItem[],
): WorkspaceMove => {
  const agents = [...ws.agents].sort(oldestFirst);
  const agentIds = sortedUnique(agents.map((a) => a.id));
  const merged = mergePermissions(
    live(ws.draft).filter((r) => r.source === GRANT),
    agentIds,
  );
  const rules = [...organizationLive, ...live(ws.published)];
  return {
    workspaceId: ws.id,
    agentIds,
    representativeId: agents[0]?.id ?? null,
    merged: true,
    permissions: merged.permissions,
    permissionsMadeAsk: merged.madeAsk,
    grantRuleIds: sortedUnique(
      ws.draft.filter((r) => r.source === GRANT && r.enabled).map((r) => r.id),
    ),
    splits: [],
    movedRuleIds: [],
    apiKeyIds: [],
    sharedItemIds: sortedUnique(
      agentIds.flatMap((id) => organizationItemsGivenTo(id, rules, linkable)),
    ),
    scopeChanges: [],
  };
};

/**
 * Refusals and the move for one workspace. Agents with the same grouping
 * key are one group. The biggest group keeps the workspace row (on a tie,
 * the group holding the oldest agent). Every other group gets a new
 * vault, numbered from 2 in the order of each group's oldest agent. A
 * split that needs an item in two vaults is a merge instead (`mergedMove`).
 * `takenNames` holds every vault name of the organization, folded, and
 * gains the new ones. `linkable` holds the organization's items a vault
 * can be given where they are: empty on a build that cannot.
 */
const planWorkspace = (
  ws: WorkspaceInput,
  organizationLive: MoveRule[],
  organizationDraft: MoveRule[],
  takenNames: Set<string>,
  linkable: OrganizationItem[],
  canShare: boolean,
): { move: WorkspaceMove | null; refusals: Refusal[] } => {
  const refusals: Refusal[] = [];
  const add = (reason: RefusalReason, ids: Iterable<string>) => {
    const list = sortedUnique(ids);
    if (list.length > 0) refusals.push({ reason, ids: list });
  };

  add("malformed: rows of the new model without a link", [
    ...ws.agents.filter((a) => a.hasProfile).map((a) => a.id),
    ...[...ws.draft, ...ws.published]
      .filter(
        (r) => r.source === PERMISSION || r.identities.some((i) => i.profileId),
      )
      .map((r) => r.id),
  ]);
  if (!sameSnapshot(ws.draft, ws.published))
    add("refused: unpublished draft", [ws.id]);
  add("not supported yet: borrowed key", ws.borrowedFromElsewhere);

  const workspaceLive = live(ws.published);
  add(
    "malformed: grant not naming one agent",
    workspaceLive
      .filter(
        (r) =>
          r.source === GRANT &&
          !(r.identities.length === 1 && r.identities[0]?.agentId),
      )
      .map((r) => r.id),
  );
  // Rules other than grants that name an agent are rewritten to the
  // vault's profile, at the organization level below.
  // Permission rows publish behind every other rule
  // (`keepPermissionTail`), so a rule now after a grant moves ahead of it.
  // Refused only when that can change a decision (`reorderCanChange`).
  const agentIds = new Set(ws.agents.map((a) => a.id));
  const grants = workspaceLive.filter((r) => r.source === GRANT);
  add(
    "refused: rules after a grant",
    workspaceLive
      .filter(
        (r) =>
          r.source !== GRANT &&
          r.source !== DEFAULT &&
          !r.isDefault &&
          grants.some(
            (g) => byPriority(g, r) < 0 && reorderCanChange(g, r, agentIds),
          ),
      )
      .map((r) => r.id),
  );
  // The workspace is published by the move.
  add(
    "refused: rules that share a priority and can decide differently",
    tiedRulesThatCanDiffer(ws.published),
  );

  const keys = new Map<string, string>();
  const byKey = new Map<string, MoveAgent[]>();
  // Oldest first, so each group is in age order and the groups are in the
  // order of their oldest agent.
  for (const agent of [...ws.agents].sort(oldestFirst)) {
    const key = groupingKey(agent.id, workspaceLive, organizationLive);
    keys.set(agent.id, key);
    byKey.set(key, [...(byKey.get(key) ?? []), agent]);
  }
  const groups = [...byKey.values()];
  // The biggest group keeps the workspace. `reduce` keeps the first of a
  // tie, which is the group holding the oldest agent.
  const kept = groups.reduce<MoveAgent[]>(
    (best, g) => (g.length > best.length ? g : best),
    [],
  );
  const others = groups.filter((g) => g !== kept);
  if (others.length > 0) {
    // After a split such a rule could be left naming only that agent,
    // and lose its last identity when the agent is deleted elsewhere.
    add(
      "malformed: a workspace rule naming an agent of another workspace",
      [...ws.draft, ...ws.published]
        .filter((r) =>
          r.identities.some((i) => i.agentId !== null && !keys.has(i.agentId)),
        )
        .map((r) => r.id),
    );
  }
  const items =
    others.length > 0
      ? planItems(
          ws,
          groups,
          kept,
          [
            ...ws.draft,
            ...ws.published,
            ...organizationLive,
            ...organizationDraft,
          ],
          canShare,
        )
      : {
          refusals: [],
          groupOfItem: new Map<string, number>(),
          sharedBy: new Map<string, Set<number>>(),
        };
  refusals.push(...items.refusals);
  if (
    refusals.length > 0 &&
    !refusals.every((r) => MERGE_REASONS.has(r.reason))
  ) {
    return { move: null, refusals };
  }
  if (refusals.length > 0) {
    return { move: mergedMove(ws, organizationLive, linkable), refusals: [] };
  }

  // Every agent decides as its group's representative: checked, not
  // assumed, because only the representative's grants are copied. A
  // merged move returned above, and is not checked: its agents differ.
  for (const group of groups) {
    const repKey = group[0] ? keys.get(group[0].id) : undefined;
    for (const agent of group) {
      if (keys.get(agent.id) !== repKey) {
        throw new Error(`vault-move: agent ${agent.id} differs from its group`);
      }
    }
  }
  // Draft equals published (checked above), so the draft rows are copied.
  const draftGrants = live(ws.draft).filter((r) => r.source === GRANT);
  // In the order they are live today: rules that share a priority are
  // read by their stable id, then by row id. A draft row and its published
  // twin share a `logicalId`.
  const publishedRank = new Map(
    [...ws.published].sort(byPriority).map((r, index) => [r.logicalId, index]),
  );
  const rankOf = (r: MoveRule) =>
    publishedRank.get(r.logicalId) ?? publishedRank.size;
  const workspaceRules = [...ws.draft]
    .filter((r) => r.source !== GRANT)
    .sort((a, b) => rankOf(a) - rankOf(b) || byPriority(a, b));
  const keptIds = new Set(kept.map((a) => a.id));
  // Every agent of a group is named by the same rules, so each is given
  // the same items. The union is taken all the same: it is never less
  // than what one of them has.
  // An item of the workspace that becomes the organization's is given to
  // each group a rule ties it to, the same rules that today keep it from
  // moving with one group: on or off, an allow or not.
  const givenTo = (group: MoveAgent[]) =>
    sortedUnique([
      ...group.flatMap((a) =>
        organizationItemsGivenTo(
          a.id,
          [...organizationLive, ...workspaceLive],
          linkable,
        ),
      ),
      ...[...items.sharedBy]
        .filter(([, users]) => users.has(groups.indexOf(group)))
        .map(([id]) => id),
    ]);
  const baseName =
    ws.name !== null && validVaultName(ws.name.trim())
      ? ws.name.trim()
      : "Vault";
  const splits: VaultSplit[] = others.map((group, index) => {
    const number = index + 2;
    const ids = new Set(group.map((a) => a.id));
    const rep = group[0];
    if (!rep) throw new Error("vault-move: an empty group");
    const own = group.length === 1 ? rep.name.trim() : null;
    const moved = (kind: WorkspaceItem["kind"]) =>
      sortedUnique(
        ws.items
          .filter(
            (i) =>
              i.kind === kind &&
              items.groupOfItem.get(i.id) === groups.indexOf(group),
          )
          .map((i) => i.id),
      );
    return {
      workspaceId: ws.id,
      number,
      ref: `${ws.id}#${number}`,
      name: freeVaultName(
        own !== null && validVaultName(own) ? own : null,
        baseName,
        number,
        takenNames,
      ),
      agentIds: sortedUnique(ids),
      representativeId: rep.id,
      permissions: permissionCopies(draftGrants, rep.id),
      // A rule naming no one applies in every vault. A rule naming agents
      // goes where its agents go, and names that vault's profile only.
      ruleCopies: workspaceRules.flatMap((r): RuleCopy[] => {
        if (r.identities.length === 0) {
          return [{ fromRuleId: r.id, named: false }];
        }
        return namedAgentIds(r).some((id) => ids.has(id))
          ? [{ fromRuleId: r.id, named: true }]
          : [];
      }),
      grantRuleIds: sortedUnique(
        ws.draft
          .filter(
            (r) =>
              r.source === GRANT && namedAgentIds(r).some((id) => ids.has(id)),
          )
          .map((r) => r.id),
      ),
      enabledGrantRuleIds: sortedUnique(
        ws.draft
          .filter(
            (r) =>
              r.source === GRANT &&
              r.enabled &&
              namedAgentIds(r).some((id) => ids.has(id)),
          )
          .map((r) => r.id),
      ),
      secretIds: moved("secret"),
      connectionIds: moved("app_connection"),
      sharedItemIds: givenTo(group),
    };
  });
  const oldest = kept[0];
  // Removed from the kept workspace only when every identity of the rule
  // is an agent that left, and each new vault such an agent went to holds
  // its copy.
  const movedRules = workspaceRules.filter(
    (r) =>
      splits.length > 0 &&
      r.identities.length > 0 &&
      r.identities.every(
        (i) =>
          i.agentId !== null && keys.has(i.agentId) && !keptIds.has(i.agentId),
      ),
  );
  for (const r of movedRules) {
    const named = new Set(namedAgentIds(r));
    for (const split of splits) {
      if (
        split.agentIds.some((id) => named.has(id)) &&
        !split.ruleCopies.some((c) => c.fromRuleId === r.id && c.named)
      ) {
        throw new Error(`vault-move: rule ${r.id} removed without its copy`);
      }
    }
  }
  return {
    move: {
      workspaceId: ws.id,
      agentIds: sortedUnique(keptIds),
      representativeId: oldest?.id ?? null,
      merged: false,
      permissions: oldest ? permissionCopies(draftGrants, oldest.id) : [],
      permissionsMadeAsk: 0,
      // The grants of the agents that stay. Each new vault carries its
      // own agents' rows.
      grantRuleIds: sortedUnique(
        ws.draft
          .filter(
            (r) =>
              r.source === GRANT &&
              r.enabled &&
              !namedAgentIds(r).some((id) => keys.has(id) && !keptIds.has(id)),
          )
          .map((r) => r.id),
      ),
      splits,
      // Left here such a rule would lose its last identity when the last
      // of those agents is deleted, and a rule with no identity applies
      // to everyone.
      movedRuleIds: sortedUnique(movedRules.map((r) => r.id)),
      apiKeyIds: splits.length === 0 ? [] : sortedUnique(ws.apiKeyIds),
      sharedItemIds: givenTo(kept),
      scopeChanges: ws.items
        .filter((i) => items.sharedBy.has(i.id))
        .map((i) => ({ id: i.id, kind: i.kind }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    },
    refusals: [],
  };
};

/**
 * Agents with no profile row in a vault: every one is attached to the
 * vault's profile. They cannot authenticate after 3.0, so what they decide
 * today is not kept. What is kept is the vault's access for the agents
 * connected to it later:
 *
 * - a profile with live permission rows keeps them, and the old agents
 *   just join;
 * - a profile with none gets the merge of the old agents' grants
 *   (`mergePermissions`), and the vault is given the organization's
 *   items they hold.
 *
 * Their grants are disabled and rules naming them are rewritten to the
 * profile. Refused for an unpublished draft, a borrowed key, or tied
 * rules, as a workspace is.
 */
const planVault = (
  v: VaultWithRowless,
  organizationLive: MoveRule[],
  linkable: OrganizationItem[],
): { attach: VaultAttach | null; refusals: Refusal[] } => {
  const refusals: Refusal[] = [];
  if (!sameSnapshot(v.draft, v.published)) {
    refusals.push({
      reason: "refused: unpublished draft",
      ids: [v.vaultId],
    });
  }
  if (v.borrowedFromElsewhere.length > 0) {
    refusals.push({
      reason: "not supported yet: borrowed key",
      ids: sortedUnique(v.borrowedFromElsewhere),
    });
  }
  const vaultLive = live(v.published);
  // An attach publishes the vault when it turns a grant off or rewrites
  // a rule. Refused whether or not this one would publish.
  const tied = tiedRulesThatCanDiffer(v.published);
  if (tied.length > 0) {
    refusals.push({
      reason: "refused: rules that share a priority and can decide differently",
      ids: tied,
    });
  }
  if (refusals.length > 0) return { attach: null, refusals };
  const agentIds = sortedUnique(v.agentIds);
  const attached = new Set(agentIds);
  const hasPermissions = vaultLive.some(
    (r) =>
      r.source === PERMISSION &&
      r.identities.some((i) => i.profileId === v.profileId),
  );
  const merged = hasPermissions
    ? { permissions: [], madeAsk: 0 }
    : mergePermissions(
        live(v.draft).filter((r) => r.source === GRANT),
        agentIds,
      );
  const rules = [...organizationLive, ...vaultLive];
  return {
    attach: {
      vaultId: v.vaultId,
      profileId: v.profileId,
      agentIds,
      grantRuleIds: sortedUnique(
        v.draft
          .filter(
            (r) =>
              r.source === GRANT &&
              r.enabled &&
              r.identities.some(
                (i) => i.agentId !== null && attached.has(i.agentId),
              ),
          )
          .map((r) => r.id),
      ),
      permissions: merged.permissions,
      permissionsMadeAsk: merged.madeAsk,
      sharedItemIds: hasPermissions
        ? []
        : sortedUnique(
            agentIds.flatMap((id) =>
              organizationItemsGivenTo(id, rules, linkable),
            ),
          ),
    },
    refusals: [],
  };
};

/** One entry per reason, its ids merged, sorted by reason. */
const mergeRefusals = (list: Refusal[]): Refusal[] => {
  const merged = new Map<RefusalReason, string[]>();
  for (const r of list) {
    merged.set(r.reason, [...(merged.get(r.reason) ?? []), ...r.ids]);
  }
  return [...merged.entries()]
    .map(([reason, ids]) => ({ reason, ids: sortedUnique(ids) }))
    .sort((a, b) => (a.reason < b.reason ? -1 : 1));
};

/** The plan for one organization. A refusal anywhere refuses all of it:
 * one transaction per organization, and nothing half moved. */
export const planOrganization = (
  input: OrganizationInput,
  options: PlanOptions = { linksOrganizationItems: false },
): OrganizationPlan => {
  const organizationLive = live(input.organizationRules);
  const refusals: Refusal[] = [];
  // A vault an earlier run marked `vault_unsplit` is planned as any other
  // vault with agents that have no profile row: they are attached.
  const rowlessVaults = input.vaultsWithRowless;
  const moves: WorkspaceMove[] = [];

  const orgDraftChanged = !sameSnapshot(
    input.organizationDraft,
    input.organizationRules,
  );
  // An agent given its profile row draws from its vault only, so an
  // organization credential refuses an attach as it refuses a move. A
  // build that can give a vault such an item where it is plans with them
  // instead (`linkable`). A build that never can leaves them where they
  // are, unused, and plans as if the organization held none.
  const hasWork = input.workspaces.length > 0 || rowlessVaults.length > 0;
  const linkable = options.linksOrganizationItems
    ? input.organizationItems
    : [];
  const leavesItems =
    options.leavesOrganizationItems === true && !options.linksOrganizationItems;
  const poolNarrows =
    !options.linksOrganizationItems &&
    !leavesItems &&
    input.organizationItems.length > 0;
  if (hasWork && poolNarrows) {
    refusals.push({
      reason: "not supported yet: organization credentials",
      ids: sortedUnique(input.organizationItems.map((i) => i.id)),
    });
  }
  if (hasWork && linkable.length > 0) {
    // The live rules that decide for the agents this plan touches. Only a
    // rule that names an agent, a user or a group: one that names no one
    // gives no credential, and one that names only vault profiles gives a
    // profile's agents nothing at this level today, and nothing after.
    const giving = [
      ...organizationLive,
      ...input.workspaces.flatMap((w) => live(w.published)),
      ...input.vaultsWithRowless.flatMap((v) => live(v.published)),
    ].filter(
      (r) =>
        givesCredentials(r) && r.identities.some((i) => i.profileId === null),
    );
    const held = new Set(linkable.map((i) => `${i.kind}\n${i.id}`));
    // On a vault's profile such a rule gives nothing, so the agents it
    // names would lose every item it gives them today.
    const everyItem = giving
      .filter((r) =>
        r.targets.some(
          (t) =>
            t.secretScope === "organization" ||
            t.appConnectionScope === "organization",
        ),
      )
      .map((r) => r.id);
    if (everyItem.length > 0) {
      refusals.push({
        reason: "not supported yet: a grant on every organization credential",
        ids: sortedUnique(everyItem),
      });
    }
    // Such a rule gives the item to every agent of a vault the person can
    // use. The plan gives a vault only what a rule gives its agents by
    // name, so those agents would lose the item.
    const throughPeople = giving
      .filter(
        (r) =>
          hasPrincipal(r) &&
          r.targets.some((t) => {
            const named = itemNamedBy(t);
            return named !== null && held.has(`${named.kind}\n${named.id}`);
          }),
      )
      .map((r) => r.id);
    if (throughPeople.length > 0) {
      refusals.push({
        reason:
          "not supported yet: a rule naming a user or a group that gives an organization credential",
        ids: sortedUnique(throughPeople),
      });
    }
  }
  const takenNames = new Set(input.workspaceNames.map(foldName));
  const attaches: VaultAttach[] = [];
  for (const v of [...rowlessVaults].sort((a, b) =>
    a.vaultId < b.vaultId ? -1 : 1,
  )) {
    const planned = planVault(v, organizationLive, linkable);
    if (planned.attach) attaches.push(planned.attach);
    refusals.push(...planned.refusals);
  }
  for (const ws of [...input.workspaces].sort((a, b) =>
    a.id < b.id ? -1 : 1,
  )) {
    const planned = planWorkspace(
      ws,
      organizationLive,
      input.organizationDraft,
      takenNames,
      linkable,
      options.linksOrganizationItems && options.promotesWorkspaceItems === true,
    );
    if (planned.move) moves.push(planned.move);
    refusals.push(...planned.refusals);
  }
  // An item that becomes the organization's joins the organization's
  // level, which an agent with no profile row in any vault draws from.
  // Two kinds of rule would then reach it and do not today, so each
  // refuses the organization.
  const changes = moves.flatMap((m) =>
    m.scopeChanges.map((c) => ({ ...c, workspaceId: m.workspaceId })),
  );
  if (changes.length > 0) {
    // A rule of another workspace or vault that names the item by id, on
    // or off, whatever it decides. A vault the move has nothing to do in
    // counts too: its rules stay as they are, and would reach the item.
    // A rule of the organization that names it has refused the split
    // already, in `planItems`.
    const elsewhere = [
      ...input.workspaces.map((w) => ({
        id: w.id,
        rules: [...w.draft, ...w.published],
      })),
      ...input.vaultsWithRowless.map((v) => ({
        id: v.vaultId,
        rules: [...v.draft, ...v.published],
      })),
      ...input.settledVaults.map((v) => ({
        id: v.vaultId,
        rules: [...v.draft, ...v.published],
      })),
    ].flatMap((place) =>
      place.rules
        .filter((r) =>
          r.targets.some((t) => {
            const named = itemNamedBy(t);
            return (
              named !== null &&
              changes.some(
                (c) =>
                  c.id === named.id &&
                  c.kind === named.kind &&
                  c.workspaceId !== place.id,
              )
            );
          }),
        )
        .map((r) => r.id),
    );
    if (elsewhere.length > 0) {
      refusals.push({
        reason:
          "not supported yet: a rule outside its vault naming an item that would become the organization's",
        ids: sortedUnique(elsewhere),
      });
    }
  }
  // A live rule of another workspace or vault on every item of the
  // organization's level. One of the organization itself has refused the
  // split already, in `planItems`. An organization that holds items
  // already is refused for the same rule above, and the two are printed
  // as one.
  if (changes.length > 0) {
    const onEveryItem = [
      ...input.workspaces.flatMap((w) => live(w.published)),
      ...input.vaultsWithRowless.flatMap((v) => live(v.published)),
      ...input.settledVaults.flatMap((v) => live(v.published)),
    ]
      .filter(
        (r) =>
          givesCredentials(r) &&
          r.identities.some((i) => i.profileId === null) &&
          r.targets.some(
            (t) =>
              t.secretScope === "organization" ||
              t.appConnectionScope === "organization",
          ),
      )
      .map((r) => r.id);
    if (onEveryItem.length > 0) {
      refusals.push({
        reason: "not supported yet: a grant on every organization credential",
        ids: sortedUnique(onEveryItem),
      });
    }
  }

  // Each moved agent's vault: the workspace it stays in, the new vault it
  // goes to (by its `ref`), or for an attached agent the vault it is in.
  const vaultOf = new Map<string, string>();
  const removed = new Set<string>();
  /** Each workspace's new vaults, by `ref`. */
  const splitRefs = new Map<string, Set<string>>();
  for (const m of moves) {
    for (const agentId of m.agentIds) vaultOf.set(agentId, m.workspaceId);
    splitRefs.set(m.workspaceId, new Set(m.splits.map((s) => s.ref)));
    for (const s of m.splits) {
      for (const agentId of s.agentIds) vaultOf.set(agentId, s.ref);
    }
    for (const id of m.movedRuleIds) removed.add(id);
  }
  for (const a of attaches) {
    for (const agentId of a.agentIds) vaultOf.set(agentId, a.vaultId);
  }
  for (const m of moves) {
    const ws = input.workspaces.find((w) => w.id === m.workspaceId);
    if (!ws || m.splits.length === 0) continue;
    const changed = agentsChangedBySplit(
      ws,
      m,
      organizationLive,
      vaultOf,
      splitRefs.get(ws.id) ?? new Set(),
    );
    if (changed.length > 0) {
      refusals.push({
        reason: "refused: the split would change what an agent may do",
        ids: changed,
      });
    }
  }
  const rewrites: IdentityRewrite[] = [];
  /** The agents a rule names that the move gives a vault's profile. */
  const movedAgentsOf = (rule: MoveRule): string[] =>
    removed.has(rule.id)
      ? []
      : sortedUnique(
          rule.identities.flatMap((i) =>
            i.agentId !== null && vaultOf.has(i.agentId) ? [i.agentId] : [],
          ),
        );
  const rewrite = (rule: MoveRule, workspaceId: string) => {
    const agentIds = movedAgentsOf(rule);
    if (agentIds.length === 0) return;
    rewrites.push({
      ruleId: rule.id,
      scope: "workspace",
      workspaceId,
      agentIds,
      // A workspace's rules are read only for its own vault, so the
      // agents that left it for a new vault are named by the copy there,
      // not here. A rule that names none but those is removed above, so
      // this list is never empty: a rule with no identity is for everyone.
      vaultIds: sortedUnique(
        agentIds.flatMap((a) => {
          const v = vaultOf.get(a);
          return v === undefined || splitRefs.get(workspaceId)?.has(v)
            ? []
            : [v];
        }),
      ),
      enabled: rule.enabled,
    });
  };
  // Every draft rule, enabled or not, so a rule turned on later still
  // means the same agents. Grants are not rewritten: they become
  // permissions and are disabled.
  for (const ws of input.workspaces) {
    for (const rule of ws.draft) {
      if (rule.source !== GRANT) rewrite(rule, ws.id);
    }
  }
  for (const v of rowlessVaults) {
    for (const rule of v.draft) {
      if (rule.source !== GRANT) rewrite(rule, v.vaultId);
    }
  }
  // An organization rule that names a moved agent stops matching it: an
  // agent with a profile row is matched by its vault's record, never by
  // its own id. A block would stop applying, and an allow would be lost.
  // The move cannot make such a rule name the vault instead, because
  // deleting that vault later would leave the rule with no identity, and
  // a rule with no identity is for everyone. So such an organization is
  // not moved.
  //
  // Both sets of rows are read. The LIVE rows are what the gateway
  // enforces today, whatever the draft says. The DRAFT rows are what the
  // next publish makes live. A rule that is off counts: turned on later
  // it would name agents it no longer matches. A grant counts too. No
  // writer makes one at this scope, but the table allows it, and the
  // agent would lose it. Each row is named by its id.
  const organizationRulesNamingAgents = sortedUnique(
    [...input.organizationRules, ...input.organizationDraft]
      .filter((rule) => movedAgentsOf(rule).length > 0)
      .map((rule) => rule.id),
  );
  const namesAgents = organizationRulesNamingAgents.length > 0;
  if (namesAgents) {
    refusals.push({
      reason: "not supported yet: an organization rule naming an agent",
      ids: organizationRulesNamingAgents,
    });
  }
  // Changing such a rule would publish the organization's whole draft. The
  // move does not change one today. These two stay beside the refusal
  // above, so the day it is lifted they still stand: a draft that differs
  // from what is live, and a pair of rules a publish could swap.
  if (namesAgents) {
    const tied = tiedRulesThatCanDiffer(input.organizationRules);
    if (tied.length > 0) {
      refusals.push({
        reason:
          "refused: rules that share a priority and can decide differently",
        ids: tied,
      });
    }
  }
  if (orgDraftChanged && namesAgents) {
    refusals.push({
      reason: "refused: unpublished draft",
      ids: [input.organizationId],
    });
  }

  const merged = mergeRefusals(refusals);
  const refused = merged.length > 0;
  const given = new Set([
    ...moves.flatMap((m) => [
      ...m.sharedItemIds,
      ...m.splits.flatMap((s) => s.sharedItemIds),
    ]),
    ...attaches.flatMap((a) => a.sharedItemIds),
  ]);
  return {
    organizationId: input.organizationId,
    skippedWorkspaceIds: sortedUnique(input.linkedWorkspaceIds),
    moves: refused ? [] : moves,
    attaches: refused ? [] : attaches,
    rewrites: refused
      ? []
      : rewrites.sort((a, b) => (a.ruleId < b.ruleId ? -1 : 1)),
    unlinkedOrganizationItemIds: refused
      ? []
      : sortedUnique(linkable.filter((i) => !given.has(i.id)).map((i) => i.id)),
    unusedOrganizationItemIds:
      refused || !leavesItems
        ? []
        : sortedUnique(input.organizationItems.map((i) => i.id)),
    refusals: merged,
  };
};

/** Whether a plan writes anything. */
export const planHasWork = (plan: OrganizationPlan): boolean =>
  plan.moves.length > 0 || plan.attaches.length > 0;

/** A stable text of a plan: what the dry run printed is what applies. */
export const planFingerprint = (plan: OrganizationPlan): string =>
  JSON.stringify(plan);
