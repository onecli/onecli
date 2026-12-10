import type {
  Service,
  ServicePermissions,
  PermissionLevel,
  PermissionsWrite,
} from "@/lib/api/v2-services";

/**
 * "What agents may do", as the person sees and edits it: one level for
 * each tool, and one for the service itself. The service's level is what applies
 * to a request that is none of the listed tools. For a key, which has no
 * tools, it is the only level.
 *
 * `null` means nothing is set for it on this vault yet.
 */
export interface PermissionsDraft {
  service: PermissionLevel | null;
  tools: Record<string, PermissionLevel | null>;
}

/** What the person changed and has not saved: laid over what was read. */
export interface PermissionEdits {
  service?: PermissionLevel;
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

export const draftOf = (permissions: ServicePermissions): PermissionsDraft => ({
  service: permissions.service,
  tools: Object.fromEntries(permissions.tools.map((t) => [t.tool, t.level])),
});

/** The draft with the person's edits on top. An edit for a tool the app
 *  no longer lists is dropped: there is no row to show it on. */
export const withEdits = (
  permissions: ServicePermissions,
  edits: PermissionEdits,
): PermissionsDraft => {
  const draft = draftOf(permissions);
  const service = edits.service ?? draft.service;
  const tools: PermissionsDraft["tools"] = {};
  for (const [tool, read] of Object.entries(draft.tools)) {
    // A tool with nothing set follows the service's level once that is set:
    // that is how the API reads it back, so show it before the save too.
    tools[tool] = edits.tools[tool] ?? read ?? edits.service ?? null;
  }
  return { service, tools };
};

export const sameDraft = (
  a: PermissionsDraft,
  b: PermissionsDraft,
): boolean => {
  if (a.service !== b.service) return false;
  const names = Object.keys(a.tools);
  if (names.length !== Object.keys(b.tools).length) return false;
  return names.every((name) => a.tools[name] === b.tools[name]);
};

/**
 * The body of `PUT /v2/services/{id}/permissions`: the service's level, and a
 * level for each tool that differs from it (a tool at the service's level
 * needs no row of its own). A tool with nothing set is left out.
 */
export const writeOf = (draft: PermissionsDraft): PermissionsWrite => ({
  service: draft.service,
  tools: Object.entries(draft.tools).flatMap(([tool, level]) =>
    level !== null && level !== draft.service ? [{ tool, level }] : [],
  ),
});

/**
 * Agent sessions may use the service at all. Off is "Never" for the service and for
 * every tool, which is how the API stores the switch.
 */
export const isOn = (draft: PermissionsDraft): boolean =>
  draft.service !== "never" ||
  Object.values(draft.tools).some((level) => level !== "never");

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
 */
export const switchedOn = (
  kind: Service["kind"],
  permissions: ServicePermissions,
): PermissionEdits =>
  kind === "app"
    ? {
        service: "ask",
        tools: Object.fromEntries(
          permissions.tools.map((t) => [
            t.tool,
            t.class === "read" ? "allow" : "ask",
          ]),
        ),
      }
    : { service: "allow", tools: {} };

export interface ToolGroup {
  id: "read" | "write";
  title: string;
  tools: string[];
}

/** An app's tools in the API's order, in the two groups it classes them. */
export const groupsOf = (permissions: ServicePermissions): ToolGroup[] => {
  const groups: ToolGroup[] = [
    { id: "read", title: "Read-only", tools: [] },
    { id: "write", title: "Write / delete", tools: [] },
  ];
  for (const tool of permissions.tools) {
    groups[tool.class === "read" ? 0 : 1]?.tools.push(tool.tool);
  }
  return groups.filter((group) => group.tools.length > 0);
};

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
