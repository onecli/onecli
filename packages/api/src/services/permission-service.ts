import { randomUUID } from "node:crypto";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getAppPermissionDefinition } from "../apps/app-permissions";
import { setAtProvider } from "../apps/missing-permissions";
import {
  missingPermissionTools,
  ungrantedAmong,
  ungrantedClasses,
  unusableTools,
  type MissingPermissionTools,
} from "../apps/tool-grants";
import {
  TOOL_CLASSES,
  sameRequestTools,
  toolClassesOf,
  type ToolClass,
} from "../apps/tool-classes";
import { methodsOf } from "../apps/app-permissions/types";
import { ServiceError } from "./errors";
import {
  PERMISSION_LEVELS,
  STRICTNESS,
  stricterLevel,
} from "../lib/permission-levels";
import type {
  PermissionLevel,
  PermissionWrite,
} from "../lib/permission-levels";
import { POLICY_RULE_ORDER } from "../lib/policy-rule-order";
import {
  PERMISSION_SOURCE,
  gatedActions,
  lockScope,
  publishDraftInTx,
} from "./policy-service";
import { narrowestFirst, toolOverlapOf } from "./permission-tool-order";
import { methodAllows } from "./policy-translation/evaluator";
import { getRuleActionGate } from "../providers";

/**
 * What agents may do with a service, read from the `policy_rules` rows on
 * the vault's hidden access record.
 *
 * A permission is a published, enabled rule on the vault (`scope =
 * 'workspace'`), with `source = 'permission'`, one identity on the vault's
 * access record, and a target on the service. A target that names tools
 * sets those tools. A target with no tools decides every request that is
 * none of the app's tools: one such row for all of them, or two, the first
 * narrowed by method, when other reads (GET, HEAD) and other writes (every
 * other method) differ.
 *
 * Levels map onto today's columns: `allow` is allow, `ask` is allow with
 * `require_approval`, `never` is block.
 *
 * A service may have no permission row (a level cleared, or old data).
 * Such a service reads `null`, never the defaults: the gateway gives it to
 * no session until a person sets a level, and a computed "allow" would
 * show allowed for a request it refuses.
 */

/**
 * Why a vault with no access record refuses agent sessions and
 * permissions. Every vault is made with one, and the migration refuses a
 * database that holds a vault without, so this is a guard: no caller
 * should meet it.
 */
export const VAULT_HAS_NO_ACCESS_RECORD =
  "This vault has no access record, so nothing can be allowed on it. Make a new vault and add your services there.";

export { PERMISSION_SOURCE };

export { PERMISSION_LEVELS };
export type { PermissionLevel, PermissionWrite };

/** Which service a permission is read for. */
export type PermissionService =
  | { table: "secret"; id: string }
  | {
      table: "connection";
      id: string;
      provider: string;
      /**
       * What the connection was granted, as its provider reported it. With
       * it a read says which tools the connection can use
       * (`ToolPermission.granted`). Left out: every tool is, as for a write,
       * which stores a level and asks no more.
       */
      scopes?: readonly string[];
    };

export interface PermissionRuleRow {
  action: string;
  requireApproval: boolean;
  targets: {
    kind: string;
    secretId: string | null;
    appConnectionId: string | null;
    appTools: string[];
    /**
     * Narrows a target with no tools by HTTP method, as stored: `GET,HEAD`
     * is those two, `!GET,HEAD` every other. null or absent: any method.
     */
    method?: string | null;
  }[];
}

/**
 * The levels that can decide a tool with none of its own: `otherReads` for
 * one that only reads by its method (GET, HEAD), `otherWrites` for one that
 * never does, and `service`, the stricter of the two, for one sent both
 * ways. Not the tool's class: a search can be a POST.
 */
export const TOOL_FALLBACKS = ["otherReads", "otherWrites", "service"] as const;
export type ToolFallback = (typeof TOOL_FALLBACKS)[number];

