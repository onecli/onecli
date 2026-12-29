import { createMiddleware } from "hono/factory";
import type {
  AuthContext,
  KeyPermission,
  OrgRole,
  SessionDenial,
} from "../providers";
import { getStrictApiKeyAuth, keyAllows } from "../providers";
import { roleAtLeast, roleOf } from "../providers/access-check";
import { recordRequestOrg } from "../lib/request-log";
import { ServiceError } from "../services/errors";
import type { ApiEnv } from "../types";
import {
  apiKeyBearer,
  authenticateApiKey,
  isAuthKeyTriesBlocked,
} from "./auth/api-key";
import type { AuthKeyTriesBlocked } from "./auth/api-key";
import { clientAddress } from "../lib/client-address";
import { authKeyRefusalMessage } from "../services/auth-key-check";
import type { Context } from "hono";
import { parseCredential } from "../lib/credentials";
import { authenticateAgentSession } from "../services/agent-session-auth";
import { authenticateSession, resolveSessionUser } from "./auth/session";
import { NativeHeaders, requestClassOf } from "../lib/native-fetch";

export interface AuthOptions {
  requireWorkspace?: boolean;
  role?: OrgRole;
  /**
   * What a managing key must carry to call this route. Default `manage`:
   * every route but answering an approval. A signed-in session passes.
   */
  permission?: KeyPermission;
  /** `false`: a signed-in session only, every key is refused with 403. */
  keys?: boolean;
  /**
   * `false`: a signed-in session that names no organization and no
   * workspace is answered as the person alone (`c.var.unscopedPerson`), with
   * no organization resolved and none guessed, in every edition. A named
   * scope and every key resolve as on any route. Only `/v2/me` sets it: the
   * list a page checks its URL against cannot depend on that URL.
   */
  requireOrganization?: false;
}

const UNAUTHORIZED = {
  error: {
    message: "Invalid API key or token.",
    type: "authentication_error",
  },
} as const;

const MISSING_WORKSPACE_HEADER = {
  error: {
    message: "X-Workspace-Id (formerly X-Project-Id) header is required",
    type: "authentication_error",
  },
} as const;

const FORBIDDEN_NOT_MEMBER = {
  error: {
    message: "Not a member of this organization",
    type: "authentication_error",
  },
} as const;

const FORBIDDEN_INSUFFICIENT = {
  error: {
    message: "Insufficient permissions",
    type: "authentication_error",
  },
} as const;

const FORBIDDEN_KEY_PERMISSION = {
  error: {
    message: "This key does not have the permission this call needs.",
    type: "authentication_error",
    code: "key_permission",
  },
} as const;

const FORBIDDEN_SESSION_ONLY = {
  error: {
    message: "This call needs a signed-in session, not a key.",
    type: "authentication_error",
    code: "session_required",
  },
} as const;

/**
 * A live agent session's token on a person's route. 403, not 401: the token
 * is good, it is just not a person's, so signing in again would not help.
 */
const FORBIDDEN_AGENT_SESSION_TOKEN = {
  error: {
    message: "This call is for a person, not an agent.",
    type: "authentication_error",
    code: "person_required",
  },
} as const;

/**
 * An identity's auth key on a route that is not for an identity. 403, not
 * 401: the key is good, so making a new one would not help. One message
 * for every such route.
 */
const FORBIDDEN_IDENTITY = {
  error: {
    message:
      "This call is not for an identity. An identity starts agent sessions and nothing else.",
    type: "authentication_error",
    code: "identity_not_allowed",
  },
} as const;

/**
 * An auth key from an address that failed too often, or has too many tries
 * in flight: 429, with the seconds to wait and words that say which. The
 * key was not looked up, so a good key waits too.
 */
const tooManyAuthKeyTries = (c: Context, blocked: AuthKeyTriesBlocked) => {
  c.header("Retry-After", String(blocked.authKeyRetryAfterSeconds));
  return c.json(
    {
      error: {
        message: authKeyRefusalMessage(blocked.why),
        type: "rate_limit_error",
      },
    },
    429,
  );
};

/** The sign-in policy refused a valid session: its own words and code. */
const deniedBody = (denial: SessionDenial) => ({
  error: {
    message: denial.error,
    type: "authentication_error",
    code: denial.code,
  },
});

