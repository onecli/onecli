import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  ACTIVITY_RESULTS,
  listActivity,
} from "../../services/vault-activity-service";
import type { ActivityView } from "../../services/vault-activity-service";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { v2Route } from "./route";
import { errorJson } from "./errors";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/activity`: the requests agents made through the gateway, on the
 * vaults the caller can use. What each request was and what happened to
 * it. Never a header value, a body or a credential.
 */

export const activitySchema = z
  .object({
    id: z.string(),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    vaultId: z.string(),
    agentId: z.string(),
    agentName: z.string().nullable().openapi({
      description: "null: the agent was removed since.",
    }),
    method: z.string(),
    host: z.string(),
    path: z.string().openapi({
      description: "The request path, without its query string.",
    }),
    provider: z.string().openapi({
      description: "The app the request was for, else the host.",
    }),
    status: z.number().int().openapi({
      description: "The HTTP status the agent received.",
    }),
    latencyMs: z.number().int(),
    result: z.enum(ACTIVITY_RESULTS).nullable().openapi({
      description:
        "What the rules did with the request. null: an older row, written before this was kept.",
    }),
    itemIds: z.array(z.string()).openapi({
      description: "The items the request used. Ids only.",
    }),
    items: z.array(z.object({ id: z.string(), name: z.string() })).openapi({
      description:
        "The names of the request's items you can use now. An item you cannot use, or a deleted one, is left out.",
    }),
  })
  .openapi("Activity");

/** An instant with its offset, as `?from=` and `?to=` take it. */
const instant = (description: string) =>
  z.string().datetime({ offset: true }).optional().openapi({ description });

export const activityQuerySchema = pageQuerySchema.extend({
  vault: z.string().min(1).max(64).optional().openapi({
    description: "Only requests on this vault.",
  }),
  agent: z.string().min(1).max(64).optional().openapi({
    description: "Only requests this agent made.",
  }),
  result: z.enum(ACTIVITY_RESULTS).optional().openapi({
    description: "Only requests with this result.",
  }),
  from: instant("ISO 8601. Only requests at or after this."),
  to: instant("ISO 8601. Only requests at or before this."),
});

const toWire = (row: ActivityView): z.infer<typeof activitySchema> => ({
  id: row.id,
  createdAt: row.createdAt.toISOString(),
  vaultId: row.vaultId,
  agentId: row.agentId,
  agentName: row.agentName,
  method: row.method,
  host: row.host,
  path: row.path,
  provider: row.provider,
  status: row.status,
  latencyMs: row.latencyMs,
  result: row.result,
  itemIds: row.itemIds,
  items: row.items.map(({ id, name }) => ({ id, name })),
});

export const listActivityRoute = v2Route({
  method: "get",
  path: "/activity",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List activity",
  description:
    "The requests agents made on the vaults you can use, newest first. Never a header value, a body or a credential.",
  request: { query: activityQuerySchema },
  responses: {
    200: {
      description: "One page of requests.",
      content: { "application/json": { schema: pageSchema(activitySchema) } },
    },
    403: errorJson("You cannot use the vault in ?vault=."),
    404: errorJson("No such vault in this organization."),
  },
});

export const registerActivityRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listActivityRoute, async (c) => {
    const auth = c.get("auth");
    const query = c.req.valid("query");
    const scope = {
      list: "activity",
      organizationId: auth.organizationId,
      filters: {
        vault: query.vault,
        agent: query.agent,
        result: query.result,
        from: query.from,
        to: query.to,
      },
    };
    const rows = await listActivity(
      auth,
      {
        vaultId: query.vault,
        agentId: query.agent,
        result: query.result,
        from: query.from ? new Date(query.from) : undefined,
        to: query.to ? new Date(query.to) : undefined,
      },
      pageArgs(query, scope),
    );
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });
};
