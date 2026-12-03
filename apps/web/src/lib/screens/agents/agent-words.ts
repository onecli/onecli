import type { ConnectedAgent } from "@/lib/api/v2-agents";
import { dateLabel } from "@/lib/screens/dates";

const TIME = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY_MS = 24 * HOUR;

/** What an agent runs on, in words. Unset: Linux, what the installer assumes. */
export const runsOn = (runtime: ConnectedAgent["runtime"]): string => {
  switch (runtime) {
    case "docker":
      return "Docker";
    case "macos":
      return "macOS";
    case "windows":
      return "Windows";
    case "linux":
    case null:
    case undefined:
    case "":
      return "Linux";
    default:
      return runtime;
  }
};

const PROVIDERS = new Map([
  ["boat", "Boat"],
  ["e2b", "E2B"],
  ["daytona", "Daytona"],
  ["aws-ec2", "AWS EC2"],
  ["docker", "Docker"],
]);

/** A provider in words: the known name, else the label as sent. */
export const providerLabel = (provider: string): string =>
  PROVIDERS.get(provider) ?? provider;

/**
 * Where an agent runs, as one label: its provider when it named one (Boat,
 * E2B, Daytona, AWS EC2), else its machine (macOS, Linux, Windows, Docker).
 */
export const whereItRuns = (
  agent: Pick<ConnectedAgent, "provider" | "runtime">,
): string =>
  agent.provider ? providerLabel(agent.provider) : runsOn(agent.runtime);

export interface AgentKind {
  label: string;
  /** A file under `public/icons`. */
  icon: string;
}

const KINDS = new Map<string, AgentKind>([
  ["claude", { label: "Claude Code", icon: "/icons/claude-code.svg" }],
  ["codex", { label: "Codex", icon: "/icons/codex.svg" }],
  ["cursor", { label: "Cursor", icon: "/icons/cursor.svg" }],
  ["hermes", { label: "Hermes", icon: "/icons/hermes.png" }],
  ["openclaw", { label: "OpenClaw", icon: "/icons/openclaw.svg" }],
  ["opencode", { label: "OpenCode", icon: "/icons/opencode.svg" }],
]);

/** Which agent this is, with its icon. `null`: it did not say, or it named
 *  one this build has no icon for. */
export const agentKind = (kind: ConnectedAgent["kind"]): AgentKind | null =>
  kind ? (KINDS.get(kind) ?? null) : null;

/** The kind in words: the known name, else the label as sent. */
export const kindLabel = (kind: string): string =>
  agentKind(kind)?.label ?? kind;

/** "Claude Code on macOS", or "Runs on macOS" for an agent that did not
 *  say what it is. */
export const agentSummary = (
  agent: Pick<ConnectedAgent, "kind" | "provider" | "runtime">,
): string => {
  const where = whereItRuns(agent);
  return agent.kind
    ? `${kindLabel(agent.kind)} on ${where}`
    : `Runs on ${where}`;
};

export const createdByLabel = (
  createdBy: ConnectedAgent["createdBy"],
): string => {
  if (!createdBy) return "Not known";
  const person = createdBy.person;
  switch (createdBy.via) {
    case "key":
      return person ? `${person}, with an API key` : "With an API key";
    case "connect":
      return person
        ? `${person}, with a connect command`
        : "With a connect command";
    case "signup":
      return person
        ? `${person}, approved in the browser`
        : "Approved in the browser";
    case "session":
      return person ? `${person}, in the dashboard` : "In the dashboard";
  }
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

/** The last request, or what to say when there was none in 30 days. */
export const lastRequest = (
  agent: Pick<ConnectedAgent, "lastSeenAt">,
  now?: number,
): string =>
  agent.lastSeenAt ? agoOf(agent.lastSeenAt, now) : "None in 30 days";
