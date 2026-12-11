import { noRequestsClosedYet } from "../services/access-request-expiry";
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
import { createSecretSchema, updateSecretSchema } from "../validations/secret";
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

    await getResourceHooks().beforeCreateSecret(auth.organizationId);

    const workspaceId = requireWorkspaceId(auth);
    const secret = await withAudit(
      () =>
        createSecret(
          { workspaceId },
          parsed.data,
          // Recorded on the permission a new LLM key gets when the vault
          // had none (a custom secret starts with no level).
          auth.userId,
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
    await withAudit(
      () =>
        updateSecret({ workspaceId }, secretId, parsed.data, {
          userId: auth.userId,
        }),
      () => ({
        workspaceId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        // A new value is a rotation.
        action: isRotation(parsed.data)
          ? AUDIT_ACTIONS.ROTATE
          : AUDIT_ACTIONS.UPDATE,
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
    const closed = noRequestsClosedYet();
    await withAudit(
      () => deleteSecret({ workspaceId }, secretId, closed),
      () => ({
        workspaceId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        // The id only, never the name or the value.
        metadata: { secretId, closedRequests: closed.count },
      }),
    );
    // The audited write has flushed this vault at the gateway already.
    return c.body(null, 204);
  });

  return app;
};
