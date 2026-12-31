import type { Service, PermissionLevel } from "@/lib/api/v2-services";
import { dateLabel } from "@/lib/screens/dates";

/** An ISO time as a day ("3 Nov 2026"), or "" for one that cannot be read. */
export const dayOf = (iso: string): string => dateLabel(iso);

export const KIND_WORDS: Record<Service["kind"], string> = {
  app: "Connected app",
  api_key: "API key",
  llm_key: "LLM key",
};

/**
 * A service's name with whose it is, for a tooltip or a screen reader:
 * "Gmail: ada@example.com". An account's name alone does not say which
 * app it is, and one person's Gmail and Calendar share it. A name that is
 * the provider's own is said once.
 */
export const withProvider = (provider: string, name: string): string =>
  provider.toLowerCase() === name.trim().toLowerCase()
    ? name
    : `${provider}: ${name}`;

const KIND_ORDER: Record<Service["kind"], number> = {
  llm_key: 0,
  app: 1,
  api_key: 2,
};

/**
 * A list's order: LLM keys, then connected apps, then API keys. Within a
 * kind, by app (an app's id, an LLM key's provider; case-insensitive,
 * none last), then by name (case-insensitive), then by id so two of one
 * name keep their places across refetches. A new array: the page is not
 * changed.
 */
export const sortedServices = <
  T extends Pick<Service, "id" | "kind" | "name" | "app">,
>(
  services: readonly T[],
): T[] =>
  [...services].sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      byApp(a.app, b.app) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.id.localeCompare(b.id),
  );

/** One part of a list, and what its rows are. */
export interface ServiceSection<T> {
  label: string;
  services: T[];
}

/**
 * A sorted list in its parts: the LLM keys, then the other services. A
 * part with no rows is left out.
 */
export const serviceSections = <T extends Pick<Service, "kind">>(
  services: readonly T[],
): ServiceSection<T>[] =>
  [
    {
      label: "LLM keys",
      services: services.filter(({ kind }) => kind === "llm_key"),
    },
    {
      label: "Other services",
      services: services.filter(({ kind }) => kind !== "llm_key"),
    },
  ].filter((section) => section.services.length > 0);

const byApp = (a: string | null, b: string | null): number =>
  a === b
    ? 0
    : a === null
      ? 1
      : b === null
        ? -1
        : a.localeCompare(b, undefined, { sensitivity: "base" });

/** What to say about an app that agent sessions cannot use right now. A ready
 *  service says nothing. */
export const stateWords = (state: Service["state"]): string | null =>
  state === "reauth_required"
    ? "Sign in again"
    : state === "disconnected"
      ? "Disconnected"
      : null;

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a service goes unused before the list flags it. */
export const UNUSED_DAYS = 90;

/**
 * The list's one flag on a service nobody seems to need: "Not used in 90
 * days", when its last use, or for a service with no use recorded its
 * creation, is 90 days ago or more. So a new service is never flagged. A hint
 * only: it blocks nothing.
 */
export const unusedFlag = (
  service: Pick<Service, "createdAt" | "lastUsedAt">,
  now: Date,
): string | null => {
  const since = new Date(service.lastUsedAt ?? service.createdAt).getTime();
  if (Number.isNaN(since)) return null;
  return now.getTime() - since >= UNUSED_DAYS * DAY_MS
    ? "Not used in 90 days"
    : null;
};

/** "Never", or the day it was last used. */
export const lastUsedWords = (lastUsedAt: string | null): string =>
  lastUsedAt === null ? "Never" : dayOf(lastUsedAt);

/** How many hosts a table cell names before it counts the rest. */
const HOSTS_SHOWN = 2;

/** "api.stripe.com", or "a.com, b.com and 3 more". */
export const worksOn = (hosts: string[]): string => {
  if (hosts.length === 0) return "No host";
  const shown = hosts.slice(0, HOSTS_SHOWN).join(", ");
  const rest = hosts.length - HOSTS_SHOWN;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
};

/** `off`: agent sessions may not use the service at all. Drawn muted, not as an
 *  alarm: it is a choice someone made. */
export type SummaryTone = PermissionLevel | "mixed" | "unset" | "off";

export interface SummaryWords {
  /** Which mark goes before the words. Never the only sign. */
  tone: SummaryTone;
  text: string;
}

const OFF: SummaryWords = { tone: "off", text: "Never" };

/** A connection that was given none of the permissions its app asks for. */
const MISSING_PERMISSIONS: SummaryWords = {
  tone: "unset",
  text: "Missing permissions",
};

/** A row of the permissions editor for requests outside an app's tools. */
export interface OtherRow {
  /** The level of the draft the row shows and sets. */
  level: "service" | "otherReads" | "otherWrites";
  name: string;
  description: string;
}

