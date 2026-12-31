import { z } from "@hono/zod-openapi";
import { VAULT_COLORS } from "../vault-colors";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { mcpEndpointUrl } from "../../mcp/addresses";
import {
  assertVaultAccess,
  createVault,
  deleteVault,
  getVault,
  listVaults,
  renameVault,
} from "../../services/vault-service";
import { isCallingIdentity } from "../../services/vault-service";
import type { VaultReader, VaultView } from "../../services/vault-service";
import {
  getProductEvents,
  vaultOriginOf,
} from "../../providers/hooks/product-events";
import { manageableVaults } from "../../services/workspace-management-guard";
import {
  clearRequestedServicesInTx,
  requestedServicesOf,
} from "../../services/agent-signup-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAudit,
  withAuditTx,
} from "../../services/audit-service";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, idParams } from "./errors";
import { v2Route } from "./route";
import { callerOf } from "./caller";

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
    logoUrl: z.string().nullable().openapi({
      description:
        "The URL of the vault's image, drawn in place of its lock or initials. It needs no credential, and changes on every upload. null: it has none.",
    }),
    color: z.enum(VAULT_COLORS).openapi({
      description:
        "The colour of the vault's default tile, drawn with its first letter when it has no image. Picked when the vault is made: the one this organization's vaults use least. It does not change when the vault is renamed.",
      example: "navy",
    }),
    sessionCount: z.number().int().openapi({
      description:
        "The vault's agent sessions that are not over (live or paused).",
    }),
    serviceCount: z.number().int(),
    needsAttention: z.boolean().openapi({
      description:
        "true when one of the vault's apps must be signed in to again: agent sessions cannot use that service until a person reconnects it.",
    }),
    needsAttentionSince: z.string().nullable().openapi({
      description:
        "ISO 8601. When the newest of those apps stopped accepting its sign-in. null while needsAttention is false.",
    }),
    lastUsedAt: z.string().nullable().openapi({
      description:
        "ISO 8601. The newest use of any service in the vault that is not deleted. null: never used.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    members: z.array(vaultMemberSchema).openapi({
      description:
        "The first few people who can use the vault, oldest access first: the people it is shared with and the members of groups it is shared with. At most 5.",
    }),
    memberCount: z.number().int().openapi({
      description:
        "How many people can use the vault, counting past the 5 listed.",
    }),
    canManage: z.boolean().openapi({
      description:
        "Whether you may rename, delete and share this vault. false: you can use it and its services, and a person who manages it makes the changes.",
    }),
    createdByYou: z.boolean().openapi({
      description: "Whether you made this vault. false for an identity.",
    }),
    mcpUrl: z.string().openapi({
      description:
        "The vault's own MCP address. A chat app that connects to it is approved for this vault and no other.",
    }),
  })
  .openapi("Vault");

const toWire = (
  vault: VaultView,
  managed: ReadonlySet<string>,
): z.infer<typeof vaultSchema> => ({
  id: vault.id,
  name: vault.name,
  slug: vault.slug,
  logoUrl: vault.logoUrl,
  color: vault.color,
  sessionCount: vault.sessionCount,
  serviceCount: vault.serviceCount,
  needsAttention: vault.needsAttention,
  needsAttentionSince: vault.needsAttentionSince?.toISOString() ?? null,
  lastUsedAt: vault.lastUsedAt?.toISOString() ?? null,
  createdAt: vault.createdAt.toISOString(),
  members: vault.members,
  memberCount: vault.memberCount,
  canManage: managed.has(vault.id),
  createdByYou: vault.createdByYou,
  mcpUrl: mcpEndpointUrl(vault.id),
});

/**
 * The vaults of this answer the caller may manage, by the guard the writes
 * use. Every vault here is in the caller's organization: the reads and the
 * writes above are fenced to it. An identity manages none.
 */
const managedAmong = async (
  caller: VaultReader,
  vaults: readonly VaultView[],
): Promise<ReadonlySet<string>> =>
  isCallingIdentity(caller)
    ? new Set<string>()
    : manageableVaults(
        caller,
        vaults.map((vault) => ({
          id: vault.id,
          organizationId: caller.organizationId,
        })),
      );

const vaultQuerySchema = pageQuerySchema.extend({
  q: z.string().trim().min(1).max(100).optional().openapi({
    description:
      "Only vaults whose name contains this, or that hold a service whose name contains this, any case.",
  }),
});

export const listVaultsRoute = v2Route({
  method: "get",
  path: "/vaults",
  auth: "userOrIdentity",
  authOptions: VAULT_AUTH,
  summary: "List vaults",
  description:
    "The vaults you can use in this organization, oldest first. Vaults you cannot use are left out. `q` narrows the list to names that contain it. For an identity: the vaults it reaches (a machine: its one vault. a device: its person's vaults), with no people: members is empty and memberCount is 0.",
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
  auth: "userOrIdentity",
  authOptions: VAULT_AUTH,
  summary: "Read a vault",
  description:
    "One vault you can use. For an identity: one it reaches, with no people (members is empty and memberCount is 0), and 404 for any other.",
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
    "Makes a vault in this organization. You can use it at once, and no one else can until it is shared. Two vaults may have the same name, also when only the case differs: nothing numbers or refuses a name that is taken, and their slugs always differ.",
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
    "Renames a vault you may manage. Two vaults may have the same name. Their slugs always differ: when the name's slug is taken, the vault's slug gets a random tail.",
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
    403: errorJson("You cannot use this vault, or you may not manage it."),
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
    "Deletes a vault you may manage, with its services and permissions. Every agent session on it ends. The organization's last vault cannot be deleted.",
  request: { params: idParams("The vault's id.") },
  responses: {
    204: { description: "Deleted." },
    403: errorJson("You cannot use this vault, or you may not manage it."),
    404: errorJson("No such vault in this organization."),
    409: errorJson(
      "This is the organization's last vault. details[0].issue is last_vault.",
    ),
  },
});