export interface ToolPermission {
  tool: string;
  /** Human label from the app's catalog, e.g. "Search messages". The tool id when the catalog has none. */
  name: string;
  /** What the tool does, from the catalog. Empty when the catalog has none. */
  description: string;
  class: ToolClass;
  /** null: nothing set for this tool or its service yet. */
  level: PermissionLevel | null;
  /**
   * false: the tool needs a permission the connection does not hold, so the
   * provider refuses it whatever its level (`ungrantedTools`). Its level is
   * kept and comes back with the permission. Not false for a tool that is
   * the same request as one the connection can use: its level still decides
   * that request.
   */
  granted: boolean;
  /**
   * Whether the connection can use this very tool (`unusableTools`): false
   * for every tool that is not `granted`, and for one that is only because
   * it is the same request as another. For a list of what works, as an
   * agent is told. It is in no answer.
   */
  usable: boolean;
  /**
   * The level a call of this tool meets. Its `level`, unless a tool that is
   * the same request has a level of its own: the gateway cannot tell the two
   * apart, and the strictest one set decides them all. In no answer either:
   * an agent is told it as the action's level.
   */
  meets: PermissionLevel | null;
  /** The level that decides the tool when it has none of its own. */
  fallsTo: ToolFallback;
}

export interface ServicePermissions {
  /**
   * The service's own switch. null: not set on this vault yet. For an app
   * whose other reads and other writes differ, the stricter of the two.
   */
  service: PermissionLevel | null;
  /** A GET or HEAD request that is none of the app's tools. A key: `service`. */
  otherReads: PermissionLevel | null;
  /** Any other request that is none of the app's tools. A key: `service`. */
  otherWrites: PermissionLevel | null;
  /** Whether other reads and other writes can be set apart on this service. */
  otherSplit: boolean;
  tools: ToolPermission[];
  /**
   * The app's permissions that the connection does not hold: the app's own
   * names for them. Empty for a plain key, and for a connection that holds
   * them all or whose grant is not known. Each with the tools it would add.
   */
  notGranted: MissingPermissionTools[];
  /** The classes the connection can do nothing of, for want of a permission
   *  (`ungrantedClasses`). Empty for a key. */
  ungranted: ToolClass[];
  /**
   * The app's sign-in asks for nothing: what a connection holds is set on
   * the app at its provider (`setAtProvider`). What is not granted is then
   * added there, and signing in again only reads it.
   */
  grantSetAtApp: boolean;
}

/** How many tools are at each level. A tool with no level is not counted,
 *  and neither is one the connection cannot use (`ToolPermission.granted`). */
export interface LevelCounts {
  allow: number;
  ask: number;
  never: number;
}

