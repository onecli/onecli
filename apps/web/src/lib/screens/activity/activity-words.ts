import {
  ACTIVITY_SEARCH_MAX,
  type ActivityResult,
  type ActivityRow,
} from "@/lib/api/v2-activity";
import type { V2Approval } from "@/lib/api/v2-approvals";
import type { App } from "@/lib/api/v2-apps";
import {
  isLlmProvider,
  LLM_PROVIDERS,
  type LlmProvider,
} from "@/lib/screens/add-service/add-service-words";
import { dayLabel } from "@/lib/screens/usage/day-series";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** How long a request has waited: "4 min", "2 h", "just now". */
export const waitedFor = (iso: string, now: number = Date.now()): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const gone = Math.max(0, now - at);
  if (gone < MINUTE_MS) return "just now";
  if (gone < HOUR_MS) return `${Math.floor(gone / MINUTE_MS)} min`;
  return `${Math.floor(gone / HOUR_MS)} h`;
};

/** The same, said as a time that passed: "4 min ago", "just now". */
export const waitedAgo = (iso: string, now: number = Date.now()): string => {
  const waited = waitedFor(iso, now);
  return waited === "" || waited === "just now" ? waited : `${waited} ago`;
};

export const RESULT_WORDS: Record<ActivityResult, string> = {
  allowed: "Allowed",
  blocked: "Blocked",
  approval: "Asked for approval",
  rate_limited: "Rate limited",
};

/** A row's result. `null` is an older row, written before it was kept. */
export const resultWords = (result: ActivityRow["result"]): string =>
  result === null ? "Not recorded" : RESULT_WORDS[result];

/** How a request held for a person ended. */
export type ApprovalOutcome = NonNullable<ActivityRow["approval"]>;

const APPROVAL_WORDS: Record<ApprovalOutcome, string> = {
  approved: "Approved",
  denied: "Denied",
  expired: "Ran out",
  cancelled: "Cancelled",
};

/**
 * What happened to a request, as the log and a request's details say it. A
 * held request says how it ended (approved, denied, ran out, or cancelled
 * by its agent). One still waiting, and one whose end is not known, says
 * it asked. Every other result reads as `resultWords`. Who answered is
 * `answererWords`.
 */
export const outcomeWords = ({
  result,
  approval,
}: Pick<ActivityRow, "result" | "approval">): string =>
  result === "approval" && approval !== null
    ? APPROVAL_WORDS[approval]
    : resultWords(result);

/**
 * Who approved or denied a held request: "Dana Levi", or "Dana Levi (left)"
 * once they are no longer an active member. A person who was removed, or
 * whose account is gone, has no name to give.
 */
export const answererWords = ({
  person,
  left,
}: NonNullable<ActivityRow["answeredBy"]>): string =>
  person === null ? "A former member" : `${person}${left ? " (left)" : ""}`;

/** A result where the gateway stepped in: blocked, held or rate limited. */
export type SteppedInResult = Exclude<ActivityResult, "allowed">;

/** A row the gateway stepped in on, as its badge reads it. */
export interface SteppedInOutcome {
  result: SteppedInResult;
  approval: ActivityRow["approval"];
}

/**
 * The colour of an outcome's badge: `allow` for a held request a person
 * approved, `never` for a blocked one and a denied one, `ask` for the rest
 * (rate limited, ran out, cancelled, still waiting or not known).
 */
export const outcomeVariant = ({
  result,
  approval,
}: SteppedInOutcome): "allow" | "ask" | "never" => {
  if (result === "blocked") return "never";
  if (result !== "approval") return "ask";
  if (approval === "approved") return "allow";
  if (approval === "denied") return "never";
  return "ask";
};

/** Whether the gateway did more than pass the request. An allowed row, and
 *  an older row with no result, did not. */
export const steppedIn = (
  result: ActivityRow["result"],
): result is SteppedInResult => result !== null && result !== "allowed";

/** The request, without its query string: "GET api.github.com/user". */
export const requestWords = ({
  method,
  host,
  path,
}: Pick<ActivityRow, "method" | "host" | "path">): string =>
  `${method} ${host}${path}`;

/** How many characters of an id stand in for a name that is not known. */
const SHORT_ID_LENGTH = 8;

/** An id's short form, for a vault, agent or service whose name is not known. */
export const shortId = (id: string): string =>
  id.length > SHORT_ID_LENGTH ? `${id.slice(0, SHORT_ID_LENGTH)}…` : id;

/**
 * The names more than one of `names` has. A session's name is a label, so
 * two sessions can share one (every `onecli run` of an agent on one
 * machine): a list tells those apart by the start of their ids.
 */
export const repeatedNames = (names: Iterable<string>): ReadonlySet<string> => {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) repeated.add(name);
    else seen.add(name);
  }
  return repeated;
};

/** The names that two agent sessions among `rows` share. Two requests of
 *  one session do not make its name a shared one. */
export const namesTwoSessionsShare = (
  rows: readonly {
    sessionId: string | null;
    sessionName: string | null;
  }[],
): ReadonlySet<string> => {
  const sessions = new Map<string, string>();
  for (const { sessionId, sessionName } of rows)
    if (sessionId !== null && sessionName !== null)
      sessions.set(sessionId, sessionName);
  return repeatedNames(sessions.values());
};

/** The agent's name, or its short id when the agent was removed since. */
export const sessionWords = ({
  sessionName,
  sessionId,
}: Pick<ActivityRow, "sessionName" | "sessionId">): string =>
  sessionName ?? `Removed session ${shortId(sessionId)}`;

