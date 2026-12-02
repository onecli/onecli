import { Hono } from "hono";
import { z } from "zod";
import { db } from "@onecli/db";
import type { ApiEnv } from "../types";
import { auth } from "../middleware/auth";
import { getSessionProvider } from "../providers";
import {
  createCliAuthSession,
  pollCliAuthSession,
  confirmCliAuthSession,
  firstRunVaultFor,
  isCliAuthSessionConfirmedBy,
  type ConfirmCliAuthInput,
} from "../services/cli-auth-service";
import { markOnboardingCompleteForUser } from "../services/onboarding-service";
import { appOrigin } from "../lib/public-origins";
import { isForeignOrigin } from "../lib/better-auth";
import { ServiceError } from "../services/errors";
import { withLegacyProjectLists } from "../lib/legacy-project-compat";
import { logger } from "../lib/logger";
import { requireRecentSignIn } from "../lib/recent-sign-in";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../lib/credentials";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../services/audit-service";
import { getUserOrgsWithWorkspaces } from "../services/workspace-service";
import { AGENT_LABEL_REGEX } from "../validations/agent";

const confirmBodySchema = z.object({ code: z.string().min(1).max(128) });

/** Which agent runs `onecli login`: the CLI's short label (claude, codex,
 *  ...), checked as an agent's kind is. Optional, and a label only. An odd
 *  one is dropped, not refused, so an older or newer CLI always gets its
 *  sign-in link. */
const sessionBodySchema = z.object({
  kind: z.string().regex(AGENT_LABEL_REGEX).optional().catch(undefined),
});

/**
 * Confirm's answer: `firstRunVaultId` only for a brand-new account, whose
 * browser goes on to the first-run steps of that vault (`firstRunVaultFor`).
 * Every other answer is `{ status: "ok" }`, as before. The key is made by
 * then, so a failed read only leaves the field out.
 */
const confirmedAnswer = async (confirm: ConfirmCliAuthInput) => {
  const firstRunVaultId = await firstRunVaultFor(confirm).catch((err) => {
    logger.warn({ err }, "cli auth first-run read failed");
    return null;
  });
  return { status: "ok", ...(firstRunVaultId ? { firstRunVaultId } : {}) };
};

export const cliAuthRoutes = () => {
  const app = new Hono<ApiEnv>();

  // POST /session
  app.post("/session", async (c) => {
    try {
      const body: unknown = await c.req.json().catch(() => ({}));
      const parsed = sessionBodySchema.safeParse(body ?? {});
      const kind = parsed.success ? (parsed.data.kind ?? null) : null;
      const result = await createCliAuthSession(appOrigin(), kind);
      return c.json(result);
    } catch (err) {
      logger.error({ err }, "cli auth session creation failed");
      return c.json({ error: "Failed to create session" }, 500);
    }
  });

  // GET /poll
  app.get("/poll", async (c) => {
    const code = c.req.query("code");
    if (!code) {
      return c.json({ error: "Missing code" }, 400);
    }

    try {
      const result = await pollCliAuthSession(code);
      return c.json(result);
    } catch (err) {
      if (err instanceof ServiceError && err.code === "NOT_FOUND") {
        return c.json({ status: "expired" });
      }
      return c.json({ error: "Internal server error" }, 500);
    }
  });

  // GET /options — the user's orgs + workspaces, so the confirm screen can let
  // them choose which workspace to connect the CLI to. Authenticates the user
  // inline: no workspace/org context exists yet, so the shared auth() middleware
  // (which requires one) can't be used here.
  app.get("/options", async (c) => {
    const sessionUser = await getSessionProvider().getSession(c.req.raw);
    if (!sessionUser) return c.json({ error: "Unauthorized" }, 401);

    const dbUser = await db.user.findUnique({
      where: { externalAuthId: sessionUser.id },
      select: { id: true },
    });
    if (!dbUser) return c.json({ error: "Unauthorized" }, 401);

    // `withLegacyProjectLists` dual-emits each org's workspaces under the
    // legacy `projects` key (rename compat, temporary).
    const organizations = await getUserOrgsWithWorkspaces(dbUser.id);
    return c.json({ organizations: withLegacyProjectLists(organizations) });
  });

  // POST /confirm: make a new managing key for the person in the chosen
  // organization (X-Organization-Id) and hand it to the terminal on its
  // first poll. Needs a session that confirmed it's them in the last 10
  // minutes, since it makes a key. No key may confirm: a key never makes a
  // key.
  app.post(
    "/confirm",
    auth({ requireWorkspace: false, keys: false }),
    async (c) => {
      try {
        // Browser-only endpoint: a present Origin must be one the auth layer
        // trusts (the resolved set: app origin, loopback twins, operator
        // extras, split-host api origin). Absent Origin still passes.
        if (isForeignOrigin(c.req.header("origin"))) {
          return c.json({ error: "Forbidden" }, 403);
        }

        const authCtx = c.get("auth");
        const fresh = await requireRecentSignIn(authCtx, c.req.raw);
        if (!fresh.ok) {
          return c.json(
            {
              error: {
                message: "Confirm it's you, then try again.",
                type: "authentication_error",
                code: "reauthentication_required",
              },
            },
            403,
          );
        }

        const parsed = confirmBodySchema.safeParse(
          await c.req.json().catch(() => null),
        );
        if (!parsed.success) {
          return c.json({ error: "Missing code" }, 400);
        }

        // A server setting is missing, not a bad request: 503, the status
        // the /v1 routes answer when the server is not ready (the CA routes).
        if (!canHashCredentials()) {
          return c.json({ error: CREDENTIAL_PEPPER_MISSING_MESSAGE }, 503);
        }

        // Fail closed: the key, the session hand-off and the audit row
        // commit together.
        const confirm = {
          code: parsed.data.code,
          organizationId: authCtx.organizationId,
          userId: authCtx.userId,
        };
        try {
          await withAuditTx(
            (tx) => confirmCliAuthSession(confirm, tx),
            (key) => ({
              organizationId: authCtx.organizationId,
              userId: authCtx.userId,
              userEmail: authCtx.userEmail,
              action: AUDIT_ACTIONS.CREATE,
              service: AUDIT_SERVICES.API_KEY,
              source: AUDIT_SOURCE.API,
              metadata: {
                keyId: key.id,
                name: key.name,
                createdVia: "cli_login",
              },
            }),
          );
        } catch (err) {
          // Confirmed already by this person, for this organization (a
          // second click, a reload): the same success, with no second key
          // and no second audit row. Any other conflict stays a refusal.
          const replay =
            err instanceof ServiceError &&
            err.code === "CONFLICT" &&
            (await isCliAuthSessionConfirmedBy(confirm));
          if (!replay) throw err;
          return c.json(await confirmedAnswer(confirm));
        }

        // Authenticating a no-key install script counts as running it, so
        // leave onboarding mode now, matching the keyed install and migrate
        // flows. Best-effort: it must never fail the confirmation.
        await markOnboardingCompleteForUser(authCtx.userId).catch(() => {});

        return c.json(await confirmedAnswer(confirm));
      } catch (err) {
        if (err instanceof ServiceError) {
          const status =
            err.code === "NOT_FOUND"
              ? 404
              : err.code === "CONFLICT"
                ? 409
                : 400;
          return c.json({ error: err.message }, status);
        }
        logger.error({ err }, "cli auth confirm failed");
        return c.json({ error: "Internal server error" }, 500);
      }
    },
  );

  return app;
};
