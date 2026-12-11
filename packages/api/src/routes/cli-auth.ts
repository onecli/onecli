import { Hono } from "hono";
import { z } from "zod";
import { db } from "@onecli/db";
import type { ApiEnv } from "../types";
import { auth } from "../middleware/auth";
import { getSessionProvider } from "../providers";
import {
  cliAuthAsksUseOnly,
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
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  withAuditTx,
  writeAuditRowOrThrow,
} from "../services/audit-service";
import { getUserOrgsWithWorkspaces } from "../services/workspace-service";
import { KIND_LABEL_REGEX } from "../validations/identifier";
import { sessionNameSchema } from "../lib/openapi/agent-sessions";
import { MAX_IDENTITY_NAME_LENGTH } from "../services/identity-service";

const confirmBodySchema = z.object({ code: z.string().min(1).max(128) });

/** Which agent runs `onecli login`: the CLI's short label (claude, codex,
 *  ...), checked as an agent's kind is. Optional, and a label only. An odd
 *  one is dropped, not refused, so an older or newer CLI always gets its
 *  sign-in link. `use_only` (`onecli login --use-only`): the computer gets
 *  no API key. Anything but `true` reads as false, for the same reason.
 *  `computer_name` is a label too, shown to people as a session's name is,
 *  so it is checked as one, within an identity's length. `identity_id` is
 *  the computer the terminal says it already is: a hint the confirm checks
 *  against the person, so here it only has to be an id's size. */
const sessionBodySchema = z.object({
  kind: z.string().regex(KIND_LABEL_REGEX).optional().catch(undefined),
  use_only: z.boolean().optional().catch(undefined),
  computer_name: sessionNameSchema
    .max(MAX_IDENTITY_NAME_LENGTH)
    .optional()
    .catch(undefined),
  identity_id: z.string().min(1).max(64).optional().catch(undefined),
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
      const asked = parsed.success ? parsed.data : {};
      const result = await createCliAuthSession(appOrigin(), {
        agentKind: asked.kind ?? null,
        useOnly: asked.use_only === true,
        computerName: asked.computer_name ?? null,
        identityId: asked.identity_id ?? null,
      });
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
  // them choose which workspace to connect the CLI to, and with `?code=`
  // whether that terminal asked for no API key, so the screen says so
  // before they confirm. Authenticates the user inline: no workspace/org
  // context exists yet, so the shared auth() middleware (which requires one)
  // can't be used here.
  app.get("/options", async (c) => {
    const sessionUser = await getSessionProvider().getSession(c.req.raw);
    if (!sessionUser) return c.json({ error: "Unauthorized" }, 401);

    const dbUser = await db.user.findUnique({
      where: { externalAuthId: sessionUser.id },
      select: { id: true },
    });
    if (!dbUser) return c.json({ error: "Unauthorized" }, 401);

    const code = confirmBodySchema.shape.code.safeParse(c.req.query("code"));
    const [organizations, useOnly] = await Promise.all([
      getUserOrgsWithWorkspaces(dbUser.id),
      code.success ? cliAuthAsksUseOnly(code.data) : false,
    ]);
    // `withLegacyProjectLists` dual-emits each org's workspaces under the
    // legacy `projects` key (rename compat, temporary).
    return c.json({
      organizations: withLegacyProjectLists(organizations),
      useOnly,
    });
  });

  // POST /confirm: keep or make the person's computer in the chosen
  // organization (X-Organization-Id), make its auth key and, for a plain
  // sign-in, an API key, and hand both to the terminal on its first poll.
  // Needs a session that confirmed it's them in the last 10 minutes, since
  // it makes keys. No key may confirm: a key never makes a key.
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

        // Fail closed: the computer, the keys, the session hand-off and
        // their audit rows commit together.
        const confirm = {
          code: parsed.data.code,
          organizationId: authCtx.organizationId,
          userId: authCtx.userId,
        };
        try {
          // One row for each thing made. A computer has no vault, so its
          // rows name the organization only. Ids and names: never a token.
          const made = {
            organizationId: authCtx.organizationId,
            userId: authCtx.userId,
            userEmail: authCtx.userEmail,
            action: AUDIT_ACTIONS.CREATE,
            source: AUDIT_SOURCE.API,
          };
          await withAuditTx(
            async (tx) => {
              const confirmed = await confirmCliAuthSession(confirm, tx);
              const { computer, apiKey } = confirmed;
              if (computer.made) {
                await writeAuditRowOrThrow(tx, {
                  ...made,
                  status: AUDIT_STATUS.SUCCESS,
                  resource: AUDIT_RESOURCES.IDENTITY,
                  metadata: {
                    identityId: computer.id,
                    name: computer.name,
                    kind: "computer",
                    createdVia: "cli_login",
                  },
                });
              }
              if (apiKey) {
                await writeAuditRowOrThrow(tx, {
                  ...made,
                  status: AUDIT_STATUS.SUCCESS,
                  resource: AUDIT_RESOURCES.API_KEY,
                  metadata: {
                    keyId: apiKey.id,
                    name: apiKey.name,
                    createdVia: "cli_login",
                  },
                });
              }
              return confirmed;
            },
            ({ computer, authKey, revokedAuthKeyCount }) => ({
              ...made,
              resource: AUDIT_RESOURCES.AUTH_KEY,
              metadata: {
                authKeyId: authKey.id,
                name: authKey.name,
                identityId: computer.id,
                createdVia: "cli_login",
                // The computer's earlier auth keys, which this one replaced.
                ...(revokedAuthKeyCount > 0 ? { revokedAuthKeyCount } : {}),
              },
            }),
          );
        } catch (err) {
          // Confirmed already by this person, for this organization (a
          // second click, a reload): the same success, with no second
          // computer, key or audit row. Any other conflict stays a refusal.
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
