import type { z } from "zod";
import type { usageSchema } from "@onecli/api/lib/openapi/usage";
import { v2Get, v2Page } from "./v2-client";

/**
 * `/v2/usage`: how many requests agent sessions made, by day, vault,
 * session and result. Counts only. `extra` holds more counts by name
 * when the server adds some; it is empty in both editions for now.
 */
export type Usage = z.infer<typeof usageSchema>;

/** The spans the route counts over, today included, shortest first. */
export const USAGE_SPANS = [4, 14, 30] as const;
export type UsageDays = (typeof USAGE_SPANS)[number];

export interface UsageFilters {
  vault?: string | null;
}

export const summary = (
  days: UsageDays,
  { vault }: UsageFilters = {},
): Promise<Usage> => {
  const query = new URLSearchParams({ days: String(days) });
  if (vault) query.set("vault", vault);
  return v2Get<Usage>(`/usage?${query.toString()}`);
};

/** A vault, as the usage and activity screens name it. */
export interface Named {
  id: string;
  name: string;
}

/** How many names one read asks for: the API's largest page. Ids beyond
 *  it show in their short form. */
export const NAMES_PAGE_SIZE = 100;

/** The first vaults the person can use, by name, for filters and labels. */
export const vaultNames = async (): Promise<Named[]> => {
  const page = await v2Page<Named>("/vaults", {
    limit: String(NAMES_PAGE_SIZE),
  });
  return page.data.map(({ id, name }) => ({ id, name }));
};
