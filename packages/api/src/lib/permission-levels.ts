/**
 * The three permission levels, their order, and the short form a save takes,
 * for the API and the dashboard alike. Pure: no database and no server code,
 * so a client bundle may import it.
 */

export const PERMISSION_LEVELS = ["allow", "ask", "never"] as const;
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

/** How strict a level is. A higher number is stricter. */
export const STRICTNESS: Record<PermissionLevel, number> = {
  allow: 0,
  ask: 1,
  never: 2,
};

/** The stricter of two levels. Not set on either side: not set. */
export const stricterLevel = (
  a: PermissionLevel | null,
  b: PermissionLevel | null,
): PermissionLevel | null => {
  if (a === null || b === null) return null;
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
};

/**
 * The levels to write for one service: its own, and any that differs from it.
 * `otherReads` and `otherWrites` are an app's levels for a request that is
 * none of its tools. Left out, each is `service`, and `service` is then the
 * level of every tool the write does not name.
 */
export interface PermissionWrite {
  service: PermissionLevel | null;
  otherReads?: PermissionLevel;
  otherWrites?: PermissionLevel;
  tools: { tool: string; level: PermissionLevel }[];
}

/**
 * The write that stores a set of levels: only what differs from the
 * service's own level is in it. A level that is not set is left out.
 */
export const permissionWriteOf = (levels: {
  service: PermissionLevel | null;
  otherReads: PermissionLevel | null;
  otherWrites: PermissionLevel | null;
  tools: { tool: string; level: PermissionLevel | null }[];
}): PermissionWrite => {
  const { service, otherReads, otherWrites } = levels;
  const apart = (level: PermissionLevel | null): level is PermissionLevel =>
    level !== null && level !== service;
  return {
    service,
    ...(service !== null && apart(otherReads) ? { otherReads } : {}),
    ...(service !== null && apart(otherWrites) ? { otherWrites } : {}),
    tools: levels.tools.flatMap(({ tool, level }) =>
      apart(level) ? [{ tool, level }] : [],
    ),
  };
};
