import { Hono } from "hono";
import type { ApiEnv } from "../types";
import { auth } from "../middleware/auth";
import {
  keyConnecting,
  SAVE_FAILED,
  serviceConnectReport,
} from "../services/service-connect-report";
import { getResourceHooks } from "../providers";
import {
  listSecrets,
  createSecret,
  isRotation,
  updateSecret,
  deleteSecret,
} from "../services/secret-service";
import {
  createSecretSchema,
  fromV1Secret,
  updateSecretSchema,
} from "../validations/secret";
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

    // An organization's key is in no vault, so a 1Password reference in it
    // is refused (`createSecret`): a source is connected to one vault.
    const input = fromV1Secret(parsed.data);
    const report = serviceConnectReport({
      userId: authCtx.userId,
      vaultId: null,
      service: keyConnecting(input),
    });
    const secret = await withAudit(
      () =>
        report.during(SAVE_FAILED, () =>
          createSecret({ organizationId: authCtx.organizationId }, input),
        ),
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
    report.connected();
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

    const input = fromV1Secret(parsed.data);
    await withAudit(
      () =>
        updateSecret(
          { organizationId: authCtx.organizationId },
          secretId,
          input,
          { userId: authCtx.userId },
        ),
      () => ({
        organizationId: authCtx.organizationId,
        userId: authCtx.userId,
        userEmail: authCtx.userEmail,
        // A new value is a rotation.
        action: isRotation(input) ? AUDIT_ACTIONS.ROTATE : AUDIT_ACTIONS.UPDATE,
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
    await withAudit(
      () => deleteSecret({ organizationId: authCtx.organizationId }, secretId),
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
        },
      }),
    );
    return c.body(null, 204);
  });

  return app;
};
