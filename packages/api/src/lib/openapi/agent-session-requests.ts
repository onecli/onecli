import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import type { ApiEnv } from "../../types";
import {
  NOT_STARTED_REASONS,
  approveSessionRequest,
  denySessionRequest,
  pollSessionRequest,
  startSessionRequest,
  verifySessionRequestCode,
} from "../../services/agent-session-request-service";
import type {
  CodeResult,
  RequestPerson,
  SessionRequestView,
} from "../../services/agent-session-request-service";
import { getAgentSession } from "../../services/agent-session-service";
import type { AuthContext } from "../../providers/types";
import { getAgentSessionRequestThrottle } from "../../providers/agent-session-request-throttle";
import { agentGateway } from "../agent-gateway";
import { isForeignOrigin } from "../better-auth";
import { clientAddress } from "../client-address";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import { appOrigin } from "../public-origins";
import { errorJson, errorResponse, idParams } from "./errors";
import { v2Route } from "./route";
import {
  agentSessionSchema,
  atMostOneEnd,
  endOf,
  sessionGatewaySchema,
  sessionServicesShape,
  sessionLabelSchema,
  sessionNameSchema,
  toAgentSessionWire,
} from "./agent-sessions";

/**
 * `/v2/agent-session-requests`: an agent with no token asks a person to
 * start a session for it, and a signed-in person says yes or no.
 *
 * The first two calls take no credential: the agent has none yet. It
 * proves itself on the second with the poll token the first one gave it.
 * The other three are for a person at the dashboard, signed in: no key
 * reaches them. The code reaches this API in a body, never in a path or a
 * query, so it is in no access log here. The link the agent shows
 * (`verificationUrl`) carries it to the dashboard's page.
 *
 * The link is the code, so anyone can start a request and send a person the
 * link (RFC 8628, 5.4). What stands against that: the page shows the code
 * and asks the person to compare it with the one their own agent printed
 * (RFC 8628, 3.3.1), so an agent shows the code beside the link. The name,
 * kind and runtime are the asker's own words and are shown as such. And the
 * person chooses the vault and the services: nothing is chosen for them.
 */

/** A signed-in person only, with no vault named in a header. */
const PERSON_AUTH = { requireWorkspace: false, keys: false } as const;

const WRONG_CODE_MESSAGE =
  "That code is not right, or it has expired. Check it and try again.";
const LOCKED_MESSAGE = "Too many wrong codes. Wait 15 minutes, then try again.";

export const startSessionRequestBodySchema = z
  .object({
    name: sessionNameSchema.optional().openapi({
      description:
        "The name you ask for, 1 to 64 characters, with no control or invisible characters and no line break. Your person sees it as your own words and may change it. Unset: the server picks one.",
    }),
    runtime: sessionLabelSchema.optional().openapi({
      description:
        "What you run on, for example docker or macos. A label your person sees.",
      example: "docker",
    }),
    kind: sessionLabelSchema.optional().openapi({
      description:
        "Which agent you are: a short lowercase label such as claude, codex or cursor. It never decides access.",
      example: "claude",
    }),
  })
  .strict()
  .openapi("StartAgentSessionRequest");

export const startedSessionRequestSchema = z
  .object({
    id: z.string(),
    userCode: z.string().openapi({
      description:
        "Always show this to your person, next to verificationUrl. The page at the link shows a code: your person goes on only when it is this one. 8 letters in two groups of four.",
      example: "KTRM-DQWX",
    }),
    verificationUrl: z.string().openapi({
      description:
        "Where your person signs in. The link carries the code, so the page shows it for your person to compare with userCode as you printed it. Show both: a person who was sent a link by somebody else then sees a code that is not on their own screen.",
    }),
    pollToken: z.string().openapi({
      description:
        "Yours alone: send it when you poll. Shown here once. Never show it to anyone.",
    }),
    expiresAt: z.string().openapi({
      description: "ISO 8601. The request ends then, approved or not.",
    }),
    interval: z.number().int().openapi({
      description: "Seconds to leave between two polls.",
    }),
  })
  .openapi("StartedAgentSessionRequest");

export const pollSessionRequestBodySchema = z
  .object({
    pollToken: z.string().min(1).max(200),
  })
  .strict()
  .openapi("PollAgentSessionRequest");

// Its own object, not the start answer by reference: the OpenAPI file then
// names this schema as the place of `token`, and the check on where a
// secret may appear can allow it by that exact place.
export const collectedSessionRequestSchema = z
  .object({
    ...agentSessionSchema.shape,
    token: z.string().openapi({
      description:
        "The session's token (oc_agent_...). Shown here once. Store it now: it cannot be read again.",
      example: "oc_agent_exampleexampl_example",
    }),
    gateway: sessionGatewaySchema,
  })
  .openapi("CollectedAgentSessionRequest");

