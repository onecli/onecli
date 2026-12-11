import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  clearOrganizationLogo,
  getOrganizationLogoByKey,
  setOrganizationLogo,
} from "../../services/organization-logo-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../../services/audit-service";
import { MAX_LOGO_BYTES } from "../raster-image";
import { errorJson } from "./errors";
import {
  logoImageContent,
  logoImageResponse,
  readLogoUpload,
} from "./logo-routes";
import { v2Route } from "./route";

/**
 * The organization's logo: `PUT` and `DELETE /v2/org/logo` for its owner
 * (the organization is the call's own, never one named in the path, as
 * `/v2/org`), and the public read the URL in `/v2/me` points at.
 *
 * A signed-in session only (`keys: false`), as renaming: a key has no
 * business changing how the organization looks.
 */
const ORG_AUTH = { requireWorkspace: false, keys: false } as const;

export const orgLogoSchema = z
  .object({
    logoUrl: z.string().openapi({
      description:
        "The logo's URL, which needs no credential. It changes on every upload.",
    }),
  })
  .openapi("OrganizationLogo");

export type OrganizationLogo = z.infer<typeof orgLogoSchema>;

export const setOrgLogoRoute = v2Route({
  method: "put",
  path: "/org/logo",
  auth: "user",
  role: "owner",
  authOptions: ORG_AUTH,
  summary: "Set the organization's logo",
  description: `Sets the logo of the organization this call is scoped to, replacing the one it had. The body is the image itself: a PNG, JPEG, WebP or GIF of at most ${MAX_LOGO_BYTES / (1024 * 1024)} MB, told by its bytes. SVG is refused. Its owner only, signed in.`,
  request: {
    body: { required: true, content: logoImageContent },
  },
  responses: {
    200: {
      description: "The new logo.",
      content: { "application/json": { schema: orgLogoSchema } },
    },
    403: errorJson("Only the organization's owner can change its logo."),
  },
});

export const deleteOrgLogoRoute = v2Route({
  method: "delete",
  path: "/org/logo",
  auth: "user",
  role: "owner",
  authOptions: ORG_AUTH,
  summary: "Remove the organization's logo",
  description:
    "Removes the logo of the organization this call is scoped to, so its initials are drawn again. Its owner only, signed in. Answers 204 whether or not it had one.",
  responses: {
    204: { description: "Removed." },
    403: errorJson("Only the organization's owner can change its logo."),
  },
});

export const getOrgLogoRoute = v2Route({
  method: "get",
  path: "/organization-logos/{organizationId}/{key}",
  auth: "none",
  summary: "Read an organization's logo",
  description:
    "The logo image, for an `<img>`. Needs no credential: the random key in the path, which changes on every upload, is what fences it. Take the URL from `/v2/me`.",
  request: {
    params: z.object({
      organizationId: z
        .string()
        .openapi({ param: { name: "organizationId", in: "path" } }),
      key: z.string().openapi({ param: { name: "key", in: "path" } }),
    }),
  },
  responses: {
    200: { description: "The image.", content: logoImageContent },
    404: errorJson("No such logo."),
  },
});

export const registerOrgLogoRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(setOrgLogoRoute, async (c) => {
    const auth = c.get("auth");
    const bytes = await readLogoUpload(c.req.raw);
    const logo = await withAuditTx(
      (tx) => setOrganizationLogo(auth.organizationId, bytes, tx),
      () => ({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.ORGANIZATION,
        source: AUDIT_SOURCE.API,
        // Ids only: never the image, nor the key that serves it.
        metadata: { organizationId: auth.organizationId, field: "logo" },
      }),
    );
    return c.json(logo, 200);
  });

  app.openapi(deleteOrgLogoRoute, async (c) => {
    const auth = c.get("auth");
    await withAuditTx(
      (tx) => clearOrganizationLogo(auth.organizationId, tx),
      () => ({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.ORGANIZATION,
        source: AUDIT_SOURCE.API,
        metadata: { organizationId: auth.organizationId, field: "logo" },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(getOrgLogoRoute, async (c) => {
    const { organizationId, key } = c.req.valid("param");
    return logoImageResponse(
      c,
      await getOrganizationLogoByKey(organizationId, key),
    );
  });
};
