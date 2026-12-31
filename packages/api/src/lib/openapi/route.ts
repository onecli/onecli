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
import { agentSessionTokenStanding } from "../../services/agent-session-auth";
import {
  DEAD_AUTH_KEY_MESSAGE,
  identityPausedError,
  recordAuthKeyUse,
} from "../../services/identity-auth";
import {
  AUTH_KEY_TRIES_MESSAGE,
  authKeyRefusalMessage,
  checkIdentityKey,
  checkSignupKey,
} from "../../services/auth-key-check";
import { NO_SIGNUP_MESSAGE } from "../../services/signup-key";
import type { IdentityKeyCheck } from "../../services/auth-key-check";
import { clientAddress } from "../client-address";
import { parseCredential } from "../credentials";
import { recordRequestOrg } from "../request-log";
import { ServiceError } from "../../services/errors";
import type { ApiEnv } from "../../types";
import {
  DOCS_INDEX,
  ERROR_STATUS,
  SERVICE_ERROR_CODES,
  errorBody,
  errorJson,
  errorResponse,
  zodDetails,
} from "./errors";
import type { ErrorCode, ErrorDetail } from "./errors";
import {
  IDEMPOTENCY_HEADER,
  idempotency,
  refusalDescription,
} from "./idempotency";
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
 * `agentSession`: an agent session's own token and nothing else.
 *
 * `identity`: an identity's key and nothing else: a machine identity's
 * auth key, or a device key with the device acting as itself.
 *
 * `device`: a device key and nothing else, the device acting as itself.
 *
 * `signupKey`: the key an agent's sign-up gave it (`oc_device_...` or
 * `oc_auth_...`), on the routes of that sign-up and nothing else. It is
 * the one mode that takes a key with no row of its own: a sign-up's key
 * whose claim picked the other kind, until it fetches its replacement.
 *
 * `userOrIdentity`: a person (as `user`, a device key that may `manage`
 * included), or an identity's key. The whole list of what an identity may
 * call is the routes in these three modes: every other route answers a
 * machine's auth key with 403, and takes a device key as its person.
 */
const V2_AUTH_MODES = [
  "user",
  "agentSession",
  "identity",
  "device",
  "signupKey",
  "userOrIdentity",
  "person",
  "none",
] as const;
export type V2Auth = (typeof V2_AUTH_MODES)[number];

const isV2Auth = (mode: unknown): mode is V2Auth =>
  V2_AUTH_MODES.some((known) => known === mode);

export const SECURITY_SCHEMES = {
  userBearer: {
    type: "http",
    scheme: "bearer",
    description:
      "A managing key (oc_key_...), an older API key (oc_...), a device key (oc_device_...) acting as its person, or a signed-in session.",
  },
  agentSessionBearer: {
    type: "http",
    scheme: "bearer",
    description:
      "An agent session's own token (oc_agent_...). It reads what that session can use and nothing else.",
  },
  identityBearer: {
    type: "http",
    scheme: "bearer",
    description:
      "A machine identity's auth key (oc_auth_...), or a device key (oc_device_...) acting as its device. It starts agent sessions on the vaults its identity reaches, changes and ends the ones it started, and nothing else.",
  },
  deviceBearer: {
    type: "http",
    scheme: "bearer",
    description:
      "A device key (oc_device_...), the key onecli login keeps on a person's device, acting as its device.",
  },
  signupKeyBearer: {
    type: "http",
    scheme: "bearer",
    description:
      "The key an agent's sign-up gave it (oc_device_... or oc_auth_..., from POST /v2/signups or POST /v2/signups/me/key). It reads, changes and deletes its own sign-up, and fetches a replacement key when the sign-up says replaceKey.",
  },
  personSession: {
    type: "http",
    scheme: "bearer",
    description:
      "A signed-in session, for a call that belongs to the person and to no organization. No key is accepted.",
  },
} as const;

const SECURITY_FOR: Record<V2Auth, RouteConfig["security"]> = {
  user: [{ userBearer: [] }],
  agentSession: [{ agentSessionBearer: [] }],
  identity: [{ identityBearer: [] }],
  device: [{ deviceBearer: [] }],
  signupKey: [{ signupKeyBearer: [] }],
  userOrIdentity: [{ userBearer: [] }, { identityBearer: [] }],
  person: [{ personSession: [] }],
  none: [],
};

