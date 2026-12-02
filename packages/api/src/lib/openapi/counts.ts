import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { readOverviewCounts } from "../../services/overview-counts-service";
import { v2Route } from "./route";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/counts`: the Overview's totals. Each is a count of exactly what the
 * caller's `/v2/vaults` and `/v2/agents` lists would hold, so the tiles
 * never page a list to count it.
 */

const count = z.number().int();

export const countsSchema = z
  .object({
    vaults: count.openapi({ description: "The vaults you can use." }),
    sharedVaults: count.openapi({
      description:
        "Of those, the ones more than one person, or a group, can use.",
    }),
    items: count.openapi({
      description: "Live items in those vaults. Deleted items are not counted.",
    }),
    itemVaults: count.openapi({
      description: "How many of those vaults hold at least one live item.",
    }),
    agents: count.openapi({ description: "The agents on those vaults." }),
    agentsNeverSeen: count.openapi({
      description:
        "Of those, the ones /v2/agents lists with no lastSeenAt: not connected yet.",
    }),
  })
  .openapi("Counts");

export const readCountsRoute = v2Route({
  method: "get",
  path: "/counts",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read counts",
  description:
    "Totals of the vaults, items and agents you can use, for the Overview.",
  responses: {
    200: {
      description: "The counts.",
      content: { "application/json": { schema: countsSchema } },
    },
  },
});

export const registerCountsRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(readCountsRoute, async (c) => {
    return c.json(await readOverviewCounts(c.get("auth")), 200);
  });
};
