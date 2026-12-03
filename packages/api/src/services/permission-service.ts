import { randomUUID } from "node:crypto";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getAppPermissionDefinition } from "../apps/app-permissions";
import { ServiceError } from "./errors";
import { VAULT_NOT_MOVED } from "./vault-agent-rule";
import { POLICY_RULE_ORDER } from "../lib/policy-rule-order";
import {
  PERMISSION_SOURCE,
  gatedActions,
  lockScope,
  publishDraftInTx,
} from "./policy-service";
import { getRuleActionGate } from "../providers";

/**
 * What agents may do with an item, read from the `policy_rules` rows on
 * the vault's hidden access record.
 *
 * A permission is a published, enabled rule on the vault (`scope =
 * 'workspace'`), with `source = 'permission'`, one identity on the vault's
 * access record, and a target on the item. A target with no tools is the
 * item's own switch. A target that names tools sets those tools.
 *
 * Levels map onto today's columns: `allow` is allow, `ask` is allow with
 * `require_approval`, `never` is block.
 *
 * Before the vault data move almost no item has a permission row. Such
 * an item reads `null`, never the defaults: the gateway still runs
 * each agent's old grants until then, and a computed "allow" could show
 * allowed for a request it refuses.
 */

export { PERMISSION_SOURCE };

export const PERMISSION_LEVELS = ["allow", "ask", "never"] as const;
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

export const TOOL_CLASSES = ["read", "write"] as const;
export type ToolClass = (typeof TOOL_CLASSES)[number];

/** Which item a permission is read for. */
export type PermissionItem =
  | { table: "secret"; id: string }
  | { table: "connection"; id: string; provider: string };

export interface PermissionRuleRow {
  action: string;
  requireApproval: boolean;
  targets: {
    kind: string;
    secretId: string | null;
    appConnectionId: string | null;
    appTools: string[];
  }[];
}

export interface ToolPermission {
  tool: string;
  /** Human label from the app's catalog, e.g. "Search messages". The tool id when the catalog has none. */
  name: string;
  /** What the tool does, from the catalog. Empty when the catalog has none. */
  description: string;
  class: ToolClass;
  /** null: nothing set for this tool or its item yet. */
  level: PermissionLevel | null;
}

export interface ItemPermissions {
  /** The item's own switch. null: not set on this vault yet. */
  item: PermissionLevel | null;
  tools: ToolPermission[];
}

export interface PermissionSummary {
  item: PermissionLevel | null;
  allow: number;
  ask: number;
  never: number;
}

/** A rule's level. An action this code does not know reads as unset. */
export const levelOfRule = (rule: {
  action: string;
  requireApproval: boolean;
}): PermissionLevel | null => {
  if (rule.action === "block") return "never";
  if (rule.action === "allow") return rule.requireApproval ? "ask" : "allow";
  return null;
};

/**
 * An app's tools with their class, in catalog order. A tool listed under
 * both classes is a write, as the grants code treats it.
 */
export const toolClassesOf = (provider: string): Map<string, ToolClass> => {
  const classes = new Map<string, ToolClass>();
  for (const group of getAppPermissionDefinition(provider)?.groups ?? []) {
    for (const tool of group.tools) {
      if (classes.get(tool.id) !== "write")
        classes.set(tool.id, group.category);
    }
  }
  return classes;
};

/** A tool's label and description from the app's catalog. Missing: the id and "". */
export interface ToolLabel {
  name: string;
  description: string;
}

/**
 * The labels of an app's tools, keyed by id. A tool listed under both
 * classes keeps the first listing's label.
 */
export const toolLabelsOf = (provider: string): Map<string, ToolLabel> => {
  const labels = new Map<string, ToolLabel>();
  for (const group of getAppPermissionDefinition(provider)?.groups ?? []) {
    for (const tool of group.tools) {
      if (!labels.has(tool.id)) {
        labels.set(tool.id, {
          name: tool.name || tool.id,
          description: tool.description ?? "",
        });
      }
    }
  }
  return labels;
};

const targetsItem = (
  target: PermissionRuleRow["targets"][number],
  item: PermissionItem,
): boolean =>
  item.table === "secret"
    ? target.kind === "secret" && target.secretId === item.id
    : target.kind === "connection" && target.appConnectionId === item.id;

/**
 * The tools some permission rule on the item names itself, as opposed to a
 * tool that only reads at the item's level. An approval card names a tool
 * only when the rule that held the request lists it.
 */
export const toolsWithOwnRow = (
  item: PermissionItem,
  rules: PermissionRuleRow[],
): Set<string> =>
  new Set(
    rules.flatMap((rule) =>
      rule.targets.flatMap((target) =>
        targetsItem(target, item) ? target.appTools : [],
      ),
    ),
  );

