import type { PermissionLevel, Service } from "@/lib/api/v2-services";
import { LEVELS } from "./permissions-draft";
import { countsWords, toolsSet, type LevelCounts } from "./service-words";

/** One side of a service, its reads or its writes. */
export interface Side {
  /** The level the side's mark shows. */
  access: PermissionLevel;
  /** What the side is split into, when it is not all at one level. */
  mix: LevelCounts | null;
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
 * other requests alone. The mark is the hand when anything waits, the check
 * when something is allowed and nothing waits, and blocked when nothing
 * gets through.
 */
const sideOf = (tools: LevelCounts, others: PermissionLevel): Side => {
  const allow = tools.allow || (others === "allow" ? 1 : 0);
  const ask = tools.ask || (others === "ask" && allow === 0 ? 1 : 0);
  const { never } = tools;
  const levels = [allow, ask, never].filter((count) => count > 0).length;
  return {
    access: ask > 0 ? "ask" : allow > 0 ? "allow" : "never",
    mix: levels > 1 ? { allow, ask, never } : null,
  };
};

const LEVEL_LINES: Record<PermissionLevel, string> = {
  allow: "are allowed",
  ask: "need approval",
  never: "are blocked",
};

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
 * decide none.
 */
export const accessWords = (
  summary: Service["permissionSummary"],
): AccessWords => {
  const { exhaustive, read, write } = summary;
  const reads = exhaustive ? "never" : (summary.otherReads ?? "never");
  const writes = exhaustive ? "never" : (summary.otherWrites ?? "never");
  const tools = toolsSet(summary);
  const whole = LEVELS.find(
    (level) =>
      summary[level] === tools &&
      (exhaustive || (level === reads && level === writes)),
  );
  const unset = summary.otherReads === null && summary.otherWrites === null;
  const lines =
    unset && tools === 0
      ? ["No level is set yet, so agents cannot use this service."]
      : whole
        ? [WHOLE_LINES[whole]]
        : [
            toolsLine("Read tools", read),
            toolsLine("Write tools", write),
            ...(exhaustive
              ? []
              : reads === writes
                ? [`Other requests ${LEVEL_LINES[reads]}.`]
                : [
                    `Other reads ${LEVEL_LINES[reads]}.`,
                    `Other writes ${LEVEL_LINES[writes]}.`,
                  ]),
          ];
  return {
    read: sideOf(read, reads),
    write: sideOf(write, writes),
    text: lines.filter((line) => line !== null).join(" "),
  };
};
