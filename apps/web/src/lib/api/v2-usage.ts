import type { z } from "zod";
import type { usageSchema } from "@onecli/api/lib/openapi/usage";
import { v2Get, v2Page } from "./v2-client";

/**
 * `/v2/usage` for the 3.0 screens: how many requests agents made, by day,
 * vault, agent and result. Counts only. `extra` holds more counts by name
 * when the server adds some; it is empty in both editions for now.
 */
export type Usage = z.infer<typeof usageSchema>;

/** The spans the route counts over, today included. */
export type UsageDays = 4 | 14 | 30;

export interface UsageFilters {
  vault?: string | null;
  agent?: string | null;
}

export const summary = (
  days: UsageDays,
  { vault, agent }: UsageFilters = {},
): Promise<Usage> => {
  const query = new URLSearchParams({ days: String(days) });
  if (vault) query.set("vault", vault);
  if (agent) query.set("agent", agent);
  return v2Get<Usage>(`/usage?${query.toString()}`);
};

/** A vault or an agent, as the usage and activity screens name it. */
export interface Named {
  id: string;
  name: string;
}

/** How many names one read asks for: the API's largest page. Ids beyond
 *  it show in their short form. */
export const NAMES_PAGE_SIZE = 100;

const firstNames = async (path: string): Promise<Named[]> => {
  const page = await v2Page<Named>(path, { limit: String(NAMES_PAGE_SIZE) });
  return page.data.map(({ id, name }) => ({ id, name }));
};

/** The first vaults the person can use, by name, for filters and labels. */
export const vaultNames = (): Promise<Named[]> => firstNames("/vaults");

/** The first agents on those vaults, by name, for filters and labels. */
export const agentNames = (): Promise<Named[]> => firstNames("/agents");