export interface ProviderWords {
  name: string;
  icon: string | null;
  darkIcon: string | null;
}

/** The LLM providers' own domains, for a request the gateway names by
 *  host. Their names and marks are the Add service dialog's. */
const LLM_DOMAINS: Record<string, LlmProvider> = {
  "anthropic.com": "anthropic",
  "openai.com": "openai",
  "chatgpt.com": "openai",
};

const llmOf = (provider: string): ProviderWords | null => {
  const id = isLlmProvider(provider)
    ? provider
    : Object.entries(LLM_DOMAINS).find(
        ([domain]) => provider === domain || provider.endsWith(`.${domain}`),
      )?.[1];
  const llm = LLM_PROVIDERS.find((entry) => entry.id === id);
  return llm
    ? { name: llm.name, icon: llm.icon, darkIcon: llm.darkIcon }
    : null;
};

/** A host as a person reads it: without the default port. */
export const bareHost = (host: string): string =>
  host.replace(/:(?:443|80)$/, "");

/**
 * The Provider column: the app of the catalogue the request went to, with
 * its icon, else an LLM provider (Anthropic, OpenAI) with its own, else the
 * host it was sent to, without a mark (never a raw provider id).
 */
export const providerWords = (
  { provider, host }: Pick<ActivityRow, "provider" | "host">,
  app: Pick<App, "name" | "icon" | "darkIcon"> | null,
): ProviderWords => {
  if (app) return { name: app.name, icon: app.icon, darkIcon: app.darkIcon };
  const name = bareHost(host);
  const llm = llmOf(provider) ?? llmOf(name);
  if (llm) return llm;
  return { name, icon: null, darkIcon: null };
};

/** The same for a waiting request, from the catalogue as it is read. Null:
 *  the request is of an app, and the catalogue is not here yet. */
export const requestProvider = (
  { app, request }: Pick<V2Approval, "app" | "request">,
  apps: { data: readonly App[] | undefined; isPending: boolean },
): ProviderWords | null =>
  app !== null && apps.isPending
    ? null
    : providerWords(
        { provider: app ?? "", host: request.host },
        apps.data?.find(({ id }) => id === app) ?? null,
      );

/** How a status number is coloured: 2xx quiet, 4xx plain, 5xx a failure. */
export const statusTone = (
  status: number,
): "ok" | "client" | "server" | "other" =>
  status >= 200 && status < 300
    ? "ok"
    : status >= 400 && status < 500
      ? "client"
      : status >= 500
        ? "server"
        : "other";

/** The time filter's spans. `range` is whole UTC days, from a chart or a
 *  count: it carries its own `from` and `to`, and the filter names them. */
export const TIME_SPANS = {
  any: { label: "Any time", hours: null },
  hour: { label: "Last hour", hours: 1 },
  day: { label: "Last 24 hours", hours: 24 },
  week: { label: "Last 7 days", hours: 24 * 7 },
  month: { label: "Last 30 days", hours: 24 * 30 },
  range: { label: "Chosen days", hours: null },
} as const satisfies Record<string, { label: string; hours: number | null }>;

export type TimeSpan = keyof typeof TIME_SPANS;

/** The spans the filter offers to pick. `range` comes only from a link. */
export const TIME_SPAN_ORDER = [
  "any",
  "hour",
  "day",
  "week",
  "month",
] as const satisfies readonly TimeSpan[];

const isSpan = (value: string): value is TimeSpan =>
  Object.hasOwn(TIME_SPANS, value);

/** Reads `?time=`: an unknown or missing value is any time. */
export const timeSpanFrom = (value: string | null | undefined): TimeSpan =>
  value && isSpan(value) ? value : "any";

/** The `from` a span starts at, `now` given so a test can fix it. */
export const fromOf = (span: TimeSpan, now: number): string | null => {
  const { hours } = TIME_SPANS[span];
  return hours === null
    ? null
    : new Date(now - hours * 60 * 60 * 1000).toISOString();
};

/** UTC days, YYYY-MM-DD, as the log's `from` and `to`: the first one's
 *  first millisecond to the last one's last, since the API's `to` is "at
 *  or before" and the charts count by UTC day. */
export const daysBounds = (
  first: string,
  last: string = first,
): { from: string; to: string } => ({
  from: `${first}T00:00:00.000Z`,
  to: `${last}T23:59:59.999Z`,
});

/** A `range` span as the filter names it: "26 Nov", or "26 Nov to 29 Nov". */
export const rangeLabel = (from: string | null, to: string | null): string => {
  if (!from || !to) return TIME_SPANS.range.label;
  const first = dayLabel(from.slice(0, 10));
  const last = dayLabel(to.slice(0, 10));
  return first === last ? first : `${first} to ${last}`;
};

/** `?q=` as the log asks for it: trimmed, and no longer than the API
 *  takes. */
export const activitySearchFrom = (raw: string | null): string =>
  (raw ?? "").trim().slice(0, ACTIVITY_SEARCH_MAX);

/** "1 request waiting on you", "3 requests waiting on you". */
export const waitingTitle = (count: number): string =>
  `${count} ${count === 1 ? "request" : "requests"} waiting on you`;

/** "Always allow Send message", or the plain words when the tool has no
 *  name to give (the service's permissions could not be read, or do not
 *  list it). */
export const alwaysAllowLabel = (toolName: string | undefined): string =>
  toolName ? `Always allow ${toolName}` : "Always allow this tool";

/** Under Always allow, where it is a line of a menu. A permission is the
 *  service's, so it is the same for every agent session. */
export const ALWAYS_ALLOW_NOTE =
  "Approves this one, and lets every agent do it on this service without asking.";
