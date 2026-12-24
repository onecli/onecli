import { V2ApiError } from "@/lib/api/v2-client";
import type {
  ServiceSource,
  SourceCheckResult,
  SourceDetails,
  SourceProblem,
} from "@/lib/api/v2-sources";
import { dayOf } from "@/lib/screens/services/service-words";
import type { KeeperConnectMethod } from "@onecli/api/services/external-source-service";
import { sourceName, type SourceProviderId } from "./source-providers";

/** Every sentence about secret managers, in one place. */

export const SECRET_MANAGERS_TITLE = "Secret managers";

/** Said wherever one is connected: what connecting it gives away. */
export const SCOPE_WARNING =
  "Anyone who manages this vault can use what this account can read.";

/** Help words: text, and a command shown as code. */
export type HelpPart = string | { code: string };

/** The field each secret manager is connected with. */
export const CONNECT_FIELDS: Record<
  SourceProviderId,
  { label: string; placeholder: string; help: readonly HelpPart[] }
> = {
  onepassword: {
    label: "Service account token",
    placeholder: "ops_…",
    help: ["Give the service account only the vaults agents need."],
  },
  bitwarden: {
    label: "Pairing code",
    placeholder: "a1b2c3d4…_e5f6a7b8…",
    help: ["Run ", { code: "aac listen --psk" }, " and paste the code."],
  },
  keepersecurity: {
    label: "One-time access token",
    placeholder: "US:…",
    help: ["Share with the application only the records agents need."],
  },
};

/** How a Keeper Secrets Manager application is given, as Keeper names it. */
export const KEEPER_METHOD_WORDS: Record<
  KeeperConnectMethod,
  { option: string; label: string; placeholder: string }
> = {
  one_time_token: {
    option: "One-time access token",
    label: "One-time access token",
    placeholder: "US:…",
  },
  base64: {
    option: "Base64 configuration",
    label: "Base64 configuration",
    placeholder: "eyJob3N0bmFtZSI6…",
  },
  json: {
    option: "JSON configuration",
    label: "JSON configuration",
    placeholder: '{"hostname": "keepersecurity.com", …}',
  },
};

/** "Connected 4 Nov 2026". */
export const connectedLine = (createdAt: string): string => {
  const day = dayOf(createdAt);
  return day ? `Connected ${day}` : "Connected";
};

/** "No keys", "1 key", "3 keys". */
export const keyCount = (count: number): string =>
  count === 0 ? "No keys" : `${String(count)} ${count === 1 ? "key" : "keys"}`;

/** How a connected one stands now: its live answer, or none yet. */
export type SourceStanding =
  | "checking"
  | "unchecked"
  | "connected"
  | SourceProblem;

export const standingOf = (
  live: SourceDetails["live"] | undefined,
  failed: boolean,
): SourceStanding => {
  if (failed) return "unchecked";
  if (live === undefined) return "checking";
  if (live.connected) return "connected";
  return live.problem ?? "unavailable";
};

export const STANDING_WORDS: Record<SourceStanding, string> = {
  checking: "Checking…",
  unchecked: "Not checked",
  connected: "Connected",
  unavailable: "Not reachable",
  listener_offline: "Listener offline",
  rejected: "Rejected",
};

const ASK_A_MANAGER = "Ask someone who manages this vault to reconnect.";

/** The gateway never asks the listener just to check (a question can
 * prompt its person), so "Listener offline" clears only on a real answer. */
const CLEARS_ON_ANSWER = "This clears once it answers a request.";

/**
 * What to do about a problem the live answer names, or null. Only a
 * person who manages the vault can reconnect: anyone else is told whom
 * to ask.
 */
export const problemHint = (
  provider: SourceProviderId,
  standing: SourceStanding,
  canManage: boolean,
): readonly HelpPart[] | null => {
  const reconnect = (how: string) => (canManage ? how : ASK_A_MANAGER);
  switch (standing) {
    case "listener_offline":
      return canManage
        ? [
            "Check that ",
            { code: "aac listen" },
            ` is running and approve its requests, or reconnect with a new code. ${CLEARS_ON_ANSWER}`,
          ]
        : [
            "Ask someone who manages this vault to check that ",
            { code: "aac listen" },
            ` is running. ${CLEARS_ON_ANSWER}`,
          ];
    case "rejected":
      if (provider === "bitwarden") {
        return [
          `The pairing ended. ${reconnect("Reconnect with a new code.")}`,
        ];
      }
      if (provider === "keepersecurity") {
        return [
          `Keeper refused the application. Its access may have expired or been revoked. ${reconnect("Reconnect with a new one-time access token.")}`,
        ];
      }
      return [
        `The token no longer works. ${reconnect("Reconnect with a new one.")}`,
      ];
    default:
      return null;
  }
};

