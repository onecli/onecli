import { noRequestsClosedYet } from "../services/access-request-expiry";
import { Hono } from "hono";
import type { ApiEnv } from "../types";
import { auth } from "../middleware/auth";
import { getResourceHooks } from "../providers";
import {
  listSecrets,
  createSecret,
  isRotation,
  updateSecret,
  deleteSecret,
} from "../services/secret-service";
import { createSecretSchema, updateSecretSchema } from "../validations/secret";
import {
  withAudit,
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
} from "../services/audit-service";

// Org secrets are admin/owner-only — every route requires admin.
const admin = auth({ requireWorkspace: false, role: "admin" });

export const orgSecretRoutes = () => {
  const app = new Hono<ApiEnv>();

  app.get("/", admin, async (c) => {
    const authCtx = c.get("auth");
    const secrets = await listSecrets({
      organizationId: authCtx.organizationId,
    });
    return c.json(secrets);
  });

  app.post("/", admin, async (c) => {
    const authCtx = c.get("auth");
    // Plan quota rides the provider seam (cloud enforces, self-host no-op) —
    // the same hook the workspace secrets route uses.
    await getResourceHooks().beforeCreateSecret(authCtx.organizationId);

    const body = await c.req.json().catch(() => null);
    const parsed = createSecretSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid request body" },
        400,
      );
    }

    const secret = await withAudit(
      () =>
        createSecret({ organizationId: authCtx.organizationId }, parsed.data),
      (s) => ({
        organizationId: authCtx.organizationId,
        userId: authCtx.userId,
        userEmail: authCtx.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        metadata: {
          secretId: s.id,
          name: parsed.data.name,
          scope: "organization",
        },
      }),
    );
    return c.json(secret, 201);
  });

  app.patch("/:secretId", admin, async (c) => {
    const authCtx = c.get("auth");
    const secretId = c.req.param("secretId");
    const body = await c.req.json().catch(() => null);
    const parsed = updateSecretSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid request body" },
        400,
      );
    }

    await withAudit(
      () =>
        updateSecret(
          { organizationId: authCtx.organizationId },
          secretId,
          parsed.data,
          { userId: authCtx.userId },
        ),
      () => ({
        organizationId: authCtx.organizationId,
        userId: authCtx.userId,
        userEmail: authCtx.userEmail,
        // A new value is a rotation.
        action: isRotation(parsed.data)
          ? AUDIT_ACTIONS.ROTATE
          : AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        metadata: {
          secretId,
          scope: "organization",
          // A bare boolean, only when this write changed it.
          ...(parsed.data.allowPlainHttp !== undefined && {
            allowPlainHttp: parsed.data.allowPlainHttp,
          }),
        },
      }),
    );
    return c.json({ success: true });
  });

  app.delete("/:secretId", admin, async (c) => {
    const authCtx = c.get("auth");
    const secretId = c.req.param("secretId");
    const closed = noRequestsClosedYet();
    await withAudit(
      () =>
        deleteSecret(
          { organizationId: authCtx.organizationId },
          secretId,
          closed,
        ),
      () => ({
        organizationId: authCtx.organizationId,
        userId: authCtx.userId,
        userEmail: authCtx.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        metadata: {
          secretId,
          scope: "organization",
          closedRequests: closed.count,
        },
      }),
    );
    return c.body(null, 204);
  });

  return app;
};