/**
 * One item's permissions from the vault's permission rules, given in
 * priority order (first match wins, as the gateway reads them).
 */
export const itemPermissionsFrom = (
  item: PermissionItem,
  rules: PermissionRuleRow[],
): ItemPermissions => {
  let itemLevel: PermissionLevel | null = null;
  let itemSet = false;
  const toolLevels = new Map<string, PermissionLevel | null>();
  for (const rule of rules) {
    const level = levelOfRule(rule);
    for (const target of rule.targets) {
      if (!targetsItem(target, item)) continue;
      if (target.appTools.length === 0) {
        if (!itemSet) {
          itemSet = true;
          itemLevel = level;
        }
        continue;
      }
      for (const tool of target.appTools) {
        if (!toolLevels.has(tool)) toolLevels.set(tool, level);
      }
    }
  }
  if (item.table === "secret") return { item: itemLevel, tools: [] };
  // Tools come from the app's catalog. A rule on a tool the catalog no
  // longer lists has no class to show, so it is left out.
  const tools: ToolPermission[] = [];
  const labels = toolLabelsOf(item.provider);
  for (const [tool, cls] of toolClassesOf(item.provider)) {
    // A tool's own row first, then the item's base (first match, as the
    // gateway reads them). A never base with no tool rows is the switch
    // off: never on every tool. A never base WITH tool rows is "the tools
    // not listed: never", the shape an old grant maps to.
    const level = toolLevels.get(tool) ?? itemLevel ?? null;
    const label = labels.get(tool) ?? { name: tool, description: "" };
    tools.push({
      tool,
      name: label.name,
      description: label.description,
      class: cls,
      level,
    });
  }
  return { item: itemLevel, tools };
};

/** The short form the vault's item list shows. */
export const summarize = (permissions: ItemPermissions): PermissionSummary => {
  const summary: PermissionSummary = {
    item: permissions.item,
    allow: 0,
    ask: 0,
    never: 0,
  };
  for (const tool of permissions.tools) {
    if (tool.level) summary[tool.level] += 1;
  }
  return summary;
};

/**
 * Every live permission rule on one vault, in priority order. Fenced to the
 * organization through the vault. No vault access record: none.
 */
export const loadVaultPermissionRules = async (
  organizationId: string,
  vaultId: string,
  client: Prisma.TransactionClient | typeof db = db,
): Promise<PermissionRuleRow[]> => {
  const link = await client.accessProfileVault.findFirst({
    where: { vaultId, organizationId },
    select: { profileId: true },
  });
  if (!link) return [];
  // The live set is the newest published generation, as the gateway reads
  // it. Older generations stay for rollback and must never be read here.
  const live = await client.policyRuleV2.aggregate({
    where: {
      scope: "workspace",
      workspaceId: vaultId,
      workspace: { organizationId },
      status: "published",
    },
    _max: { generation: true },
  });
  if (live._max.generation === null) return [];
  return client.policyRuleV2.findMany({
    where: {
      scope: "workspace",
      workspaceId: vaultId,
      workspace: { organizationId },
      source: PERMISSION_SOURCE,
      status: "published",
      generation: live._max.generation,
      enabled: true,
      identities: { some: { profileId: link.profileId } },
    },
    orderBy: POLICY_RULE_ORDER,
    select: {
      action: true,
      requireApproval: true,
      targets: {
        select: {
          kind: true,
          secretId: true,
          appConnectionId: true,
          appTools: true,
        },
      },
    },
  });
};

// ── Writes ───────────────────────────────────────────────────────────────────
//
// Every write goes the grants way: it replaces the item's DRAFT permission
// rules under the vault's scope lock, then publishes the whole draft. So
// there is one writer of published rows, and every other policy write in
// the vault carries the permission rules forward (`publishDraftInTx`
// copies the profile identity and keeps them in the tail band).
//
// The gateway matches a profile identity to the agents on that profile, so
// these rows enforce, never and ask included, for every agent on the vault.
// An agent with no profile row has no access.

type Tx = Prisma.TransactionClient;

/** The levels to write for one item: its switch and any tool that differs. */
export interface PermissionWrite {
  item: PermissionLevel | null;
  tools: { tool: string; level: PermissionLevel }[];
}

const ruleColumns = (
  level: PermissionLevel,
): { action: "allow" | "block"; requireApproval: boolean } =>
  level === "never"
    ? { action: "block", requireApproval: false }
    : { action: "allow", requireApproval: level === "ask" };

