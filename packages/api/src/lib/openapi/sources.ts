import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { listVaultSources } from "../../services/external-source-service";
import { sessionsCanListSource } from "../../services/source-providers";
import type { VaultSourceView } from "../../services/external-source-service";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { v2Route } from "./route";
import { callerOf } from "./caller";
import { errorJson, idParams } from "./errors";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/vaults/{id}/sources`: the password managers paired with one vault.
 * Read only. Pairing and unpairing go through the gateway, which holds the
 * pairing itself, so this surface has no write. Never the pairing data.
 */

export const sourceSchema = z
  .object({
    id: z.string(),
    provider: z.string().openapi({
      description: "The password manager, for example bitwarden.",
    }),
    name: z.string().nullable().openapi({
      description: "The name the password manager gave, when it gave one.",
    }),
    status: z.string().openapi({
      description:
        'The pairing\'s state, as the gateway wrote it. Today always "paired": unpairing removes the row.',
    }),
    sessionsCanList: z.boolean().openapi({
      description:
        "true: an agent session uses this source only when it lists it. false: it is used through keys that point at it, by every agent session that has the key, and a session cannot list it.",
    }),
    lastConnectedAt: z.string().nullable().openapi({
      description: "ISO 8601. null: not recorded. Nothing records it today.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
  })
  .openapi("Source");

const toWire = (row: VaultSourceView): z.infer<typeof sourceSchema> => ({
  id: row.id,
  provider: row.provider,
  name: row.name,
  status: row.status,
  sessionsCanList: sessionsCanListSource(row.provider),
  lastConnectedAt: row.lastConnectedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});

export const listSourcesRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/sources",
  auth: "userOrIdentity",
  authOptions: VAULT_AUTH,
  summary: "List a vault's sources",
  description:
    "The password managers paired with one vault, newest first. Never the pairing data. An identity reads the sources of a vault it reaches, to choose them for a session.",
  request: { params: idParams("The vault's id."), query: pageQuerySchema },
  responses: {
    200: {
      description: "One page of sources.",
      content: { "application/json": { schema: pageSchema(sourceSchema) } },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const registerSourceRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listSourcesRoute, async (c) => {
    const auth = callerOf(c);
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const scope = {
      list: "vault_sources",
      organizationId: auth.organizationId,
      filters: { vault: id },
    };
    const rows = await listVaultSources(auth, id, pageArgs(query, scope));
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });
};
