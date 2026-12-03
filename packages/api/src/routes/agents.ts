import { Hono } from "hono";
import type { ApiEnv } from "../types";
import { authMiddleware, requireWorkspaceId } from "../middleware/auth";
import { apiError } from "../middleware/error-handler";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  recordAuditEvent,
} from "../services/audit-service";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import {
  getAgentDetail,
  updateAgent,
  deleteAgent,
} from "../services/agent-service";
import { updateAgentSchema } from "../validations/agent";
import {
  setAgentImage,
  clearAgentImage,
  MAX_AGENT_IMAGE_BYTES,
} from "../services/agent-image-service";
import { readCappedBinaryBody } from "../lib/request-body";
import { ServiceError } from "../services/errors";

export const agentRoutes = () => {
  const app = new Hono<ApiEnv>();
  app.use("*", authMiddleware);

  // The list and the create of 2.x, removed in 3.0. An agent connects to a
  // vault now (`POST /v2/agents`, or a connect token from
  // `POST /v2/vaults/{id}/connect-tokens`), and `GET /v2/agents` lists them.
  // 410, not a silent 404, so an old client reads where they went.
  app.on(["GET", "POST"], "/", () => {
    throw new ServiceError(
      "GONE",
      "GET and POST /v1/agents were removed in OneCLI 3.0: an agent connects " +
        "to a vault (POST /v2/agents, or a connect token from " +
        "POST /v2/vaults/{id}/connect-tokens), and GET /v2/agents lists them.",
    );
  });

  // The default-agent concept is retired: nothing is seeded, every agent is
  // deletable, and no agent is a default. These tombstones live HERE, not
  // in `removed-routes.ts`, because that router is mounted last: `/:agentId`
  // below would swallow `/default` before a shim ever saw it. 410 over a
  // silent 404 so a stale client reads why.
  app.all("/default", () => {
    throw new ServiceError(
      "GONE",
      "GET /v1/agents/default was removed: the default-agent concept is " +
        "retired. GET /v2/agents lists the agents of a vault.",
    );
  });
  app.all("/:agentId/set-default", () => {
    throw new ServiceError(
      "GONE",
      "POST /v1/agents/:agentId/set-default was removed: the default-agent " +
        "concept is retired.",
    );
  });

  // GET /agents/:agentId
  app.get("/:agentId", async (c, next) => {
    const agentId = c.req.param("agentId");
    // `/granular-access` is a step-10 tombstone: fall through to the 410 shim
    // (`removedAgentEquipmentRoutes`, mounted after this router) instead of
    // answering 404 for a path that must keep saying what replaced it.
    if (agentId === "granular-access") return next();
    const auth = c.get("auth");
    const agent = await getAgentDetail(requireWorkspaceId(auth), agentId);
    return c.json(agent);
  });

  // PATCH /agents/:agentId — the name. No gateway-cache invalidation: the
  // gateway does not read it.
  app.patch("/:agentId", async (c) => {
    const auth = c.get("auth");
    const agentId = c.req.param("agentId");
    const body = await c.req.json().catch(() => null);
    const parsed = updateAgentSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid request body" },
        400,
      );
    }

    await updateAgent(requireWorkspaceId(auth), agentId, parsed.data);
    return c.json({ success: true });
  });

  // PUT /agents/:agentId/image — the avatar, raw binary body (the repo has
  // no multipart anywhere; the attachments door set the pattern). Byte-capped
  // mid-stream; the format gate is magic-byte sniffing in the service (SVG
  // refused). Returns the new public URL.
  app.put("/:agentId/image", async (c) => {
    const auth = c.get("auth");
    const body = await readCappedBinaryBody(c.req.raw, MAX_AGENT_IMAGE_BYTES);
    if (!body.ok) {
      if (body.reason === "too_large") {
        return c.json(
          apiError(
            `Images are capped at ${Math.floor(MAX_AGENT_IMAGE_BYTES / (1024 * 1024))}MB.`,
          ),
          413,
        );
      }
      throw new ServiceError(
        "UNPROCESSABLE",
        body.reason === "empty" ? "The image is empty." : "Unreadable upload.",
      );
    }
    const workspaceId = requireWorkspaceId(auth);
    const agentId = c.req.param("agentId");
    const result = await setAgentImage(workspaceId, agentId, body.bytes);
    // Audited: the avatar is shown to everyone in the workspace, and this
    // route is its ONLY door, so nothing else attributes the change. Ids
    // only in the metadata, never the bytes or the serving key.
    await recordAuditEvent({
      workspaceId,
      userId: auth.userId,
      userEmail: auth.userEmail,
      action: AUDIT_ACTIONS.UPDATE,
      service: AUDIT_SERVICES.AGENT,
      source: AUDIT_SOURCE.API,
      metadata: { agentId, field: "image" },
    });
    return c.json(result);
  });

  // DELETE /agents/:agentId/image — back to the default mark.
  app.delete("/:agentId/image", async (c) => {
    const auth = c.get("auth");
    const workspaceId = requireWorkspaceId(auth);
    const agentId = c.req.param("agentId");
    await clearAgentImage(workspaceId, agentId);
    await recordAuditEvent({
      workspaceId,
      userId: auth.userId,
      userEmail: auth.userEmail,
      action: AUDIT_ACTIONS.DELETE,
      service: AUDIT_SERVICES.AGENT,
      source: AUDIT_SOURCE.API,
      metadata: { agentId, field: "image" },
    });
    return c.body(null, 204);
  });

  // DELETE /agents/:agentId
  app.delete("/:agentId", async (c) => {
    const auth = c.get("auth");
    const agentId = c.req.param("agentId");
    const workspaceId = requireWorkspaceId(auth);
    await deleteAgent(workspaceId, agentId);
    await flushGatewayCache({ workspaceId });
    return c.body(null, 204);
  });

  // POST /agents/:agentId/regenerate-token is removed with the old agent
  // tokens. It answers 404 like any unknown path, with no stub.

  // PATCH /:agentId/secret-mode was removed in attach-model step 5 — the
  // sub-path 410 lives in `removedAgentEquipmentRoutes`, mounted after this
  // router.

  return app;
};
