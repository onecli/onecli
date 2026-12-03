import { Hono, type Context } from "hono";
import { db } from "@onecli/db";
import type { ApiEnv } from "../types";
import { authMiddleware, requireWorkspaceId } from "../middleware/auth";
import {
  listConnections,
  listConnectionsByProvider,
  deleteConnection,
  promoteConnectionToOrganization,
  updateConnectionLabel,
} from "../services/connection-service";
import { roleAtLeast, roleOf } from "../providers/access-check";
import {
  withAudit,
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
} from "../services/audit-service";
import { removeAllBlocklistRules } from "../services/app-blocklist-service";
import { getApp } from "../apps/registry";
import {
  updateConnectionSchema,
  type UpdateConnectionInput,
} from "../validations/connection";
import { flushGatewayCache } from "../lib/gateway-invalidate";

type Auth = ApiEnv["Variables"]["auth"];

// Ownership: a workspace-scoped row in the caller's workspace, or an org-scoped
// row in the caller's organization (workspace members may manage org rows via
// the workspace surface — longstanding behavior).
const findOwnedConnection = (auth: Auth, connectionId: string) =>
  db.appConnection.findFirst({
    where: {
      deletedAt: null,
      id: connectionId,
      OR: [
        { workspaceId: requireWorkspaceId(auth) },
        ...(auth.organizationId
          ? [{ organizationId: auth.organizationId }]
          : []),
      ],
    },
    select: { scope: true, provider: true },
  });

/**
 * Disconnect flow shared by /v1/connections/:id and its legacy alias
 * /v1/apps/connections/:id — audit (auto-flushes), then blocklist cleanup
 * with a re-flush when the provider's last connection went away.
 * Returns false when the connection isn't owned by the caller (404).
 */
export const disconnectOwnedConnection = async (
  auth: Auth,
  connectionId: string,
): Promise<boolean> => {
  const connection = await findOwnedConnection(auth, connectionId);
  if (!connection) return false;

  const isOrg = connection.scope === "organization";
  const scope = isOrg
    ? { organizationId: auth.organizationId }
    : { workspaceId: requireWorkspaceId(auth) };
  await withAudit(
    () => deleteConnection(scope, connectionId),
    () => ({
      ...(isOrg
        ? { organizationId: auth.organizationId }
        : { workspaceId: requireWorkspaceId(auth) }),
      userId: auth.userId,
      userEmail: auth.userEmail,
      action: AUDIT_ACTIONS.DISCONNECT,
      service: AUDIT_SERVICES.APP_CONNECTION,
      source: AUDIT_SOURCE.API,
      metadata: isOrg
        ? { connectionId, scope: "organization" }
        : { connectionId },
    }),
  );

  const remaining = await listConnectionsByProvider(scope, connection.provider);
  if (remaining.length === 0) {
    await removeAllBlocklistRules(
      scope,
      connection.provider,
      getApp(connection.provider)?.blocklist ?? [],
    );
    // withAudit's flush ran before the blocklist cleanup — flush once more
    // so removed deny-rules can't linger in the gateway cache.
    if (isOrg) flushGatewayCache({ organizationId: auth.organizationId });
    else flushGatewayCache({ workspaceId: requireWorkspaceId(auth) });
  }

  return true;
};

/**
 * The answer when a non-admin asks to change an organization connection's
 * plain-http setting through a workspace route (403, the promote route's
 * shape).
 */
const PLAIN_HTTP_ORG_ADMIN_ONLY = {
  error: {
    code: "FORBIDDEN",
    message:
      "Only organization admins can change plain http for an organization connection",
  },
} as const;

/**
 * Update flow (rename and/or the plain-http setting) shared by
 * /v1/connections/:id and its legacy alias. Returns null when the
 * connection isn't owned by the caller (404). `withAudit` flushes the
 * gateway, so the setting reaches the next request.
 *
 * The plain-http setting on an organization row asks what
 * `/v1/org/connections/:id` asks: an organization admin. Through this
 * workspace route any member reaches organization rows (the rename keeps
 * that), so without the check a member could switch on plain http for
 * every workspace's agents. Returns "forbidden" then, before any write.
 */