/**
 * The rows for a request that is none of an app's tools: one for reads and
 * one for writes where the app takes two levels, else one for both. An app
 * that lists no tools has one row for every request.
 */
export const otherRowsOf = ({
  split,
  listsTools,
}: {
  split: boolean;
  listsTools: boolean;
}): OtherRow[] => {
  if (!listsTools)
    return [
      {
        level: "service",
        name: "Every request",
        description: "This app lists no tools: one level for every request.",
      },
    ];
  return split
    ? [
        {
          level: "otherReads",
          name: "Other reads",
          description: "A GET or HEAD request that is none of the tools above.",
        },
        {
          level: "otherWrites",
          name: "Other writes",
          description:
            "Any other request that is none of the tools above: create, update, delete.",
        },
      ]
    : [
        {
          level: "service",
          name: "Other requests",
          description: "A request that is none of the tools above.",
        },
      ];
};

/**
 * Whether every request outside the tools is refused, reads and writes
 * alike. `service` alone is the stricter of the two, so it reads Never when
 * only one of them is.
 */
export const otherAllNever = ({
  otherReads,
  otherWrites,
}: Service["permissionSummary"]): boolean =>
  otherReads === "never" && otherWrites === "never";

/** Under "Agent sessions that list it", when listing the service gives a
 *  session nothing: the level is Never, or nobody set one. Else null. */
export const listedButNotGiven = (
  summary: Service["permissionSummary"],
): string | null =>
  otherAllNever(summary)
    ? "This service is set to Never, so these sessions do not get its credential."
    : summary.service === null
      ? "Nobody set what agents may do with it yet, so these sessions do not get its credential."
      : null;

/**
 * What Never on a whole service does. The gateway does not refuse the
 * call: it sends it on with no credential added, so the service's own
 * host answers it as it would anyone. Never on one tool is different:
 * that call is refused.
 */
export const SERVICE_NEVER_NOTE =
  "Never: no agent session gets this service's credential. A call to its host goes out without it.";

/** The connection was given nothing for this side (`ungranted`). An API from
 *  before that field says nothing of it, and neither does this. */
export const sideNotGranted = (
  { ungranted }: Partial<Pick<Service["permissionSummary"], "ungranted">>,
  side: "read" | "write",
): boolean => ungranted?.includes(side) === true;

/** Given nothing for either: no level says what agents may do. */
export const nothingGranted = (
  summary: Service["permissionSummary"],
): boolean =>
  sideNotGranted(summary, "read") && sideNotGranted(summary, "write");

/** How many tools are at each level. */
export type LevelCounts = Pick<Service["permissionSummary"], PermissionLevel>;

/** How many tools those are: the ones with a level. */
export const toolsSet = ({ allow, ask, never }: LevelCounts): number =>
  allow + ask + never;

/** How many missing permissions the note names before it is opened. */
export const NAMES_SHOWN = 3;

interface WhereToAdd {
  /**
   * The app's name, when its permissions are set at the app itself and
   * not ticked when connecting, so the words say where: an app given keys,
   * and one whose sign-in asks for nothing. Null for an app whose sign-in
   * is where they are given.
   */
  setAt?: string | null;
  /** With `setAt`: the app is signed in to, so they are read by signing
   *  in again and not by a refresh. */
  signsIn?: boolean;
  /** What to change at the app instead, for a key that is not given a
   *  permission itself (PagerDuty: the role of its user). */
  change?: string | null;
}

/** What to do about what is missing (`them`: "it", or "them"). */
const howToAdd = (
  them: string,
  { setAt = null, signsIn = false, change = null }: WhereToAdd,
): string => {
  if (setAt === null) return `Agents can't use ${them} until you add ${them}.`;
  // Set on the app at its provider, which most people cannot change
  // themselves: an admin adds or approves it there. Our "GitHub App" is an
  // app at GitHub.
  if (signsIn)
    return `Ask an admin to add ${them} to the app at ${setAt.replace(/ App$/, "")}, then reconnect.`;
  return `${change ?? `Add ${them}`} in ${setAt}, then refresh.`;
};

/**
 * The note for an app that was allowed less than it asked for at sign-in:
 * which permissions are missing, in the app's own names for them, and what
 * that means. No count of tools: the person thinks in permissions.
 */
export const notGrantedWords = ({
  names,
  ...where
}: WhereToAdd & { names: string[] }): { title: string; detail: string } => {
  const one = names.length === 1;
  // A few say what kind of thing is missing. The rest are in the note when
  // it is opened. The mark for "more" is on the last name, with no comma
  // or space before it, so it never starts a line of its own.
  const shown =
    names.length > NAMES_SHOWN
      ? `${names.slice(0, NAMES_SHOWN).join(", ")}…`
      : names.join(", ");
  return {
    title: `Missing ${one ? "permission" : "permissions"}: ${shown}`,
    detail: howToAdd(one ? "it" : "them", where),
  };
};

