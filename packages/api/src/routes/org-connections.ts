import { noRequestsClosedYet } from "../services/access-request-expiry";
import { Hono } from "hono";
import type { ApiEnv } from "../types";
import { auth } from "../middleware/auth";
import {
  listConnections,
  listConnectionsByProvider,
  deleteConnection,
  updateConnectionLabel,
} from "../services/connection-service";
import { removeAllBlocklistRules } from "../services/app-blocklist-service";
import { getApp } from "../apps/registry";
import { updateConnectionSchema } from "../validations/connection";
import { db } from "@onecli/db";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import {
  withAudit,
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
} from "../services/audit-service";

// Org connections are admin/owner-only.
const admin = auth({ requireWorkspace: false, role: "admin" });

/**
 * Org connections as a top-level resource. Mounted twice: canonically at
 * /v1/org/connections, and at /connections inside /v1/org/apps so the legacy
 * /v1/org/apps/connections* paths keep working for deployed CLIs — one
 * router, zero drift. GET /:provider is itself legacy (ancient CLIs called
 * /v1/org/connections/:provider); new callers filter with ?provider=.
 */
export const orgConnectionRoutes = () => {
  const app = new Hono<ApiEnv>();

  // ── GET /org/connections?provider= ── list org connections ─────────────
  app.get("/", admin, async (c) => {
    const authCtx = c.get("auth");
    const provider = c.req.query("provider");
    const connections = provider
      ? await listConnectionsByProvider(
          { organizationId: authCtx.organizationId },
          provider,
        )
      : await listConnections({ organizationId: authCtx.organizationId });
    return c.json(connections);
  });

  // Legacy filter-in-path variant — kept for deployed CLIs.
  app.get("/:provider", admin, async (c) => {
    const authCtx = c.get("auth");
    const provider = c.req.param("provider");
    const connections = await listConnectionsByProvider(
      { organizationId: authCtx.organizationId },
      provider,
    );
    return c.json(connections);
  });

  app.delete("/:connectionId", admin, async (c) => {
    const authCtx = c.get("auth");
    const connectionId = c.req.param("connectionId");
    const organizationId = authCtx.organizationId;

    const conn = await db.appConnection.findFirst({
      where: {
        deletedAt: null,
        id: connectionId,
        organizationId,
        scope: "organization",
      },
      select: { provider: true },
    });

    const closed = noRequestsClosedYet();
    await withAudit(
      () =>
        deleteConnection({ organizationId }, connectionId, undefined, closed),
      () => ({
        organizationId,
        userId: authCtx.userId,
        userEmail: authCtx.userEmail,
        action: AUDIT_ACTIONS.DISCONNECT,
        resource: AUDIT_RESOURCES.APP_CONNECTION,
        source: AUDIT_SOURCE.API,
        metadata: {
          connectionId,
          scope: "organization",
          closedRequests: closed.count,
        },
      }),
    );

    if (conn) {
      const remaining = await listConnectionsByProvider(
        { organizationId },
        conn.provider,
      );
      if (remaining.length === 0) {
        await removeAllBlocklistRules(
          { organizationId },
          conn.provider,
          getApp(conn.provider)?.blocklist ?? [],
        );
        // withAudit's flush ran before the blocklist cleanup — flush once
        // more so removed deny-rules can't linger in the gateway cache.
        flushGatewayCache({ organizationId });
      }
    }

    return c.body(null, 204);
  });

  app.patch("/:connectionId", admin, async (c) => {
    const authCtx = c.get("auth");
    const connectionId = c.req.param("connectionId");
    const organizationId = authCtx.organizationId;

    const parsed = updateConnectionSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid request body" },
        400,
      );
    }
    const input = parsed.data;

    // withAudit flushes the org's gateway cache, so the setting reaches the
    // next request.
    const updated = await withAudit(
      () => updateConnectionLabel({ organizationId }, connectionId, input),
      () => ({
        organizationId,
        userId: authCtx.userId,
        userEmail: authCtx.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.APP_CONNECTION,
        source: AUDIT_SOURCE.API,
        metadata: {
          connectionId,
          scope: "organization",
          // A bare boolean, only when this write changed it.
          ...(input.allowPlainHttp !== undefined && {
            allowPlainHttp: input.allowPlainHttp,
          }),
        },
      }),
    );
    return c.json(updated);
  });

  return app;
};
