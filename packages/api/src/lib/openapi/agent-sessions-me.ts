import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { SERVICE_KINDS, appCheckCall } from "../../services/service-service";
import { askedServiceOf } from "../../services/agent-signup-service";
import { TOOL_CLASSES } from "../../services/permission-service";
import {
  endOwnAgentSession,
  getAgentSessionSelf,
  listAgentSessionServices,
} from "../../services/agent-session-self-service";
import type { SessionOwnService } from "../../services/agent-session-self-service";
import { listAgentSessionHeldCalls } from "../../services/agent-session-held-calls";
import { GatewayUnavailableError } from "../../services/vault-approvals-service";
import { approvePageUrl } from "../dashboard-url";
import { CHECK_DECISIONS, checkWithGateway } from "../gateway-check";
import { decodeCursor, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, errorResponse } from "./errors";
import { v2Route } from "./route";
import { sessionGatewaySchema } from "./agent-sessions";

/**
 * `/v2/agent-sessions/me`: what an agent session reads about itself, with
 * its own token. Who it is, the services it may use with what each allows,
 * what would happen to one call, which of its calls wait for a person, and
 * ending itself. No call takes a vault
 * or a session from the request: both come from the token. Never a value.
 *
 * `approveUrl` is the page where a person answers the calls the gateway
 * holds for the session: a page of its own, with no dashboard around it.
 * It is built from the token's vault and session on the dashboard's own
 * address, holds no credential, and answers nothing about what waits: only
 * a signed-in person who can use the vault sees that page.
 */

/** How a service stands for the session that reads it. */
export const SESSION_SERVICE_STATES = [
  "working",
  "needs_reconnecting",
] as const;

export const agentSessionSelfSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    vault: z.object({ id: z.string(), name: z.string() }).openapi({
      description: "The one vault this session draws from.",
    }),
    expiresAt: z.string().nullable().openapi({
      description:
        "ISO 8601. When this session stops by itself. null: it runs until someone ends it.",
    }),
    gateway: sessionGatewaySchema,
    approveUrl: z.string().openapi({
      description:
        "The page where a person approves or denies a call of yours that the gateway holds. Show it to your person unchanged. It holds no credential and opens only for a signed-in person who can use the vault.",
    }),
  })
  .openapi("AgentSessionSelf");

export const agentSessionOwnServiceSchema = z
  .object({
    id: z.string(),
    kind: z.enum(SERVICE_KINDS),
    name: z.string(),
    app: z.string().nullable().openapi({
      description:
        "The app or LLM provider, for example github or anthropic. null for a plain API key.",
    }),
    hosts: z.array(z.string()).openapi({
      description: "The hosts the gateway uses this service for.",
    }),
    allows: z.array(z.enum(TOOL_CLASSES)).openapi({
      description:
        "What you may do with the service: read, write, both, or nothing (empty).",
    }),
    needsApproval: z.boolean().openapi({
      description:
        "Some of what it allows waits for a person to approve the call.",
    }),
    state: z.enum(SESSION_SERVICE_STATES).openapi({
      description:
        "working, or needs_reconnecting: a person must sign in to the app again, or connect it again.",
    }),
    example: z.string().nullable().openapi({
      description:
        "A ready call through the gateway, with your token named by its variable. null when the service names no single host.",
    }),
  })
  .openapi("AgentSessionOwnService");

export const getAgentSessionSelfRoute = v2Route({
  method: "get",
  path: "/agent-sessions/me",
  auth: "agentSession",
  summary: "Read who you are, as an agent session",
  description:
    "The calling session: its name, its one vault, when it ends and where it sends its calls. Called with the session's own token only.",
  responses: {
    200: {
      description: "You.",
      content: { "application/json": { schema: agentSessionSelfSchema } },
    },
  },
});

export const listAgentSessionServicesRoute = v2Route({
  method: "get",
  path: "/agent-sessions/me/services",
  auth: "agentSession",
  summary: "List what you can use, as an agent session",
  description:
    "The services the calling session was given, newest first, with what each allows. A service of the vault that the session was not given is not listed: the session cannot add it, whoever can manage the session can. A paired secret manager the session was given is not a service and is not listed here. Never a value, and nothing derived from one.",
  request: { query: pageQuerySchema },
  responses: {
    200: {
      description: "One page of services.",
      content: {
        "application/json": {
          schema: pageSchema(agentSessionOwnServiceSchema),
        },
      },
    },
  },
});

