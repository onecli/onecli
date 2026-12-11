import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ApiEnv } from "../../types";
import type { AgentSessionPrincipal } from "../../services/agent-session-auth";
import {
  answerAccessRequest,
  askForAccess,
  getAccessRequest,
  getOwnAccessRequest,
  listAccessRequests,
} from "../../services/access-request-service";
import type { AccessRequestView } from "../../services/access-request-service";
import { SERVICE_KINDS } from "../../services/service-service";
import { errorJson, errorResponse, idParams } from "./errors";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { v2Route } from "./route";
import { MAX_SESSION_SECONDS } from "./agent-sessions";

/**
 * `/v2/access-requests`: a live agent session asks a person for one more
 * service, or for more time, and a person who can use the vault answers.
 * The session asks and reads with its own token. Nothing here returns a
 * token or a value.
 */

/** A person reading: a key needs `approve`, as for the answer. */
const READ_AUTH = { requireWorkspace: false, permission: "approve" } as const;

/** A person answering: a key needs `approve`, as for a held call. */
const ANSWER_AUTH = { requireWorkspace: false, permission: "approve" } as const;

export const ACCESS_REQUEST_STATUSES = [
  "pending",
  "allowed",
  "denied",
  "expired",
] as const;

/** The service of the vault a request asks for. */
export const accessRequestServiceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(SERVICE_KINDS),
    app: z.string().nullable().openapi({
      description:
        "The app or LLM provider, for example github or anthropic. null for a plain API key.",
    }),
  })
  .openapi("AccessRequestService");

export const accessRequestSchema = z
  .object({
    id: z.string(),
    vaultId: z.string(),
    sessionId: z.string(),
    sessionName: z.string(),
    kind: z.enum(["service", "time"]).openapi({
      description:
        "service: the session asks for one more service. time: it asks to run longer.",
    }),
    service: accessRequestServiceSchema.nullable().openapi({
      description:
        "For service: the service of the vault it asks for. null: the vault has none that matches (see wanted), the service is gone, or the request is for time.",
    }),
    wanted: z.string().nullable().openapi({
      description:
        "For service, when the vault has no such service yet: what the session named, an app's id or a host. null otherwise.",
      example: "github",
    }),
    moreSeconds: z.number().int().nullable().openapi({
      description: "For time: how much longer, in seconds. null otherwise.",
    }),
    reason: z.string().nullable().openapi({
      description: "Why, in the agent's own words. null: it gave none.",
    }),
    status: z.enum(ACCESS_REQUEST_STATUSES).openapi({
      description:
        "pending: nobody answered yet. allowed or denied: a person answered. expired: nobody did in time, or the session ended first.",
    }),
    url: z.string().openapi({
      description:
        "The dashboard page where a person answers. Show it to your person.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    expiresAt: z.string().openapi({
      description: "ISO 8601. Unanswered by then, the request is expired.",
    }),
    decidedAt: z.string().nullable().openapi({
      description: "ISO 8601. When a person answered. null: not yet.",
    }),
  })
  .openapi("AccessRequest");

const reasonField = z.string().trim().min(1).max(500).optional().openapi({
  description: "Why you ask, for the person who answers. At most 500.",
});

export const askAccessBodySchema = z
  .object({
    service: z.string().trim().min(1).max(255).optional().openapi({
      description:
        "What you ask for: the id of a service of your vault, an app's id (github), or a host with no scheme and no path (api.example.com). An app's id names the vault's service of that app when it has exactly one you lack. With none or several, and for a host, the request holds your word in wanted, and your person adds or picks the service when they allow it. Send this or moreSeconds.",
    }),
    moreSeconds: z
      .number()
      .int()
      .min(60)
      .max(MAX_SESSION_SECONDS)
      .optional()
      .openapi({
        description:
          "How much longer you ask to run, in seconds. Send this or service.",
        example: 3600,
      }),
    reason: reasonField,
  })
  .strict()
  .superRefine((body, ctx) => {
    if ((body.service === undefined) === (body.moreSeconds === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["service"],
        message: "Send exactly one of service and moreSeconds.",
      });
    }
  })
  .openapi("AskAccess");

export const answerAccessBodySchema = z
  .object({
    decision: z.enum(["allow", "deny"]).openapi({
      description:
        "allow: a service request adds the service to the session, and a time request moves the session's end forward by moreSeconds, never past 90 days from now. deny: nothing changes.",
    }),
    serviceId: z.string().min(1).max(64).optional().openapi({
      description:
        "With allow, for a request that names what the vault lacked (wanted): the service you added for it. Not taken otherwise.",
    }),
  })
  .strict()
  .openapi("AnswerAccess");

export const accessRequestQuerySchema = pageQuerySchema.extend({
  vault: z.string().min(1).max(64).optional().openapi({
    description:
      "Only requests on this vault. A vault of yours that you cannot use answers 403, and one that is not in this organization 404.",
  }),
  session: z.string().min(1).max(64).optional().openapi({
    description:
      "Only what this agent session asked for. A session that is not on a vault you can use gives an empty list.",
  }),
  status: z.enum(ACCESS_REQUEST_STATUSES).optional().openapi({
    description:
      "Only requests in this state. pending: the ones that wait for an answer. Unset: every state.",
  }),
});

const requestJson = (description: string) => ({
  description,
  content: { "application/json": { schema: accessRequestSchema } },
});