/** A credential a route takes, as `x-onecli-access` names it. */
export type V2Credential =
  /** A person's managing key, or an older API key. */
  | "key"
  /** A device key, made by `onecli login`. */
  | "deviceKey"
  /** A signed-in person. Never a bare "session": that word is the agent's. */
  | "personSession"
  /** An agent session's own token. */
  | "agentSession"
  /** A machine identity's auth key. */
  | "authKey";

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
   * a session. Left out where standing is not asked: an agent, an identity
   * alone, no credential, or a person who may belong to no organization.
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
  if (mode === "agentSession") {
    return { credentials: ["agentSession"] };
  }
  if (mode === "identity") return { credentials: ["authKey", "deviceKey"] };
  if (mode === "device") return { credentials: ["deviceKey"] };
  if (mode === "signupKey") return { credentials: ["authKey", "deviceKey"] };
  if (mode === "person") return { credentials: ["personSession"] };
  const keys = options?.keys !== false;
  return {
    credentials: [
      ...(keys ? (["key", "deviceKey"] as const) : []),
      "personSession",
      ...(mode === "userOrIdentity" ? ["authKey" as const] : []),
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
      : status === 429
        ? "rate_limited"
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
 * Rewrites an early 401, 403 or 429 from the shared `auth()` middleware into the
 * `/v2` shape. Its `error.message` is kept (for example the missing
 * workspace header), and its `error.code` becomes one detail so a client can
 * branch on it (for example a session the sign-in policy refused). Nothing
 * else from the body goes through. A body that is not that shape falls back
 * to fixed text.
 */
export const v2AuthDenial = async (early: Response): Promise<V2AuthDenial> => {
  const code = statusToCode(early.status);
  const fallback =
    early.status === 401
      ? "Invalid API key or token."
      : early.status === 429
        ? AUTH_KEY_TRIES_MESSAGE
        : "Not allowed.";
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
 * An agent session's own token (`oc_agent_...`) and nothing else. A
 * managing key, a signed-in session or no bearer at all is 401, with the
 * same words as a token of an unknown id or a wrong secret, so none of
 * those can be told apart. A token whose id and secret check out but
 * that does not work is told why, since only its holder can ask:
 * `session_over` or `session_paused`. No other path is tried: a route
 * marked `agentSession` is never open to a person.
 */
export const SESSION_OVER_MESSAGE =
  "This agent session is over: it ended or ran out. Start a new one.";
export const SESSION_PAUSED_MESSAGE =
  "This agent session is paused: what started it cannot use its vault now. Nothing was sent. It works again when it can. Tell your person.";

const v2AgentSessionAuth = createMiddleware<ApiEnv>(async (c, next) => {
  const token = apiKeyBearer(c.req.raw);
  const standing =
    token && parseCredential(token)?.kind === "agentSession"
      ? await agentSessionTokenStanding(token)
      : null;
  if (standing?.is === "over") {
    return errorResponse(c, "session_over", SESSION_OVER_MESSAGE);
  }
  if (standing?.is === "paused") {
    return errorResponse(c, "session_paused", SESSION_PAUSED_MESSAGE);
  }
  if (!standing) {
    return errorResponse(c, "unauthenticated", "Invalid API key or token.");
  }
  const { principal } = standing;
  c.set("agentSession", principal);
  recordRequestOrg(c.req.raw, principal.organizationId);
  return next();
});

/**
 * An identity's key and nothing else: a machine's auth key (`oc_auth_...`)
 * or a device's device key (`oc_device_...`), the device acting as itself.
 * Anything that does not check out is 401, with the same words whatever the
 * reason: no bearer, another kind of credential, an unknown id, a wrong
 * secret, a key that was revoked or ran out, a deleted identity, a device
 * whose person left. A key that is right but whose identity is paused is
 * told so, since only its holder can ask. No other path is tried: a route
 * marked `identity` is never open to a person.
 *
 * A live agent session's token is 403, as on every route that is not a
 * session's own: the token is good, it is just not an identity's, and a
 * 401 would tell an agent its token is not one.
 *
 * Where the build counts failed tries, an address that failed too often is
 * refused before the key is looked up (`checkIdentityKey`, the same door
 * the routes for a person send an identity's key through).
 */
const v2IdentityAuth = createMiddleware<ApiEnv>(async (c, next) => {
  const token = apiKeyBearer(c.req.raw);
  const standing = token
    ? await checkIdentityKey(token, () => clientAddress(c))
    : null;
  return identityFrom(c, next, token, standing);
});

/**
 * A device key and nothing else, the device acting as itself: as
 * `v2IdentityAuth`, and a machine's auth key that checks out is 403. A
 * route in this mode acts on the calling device, and a machine is none.
 */
const v2DeviceAuth = createMiddleware<ApiEnv>(async (c, next) => {
  const token = apiKeyBearer(c.req.raw);
  const standing = token
    ? await checkIdentityKey(token, () => clientAddress(c))
    : null;
  if (standing?.is === "works" && standing.principal.kind !== "device") {
    return errorResponse(c, "forbidden", "This call is for a device.");
  }
  return identityFrom(c, next, token, standing);
});

/**
 * A sign-up's own key, on the routes of its sign-up. A key that checks out
 * as an identity's key is answered as on an identity route, and goes on
 * only when it made a sign-up. A key that waits for its replacement goes
 * on as that sign-up's, with no identity: it has no row of its own.
 */
const v2SignupKeyAuth = createMiddleware<ApiEnv>(async (c, next) => {
  const token = apiKeyBearer(c.req.raw);
  const check = token
    ? await checkSignupKey(token, () => clientAddress(c))
    : null;
  if (check?.is === "replacing") {
    c.set("signupKey", { signupId: check.signupId, identity: null });
    recordRequestOrg(c.req.raw, check.organizationId);
    return next();
  }
  if (check?.is === "works") {
    if (!check.signupId) {
      return errorResponse(c, "not_found", NO_SIGNUP_MESSAGE);
    }
    c.set("signupKey", {
      signupId: check.signupId,
      identity: check.principal,
    });
  }
  return identityFrom(c, next, token, check);
});

/** The answer of an identity route to a checked bearer, or its handler. */
const identityFrom = async (
  c: Context<ApiEnv>,
  next: () => Promise<void>,
  token: string | null,
  standing: IdentityKeyCheck | null,
) => {
  if (!standing) {
    if (
      token &&
      parseCredential(token)?.kind === "agentSession" &&
      (await agentSessionTokenStanding(token))?.is === "works"
    ) {
      return errorResponse(
        c,
        "forbidden",
        "This call is for an identity, not an agent.",
      );
    }
    return errorResponse(c, "unauthenticated", DEAD_AUTH_KEY_MESSAGE);
  }
  if (standing.is === "blocked") {
    c.header("Retry-After", String(standing.retryAfterSeconds));
    return errorResponse(
      c,
      "rate_limited",
      authKeyRefusalMessage(standing.why),
    );
  }
  if (standing.is === "paused") {
    const paused = identityPausedError();
    return errorResponse(c, "forbidden", paused.message, [...paused.details]);
  }
  const { principal } = standing;
  recordAuthKeyUse(principal);
  c.set("identity", principal);
  recordRequestOrg(c.req.raw, principal.organizationId);
  return next();
};

/**
 * A person, or an identity. A bearer shaped like a machine's auth key is
 * checked as one and never as anything else: one that does not check out
 * is 401 and never falls through to a signed-in session. A device key that
 * may `manage` takes the person's path, as its person (a session it starts
 * is still the device's: the auth context names the device). A device key
 * that only starts sessions takes the identity's path, as its device. Every
 * other caller takes the `user` path. The handler reads `identity` when an
 * identity called, else `auth`.
 */
const v2UserOrIdentityAuth = (
  options?: AuthOptions,
): MiddlewareHandler<ApiEnv> => {
  const user = v2UserAuth(options);
  return createMiddleware<ApiEnv>(async (c, next) => {
    const token = apiKeyBearer(c.req.raw);
    const kind = token ? parseCredential(token)?.kind : undefined;
    if (!token || (kind !== "authKey" && kind !== "device")) {
      return user(c, next);
    }
    const standing = await checkIdentityKey(token, () => clientAddress(c));
    if (
      standing?.is === "works" &&
      standing.principal.kind === "device" &&
      standing.principal.permissions.includes("manage")
    ) {
      c.set("checkedIdentityKey", { token, check: standing });
      return user(c, next);
    }
    return identityFrom(c, next, token, standing);
  });
};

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

const middlewareFor = (
  mode: V2Auth,
  role: OrgRole,
  options?: V2AuthOptions,
): MiddlewareHandler<ApiEnv>[] => {
  // Every `user` route passes a minimum, so `auth()` asks the access check
  // on each call and refuses a person with no standing in the organization.
  if (mode === "user") return [v2UserAuth({ ...options, role })];
  if (mode === "agentSession") return [v2AgentSessionAuth];
  if (mode === "identity") return [v2IdentityAuth];
  if (mode === "device") return [v2DeviceAuth];
  if (mode === "signupKey") return [v2SignupKeyAuth];
  if (mode === "userOrIdentity") {
    return [v2UserOrIdentityAuth({ ...options, role })];
  }
  if (mode === "person") return [v2PersonAuth()];
  return [];
};

type ErrorContent = ReturnType<typeof errorJson>;

/** The error answers every route can give, declared once. */
type SharedErrors = {
  400: ErrorContent;
  401?: ErrorContent;
  403?: ErrorContent;
  429?: ErrorContent;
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
        401: errorJson(
          mode === "agentSession"
            ? "Not signed in. An agent session's own token that is right but does not work is told why: session_over when the session ended or ran out (start a new one), session_paused when what started it cannot use its vault now (it works again by itself when it can: do not start a new one)."
            : "Not signed in.",
        ),
        // A session's own token is right or it is not: such a route gives
        // no 403 of its own, so none is declared for it.
        // Every such route but a session's own checks an auth key that is
        // sent to it, so each can refuse an address that failed too often.
        ...(mode === "agentSession"
          ? {}
          : {
              403: errorJson(
                mode === "identity" ||
                  mode === "device" ||
                  mode === "signupKey" ||
                  mode === "userOrIdentity"
                  ? "Not allowed. A key that is right but whose identity is paused is told so: the first detail's issue is identity_paused."
                  : "Not allowed.",
              ),
              429: errorJson(
                "An auth key (oc_auth_...) or a device key (oc_device_...) was sent from an address with too many failed tries, or with too many tries at once (then Retry-After is 1 and the message says so). Retry-After is the seconds to wait. Only a build that counts failed tries answers this.",
              ),
            }),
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
      : refusalDescription(mode),
});

type V2RouteInput<P extends string> = Omit<
  RouteConfig,
  "path" | "security" | "middleware"
> & {
  path: P;
  /** Required: who may call this route. */
  auth: V2Auth;
  /** Options for the `user` path (workspace header, keys). */
  authOptions?: V2AuthOptions;
  /**
   * The least standing a person needs in the organization to call a `user`
   * route. Default `member`. The access check answers for the organization
   * of the caller's own credential, and anyone below gets `forbidden`.
   */
  role?: OrgRole;
  /**
   * Creates (`POST`) only. `accept` (the default) takes an optional
   * `Idempotency-Key`. The two others answer 400 when it is sent, each
   * with its own reason. `refuse`: the answer shows a secret once, which
   * must never be stored. `refuse-not-stored`: no secret is shown, and the
   * answer is still never stored. A route with `auth: "none"` has no
   * principal to scope a key to, so it refuses, and so does `person`: a
   * stored answer is keyed on the `user` path's organization and caller.
   * Both are `refuse-not-stored` unless the route says `refuse`. Asking
   * any of them to `accept` is refused at startup, and so is a route an
   * identity may call: a stored answer is keyed on a person. An
   * `agentSession` route refuses with a reason of its own
   * (`refuse-own-call`), set here and never by the route: a session's own
   * calls show no secret and are safe to send again.
   */
  idempotency?: "accept" | "refuse" | "refuse-not-stored";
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
  if (!isV2Auth(config.auth)) {
    throw new Error(
      `v2Route ${config.method.toUpperCase()} ${config.path}: auth must be one of ${V2_AUTH_MODES.map((mode) => `"${mode}"`).join(", ")}`,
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
  // Nothing of an organization's person applies to a call that has none.
  if (
    authOptions !== undefined &&
    (authMode === "person" ||
      authMode === "identity" ||
      authMode === "device" ||
      authMode === "signupKey")
  ) {
    throw new Error(
      `v2Route ${config.method.toUpperCase()} ${config.path}: authOptions needs auth "user"`,
    );
  }
  // Stored answers are keyed on the `user` path's auth context, which the
  // agent session and person paths never set.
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
    authMode === "user"
      ? (idempotencyOption ?? "accept")
      : authMode === "agentSession"
        ? "refuse-own-call"
        : idempotencyOption === "refuse"
          ? "refuse"
          : "refuse-not-stored";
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
  c.json(
    errorBody(
      c,
      "not_found",
      `No route for ${c.req.method} ${new URL(c.req.url).pathname}. Start at ${DOCS_INDEX}.`,
      [],
      DOCS_INDEX,
    ),
    ERROR_STATUS.not_found,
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
