import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import type { ApiEnv } from "../../types";
import {
  approveSignup,
  denySignup,
  pollSignup,
  startSignup,
  verifySignupCode,
} from "../../services/agent-signup-service";
import type {
  CodeResult,
  SignupPerson,
  SignupView,
} from "../../services/agent-signup-service";
import type { AuthContext } from "../../providers/types";
import { clientAddress } from "../client-address";
import { getSignupThrottle } from "../../providers/signup-throttle";
import { isForeignOrigin } from "../better-auth";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import { agentGateway } from "../agent-gateway";
import { appOrigin } from "../public-origins";
import {
  createAgentBodySchema,
  createdAgentSchema,
  gatewaySchema,
} from "./agents";
import { errorJson, errorResponse, idParams } from "./errors";
import { v2Route } from "./route";

/**
 * `/v2/agent-signups`: an agent with no account asks to be connected, and
 * a signed-in person says yes or no.
 *
 * The first two calls take no credential: the agent has none yet. It
 * proves itself on the second with the poll token the first one gave it.
 * The other three are for a person at the dashboard, with their session
 * only: no key reaches them. The code a person types travels in a body,
 * never in a path or a query, so it is in no access log.
 */

/** A signed-in person only, with no vault named in a header. */
const PERSON_AUTH = { requireWorkspace: false, keys: false } as const;

const WRONG_CODE_MESSAGE =
  "That code is not right, or it has expired. Check it and try again.";
const LOCKED_MESSAGE = "Too many wrong codes. Wait 15 minutes, then try again.";

const startBodySchema = z
  .object({
    // The create body's validation, with its own words: a sign-up takes no
    // `host`, so its name falls back to the runtime alone.
    name: createAgentBodySchema.shape.name.openapi({
      description:
        "1 to 64 characters. Unset: the server picks one from the runtime and 4 hex characters.",
    }),
    runtime: createAgentBodySchema.shape.runtime,
    kind: createAgentBodySchema.shape.kind,
  })
  .strict()
  .openapi("StartAgentSignup");

const startedSchema = z
  .object({
    id: z.string(),
    userCode: z.string().openapi({
      description:
        "Show this to your person. They type it at verificationUrl. 8 letters in two groups of four.",
      example: "KTRM-DQWX",
    }),
    verificationUrl: z.string().openapi({
      description: "Where your person signs in and types the code.",
    }),
    pollToken: z.string().openapi({
      description:
        "Yours alone: send it when you poll. Shown here once. Never show it to anyone.",
    }),
    expiresAt: z.string().openapi({
      description: "ISO 8601. The sign-up ends then, approved or not.",
    }),
    interval: z.number().int().openapi({
      description: "Seconds to leave between two polls.",
    }),
  })
  .openapi("StartedAgentSignup");

const pollBodySchema = z
  .object({
    pollToken: z.string().min(1).max(200),
  })
  .strict()
  .openapi("PollAgentSignup");

// Its own object, not an extension of the connect answer: the OpenAPI file
// then names this schema as the place of `credential`, and the check on
// where a credential may appear can allow it by that exact place.
const collectedSchema = z
  .object({
    ...createdAgentSchema.shape,
    gateway: gatewaySchema,
  })
  .openapi("CollectedAgentSignup");

const userCodeSchema = z.string().trim().min(1).max(32).openapi({
  description: "The code the agent showed, with or without its dash.",
  example: "KTRM-DQWX",
});

const verifyBodySchema = z
  .object({ userCode: userCodeSchema })
  .strict()
  .openapi("VerifyAgentSignup");

const approveBodySchema = z
  .object({
    userCode: userCodeSchema,
    vaultId: z.string().min(1).max(64).openapi({
      description: "The vault to connect the agent to. One you can use.",
    }),
  })
  .strict()
  .openapi("ApproveAgentSignup");

const signupSchema = z
  .object({
    id: z.string(),
    name: z.string().nullable().openapi({
      description: "The name the agent asked for. null: the server picks one.",
    }),
    runtime: z.string().openapi({ description: "What the agent runs on." }),
    expiresAt: z.string().openapi({ description: "ISO 8601." }),
  })
  .openapi("AgentSignup");