const issueOf = (error: unknown): string | undefined =>
  error instanceof V2ApiError ? error.details[0]?.issue : undefined;

const statusOf = (error: unknown): number | null =>
  error instanceof V2ApiError ? error.status : null;

const NOT_YOURS = "You cannot change this vault.";
const TOO_MANY = "Too many requests. Try again in a minute.";

/**
 * Why connecting failed. Fixed sentences only: what was typed is never
 * repeated.
 */
export const connectProblem = (
  provider: SourceProviderId,
  error: unknown,
): string => {
  const name = sourceName(provider);
  if (issueOf(error) === "connection_rejected") {
    if (provider === "bitwarden") return "Bitwarden did not accept this code.";
    if (provider === "keepersecurity") {
      return "Keeper did not accept this. A one-time access token works once and expires.";
    }
    return `${name} did not accept this token.`;
  }
  switch (statusOf(error)) {
    case 403:
    case 404:
      return NOT_YOURS;
    case 422:
      if (provider === "bitwarden") return "That is not a pairing code.";
      if (provider === "keepersecurity") {
        return "That is not a one-time access token or a configuration.";
      }
      return "That is not a service account token.";
    case 429:
      return TOO_MANY;
    case 503:
      return provider === "bitwarden"
        ? "Bitwarden did not answer. Is the listener running?"
        : `${name} did not answer. Try again.`;
    default:
      return `Could not connect ${name}. Try again.`;
  }
};

/** Why "Disconnect" failed. */
export const disconnectProblem = (provider: string, error: unknown): string => {
  const status = statusOf(error);
  return status === 403 || status === 404
    ? NOT_YOURS
    : `Could not disconnect ${sourceName(provider)}. Try again.`;
};

/** "A", "A and B", "A, B and C" (or "or"). */
const listed = (names: readonly string[], last: "and" | "or"): string =>
  names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} ${last} ${names[names.length - 1] ?? ""}`;

/**
 * What disconnecting does, naming the keys when they are known:
 * "OpenAI, Stripe and 2 more stop working until you reconnect." `names`
 * holds the first of them, or null while they are not known.
 */
export const disconnectEffect = (
  usedBy: number,
  names: readonly string[] | null,
): string => {
  // The count and the names are two reads: trust the larger.
  const total = Math.max(usedBy, names?.length ?? 0);
  if (total === 0) return "No keys use it.";
  const shown = names?.slice(0, 3) ?? [];
  const rest = total - shown.length;
  const who =
    shown.length === 0
      ? keyCount(total)
      : rest > 0
        ? `${shown.join(", ")} and ${String(rest)} more`
        : listed(shown, "and");
  return `${who} ${total === 1 ? "stops" : "stop"} working until you reconnect.`;
};

/** The source button's tooltip: "Use a value from 1Password or Bitwarden". */
export const pickTooltip = (providers: readonly string[]): string =>
  `Use a value from ${
    providers.length > 0
      ? listed(providers.map(sourceName), "or")
      : "a secret manager"
  }`;

/** What a check of a picked value found. */
export const CHECK_WORDS: Record<SourceCheckResult, string> = {
  found: "Found.",
  not_found: "Not found, or no access to it.",
  not_header_safe:
    "Found, but it has spaces or characters a request cannot send.",
  invalid_ref: "Not a valid reference.",
  not_connected: "Not connected anymore.",
  unavailable: "No answer. Try again.",
  rate_limited: TOO_MANY,
};

/** A refused check as its result. Anything unknown reads as no answer. */
export const checkResultOf = (error: unknown): SourceCheckResult => {
  const issue = issueOf(error);
  if (
    issue === "not_found" ||
    issue === "not_header_safe" ||
    issue === "invalid_ref"
  ) {
    return issue;
  }
  switch (statusOf(error)) {
    case 409:
      return "not_connected";
    case 429:
      return "rate_limited";
    default:
      return "unavailable";
  }
};

/** Why a picker could not list what a secret manager holds. */
export const entriesProblem = (provider: string, error: unknown): string => {
  switch (statusOf(error)) {
    case 404:
      return "Not there anymore. Go back and pick again.";
    case 429:
      return TOO_MANY;
    default:
      return `Could not reach ${sourceName(provider)}. Try again.`;
  }
};

/** A picked value's label as one line: "Engineering / OpenAI / credential". */
export const labelPath = (label: readonly string[]): string =>
  label.join(" / ");

/** The service facts line: "From 1Password: Engineering / OpenAI / credential". */
export const sourceFact = (source: ServiceSource): string =>
  `From ${sourceName(source.provider)}: ${
    source.label && source.label.length > 0
      ? labelPath(source.label)
      : source.ref
  }`;
