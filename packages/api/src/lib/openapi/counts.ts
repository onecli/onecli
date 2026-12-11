import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { countWaitingAccessRequests } from "../../services/access-request-service";
import { readOverviewCounts } from "../../services/overview-counts-service";
import { v2Route } from "./route";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/counts`: the Overview's totals. Each is a count of exactly what the
 * caller's `/v2/vaults` and `/v2/agent-sessions` lists would hold, so the tiles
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
    services: count.openapi({
      description:
        "Live services in those vaults. Deleted services are not counted.",
    }),
    serviceVaults: count.openapi({
      description: "How many of those vaults hold at least one live service.",
    }),
    sessions: count.openapi({
      description:
        "The agent sessions on those vaults that are not over (live or paused).",
    }),
    accessRequests: count.openapi({
      description:
        "The access requests of agent sessions that wait for an answer on those vaults.",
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
    "Totals of the vaults and services you can use and of their agent sessions that are not over (live or paused), for the Overview.",
  responses: {
    200: {
      description: "The counts.",
      content: { "application/json": { schema: countsSchema } },
    },
  },
});

export const registerCountsRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(readCountsRoute, async (c) => {
    const auth = c.get("auth");
    const [counts, accessRequests] = await Promise.all([
      readOverviewCounts(auth),
      countWaitingAccessRequests(auth),
    ]);
    return c.json(
      {
        vaults: counts.vaults,
        sharedVaults: counts.sharedVaults,
        services: counts.services,
        serviceVaults: counts.serviceVaults,
        sessions: counts.sessions,
        accessRequests,
      },
      200,
    );
  });
};