const userCodeSchema = z.string().trim().min(1).max(32).openapi({
  description: "The code the agent showed, with or without its dash.",
  example: "KTRM-DQWX",
});

export const verifySessionRequestBodySchema = z
  .object({ userCode: userCodeSchema })
  .strict()
  .openapi("VerifyAgentSessionRequest");

export const approveSessionRequestBodySchema = z
  .object({
    userCode: userCodeSchema,
    vaultId: z.string().min(1).max(64).openapi({
      description: "The vault to start the session on. One you can use.",
    }),
    ...sessionServicesShape,
    name: sessionNameSchema.optional().openapi({
      description:
        "1 to 64 characters. Unset: the name the agent asked for, else the server picks one.",
    }),
  })
  .strict()
  .superRefine(atMostOneEnd)
  .openapi("ApproveAgentSessionRequest", {
    description:
      "Send at most one of expiresIn, expiresAt and noExpiry. None: the session runs for 1 hour.",
  });

export const sessionRequestSchema = z
  .object({
    id: z.string(),
    name: z.string().nullable().openapi({
      description:
        "The name the agent asked for, in its own words: nothing checked it. null: it asked for none.",
    }),
    runtime: z.string().nullable().openapi({
      description:
        "What the agent says it runs on, in its own words. null: it did not say.",
    }),
    kind: z.string().nullable().openapi({
      description:
        "Which agent it says it is, in its own words. null: it did not say.",
    }),
    expiresAt: z.string().openapi({ description: "ISO 8601." }),
  })
  .openapi("AgentSessionRequest");

/** What the person is shown of a request before they decide. */
export type AgentSessionRequest = z.infer<typeof sessionRequestSchema>;

const requestJson = (description: string) => ({
  description,
  content: { "application/json": { schema: sessionRequestSchema } },
});

const NO_PEPPER = errorJson(
  "This server cannot make a token: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
);

