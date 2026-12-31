import {
  permissionWriteOf,
  stricterLevel,
} from "@onecli/api/lib/permission-levels";
import type {
  Service,
  ServicePermissions,
  PermissionLevel,
  PermissionsWrite,
} from "@/lib/api/v2-services";

/**
 * "What agents may do", as the person sees and edits it: one level for
 * each tool, and for a request that is none of the listed tools two levels,
 * other reads (GET, HEAD) and other writes (any other method). `service` is
 * the stricter of those two. Where the two cannot differ (`otherSplit`
 * false: a key, an app with no tools, an app where a GET can change data, a
 * database) all three are one level, the only one a key has.
 *
 * `null` means nothing is set for it on this vault yet.
 */
export interface PermissionsDraft {
  service: PermissionLevel | null;
  otherReads: PermissionLevel | null;
  otherWrites: PermissionLevel | null;
  tools: Record<string, PermissionLevel | null>;
}

/**
 * What the person changed and has not saved: laid over what was read.
 * `service` sets both levels for requests outside the tools, and an edit of
 * one of the two wins over it.
 */
export interface PermissionEdits {
  service?: PermissionLevel;
  otherReads?: PermissionLevel;
  otherWrites?: PermissionLevel;
  tools: Record<string, PermissionLevel>;
}

export const NO_EDITS: PermissionEdits = { tools: {} };

export const LEVELS = [
  "allow",
  "ask",
  "never",
] as const satisfies readonly PermissionLevel[];

export const LEVEL_WORDS: Record<PermissionLevel, string> = {
  allow: "Always allow",
  ask: "Needs approval",
  never: "Never",
};

/**
 * What was read, as the editor holds it. Where the two levels for other
 * requests cannot differ there is one, the service's own: the stricter of
 * whatever older rows still hold.
 */
export const draftOf = ({
  service,
  otherReads,
  otherWrites,
  otherSplit,
  tools,
}: ServicePermissions): PermissionsDraft => ({
  service,
  otherReads: otherSplit ? otherReads : service,
  otherWrites: otherSplit ? otherWrites : service,
  tools: Object.fromEntries(tools.map((t) => [t.tool, t.level])),
});

/** The draft with the person's edits on top. An edit for a tool the app
 *  no longer lists is dropped: there is no row to show it on. */
export const withEdits = (
  permissions: ServicePermissions,
  edits: PermissionEdits,
): PermissionsDraft => {
  const draft = draftOf(permissions);
  const { otherSplit } = permissions;
  const readsEdit = otherSplit ? edits.otherReads : undefined;
  const writesEdit = otherSplit ? edits.otherWrites : undefined;
  // One of the two with nothing set follows the other once that is picked:
  // a save needs both, and the row shows it before the save.
  const otherReads =
    readsEdit ?? edits.service ?? draft.otherReads ?? writesEdit ?? null;
  const otherWrites =
    writesEdit ?? edits.service ?? draft.otherWrites ?? readsEdit ?? null;
  const service = stricterLevel(otherReads, otherWrites);
  // What the person picked for the requests that are none of the tools
  // listed. For one that can be either kind, the stricter of the two picks.
  // Picking back the level that was read is no pick.
  const changed = (
    pick: PermissionLevel | undefined,
    was: PermissionLevel | null,
  ) => (pick === was ? undefined : pick);
  const readsPick = changed(readsEdit ?? edits.service, draft.otherReads);
  const writesPick = changed(writesEdit ?? edits.service, draft.otherWrites);
  const picks = {
    otherReads: readsPick,
    otherWrites: writesPick,
    service:
      readsPick && writesPick
        ? stricterLevel(readsPick, writesPick)
        : (readsPick ?? writesPick),
  };
  const tools: PermissionsDraft["tools"] = {};
  for (const { tool, granted, fallsTo } of permissions.tools) {
    // A tool with nothing set follows the service's level once that is set:
    // that is how the API reads it back, so show it before the save too.
    const level = draft.tools[tool] ?? service;
    const picked = granted === false && fallsTo ? picks[fallsTo] : undefined;
    // A tool that is not listed (`groupsOf`) is one of those requests to the
    // person, so a stricter level picked for its kind holds for it too. A
    // looser one does not: nobody saw which tool it would open.
    tools[tool] =
      edits.tools[tool] ?? (picked ? stricterLevel(level, picked) : level);
  }
  return { service, otherReads, otherWrites, tools };
};

export const sameDraft = (
  a: PermissionsDraft,
  b: PermissionsDraft,
): boolean => {
  if (a.service !== b.service) return false;
  if (a.otherReads !== b.otherReads || a.otherWrites !== b.otherWrites)
    return false;
  const names = Object.keys(a.tools);
  if (names.length !== Object.keys(b.tools).length) return false;
  return names.every((name) => a.tools[name] === b.tools[name]);
};

/**
 * The body of `PUT /v2/services/{id}/permissions`: the service's level, and a
 * level for each tool that differs from it (a tool at the service's level
 * needs no row of its own). A tool with nothing set is left out. Other
 * reads and other writes are sent only when they differ from the service's
 * level, so a save that does not set them apart is the body it always was.
 */
export const writeOf = (draft: PermissionsDraft): PermissionsWrite =>
  permissionWriteOf({
    ...draft,
    tools: Object.entries(draft.tools).map(([tool, level]) => ({
      tool,
      level,
    })),
  });

