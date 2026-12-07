import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  clearVaultLogo,
  getVaultLogoByKey,
  setVaultLogo,
} from "../../services/vault-logo-service";
import { assertVaultLogoAccess } from "../../services/vault-service";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../../services/audit-service";
import { MAX_LOGO_BYTES } from "../raster-image";
import { errorJson, idParams } from "./errors";
import {
  logoImageContent,
  logoImageResponse,
  readLogoUpload,
} from "./logo-routes";
import { v2Route } from "./route";

/**
 * A vault's image: `PUT` and `DELETE /v2/vaults/{id}/logo`, and the public
 * read its `logoUrl` points at.
 *
 * A signed-in session only (`keys: false`), as the organization's logo: a
 * key has no business changing how a vault looks.
 */
const VAULT_LOGO_AUTH = { requireWorkspace: false, keys: false } as const;

export const vaultLogoSchema = z
  .object({
    logoUrl: z.string().openapi({
      description:
        "The image's URL, which needs no credential. It changes on every upload.",
    }),
  })
  .openapi("VaultLogo");

export type VaultLogo = z.infer<typeof vaultLogoSchema>;

export const setVaultLogoRoute = v2Route({
  method: "put",
  path: "/vaults/{id}/logo",
  auth: "user",
  authOptions: VAULT_LOGO_AUTH,
  summary: "Set a vault's image",
  description: `Sets the image drawn for a vault, replacing the one it had: on a vault you may manage, or on your personal vault. The body is the image itself: a PNG, JPEG, WebP or GIF of at most ${MAX_LOGO_BYTES / (1024 * 1024)} MB, told by its bytes. SVG is refused. Signed in only.`,
  request: {
    params: idParams("The vault's id."),
    body: { required: true, content: logoImageContent },
  },
  responses: {
    200: {
      description: "The new image.",
      content: { "application/json": { schema: vaultLogoSchema } },
    },
    403: errorJson("You cannot change this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const deleteVaultLogoRoute = v2Route({
  method: "delete",
  path: "/vaults/{id}/logo",
  auth: "user",
  authOptions: VAULT_LOGO_AUTH,
  summary: "Remove a vault's image",
  description:
    "Removes a vault's image, so its lock or initials are drawn again: on a vault you may manage, or on your personal vault. Signed in only. Answers 204 whether or not it had one.",
  request: { params: idParams("The vault's id.") },
  responses: {
    204: { description: "Removed." },
    403: errorJson("You cannot change this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const getVaultLogoRoute = v2Route({
  method: "get",
  path: "/vault-logos/{vaultId}/{key}",
  auth: "none",
  summary: "Read a vault's image",
  description:
    "The image, for an `<img>`. Needs no credential: the random key in the path, which changes on every upload, is what fences it. Take the URL from the vault's `logoUrl`.",
  request: {
    params: z.object({
      vaultId: z.string().openapi({ param: { name: "vaultId", in: "path" } }),
      key: z.string().openapi({ param: { name: "key", in: "path" } }),
    }),
  },
  responses: {
    200: { description: "The image.", content: logoImageContent },
    404: errorJson("No such image."),
  },
});

export const registerVaultLogoRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(setVaultLogoRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    // Who may comes first: a refused caller's upload is never read.
    await assertVaultLogoAccess(auth, id);
    const bytes = await readLogoUpload(c.req.raw);
    const logo = await withAuditTx(
      (tx) => setVaultLogo(id, bytes, tx),
      () => ({
        organizationId: auth.organizationId,
        workspaceId: id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        service: AUDIT_SERVICES.WORKSPACE,
        source: AUDIT_SOURCE.API,
        // Ids only: never the image, nor the key that serves it.
        metadata: { vaultId: id, field: "logo" },
      }),
    );
    return c.json(logo, 200);
  });

  app.openapi(deleteVaultLogoRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    await assertVaultLogoAccess(auth, id);
    await withAuditTx(
      (tx) => clearVaultLogo(id, tx),
      () => ({
        organizationId: auth.organizationId,
        workspaceId: id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        service: AUDIT_SERVICES.WORKSPACE,
        source: AUDIT_SOURCE.API,
        metadata: { vaultId: id, field: "logo" },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(getVaultLogoRoute, async (c) => {
    const { vaultId, key } = c.req.valid("param");
    return logoImageResponse(c, await getVaultLogoByKey(vaultId, key));
  });
};
