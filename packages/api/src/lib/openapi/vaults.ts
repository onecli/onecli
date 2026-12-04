import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  createVault,
  deleteVault,
  getVault,
  listVaults,
  renameVault,
} from "../../services/vault-service";
import type { VaultView } from "../../services/vault-service";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  withAudit,
} from "../../services/audit-service";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, idParams } from "./errors";
import { v2Route } from "./route";

/**
 * `/v2/vaults`: the vaults the caller can use in their organization.
 * Another organization's vault is 404. One the caller cannot use is 403
 * when named, and absent from the list.
 */

/** A vault route names its vault in the path, never in a header. */
export const VAULT_AUTH = { requireWorkspace: false } as const;

export const vaultMemberSchema = z
  .object({
    id: z.string(),
    name: z.string().openapi({
      description: "The person's name, or their email when they have none.",
    }),
    email: z.string(),
    image: z.string().nullable().openapi({ description: "Avatar URL." }),
  })
  .openapi("VaultMember");

export const vaultSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    slug: z.string().nullable(),
    personal: z.boolean().openapi({
      description:
        "Whether the vault is your personal vault: only you and your agents use it. It cannot be renamed, deleted or shared, and it goes when you leave the organization. Nobody sees another person's personal vault.",
    }),
    logoUrl: z.string().nullable().openapi({
      description:
        "The URL of the vault's image, drawn in place of its lock or initials. It needs no credential, and changes on every upload. null: it has none.",
    }),
    agentCount: z.number().int(),
    itemCount: z.number().int(),
    lastUsedAt: z.string().nullable().openapi({
      description:
        "ISO 8601. The newest use of any item in the vault that is not deleted. null: never used.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    members: z.array(vaultMemberSchema).openapi({
      description:
        "The first few people who can use the vault, oldest access first: the people it is shared with and the members of groups it is shared with. At most 5. A personal vault lists its person only.",
    }),
    memberCount: z.number().int().openapi({
      description:
        "How many people can use the vault, counting past the 5 listed.",
    }),
  })
  .openapi("Vault");

const toWire = (vault: VaultView): z.infer<typeof vaultSchema> => ({
  id: vault.id,
  name: vault.name,
  slug: vault.slug,
  personal: vault.personal,
  logoUrl: vault.logoUrl,
  agentCount: vault.agentCount,
  itemCount: vault.itemCount,
  lastUsedAt: vault.lastUsedAt?.toISOString() ?? null,
  createdAt: vault.createdAt.toISOString(),
  members: vault.members,
  memberCount: vault.memberCount,
});

const vaultQuerySchema = pageQuerySchema.extend({
  q: z.string().trim().min(1).max(100).optional().openapi({
    description:
      "Only vaults whose name contains this, or that hold an item whose name contains this, any case.",
  }),
  personal: z.enum(["true", "false"]).optional().openapi({
    description:
      "true: only your personal vault. false: only vaults that are not personal.",
  }),
});

export const listVaultsRoute = v2Route({
  method: "get",
  path: "/vaults",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List vaults",
  description:
    "The vaults you can use in this organization, oldest first. Vaults you cannot use are left out. `q` narrows the list to names that contain it, and `personal` to your personal vault or to the others.",
  request: { query: vaultQuerySchema },
  responses: {
    200: {
      description: "One page of vaults.",
      content: { "application/json": { schema: pageSchema(vaultSchema) } },
    },
  },
});

export const getVaultRoute = v2Route({
  method: "get",
  path: "/vaults/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read a vault",
  description: "One vault you can use.",
  request: { params: idParams("The vault's id.") },
  responses: {
    200: {
      description: "The vault.",
      content: { "application/json": { schema: vaultSchema } },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const vaultNameBodySchema = z
  .object({
    // The workspace rule: 2 to 50 characters, at least one letter or digit.
    name: z
      .string()
      .trim()
      .min(2)
      .max(50)
      // Both cases by hand: an OpenAPI pattern cannot carry a flag
      // (see `pattern-flags.ts`).
      .regex(/[a-zA-Z0-9]/, "Use at least one letter or number."),
  })
  .openapi("VaultName");

export const createVaultRoute = v2Route({
  method: "post",
  path: "/vaults",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Make a vault",
  description:
    "Makes a vault in this organization. You can use it at once, and no one else can until it is shared.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: vaultNameBodySchema } },
    },
  },
  responses: {
    201: {
      description: "The new vault.",
      content: { "application/json": { schema: vaultSchema } },
    },
    403: errorJson("This key reaches one vault only."),
  },
});

export const renameVaultRoute = v2Route({
  method: "patch",
  path: "/vaults/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Rename a vault",
  description:
    "Renames a vault you can use. Two vaults may have the same name. Their slugs always differ: when the name's slug is taken, the vault's slug gets a random tail.",
  request: {
    params: idParams("The vault's id."),
    body: {
      required: true,
      content: { "application/json": { schema: vaultNameBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The renamed vault.",
      content: { "application/json": { schema: vaultSchema } },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
    409: errorJson(
      "No free slug could be given to the vault just now. Send the call again.",
    ),
  },
});

export const deleteVaultRoute = v2Route({
  method: "delete",
  path: "/vaults/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Delete a vault",
  description:
    "Deletes a vault you can use, with its items and permissions. Every agent on it is disconnected. The organization's last vault cannot be deleted.",
  request: { params: idParams("The vault's id.") },
  responses: {
    204: { description: "Deleted." },
    400: errorJson("This is the organization's last vault."),
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const registerVaultRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(createVaultRoute, async (c) => {
    const auth = c.get("auth");
    const { name } = c.req.valid("json");
    const vault = await withAudit(
      () => createVault(auth, name),
      (made) => ({
        organizationId: auth.organizationId,
        workspaceId: made.id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        service: AUDIT_SERVICES.WORKSPACE,
        source: AUDIT_SOURCE.API,
        metadata: { vaultId: made.id, name: made.name },
      }),
    );
    return c.json(toWire(vault), 201);
  });

  app.openapi(renameVaultRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const { name } = c.req.valid("json");
    const vault = await withAudit(
      () => renameVault(auth, id, name),
      (renamed) => ({
        organizationId: auth.organizationId,
        workspaceId: renamed.id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        service: AUDIT_SERVICES.WORKSPACE,
        source: AUDIT_SOURCE.API,
        metadata: { vaultId: renamed.id, name: renamed.name },
      }),
    );
    return c.json(toWire(vault), 200);
  });

  app.openapi(deleteVaultRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    // The vault row is gone after this, so the audit row names the
    // organization only. Its keys were flushed by the delete itself.
    await withAudit(
      () => deleteVault(auth, id),
      (gone) => ({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        service: AUDIT_SERVICES.WORKSPACE,
        source: AUDIT_SOURCE.API,
        metadata: { vaultId: gone.id, name: gone.name },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(listVaultsRoute, async (c) => {
    const auth = c.get("auth");
    const query = c.req.valid("query");
    // The search text and the order are part of the cursor: a cursor of one
    // search, or of the old newest-first order, is refused here.
    const scope = {
      list: "vaults",
      organizationId: auth.organizationId,
      filters: { q: query.q, personal: query.personal, order: "asc" },
    };
    const personal =
      query.personal === undefined ? undefined : query.personal === "true";
    const rows = await listVaults(
      auth,
      { q: query.q, personal },
      pageArgs(query, scope, "asc"),
    );
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(getVaultRoute, async (c) => {
    const { id } = c.req.valid("param");
    const vault = await getVault(c.get("auth"), id);
    return c.json(toWire(vault), 200);
  });
};