export interface PermissionSummary extends LevelCounts {
  service: PermissionLevel | null;
  otherReads: PermissionLevel | null;
  otherWrites: PermissionLevel | null;
  /** The tools are every request the app can make, so the levels above decide
   *  none (`AppPermissionDefinition.exhaustive`). */
  exhaustive: boolean;
  /** The tools that read, by level. All zero for a key: it has no tools. */
  read: LevelCounts;
  /** The tools that write, by level. All zero for a key. */
  write: LevelCounts;
  /** What the connection was given no permission for
   *  (`ServicePermissions.ungranted`): agents cannot use it, whatever the
   *  levels say. Empty for a key. */
  ungranted: ToolClass[];
  /**
   * The app asks for a permission the connection does not hold
   * (`ServicePermissions.notGranted` names them). Known from the list, so a
   * screen can keep the note's place while the permissions load.
   */
  missingPermissions: boolean;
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

// The classes, and an app's tools with theirs: shared with the grant check.
export { TOOL_CLASSES, toolClassesOf };
export type { ToolClass };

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

/** The methods "other reads" covers. Every other method is an other write. */
const READ_METHODS = ["GET", "HEAD"] as const;
const READS_ONLY = READ_METHODS.join(",");
const WRITES_ONLY = `!${READS_ONLY}`;

const isReadMethod = (method: string): boolean =>
  READ_METHODS.some((m) => m === method.toUpperCase());

/**
 * Whether a service takes two levels for requests outside its tools. A key
 * has no tools. An app with no catalog has nothing to be outside of. On an
 * app where a GET can change data (`getCanWrite`: AWS, Salesforce, Vertex
 * AI) the method says nothing about the risk, and on a database front door
 * every statement is one of the tools (`exhaustive`).
 */
export const otherSplitOf = (service: PermissionService): boolean => {
  if (service.table === "secret") return false;
  const definition = getAppPermissionDefinition(service.provider);
  if (!definition || definition.getCanWrite || definition.exhaustive)
    return false;
  return definition.groups.some((group) => group.tools.length > 0);
};

/**
 * Which whole-app level each tool with no row of its own falls to, by the
 * methods it answers on. A tool with no method answers on any.
 */
const toolFallbacksOf = (provider: string): Map<string, ToolFallback> => {
  const fallbacks = new Map<string, ToolFallback>();
  for (const group of getAppPermissionDefinition(provider)?.groups ?? []) {
    for (const tool of group.tools) {
      const methods = methodsOf(tool);
      const own: ToolFallback =
        methods.length === 0
          ? "service"
          : methods.every(isReadMethod)
            ? "otherReads"
            : methods.some(isReadMethod)
              ? "service"
              : "otherWrites";
      const seen = fallbacks.get(tool.id);
      fallbacks.set(
        tool.id,
        seen === undefined || seen === own ? own : "service",
      );
    }
  }
  return fallbacks;
};

const targetsService = (
  target: PermissionRuleRow["targets"][number],
  service: PermissionService,
): boolean =>
  service.table === "secret"
    ? target.kind === "secret" && target.secretId === service.id
    : target.kind === "connection" && target.appConnectionId === service.id;

/**
 * The tools some permission rule on the service names itself, as opposed to a
 * tool that only reads at the service's level. An approval card names a tool
 * only when the rule that held the request lists it.
 */
export const toolsWithOwnRow = (
  service: PermissionService,
  rules: PermissionRuleRow[],
): Set<string> =>
  new Set(
    rules.flatMap((rule) =>
      rule.targets.flatMap((target) =>
        targetsService(target, service) ? target.appTools : [],
      ),
    ),
  );

/** The strictest level set on one of `tools`, or `otherwise` with none set. */
const strictestSet = (
  tools: readonly string[],
  levels: ReadonlyMap<string, PermissionLevel | null>,
  otherwise: PermissionLevel | null,
): PermissionLevel | null => {
  let strictest: PermissionLevel | null = null;
  for (const tool of tools) {
    const level = levels.get(tool);
    if (level) strictest = strictest ? stricterLevel(strictest, level) : level;
  }
  return strictest ?? otherwise;
};

/**
 * One service's permissions from the vault's permission rules, given in
 * priority order (first match wins, as the gateway reads them).
 */
export const servicePermissionsFrom = (
  service: PermissionService,
  rules: PermissionRuleRow[],
): ServicePermissions => {
  // The first whole-service row that covers a GET decides other reads, the
  // first that covers any other method decides other writes. A row with no
  // method covers both.
  let reads: PermissionLevel | null = null;
  let readsSet = false;
  let writes: PermissionLevel | null = null;
  let writesSet = false;
  const toolLevels = new Map<string, PermissionLevel | null>();
  for (const rule of rules) {
    const level = levelOfRule(rule);
    for (const target of rule.targets) {
      if (!targetsService(target, service)) continue;
      if (target.appTools.length === 0) {
        // Only an app's target is narrowed by method (the gateway reads the
        // column there alone).
        const method = service.table === "secret" ? null : target.method;
        if (!readsSet && methodAllows(method, "GET")) {
          readsSet = true;
          reads = level;
        }
        if (!writesSet && methodAllows(method, "POST")) {
          writesSet = true;
          writes = level;
        }
        continue;
      }
      for (const tool of target.appTools) {
        if (!toolLevels.has(tool)) toolLevels.set(tool, level);
      }
    }
  }
  const serviceLevel = stricterLevel(reads, writes);
  const levels = {
    service: serviceLevel,
    otherReads: reads,
    otherWrites: writes,
    otherSplit: otherSplitOf(service),
  };
  if (service.table === "secret")
    return {
      ...levels,
      tools: [],
      notGranted: [],
      ungranted: [],
      grantSetAtApp: false,
    };
  // Tools come from the app's catalog. A rule on a tool the catalog no
  // longer lists has no class to show, so it is left out.
  const tools: ToolPermission[] = [];
  const unusable = unusableTools(service.provider, service.scopes);
  const ungranted = ungrantedAmong(service.provider, unusable);
  const same = sameRequestTools(service.provider);
  const labels = toolLabelsOf(service.provider);
  const fallbacks = toolFallbacksOf(service.provider);
  for (const [tool, cls] of toolClassesOf(service.provider)) {
    // A tool's own row first, then the whole-service row its methods reach
    // (first match, as the gateway reads them). A never base with no tool
    // rows is the switch off: never on every tool. A never base WITH tool
    // rows is "the tools not listed: never".
    const fallsTo = fallbacks.get(tool) ?? "service";
    const level = toolLevels.has(tool)
      ? (toolLevels.get(tool) ?? null)
      : levels[fallsTo];
    const label = labels.get(tool) ?? { name: tool, description: "" };
    tools.push({
      tool,
      name: label.name,
      description: label.description,
      class: cls,
      level,
      granted: !ungranted.has(tool),
      usable: !unusable.has(tool),
      meets: strictestSet([tool, ...(same.get(tool) ?? [])], toolLevels, level),
      fallsTo,
    });
  }
  return {
    ...levels,
    tools,
    notGranted: missingPermissionTools(service.provider, service.scopes),
    ungranted: ungrantedClasses(service.provider, service.scopes),
    grantSetAtApp: setAtProvider(service.provider),
  };
};

const noTools = (): LevelCounts => ({ allow: 0, ask: 0, never: 0 });

/** The short form the vault's service list shows. `provider` is the app's,
 *  and left out for a key. */
export const summarize = (
  permissions: ServicePermissions,
  provider?: string,
): PermissionSummary => {
  const catalog = provider ? getAppPermissionDefinition(provider) : undefined;
  const summary: PermissionSummary = {
    service: permissions.service,
    otherReads: permissions.otherReads,
    otherWrites: permissions.otherWrites,
    exhaustive: catalog?.exhaustive ?? false,
    ...noTools(),
    read: noTools(),
    write: noTools(),
    ungranted: permissions.ungranted,
    missingPermissions: permissions.notGranted.length > 0,
  };
  for (const tool of permissions.tools) {
    if (!tool.level || !tool.granted) continue;
    summary[tool.level] += 1;
    summary[tool.class][tool.level] += 1;
  }
  return summary;
};

/**
 * Every live permission rule on one vault, in priority order. Fenced to the
 * organization through the vault. No vault access record: none. `only`: the
 * rules on that one service, which is all its own reading needs.
 */
export const loadVaultPermissionRules = async (
  organizationId: string,
  vaultId: string,
  client: Prisma.TransactionClient | typeof db = db,
  only?: PermissionService,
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
      ...(only && targetsServiceWhere(only)),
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
          method: true,
        },
      },
    },
  });
};