const targetsItemWhere = (
  item: PermissionItem,
): Prisma.PolicyRuleV2WhereInput =>
  item.table === "secret"
    ? { targets: { some: { secretId: item.id } } }
    : { targets: { some: { appConnectionId: item.id } } };

/**
 * Checks a permission write against the item: a key has no tools, and an
 * app's tools must be in its catalog. `UNPROCESSABLE` otherwise.
 */
export const assertPermissionWrite = (
  item: PermissionItem,
  write: PermissionWrite,
): void => {
  if (item.table === "secret" && write.tools.length > 0) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "A key has no tools. Set the item's level only.",
    );
  }
  if (item.table === "connection") {
    const known = toolClassesOf(item.provider);
    const unknown = write.tools.filter((t) => !known.has(t.tool));
    if (unknown.length > 0) {
      throw new ServiceError(
        "UNPROCESSABLE",
        `Not a tool of this app: ${unknown.map((t) => t.tool).join(", ")}.`,
      );
    }
  }
  const seen = new Set<string>();
  for (const t of write.tools) {
    if (seen.has(t.tool)) {
      throw new ServiceError("UNPROCESSABLE", `Tool listed twice: ${t.tool}.`);
    }
    seen.add(t.tool);
  }
};

/**
 * The plan gate for a write that needs approval, as grants and policy rules
 * call it (`grants-service`, `policy-service` `gatedActions`). Run before
 * the lock: it reads the plan.
 */
export const assertLevelsAllowed = async (
  vaultId: string,
  write: PermissionWrite,
): Promise<void> => {
  const asks =
    write.item === "ask" || write.tools.some((t) => t.level === "ask");
  if (!asks) return;
  await getRuleActionGate().assertAllowed(
    { workspaceId: vaultId },
    gatedActions({ requireApproval: true }),
  );
};

/** The vault's access record, in the caller's organization. */
const vaultRecord = async (
  client: Tx | typeof db,
  organizationId: string,
  vaultId: string,
): Promise<string> => {
  const link = await client.accessProfileVault.findFirst({
    where: { vaultId, organizationId },
    select: { profileId: true },
  });
  if (!link) {
    // Every vault is created with one. A missing one is a broken vault,
    // and writing a rule with no identity would match every agent.
    throw new ServiceError("CONFLICT", VAULT_NOT_MOVED);
  }
  return link.profileId;
};

/**
 * Deletes the item's draft permission rules on one vault. Rows of other
 * sources (custom, grant) that target the item are left alone. Callers hold
 * the scope lock and publish after.
 */
export const deleteItemPermissionsInTx = async (
  tx: Tx,
  vaultId: string,
  item: PermissionItem,
): Promise<void> => {
  await tx.policyRuleV2.deleteMany({
    where: {
      scope: "workspace",
      workspaceId: vaultId,
      status: "draft",
      source: PERMISSION_SOURCE,
      ...targetsItemWhere(item),
    },
  });
};

/**
 * Writes the item's draft permission rules on one vault: the switch rule
 * (no tools) and one rule per tool level, appended after every rule there.
 * Tool rules go first, so a tool's own level wins over the switch
 * (first match). Never an agent identity: the one identity is the vault's
 * access record. Callers hold the scope lock and publish after.
 */
export const writeItemPermissionsInTx = async (
  tx: Tx,
  organizationId: string,
  vaultId: string,
  item: PermissionItem,
  write: PermissionWrite,
  userId: string | null,
): Promise<void> => {
  const profileId = await vaultRecord(tx, organizationId, vaultId);
  const base = { scope: "workspace" as const, workspaceId: vaultId };
  const tail = await tx.policyRuleV2.aggregate({
    where: { ...base, status: "draft", isDefault: false },
    _max: { priority: true },
  });
  const first = (tail._max.priority ?? 0) + 1;
  const rows = [
    ...write.tools.map((t) => ({
      name: `Permission ${t.tool}`,
      level: t.level,
      tools: [t.tool],
    })),
    ...(write.item === null
      ? []
      : [{ name: "Permission", level: write.item, tools: [] }]),
  ].map((row, i) => ({ ...row, id: randomUUID(), priority: first + i }));
  if (rows.length === 0) return;
  // Three inserts however many tools the app has: a large catalog is a
  // few hundred rows, and a connect writes them all.
  await tx.policyRuleV2.createMany({
    data: rows.map((row) => ({
      ...base,
      id: row.id,
      status: "draft",
      generation: 0,
      priority: row.priority,
      isDefault: false,
      enabled: true,
      source: PERMISSION_SOURCE,
      logicalId: randomUUID(),
      name: row.name,
      ...ruleColumns(row.level),
      createdByUserId: userId,
    })),
  });
  await tx.policyRuleIdentity.createMany({
    data: rows.map((row) => ({ ruleId: row.id, profileId })),
  });
  await tx.policyRuleTarget.createMany({
    data: rows.map((row) =>
      item.table === "secret"
        ? { ruleId: row.id, kind: "secret", secretId: item.id }
        : {
            ruleId: row.id,
            kind: "connection",
            appConnectionId: item.id,
            appTools: row.tools,
          },
    ),
  });
};

