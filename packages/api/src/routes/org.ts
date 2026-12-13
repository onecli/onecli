import { Hono } from "hono";
import { db } from "@onecli/db";
import type { ApiEnv } from "../types";
import { auth } from "../middleware/auth";
import { ServiceError } from "../services/errors";
import { roleAtLeast, roleOf } from "../providers/access-check";

// The current organization, resolved from the membership-fenced auth context —
// never from input, so cross-org reads are impossible by construction.
// `role: "member"` runs the active-membership re-fence for API keys (a departed
// member's key must not keep reading org facts). Middleware is per-handler on
// purpose: this router mounts at /org, and Hono's route() copies a `use("*")`
// onto the parent as /org/*, which would impose this auth on every other
// /v1/org/... router.
const member = auth({ requireWorkspace: false, role: "member" });

export const orgRoutes = () => {
  const app = new Hono<ApiEnv>();

  // GET /v1/org — the current org object.
  app.get("/", member, async (c) => {
    const authCtx = c.get("auth");
    const org = await db.organization.findUnique({
      where: { id: authCtx.organizationId },
      select: { id: true, name: true, slug: true },
    });
    if (!org) {
      throw new ServiceError("NOT_FOUND", "Organization not found");
    }
    return c.json(org);
  });

  // GET /v1/org/membership: the caller's standing in the current org, for
  // UI that only org admins can act on (sharing a connection with the org).
  // Display only: every admin action re-checks on its own route.
  app.get("/membership", member, async (c) => {
    const authCtx = c.get("auth");
    const role = await roleOf(authCtx.userId, authCtx.organizationId);
    return c.json({ isAdmin: roleAtLeast(role, "admin") });
  });

  return app;
};