// ── Writes ───────────────────────────────────────────────────────────────────
//
// Every write replaces the service's DRAFT permission rules under the
// vault's scope lock, then publishes the whole draft. So there is one
// writer of published rows, and every other policy write in
// the vault carries the permission rules forward (`publishDraftInTx`
// copies the profile identity and keeps them in the tail band).
//
// The gateway matches a profile identity to the agent sessions of that
// profile's vault, so these rows enforce, never and ask included, for every
// session on the vault.

type Tx = Prisma.TransactionClient;

/** One permission rule to store for a service. */
export interface PermissionRow {
  name: string;
  level: PermissionLevel;
  /** The tools the row names. None: every request outside the app's tools. */
  tools: string[];
  /** Narrows a row with no tools by method. null: any method. */
  method: string | null;
}

/**
 * The tools a write gives a row of its own, narrowest first. A tool the
 * write leaves out is at `service`, and the row for every other request
 * decides it, unless something would decide it first: two levels for the
 * other requests, which split by method and not by tool, or a named tool
 * that describes the same request and is not the narrower of the two. Such
 * a tool is named too, so what it reads as is what the gateway does.
 */
const namedTools = (
  provider: string,
  write: PermissionWrite,
): PermissionWrite["tools"] => {
  const overlap = toolOverlapOf(provider);
  const level = write.service;
  if (level === null) return narrowestFirst(write.tools, overlap);
  const oneLevel =
    (write.otherReads ?? level) === level &&
    (write.otherWrites ?? level) === level;
  const decidedByAnother = (tool: string) =>
    write.tools.some(
      (named) =>
        overlap.overlaps(named.tool, tool) &&
        !overlap.narrower(named.tool, tool),
    );
  const named = new Set(write.tools.map((t) => t.tool));
  const leftOut = [...toolClassesOf(provider).keys()].filter(
    (tool) => !named.has(tool) && (!oneLevel || decidedByAnother(tool)),
  );
  return narrowestFirst(
    [...write.tools, ...leftOut.map((tool) => ({ tool, level }))],
    overlap,
  );
};

