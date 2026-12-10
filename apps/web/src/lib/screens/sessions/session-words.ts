import {
  SESSION_SEARCH_MAX,
  type AgentSessionStartedBy,
  type AgentSessionSummary,
  type SessionListState,
} from "@/lib/api/v2-agent-sessions";
import { dateLabel } from "@/lib/screens/dates";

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

const PROVIDERS = new Map([
  ["boat", "Boat"],
  ["e2b", "E2B"],
  ["daytona", "Daytona"],
  ["aws-ec2", "AWS EC2"],
  ["docker", "Docker"],
]);

/**
 * Where a session's agent runs, as one label: its provider when it named
 * one (Boat, E2B, Daytona), else its machine (macOS, Linux, Docker). A
 * label this build does not know is shown as sent. `null`: it said neither.
 */
export const whereItRuns = (
  session: Pick<AgentSessionSummary, "provider" | "runtime">,
): string | null => {
  if (session.provider)
    return PROVIDERS.get(session.provider) ?? session.provider;
  if (session.runtime) return RUNTIMES.get(session.runtime) ?? session.runtime;
  return null;
};

export interface SessionKind {
  label: string;
  /** A file under `public/icons`. */
  icon: string;
}

const KINDS = new Map<string, SessionKind>([
  ["claude", { label: "Claude Code", icon: "/icons/claude-code.svg" }],
  ["codex", { label: "Codex", icon: "/icons/codex.svg" }],
  ["cursor", { label: "Cursor", icon: "/icons/cursor.svg" }],
  ["hermes", { label: "Hermes", icon: "/icons/hermes.png" }],
  ["openclaw", { label: "OpenClaw", icon: "/icons/openclaw.svg" }],
  ["opencode", { label: "OpenCode", icon: "/icons/opencode.svg" }],
]);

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

/** "Live", "Paused", "Expired", "Ended". */
export const SESSION_STATUS_WORDS: Record<
  AgentSessionSummary["status"],
  string
> = { live: "Live", paused: "Paused", expired: "Expired", ended: "Ended" };

/**
 * A session that is not over: live, or paused. A paused one's token does
 * not work now, but a person can still rename it, change its services,
 * move its end and end it, so every control of a live session stays.
 */
export const isNotOver = (
  session: Pick<AgentSessionSummary, "status">,
): boolean => session.status === "live" || session.status === "paused";

/**
 * Why a paused session does not work, and when it will. What started it
 * cannot use its vault now: its identity is paused, or the person (the
 * computer's, or the one who started it) can no longer use the vault.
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
 * Who started a session and how: "Ada Lovelace, in the dashboard", "Ada
 * Lovelace, with the key ci-deploy", "Ada Lovelace, signed in with onecli",
 * "Ada Lovelace approved its request". A person whose account is gone has
 * no name: the session works no more, and the words say so. An identity is
 * its name ("ci-runner"), a computer with its person ("ada-mbp (Ada
 * Lovelace)"), and either keeps its name once deleted.
 */
export const startedByLabel = (startedBy: AgentSessionStartedBy): string => {
  const { person } = startedBy;
  switch (startedBy.via) {
    case "dashboard":
      return person
        ? `${person}, in the dashboard`
        : "A removed account, in the dashboard";
    case "key": {
      const how = startedBy.yourKey?.login
        ? "signed in with onecli"
        : startedBy.keyName
          ? `with the key ${startedBy.keyName}`
          : "with an API key";
      return `${person ?? "A removed account"}, ${how}`;
    }
    case "request":
      return person
        ? `${person} approved its request`
        : "A removed account approved its request";
    case "identity": {
      const { identity } = startedBy;
      if (!identity) return "An identity";
      const whose =
        identity.kind === "computer" && person ? ` (${person})` : "";
      return `${identity.name}${whose}${identity.deleted ? ", deleted" : ""}`;
    }
  }
};

/**
 * The identity whose page the starter's name opens: a vault's identity
 * that is still there. A computer has no page of its own, and a deleted
 * identity has none any more.
 */
export const starterIdentityId = (
  startedBy: AgentSessionStartedBy,
): string | null => {
  const { identity } = startedBy;
  return identity && identity.kind === "vault" && !identity.deleted
    ? identity.id
    : null;
};

/** An ISO time as a day ("3 Nov 2026"), or "" for one that cannot be read. */
export const dayOf = (iso: string): string => dateLabel(iso);

/** An ISO time as a day and a time ("3 Nov 2026, 14:05"), for a title or a fact. */
export const momentOf = (iso: string): string => {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "" : `${dateLabel(iso)}, ${TIME.format(at)}`;
};

/**
 * "just now", "5 minutes ago", "3 days ago", from `now`. A time in the
 * future (a clock that is off) reads as "just now", not "in 2 minutes".
 */
