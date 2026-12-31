import {
  SESSION_SEARCH_MAX,
  type AgentSessionStartedBy,
  type AgentSessionSummary,
  type SessionListState,
  type SessionStarter,
} from "@/lib/api/v2-agent-sessions";
import { dateLabel } from "@/lib/screens/dates";
import { providerLabel } from "./sandboxes";

const TIME = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY_MS = 24 * HOUR;

const RUNTIMES = new Map([
  ["docker", "Docker"],
  ["macos", "macOS"],
  ["windows", "Windows"],
  ["linux", "Linux"],
]);

/** Labels of providers no sandbox tile offers. */
const OTHER_PROVIDERS = new Map([["aws-ec2", "AWS EC2"]]);

/**
 * Where a session's agent runs, as one label: its provider when it named
 * one (boat, E2B, Daytona), else its machine (macOS, Linux, Docker). A
 * label this build does not know is shown as sent. `null`: it said neither.
 */
export const whereItRuns = (
  session: Pick<AgentSessionSummary, "provider" | "runtime">,
): string | null => {
  if (session.provider)
    return (
      providerLabel(session.provider) ??
      OTHER_PROVIDERS.get(session.provider) ??
      session.provider
    );
  if (session.runtime) return RUNTIMES.get(session.runtime) ?? session.runtime;
  return null;
};

export interface SessionKind {
  label: string;
  /** A file under `public/icons`. */
  icon: string;
}

/** The agents a session can say it is, by their `kind` label. */
export const SESSION_KINDS = {
  claude: { label: "Claude Code", icon: "/icons/claude-code.svg" },
  codex: { label: "Codex", icon: "/icons/codex.svg" },
  cursor: { label: "Cursor", icon: "/icons/cursor.svg" },
  hermes: { label: "Hermes", icon: "/icons/hermes.png" },
  openclaw: { label: "OpenClaw", icon: "/icons/openclaw.svg" },
  opencode: { label: "OpenCode", icon: "/icons/opencode.svg" },
} as const satisfies Record<string, SessionKind>;

const KINDS = new Map<string, SessionKind>(Object.entries(SESSION_KINDS));

/** Which agent a session says it is, with its icon. `null`: it did not
 *  say, or it named one this build has no icon for. */
export const sessionKind = (
  kind: AgentSessionSummary["kind"],
): SessionKind | null => (kind ? (KINDS.get(kind) ?? null) : null);

/**
 * The line under a session's name: "Claude Code on macOS", "Claude Code",
 * "Runs on macOS", or "" when the agent said neither. Both are labels the
 * agent chose: they are drawn as text and decide nothing.
 */
export const sessionLine = (
  session: Pick<AgentSessionSummary, "kind" | "provider" | "runtime">,
): string => {
  const kind = session.kind
    ? (sessionKind(session.kind)?.label ?? session.kind)
    : null;
  const where = whereItRuns(session);
  if (kind && where) return `${kind} on ${where}`;
  if (kind) return kind;
  return where ? `Runs on ${where}` : "";
};

/** "Active", "Paused", "Expired", "Ended": a live session reads "Active",
 *  as the list's "Active sessions" tab names it. */
export const SESSION_STATUS_WORDS: Record<
  AgentSessionSummary["status"],
  string
> = { live: "Active", paused: "Paused", expired: "Expired", ended: "Ended" };

/**
 * A session that is not over: live, or paused. A paused one's token does
 * not work now, but a person can still rename it, change its services,
 * move its end and end it, so every control of a live session stays.
 */
export const isNotOver = (
  session: Pick<AgentSessionSummary, "status">,
): boolean => session.status === "live" || session.status === "paused";

/**
 * A page of sessions in the order the list shows them: the ones that are
 * not over first, and inside each half the order the API gave, newest
 * first. Each page is ordered by itself: the API pages by newest first.
 */
export const inListOrder = <T extends Pick<AgentSessionSummary, "status">>(
  sessions: readonly T[],
): T[] => [
  ...sessions.filter((session) => isNotOver(session)),
  ...sessions.filter((session) => !isNotOver(session)),
];

/**
 * Why a paused session does not work, and when it will. What started it
 * cannot use its vault now: its machine is paused, or the person (the
 * device's, or the one who started it) can no longer use the vault.
 * Without a name when that account is gone.
 */
