import type { Item, PermissionLevel } from "@/lib/api/v2-items";
import { dateLabel } from "@/lib/screens/dates";

/** An ISO time as a day ("3 Nov 2026"), or "" for one that cannot be read. */
export const dayOf = (iso: string): string => dateLabel(iso);

export const KIND_WORDS: Record<Item["kind"], string> = {
  app: "Connected app",
  api_key: "API key",
  llm_key: "LLM key",
};

const KIND_ORDER: Record<Item["kind"], number> = {
  app: 0,
  llm_key: 1,
  api_key: 2,
};

/**
 * A list's order: connected apps, then LLM keys, then API keys. Within a
 * kind, by service (an app's id, an LLM key's provider; case-insensitive,
 * none last), then by name (case-insensitive), then by id so two of one
 * name keep their places across refetches. A new array: the page is not
 * changed.
 */
export const sortedItems = <
  T extends Pick<Item, "id" | "kind" | "name" | "service">,
>(
  items: readonly T[],
): T[] =>
  [...items].sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      byService(a.service, b.service) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.id.localeCompare(b.id),
  );

const byService = (a: string | null, b: string | null): number =>
  a === b
    ? 0
    : a === null
      ? 1
      : b === null
        ? -1
        : a.localeCompare(b, undefined, { sensitivity: "base" });

/** What to say about an app that agents cannot use right now. A ready
 *  item says nothing. */
export const stateWords = (state: Item["state"]): string | null =>
  state === "reauth_required"
    ? "Sign in again"
    : state === "disconnected"
      ? "Disconnected"
      : null;

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long an item goes unused before the list flags it. */
export const UNUSED_DAYS = 90;

/**
 * The list's one flag on an item nobody seems to need: "Not used in 90
 * days", when its last use, or for an item with no use recorded its
 * creation, is 90 days ago or more. So a new item is never flagged. A hint
 * only: it blocks nothing.
 */
export const unusedFlag = (
  item: Pick<Item, "createdAt" | "lastUsedAt">,
  now: Date,
): string | null => {
  const since = new Date(item.lastUsedAt ?? item.createdAt).getTime();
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

/** `off`: agents may not use the item at all. Drawn muted, not as an
 *  alarm: it is a choice someone made. */
export type SummaryTone = PermissionLevel | "mixed" | "unset" | "off";

export interface SummaryWords {
  /** Which mark goes before the words. Never the only sign. */
  tone: SummaryTone;
  text: string;
}

const OFF: SummaryWords = { tone: "off", text: "Off for agents" };

/**
 * What agents may do with an item, in one short line, from the counts the
 * list carries: the item's own level, and how many of its tools are at
 * each level. A key has no tools, so its line is its level.
 */
export const summaryWords = (
  summary: Item["permissionSummary"],
): SummaryWords => {
  const { item, allow, ask, never } = summary;
  const tools = allow + ask + never;
  if (tools === 0) {
    if (item === null) return { tone: "unset", text: "Not set" };
    if (item === "never") return OFF;
    return item === "allow"
      ? { tone: "allow", text: "Always allowed" }
      : { tone: "ask", text: "Needs approval" };
  }
  // Every tool refused. With the item's own level refused too, that is
  // the switch off. Otherwise other requests still get through.
  if (never === tools)
    return item === "never" ? OFF : { tone: "never", text: "No tool allowed" };
  // The count is in the words, so no tooltip is needed to read it.
  const all = tools === 1 ? "Its 1 tool" : `All ${tools} tools`;
  const need = tools === 1 ? "needs" : "need";
  if (allow === tools) return { tone: "allow", text: `${all} allowed` };
  if (ask === tools) return { tone: "ask", text: `${all} ${need} approval` };
  const parts = [
    allow > 0 ? `${allow} allowed` : null,
    ask > 0 ? `${ask} need approval` : null,
    never > 0 ? `${never} never` : null,
  ].filter((part) => part !== null);
  return { tone: "mixed", text: parts.join(", ") };
};

const counted = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

/** What deleting an item takes away, naming its vault and its agents. */
export const deleteItemWarning = (
  vaultName: string | null,
  agentCount: number | null,
): string => {
  const where = vaultName ?? "its vault";
  const who =
    agentCount === null
      ? `Agents on ${where} lose it`
      : agentCount === 0
        ? `No agent is connected to ${where}, so none loses it`
        : `The ${counted(agentCount, "agent", "agents")} on ${where} ${agentCount === 1 ? "loses" : "lose"} it`;
  return `${who}${agentCount === 0 ? "." : " on the next request."} You can restore it from Recently deleted for ${RESTORE_DAYS} days.`;
};

/** How long a deleted item can be restored. The API's purgeAt is the
 *  truth for each item: this is only for the words before a delete. */
export const RESTORE_DAYS = 30;

/**
 * When a deleted item goes for good, in words: "Deleted forever on 3 Dec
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
export const destroyItemWarning = (name: string): string =>
  `${name} is removed for good, with its earlier values and its permissions. It cannot be restored. This cannot be undone.`;
