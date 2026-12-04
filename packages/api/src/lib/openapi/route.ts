import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
import type { RouteConfig } from "@hono/zod-openapi";
import type { ZodError } from "zod";
import type { Context, ErrorHandler, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { createMiddleware } from "hono/factory";
import { logger } from "../logger";
import { BUSY_MESSAGE, isTransactionTimeout } from "../transaction-timeout";
import { auth, personAuth } from "../../middleware/auth";
import type { AuthOptions } from "../../middleware/auth";
import type { KeyPermission, OrgRole } from "../../providers/types";
import { apiKeyBearer } from "../../middleware/auth/api-key";
import { authenticateConnectToken } from "../../services/connect-token-auth";
import { authenticateAgentCredential } from "../../services/agent-auth";
import { parseCredential } from "../credentials";
import { recordRequestOrg } from "../request-log";
import { ServiceError } from "../../services/errors";
import type { ApiEnv } from "../../types";
import {
  ERROR_STATUS,
  SERVICE_ERROR_CODES,
  errorBody,
  errorJson,
  errorResponse,
  zodDetails,
} from "./errors";
import type { ErrorCode, ErrorDetail } from "./errors";
import { IDEMPOTENCY_HEADER, idempotency } from "./idempotency";
import type { IdempotencyMode } from "./idempotency";
import { z } from "@hono/zod-openapi";

/**
 * Who may call a `/v2` route. Every route says it, so none is public by accident.
 *
 * `person` is the dangerous one. It lets in anyone who is signed in, also a
 * person who belongs to no organization, and it gives the handler no
 * organization and no role to check. So a route in this mode must prove the
 * caller's right from its own body (an invite's link, sent to this person's
 * email), and must never read or change anything that is not named by that
 * proof. Nothing here limits which route may choose it. The limit is two
 * pinned lists that a new route has to be added to by hand:
 * `person-route-use.test.ts` (shared routes: none) and the private OpenAPI
 * test (one: taking up an invite).
 *
 * `connect`: a vault's connect token, or a person (as `user`). Only
 * connecting an agent uses it.
 */
export type V2Auth = "user" | "agent" | "person" | "connect" | "none";

export const SECURITY_SCHEMES = {
  userBearer: {
    type: "http",
    scheme: "bearer",
    description:
      "A managing key (oc_key_...), an older API key (oc_...), or a signed-in session.",
  },
  agentBearer: {
    type: "http",
    scheme: "bearer",
    description:
      "An agent's own credential (oc_agent_...). It reads what that agent can use and nothing else.",
  },
  personSession: {
    type: "http",
    scheme: "bearer",
    description:
      "A signed-in session, for a call that belongs to the person and to no organization. No key is accepted.",
  },
  connectBearer: {
    type: "http",
    scheme: "bearer",
    description:
      "A vault's connect token (oc_connect_...). It connects one agent to its own vault and does nothing else.",
  },
} as const;

const SECURITY_FOR: Record<V2Auth, RouteConfig["security"]> = {
  user: [{ userBearer: [] }],
  agent: [{ agentBearer: [] }],
  person: [{ personSession: [] }],
  connect: [{ connectBearer: [] }, { userBearer: [] }],
  none: [],
};

/** A credential a route takes, as `x-onecli-access` names it. */
export type V2Credential = "connect_token" | "key" | "session" | "agent";

/**
 * Who may call one route, written into the OpenAPI file as the operation's
 * `x-onecli-access`, so the reference says it without anyone writing it by
 * hand. It is read from the same `auth`, `role` and `authOptions` that pick
 * the middleware, so it cannot say anything the route does not do.
 *
 * It is the route's own minimum. A handler may refuse more on its own (for
 * example, always allowing a held request needs an admin): the route's
 * description says so.
 */
export type V2Access = {
  /** The credentials it takes. Empty: none is needed. */
  credentials: V2Credential[];
  /**
   * The least standing in the organization a person needs, with a key or
   * a session. Left out where standing is not asked: an agent, no
   * credential, or a person who may belong to no organization.
   */
  role?: OrgRole;
  /** What a managing key must carry. Only where a key is taken. */
  keyPermission?: KeyPermission;
};

/** The `x-onecli-access` of a route, from the same inputs as its middleware. */
const accessFor = (
  mode: V2Auth,
  role: OrgRole,
  options?: V2AuthOptions,
): V2Access => {
  if (mode === "none") return { credentials: [] };
  if (mode === "agent") return { credentials: ["agent"] };
  if (mode === "person") return { credentials: ["session"] };
  const keys = options?.keys !== false;
  return {
    credentials: [
      ...(mode === "connect" ? ["connect_token" as const] : []),
      ...(keys ? ["key" as const] : []),
      "session",
    ],
    // A session that names no organization is answered as the person
    // alone, with no standing asked (`requireOrganization: false`).
    ...(options?.requireOrganization === false ? {} : { role }),
    ...(keys ? { keyPermission: options?.permission ?? "manage" } : {}),
  };
};

const statusToCode = (status: number): ErrorCode =>
  status === 401
    ? "unauthenticated"
    : status === 403
      ? "forbidden"
      : "internal";

/** The parts of the shared `auth()` error body `/v2` passes on. */
const authErrorBodySchema = z.object({
  error: z.object({
    message: z.string().optional(),
    code: z.string().optional(),
  }),
});

/** The `/v2` message and details for one early `auth()` answer. */
export type V2AuthDenial = {
  code: ErrorCode;
  message: string;
  details: ErrorDetail[];
};

/**
 * Rewrites an early 401 or 403 from the shared `auth()` middleware into the
 * `/v2` shape. Its `error.message` is kept (for example the missing
 * workspace header), and its `error.code` becomes one detail so a client can
 * branch on it (for example a session the sign-in policy refused). Nothing
 * else from the body goes through. A body that is not that shape falls back
 * to fixed text.
 */
export const v2AuthDenial = async (early: Response): Promise<V2AuthDenial> => {
  const code = statusToCode(early.status);
  const fallback =
    early.status === 401 ? "Invalid API key or token." : "Not allowed.";
  let raw: unknown = null;
  try {
    raw = await early.clone().json();
  } catch {
    raw = null;
  }
  const parsed = authErrorBodySchema.safeParse(raw);
  if (!parsed.success) return { code, message: fallback, details: [] };
  const message = parsed.data.error.message ?? fallback;
  const details: ErrorDetail[] =
    parsed.data.error.code === undefined
      ? []
      : [{ field: "", issue: parsed.data.error.code, message }];
  return { code, message, details };
};

/**
 * The shared `auth()` middleware, its early 401 and 403 answers rewritten
 * into the `/v2` shape. The auth paths themselves are the same as `/v1`.
 */
const inV2Shape = (
  inner: MiddlewareHandler<ApiEnv>,
): MiddlewareHandler<ApiEnv> =>
  createMiddleware<ApiEnv>(async (c, next) => {
    const early = await inner(c, next);
    if (!early) return;
    const denial = await v2AuthDenial(early);
    return errorResponse(c, denial.code, denial.message, denial.details);
  });

export const v2UserAuth = (options?: AuthOptions): MiddlewareHandler<ApiEnv> =>
  inV2Shape(auth(options));

/**
 * The person alone (`personAuth()`), its early answers in the `/v2` shape.
 * No organization is resolved, so the handler has none to read.
 */
export const v2PersonAuth = (): MiddlewareHandler<ApiEnv> =>
  inV2Shape(personAuth());

/**
 * An agent's own credential (`oc_agent_...`) and nothing else. A managing
 * key, a connect token, an old agent token, a signed-in session or no
 * bearer at all is 401, with the same words as a credential that does not
 * check out, so none can be told apart. No other path is tried: a route
 * marked `agent` is never open to a person.
 */
const v2AgentAuth = createMiddleware<ApiEnv>(async (c, next) => {
  const token = apiKeyBearer(c.req.raw);
  const principal =
    token && parseCredential(token)?.kind === "agent"
      ? await authenticateAgentCredential(token)
      : null;
  if (!principal) {
    return errorResponse(c, "unauthenticated", "Invalid API key or token.");
  }
  c.set("agent", principal);
  recordRequestOrg(c.req.raw, principal.organizationId);
  return next();
});

/** The `auth()` options a `/v2` route may set. Its minimum is `role`. */
export type V2AuthOptions = Omit<AuthOptions, "role">;

/**
 * Set on every route `v2Route` made. Routes a build adds are checked for it
 * (`build-routes.ts`), so none of them skips the sign-in and the error
 * answers this file gives.
 */
const V2_ROUTE = Symbol.for("onecli.v2Route");

const marked = <T extends object>(route: T): T => {
  Object.defineProperty(route, V2_ROUTE, { value: true, enumerable: true });
  return route;
};

/** Whether `v2Route` made this route. */
export const isV2Route = (route: object): boolean =>
  Reflect.get(route, V2_ROUTE) === true;

/** What a `user` route asks for when it names no minimum. */
export const DEFAULT_V2_ROLE: OrgRole = "member";

/**
 * A vault's connect token, or a person. A bearer shaped like a connect
 * token is checked as one and never as anything else: a token that does
 * not check out is 401, with the same words as a bad key, and never falls
 * through to a session. Every other caller takes the `user` path.
 */
const v2ConnectAuth = (options?: AuthOptions): MiddlewareHandler<ApiEnv> => {
  const user = v2UserAuth(options);
  return createMiddleware<ApiEnv>(async (c, next) => {
    const token = apiKeyBearer(c.req.raw);
    if (!token || parseCredential(token)?.kind !== "connect") {
      return user(c, next);
    }
    const principal = await authenticateConnectToken(token);
    if (!principal) {
      return errorResponse(c, "unauthenticated", "Invalid API key or token.");
    }
    c.set("connectToken", principal);
    recordRequestOrg(c.req.raw, principal.organizationId);
    return next();
  });
};

const middlewareFor = (
  mode: V2Auth,
  role: OrgRole,
  options?: V2AuthOptions,
): MiddlewareHandler<ApiEnv>[] => {
  // Every `user` route passes a minimum, so `auth()` asks the access check
  // on each call and refuses a person with no standing in the organization.
  if (mode === "user") return [v2UserAuth({ ...options, role })];
  if (mode === "agent") return [v2AgentAuth];
  if (mode === "person") return [v2PersonAuth()];
  // A person on a connect route takes the `user` path, with the same
  // minimum, so one with no standing in the organization is refused.
  if (mode === "connect") return [v2ConnectAuth({ ...options, role })];
  return [];
};

type ErrorContent = ReturnType<typeof errorJson>;

/** The error answers every route can give, declared once. */
type SharedErrors = {
  400: ErrorContent;
  401?: ErrorContent;
  403?: ErrorContent;
  422: ErrorContent;
  500: ErrorContent;
};

const sharedErrors = (mode: V2Auth): SharedErrors => ({
  400: errorJson("Bad request."),
  422: errorJson("Validation failed."),
  500: errorJson("Unexpected error."),
  ...(mode === "none"
    ? {}
    : {
        401: errorJson("Not signed in."),
        403: errorJson("Not allowed."),
      }),
});

/** The `Idempotency-Key` header, as the OpenAPI file shows it. */
const idempotencyParameter = (mode: IdempotencyMode) => ({
  name: IDEMPOTENCY_HEADER,
  in: "header" as const,
  required: false,
  schema: { type: "string" as const, minLength: 1, maxLength: 255 },
  description:
    mode === "accept"
      ? "Optional. 1 to 255 visible characters. A retry with the same key, path and body returns the first answer (with Idempotent-Replayed: true) for 24 hours. The same key with another path or body is 422 idempotency_conflict."
      : "Not accepted on this call. Sending it is 400 bad_request.",
});

type V2RouteInput<P extends string> = Omit<
  RouteConfig,
  "path" | "security" | "middleware"
> & {
  path: P;
  /** Required: who may call this route. */
  auth: V2Auth;
  /** Options for the `user` path (workspace header, keys). `user` only. */
  authOptions?: V2AuthOptions;
  /**
   * The least standing a person needs in the organization to call a `user`
   * route. Default `member`. The access check answers for the organization
   * of the caller's own credential, and anyone below gets `forbidden`.
   */
  role?: OrgRole;
  /**
   * Creates (`POST`) only. `accept` (the default) takes an optional
   * `Idempotency-Key`. `refuse` answers 400 when it is sent: for a call
   * whose answer shows a secret once, which must never be stored. A route
   * with `auth: "none"` has no principal to scope a key to, so it refuses.
   * So do `agent`, `connect` and `person`: a stored answer is keyed on the
   * `user` path's organization and caller. Asking any of them to `accept`
   * is refused at startup.
   */
  idempotency?: IdempotencyMode;
};

/** What `v2Route` gives back: a `createRoute` result with auth applied. */
export type V2RouteConfig<R extends V2RouteInput<string>> = Omit<
  R,
  "auth" | "authOptions" | "role" | "idempotency" | "responses"
> & {
  security: RouteConfig["security"];
  middleware: MiddlewareHandler<ApiEnv>[];
  responses: SharedErrors & R["responses"];
  getRoutingPath(): string;
};

/**
 * `createRoute` with a required `auth`. It declares the matching security
 * scheme in the OpenAPI file and puts the matching middleware in front of
 * the handler, then adds the shared error answers.
 */
export const v2Route = <P extends string, R extends V2RouteInput<P>>(
  config: R,
): V2RouteConfig<R> => {
  const mode: unknown = config.auth;
  if (
    mode !== "user" &&
    mode !== "agent" &&
    mode !== "person" &&
    mode !== "connect" &&
    mode !== "none"
  ) {
    throw new Error(
      `v2Route ${config.method.toUpperCase()} ${config.path}: auth must be "user", "agent", "person", "connect" or "none"`,
    );
  }
  const {
    auth: authMode,
    authOptions,
    role,
    idempotency: idempotencyOption,
    responses,
    ...rest
  } = config;
  if (role !== undefined && authMode !== "user") {
    throw new Error(
      `v2Route ${config.method.toUpperCase()} ${config.path}: role needs auth "user"`,
    );
  }
  if (authMode === "person") {
    // Nothing of an organization applies to a call that has none.
    if (authOptions !== undefined) {
      throw new Error(
        `v2Route ${config.method.toUpperCase()} ${config.path}: authOptions needs auth "user"`,
      );
    }
  }
  // Stored answers are keyed on the `user` path's auth context, which the
  // agent, connect and person paths never set.
  if (
    idempotencyOption === "accept" &&
    authMode !== "user" &&
    authMode !== "none"
  ) {
    throw new Error(
      `v2Route ${config.method.toUpperCase()} ${config.path}: auth "${authMode}" cannot accept an Idempotency-Key`,
    );
  }
  const middleware = middlewareFor(
    authMode,
    role ?? DEFAULT_V2_ROLE,
    authOptions,
  );
  const access = accessFor(authMode, role ?? DEFAULT_V2_ROLE, authOptions);
  if (rest.method !== "post") {
    return marked(
      createRoute({
        ...rest,
        "x-onecli-access": access,
        security: SECURITY_FOR[authMode],
        middleware,
        responses: { ...sharedErrors(authMode), ...responses },
      }),
    );
  }
  const keyMode: IdempotencyMode =
    authMode === "user" ? (idempotencyOption ?? "accept") : "refuse";
  return marked(
    createRoute({
      ...rest,
      "x-onecli-access": access,
      parameters: [...(rest.parameters ?? []), idempotencyParameter(keyMode)],
      security: SECURITY_FOR[authMode],
      middleware: [...middleware, idempotency(rest.method, rest.path, keyMode)],
      responses: {
        ...sharedErrors(authMode),
        ...(keyMode === "accept"
          ? {
              409: errorJson(
                "Another call with this Idempotency-Key is still running.",
              ),
            }
          : {}),
        ...responses,
      },
    }),
  );
};

/** Turns a zod failure into `validation_failed`, one detail per issue. */
export const v2DefaultHook = (
  result: { success: true } | { success: false; error: ZodError },
  c: Context,
) => {
  if (result.success) return;
  return errorResponse(
    c,
    "validation_failed",
    "The request is not valid.",
    zodDetails(result.error),
  );
};

export const v2ErrorHandler: ErrorHandler = (err, c) => {
  if (err instanceof ServiceError) {
    const code = SERVICE_ERROR_CODES[err.code];
    return c.json(
      errorBody(c, code, err.message, [...err.details]),
      ERROR_STATUS[code],
    );
  }
  if (err instanceof HTTPException && err.status < 500) {
    const code: ErrorCode =
      err.status === 401
        ? "unauthenticated"
        : err.status === 403
          ? "forbidden"
          : err.status === 404
            ? "not_found"
            : "bad_request";
    return c.json(errorBody(c, code, err.message), ERROR_STATUS[code]);
  }
  // The real error goes to the log only, never to the caller.
  logger.error({ err }, "unhandled v2 error");
  // A write that waited too long for another write changed nothing: the
  // caller may send it again.
  if (isTransactionTimeout(err)) {
    return c.json(
      errorBody(c, "unavailable", BUSY_MESSAGE),
      ERROR_STATUS.unavailable,
    );
  }
  return c.json(
    errorBody(c, "internal", "An unexpected error occurred."),
    ERROR_STATUS.internal,
  );
};

export const v2NotFound = (c: Context) =>
  errorResponse(
    c,
    "not_found",
    `No route for ${c.req.method} ${new URL(c.req.url).pathname}.`,
  );

/** A `/v2` router: our default hook, error handler and 404 already set. */
export const createV2Router = () => {
  const app = new OpenAPIHono<ApiEnv>({ defaultHook: v2DefaultHook });
  app.onError(v2ErrorHandler);
  app.notFound(v2NotFound);
  return app;
};

/** The shared parts every `/v2` document lists: security schemes, headers. */
export const registerSecuritySchemes = (app: OpenAPIHono<ApiEnv>) => {
  app.openAPIRegistry.registerComponent(
    "parameters",
    "IdempotencyKey",
    idempotencyParameter("accept"),
  );
  for (const [name, scheme] of Object.entries(SECURITY_SCHEMES)) {
    app.openAPIRegistry.registerComponent("securitySchemes", name, scheme);
  }
};