/**
 * Agent sessions may use the service at all. Off is "Never" for every tool
 * and for every other request, reads and writes alike, which is how the API
 * stores the switch.
 */
export const isOn = (draft: PermissionsDraft): boolean =>
  draft.otherReads !== "never" ||
  draft.otherWrites !== "never" ||
  Object.values(draft.tools).some((level) => level !== "never");

/** Whether the draft holds a "Needs approval" anywhere. */
export const asksAnywhere = (draft: PermissionsDraft): boolean =>
  draft.otherReads === "ask" ||
  draft.otherWrites === "ask" ||
  Object.values(draft.tools).some((level) => level === "ask");

/** The edits that switch the service off. */
export const switchedOff = (
  permissions: ServicePermissions,
): PermissionEdits => ({
  service: "never",
  tools: Object.fromEntries(permissions.tools.map((t) => [t.tool, "never"])),
});

/**
 * The edits that switch the service on again, with the defaults a new service
 * gets: an app's reads are allowed and its writes need
 * approval, as does any request that is none of its tools. A key is
 * always allowed.
 *
 * `canAsk` false: no approval can be added, so everything is allowed, as on
 * an app just connected. A service that is on as saved, and was only
 * switched off here, goes back to what is saved: the approvals it keeps
 * could not be set again.
 */
export const switchedOn = (
  kind: Service["kind"],
  permissions: ServicePermissions,
  canAsk: boolean,
): PermissionEdits => {
  if (kind !== "app") return { service: "allow", tools: {} };
  if (!canAsk && isOn(draftOf(permissions))) return NO_EDITS;
  const guarded = canAsk ? "ask" : "allow";
  return {
    service: guarded,
    tools: Object.fromEntries(
      permissions.tools.map((t) => [
        t.tool,
        t.class === "read" ? "allow" : guarded,
      ]),
    ),
  };
};

export interface ToolGroup {
  id: "read" | "write";
  title: string;
  tools: string[];
}

/**
 * An app's tools in the API's order, in the two groups it classes them.
 * Only the tools the connection can use: one that needs a permission the
 * connection does not hold is not listed (`notGrantedOf` says so in one
 * line). Its level stays in the draft, so a save keeps it, or a stricter one
 * picked for what is not listed (`withEdits`).
 */
export const groupsOf = (permissions: ServicePermissions): ToolGroup[] => {
  const groups: ToolGroup[] = [
    { id: "read", title: "Read-only", tools: [] },
    { id: "write", title: "Write / delete", tools: [] },
  ];
  for (const tool of permissions.tools) {
    if (tool.granted === false) continue;
    groups[tool.class === "read" ? 0 : 1]?.tools.push(tool.tool);
  }
  return groups.filter((group) => group.tools.length > 0);
};

/** What the person did not give the app when they signed in. */
export interface NotGranted {
  /** The app's own names for the permissions, e.g. "Manage emails". */
  names: string[];
  /**
   * What the permissions would add: the names of the tools the connection
   * cannot use now and could with them. One entry per permission where
   * the API says which tool waits on which (every missing permission is
   * there, one that adds no tool with none). Where it does not (most apps
   * are matched by kind of tool, not tool by tool), one entry for all of
   * them together. Empty when no tool is hidden.
   */
  adds: { name: string; tools: string[] }[];
}

/** Null when the connection was given everything it asks for, for a key,
 *  and for an answer from an API that does not say. */
export const notGrantedOf = (
  permissions: ServicePermissions,
): NotGranted | null => {
  const missing = permissions.notGranted ?? [];
  if (missing.length === 0) return null;
  const nameOf = new Map(
    permissions.tools.map((tool) => [tool.tool, tool.name ?? tool.tool]),
  );
  const names = missing.map((p) => p.name);
  const each = missing.map((p) => ({
    name: p.name,
    tools: (p.tools ?? []).map((tool) => nameOf.get(tool) ?? tool),
  }));
  const hidden = permissions.tools
    .filter((tool) => tool.granted === false)
    .map((tool) => tool.name ?? tool.tool);
  return {
    names,
    adds: each.some((p) => p.tools.length > 0)
      ? each
      : hidden.length > 0
        ? [{ name: names.join(", "), tools: hidden }]
        : [],
  };
};

/**
 * Whether the connection can use nothing: the app has tools, and the person
 * gave it no permission that any of them works with. Its other requests are
 * then not an agent's to make either, so no level is shown for them. Never
 * for an app set up at its provider: a permission it holds can let a request
 * through that none of the tools is for.
 */
export const nothingUsable = (permissions: ServicePermissions): boolean =>
  permissions.grantSetAtApp !== true &&
  permissions.tools.length > 0 &&
  permissions.tools.every((tool) => tool.granted === false);

/** The tools of a group whose name contains what was typed, any case. */
export const matching = (tools: string[], query: string): string[] => {
  const q = query.trim().toLowerCase();
  return q ? tools.filter((tool) => tool.toLowerCase().includes(q)) : tools;
};

/** The one level every tool has, "mixed" when they differ, or null when
 *  there are none or none is set. */
export const sharedLevel = (
  draft: PermissionsDraft,
  tools: string[],
): PermissionLevel | "mixed" | null => {
  const levels = new Set(tools.map((tool) => draft.tools[tool] ?? null));
  if (levels.size > 1) return "mixed";
  const [only] = levels;
  return only ?? null;
};
