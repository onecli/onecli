import { Hono } from "hono";
import { db, Prisma } from "@onecli/db";
import {
  getSessionProvider,
  getSessionEnforcer,
  getSessionThrottle,
} from "../providers";
import type { SessionUser } from "../providers/types";
import { withLegacyProjectId } from "../lib/legacy-project-compat";
import { logger } from "../lib/logger";
import { findUsableDefaultWorkspace } from "../services/default-workspace";
import {
  ensureUserOrganization,
  findUserFirstOrganizationId,
} from "../services/organization-service";
import { canUseVault } from "../providers/access-check";

/** Extra attributes to spread into the user upsert (create + update). */
type SessionAttributes = Record<string, unknown>;

/** The DB user a conflicting session's email already belongs to. */
export interface ExistingIdentity {
  id: string;
  email: string;
  externalAuthId: string;
}

/** Single user-facing message for a rejected identity relink (409). */
export const IDENTITY_CONFLICT_ERROR =
  "This email is already associated with a different sign-in identity. Sign in with your original method.";

export interface SessionHooks {
  getSessionAttributes(request: Request): SessionAttributes;
  /**
   * Reconcile pre-existing rows with this session's identity, before the user
   * row is resolved at all.
   *
   * Runs first because an edition may need to decide WHICH row this session
   * belongs to — the self-hosted upgrade path hands a pre-2.0 deployment's
   * data to the account that just registered, which changes what the lookup
   * below finds. Runs on every session, so it must be idempotent.
   *
   * Unlike `ensureSessionMembership`, a failure here is NOT best-effort: it
   * propagates. Continuing past a failed reconciliation would provision a
   * fresh empty organization and leave the real data stranded behind an
   * identity nothing points at any more — a state no later request could
   * repair. Failing the request keeps it retryable. The default is a no-op.
   */
  beforeIdentitySync(session: SessionUser): Promise<void>;
  /**
   * Fires once when the session upsert created a new user row — for every
   * flow, not just organic signups. A first sign-in that lost the race to
   * make the row (two tabs) did not make it and does not fire.
   * `context.bootstrappedOrg` says whether the default org bootstrap ran
   * for this user; editions use it to tell organic signups apart from users
   * the build places in an existing org.
   */
  onUserCreated(
    user: { email: string; name: string | null },
    attributes: SessionAttributes,
    context: { bootstrappedOrg: boolean },
  ): void;
  /**
   * Whether a user with no organization should be given one now.
   *
   * `context.isNewUser` says whether the person had no user row when THIS
   * request began: a first sign-in. Two first sign-ins at once (two tabs)
   * both say true; the bootstrap is serialized per person, so only one of
   * them makes the organization and the other lands in it.
   * Editions differ on whether that matters: where the identity layer creates
   * the row before this endpoint ever sees it, requiring it would mean a user
   * whose provisioning failed could never be repaired.
   */
  shouldBootstrapOrg(
    request: Request,
    context: { isNewUser: boolean },
  ): boolean;
  augmentSessionResponse(userId: string): Promise<Record<string, unknown>>;
  /**
   * Decide what happens when a session's email already belongs to a user with
   * a DIFFERENT auth identity (`externalAuthId` mismatch): "link" re-points
   * the user to the session's identity; "reject" refuses the sign-in (409).
   * The default preserves the historical behavior (always link) — editions
   * with untrusted identity sources override this with a real policy.
   */
  resolveIdentityConflict(
    existing: ExistingIdentity,
    session: SessionUser,
  ): "link" | "reject" | Promise<"link" | "reject">;
  /**
   * Ensure the build's own org membership for the session's identity (a
   * hook that may add the user to an org) before the default org-bootstrap
   * decision. Runs on every session and must be idempotent and
   * non-throwing: membership is best-effort, session resolution is not.
   * The default is a no-op.
   */
  ensureSessionMembership(
    session: SessionUser,
    user: { id: string; email: string; name: string | null },
  ): Promise<void>;
}

const defaultHooks: SessionHooks = {
  getSessionAttributes: () => ({}),
  beforeIdentitySync: async () => {},
  onUserCreated: () => {},
  // Only a first sign-in: the historical behavior, kept as the default so
  // an edition that does not opt in is unaffected.
  shouldBootstrapOrg: (_request, { isNewUser }) => isNewUser,
  // A member with no vault of their own (they joined an organization, and
  // nothing is shared with them yet) is still in an organization. The
  // dashboard reads this to open that organization instead of asking them
  // to make one. Suspended-only users read as org-less.
  augmentSessionResponse: async (userId) => ({
    hasOrg: (await findUserFirstOrganizationId(userId)) !== null,
  }),
  resolveIdentityConflict: () => "link",
  ensureSessionMembership: async () => {},
};