/** What the person is shown of a sign-up before they decide. */
export type AgentSignup = z.infer<typeof signupSchema>;

const signupJson = (description: string) => ({
  description,
  content: { "application/json": { schema: signupSchema } },
});

export const startSignupRoute = v2Route({
  method: "post",
  path: "/agent-signups",
  auth: "none",
  summary: "Start an agent sign-up",
  description:
    "For an agent with no credential. Returns a code to show your person and a poll token to keep. Your person signs in at verificationUrl, types the code and picks a vault. Then poll. At most 10 an hour from one address.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: startBodySchema } },
    },
  },
  responses: {
    201: {
      description: "The sign-up, with its code and poll token shown once.",
      content: { "application/json": { schema: startedSchema } },
    },
    429: errorJson("Too many sign-ups from this address. See Retry-After."),
    503: errorJson(
      "This server cannot make a credential: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
    ),
  },
});

export const pollSignupRoute = v2Route({
  method: "post",
  path: "/agent-signups/{id}/token",
  auth: "none",
  summary: "Poll an agent sign-up",
  description:
    "Send the poll token every `interval` seconds. 400 with code authorization_pending: not decided yet. slow_down: you polled too soon, and the interval is now 5 seconds longer (see Retry-After). access_denied: your person said no. expired_token: the sign-up is over. 200: you are connected, and this answer holds your credential, once.",
  request: {
    params: idParams("The sign-up's id."),
    body: {
      required: true,
      content: { "application/json": { schema: pollBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The new agent, with its credential shown once.",
      content: { "application/json": { schema: collectedSchema } },
    },
    401: errorJson("No such sign-up, or not its poll token."),
  },
});

export const verifySignupRoute = v2Route({
  method: "post",
  path: "/agent-signups/verify",
  auth: "user",
  authOptions: PERSON_AUTH,
  idempotency: "refuse",
  summary: "Look up an agent sign-up by its code",
  description:
    "For a signed-in person. Shows which agent asked to connect, before they decide. A wrong code counts: 5 in 15 minutes lock the person's code field for 15 minutes.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: verifyBodySchema } },
    },
  },
  responses: {
    200: signupJson("The sign-up the code names."),
    404: errorJson("Not a live code."),
    429: errorJson("Too many wrong codes. See Retry-After."),
  },
});

export const approveSignupRoute = v2Route({
  method: "post",
  path: "/agent-signups/{id}/approve",
  auth: "user",
  authOptions: PERSON_AUTH,
  idempotency: "refuse",
  summary: "Approve an agent sign-up",
  description:
    "For a signed-in person. Connects the agent to one vault they can use. The agent gets its credential on its next poll. Once: a second answer to the same sign-up is 404.",
  request: {
    params: idParams("The sign-up's id."),
    body: {
      required: true,
      content: { "application/json": { schema: approveBodySchema } },
    },
  },
  responses: {
    200: signupJson("Approved."),
    404: errorJson("Not a live code, or no such vault that you can use."),
    409: errorJson(
      "An agent with this name is already connected to this vault, or the vault is from before 3.0 and has not been moved yet.",
    ),
    429: errorJson("Too many wrong codes. See Retry-After."),
    503: errorJson(
      "This server cannot make a credential: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
    ),
  },
});

export const denySignupRoute = v2Route({
  method: "post",
  path: "/agent-signups/{id}/deny",
  auth: "user",
  authOptions: PERSON_AUTH,
  idempotency: "refuse",
  summary: "Deny an agent sign-up",
  description:
    "For a signed-in person. Nothing is made, and the code stops working.",
  request: {
    params: idParams("The sign-up's id."),
    body: {
      required: true,
      content: { "application/json": { schema: verifyBodySchema } },
    },
  },
  responses: {
    200: signupJson("Denied."),
    404: errorJson("Not a live code."),
    429: errorJson("Too many wrong codes. See Retry-After."),
  },
});

