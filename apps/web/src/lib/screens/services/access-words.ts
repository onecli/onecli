import type { PermissionLevel, Service } from "@/lib/api/v2-services";
import { LEVELS } from "./permissions-draft";
import {
  countsWords,
  nothingGranted,
  sideNotGranted,
  toolsSet,
  type LevelCounts,
} from "./service-words";

/** One side of a service, its reads or its writes. */
export interface Side {
  /** The level the side's mark shows. `missing`: the connection was given no
   *  permission for it at the app, so no level lets it through. */
  access: PermissionLevel | "missing";
  /** The levels the side holds, most open first, when it is not all at one. */
  mix: readonly PermissionLevel[] | null;
}

export interface AccessWords {
  read: Side;
  write: Side;
  /** The same in words, for the tooltip and a screen reader. */
  text: string;
}

/**
 * One side, from its tools and the level of its other requests, those no
 * tool covers: other reads or other writes. They count as one more tool
 * when they get further than all of the side's own, so a mark never says
 * less gets through than does: an app whose write tools are all blocked
 * still takes a write none of them covers. A side with no tools is its
 * other requests alone. The mark is the most open level on the side: the
 * check when anything is allowed, the hand when nothing is but something
 * may be approved, and blocked when nothing gets through.
 */
const sideOf = (tools: LevelCounts, others: PermissionLevel): Side => {
  // `LEVELS` is most open first, so a side's first level is its most open.
  const own = LEVELS.filter((level) => tools[level] > 0);
  const [top = others] = own;
  const opens = LEVELS.indexOf(others) < LEVELS.indexOf(top);
  const levels = opens ? [others, ...own] : own;
  return {
    access: opens ? others : top,
    mix: levels.length > 1 ? levels : null,
  };
};

const LEVEL_LINES: Record<PermissionLevel, string> = {
  allow: "are allowed",
  ask: "need approval",
  never: "are blocked",
};

const MISSING: Side = { access: "missing", mix: null };

/** Every call to the service at one level. */
const WHOLE_LINES: Record<PermissionLevel, string> = {
  allow: "Agents can read and write.",
  ask: "Every call needs approval.",
  never: "Agents cannot use this service.",
};

/** "Write tools need approval.", or "Write tools: 2 allowed, 4 need
 *  approval." Of the tools only, since other requests have a line of their
 *  own. Null for no tools: there is nothing to say of them. */
const toolsLine = (name: string, tools: LevelCounts): string | null => {
  const levels = LEVELS.filter((level) => tools[level] > 0);
  const [only] = levels;
  if (only === undefined) return null;
  return levels.length > 1
    ? `${name}: ${countsWords(tools)}.`
    : `${name} ${LEVEL_LINES[only]}.`;
};

/**
 * What agents may do with a service, as its reads and its writes: the
 * lists' Read and Write marks, the bar under a side that is split, and a
 * sentence that says both, and what a request outside the tools gets: once
 * when other reads and other writes are at one level, else each. A key has
 * no tools, so both sides are its one level. A level that is not set gives
 * agents nothing, as Never does. An `exhaustive` app (a database) has no
 * other requests: every statement is one of its tools, so those levels
 * decide none. A side the connection was given no permission for says that
 * and nothing of its levels, which let nothing through.
 */
export const accessWords = (
  summary: Service["permissionSummary"],
): AccessWords => {
  const { exhaustive, read, write } = summary;
  const reads = exhaustive ? "never" : (summary.otherReads ?? "never");
  const writes = exhaustive ? "never" : (summary.otherWrites ?? "never");
  const noReads = sideNotGranted(summary, "read");
  const noWrites = sideNotGranted(summary, "write");
  const tools = toolsSet(summary);
  const whole =
    noReads || noWrites
      ? undefined
      : LEVELS.find(
          (level) =>
            summary[level] === tools &&
            (exhaustive || (level === reads && level === writes)),
        );
  const unset = summary.otherReads === null && summary.otherWrites === null;
  const lines = nothingGranted(summary)
    ? ["Permissions are missing, so agents cannot use this service."]
    : unset && tools === 0
      ? ["No level is set yet, so agents cannot use this service."]
      : whole
        ? [WHOLE_LINES[whole]]
        : [
            noReads
              ? "Read tools are missing a permission."
              : toolsLine("Read tools", read),
            noWrites
              ? "Write tools are missing a permission."
              : toolsLine("Write tools", write),
            ...(exhaustive
              ? []
              : reads === writes && !noReads && !noWrites
                ? [`Other requests ${LEVEL_LINES[reads]}.`]
                : [
                    noReads ? null : `Other reads ${LEVEL_LINES[reads]}.`,
                    noWrites ? null : `Other writes ${LEVEL_LINES[writes]}.`,
                  ]),
          ];
  return {
    read: noReads ? MISSING : sideOf(read, reads),
    write: noWrites ? MISSING : sideOf(write, writes),
    text: lines.filter((line) => line !== null).join(" "),
  };
};