export const vaultRequestedServicesSchema = z
  .object({
    services: z
      .array(
        z.object({
          name: z.string().openapi({
            description: "The app id of the catalogue, or the host.",
          }),
          kind: z.enum(["app", "host"]).openapi({
            description:
              "app: an app of the catalogue. host: a bare host, to be shown as that host.",
          }),
          requestedAt: z.string().openapi({
            description: "ISO 8601. When the agent's sign-up was claimed.",
          }),
        }),
      )
      .openapi({
        description:
          "Newest first, each name once, at most 100. What the vault has by now is left out.",
      }),
  })
  .openapi("VaultRequestedServices");

export const getVaultRequestedServicesRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/requested-services",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read what agents asked for on a vault",
  description:
    "The services agents asked for when their sign-up was claimed into this vault in the last 30 days, and that the vault does not have yet. A name only: an app of the catalogue, or a host. Nothing is connected by asking.",
  request: { params: idParams("The vault's id.") },
  responses: {
    200: {
      description: "What was asked for and is not there yet.",
      content: {
        "application/json": { schema: vaultRequestedServicesSchema },
      },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const clearVaultRequestedServicesRoute = v2Route({
  method: "delete",
  path: "/vaults/{id}/requested-services",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Clear what agents asked for on a vault",
  description:
    "Empties the vault's list of asked services. Nothing else changes: no service, no agent session, no device.",
  request: { params: idParams("The vault's id.") },
  responses: {
    204: { description: "Cleared." },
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
        resource: AUDIT_RESOURCES.WORKSPACE,
        source: AUDIT_SOURCE.API,
        metadata: { vaultId: made.id, name: made.name },
      }),
    );
    getProductEvents().vaultCreated({
      userId: auth.userId,
      vaultId: vault.id,
      origin: vaultOriginOf(auth),
    });
    return c.json(toWire(vault, await managedAmong(auth, [vault])), 201);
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
        resource: AUDIT_RESOURCES.WORKSPACE,
        source: AUDIT_SOURCE.API,
        metadata: { vaultId: renamed.id, name: renamed.name },
      }),
    );
    return c.json(toWire(vault, await managedAmong(auth, [vault])), 200);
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
        resource: AUDIT_RESOURCES.WORKSPACE,
        source: AUDIT_SOURCE.API,
        metadata: { vaultId: gone.id, name: gone.name },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(listVaultsRoute, async (c) => {
    const caller = callerOf(c);
    const query = c.req.valid("query");
    // The search text and the order are part of the cursor: a cursor of one
    // search, or of the old newest-first order, is refused here.
    const scope = {
      list: "vaults",
      organizationId: caller.organizationId,
      filters: { q: query.q, order: "asc" },
    };
    const rows = await listVaults(
      caller,
      { q: query.q },
      pageArgs(query, scope, "asc"),
    );
    const page = toPage(rows, query, scope);
    const managed = await managedAmong(caller, page.data);
    return c.json(
      {
        data: page.data.map((vault) => toWire(vault, managed)),
        nextCursor: page.nextCursor,
      },
      200,
    );
  });

  app.openapi(getVaultRoute, async (c) => {
    const { id } = c.req.valid("param");
    const caller = callerOf(c);
    const vault = await getVault(caller, id);
    return c.json(toWire(vault, await managedAmong(caller, [vault])), 200);
  });

  app.openapi(getVaultRequestedServicesRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    await assertVaultAccess(auth, id);
    const services = await requestedServicesOf({
      organizationId: auth.organizationId,
      id,
    });
    return c.json(
      {
        services: services.map(({ name, kind, requestedAt }) => ({
          name,
          kind,
          requestedAt: requestedAt.toISOString(),
        })),
      },
      200,
    );
  });

  app.openapi(clearVaultRequestedServicesRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    await assertVaultAccess(auth, id);
    await withAuditTx(
      (tx) =>
        clearRequestedServicesInTx(
          tx,
          { organizationId: auth.organizationId, id },
          new Date(),
        ),
      // Nothing was listed: nothing changed, and nothing is recorded.
      (cleared) =>
        cleared === 0
          ? null
          : {
              organizationId: auth.organizationId,
              workspaceId: id,
              userId: auth.userId,
              userEmail: auth.userEmail,
              action: AUDIT_ACTIONS.UPDATE,
              resource: AUDIT_RESOURCES.SIGNUP,
              source: AUDIT_SOURCE.API,
              metadata: { vaultId: id, requestedServicesCleared: cleared },
            },
    );
    return c.body(null, 204);
  });
};