/**
 * The rows a write stores, in priority order: the tool rows, narrowest tool
 * first (`narrowestFirst`), then the rows for every other request. The one
 * place that decides them, so the writer, the "Always allow" click and the
 * tests cannot drift. The order comes from the catalog and the levels, never
 * from the order a caller names the tools in.
 *
 * Other reads and other writes equal: one row with no method. Different: the
 * stricter one first, narrowed to its methods, then the other with none. So
 * an engine that ignored the method would apply the stricter level to every
 * request, never the looser.
 */
export const permissionRowsOf = (
  service: PermissionService,
  write: PermissionWrite,
): PermissionRow[] => {
  const tools =
    service.table === "connection" ? namedTools(service.provider, write) : [];
  const toolRows: PermissionRow[] = tools.map((t) => ({
    name: `Permission ${t.tool}`,
    level: t.level,
    tools: [t.tool],
    method: null,
  }));
  if (write.service === null) return toolRows;
  const reads = write.otherReads ?? write.service;
  const writes = write.otherWrites ?? write.service;
  if (reads === writes) {
    return [
      ...toolRows,
      { name: "Permission", level: reads, tools: [], method: null },
    ];
  }
  const readsRow = { name: "Permission other reads", level: reads, tools: [] };
  const writesRow = {
    name: "Permission other writes",
    level: writes,
    tools: [],
  };
  return STRICTNESS[reads] > STRICTNESS[writes]
    ? [
        ...toolRows,
        { ...readsRow, method: READS_ONLY },
        { ...writesRow, method: null },
      ]
    : [
        ...toolRows,
        { ...writesRow, method: WRITES_ONLY },
        { ...readsRow, method: null },
      ];
};

const ruleColumns = (
  level: PermissionLevel,
): { action: "allow" | "block"; requireApproval: boolean } =>
  level === "never"
    ? { action: "block", requireApproval: false }
    : { action: "allow", requireApproval: level === "ask" };

const targetsServiceWhere = (
  service: PermissionService,
): Prisma.PolicyRuleV2WhereInput =>
  service.table === "secret"
    ? { targets: { some: { secretId: service.id } } }
    : { targets: { some: { appConnectionId: service.id } } };

/**
 * Checks a permission write against the service: a key has no tools and one
 * level, an app's tools must be in its catalog, and other reads and other
 * writes differ only where the service takes two (`otherSplitOf`).
 * `UNPROCESSABLE` otherwise.
 */
export const assertPermissionWrite = (
  service: PermissionService,
  write: PermissionWrite,
): void => {
  if (service.table === "secret" && write.tools.length > 0) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "A key has no tools. Set the service's level only.",
    );
  }
  const others = [write.otherReads, write.otherWrites].filter(
    (level) => level !== undefined,
  );
  if (service.table === "secret" && others.length > 0) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "A key has one level. Set the service's level only.",
    );
  }
  if (write.service === null && others.length > 0) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "Other reads and other writes need the service's level. Send service with them.",
    );
  }
  if (
    write.service !== null &&
    (write.otherReads ?? write.service) !==
      (write.otherWrites ?? write.service) &&
    !otherSplitOf(service)
  ) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "This service takes one level for requests outside its tools. Send the same level for other reads and other writes.",
    );
  }
  if (service.table === "connection") {
    const known = toolClassesOf(service.provider);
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

/** Whether a write holds a level that needs approval, anywhere. */
export const writeAsks = (write: PermissionWrite): boolean =>
  write.service === "ask" ||
  write.otherReads === "ask" ||
  write.otherWrites === "ask" ||
  write.tools.some((t) => t.level === "ask");

/**
 * What a write would read back as, through the reader the gateway mirrors.
 * Two sets of permissions are compared by their readings, never by the raw
 * rows: different rows can mean the same levels.
 */
export const readingOf = (
  service: PermissionService,
  write: PermissionWrite,
): ServicePermissions =>
  servicePermissionsFrom(
    service,
    permissionRowsOf(service, write).map((row) => ({
      ...ruleColumns(row.level),
      targets: [
        {
          kind: service.table,
          secretId: service.table === "secret" ? service.id : null,
          appConnectionId: service.table === "connection" ? service.id : null,
          appTools: row.tools,
          method: row.method,
        },
      ],
    })),
  );

/**
 * Whether `after` needs a person's approval anywhere `before` did not. A
 * service that takes one level is compared by that one: its older rows can
 * still hold two, and the next save makes them one.
 */
export const addsAsk = (
  before: ServicePermissions,
  after: ServicePermissions,
): boolean => {
  const added = (was: PermissionLevel | null, is: PermissionLevel | null) =>
    is === "ask" && was !== "ask";
  const others = after.otherSplit
    ? added(before.otherReads, after.otherReads) ||
      added(before.otherWrites, after.otherWrites)
    : added(before.service, after.service);
  if (others) return true;
  const levels = new Map(before.tools.map((t) => [t.tool, t.level]));
  return after.tools.some((t) => added(levels.get(t.tool) ?? null, t.level));
};

/**
 * The gate for a write that makes something new need approval, as policy
 * rules call it (`policy-service` `gatedActions`). What needs approval
 * already is not asked about again, so a vault keeps what it has and can
 * still change the rest where the gate would refuse a new one.
 *
 * Run before the lock: the gate reads the plan. Should another write take an
 * approval away in between, this one puts back what its caller saw.
 */
export const assertLevelsAllowed = async (
  organizationId: string,
  vaultId: string,
  service: PermissionService,
  write: PermissionWrite,
): Promise<void> => {
  if (!writeAsks(write)) return;
  const before = servicePermissionsFrom(
    service,
    await loadVaultPermissionRules(organizationId, vaultId, db, service),
  );
  if (!addsAsk(before, readingOf(service, write))) return;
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
    throw new ServiceError("CONFLICT", VAULT_HAS_NO_ACCESS_RECORD);
  }
  return link.profileId;
};

