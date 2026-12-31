import { db } from "@onecli/db";
import type { AuthContext } from "../../providers";
import { canUseVault, roleAtLeast, roleOf } from "../../providers/access-check";
import { parseCredential } from "../../lib/credentials";
import {
  authenticateManagingKey,
  defaultWorkspaceIn,
} from "../../services/managing-key-service";
import type { ManagingKeyPrincipal } from "../../services/managing-key-service";
import { authenticateAgentSession } from "../../services/agent-session-auth";
import { checkIdentityKey } from "../../services/auth-key-check";
import type { CheckedIdentityKey } from "../../services/auth-key-check";
import type { AuthKeyRefusal } from "../../providers/types";
import { recordAuthKeyUse } from "../../services/identity-auth";
import type { IdentityPrincipal } from "../../services/identity-auth";
import { hasActiveMembership, resolveUserEmail } from "./resolve";

/**
 * API-key authentication result:
 *
 * - `AuthContext` — a valid key resolved its scope.
 * - `"missing-workspace"` — a *valid* org key (found + admin re-checked) hit a
 *   `requireWorkspace` route without an `X-Workspace-Id` header. Distinguished so
 *   strict mode can tell the caller to name a workspace — without misleading a
 *   revoked-key holder, and mirroring the gateway, whose header message also
 *   fires only after a successful key lookup.
 * - `"invalid-key"` — an `oc_` bearer was presented but failed authentication
 *   (unknown/revoked key, demoted holder, workspace outside the key's org, …).
 * - `"agent-session-token"`: a live agent session's token (`oc_agent_`),
 *   which is never a person's key. Strict mode answers 403, so its holder is not told
 *   to sign in again.
 * - `"auth-key"`: a machine's auth key (`oc_auth_`) that checks out, on a
 *   route that is not for an identity. Strict mode answers 403. A device's
 *   key (`oc_device_`) that checks out is its person's `AuthContext`.
 * - `AuthKeyTriesBlocked`: an auth key or a device key from an address that
 *   failed too often, or has too many tries in flight (`why`). The key was
 *   not looked up. Answered 429 in every mode.
 * - `null` — the request carried no `oc_` bearer at all (no header, another
 *   scheme, or a non-OneCLI token) — nothing here to authenticate.
 *
 * Non-strict callers treat every string result like `null` (fall through to
 * session auth); strict mode answers each with its own 401 or 403.
 */
export type ApiKeyAuthResult =
  | AuthContext
  | "missing-workspace"
  | "invalid-key"
  | "agent-session-token"
  | "auth-key"
  | AuthKeyTriesBlocked
  | null;

/** An auth key was sent from an address that must wait before it tries. */
export interface AuthKeyTriesBlocked {
  authKeyRetryAfterSeconds: number;
  why: AuthKeyRefusal;
}

export const isAuthKeyTriesBlocked = (
  result: ApiKeyAuthResult,
): result is AuthKeyTriesBlocked =>
  typeof result === "object" &&
  result !== null &&
  "authKeyRetryAfterSeconds" in result;

/**
 * The `oc_` bearer a request carries, or `null` when it presents none (no
 * header, another scheme, or a non-OneCLI token). The ONE definition of "is
 * this an API-key request" — shared by the key authenticator and the
 * session-only middleware that refuses keys. The scheme is read in any case
 * of letters, as HTTP has it (RFC 9110 §11.1) and as the gateway does.
 */
export const apiKeyBearer = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const token = /^bearer /i.test(header) ? header.slice(7).trim() : null;
  return token && token.startsWith("oc_") ? token : null;
};

/**
 * Whether an org key's person still holds admin or owner, asked of the
 * access check on every request, so a demotion or a suspension stops the
 * key at once.
 */
const stillAdmin = async (
  userId: string,
  organizationId: string,
): Promise<boolean> =>
  roleAtLeast(await roleOf(userId, organizationId), "admin");

/**
 * The auth context of a managing key. The key acts as its person: it stops
 * the moment they leave the organization, and reaches exactly the
 * workspaces they can open. A moved old `oc_` key stays on the one
 * workspace it reached. A moved old `oc_org_` key keeps its admin re-check.
 */
const managingKeyContext = async (
  key: ManagingKeyPrincipal,
  request: Request,
  requireWorkspace: boolean,
): Promise<ApiKeyAuthResult> => {
  if (!(await hasActiveMembership(key.userId, key.organizationId))) {
    return "invalid-key";
  }
  if (
    key.legacyScope === "organization" &&
    !(await stillAdmin(key.userId, key.organizationId))
  ) {
    return "invalid-key";
  }
  const pinned = key.legacyScope === "workspace" ? key.legacyWorkspaceId : null;
  if (key.legacyScope === "workspace" && !pinned) return "invalid-key";
  return personKeyContext(
    {
      userId: key.userId,
      userEmail: await resolveUserEmail(key.userId),
      organizationId: key.organizationId,
      keyId: key.id,
      permissions: key.permissions,
    },
    request,
    { requireWorkspace, pinned, defaultWorkspace: false },
  );
};

