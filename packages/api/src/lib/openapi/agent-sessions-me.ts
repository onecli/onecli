import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { SERVICE_KINDS } from "../../services/service-service";
import { TOOL_CLASSES } from "../../services/permission-service";
import {
  endOwnAgentSession,
  getAgentSessionSelf,
  listAgentSessionServices,
} from "../../services/agent-session-self-service";
import type { SessionOwnService } from "../../services/agent-session-self-service";
import { CHECK_DECISIONS, checkWithGateway } from "../gateway-check";
import { decodeCursor, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, errorResponse } from "./errors";
import { v2Route } from "./route";
import { sessionGatewaySchema } from "./agent-sessions";

/**
 * `/v2/agent-sessions/me`: what an agent session reads about itself, with
 * its own token. Who it is, the services it may use with what each allows,
 * what would happen to one call, and ending itself. No call takes a vault
 * or a session from the request: both come from the token. Never a value.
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
    "The services the calling session was given, newest first, with what each allows. A service of the vault that the session was not given is not listed: only a person can add it to the session. A paired password manager the session was given is not a service and is not listed here. Never a value, and nothing derived from one.",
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

export const agentSessionCheckBodySchema = z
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
  })
  .openapi("AgentSessionCheckRequest");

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
        "The error code the call itself would be answered with, when there is one. Three come with no_service, and service names the one they are about. not_in_session: the vault has the service and this session was not given it. Only a person can add it to the session, and then the same call works. permission_not_set: this session has the service, but what agents may do with it is not set on the vault. permission_never: this session has the service, and the vault is set to never give it to agents. For those two, only a person can change the permission, and then the same call works. A blocked call may carry a usage limit's code. null: none.",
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
    const result = await checkWithGateway({
      organizationId: session.organizationId,
      sessionId: session.sessionId,
      method: body.method.toUpperCase(),
      url: body.url,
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
      },
      200,
    );
  });

  app.openapi(endAgentSessionSelfRoute, async (c) => {
    await endOwnAgentSession(c.get("agentSession"));
    return c.body(null, 204);
  });
};