const renameOwnedConnection = async (
  auth: Auth,
  connectionId: string,
  input: UpdateConnectionInput,
) => {
  const connection = await findOwnedConnection(auth, connectionId);
  if (!connection) return null;

  const isOrg = connection.scope === "organization";
  if (
    isOrg &&
    input.allowPlainHttp !== undefined &&
    !roleAtLeast(await roleOf(auth.userId, auth.organizationId), "admin")
  ) {
    return "forbidden" as const;
  }
  const scope = isOrg
    ? { organizationId: auth.organizationId }
    : { workspaceId: requireWorkspaceId(auth) };
  // A bare boolean, only when this write changed it.
  const plainHttp = input.allowPlainHttp !== undefined && {
    allowPlainHttp: input.allowPlainHttp,
  };

  return withAudit(
    () => updateConnectionLabel(scope, connectionId, input),
    () => ({
      ...(isOrg
        ? { organizationId: auth.organizationId }
        : { workspaceId: requireWorkspaceId(auth) }),
      userId: auth.userId,
      userEmail: auth.userEmail,
      action: AUDIT_ACTIONS.UPDATE,
      service: AUDIT_SERVICES.APP_CONNECTION,
      source: AUDIT_SOURCE.API,
      metadata: isOrg
        ? { connectionId, scope: "organization", ...plainHttp }
        : { connectionId, ...plainHttp },
    }),
  );
};

/**
 * PATCH a connection by id: rename it and/or set plain http. Mounted on
 * /v1/connections/:connectionId and its legacy alias under /v1/apps.
 */
export const patchOwnedConnection = async (c: Context<ApiEnv>) => {
  const parsed = updateConnectionSchema.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid request body" },
      400,
    );
  }
  const updated = await renameOwnedConnection(
    c.get("auth"),
    c.req.param("connectionId") ?? "",
    parsed.data,
  );
  if (!updated) {
    return c.json({ error: "Connection not found" }, 404);
  }
  if (updated === "forbidden") {
    return c.json(PLAIN_HTTP_ORG_ADMIN_ONLY, 403);
  }
  return c.json(updated);
};

// Connections as a top-level resource. The legacy /v1/apps/connections* paths
// remain as aliases (routes/apps.ts) sharing the cores above; unlike them,
// this surface filters via ?provider= (never the path — the single-segment
// GET slot stays reserved for get-by-id) and returns bare arrays.
export const connectionRoutes = () => {
  const app = new Hono<ApiEnv>();
  app.use("*", authMiddleware);

  // ── GET /connections?provider= ── list connections ─────────────────────
  app.get("/", async (c) => {
    const auth = c.get("auth");
    const provider = c.req.query("provider");
    const scope = {
      workspaceId: requireWorkspaceId(auth),
      organizationId: auth.organizationId,
    };
    const connections = provider
      ? await listConnectionsByProvider(scope, provider)
      : await listConnections(scope);
    return c.json(connections);
  });

  // ── PATCH /connections/:connectionId ── rename / plain-http setting ───
  app.patch("/:connectionId", patchOwnedConnection);

  // ── POST /connections/:connectionId/promote ── move up to the org ──────
  // Org admins only: an org connection is visible to every workspace.
  app.post("/:connectionId/promote", async (c) => {
    const auth = c.get("auth");
    const workspaceId = requireWorkspaceId(auth);
    const role = await roleOf(auth.userId, auth.organizationId);
    if (!roleAtLeast(role, "admin")) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "Only organization admins can share a connection",
          },
        },
        403,
      );
    }
    const connectionId = c.req.param("connectionId");
    const updated = await withAudit(
      () =>
        promoteConnectionToOrganization(
          workspaceId,
          auth.organizationId,
          connectionId,
        ),
      () => ({
        organizationId: auth.organizationId,
        workspaceId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        service: AUDIT_SERVICES.APP_CONNECTION,
        source: AUDIT_SOURCE.API,
        metadata: {
          connectionId,
          change: "promoted_to_organization",
          fromWorkspaceId: workspaceId,
        },
      }),
    );
    return c.json(updated);
  });

  // ── DELETE /connections/:connectionId ── disconnect ────────────────────
  app.delete("/:connectionId", async (c) => {
    const auth = c.get("auth");
    const connectionId = c.req.param("connectionId");
    const deleted = await disconnectOwnedConnection(auth, connectionId);
    if (!deleted) {
      return c.json({ error: "Connection not found" }, 404);
    }
    return c.body(null, 204);
  });

  return app;
};