export const askAccessRoute = v2Route({
  method: "post",
  path: "/access-requests",
  auth: "agentSession",
  summary: "Ask for a service or for more time, as an agent session",
  description:
    "Called with the session's own token. Asks a person who can use the vault for one more service, or for more time. Show url to your person, then read the request until it is answered. Asking again for the same thing while it is pending answers the first request with 200, and nothing new is made: the same service, app or host, or the same moreSeconds. At most 10 of your requests may wait at a time.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: askAccessBodySchema } },
    },
  },
  responses: {
    200: requestJson("The request you already have for this, still pending."),
    201: requestJson("The new request."),
    409: errorJson("You already have this service."),
    429: errorJson(
      "10 of your requests wait for an answer already. Retry-After is the seconds until the oldest runs out.",
    ),
  },
});

export const getAccessRequestRoute = v2Route({
  method: "get",
  path: "/access-requests/{id}",
  auth: "agentSessionOrUser",
  authOptions: READ_AUTH,
  summary: "Read an access request",
  description:
    "For the session that asked, with its own token, or for a person who can use the vault. Leave a few seconds between two reads.",
  request: { params: idParams("The request's id.") },
  responses: {
    200: requestJson("The request."),
    404: errorJson("No such request that you can read."),
  },
});

export const listAccessRequestsRoute = v2Route({
  method: "get",
  path: "/access-requests",
  auth: "user",
  authOptions: READ_AUTH,
  summary: "List access requests",
  description:
    "What agent sessions asked for on the vaults you can use, newest first, answered or not. With status=pending: what still waits for an answer. A vault named in ?vault= is fenced: 403 for one of your organization that you cannot use, 404 for any other. A filter by a session you cannot see gives an empty page.",
  request: { query: accessRequestQuerySchema },
  responses: {
    200: {
      description: "One page of requests.",
      content: {
        "application/json": { schema: pageSchema(accessRequestSchema) },
      },
    },
    403: errorJson("You cannot use the vault in ?vault=."),
    404: errorJson("No such vault in this organization."),
  },
});

export const answerAccessRequestRoute = v2Route({
  method: "patch",
  path: "/access-requests/{id}",
  auth: "user",
  authOptions: ANSWER_AUTH,
  summary: "Allow or deny an access request",
  description:
    "For a person who can use the vault, or a key with approve. Once: a request that was answered or expired is 409. One case is not: the same decision sent again by the same person (a call whose answer was lost) is 200 with the request as it is, and nothing is decided twice. Another decision, or another person, is 409. A request of a session that is paused (what started it cannot use the vault now) stays pending and can be allowed: the service is added or the end is moved, and the session reaches nothing until it works again.",
  request: {
    params: idParams("The request's id."),
    body: {
      required: true,
      content: { "application/json": { schema: answerAccessBodySchema } },
    },
  },
  responses: {
    200: requestJson("The request as it is now."),
    404: errorJson(
      "No such request on a vault you can use, or serviceId is not a service of that vault.",
    ),
    409: errorJson(
      "The request is not pending any more (answered by another decision or another person, or expired), or its session is over.",
    ),
  },
});

/** A request as the API answers it. */
export type AccessRequest = z.infer<typeof accessRequestSchema>;

const toWire = (request: AccessRequestView): AccessRequest => ({
  ...request,
  createdAt: request.createdAt.toISOString(),
  expiresAt: request.expiresAt.toISOString(),
  decidedAt: request.decidedAt?.toISOString() ?? null,
});

/** The session that called, on a route a person may call too. */
const sessionOf = (c: Context<ApiEnv>): AgentSessionPrincipal | undefined =>
  c.get("agentSession");

/** Mounts `/access-requests` on the `/v2` app. */
export const registerAccessRequestRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(askAccessRoute, async (c) => {
    // Who is asking comes from the token alone. The body names what is
    // asked for and nothing else.
    const result = await askForAccess(
      c.get("agentSession"),
      c.req.valid("json"),
    );
    if (result.kind === "too_many") {
      c.header("Retry-After", String(result.retryAfterSeconds));
      return errorResponse(
        c,
        "rate_limited",
        "Too many requests are waiting for an answer. Wait for your person to answer one.",
      );
    }
    return c.json(toWire(result.request), result.created ? 201 : 200);
  });

  app.openapi(listAccessRequestsRoute, async (c) => {
    const auth = c.get("auth");
    const query = c.req.valid("query");
    const scope = {
      list: "access-requests",
      organizationId: auth.organizationId,
      filters: {
        vault: query.vault,
        session: query.session,
        status: query.status,
      },
    };
    const rows = await listAccessRequests(
      auth,
      {
        vaultId: query.vault,
        sessionId: query.session,
        status: query.status,
      },
      pageArgs(query, scope),
    );
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(getAccessRequestRoute, async (c) => {
    const { id } = c.req.valid("param");
    // A session reads its own requests. Every other caller is a person.
    const session = sessionOf(c);
    const request = session
      ? await getOwnAccessRequest(session, id)
      : await getAccessRequest(c.get("auth"), id);
    return c.json(toWire(request), 200);
  });

  app.openapi(answerAccessRequestRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const request = await answerAccessRequest(c.get("auth"), id, body);
    return c.json(toWire(request), 200);
  });
};