export const auth = (options?: AuthOptions) => {
  const requireWorkspace = options?.requireWorkspace ?? true;
  const minimumRole = options?.role;

  return createMiddleware<ApiEnv>(async (c, next) => {
    // A browser navigation that can't set request headers — the app-connect →
    // GET /v1/apps/:provider/authorize redirect — carries its scope in the query
    // string (_token/_workspace/_org). Bridge it into the headers every auth path
    // reads, ONCE up front, so the ambient local session (no _token JWT)
    // resolves the popup's workspace too — not only the query-token (cloud)
    // path. Never override a real header/Authorization, so an API key or a
    // header-scoped request keeps precedence; resolveWorkspaceId still validates
    // org membership before trusting x-workspace-id.
    let request = c.req.raw;
    const queryToken = c.req.query("_token");
    const queryWorkspace = c.req.query("_workspace");
    const queryOrg = c.req.query("_org");
    if (queryToken || queryWorkspace || queryOrg) {
      try {
        const headers = new NativeHeaders(request.headers);
        if (queryToken && !headers.has("authorization")) {
          headers.set("authorization", `Bearer ${queryToken}`);
        }
        if (queryWorkspace && !headers.has("x-workspace-id")) {
          headers.set("x-workspace-id", queryWorkspace);
        }
        if (queryOrg && !headers.has("x-organization-id")) {
          headers.set("x-organization-id", queryOrg);
        }
        // Header-only clone for the auth resolvers; c.req (the route handler's
        // request, incl. its body) is left untouched.
        const RequestClass = requestClassOf(c.req.raw);
        request = new RequestClass(c.req.url, { headers });
      } catch {
        // A scope param that isn't a valid Latin-1 header value (e.g. a
        // non-Latin1 char) makes Headers.set throw; fall back to the original
        // request (no bridge) rather than surfacing a 500 — auth then resolves
        // as if the param were absent.
        request = c.req.raw;
      }
    }

    // API key (workspace or org)
    const apiKeyAuth = await authenticateApiKey(
      request,
      requireWorkspace,
      () => clientAddress(c),
      c.get("checkedIdentityKey"),
    );
    if (isAuthKeyTriesBlocked(apiKeyAuth)) {
      return tooManyAuthKeyTries(c, apiKeyAuth);
    }
    let authResult: AuthContext | null =
      typeof apiKeyAuth === "string" ? null : apiKeyAuth;

    // Strict API-key mode: an `oc_` bearer commits to API-key
    // auth — a failed key authentication 401s instead of falling through to
    // session auth, where an ambient local session would silently resolve the
    // caller to the user's default workspace. Strict in EVERY edition since the
    // overlay dissolved (the hazard is onprem's ambient local session); the
    // flag survives as a test seam.
    if (getStrictApiKeyAuth()) {
      if (apiKeyAuth === "missing-workspace") {
        return c.json(MISSING_WORKSPACE_HEADER, 401);
      }
      if (apiKeyAuth === "invalid-key") {
        return c.json(UNAUTHORIZED, 401);
      }
      if (apiKeyAuth === "agent-session-token") {
        return c.json(FORBIDDEN_AGENT_SESSION_TOKEN, 403);
      }
      if (apiKeyAuth === "auth-key") {
        return c.json(FORBIDDEN_IDENTITY, 403);
      }
    }

    // Session — cloud reads the JWT from Authorization; self-host reads the
    // session cookie
    const namesScope =
      !!request.headers.get("x-workspace-id") ||
      !!request.headers.get("x-organization-id");
    if (
      !authResult &&
      apiKeyAuth === null &&
      options?.requireOrganization === false &&
      !namesScope
    ) {
      // The person alone. No default organization is looked up, so the
      // hosted rule (no scope named, none resolved) and the self-host
      // fallback give the same answer here.
      const resolved = await resolveSessionUser(request);
      if (!resolved) return c.json(UNAUTHORIZED, 401);
      if ("denied" in resolved) {
        return c.json(deniedBody(resolved.denied), 401);
      }
      c.set("unscopedPerson", resolved);
      return next();
    }
    if (!authResult) {
      const sessionAuth = await authenticateSession(request, requireWorkspace);
      if (sessionAuth && "denied" in sessionAuth) {
        // The build's session policy refused a valid session: an explicit
        // 401 with its reason, never the generic one.
        return c.json(deniedBody(sessionAuth.denied), 401);
      }
      authResult = sessionAuth;
    }

    if (!authResult) {
      return c.json(UNAUTHORIZED, 401);
    }
    c.set("auditCaller", authResult);

    // Keys: a session-only route refuses every key, and a managing key
    // must carry the route's permission. A session has no permission list:
    // it may do everything its person can.
    if (options?.keys === false && authResult.scope !== "session") {
      return c.json(FORBIDDEN_SESSION_ONLY, 403);
    }
    const needed = options?.permission ?? "manage";
    if (authResult.permissions && !keyAllows(authResult.permissions, needed)) {
      return c.json(FORBIDDEN_KEY_PERMISSION, 403);
    }

    // The standing check, when the route names a minimum. The access check
    // answers for the organization of this auth context, never for one the
    // client sent. No standing (not a member, or suspended) is refused
    // first: a key carries its organization from its own row, so a departed
    // or suspended holder's key is fenced here on every request.
    if (minimumRole) {
      const userRole = await roleOf(
        authResult.userId,
        authResult.organizationId,
      );
      if (!userRole) {
        return c.json(FORBIDDEN_NOT_MEMBER, 403);
      }
      if (!roleAtLeast(userRole, minimumRole)) {
        return c.json(FORBIDDEN_INSUFFICIENT, 403);
      }
      authResult.role = userRole;
    }

    c.set("auth", authResult);
    recordRequestOrg(c.req.raw, authResult.organizationId);
    return next();
  });
};