let _hooks: SessionHooks = defaultHooks;

export const initSessionHooks = (hooks: Partial<SessionHooks>) => {
  _hooks = { ...defaultHooks, ...hooks };
};

/** What one session sync did, for the route to answer and for auth to use. */
export type SessionSyncResult =
  | { kind: "unauthenticated" }
  | { kind: "conflict" }
  | { kind: "denied"; error: string; code: string }
  | {
      kind: "synced";
      user: { id: string; email: string; name: string | null };
      workspace: { id: string; organizationId: string } | null;
      bootstrappedOrg: boolean;
    };

/** The user row a session's email already has, as the sync reads it. */
const readUserRow = (email: string) =>
  db.user.findUnique({
    where: { email },
    select: { id: true, email: true, externalAuthId: true, name: true },
  });

type UserRow = NonNullable<Awaited<ReturnType<typeof readUserRow>>>;

/** A write that met another row on one of the user row's unique columns. */
const isUniqueClash = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

/**
 * Decide on the row the session's email already has (if any), then write the
 * session's identity to it, or make it. "conflict" when the edition refuses
 * the identity.
 */
const writeUserRow = async (
  user: SessionUser,
  extra: SessionAttributes,
  existing: UserRow | null,
) => {
  if (existing && existing.externalAuthId !== user.id) {
    const decision = await _hooks.resolveIdentityConflict(existing, user);
    if (decision === "reject") return "conflict" as const;
  }

  return db.user.upsert({
    where: { email: user.email },
    create: {
      externalAuthId: user.id,
      email: user.email,
      name: user.name,
      lastLoginAt: new Date(),
      ...extra,
    },
    // The provider's name only fills a row that has none (one a directory
    // made without a name). A name the person saved (`PATCH /v2/me`)
    // survives every later sign-in.
    update: {
      externalAuthId: user.id,
      ...(existing?.name ? {} : { name: user.name }),
      lastLoginAt: new Date(),
      ...extra,
    },
    select: { id: true, email: true, name: true },
  });
};

/**
 * The session's user row, read, decided on and written.
 *
 * A person's first sign-in from two tabs at once runs this twice side by
 * side: both read no row and both insert. The insert that loses can meet the
 * other's row on a unique column (P2002) instead of updating it. That request
 * reads again and writes once more, now onto the row the other tab made,
 * deciding on that row like any other. Nothing else is retried: a clash on a
 * row this request already saw, or with no row under this email (the same
 * identity under another email), is a real error.
 *
 * `firstSignIn`: the person had no row when this request began. `madeRow`:
 * this request's write made it.
 */
const syncUserRow = async (user: SessionUser, extra: SessionAttributes) => {
  const existing = await readUserRow(user.email);
  try {
    const dbUser = await writeUserRow(user, extra, existing);
    if (dbUser === "conflict") return dbUser;
    return { dbUser, firstSignIn: !existing, madeRow: !existing };
  } catch (err) {
    if (existing || !isUniqueClash(err)) throw err;
    const madeByOther = await readUserRow(user.email);
    if (!madeByOther) throw err;
    const dbUser = await writeUserRow(user, extra, madeByOther);
    if (dbUser === "conflict") return dbUser;
    return { dbUser, firstSignIn: true, madeRow: false };
  }
};

/**
 * The auth -> DB sync for this request's session: the user row, edition
 * membership and policy, and the person's own organization when they have
 * none. Idempotent: a person already set up gets their workspace back and
 * nothing new is made. `GET /auth/session` answers with it, and session auth
 * runs it for a person who has no organization yet, so the first call after
 * sign-up works without the dashboard's session call.
 */
