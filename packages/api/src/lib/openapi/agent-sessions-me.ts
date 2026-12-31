import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { SERVICE_KINDS } from "../../services/service-service";
import {
  checkSessionCall,
  checkSessionService,
} from "../../services/agent-session-check";
import { TOOL_CLASSES } from "../../services/permission-service";
import {
  endOwnAgentSession,
  getAgentSessionSelf,
  pageAgentSessionServices,
} from "../../services/agent-session-self-service";
import type { SessionOwnService } from "../../services/agent-session-self-service";
import {
  cancelAgentSessionCall,
  listAgentSessionHeldCalls,
  readAgentSessionCallOutcome,
} from "../../services/agent-session-held-calls";
import {
  APPROVAL_OUTCOME_STATES,
  OUTCOME_WAIT_MAX_SECONDS,
  PENDING_STATES,
} from "../../services/gateway-approvals";
import { GatewayUnavailableError } from "../../services/vault-approvals-service";
import { approvePageUrl } from "../dashboard-url";
import { loadPublishedCa } from "../gateway-ca";
import { CHECK_DECISIONS } from "../gateway-check";
import { logger } from "../logger";
import { pageQuerySchema, pageSchema } from "./cursor";
import { errorJson, errorResponse, idParams } from "./errors";
import { v2Route } from "./route";
import { sessionGatewaySchema } from "./agent-sessions";

/**
 * `/v2/agent-sessions/me`: what an agent session reads about itself, with
 * its own token. Who it is, the services it may use with what each allows,
 * what would happen to one call, which of its calls wait for a person, the
 * outcome of one, cancelling one, the certificates it trusts, and ending
 * itself. No call takes a vault or a session from the request: both come
 * from the token. Never a value.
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

export const agentSessionGatewayCaSchema = z
  .object({
    pem: z.string().openapi({
      description: "The certificates, PEM, one after the other.",
    }),
    fingerprint: z.string().openapi({
      description:
        "Names the list: sha256: and the hex SHA-256 of its certificates' DER bytes, in order.",
    }),
  })
  .openapi("AgentSessionGatewayCa");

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
    accounts: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          state: z.enum(SESSION_SERVICE_STATES),
        }),
      )
      .openapi({
        description:
          "Asked by app: the accounts of that app this session has, each by its address or the name a person gave it. allowed is about these accounts and no other: when your person means a different one, give them anotherUrl. With more than one, name the account in each call: its id in the x-onecli-service-id header. Empty for a call and for a host.",
      }),
    anotherUrl: z.string().nullable().openapi({
      description:
        "Asked by app: the link where a person adds one more account of it, whatever the decision. Show it to your person as it is. null for a call and for a host.",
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
      description: "ISO 8601. When the call was made.",
    }),
    expiresAt: z.string().nullable().openapi({
      description: "ISO 8601. After this the call is refused unanswered.",
    }),
    kept: z.boolean().openapi({
      description:
        "true: nothing waits on a connection. OneCLI kept the call and sends it itself when a person approves, unless commandOnly is true: then nothing of the call is kept and OneCLI will not send it. Collect its answer with GET /v2/agent-sessions/me/approvals/{id}. false: your open connection waits for the answer, and the call ends with that connection.",
    }),
    commandOnly: z.boolean().openapi({
      description:
        "true: OneCLI could not keep this call, and nothing waits for it, so OneCLI will not send it. Your person approves the whole command, or denies it. Once they approved, run the same command again.",
    }),
    hasCommand: z.boolean().openapi({
      description:
        "true: this call came from a command run with onecli exec, so your person can approve the whole command instead of the one call.",
    }),
    state: z.enum(PENDING_STATES).openapi({
      description:
        "waiting: a person has not answered yet. sending: it was approved and is on its way to the service.",
    }),
  })
  .openapi("AgentSessionHeldCall");

export const agentSessionHeldCallListSchema = z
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

/** The same three answers of every call about a session's own calls. */
const SESSION_STOPPED = errorJson(
  "The session stopped between the check of its token and this call. It is over: do not ask again.",
);
const GATEWAY_SILENT = errorJson(
  "The gateway did not answer. Try again. Never read this as nothing waiting.",
);

export const listAgentSessionHeldCallsRoute = v2Route({
  method: "get",
  path: "/agent-sessions/me/approvals",
  auth: "agentSession",
  summary: "List your calls that wait for approval, as an agent session",
  description:
    "The calls of the calling session that wait right now for a person's answer, newest first. Only your own calls, and of each only its method, host and path, when it was made and runs out, and how it stands. A call nobody can answer any more is not listed. It answers nothing: a person approves or denies on the page at approveUrl.",
  responses: {
    200: {
      description: "Your waiting calls.",
      content: {
        "application/json": { schema: agentSessionHeldCallListSchema },
      },
    },
    404: SESSION_STOPPED,
    503: GATEWAY_SILENT,
  },
});

