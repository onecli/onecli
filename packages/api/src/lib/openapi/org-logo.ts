import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  MAX_ORG_LOGO_BYTES,
  ORG_LOGO_TOO_LARGE,
  checkOrganizationLogo,
  clearOrganizationLogo,
  getOrganizationLogoByKey,
  setOrganizationLogo,
} from "../../services/organization-logo-service";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../../services/audit-service";
import { ServiceError } from "../../services/errors";
import { RASTER_MIMES } from "../raster-image";
import { readCappedBinaryBody } from "../request-body";
import { errorJson } from "./errors";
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

const imageSchema = z.string().openapi({ format: "binary" });

/** What the upload may be. The bytes decide, never the Content-Type. */
const imageContent = Object.fromEntries(
  RASTER_MIMES.map((type) => [type, { schema: imageSchema }]),
);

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
  description: `Sets the logo of the organization this call is scoped to, replacing the one it had. The body is the image itself: a PNG, JPEG, WebP or GIF of at most ${MAX_ORG_LOGO_BYTES / (1024 * 1024)} MB, told by its bytes. SVG is refused. Its owner only, signed in.`,
  request: {
    body: { required: true, content: imageContent },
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
    200: { description: "The image.", content: imageContent },
    404: errorJson("No such logo."),
  },
});

export const registerOrgLogoRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(setOrgLogoRoute, async (c) => {
    const auth = c.get("auth");
    // Read as bytes with the cap enforced mid-stream, then checked before
    // the write: at most 1 MB, a raster image by its magic bytes.
    const body = await readCappedBinaryBody(c.req.raw, MAX_ORG_LOGO_BYTES);
    if (!body.ok) {
      const message =
        body.reason === "too_large"
          ? ORG_LOGO_TOO_LARGE
          : body.reason === "empty"
            ? "Send the image as the request body."
            : "The upload could not be read.";
      throw new ServiceError("UNPROCESSABLE", message, [
        { field: "body", issue: body.reason, message },
      ]);
    }
    checkOrganizationLogo(body.bytes);
    const logo = await withAuditTx(
      (tx) => setOrganizationLogo(auth.organizationId, body.bytes, tx),
      () => ({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        service: AUDIT_SERVICES.ORGANIZATION,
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
        service: AUDIT_SERVICES.ORGANIZATION,
        source: AUDIT_SOURCE.API,
        metadata: { organizationId: auth.organizationId, field: "logo" },
      }),
    );
    return c.body(null, 204);
  });

  // Served as an avatar is: the stored type, which the upload checked by
  // its bytes (raster only), plus nosniff and a CSP that runs nothing, so
  // the bytes can never execute on this origin.
  app.openapi(getOrgLogoRoute, async (c) => {
    const { organizationId, key } = c.req.valid("param");
    const { bytes, mime } = await getOrganizationLogoByKey(organizationId, key);
    return c.body(new Uint8Array(bytes), 200, {
      "Content-Type": mime,
      "Content-Length": String(bytes.byteLength),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      // A URL's image never changes (the key rotates with it), but a cache
      // cannot be purged after a removal: the TTL bounds how long a removed
      // logo can still be served from one.
      "Cache-Control": "public, max-age=3600",
    });
  });
};
