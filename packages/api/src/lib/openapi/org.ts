import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  createOwnOrganization,
  deleteOrganization,
} from "../../services/organization-lifecycle";
import { renameOrganization } from "../../services/organization-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAudit,
} from "../../services/audit-service";
import { logger } from "../logger";
import { errorJson } from "./errors";
import { mountPersonRoute } from "./person-route";
import { v2Route } from "./route";

const log = logger.child({ component: "v2-org" });

/**
 * `/v2/org`: the organization this call is scoped to (X-Organization-Id),
 * renamed or deleted by its owner. The organization is the auth context's,
 * never one named in the path or the body, so another organization cannot
 * be reached: a person not in it is refused before the handler runs.
 *
 * A signed-in session only (`keys: false`). These were server actions
 * before, never open to a key, and deleting an organization is not
 * something a key should do.
 */
const ORG_AUTH = { requireWorkspace: false, keys: false } as const;

export const orgSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
  })
  .openapi("Organization");

export type Organization = z.infer<typeof orgSchema>;

export const orgNameBodySchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1, "Enter a name.")
      .max(255, "Use at most 255 characters."),
  })
  .openapi("OrganizationName");

export const renameOrgRoute = v2Route({
  method: "patch",
  path: "/org",
  auth: "user",
  role: "owner",
  authOptions: ORG_AUTH,
  summary: "Rename the organization",
  description:
    "Renames the organization this call is scoped to. Its owner only, signed in. The slug stays.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: orgNameBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The renamed organization.",
      content: { "application/json": { schema: orgSchema } },
    },
    403: errorJson("Only the organization's owner can rename it."),
  },
});

export const deleteOrgRoute = v2Route({
  method: "delete",
  path: "/org",
  auth: "user",
  role: "owner",
  authOptions: ORG_AUTH,
  summary: "Delete the organization",
  description:
    "Deletes the organization this call is scoped to, with its vaults, services, agent sessions and audit log. Its owner only, signed in. Cannot be undone.",
  responses: {
    204: { description: "Deleted." },
    403: errorJson("Only the organization's owner can delete it."),
  },
});

export const createdOrgSchema = z
  .object({
    organization: orgSchema,
    vaultId: z.string().openapi({
      description: "The new organization's first vault.",
    }),
  })
  .openapi("CreatedOrganization");

export type CreatedOrganization = z.infer<typeof createdOrgSchema>;

/**
 * A person makes an organization of their own. A session only (`auth:
 * "person"`): it names no organization, so it works for a person in none,
 * and no key makes an organization. The deployment's cap applies (403).
 */
export const createOrgRoute = v2Route({
  method: "post",
  path: "/organizations",
  auth: "person",
  idempotency: "refuse-not-stored",
  summary: "Make an organization",
  description:
    "Makes an organization you own, with its first vault. A signed-in session only. Refused when you are at this deployment's cap.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: orgNameBodySchema } },
    },
  },
  responses: {
    201: {
      description: "The new organization and its first vault.",
      content: { "application/json": { schema: createdOrgSchema } },
    },
    403: errorJson("You are at this deployment's organization cap."),
    409: errorJson("You already have an organization with this name."),
  },
});

export const registerOrgRoutes = (app: OpenAPIHono<ApiEnv>) => {
  mountPersonRoute(app, createOrgRoute, async (c) => {
    const { userId, userEmail } = c.get("sessionUser");
    const { name } = c.req.valid("json");
    const made = await withAudit(
      () => createOwnOrganization(userId, userEmail, name),
      (result) => ({
        organizationId: result.organization.id,
        workspaceId: result.vaultId,
        userId,
        userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.ORGANIZATION,
        source: AUDIT_SOURCE.API,
        metadata: {
          organizationId: result.organization.id,
          name: result.organization.name,
        },
      }),
    );
    return c.json(made, 201);
  });

  app.openapi(renameOrgRoute, async (c) => {
    const auth = c.get("auth");
    const { name } = c.req.valid("json");
    const org = await withAudit(
      () => renameOrganization(auth.organizationId, auth.userId, name),
      (renamed) => ({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.ORGANIZATION,
        source: AUDIT_SOURCE.API,
        metadata: { organizationId: renamed.id, name: renamed.name },
      }),
    );
    return c.json(org, 200);
  });

  app.openapi(deleteOrgRoute, async (c) => {
    const auth = c.get("auth");
    // No audit row: the organization's audit log is deleted with it. This
    // structured line is the record (who asked, which org), and the
    // service logs the deletion when it is done.
    log.info(
      {
        organizationId: auth.organizationId,
        userId: auth.userId,
        source: AUDIT_SOURCE.API,
      },
      "organization deletion requested",
    );
    // The service checks the owner again, against the row, before it
    // removes anything.
    await deleteOrganization(auth.organizationId, auth.userId);
    return c.body(null, 204);
  });
};