const agentSessionCallAnswerSchema = z
  .object({
    status: z.number().int().openapi({ description: "The HTTP status." }),
    headers: z.record(z.string(), z.string()).openapi({
      description:
        "The answer's headers, their names in lower case. Several values of one header are joined with a comma and a space.",
    }),
    body: z.string().openapi({
      description:
        "The answer's body, as bodyEncoding says. Empty when bodyKept is false.",
    }),
    bodyEncoding: z.enum(["utf8", "base64"]),
    bodyKept: z.boolean().openapi({
      description:
        "false: the answer's body was not kept. Either it was larger than 1 MiB, and its status and headers were kept. Or the organization's kept calls already held as much as they may, and only its status was kept.",
    }),
  })
  .openapi("AgentSessionCallAnswer");

export const agentSessionCallOutcomeSchema = z
  .object({
    id: z.string(),
    state: z.enum(APPROVAL_OUTCOME_STATES).openapi({
      description:
        "waiting: a person has not answered yet. sending: approved and on its way. answered: answer holds what came back. denied: a person refused it. expired: nobody answered in time. cancelled: you cancelled it. command_approved: your person approved the whole command, and nothing was sent. Run the command again. unknown: it was approved and sent and no answer came back, so it may have run. Check before you send it again.",
    }),
    method: z.string(),
    host: z.string(),
    path: z.string().openapi({
      description: "The path you asked for, as you sent it.",
    }),
    createdAt: z.string().openapi({
      description: "ISO 8601. When the call was made.",
    }),
    expiresAt: z.string().openapi({
      description:
        "ISO 8601. While waiting or sending: when it can no longer be approved. Otherwise: when this record is dropped.",
    }),
    approveUrl: z.string().openapi({
      description:
        "The page where a person approves or denies the call, the same address as approveUrl on GET /v2/agent-sessions/me.",
    }),
    answer: agentSessionCallAnswerSchema.nullable().openapi({
      description:
        "Set only when state is answered: the service's answer to your call, or OneCLI's own refusal when the call was refused as it was sent. null otherwise.",
    }),
    readAgain: z.boolean().openapi({
      description:
        "true: the call was a GET or HEAD that its service answered with a status under 400, and the answer's body was kept. The same call sent again gets this same answer every time until expiresAt, and no person is asked. It is a new call instead once your session has another service for it than the one that was answered, or a person has reconnected that service or replaced its key. DELETE on this call drops the answer, and the same call sent again is then a new call. false for every other state and answer.",
    }),
  })
  .openapi("AgentSessionCallOutcome");

const NO_SUCH_CALL = errorJson(
  "No such call of this session: it never was, it is another session's, or its record ran out. Also when the session stopped since its token was checked.",
);

export const getAgentSessionCallOutcomeRoute = v2Route({
  method: "get",
  path: "/agent-sessions/me/approvals/{id}",
  auth: "agentSession",
  summary: "Read one of your calls and its outcome, as an agent session",
  description:
    "One call of the calling session that needed a person's answer, with how it stands and, once it was approved and sent, the answer that came back. With ?wait= the request is held open while the call waits or is being sent, and answers as soon as that changes. Reading a call that ended tells its outcome once: the same call sent again is then a new call, which asks a person again. The exception is an answer with readAgain true: the same call sent again keeps getting that answer until expiresAt, however often it is read here, while your session has the same service for it. A call you cancelled has nothing to tell, so the same call sent again is a new call either way. So is a call that ended as command_approved: run its command again with onecli exec, and that run's calls to the same service go through without asking, for 15 minutes at most from the approval. Approved on a read, it covers reads only: the first change asks again. Reading by id again before expiresAt answers the same thing. Nothing is ever sent by this read.",
  request: {
    params: idParams("The call's approval id."),
    query: z.object({
      wait: z.coerce
        .number()
        .int()
        .min(0)
        .max(OUTCOME_WAIT_MAX_SECONDS)
        .default(0)
        .openapi({
          description:
            "Seconds to hold this request open while the state is waiting or sending.",
        }),
    }),
  },
  responses: {
    200: {
      description: "The call and its outcome.",
      content: {
        "application/json": { schema: agentSessionCallOutcomeSchema },
      },
    },
    404: NO_SUCH_CALL,
    503: GATEWAY_SILENT,
  },
});

