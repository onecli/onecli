import type { CryptoService } from "../lib/crypto-types";
import type { AppDefinition } from "../apps/types";
import type { ResolvedAppCredentials } from "../apps/resolve-credentials";

export type OrgRole = "owner" | "admin" | "member";

/** The order of standings in an organization, highest first. Shared by every build. */
export const ROLE_ORDER: Record<OrgRole, number> = {
  owner: 3,
  admin: 2,
  member: 1,
};

/**
 * How the caller authenticated. A `workspace` key is bound to a single workspace and
 * is confined to it on workspace-management routes; `organization` keys and user
 * `session`s carry the user's full org-wide authority. Set by the auth middleware.
 */
export type AuthScope = "workspace" | "organization" | "session";

/**
 * What a managing key may do. `manage`: every call that takes a key, except
 * listing and answering approvals. `approve`: listing and answering
 * approvals only. A session-only call (`keys: false`) refuses every key.
 */
export const KEY_PERMISSIONS = ["manage", "approve"] as const;
export type KeyPermission = (typeof KEY_PERMISSIONS)[number];

export interface AuthContext {
  userId: string;
  userEmail: string;
  workspaceId?: string;
  organizationId: string;
  role?: OrgRole;
  scope?: AuthScope;
  /** The managing key's id, when the caller used one. Safe to log. */
  keyId?: string;
  /**
   * What the key may do, when the caller used a key. Unset for a signed-in
   * session, which may do everything its person can.
   */
  permissions?: readonly KeyPermission[];
}

export interface SessionUser {
  id: string;
  email: string;
  name?: string;
  /**
   * Whether the auth provider proved ownership of `email` (e.g. a verified
   * email claim). Optional — providers that don't know leave it unset.
   */
  emailVerified?: boolean;
  /**
   * Federated IdP name for this session (e.g. "Google"); null/unset for
   * native sign-ins or providers that don't distinguish.
   */
  federatedProvider?: string | null;
  /**
   * ALL federated IdP names attached to this session's identity, in token
   * order. A profile linked to several IdPs carries every provider here
   * while `federatedProvider` only sees the first — consumers deciding on
   * identity trust must scan this array. Empty/unset for native sign-ins.
   */
  identityProviders?: string[];
}

export interface SessionProvider {
  getSession(request: Request): Promise<SessionUser | null>;
}

/** A vault and its organization: what every "may this person use it" question names. */
export interface WorkspaceRef {
  readonly id: string;
  readonly organizationId: string;
}

/** An explicit session rejection: the message shown to the user + a stable code. */
export interface SessionDenial {
  error: string;
  code: string;
}

/**
 * Edition policy applied to every AUTHENTICATED session at resolution time
 * (installed by the build, if any). Runs after the user upsert/JIT membership;
 * returning a denial rejects the session with 401 + the denial body. The
 * public build registers none: sessions are always allowed there.
 */
export type SessionEnforcer = (
  session: SessionUser,
  user: { id: string; email: string },
) => Promise<SessionDenial | null>;

/**
 * Edition throttle applied to /auth/session BEFORE the session read, so a
 * refusal (429) precedes every DB write the bootstrap performs. Cloud injects
 * the per-IP Redis limiter; never registered in OSS — self-host requests are
 * never throttled here.
 */
export type SessionThrottle = import("hono").MiddlewareHandler;

/**
 * Edition throttle in front of the `/v2/agent-signups` calls that need no
 * sign-in (start a sign-up, collect its credential). A refusal (429) comes
 * before the handler opens a transaction. The hosted build injects the
 * per-address Redis limiter. With no hook there is none.
 */
export type SignupThrottle = import("hono").MiddlewareHandler;

export interface OAuthOrgHandlers {
  tryHandleOrgAuthorize: (
    auth: AuthContext,
    c: import("hono").Context,
    provider: string,
  ) => Promise<Response | null>;
  tryHandleOrgCallback: (
    request: Request,
    provider: string,
  ) => Promise<Response | null>;
  tryHandleOrgConnect: (
    auth: AuthContext,
    request: Request,
    provider: string,
    credentials: Record<string, unknown>,
    options?: {
      scopes?: string[];
      metadata?: Record<string, unknown>;
      label?: string;
    },
    connectionId?: string,
    fields?: Record<string, string>,
  ) => Promise<Response | null>;
}

/**
 * Org-level app-config reads backing the workspace → org → env credential
 * fallback. Shared across editions: the implementation rides the DB client,
 * so it is boot-injected by `ensureEditionDefaults()` on every server (never
 * statically imported here — the providers barrel is client-reachable).
 */
export interface OrgAppConfigProvider {
  /** Org-row-or-env credential resolution (mirrors the workspace resolver). */
  resolveCredentials(
    organizationId: string,
    app: AppDefinition,
  ): Promise<ResolvedAppCredentials | null>;
  /** The org's enabled config for one provider, if any. */
  getEnabledConfig(
    organizationId: string,
    provider: string,
  ): Promise<{ hasCredentials: boolean } | null>;
  /** All enabled org configs, keyed by provider. */
  listEnabledConfigs(
    organizationId: string,
  ): Promise<Record<string, { hasCredentials: boolean }>>;
}

/**
 * App-availability reads backing the connect-picker filter. Only a build
 * with an org app allowlist (toggle + per-principal grants) installs one;
 * without it every app is available (the picker is unfiltered). The TS mirror of the
 * gateway's availability read — the same enforcement the gateway
 * applies at runtime, surfaced to the UI.
 */
export interface AppFilter {
  /**
   * The app-provider ids available to a workspace, or `null` when availability is
   * unrestricted (the org is in "open" mode) — the caller then treats every app
   * as available. Scoped to the acting org; never leaks other orgs' grants.
   */
  getAvailableProviders(
    workspaceId: string,
    organizationId: string,
  ): Promise<string[] | null>;
}

export type { CryptoService, AppDefinition };