/**
 * The limits of a vault's policy transaction. It writes an item's rows one
 * by one and then publishes, which copies the vault's whole draft row by
 * row, so its time grows with the vault. Prisma's default of five seconds
 * is too short for it: a connect of an app with a large catalog, or into a
 * vault with a few hundred rules, ran past it on a busy machine and the
 * connect failed. The vault's advisory lock already keeps writers in line.
 */
export const VAULT_POLICY_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 };

/**
 * Runs `work` under the vault's scope lock, then publishes its draft. An
 * `existingTx` runs the work there, so a caller's write and audit row can
 * commit with the permission change. That caller sets the outer
 * transaction's limits: `VAULT_POLICY_TX_OPTIONS` for a vault of any size.
 */
export const withVaultPolicyTx = <T>(
  vaultId: string,
  userId: string | null,
  work: (tx: Tx) => Promise<T>,
  extraLocks: string[] = [],
  existingTx?: Tx,
): Promise<T> => {
  const run = async (tx: Tx): Promise<T> => {
    // Lock in a fixed order, so a move A to B and one B to A never deadlock.
    const vaults = [...new Set([vaultId, ...extraLocks])].sort();
    for (const id of vaults) {
      await lockScope(tx, { scope: "workspace", workspaceId: id });
    }
    const result = await work(tx);
    for (const id of vaults) {
      await publishDraftInTx(
        tx,
        { scope: "workspace", workspaceId: id },
        userId,
      );
    }
    return result;
  };
  return existingTx
    ? run(existingTx)
    : db.$transaction(run, VAULT_POLICY_TX_OPTIONS);
};

/** The default of a new key item: always allow. */
export const KEY_DEFAULT: PermissionWrite = { item: "allow", tools: [] };

/**
 * The default of a newly connected app: everything is allowed. One "allow"
 * row per tool of the app's catalog (reads and writes alike), and the item's
 * own level at "allow" for any request no tool describes. An app with no
 * catalog has no tools to name, so it gets the item's level alone.
 *
 * Every tool is named, not only left at the item's level, because the
 * gateway names a tool on an approval card only when the rule that held the
 * request lists it (`grant_tool_of`), and a user who later turns a tool to
 * "ask" gets a card that names it. It holds no "ask", so it never needs
 * leave from the plan gate.
 */
export const appDefaultWrite = (provider: string): PermissionWrite => ({
  item: "allow",
  tools: [...toolClassesOf(provider)].map(([tool]) => ({
    tool,
    level: "allow" as const,
  })),
});

/** A new app's default, settled for one vault before its transaction. */
export interface VaultAppDefault {
  /** The organization of the vault's access record. */
  organizationId: string;
  write: PermissionWrite;
}

/**
 * The default to write when an app is connected in `vaultId`, or `null` for
 * a vault with no access record (an older one that is not moved yet):
 * such a vault gets no permission rule and stays as it was. Run before the
 * transaction, like the reads a connect makes there.
 */
export const appDefaultFor = async (
  vaultId: string,
  provider: string,
): Promise<VaultAppDefault | null> => {
  const link = await db.accessProfileVault.findUnique({
    where: { vaultId },
    select: { organizationId: true },
  });
  if (!link) return null;
  return {
    organizationId: link.organizationId,
    write: appDefaultWrite(provider),
  };
};

/**
 * Writes a new app's default and publishes the vault, inside a transaction
 * the caller already runs (the GitHub installation connect holds its own
 * lock there). Takes the vault's policy lock first. Everywhere else the
 * default is written through `withVaultPolicyTx`.
 */
export const writeAppDefaultInTx = async (
  tx: Tx,
  vaultId: string,
  connection: { id: string; provider: string },
  appDefault: VaultAppDefault,
  userId: string | null,
): Promise<void> => {
  const base = { scope: "workspace" as const, workspaceId: vaultId };
  await lockScope(tx, base);
  await writeItemPermissionsInTx(
    tx,
    appDefault.organizationId,
    vaultId,
    { table: "connection", id: connection.id, provider: connection.provider },
    appDefault.write,
    userId,
  );
  await publishDraftInTx(tx, base, userId);
};