export const pausedSentence = (startedBy: AgentSessionStartedBy): string => {
  const { identity } = startedBy;
  if (identity?.paused)
    return `Paused: ${identity.name} is paused. It works again when it is turned on.`;
  const who =
    startedBy.person ??
    (identity ? `the person of ${identity.name}` : "the person who started it");
  return `Paused: ${who} can no longer use this vault. It works again when they can.`;
};

/**
 * Who started a session, as its picture and its Started by fact name them:
 * the machine ("ci-runner"), the device with its person ("ada-mbp, Ada
 * Lovelace's device"), either keeping its name once deleted, else the
 * person, else "A removed account" once theirs is gone. How a person
 * started it (the dashboard, a key, a request) is left out, but for a chat
 * app they connected: "Ada Lovelace from ChatGPT".
 */
export const starterLabel = ({
  identity,
  person,
  mcpApp,
}: SessionStarter): string => {
  if (!identity) {
    const who = person ?? "A removed account";
    return mcpApp ? `${who} from ${mcpApp.name}` : who;
  }
  const whose =
    identity.kind === "device" && person ? `, ${person}'s device` : "";
  return `${identity.name}${whose}${identity.deleted ? ", deleted" : ""}`;
};

/** "Says it is": a session's name is the agent's own word, and a page that
 *  asks a person for it says so before the name. */
export const SAYS_IT_IS = "Says it is";

/**
 * "Started by Ada Example": who started the session, as the dashboard
 * names them (`starterLabel`). The session's name is the agent's own
 * word. This is the server's: the one line of a page that says whose
 * agent asks.
 */
export const startedByWords = (startedBy: AgentSessionStartedBy): string =>
  `Started by ${
    startedBy.identity || startedBy.person
      ? starterLabel(startedBy)
      : "a removed account"
  }`;

/**
 * The machine whose page the starter's name opens: a vault's machine that
 * is still there. A device has no page of its own, and a deleted machine
 * has none any more.
 */
export const starterMachineId = ({
  identity,
}: SessionStarter): string | null =>
  identity?.kind === "machine" && !identity.deleted ? identity.id : null;

/** An ISO time as a day ("3 Nov 2026"), or "" for one that cannot be read. */
export const dayOf = (iso: string): string => dateLabel(iso);

/** An ISO time's time of day ("14:05"), or "" for one that cannot be read. */
export const timeOf = (iso: string): string => {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "" : TIME.format(at);
};

/** An ISO time as a day and a time ("3 Nov 2026, 14:05"), for a title or a fact. */
export const momentOf = (iso: string): string => {
  const time = timeOf(iso);
  return time ? `${dateLabel(iso)}, ${time}` : "";
};

/**
 * How many days apart `from` and `to` are on the viewer's calendar: 1 for
 * any time tomorrow, whatever the hour. Counting 24-hour spans would call
 * an end 47 hours away "tomorrow" when it is the day after.
 */
const calendarDaysBetween = (from: number, to: number): number => {
  const dayOf = (at: number) => {
    const date = new Date(at);
    // The local day as a UTC midnight: no daylight saving step between.
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  };
  return Math.round((dayOf(to) - dayOf(from)) / DAY_MS);
};

/**
 * "just now", "5 minutes ago", "yesterday", "3 days ago", from `now`. A
 * day or more is counted on the calendar. A time in the future (a clock
 * that is off) reads as "just now", not "in 2 minutes".
 */
export const agoOf = (iso: string, now: number = Date.now()): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const gone = Math.max(0, now - at);
  if (gone < MINUTE) return "just now";
  if (gone < HOUR) return RELATIVE.format(-Math.floor(gone / MINUTE), "minute");
  if (gone < DAY_MS) return RELATIVE.format(-Math.floor(gone / HOUR), "hour");
  return RELATIVE.format(-calendarDaysBetween(at, now), "day");
};

/** When the gateway last checked the session's token, or "Never used". */
export const lastUsed = (
  session: Pick<AgentSessionSummary, "lastUsedAt">,
  now?: number,
): string =>
  session.lastUsedAt ? agoOf(session.lastUsedAt, now) : "Never used";

/**
 * A time ahead, in words: "in 40 minutes", "in 5 hours", "tomorrow", "in 4
 * days". A day or more is counted on the calendar. A time already past
 * reads "any moment": the list is a few seconds behind the server's clock.
 */
