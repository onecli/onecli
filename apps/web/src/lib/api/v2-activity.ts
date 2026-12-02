import type { z } from "zod";
import type { activitySchema } from "@onecli/api/lib/openapi/activity";
import { v2Page, type V2Page } from "./v2-client";

/**
 * `/v2/activity` for the 3.0 screens: the requests agents made through the
 * gateway on the vaults the person can use, newest first. What each request
 * was and what happened to it. The route answers no header value and no
 * body, and the type has neither.
 */
export type ActivityRow = z.infer<typeof activitySchema>;

/** What the rules did with a request. */
export type ActivityResult = NonNullable<ActivityRow["result"]>;

export const ACTIVITY_RESULTS = [
  "allowed",
  "blocked",
  "approval",
  "rate_limited",
] as const satisfies readonly ActivityResult[];

/** The page size the log asks for: the API's own default. */
export const ACTIVITY_PAGE_SIZE = 50;

export interface ActivityFilters {
  vault?: string | null;
  agent?: string | null;
  result?: ActivityResult | null;
  /** ISO 8601, with its offset. */
  from?: string | null;
  to?: string | null;
}

export const list = (
  { vault, agent, result, from, to }: ActivityFilters = {},
  cursor: string | null = null,
): Promise<V2Page<ActivityRow>> =>
  v2Page<ActivityRow>("/activity", {
    vault: vault || undefined,
    agent: agent || undefined,
    result: result || undefined,
    from: from || undefined,
    to: to || undefined,
    cursor: cursor || undefined,
    limit: String(ACTIVITY_PAGE_SIZE),
  });