const agentSessionCheckCallSchema = z
  .object({
    method: z
      .string()
      .regex(/^[A-Za-z]{1,16}$/, "Use an HTTP method, for example GET.")
      .openapi({ description: "The HTTP method of the call you plan." }),
    url: z
      .string()
      .max(8192)
      // Case-insensitive by hand: an OpenAPI pattern cannot carry a flag
      // (see `pattern-flags.ts`).
      .regex(
        /^[hH][tT][tT][pP][sS]?:\/\/[^\s/?#]+/,
        "Use a full http or https address.",
      )
      .openapi({ description: "The full address of the call you plan." }),
    serviceId: z.string().min(1).max(64).optional().openapi({
      description:
        "The service the call would name with its x-onecli-service-id header. Where more than one of your services could serve the call, the check uses this one. Leave it out for a call that names none.",
    }),
  })
  .openapi("AgentSessionCheckCall");

const agentSessionCheckServiceSchema = z
  .object({
    // The shape of a name a sign-up asks for (`signups.ts`).
    service: z.string().trim().toLowerCase().min(1).max(253).openapi({
      description:
        "An app id of the catalogue (gmail) or a host (api.stripe.com), instead of a call. The check asks about a call of that app's own, or about https://<host>/. Never a display name.",
      example: "gmail",
    }),
  })
  .strict()
  .openapi("AgentSessionCheckService");

export const agentSessionCheckBodySchema = z
  .union([agentSessionCheckCallSchema, agentSessionCheckServiceSchema])
  .openapi("AgentSessionCheckRequest", {
    description:
      "A call you plan ({ method, url, serviceId? }), or a service you need ({ service }).",
  });

export const agentSessionCheckSchema = z
  .object({
    decision: z.enum(CHECK_DECISIONS).openapi({
      description:
        "allowed: it would be sent with your service. blocked: it would be refused, by a rule, by no rule allowing it, by a usage limit, because the app is not available to your vault, or because it is plain http and would carry a credential. reason says which. needs_approval: a person must approve it first. no_service: it would be sent with no credential, and code says why when the vault has a service for it (see code). With no code, the vault has nothing for it. destination_refused: the gateway does not send there.",
    }),
    service: z.object({ id: z.string() }).nullable().openapi({
      description:
        "The service the call would use, by its id. With a code of not_in_session, permission_not_set or permission_never: the service that code is about. null: none.",
    }),
    rule: z
      .object({
        id: z.string().nullable().openapi({
          description: "null for a rule set above your vault.",
        }),
        name: z.string(),
      })
      .nullable()
      .openapi({
        description:
          "The rule that decided. null: no rule did, or the rule is set above your vault and does not block.",
      }),
    reason: z.string().openapi({
      description:
        "The decision in words, with what it could not take into account.",
    }),
    code: z.string().nullable().openapi({
      description:
        "The error code the call itself would be answered with, when there is one. Three come with no_service, and service names the one they are about. not_in_session: the vault has the service and this session was not given it. Only a person can add it to the session, and then the same call works. permission_not_set: this session has the service, but what agents may do with it is not set on the vault. permission_never: this session has the service, and the vault is set to never give it to agents. For those two, only a person can change the permission, and then the same call works. A blocked call may carry a usage limit's code, or service_not_found when serviceId names none of your services for the call. null: none.",
    }),
    url: z.string().nullable().openapi({
      description:
        "The link a person opens to fix it: add the app or a key to the vault, add the service to this session, set its permission, or review the rule that blocks. The same link the call's own error carries. Show it to your person as it is. null: nothing is for a person to fix. With needs_approval, approveUrl is where a person answers.",
    }),
    app: z.object({ id: z.string(), name: z.string() }).nullable().openapi({
      description: "The app the call is for. null: no app is known for it.",
    }),
    approveUrl: z.string().nullable().openapi({
      description:
        "With needs_approval: the page where a person approves or denies the call once you make it, the same address as approveUrl on GET /v2/agent-sessions/me. null for every other decision.",
    }),
  })
  .openapi("AgentSessionCheck");

export const agentSessionCheckUnknownSchema = z
  .object({
    decision: z.literal("unknown"),
    reason: z.string(),
  })
  .openapi("AgentSessionCheckUnknown");

export const checkAgentSessionCallRoute = v2Route({
  method: "post",
  path: "/agent-sessions/me/check",
  auth: "agentSession",
  // The answer is only true when it is asked: a stored one is never replayed.
  idempotency: "refuse",
  summary: "Ask what would happen to a call, as an agent session",
  description:
    "What the gateway would decide for one call of yours, with nothing sent. It is advice: the call itself is decided again when you make it. It reads no credential, counts against no rate limit of your rules and no usage, and cannot see the call's body.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: agentSessionCheckBodySchema } },
    },
  },
  responses: {
    200: {
      description: "What would happen.",
      content: { "application/json": { schema: agentSessionCheckSchema } },
    },
    429: errorJson("Too many checks. Wait for Retry-After seconds."),
    503: {
      description: "The gateway could not decide. Never read this as allowed.",
      content: {
        "application/json": { schema: agentSessionCheckUnknownSchema },
      },
    },
  },
});