export const startSessionRequestRoute = v2Route({
  method: "post",
  path: "/agent-session-requests",
  auth: "none",
  // The answer holds a token, shown once.
  idempotency: "refuse",
  summary: "Ask a person to start an agent session",
  description:
    "For an agent with no token. Returns a code to show your person and a poll token to keep. Your person signs in at verificationUrl, checks that the page shows this code (or types it, if they opened the page without the link), picks the vault, the services and the end, and approves. Then poll. At most 60 an hour from one address.",
  request: {
    body: {
      required: true,
      content: {
        "application/json": { schema: startSessionRequestBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "The request, with its code and poll token shown once.",
      content: { "application/json": { schema: startedSessionRequestSchema } },
    },
    429: errorJson(
      "Too many requests from this address: 60 in an hour, or on the hosted service 60 calls in a minute with polls counted. The message says how long to wait, and so does Retry-After: up to an hour for the first, 60 seconds for the second.",
    ),
    503: NO_PEPPER,
  },
});

export const pollSessionRequestRoute = v2Route({
  method: "post",
  path: "/agent-session-requests/{id}/token",
  auth: "none",
  // The answer holds a token, shown once.
  idempotency: "refuse",
  summary: "Poll an agent session request",
  description:
    "Send the poll token every `interval` seconds. 400 with code authorization_pending: not decided yet. slow_down: you polled too soon, and the interval is now 5 seconds longer (see Retry-After). access_denied: your person said no, or they approved and the session could not be started (then details[0].issue says why: vault_lost, end_passed, name_taken, service_gone, not_allowed or refused, and you may start a new request). expired_token: the request is over. 200: your session is started, and this answer holds its token, once. A poll after that is expired_token: the token is never given twice. If the 200 does not reach you, the session is live and nobody holds its token: it is not ended for you. Your person finds it in the vault's list of agent sessions with lastUsedAt null, and can end it there. Start a new request.",
  request: {
    params: idParams("The request's id."),
    body: {
      required: true,
      content: { "application/json": { schema: pollSessionRequestBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The new session, with its token shown once.",
      content: {
        "application/json": { schema: collectedSessionRequestSchema },
      },
    },
    401: errorJson("No such request, or not its poll token."),
    429: errorJson(
      "Too many calls from this address in a minute, starts and polls counted together (the hosted service only). Wait Retry-After seconds, 60 at most, then poll again with the same poll token: the request is not lost.",
    ),
    503: NO_PEPPER,
  },
});

export const verifySessionRequestRoute = v2Route({
  method: "post",
  path: "/agent-session-requests/verify",
  auth: "user",
  authOptions: PERSON_AUTH,
  idempotency: "refuse-not-stored",
  summary: "Look up an agent session request by its code",
  description:
    "For a signed-in person. Shows which agent asked, before they decide. A wrong code counts: 5 in 15 minutes lock the person's code field for 15 minutes. A sign-in only: a key is answered 403, whatever it may do.",
  request: {
    body: {
      required: true,
      content: {
        "application/json": { schema: verifySessionRequestBodySchema },
      },
    },
  },
  responses: {
    200: requestJson("The request the code names."),
    404: errorJson("Not a live code."),
    429: errorJson("Too many wrong codes. See Retry-After."),
  },
});

export const approveSessionRequestRoute = v2Route({
  method: "post",
  path: "/agent-session-requests/{id}/approve",
  auth: "user",
  authOptions: PERSON_AUTH,
  idempotency: "refuse-not-stored",
  summary: "Approve an agent session request",
  description:
    "For a signed-in person. Starts a session on one vault they can use, for the services they choose. The agent gets its token on its next poll. Once: a second answer to the same request is 404. A sign-in only: a key is answered 403, whatever it may do.",
  request: {
    params: idParams("The request's id."),
    body: {
      required: true,
      content: {
        "application/json": { schema: approveSessionRequestBodySchema },
      },
    },
  },
  responses: {
    200: requestJson("Approved."),
    404: errorJson(
      "Not a live code, no such vault that you can use, or a service or source that is not in it.",
    ),
    403: errorJson(
      "The plan's limit of agent sessions that are not over (live or paused) is reached.",
    ),
    409: errorJson(
      "An agent session on this vault that is not over (live or paused) already has this name, or the vault cannot take agent sessions.",
    ),
    422: errorJson(
      "Not valid, or details[0].issue is source_not_listable: a source you gave is one an agent session cannot list (sessionsCanList false on the vault's sources).",
    ),
    429: errorJson("Too many wrong codes. See Retry-After."),
    503: NO_PEPPER,
  },
});

export const denySessionRequestRoute = v2Route({
  method: "post",
  path: "/agent-session-requests/{id}/deny",
  auth: "user",
  authOptions: PERSON_AUTH,
  idempotency: "refuse-not-stored",
  summary: "Deny an agent session request",
  description:
    "For a signed-in person. Nothing is started, and the code stops working. A sign-in only: a key is answered 403, whatever it may do.",
  request: {
    params: idParams("The request's id."),
    body: {
      required: true,
      content: {
        "application/json": { schema: verifySessionRequestBodySchema },
      },
    },
  },
  responses: {
    200: requestJson("Denied."),
    404: errorJson("Not a live code."),
    429: errorJson("Too many wrong codes. See Retry-After."),
  },
});

const personOf = (auth: AuthContext): RequestPerson => ({
  userId: auth.userId,
  userEmail: auth.userEmail,
  organizationId: auth.organizationId,
});

const toWire = (request: SessionRequestView): AgentSessionRequest => ({
  id: request.id,
  name: request.name,
  runtime: request.runtime,
  kind: request.kind,
  expiresAt: request.expiresAt.toISOString(),
});

/** The refusal for a code that did not pass. */
const codeRefusal = (
  c: Context,
  result: Exclude<CodeResult<SessionRequestView>, { kind: "ok" }>,
) => {
  if (result.kind === "wrong") {
    return errorResponse(c, "not_found", WRONG_CODE_MESSAGE);
  }
  c.header("Retry-After", String(result.retryAfterSeconds));
  return errorResponse(c, "rate_limited", LOCKED_MESSAGE);
};

/**
 * What an agent held back by the hourly limit is told: how long, and the
 * way that needs no request at all.
 */
const tooManyStartsMessage = (retryAfterSeconds: number): string => {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  const wait = minutes === 1 ? "1 minute" : `${String(minutes)} minutes`;
  return `Too many requests from this address. Try again in ${wait}. Or your person can start the agent session in the dashboard and give you its token (ONECLI_AGENT_TOKEN): that needs no request.`;
};

/** The three calls of a person refuse a page that is not this deployment's. */
const fromForeignPage = (c: Context): boolean =>
  isForeignOrigin(c.req.header("origin"));

const foreignPageRefusal = (c: Context) =>
  errorResponse(c, "forbidden", "Not allowed.");

/** An answer that shows a secret once is never kept by a cache. */
const neverStored = (c: Context) => c.header("Cache-Control", "no-store");

/**
 * The build's throttle in front of the two calls that need no sign-in,
 * before the handler opens a transaction. Read at call time, as every
 * edition slot is. No throttle: on.
 */
const throttled = async (c: Context, next: () => Promise<void>) => {
  const throttle = getAgentSessionRequestThrottle();
  if (throttle) return throttle(c, next);
  await next();
};

/** The route with the throttle first, ahead of its own middleware. */
const withThrottle = <R extends { middleware: MiddlewareHandler<ApiEnv>[] }>(
  route: R,
): R => ({ ...route, middleware: [throttled, ...route.middleware] });

/** Mounts `/agent-session-requests` on the `/v2` app. */
export const registerAgentSessionRequestRoutes = (app: OpenAPIHono<ApiEnv>) => {
  // On the two route definitions themselves, so
  // `/agent-session-requests/verify` (a person's) is not held, and each
  // stays one described route.
  app.openapi(withThrottle(startSessionRequestRoute), async (c) => {
    const body = c.req.valid("json");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    const result = await startSessionRequest({
      name: body.name,
      runtime: body.runtime,
      kind: body.kind,
      address: clientAddress(c),
    });
    if (result.kind === "rate_limited") {
      c.header("Retry-After", String(result.retryAfterSeconds));
      return errorResponse(
        c,
        "rate_limited",
        tooManyStartsMessage(result.retryAfterSeconds),
      );
    }
    const { request } = result;
    neverStored(c);
    return c.json(
      {
        id: request.id,
        userCode: request.userCode,
        // The server's own address and the code it just made.
        verificationUrl: `${appOrigin()}/start-session?code=${request.userCode}`,
        pollToken: request.pollToken,
        expiresAt: request.expiresAt.toISOString(),
        interval: request.interval,
      },
      201,
    );
  });

  app.openapi(verifySessionRequestRoute, async (c) => {
    if (fromForeignPage(c)) return foreignPageRefusal(c);
    const { userCode } = c.req.valid("json");
    const result = await verifySessionRequestCode(
      personOf(c.get("auth")),
      userCode,
    );
    if (result.kind !== "ok") return codeRefusal(c, result);
    return c.json(toWire(result.value), 200);
  });

  app.openapi(withThrottle(pollSessionRequestRoute), async (c) => {
    const { id } = c.req.valid("param");
    const { pollToken } = c.req.valid("json");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    const result = await pollSessionRequest(id, pollToken);
    switch (result.kind) {
      case "invalid":
        return errorResponse(c, "unauthenticated", "Invalid poll token.");
      case "pending":
        return errorResponse(
          c,
          "authorization_pending",
          "Your person has not decided yet. Poll again after the interval.",
        );
      case "slow_down":
        c.header("Retry-After", String(result.interval));
        return errorResponse(
          c,
          "slow_down",
          `You polled too soon. Leave ${String(result.interval)} seconds between polls from now on.`,
        );
      case "denied":
        return errorResponse(
          c,
          "access_denied",
          "Your person said no. Start a new request only if they ask you to.",
        );
      case "not_started": {
        const why = NOT_STARTED_REASONS[result.reason];
        return errorResponse(
          c,
          "access_denied",
          `Your person approved, but the session could not be started: ${why}. Start a new request.`,
          [{ field: "session", issue: result.reason, message: why }],
        );
      }
      case "expired":
        return errorResponse(
          c,
          "expired_token",
          "This request is over. Start a new one.",
        );
      case "session": {
        const { sessionId, token, startedBy } = result.session;
        // Read as the person who approved: the session answers to them.
        const session = await getAgentSession(startedBy, sessionId);
        neverStored(c);
        return c.json(
          { ...toAgentSessionWire(session), token, gateway: agentGateway() },
          200,
        );
      }
    }
  });

  app.openapi(approveSessionRequestRoute, async (c) => {
    if (fromForeignPage(c)) return foreignPageRefusal(c);
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    const result = await approveSessionRequest(
      personOf(c.get("auth")),
      id,
      body.userCode,
      {
        vaultId: body.vaultId,
        services: body.services,
        sourceIds: body.sourceIds,
        name: body.name,
        end: endOf(body),
      },
    );
    if (result.kind !== "ok") return codeRefusal(c, result);
    return c.json(toWire(result.value), 200);
  });

  app.openapi(denySessionRequestRoute, async (c) => {
    if (fromForeignPage(c)) return foreignPageRefusal(c);
    const { id } = c.req.valid("param");
    const { userCode } = c.req.valid("json");
    const result = await denySessionRequest(
      personOf(c.get("auth")),
      id,
      userCode,
    );
    if (result.kind !== "ok") return codeRefusal(c, result);
    return c.json(toWire(result.value), 200);
  });
};