export const cancelAgentSessionCallRoute = v2Route({
  method: "delete",
  path: "/agent-sessions/me/approvals/{id}",
  auth: "agentSession",
  summary:
    "Cancel one of your waiting calls, or drop a kept answer, as an agent session",
  description:
    "Cancels a call of the calling session that OneCLI kept and that still waits for a person: nothing is sent. Or drops the kept answer of a read that is read again (readAgain true): the same call sent again is then a new call and asks a person again, and this call still reads by id until expiresAt. Doing either a second time succeeds again. Any other call that ended answers 409.",
  request: { params: idParams("The call's approval id.") },
  responses: {
    204: {
      description:
        "Cancelled, or its kept answer was dropped, or either was done before.",
    },
    404: NO_SUCH_CALL,
    409: errorJson(
      "The call is being sent, or it settled another way: denied, expired, command_approved, unknown, or answered with readAgain false.",
    ),
    503: errorJson(
      "The gateway did not answer, or could not save this: nothing was cancelled and no answer was dropped. Try again.",
    ),
  },
});

export const getAgentSessionGatewayCaRoute = v2Route({
  method: "get",
  path: "/agent-sessions/me/gateway-ca",
  auth: "agentSession",
  summary: "Read the certificates you trust, as an agent session",
  description:
    "The gateway's own certificates, for a session that already holds an older copy. The list changes when the gateway's certificate authority does: replace what you hold with it, never add to it. A session with no certificates yet reads GET /v1/gateway/ca, which needs no token.",
  request: {
    query: z.object({
      held: z
        .string()
        .regex(/^sha256:[0-9a-f]{64}$/)
        .optional()
        .openapi({
          description:
            "The fingerprint of the list you hold now, so we know when no session needs an older one.",
        }),
    }),
  },
  responses: {
    200: {
      description: "The certificates to trust.",
      content: { "application/json": { schema: agentSessionGatewayCaSchema } },
    },
    503: errorJson(
      "The gateway has no certificate yet. Keep the list you hold and try again later.",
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
    const page = await pageAgentSessionServices(
      c.get("agentSession"),
      c.req.valid("query"),
    );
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
    const result =
      "service" in body
        ? await checkSessionService(session, body.service)
        : await checkSessionCall(session, body);
    if (!result) {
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
    return c.json(result.check, 200);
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

  app.openapi(getAgentSessionCallOutcomeRoute, async (c) => {
    // The vault and the session come from the token alone: the id names a
    // call, and only one of this session's is ever answered.
    const session = c.get("agentSession");
    const { id } = c.req.valid("param");
    const { wait } = c.req.valid("query");
    try {
      const call = await readAgentSessionCallOutcome(session, id, wait);
      // Field by field: nothing else of the gateway's answer reaches an
      // agent, whatever it holds.
      return c.json(
        {
          id: call.id,
          state: call.state,
          method: call.method,
          host: call.host,
          path: call.path,
          createdAt: call.createdAt,
          expiresAt: call.expiresAt,
          approveUrl: approvePageUrl(session.vaultId, session.sessionId),
          answer:
            call.state === "answered" && call.answer
              ? {
                  status: call.answer.status,
                  headers: call.answer.headers,
                  body: call.answer.body,
                  bodyEncoding: call.answer.bodyEncoding,
                  bodyKept: call.answer.bodyKept,
                }
              : null,
          readAgain: call.readAgain,
        },
        200,
      );
    } catch (err) {
      if (!(err instanceof GatewayUnavailableError)) throw err;
      return errorResponse(c, "unavailable", err.message);
    }
  });

  app.openapi(cancelAgentSessionCallRoute, async (c) => {
    const { id } = c.req.valid("param");
    try {
      await cancelAgentSessionCall(c.get("agentSession"), id);
      return c.body(null, 204);
    } catch (err) {
      if (!(err instanceof GatewayUnavailableError)) throw err;
      return errorResponse(c, "unavailable", err.message);
    }
  });

  app.openapi(getAgentSessionGatewayCaRoute, (c) => {
    const ca = loadPublishedCa();
    if (!ca) {
      return errorResponse(
        c,
        "unavailable",
        "The gateway has no certificate yet. Try again later.",
      );
    }
    // The count of sessions that still hold an older list is read from this.
    const { held } = c.req.valid("query");
    logger.info(
      {
        metric: "session_gateway_ca",
        sessionId: c.get("agentSession").sessionId,
        held,
        current: held === ca.fingerprint,
      },
      "a session read the gateway's certificates",
    );
    return c.json(ca, 200);
  });

  app.openapi(endAgentSessionSelfRoute, async (c) => {
    await endOwnAgentSession(c.get("agentSession"));
    return c.body(null, 204);
  });
};