export const syncSessionIdentity = async (
  request: Request,
): Promise<SessionSyncResult> => {
  const session = getSessionProvider();
  const user = await session.getSession(request);
  if (!user || !user.email) return { kind: "unauthenticated" };

  // Before anything reads a user row: an edition may still be deciding
  // which row this identity owns (see the hook's contract).
  await _hooks.beforeIdentitySync(user);

  const extra = _hooks.getSessionAttributes(request);

  const synced = await syncUserRow(user, extra);
  if (synced === "conflict") return { kind: "conflict" };
  const { dbUser, firstSignIn, madeRow } = synced;

  // The build's membership hook runs before the default
  // workspace resolution so a just-created membership's workspace is what
  // the session lands on, and the bootstrap branch below skips itself.
  await _hooks.ensureSessionMembership(user, dbUser);

  // The build's session policy, after the membership hook, so a user it
  // just added is judged as a member. Denials MUST
  // return inline: a throw would land in the caller's catch as a 500.
  const enforcer = getSessionEnforcer();
  if (enforcer) {
    const denial = await enforcer(user, dbUser);
    if (denial) {
      return { kind: "denied", error: denial.error, code: denial.code };
    }
  }

  // Only a workspace the person can use is answered, and only that
  // one is seeded with a key. A workspace they created and were taken
  // off is not theirs to open.
  let defaultWorkspace = await findUsableDefaultWorkspace(dbUser.id);

  // `created` (not "the gate passed") feeds `onUserCreated`: a sync that
  // converged on a concurrent winner's org, or repaired a half-provisioned
  // one, must not re-announce the signup.
  let bootstrappedOrg = false;
  if (
    !defaultWorkspace &&
    _hooks.shouldBootstrapOrg(request, { isNewUser: firstSignIn })
  ) {
    const result = await ensureUserOrganization(dbUser.id, dbUser.email);
    // The bootstrap can hand back a workspace that already existed,
    // found by its creator. That one is checked like any other. It hands
    // back none for a person who joined an organization and made no vault.
    defaultWorkspace =
      result.workspace &&
      (result.created || (await canUseVault(dbUser.id, result.workspace)))
        ? result.workspace
        : null;
    bootstrappedOrg = result.created;
  }

  // This request's write made the user row. Fires outside the bootstrap
  // branch so a signup that skipped the bootstrap reaches the hook too.
  if (madeRow) {
    _hooks.onUserCreated({ email: dbUser.email, name: dbUser.name }, extra, {
      bootstrappedOrg,
    });
  }

  return {
    kind: "synced",
    user: dbUser,
    workspace: defaultWorkspace
      ? {
          id: defaultWorkspace.id,
          organizationId: defaultWorkspace.organizationId,
        }
      : null,
    bootstrappedOrg,
  };
};

/**
 * GET /auth/session
 *
 * Single endpoint that handles the full auth -> DB sync flow:
 * 1. Reads the auth session (cookie/token)
 * 2. Upserts the user in the database
 * 3. Ensures the user has an Organization + Workspace + ApiKey + Agent
 * 4. Returns the user profile with workspaceId
 *
 * The answer also carries `madeOwnOrganization: true` on the one request
 * whose bootstrap made the person's own organization, and no such field on
 * any other. A screen that welcomes a new account reads it. It says what
 * this request did, never who the person is, so nothing may gate access on
 * it. Every other answer is unchanged, field for field.
 *
 * Called by the login page after auth and by the dashboard layout on mount.
 * Returns 401 if no valid session exists.
 */
export const authSessionRoutes = () => {
  const app = new Hono();

  // Edition throttle (cloud: per-IP Redis limiter) ahead of the handler, so
  // a 429 precedes the session read and every bootstrap DB write. Resolved
  // at call time like every provider slot; the onprem default is null.
  app.get(
    "/",
    async (c, next) => {
      const throttle = getSessionThrottle();
      if (throttle) return throttle(c, next);
      await next();
    },
    async (c) => {
      try {
        const synced = await syncSessionIdentity(c.req.raw);
        if (synced.kind === "unauthenticated") {
          return c.json({ error: "Not authenticated" }, 401);
        }
        if (synced.kind === "conflict") {
          return c.json({ error: IDENTITY_CONFLICT_ERROR }, 409);
        }
        if (synced.kind === "denied") {
          return c.json({ error: synced.error, code: synced.code }, 401);
        }
        const { user: dbUser, workspace, bootstrappedOrg } = synced;

        if (workspace) {
          // `withLegacyProjectId` dual-emits `projectId` (rename compat, temporary).
          return c.json(
            withLegacyProjectId({
              id: dbUser.id,
              email: dbUser.email,
              name: dbUser.name,
              workspaceId: workspace.id,
              organizationId: workspace.organizationId,
              ...(bootstrappedOrg ? { madeOwnOrganization: true } : {}),
            }),
          );
        }

        const responseExtra = await _hooks.augmentSessionResponse(dbUser.id);

        const sessionPayload = {
          id: dbUser.id,
          email: dbUser.email,
          name: dbUser.name,
          ...responseExtra,
        };
        return c.json(withLegacyProjectId(sessionPayload));
      } catch (err) {
        logger.error(
          { err, route: "GET /v1/auth/session" },
          "session sync failed",
        );
        return c.json({ error: "Internal server error" }, 500);
      }
    },
  );

  return app;
};