const personOf = (auth: AuthContext): SignupPerson => ({
  userId: auth.userId,
  userEmail: auth.userEmail,
  organizationId: auth.organizationId,
});

const toWire = (signup: SignupView): AgentSignup => ({
  id: signup.id,
  name: signup.name,
  runtime: signup.runtime,
  expiresAt: signup.expiresAt.toISOString(),
});

/** The refusal for a code that did not pass. */
const codeRefusal = (
  c: Context,
  result: Exclude<CodeResult<SignupView>, { kind: "ok" }>,
) => {
  if (result.kind === "wrong") {
    return errorResponse(c, "not_found", WRONG_CODE_MESSAGE);
  }
  c.header("Retry-After", String(result.retryAfterSeconds));
  return errorResponse(c, "rate_limited", LOCKED_MESSAGE);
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
  const throttle = getSignupThrottle();
  if (throttle) return throttle(c, next);
  await next();
};

/** The route with the throttle first, ahead of its own middleware. */
const withThrottle = <R extends { middleware: MiddlewareHandler<ApiEnv>[] }>(
  route: R,
): R => ({ ...route, middleware: [throttled, ...route.middleware] });

export const registerAgentSignupRoutes = (app: OpenAPIHono<ApiEnv>) => {
  // On the two route definitions themselves, so `/agent-signups/verify` (a
  // person's) is not held, and each stays one described route.
  app.openapi(withThrottle(startSignupRoute), async (c) => {
    const body = c.req.valid("json");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    const result = await startSignup({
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
        "Too many sign-ups from this address. Try again later.",
      );
    }
    const { signup } = result;
    neverStored(c);
    return c.json(
      {
        id: signup.id,
        userCode: signup.userCode,
        verificationUrl: `${appOrigin()}/connect-agent`,
        pollToken: signup.pollToken,
        expiresAt: signup.expiresAt.toISOString(),
        interval: signup.interval,
      },
      201,
    );
  });

  app.openapi(verifySignupRoute, async (c) => {
    if (fromForeignPage(c)) return foreignPageRefusal(c);
    const { userCode } = c.req.valid("json");
    const result = await verifySignupCode(personOf(c.get("auth")), userCode);
    if (result.kind !== "ok") return codeRefusal(c, result);
    return c.json(toWire(result.value), 200);
  });

  app.openapi(withThrottle(pollSignupRoute), async (c) => {
    const { id } = c.req.valid("param");
    const { pollToken } = c.req.valid("json");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    const result = await pollSignup(id, pollToken);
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
          "The sign-up was not approved. Start a new one if your person wants to connect you.",
        );
      case "expired":
        return errorResponse(
          c,
          "expired_token",
          "This sign-up is over. Start a new one.",
        );
      case "agent": {
        const { agent } = result;
        neverStored(c);
        return c.json(
          {
            id: agent.id,
            name: agent.name,
            vaultId: agent.vaultId,
            runtime: agent.runtime,
            provider: agent.provider,
            kind: agent.kind,
            createdAt: agent.createdAt.toISOString(),
            expiresAt: agent.expiresAt?.toISOString() ?? null,
            credential: agent.credential,
            gateway: agentGateway(),
          },
          200,
        );
      }
    }
  });

  app.openapi(approveSignupRoute, async (c) => {
    if (fromForeignPage(c)) return foreignPageRefusal(c);
    const { id } = c.req.valid("param");
    const { userCode, vaultId } = c.req.valid("json");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    const result = await approveSignup(
      personOf(c.get("auth")),
      id,
      userCode,
      vaultId,
    );
    if (result.kind !== "ok") return codeRefusal(c, result);
    return c.json(toWire(result.value), 200);
  });

  app.openapi(denySignupRoute, async (c) => {
    if (fromForeignPage(c)) return foreignPageRefusal(c);
    const { id } = c.req.valid("param");
    const { userCode } = c.req.valid("json");
    const result = await denySignup(personOf(c.get("auth")), id, userCode);
    if (result.kind !== "ok") return codeRefusal(c, result);
    return c.json(toWire(result.value), 200);
  });
};