export const agoOf = (iso: string, now: number = Date.now()): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const gone = Math.max(0, now - at);
  if (gone < MINUTE) return "just now";
  if (gone < HOUR) return RELATIVE.format(-Math.floor(gone / MINUTE), "minute");
  if (gone < DAY_MS) return RELATIVE.format(-Math.floor(gone / HOUR), "hour");
  return RELATIVE.format(-Math.floor(gone / DAY_MS), "day");
};

/** When the gateway last checked the session's token, or "Never used". */
export const lastUsed = (
  session: Pick<AgentSessionSummary, "lastUsedAt">,
  now?: number,
): string =>
  session.lastUsedAt ? agoOf(session.lastUsedAt, now) : "Never used";

/**
 * A time ahead, in words: "in 40 minutes", "in 5 hours" inside a day, and
 * the day itself beyond ("14 Dec 2026"). A time already past reads "any
 * moment": the list is a few seconds behind the server's clock.
 */
const aheadOf = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const left = at - now;
  if (left <= 0) return "any moment";
  if (left < HOUR)
    return RELATIVE.format(Math.max(1, Math.floor(left / MINUTE)), "minute");
  if (left < DAY_MS) return RELATIVE.format(Math.floor(left / HOUR), "hour");
  return dateLabel(iso);
};

type SessionEnd = Pick<AgentSessionSummary, "status" | "expiresAt" | "endedAt">;

/**
 * The Ends column. A live session: when it stops by itself ("in 5 hours",
 * "14 Dec 2026"), or "Until ended" when it has no end. One that is over:
 * the day it stopped.
 */
export const endsLabel = (
  session: SessionEnd,
  now: number = Date.now(),
): string => {
  if (isNotOver(session))
    return session.expiresAt ? aheadOf(session.expiresAt, now) : "Until ended";
  const at = sessionEndedAt(session);
  return at ? dayOf(at) : "";
};

/** When a session that is over stopped: the day it was ended, else the
 *  day its end date passed. `null` while it is live. */
export const sessionEndedAt = (session: SessionEnd): string | null =>
  isNotOver(session) ? null : (session.endedAt ?? session.expiresAt);

/**
 * One sentence for a session's state, for its own page: "Live. Ends 14 Dec
 * 2026, 14:05.", "Live until someone ends it.", "Ended 3 Dec 2026, 09:12.",
 * "Expired 3 Dec 2026, 09:12." A paused one says only its end here: why it
 * is paused is `pausedSentence`.
 */
export const stateSentence = (session: SessionEnd): string => {
  if (session.status === "live")
    return session.expiresAt
      ? `Live. Ends ${momentOf(session.expiresAt)}.`
      : "Live until someone ends it.";
  if (session.status === "paused")
    return session.expiresAt
      ? `Ends ${momentOf(session.expiresAt)}.`
      : "It has no end date.";
  const at = sessionEndedAt(session);
  const word = SESSION_STATUS_WORDS[session.status];
  return at ? `${word} ${momentOf(at)}.` : `${word}.`;
};

/** "1 service", "6 services": how many services and sources a session
 *  may use. */
export const serviceCountLabel = (count: number): string =>
  `${count.toLocaleString()} ${count === 1 ? "service" : "services"}`;

/** The header's last fact: when the session was last used, "Never used"
 *  for one that is not over, and "" for one that ended unused. */
export const lastUsedFact = (
  session: Pick<AgentSessionSummary, "lastUsedAt" | "status">,
  now?: number,
): string =>
  session.lastUsedAt
    ? `Last used ${lastUsed(session, now)}`
    : isNotOver(session)
      ? "Never used"
      : "";

/**
 * What ending does not stop: whoever holds what started the session can
 * start another with it, a key or an identity. Null for a session a person
 * started by hand, for a starter that no longer works, and for an identity
 * that is paused: it starts nothing until it is turned on.
 */
export const starterNote = (
  startedBy: AgentSessionSummary["startedBy"],
): string | null => {
  if (startedBy.via === "identity") {
    const { identity } = startedBy;
    if (!identity || identity.deleted || identity.paused) return null;
    const what = identity.kind === "computer" ? "computer" : "identity";
    return `It was started by ${identity.name}, which can start another. To stop that, pause the ${what}.`;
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

/** `?status=` as the list reads it: anything but "ended" is live. */
export const sessionStateFrom = (raw: string | null): SessionListState =>
  raw === "ended" ? "ended" : "live";

/** Where a sessions list stands, read from its page's address: `?status=`,
 *  `?q=` and `?cursor=`. */
export const sessionPlaceFrom = (params: {
  get: (name: string) => string | null;
}) => ({
  state: sessionStateFrom(params.get("status")),
  q: sessionSearchFrom(params.get("q")),
  cursor: params.get("cursor") || null,
});
