import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  ACTIVITY_RESULTS,
  readUsage,
  type UsageDays,
} from "../../services/vault-activity-service";
import { v2Route } from "./route";
import { errorJson } from "./errors";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/usage`: how many requests agents made on the vaults the caller can
 * use, counted by day, vault, agent and result. Counts only.
 */

const count = z.number().int();

export const usageSchema = z
  .object({
    days: z.number().int().openapi({ description: "4, 14 or 30." }),
    total: count,
    byDay: z
      .array(
        z.object({
          date: z.string().openapi({ description: "A UTC day, YYYY-MM-DD." }),
          count,
          byResult: z
            .object({ allowed: count, approval: count, blocked: count })
            .openapi({
              description:
                "The day's requests by result. approval: asked first. blocked includes rate_limited. Older rows with no result are in count only.",
            }),
        }),
      )
      .openapi({
        description:
          "One entry per day, oldest first, today last. A day with no request is there with 0.",
      }),
    byVault: z.array(z.object({ vaultId: z.string(), count })),
    bySession: z
      .array(
        z.object({
          sessionId: z.string(),
          sessionName: z.string().nullable().openapi({
            description: "null: the session was deleted since.",
          }),
          count,
        }),
      )
      .openapi({
        description:
          "The busiest agent sessions of the span, at most 50, busiest first, ties by id. A session past the 50 is not listed: its requests are still in total and in the other counts.",
      }),
    byResult: z.array(
      z.object({
        result: z.enum(ACTIVITY_RESULTS).nullable().openapi({
          description: "null: older rows, written before this was kept.",
        }),
        count,
      }),
    ),
    byService: z
      .array(z.object({ serviceId: z.string(), name: z.string(), count }))
      .openapi({
        description:
          "Today's (UTC) most used services, at most 5, most first. Only live services in vaults you can use now. A request counts once for each service it used.",
      }),
    extra: z.record(z.string(), count).openapi({
      description:
        "More counts by name, when the server has any to add. Empty otherwise.",
    }),
  })
  .openapi("Usage");

export const usageQuerySchema = z.object({
  days: z.enum(["4", "14", "30"]).default("30").openapi({
    description: "How many days to count, today included: 4, 14 or 30.",
  }),
  vault: z.string().min(1).max(64).optional().openapi({
    description: "Only requests on this vault.",
  }),
  session: z.string().min(1).max(64).optional().openapi({
    description: "Only requests this agent session made.",
  }),
});

export const readUsageRoute = v2Route({
  method: "get",
  path: "/usage",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read usage",
  description:
    "Counts of the requests agents made on the vaults you can use, over the last 4, 14 or 30 days.",
  request: { query: usageQuerySchema },
  responses: {
    200: {
      description: "The counts.",
      content: { "application/json": { schema: usageSchema } },
    },
    403: errorJson("You cannot use the vault in ?vault=."),
    404: errorJson("No such vault in this organization."),
  },
});

/** The query's span, read as the number of days it names. */
const USAGE_DAYS_PARAM = {
  "4": 4,
  "14": 14,
  "30": 30,
} as const satisfies Record<
  z.infer<typeof usageQuerySchema>["days"],
  UsageDays
>;

export const registerUsageRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(readUsageRoute, async (c) => {
    const query = c.req.valid("query");
    const usage = await readUsage(c.get("auth"), USAGE_DAYS_PARAM[query.days], {
      vaultId: query.vault,
      sessionId: query.session,
    });
    return c.json(usage, 200);
  });
};