/**
 * The scope of a key that acts as its person: the workspace it is pinned
 * to, else the one the request names, else (for a device key on a
 * workspace route) the person's default workspace, since `onecli` sends no
 * header for "my own workspace". The workspace must be one the person can
 * use now.
 */
const personKeyContext = async (
  base: Omit<AuthContext, "workspaceId" | "scope">,
  request: Request,
  options: {
    requireWorkspace: boolean;
    pinned: string | null;
    defaultWorkspace: boolean;
  },
): Promise<ApiKeyAuthResult> => {
  const { userId, organizationId } = base;
  let workspaceId = options.pinned ?? request.headers.get("x-workspace-id");
  if (!workspaceId && options.requireWorkspace && options.defaultWorkspace) {
    workspaceId =
      (await defaultWorkspaceIn(userId, organizationId))?.id ?? null;
  }
  if (!workspaceId) {
    if (options.requireWorkspace) return "missing-workspace";
    return { ...base, workspaceId: undefined, scope: "organization" };
  }
  const workspace = await db.workspace.findFirst({
    where: { id: workspaceId, organizationId },
    select: { id: true, organizationId: true },
  });
  if (!workspace) return "invalid-key";
  if (!(await canUseVault(userId, workspace))) return "invalid-key";
  return {
    ...base,
    workspaceId: workspace.id,
    scope: options.pinned ? "workspace" : "organization",
  };
};

/**
 * The auth context of a device key: its person, with the device's rights
 * (`manage`, or none for a key that only starts agent sessions), and the
 * device named so a session the call starts is the device's. It stops the
 * moment its person leaves the organization or is suspended, as a managing
 * key does: the key's check already asked for the person's standing.
 */
const deviceKeyContext = async (
  principal: Extract<IdentityPrincipal, { kind: "device" }>,
  request: Request,
  requireWorkspace: boolean,
): Promise<ApiKeyAuthResult> => {
  const { userId, organizationId } = principal;
  const context = await personKeyContext(
    {
      userId,
      userEmail: await resolveUserEmail(userId),
      organizationId,
      device: { identityId: principal.identityId, keyId: principal.authKeyId },
      permissions: principal.permissions,
    },
    request,
    { requireWorkspace, pinned: null, defaultWorkspace: true },
  );
  if (typeof context === "object" && context !== null && "userId" in context) {
    recordAuthKeyUse(principal);
  }
  return context;
};

export const authenticateApiKey = async (
  request: Request,
  requireWorkspace: boolean,
  /** The caller's address. Read only for an auth key, where tries count. */
  address: () => string,
  /**
   * An identity key's check the route's own middleware already made for
   * this bearer, so a key is looked up once a request.
   */
  known?: CheckedIdentityKey,
): Promise<ApiKeyAuthResult> => {
  const token = apiKeyBearer(request);
  if (!token) return null;
  const checkIdentity = () =>
    known?.token === token ? known.check : checkIdentityKey(token, address);

  // A managing key (`oc_key_`), or an old `oc_` or `oc_org_` key, which is
  // stored as a managing key row that holds only its hash. Either is found
  // by that row or not at all: no key is stored as it is.
  const parsed = parseCredential(token);
  if (parsed?.kind === "key" || parsed?.kind === "legacy") {
    const principal = await authenticateManagingKey(token);
    return principal
      ? managingKeyContext(principal, request, requireWorkspace)
      : "invalid-key";
  }
  if (parsed?.kind === "agentSession") {
    // An agent session's token is never a person's key. One that checks
    // out is told so (a 403 upstream): signing in again would not help its
    // holder, and the answer says only what the holder already holds. One
    // that does not check out is a bad key like any other.
    return (await authenticateAgentSession(token))
      ? "agent-session-token"
      : "invalid-key";
  }
  if (parsed?.kind === "authKey") {
    // A machine's auth key is never a person's key either. One that
    // checks out, paused or not, is told this call is not for it. One that
    // does not is a bad key like any other, and counts as a failed try.
    const checked = await checkIdentity();
    if (checked?.is === "blocked") {
      return {
        authKeyRetryAfterSeconds: checked.retryAfterSeconds,
        why: checked.why,
      };
    }
    return checked ? "auth-key" : "invalid-key";
  }
  if (parsed?.kind === "device") {
    // A device key acts as its person, with the device's rights. One that
    // does not check out is a bad key like any other, and counts as a
    // failed try. A device paused before devices lost their pause works
    // nowhere: it can only be signed out.
    const checked = await checkIdentity();
    if (checked?.is === "blocked") {
      return {
        authKeyRetryAfterSeconds: checked.retryAfterSeconds,
        why: checked.why,
      };
    }
    if (checked?.is !== "works" || checked.principal.kind !== "device") {
      return "invalid-key";
    }
    return deviceKeyContext(checked.principal, request, requireWorkspace);
  }
  // An `oc_` token of no known shape: never a person's
  // key.
  return "invalid-key";
};
