import { Hono } from "hono";
import type { ApiEnv } from "../types";
import { authMiddleware, requireWorkspaceId } from "../middleware/auth";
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
import { assertMaySetSource } from "../services/key-source-service";
import {
  keyConnecting,
  SAVE_FAILED,
  serviceConnectReport,
} from "../services/service-connect-report";
import { getResourceHooks } from "../providers";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAudit,
} from "../services/audit-service";

export const secretRoutes = () => {
  const app = new Hono<ApiEnv>();
  app.use("*", authMiddleware);

  // GET /secrets
  app.get("/", async (c) => {
    const auth = c.get("auth");
    const secrets = await listSecrets({
      workspaceId: requireWorkspaceId(auth),
      organizationId: auth.organizationId,
    });
    return c.json(secrets);
  });

  // POST /secrets
  app.post("/", async (c) => {
    const auth = c.get("auth");
    const body = await c.req.json().catch(() => null);
    const parsed = createSecretSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid request body" },
        400,
      );
    }

    const workspaceId = requireWorkspaceId(auth);
    const input = fromV1Secret(parsed.data);
    // A 1Password reference points the key at an item: as on `/v2`, for
    // who manages the vault, from a 1Password it has connected.
    if (input.source) {
      await assertMaySetSource(auth, workspaceId, input.source.provider);
    }

    const report = serviceConnectReport({
      userId: auth.userId,
      vaultId: workspaceId,
      service: keyConnecting(input),
    });
    await report.during(SAVE_FAILED, () =>
      getResourceHooks().beforeCreateSecret(auth.organizationId),
    );

    const secret = await withAudit(
      () =>
        report.during(SAVE_FAILED, () =>
          createSecret(
            { workspaceId },
            input,
            // Recorded on the permission a new LLM key gets when the vault
            // had none (a custom secret starts with no level).
            auth.userId,
          ),
        ),
      (created) => ({
        workspaceId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        // Ids and names only, never the value.
        metadata: {
          secretId: created.id,
          name: parsed.data.name,
          type: parsed.data.type,
        },
      }),
    );
    report.connected();
    // The audited write has flushed this vault at the gateway already.
    return c.json(secret, 201);
  });

  // PATCH /secrets/:secretId
  app.patch("/:secretId", async (c) => {
    const auth = c.get("auth");
    const secretId = c.req.param("secretId");
    const body = await c.req.json().catch(() => null);
    const parsed = updateSecretSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid request body" },
        400,
      );
    }

    const workspaceId = requireWorkspaceId(auth);
    const input = fromV1Secret(parsed.data);
    if (input.source) {
      await assertMaySetSource(auth, workspaceId, input.source.provider);
    }
    await withAudit(
      () =>
        updateSecret({ workspaceId }, secretId, input, {
          userId: auth.userId,
        }),
      () => ({
        workspaceId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        // A new value is a rotation.
        action: isRotation(input) ? AUDIT_ACTIONS.ROTATE : AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        // Ids only, never the value. The plain-http setting as a bare
        // boolean, and only when this write changed it.
        metadata: {
          secretId,
          ...(parsed.data.allowPlainHttp !== undefined && {
            allowPlainHttp: parsed.data.allowPlainHttp,
          }),
        },
      }),
    );
    // The audited write has flushed this vault at the gateway already.
    return c.json({ success: true });
  });

  // DELETE /secrets/:secretId
  app.delete("/:secretId", async (c) => {
    const auth = c.get("auth");
    const secretId = c.req.param("secretId");
    const workspaceId = requireWorkspaceId(auth);
    await withAudit(
      () => deleteSecret({ workspaceId }, secretId),
      () => ({
        workspaceId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        // The id only, never the name or the value.
        metadata: { secretId },
      }),
    );
    // The audited write has flushed this vault at the gateway already.
    return c.body(null, 204);
  });

  return app;
};