export const authMiddleware = auth();

/**
 * For a route an agent reads as itself: a live agent session's token, or a
 * person (a key or a sign-in) with no vault named. A session token sets no
 * `auth`: the route behind this reads nothing of an organization. A token
 * that does not check out is 401, the same as a bad key.
 */
export const agentSessionOrPersonAuth = () => {
  const person = auth({ requireWorkspace: false });
  return createMiddleware<ApiEnv>(async (c, next) => {
    const bearer = apiKeyBearer(c.req.raw);
    if (bearer && parseCredential(bearer)?.kind === "agentSession") {
      return (await authenticateAgentSession(bearer))
        ? next()
        : c.json(UNAUTHORIZED, 401);
    }
    return person(c, next);
  });
};

/**
 * Session-only authentication with NO tenancy: sets `c.var.sessionUser` (the
 * person), never `auth` (the org/workspace). For account-level surfaces a
 * user must reach even when they belong to no organization — the org-scoped
 * `auth()` would 401 them, since it can only resolve a session through a
 * membership. API keys are refused outright: a key acts for a workspace or
 * an org, and the operations behind this middleware (deleting the account)
 * belong to the person alone.
 */
export const sessionAuth = () =>
  createMiddleware<ApiEnv>(async (c, next) => {
    if (apiKeyBearer(c.req.raw)) {
      return c.json(UNAUTHORIZED, 401);
    }
    const resolved = await resolveSessionUser(c.req.raw);
    if (!resolved) return c.json(UNAUTHORIZED, 401);
    if ("denied" in resolved) {
      return c.json(deniedBody(resolved.denied), 401);
    }
    c.set("sessionUser", resolved);
    return next();
  });

/**
 * The person alone, for a `/v2` route that has no organization to resolve
 * (taking up an invite: the caller belongs to none yet). It sets
 * `c.var.sessionUser` and never `auth`.
 *
 * A key is answered exactly as `auth({ keys: false })` answers it, in the
 * same order: the key is looked up first, one that does not check out is
 * 401, and one that does is 403 `session_required`. Then the session, its
 * user row and the sign-in policy, through the same `resolveSessionUser`
 * the organization path uses.
 *
 * Not `sessionAuth()` above, which answers 401 to every key: `/v1` keeps
 * that answer.
 */
export const personAuth = () =>
  createMiddleware<ApiEnv>(async (c, next) => {
    const keyAuth = await authenticateApiKey(c.req.raw, false, () =>
      clientAddress(c),
    );
    if (isAuthKeyTriesBlocked(keyAuth)) return tooManyAuthKeyTries(c, keyAuth);
    if (typeof keyAuth === "string") {
      // As `auth()`: strict mode refuses here. Without it the bearer is
      // not a session either, so the session read below finds none.
      if (getStrictApiKeyAuth()) {
        if (keyAuth === "agent-session-token") {
          return c.json(FORBIDDEN_AGENT_SESSION_TOKEN, 403);
        }
        if (keyAuth === "auth-key") return c.json(FORBIDDEN_IDENTITY, 403);
        return c.json(UNAUTHORIZED, 401);
      }
    } else if (keyAuth) {
      return c.json(FORBIDDEN_SESSION_ONLY, 403);
    }

    const resolved = await resolveSessionUser(c.req.raw);
    if (!resolved) return c.json(UNAUTHORIZED, 401);
    if ("denied" in resolved) {
      return c.json(deniedBody(resolved.denied), 401);
    }
    c.set("sessionUser", resolved);
    return next();
  });

export const requireWorkspaceId = (auth: AuthContext): string => {
  if (!auth.workspaceId)
    throw new ServiceError(
      "BAD_REQUEST",
      "X-Workspace-Id (formerly X-Project-Id) header is required",
    );
  return auth.workspaceId;
};
