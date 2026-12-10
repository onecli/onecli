import { Hono } from "hono";
import { z } from "zod";
import type { ApiEnv } from "../types";
import { auth, requireWorkspaceId } from "../middleware/auth";
import { ServiceError } from "../services/errors";
import { seesOrgRules } from "../providers/access-check";
import { effectiveAppPermissions } from "../services/policy-reflect/effective-tools";

// Whether org-rule details are shown is the access check's own answer, for
// the organization of the caller's auth context. It is not derived from the
// caller's standing here: a build with no check of its own hides them.

// The step-9.7b read-only reflections (EE; compose onto the shared routers like
// the simulate precedent): what the ENFORCED v2 rules mean for the legacy
// equipment panels. Reads only — never audited, no write path exists. Org-rule
// details are redacted for non-org-admins inside the services (the simulate
// response-layer contract).

const effectiveAppPermissionsQuery = z.object({
  provider: z.string().trim().min(1).max(100),
  asSession: z.enum(["true", "false"]).optional(),
  connectionId: z.string().trim().min(1).optional(),
});

/** Composes onto the shared /policy router (workspace scope). */
export const policyReflectRoutes = () => {
  const app = new Hono<ApiEnv>();

  // GET /v1/policy/effective-app-permissions?provider=X[&asSession=true]
  // [&connectionId=Z] — the per-tool effective-permissions reflection for the
  // App Permissions panel. `connectionId` reflects one specific account as the
  // winning injected connection. Any WORKSPACE MEMBER (it replaces a
  // member-visible panel).
  app.get("/effective-app-permissions", auth(), async (c) => {
    const authCtx = c.get("auth");
    const workspaceId = requireWorkspaceId(authCtx);
    const parsed = effectiveAppPermissionsQuery.safeParse({
      provider: c.req.query("provider"),
      asSession: c.req.query("asSession"),
      connectionId: c.req.query("connectionId"),
    });
    if (!parsed.success) {
      throw new ServiceError(
        "UNPROCESSABLE",
        parsed.error.issues[0]?.message ?? "Invalid query",
      );
    }
    // Org-admin viewers see org rule details; everyone else gets redaction.
    const viewerSeesOrgRules = await seesOrgRules(
      authCtx.userId,
      authCtx.organizationId,
    );
    return c.json(
      await effectiveAppPermissions(
        { ...parsed.data, asSession: parsed.data.asSession === "true" },
        {
          scope: "workspace",
          workspaceId,
          organizationId: authCtx.organizationId,
          viewerSeesOrgRules,
        },
      ),
    );
  });

  return app;
};

/** Composes onto /org/policy (org scope — the admin global-connections page's
 * agent-less variant: org rules + org default only). */
export const orgPolicyReflectRoutes = () => {
  const app = new Hono<ApiEnv>();
  const admin = auth({ requireWorkspace: false, role: "admin" });

  app.get("/effective-app-permissions", admin, async (c) => {
    const authCtx = c.get("auth");
    const parsed = effectiveAppPermissionsQuery
      .omit({ asSession: true })
      .safeParse({ provider: c.req.query("provider") });
    if (!parsed.success) {
      throw new ServiceError(
        "UNPROCESSABLE",
        parsed.error.issues[0]?.message ?? "Invalid query",
      );
    }
    return c.json(
      await effectiveAppPermissions(parsed.data, {
        scope: "organization",
        organizationId: authCtx.organizationId,
        // Admin-gated route — org rule details are the viewer's to see.
        viewerSeesOrgRules: true,
      }),
    );
  });

  return app;
};
