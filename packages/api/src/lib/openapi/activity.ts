import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  ACTIVITY_RESULTS,
  ACTIVITY_SEARCH_MAX,
  APPROVAL_OUTCOMES,
  listActivity,
} from "../../services/vault-activity-service";
import type { ActivityView } from "../../services/vault-activity-service";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { sessionStartedBySchema } from "./agent-sessions";
import { v2Route } from "./route";
import { errorJson } from "./errors";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/activity`: the requests agents made through the gateway, on the
 * vaults the caller can use. What each request was and what happened to
 * it. Never a header value, a body or a credential.
 */

/** Who started the session a request came from: the part of a session's own
 *  `startedBy` that names them. Never which key it was started with. */
const activityStartedBySchema = sessionStartedBySchema.pick({
  person: true,
  identity: true,
  mcpApp: true,
});

export const activitySchema = z
  .object({
    id: z.string(),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    vaultId: z.string(),
    sessionId: z.string(),
    sessionName: z.string().nullable().openapi({
      description: "null: the session was deleted since.",
    }),
    sessionStartedBy: activityStartedBySchema.nullable().openapi({
      description:
        "Who started the session, as the session's own startedBy names them. null: the session was deleted since.",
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
    approval: z.enum(APPROVAL_OUTCOMES).nullable().openapi({
      description:
        "How a request held for a person ended: approved (a person approved it: `status` says what came of the request), denied (a person denied it), expired (nobody answered in time) or cancelled (the agent cancelled the request, replaced it, or closed its connection while it waited: nothing was sent). null: the request was not held, it still waits, or how it ended is not known.",
    }),
    answeredBy: z
      .object({
        person: z.string().nullable().openapi({
          description:
            "The name of who answered, or their email. null: they were removed from the organization, or their account is gone.",
        }),
        left: z.boolean().openapi({
          description:
            "true: the person who answered is no longer an active member.",
        }),
      })
      .nullable()
      .openapi({
        description:
          "Who approved or denied a request held for a person. An answer given with an API key names the key's owner, and a request let through by an approved command names who approved the command. null: approval is neither approved nor denied, or who answered is not known. Never a person's id.",
      }),
    serviceIds: z.array(z.string()).openapi({
      description: "The services the request used. Ids only.",
    }),
    services: z.array(z.object({ id: z.string(), name: z.string() })).openapi({
      description:
        "The names of the request's services you can use now. A service you cannot use, or a deleted one, is left out.",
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
  session: z.string().min(1).max(64).optional().openapi({
    description: "Only requests this agent session made.",
  }),
  result: z.enum(ACTIVITY_RESULTS).optional().openapi({
    description: "Only requests with this result.",
  }),
  from: instant("ISO 8601. Only requests at or after this."),
  to: instant("ISO 8601. Only requests at or before this."),
  q: z.string().trim().min(1).max(ACTIVITY_SEARCH_MAX).optional().openapi({
    description:
      "Only requests whose host or path holds these words, or whose agent session's name does. Any case, read as text and never as a pattern.",
  }),
});

const toWire = (row: ActivityView): z.infer<typeof activitySchema> => ({
  id: row.id,
  createdAt: row.createdAt.toISOString(),
  vaultId: row.vaultId,
  sessionId: row.sessionId,
  sessionName: row.sessionName,
  sessionStartedBy: row.sessionStartedBy,
  method: row.method,
  host: row.host,
  path: row.path,
  provider: row.provider,
  status: row.status,
  latencyMs: row.latencyMs,
  result: row.result,
  approval: row.approval,
  answeredBy: row.answeredBy,
  serviceIds: row.serviceIds,
  services: row.services.map(({ id, name }) => ({ id, name })),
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
        session: query.session,
        result: query.result,
        from: query.from,
        to: query.to,
        q: query.q,
      },
    };
    const rows = await listActivity(
      auth,
      {
        vaultId: query.vault,
        sessionId: query.session,
        result: query.result,
        from: query.from ? new Date(query.from) : undefined,
        to: query.to ? new Date(query.to) : undefined,
        q: query.q,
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