/**
 * Deletes the service's draft permission rules on one vault. Rows of other
 * sources (custom, for one) that target the service are left alone. Callers hold
 * the scope lock and publish after.
 */
export const deleteServicePermissionsInTx = async (
  tx: Tx,
  vaultId: string,
  service: PermissionService,
): Promise<void> => {
  await tx.policyRuleV2.deleteMany({
    where: {
      scope: "workspace",
      workspaceId: vaultId,
      status: "draft",
      source: PERMISSION_SOURCE,
      ...targetsServiceWhere(service),
    },
  });
};

/**
 * Writes the service's draft permission rules on one vault, as
 * `permissionRowsOf` orders them, appended after every rule there. Tool
 * rules go first, so a tool's own level wins over the rows for every other
 * request (first match). The one identity is the vault's access record.
 * Callers hold the scope lock and publish after.
 */
export const writeServicePermissionsInTx = async (
  tx: Tx,
  organizationId: string,
  vaultId: string,
  service: PermissionService,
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
  const rows = permissionRowsOf(service, write).map((row, i) => ({
    ...row,
    id: randomUUID(),
    priority: first + i,
  }));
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
      service.table === "secret"
        ? { ruleId: row.id, kind: "secret", secretId: service.id }
        : {
            ruleId: row.id,
            kind: "connection",
            appConnectionId: service.id,
            appTools: row.tools,
            method: row.method,
          },
    ),
  });
};

/**
 * The limits of a vault's policy transaction. It writes a service's rows one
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

/** The default of a new key service: always allow. */
export const KEY_DEFAULT: PermissionWrite = { service: "allow", tools: [] };

/**
 * The default of a newly connected app: everything is allowed. One "allow"
 * row per tool of the app's catalog (reads and writes alike), and the service's
 * own level at "allow" for any request no tool describes. An app with no
 * catalog has no tools to name, so it gets the service's level alone.
 *
 * Every tool is named, not only left at the service's level, because the
 * gateway names a tool on an approval card only when the rule that held the
 * request lists it (`always_allow_tool_of`), and a user who later turns a tool to
 * "ask" gets a card that names it. It holds no "ask", so it never needs
 * leave from the plan gate.
 */
export const appDefaultWrite = (provider: string): PermissionWrite => ({
  service: "allow",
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
 * a vault with no access record (a broken one, see the guard above):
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
  await writeServicePermissionsInTx(
    tx,
    appDefault.organizationId,
    vaultId,
    { table: "connection", id: connection.id, provider: connection.provider },
    appDefault.write,
    userId,
  );
  await publishDraftInTx(tx, base, userId);
};
