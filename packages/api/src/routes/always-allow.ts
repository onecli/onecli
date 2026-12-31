import { Hono } from "hono";
import { z } from "zod";
import type { ApiEnv } from "../types";
import { authMiddleware, requireWorkspaceId } from "../middleware/auth";
import {
  ALWAYS_ALLOW_MAX_IDS,
  alwaysAllowApprovals,
} from "../services/always-allow-service";
import { ServiceError } from "../services/errors";

const body = z
  .object({
    approvalIds: z
      .array(z.string().trim().min(1).max(500))
      .min(1)
      .max(ALWAYS_ALLOW_MAX_IDS),
  })
  .strict();

/**
 * POST /v1/policy/always-allow {approvalIds}: a card's "Always allow" from
 * the dashboard. Approves these held requests AND moves each one's tool from
 * "needs approval" to "allowed" in the vault's permissions. Workspace
 * scope; org admins and owners only (any active member on a flat team).
 * 422 when it isn't offered for a request (it reaches another person, or
 * there is no single tool to move), deciding nothing.
 *
 * The auth middleware sits on this route itself: the `/v1/policy` base it
 * is mounted on has none, as for the read-only reflections beside it.
 * Without it the route would answer a caller nobody checked (the route's
 * test pins the 401).
 */
export const alwaysAllowRoutes = () => {
  const app = new Hono<ApiEnv>();

  app.post("/always-allow", authMiddleware, async (c) => {
    const a = c.get("auth");
    const parsed = body.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      throw new ServiceError(
        "UNPROCESSABLE",
        parsed.error.issues[0]?.message ?? "Invalid request body",
      );
    }
    const workspaceId = requireWorkspaceId(a);
    return c.json(
      await alwaysAllowApprovals({
        workspaceId,
        organizationId: a.organizationId,
        userId: a.userId,
        userEmail: a.userEmail,
        approvalIds: parsed.data.approvalIds,
      }),
    );
  });

  return app;
};