/** Tools by level, for those not all at one: "3 allowed, 4 need approval,
 *  2 blocked". A level no tool is at is left out. */
export const countsWords = ({ allow, ask, never }: LevelCounts): string =>
  [
    allow > 0 ? `${allow} allowed` : null,
    ask > 0 ? `${ask} ${ask === 1 ? "needs" : "need"} approval` : null,
    never > 0 ? `${never} blocked` : null,
  ]
    .filter((part) => part !== null)
    .join(", ");

/**
 * What agents may do with a service, in one short line, from the counts the
 * list carries: the service's own level, and how many of its tools are at
 * each level. A key has no tools, so its line is its level.
 */
export const summaryWords = (
  summary: Service["permissionSummary"],
): SummaryWords => {
  const { service, allow, ask, never } = summary;
  if (nothingGranted(summary)) return MISSING_PERMISSIONS;
  const tools = toolsSet(summary);
  if (tools === 0) {
    if (service === null) return { tone: "unset", text: "Not set" };
    if (otherAllNever(summary)) return OFF;
    // Rows from before vaults can refuse reads or writes alone.
    if (service === "never")
      return { tone: "mixed", text: "Some requests refused" };
    return service === "allow"
      ? { tone: "allow", text: "Always allowed" }
      : { tone: "ask", text: "Needs approval" };
  }
  // Every tool refused. With every other request refused too, reads and
  // writes alike, that is the switch off. Otherwise other requests still
  // get through.
  if (never === tools)
    return otherAllNever(summary)
      ? OFF
      : { tone: "never", text: "No tool allowed" };
  // The count is in the words, so no tooltip is needed to read it.
  const all = tools === 1 ? "Its 1 tool" : `All ${toolCount(tools)}`;
  const need = tools === 1 ? "needs" : "need";
  if (allow === tools) return { tone: "allow", text: `${all} allowed` };
  if (ask === tools) return { tone: "ask", text: `${all} ${need} approval` };
  return { tone: "mixed", text: countsWords(summary) };
};

/**
 * What a session picker says of a service's permission: nothing when
 * agents may use all of it, which is what a person ticking it expects, and
 * a short word for anything else. No counts: which tool is at which level
 * is the service panel's business, not the picker's.
 */
export const briefSummaryWords = (
  summary: Service["permissionSummary"],
): SummaryWords | null => {
  if (nothingGranted(summary)) return MISSING_PERMISSIONS;
  const { tone } = summaryWords(summary);
  switch (tone) {
    case "allow":
      return null;
    case "ask":
      return { tone, text: "Needs approval" };
    case "mixed":
      return {
        tone,
        text: summary.ask > 0 ? "Some need approval" : "Partly allowed",
      };
    case "never":
      return { tone, text: "No tool allowed" };
    case "off":
      return OFF;
    case "unset":
      return { tone, text: "Not set" };
  }
};

/** What deleting a service takes away, naming its vault. */
export const deleteServiceWarning = (
  vaultName: string | null,
  sessionCount: number | null,
): string => {
  const where = vaultName ?? "its vault";
  const who =
    sessionCount === 0
      ? `No agent session is live on ${where}, so none loses it`
      : `Agent sessions on ${where} that have it lose it`;
  return `${who}${sessionCount === 0 ? "." : " on the next request."} You can restore it from Recently deleted for ${RESTORE_DAYS} days.`;
};

/** How long a deleted service can be restored. The API's purgeAt is the
 *  truth for each service: this is only for the words before a delete. */
export const RESTORE_DAYS = 30;

/**
 * When a deleted service goes for good, in words: "Deleted forever on 3 Dec
 * 2026 (in 6 days)". Today and past days say "today", as the daily job may
 * not have run yet.
 */
export const purgeWords = (purgeAt: string | null, now: Date): string => {
  if (purgeAt === null) return "";
  const at = new Date(purgeAt);
  if (Number.isNaN(at.getTime())) return "";
  const days = Math.ceil((at.getTime() - now.getTime()) / DAY_MS);
  const when =
    days <= 0 ? "today" : days === 1 ? "in 1 day" : `in ${days} days`;
  return `Deleted forever on ${dayOf(purgeAt)} (${when})`;
};

/** What "Delete forever" takes away. */
export const destroyServiceWarning = (name: string): string =>
  `${name} is removed for good, with its earlier values and its permissions. It cannot be restored. This cannot be undone.`;

/** "1 tool", "3 tools": how many tools a group or a service has. */
export const toolCount = (count: number): string =>
  `${count} ${count === 1 ? "tool" : "tools"}`;