const agentSessionHeldCallSchema = z
  .object({
    id: z.string(),
    method: z.string(),
    host: z.string(),
    path: z.string().openapi({
      description: "The path you asked for, as you sent it.",
    }),
    createdAt: z.string().nullable().openapi({
      description: "ISO 8601. When the gateway held the call.",
    }),
    expiresAt: z.string().nullable().openapi({
      description: "ISO 8601. After this the call is refused unanswered.",
    }),
  })
  .openapi("AgentSessionHeldCall");

const agentSessionHeldCallListSchema = z
  .object({
    data: z.array(agentSessionHeldCallSchema),
    nextCursor: z.null().openapi({
      description: "Always null: the waiting calls come in one page.",
    }),
    approveUrl: z.string().openapi({
      description:
        "The page where a person approves or denies these calls, the same address as approveUrl on GET /v2/agent-sessions/me. Always there, also when nothing waits.",
    }),
  })
  .openapi("AgentSessionHeldCallList");

export const listAgentSessionHeldCallsRoute = v2Route({
  method: "get",
  path: "/agent-sessions/me/approvals",
  auth: "agentSession",
  summary: "List your calls that wait for approval, as an agent session",
  description:
    "The calls of the calling session that the gateway holds right now for a person's answer, newest first. Only your own calls, and of each only its method, host and path and when it was held and runs out. A call nobody can answer any more is not listed. It answers nothing: a person approves or denies on the page at approveUrl.",
  responses: {
    200: {
      description: "Your waiting calls.",
      content: {
        "application/json": { schema: agentSessionHeldCallListSchema },
      },
    },
    404: errorJson(
      "The session stopped between the check of its token and this read. It is over: do not ask again.",
    ),
    409: errorJson(
      "A machine started this agent session. The gateway is asked in a person's name, and here there is none.",
    ),
    503: errorJson(
      "The gateway did not answer. Try again. Never read this as nothing waiting.",
    ),
  },
});

export const endAgentSessionSelfRoute = v2Route({
  method: "delete",
  path: "/agent-sessions/me",
  auth: "agentSession",
  summary: "End yourself, as an agent session",
  description:
    "Ends the calling session. Its token stops working at once, also for this call's next try: a 401 after it means it is over.",
  responses: {
    204: { description: "Ended." },
  },
});

/**
 * The call a check by service asks about: a call of the app's own catalogue
 * (`appCheckCall`), so the gateway decides it as a real call to the app, or
 * `https://<host>/` for a host. Null for a name that is neither, or an app
 * with no catalogue.
 */
const callForService = (
  name: string,
): { method: string; url: string; serviceId?: undefined } | null => {
  const asked = askedServiceOf(name);
  if (!asked) return null;
  if (asked.kind === "host") {
    return { method: "GET", url: `https://${asked.name}/` };
  }
  return appCheckCall(asked.name);
};

