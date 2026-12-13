import type { z } from "zod";
import type { usageSchema } from "@onecli/api/lib/openapi/usage";
import { v2Get, v2Page } from "./v2-client";

/**
 * `/v2/usage`: how many requests agent sessions made, by day, vault,
 * session and result. Counts only. `extra` holds more counts by name
 * when the server adds some; it is empty in both editions for now.
 */
export type Usage = z.infer<typeof usageSchema>;

/** The spans the route counts over, today included. */
export type UsageDays = 4 | 14 | 30;

export interface UsageFilters {
  vault?: string | null;
  session?: string | null;
}

export const summary = (
  days: UsageDays,
  { vault, session }: UsageFilters = {},
): Promise<Usage> => {
  const query = new URLSearchParams({ days: String(days) });
  if (vault) query.set("vault", vault);
  if (session) query.set("session", session);
  return v2Get<Usage>(`/usage?${query.toString()}`);
};

/** A vault or an agent session, as the usage and activity screens name it. */
export interface Named {
  id: string;
  name: string;
}

/** How many names one read asks for: the API's largest page. Ids beyond
 *  it show in their short form. */
export const NAMES_PAGE_SIZE = 100;

const firstNames = async (
  path: string,
  query: Record<string, string> = {},
): Promise<Named[]> => {
  const page = await v2Page<Named>(path, {
    ...query,
    limit: String(NAMES_PAGE_SIZE),
  });
  return page.data.map(({ id, name }) => ({ id, name }));
};

/** The first vaults the person can use, by name, for filters and labels. */
export const vaultNames = (): Promise<Named[]> => firstNames("/vaults");

/**
 * The first agent sessions, by name, for filters and labels: one vault's
 * when `vault` is given, else those of every vault the person can use.
 */
export const sessionNames = (vault?: string): Promise<Named[]> =>
  firstNames("/agent-sessions", vault ? { vault } : {});
