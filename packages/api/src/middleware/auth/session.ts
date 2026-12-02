import { db } from "@onecli/db";
import type { AuthContext, SessionDenial } from "../../providers";
import { getSessionProvider, getSessionEnforcer } from "../../providers";
import { syncSessionIdentity } from "../../routes/auth-session";
import { logger } from "../../lib/logger";
import {
  mayFallBackToDefault,
  resolveDefaultOrganizationId,
  resolveOrganizationId,
  resolveOrganizationIdFromWorkspace,
  resolveWorkspaceId,
} from "./resolve";

/**
 * Session auth outcome: an AuthContext, `null` (no/unusable session — falls
 * through to the generic 401), or `{ denied }` when the edition's session
 * enforcer rejected an otherwise-valid session (mapped to an explicit 401 by
 * the auth middleware — mirrors authenticateApiKey's sentinel returns).
 */
export type SessionAuthResult = AuthContext | { denied: SessionDenial } | null;

/** The person behind a session, before any tenancy is resolved. */
export interface SessionUserContext {
  userId: string;
  userEmail: string;
}

export type SessionUserResult =
  | SessionUserContext
  | { denied: SessionDenial }
  | null;

/**
 * The tenancy-free half of session auth: the session provider's user, their
 * DB row, and the build's session policy (a hook that may refuse a valid
 * session; none by default). Shared
 * by `authenticateSession` (which goes on to resolve a workspace/org) and the
 * session-only surfaces that deliberately have NO tenancy — account-level
 * routes must keep working for a user who belongs to no organization at all.
 */
export const resolveSessionUser = async (
  request: Request,
): Promise<SessionUserResult> => {
  const session = getSessionProvider();
  const user = await session.getSession(request);
  if (!user) return null;

  const dbUser = await db.user.findUnique({
    where: { externalAuthId: user.id },
    select: { id: true, email: true },
  });
  if (!dbUser) return null;

  // The build's session policy, before workspace resolution, so a refused
  // session fails early and explicitly.
  const enforcer = getSessionEnforcer();
  if (enforcer) {
    const denial = await enforcer(user, dbUser);
    if (denial) return { denied: denial };
  }

  return { userId: dbUser.id, userEmail: user.email };
};

export const authenticateSession = async (
  request: Request,
  requireWorkspace: boolean,
): Promise<SessionAuthResult> => {
  const resolved = await resolveSessionUser(request);
  if (!resolved || "denied" in resolved) return resolved;
  const scoped = await scopeSession(request, resolved, requireWorkspace);
  if (scoped || !mayFallBackToDefault(request)) return scoped;

  // A person with a valid session and no organization at all: on a
  // self-host that is a first call after sign-up that came before the
  // dashboard's `GET /auth/session`. Run the same sync that route runs
  // (idempotent, and the only place an account is provisioned), then
  // resolve again. A person already set up never reaches this.
  let synced: Awaited<ReturnType<typeof syncSessionIdentity>>;
  try {
    synced = await syncSessionIdentity(request);
  } catch (err) {
    // Answered as before this ran: not signed in to anything usable (401),
    // never a 500 that says why.
    logger.error({ err }, "first-call session sync failed");
    return null;
  }
  if (synced.kind === "denied") {
    return { denied: { error: synced.error, code: synced.code } };
  }
  if (synced.kind !== "synced" || !synced.workspace) return null;
  return scopeSession(request, resolved, requireWorkspace);
};

const scopeSession = async (
  request: Request,
  resolved: { userId: string; userEmail: string },
  requireWorkspace: boolean,
): Promise<AuthContext | null> => {
  const { userId, userEmail } = resolved;

  const workspaceId = await resolveWorkspaceId(request, userId);

  if (!workspaceId && requireWorkspace) return null;

  if (workspaceId) {
    const organizationId =
      await resolveOrganizationIdFromWorkspace(workspaceId);
    if (!organizationId) return null;

    return {
      userId,
      userEmail,
      workspaceId,
      organizationId,
      scope: "session",
    };
  }

  const organizationId =
    (await resolveOrganizationId(request, userId)) ??
    (await resolveDefaultOrganizationId(request, userId));
  if (!organizationId) return null;

  return {
    userId,
    userEmail,
    workspaceId: undefined,
    organizationId,
    scope: "session",
  };
};