const aheadOf = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const left = at - now;
  if (left <= 0) return "any moment";
  if (left < HOUR)
    return RELATIVE.format(Math.max(1, Math.floor(left / MINUTE)), "minute");
  if (left < DAY_MS) return RELATIVE.format(Math.floor(left / HOUR), "hour");
  return RELATIVE.format(calendarDaysBetween(now, at), "day");
};

type SessionEnd = Pick<AgentSessionSummary, "status" | "expiresAt" | "endedAt">;

/**
 * The Expires column, from now. A live session: when it stops by itself
 * ("in 5 hours", "in 4 days"), or "Until ended" when it has no end. One
 * that is over: how long ago it stopped ("6 days ago"), which cannot read
 * as an end still ahead. Its badge says whether it was ended or expired,
 * and `SessionEndCell` shows the exact time on hover.
 */
export const endsLabel = (
  session: SessionEnd,
  now: number = Date.now(),
): string => {
  if (isNotOver(session))
    return session.expiresAt ? aheadOf(session.expiresAt, now) : "Until ended";
  const at = sessionEndedAt(session);
  return at ? agoOf(at, now) : "";
};

/** When a session that is over stopped: the day it was ended, else the
 *  day its end date passed. `null` while it is live. */
export const sessionEndedAt = (session: SessionEnd): string | null =>
  isNotOver(session) ? null : (session.endedAt ?? session.expiresAt);

/** "1 service", "6 services": how many services a session may use. */
export const serviceCountLabel = (count: number): string =>
  `${count.toLocaleString()} ${count === 1 ? "service" : "services"}`;

/**
 * What ending does not stop: whoever holds what started the session can
 * start another with it, a key, a machine or a device. Null for a session
 * a person started by hand, for a starter that no longer works, and for a
 * machine that is paused: it starts nothing until it is turned on.
 */
export const starterNote = (
  startedBy: AgentSessionSummary["startedBy"],
): string | null => {
  if (startedBy.via === "identity") {
    const { identity } = startedBy;
    if (!identity || identity.deleted || identity.paused) return null;
    return identity.kind === "device"
      ? `It was started by ${identity.name}, which can start another. To stop that, sign the device out.`
      : `It was started by ${identity.name}, which can start another. To stop that, pause the machine.`;
  }
  if (startedBy.via !== "key") return null;
  if (startedBy.yourKey && !startedBy.yourKey.live) return null;
  const whose = startedBy.yourKey
    ? "your key"
    : startedBy.person
      ? `${startedBy.person}'s key`
      : "a key";
  const named = startedBy.keyName ? ` “${startedBy.keyName}”` : "";
  return `It was started with ${whose}${named}. Whoever holds that key can start another session. To stop that, revoke the key.`;
};

/** `?q=` as the API takes it: trimmed, and never longer than it allows. */
export const sessionSearchFrom = (raw: string | null): string =>
  (raw ?? "").trim().slice(0, SESSION_SEARCH_MAX);

/** The list's two tabs: every session, or only the ones not over. */
export const SESSION_LIST_TABS = ["all", "live"] as const;
export type SessionListTab = (typeof SESSION_LIST_TABS)[number];

/** Each tab's words, on its bar and on the page's loading bar. */
export const SESSION_LIST_TAB_WORDS: Record<SessionListTab, string> = {
  all: "All sessions",
  live: "Active sessions",
};

/** `?status=` as the list reads it: anything but "live" is every session. */
export const sessionStateFrom = (raw: string | null): SessionListTab =>
  raw === "live" ? "live" : "all";

/** What the API is asked for a tab: live alone, or both (no status). */
export const sessionStatusOf = (
  tab: SessionListTab,
): SessionListState | null => (tab === "live" ? "live" : null);

/** Where a vault's list of sessions is: its tab, its search, its page. */
export interface SessionListPlace {
  /** `?status=`: every session (the default), or `live` for the active. */
  state: SessionListTab;
  /** `?q=`: the search, or "" for none. */
  q: string;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
}

/** Where a sessions list stands, read from its page's address: `?status=`,
 *  `?q=` and `?cursor=`. */
export const sessionPlaceFrom = (params: {
  get: (name: string) => string | null;
}): SessionListPlace => ({
  state: sessionStateFrom(params.get("status")),
  q: sessionSearchFrom(params.get("q")),
  cursor: params.get("cursor") || null,
});
