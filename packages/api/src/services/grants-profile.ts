import type {
  ConnectionGrantInput,
  UnlistedChoice,
} from "../validations/grants";
import {
  catalogBlocksUnlisted,
  catalogToolIds,
} from "../apps/app-permissions/validate";
import { ServiceError } from "./errors";
import { itemPermissionsFrom } from "./permission-service";
import type {
  ItemPermissions,
  PermissionItem,
  PermissionLevel,
  PermissionRuleRow,
  PermissionWrite,
} from "./permission-service";

/**
 * The `/v1` grant shapes in terms of a vault's item permissions, both ways,
 * with no database
 * access. Used only for an agent with a profile row: its grants are the
 * vault's permissions, the same for every agent on the vault.
 *
 * | grant                       | permission rows                       |
 * | --------------------------- | ------------------------------------- |
 * | full                        | the item's base at allow              |
 * | custom, allowed tools       | a tool row at allow                   |
 * | custom, approval tools      | a tool row at ask                     |
 * | custom, tools not picked    | a tool row at never (none if the base |
 * |                             | is already never)                     |
 * | the catch-all ("all other") | the item's base at that level         |
 * | secret                      | the item's base at allow              |
 *
 * No equivalent, refused on a profile agent (422): resources (a session
 * policy is set per agent, a permission is the same for every agent on the
 * vault) and different choices for other reads and other writes.
 */

const levelOf = (choice: UnlistedChoice): PermissionLevel => choice;

/** The catch-all default when a grant leaves it unset, as the compiler uses. */
const defaultUnlisted = (provider: string): UnlistedChoice =>
  catalogBlocksUnlisted(provider) ? "never" : "ask";

const strictness = (choice: UnlistedChoice): number =>
  choice === "never" ? 2 : choice === "ask" ? 1 : 0;

export const RESOURCES_ON_PROFILE =
  "Resource limits are set per agent, and this agent's vault holds one set of permissions for every agent on it. Clear the limit, or set it on the organization.";
export const SPLIT_CATCH_ALLS_ON_PROFILE =
  "On this agent's vault, other reads and other writes share one level. Pick the same for both.";

/**
 * The permission write a connection grant means. `stricterCatchAll` takes
 * the stricter of two different catch-alls instead of refusing them: the
 * default attach only, a narrowing that never widens.
 */
export const connectionGrantToWrite = (
  provider: string,
  grant: ConnectionGrantInput,
  opts: { stricterCatchAll: boolean },
): PermissionWrite => {
  if (grant.access === "full") return { item: "allow", tools: [] };
  const fallback = defaultUnlisted(provider);
  const reads = grant.otherReads ?? fallback;
  const writes = grant.otherWrites ?? fallback;
  let base: UnlistedChoice;
  if (reads === writes) base = reads;
  else if (opts.stricterCatchAll)
    base = strictness(reads) > strictness(writes) ? reads : writes;
  else throw new ServiceError("UNPROCESSABLE", SPLIT_CATCH_ALLS_ON_PROFILE);
  const allow = new Set(grant.allow);
  const ask = new Set(grant.ask);
  const tools: PermissionWrite["tools"] = [];
  for (const tool of catalogToolIds(provider)) {
    if (tools.some((t) => t.tool === tool)) continue;
    const level: PermissionLevel = allow.has(tool)
      ? "allow"
      : ask.has(tool)
        ? "ask"
        : "never";
    // A tool at the base level needs no row of its own.
    if (level !== levelOf(base)) tools.push({ tool, level });
  }
  return { item: levelOf(base), tools };
};

/** The stored form of what an item's permissions read as: the base, and a
 * row for each tool whose level differs from it. */
export const writeOfPermissions = (
  permissions: ItemPermissions,
): PermissionWrite => ({
  item: permissions.item,
  tools: permissions.tools.flatMap((t) =>
    t.level !== null && t.level !== permissions.item
      ? [{ tool: t.tool, level: t.level }]
      : [],
  ),
});

/** What a write would read back as, through the same reader the gateway
 * mirrors: the idempotence check compares these, never the raw rows. */
export const permissionsOfWrite = (
  item: PermissionItem,
  write: PermissionWrite,
): ItemPermissions => {
  const row = (level: PermissionLevel, tools: string[]): PermissionRuleRow => ({
    action: level === "never" ? "block" : "allow",
    requireApproval: level === "ask",
    targets: [
      item.table === "secret"
        ? {
            kind: "secret",
            secretId: item.id,
            appConnectionId: null,
            appTools: [],
          }
        : {
            kind: "connection",
            secretId: null,
            appConnectionId: item.id,
            appTools: tools,
          },
    ],
  });
  return itemPermissionsFrom(item, [
    ...write.tools.map((t) => row(t.level, [t.tool])),
    ...(write.item === null ? [] : [row(write.item, [])]),
  ]);
};

export const samePermissions = (a: ItemPermissions, b: ItemPermissions) =>
  a.item === b.item &&
  a.tools.length === b.tools.length &&
  a.tools.every(
    (t, i) => t.tool === b.tools[i]?.tool && t.level === b.tools[i]?.level,
  );

/** A connection's `/v1` grant from its permissions, or null when it reads as
 * not attached (nothing set, or every request refused). */
export const grantOfPermissions = (
  provider: string,
  permissions: ItemPermissions,
): {
  access: "full" | "custom";
  allow: string[];
  ask: string[];
  otherReads: UnlistedChoice;
  otherWrites: UnlistedChoice;
} | null => {
  const base = permissions.item;
  const levels = permissions.tools.map((t) => t.level ?? base);
  if (base === "allow" && levels.every((l) => l === "allow")) {
    return {
      access: "full",
      allow: [],
      ask: [],
      otherReads: "allow",
      otherWrites: "allow",
    };
  }
  const allow = permissions.tools
    .filter((t, i) => levels[i] === "allow")
    .map((t) => t.tool)
    .sort();
  const ask = permissions.tools
    .filter((t, i) => levels[i] === "ask")
    .map((t) => t.tool)
    .sort();
  if (allow.length + ask.length === 0 && base !== "allow" && base !== "ask") {
    return null;
  }
  // No base (tool rows only, from a `/v2` write): requests outside the tools
  // fall through to the vault's other rules. Shown as the provider default.
  const other = base ?? defaultUnlisted(provider);
  return {
    access: "custom",
    allow,
    ask,
    otherReads: other,
    otherWrites: other,
  };
};