const toWire = (service: SessionOwnService) => ({
  id: service.id,
  kind: service.kind,
  name: service.name,
  app: service.app,
  hosts: service.hosts,
  allows: service.allows,
  needsApproval: service.needsApproval,
  state: service.state,
  example: service.example,
});

/**
 * Mounts `/agent-sessions/me` on the `/v2` app. It must be mounted before
 * the routes of `/agent-sessions/{id}`: `me` is a fixed word here, never a
 * session's id.
 */
export const registerAgentSessionSelfRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(getAgentSessionSelfRoute, async (c) => {
    const self = await getAgentSessionSelf(c.get("agentSession"));
    return c.json(
      {
        id: self.id,
        name: self.name,
        vault: { id: self.vault.id, name: self.vault.name },
        expiresAt: self.expiresAt?.toISOString() ?? null,
        gateway: {
          address: self.gateway.address,
          scheme: self.gateway.scheme,
        },
        approveUrl: approvePageUrl(self.vault.id, self.id),
      },
      200,
    );
  });

  app.openapi(listAgentSessionServicesRoute, async (c) => {
    const session = c.get("agentSession");
    const query = c.req.valid("query");
    // The cursor is tied to this organization and this session, so one
    // made for another session's list is refused.
    const scope = {
      list: "agent_session_services",
      organizationId: session.organizationId,
      filters: { session: session.sessionId },
    };
    const after = query.cursor ? decodeCursor(query.cursor, scope) : null;
    const rows = await listAgentSessionServices(session, {
      after,
      take: query.limit + 1,
    });
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(checkAgentSessionCallRoute, async (c) => {
    // Who is asking comes from the token alone. The body names the call
    // and nothing else.
    const session = c.get("agentSession");
    const body = c.req.valid("json");
    const call = "service" in body ? callForService(body.service) : body;
    if (!call) {
      return errorResponse(
        c,
        "validation_failed",
        "The request is not valid.",
        [
          {
            field: "service",
            issue: "invalid",
            message: `"${"service" in body ? body.service : ""}" is no app of the catalogue and no host. Use an app id (gmail) or a host (api.stripe.com).`,
          },
        ],
      );
    }
    const result = await checkWithGateway({
      organizationId: session.organizationId,
      sessionId: session.sessionId,
      method: call.method.toUpperCase(),
      url: call.url,
      serviceId: call.serviceId,
    });
    if (result.kind === "invalid") {
      return errorResponse(
        c,
        "validation_failed",
        "The request is not valid.",
        [
          {
            field: "url",
            issue: "invalid",
            message: "Use a full http or https address.",
          },
        ],
      );
    }
    if (result.kind === "throttled") {
      c.header("Retry-After", String(result.retryAfterSeconds));
      return errorResponse(
        c,
        "rate_limited",
        "Too many checks. Try again shortly.",
      );
    }
    if (result.kind === "unknown") {
      return c.json({ decision: "unknown", reason: result.reason }, 503);
    }
    // Field by field: nothing else of the gateway's answer reaches an
    // agent, whatever it holds.
    return c.json(
      {
        decision: result.decision,
        service: result.serviceId === null ? null : { id: result.serviceId },
        rule: result.rule,
        reason: result.reason,
        code: result.code,
        url: result.url,
        app: result.app,
        // Only when the call would need a person's approval. The link is the
        // session's own, from the token: the call's address is not in it.
        approveUrl:
          result.decision === "needs_approval"
            ? approvePageUrl(session.vaultId, session.sessionId)
            : null,
      },
      200,
    );
  });

  app.openapi(listAgentSessionHeldCallsRoute, async (c) => {
    // The vault and the session come from the token alone.
    const session = c.get("agentSession");
    try {
      return c.json(
        {
          // The service answers exactly the schema's fields, nothing more.
          data: await listAgentSessionHeldCalls(session),
          nextCursor: null,
          approveUrl: approvePageUrl(session.vaultId, session.sessionId),
        },
        200,
      );
    } catch (err) {
      if (!(err instanceof GatewayUnavailableError)) throw err;
      return errorResponse(c, "unavailable", err.message);
    }
  });

  app.openapi(endAgentSessionSelfRoute, async (c) => {
    await endOwnAgentSession(c.get("agentSession"));
    return c.body(null, 204);
  });
};
