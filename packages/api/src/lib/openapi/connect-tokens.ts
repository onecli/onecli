import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../../services/audit-service";
import {
  getConnectToken,
  listOneUseConnectTokens,
  makeOneUseConnectToken,
  MAX_LIVE_ONE_USE_TOKENS,
  revokeConnectToken,
  revokeOneUseConnectToken,
  rotateConnectToken,
} from "../../services/connect-token-service";
import type {
  ConnectTokenView,
  OneUseTokenView,
} from "../../services/connect-token-service";
import { VAULT_NOT_MOVED } from "../../services/vault-agent-rule";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import { agentNameSchema, providerSchema } from "./agents";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, errorResponse, idParams } from "./errors";
import { v2Route } from "./route";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/vaults/{id}/connect-token`: the value in a vault's connect command.
 * The token is in the create answer only, and that call refuses
 * `Idempotency-Key`, so no copy is stored. A vault the caller cannot use
 * answers 404, as one in another organization.
 *
 * `/v2/vaults/{id}/connect-tokens` (plural): the vault's one-use tokens.
 * Each connects one agent and then stops. Making, listing or turning one
 * off never reads or changes the standing token above, and the reverse.
 */

export const connectTokenSchema = z
  .object({
    enabled: z.boolean().openapi({
      description: "Whether the vault's connect command works.",
    }),
    createdAt: z.string().nullable().openapi({
      description: "ISO 8601. When it was made. null: it is off.",
    }),
    lastUsedAt: z.string().nullable().openapi({
      description:
        "ISO 8601, to the minute. When it last connected an agent. null: never, or it is off.",
    }),
  })
  .openapi("ConnectToken");

export const createdConnectTokenSchema = connectTokenSchema
  .extend({
    connectToken: z.string().openapi({
      description:
        "The connect token itself (oc_connect_...). Shown here once. Put it in the connect command now: it cannot be read again.",
      example: "oc_connect_exampleexampl_example",
    }),
  })
  .openapi("CreatedConnectToken");

/** A one-use token lives 15 minutes unless the caller says, 60 at most. */
const ONE_USE_DEFAULT_MINUTES = 15;
const ONE_USE_MAX_MINUTES = 60;

/** One live one-use connect token. Never the token itself. */
export const oneUseConnectTokenSchema = z
  .object({
    id: z.string().openapi({
      description: "The token's id. Use it to turn the token off.",
    }),
    vaultId: z.string(),
    name: z.string().nullable().openapi({
      description:
        "The name the agent gets. null: the connecting place names it.",
    }),
    provider: z.string().nullable().openapi({
      description:
        "The provider the agent gets: a short lowercase label. null: the connecting place may send one.",
      example: "boat",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    expiresAt: z.string().openapi({
      description: "ISO 8601. When the token stops by itself.",
    }),
  })
  .openapi("OneUseConnectToken");

export const createdOneUseConnectTokenSchema = oneUseConnectTokenSchema
  .extend({
    connectToken: z.string().openapi({
      description:
        "The connect token itself (oc_connect_...). Shown here once. It connects one agent and then stops.",
      example: "oc_connect_exampleexampl_example",
    }),
  })
  .openapi("CreatedOneUseConnectToken");

export const createOneUseConnectTokenBodySchema = z
  .object({
    name: agentNameSchema.optional().openapi({
      description:
        "The name the agent gets, 1 to 64 characters. It wins over a name the connecting place sends. Unset: that place names the agent.",
    }),
    provider: providerSchema.optional().openapi({
      description:
        "The provider the agent gets: a short lowercase label that never decides access. It wins over one the connecting place sends.",
      example: "boat",
    }),
    expiresInMinutes: z
      .number()
      .int()
      .min(1)
      .max(ONE_USE_MAX_MINUTES)
      .default(ONE_USE_DEFAULT_MINUTES)
      .openapi({
        description: "How long the token works. 1 to 60. Default: 15.",
      }),
  })
  .strict()
  .openapi("CreateOneUseConnectToken");

const toWire = (
  view: ConnectTokenView,
): z.infer<typeof connectTokenSchema> => ({
  enabled: view.enabled,
  createdAt: view.createdAt?.toISOString() ?? null,
  lastUsedAt: view.lastUsedAt?.toISOString() ?? null,
});

const oneUseToWire = (
  view: OneUseTokenView,
): z.infer<typeof oneUseConnectTokenSchema> => ({
  id: view.id,
  vaultId: view.vaultId,
  name: view.name,
  provider: view.provider,
  createdAt: view.createdAt.toISOString(),
  expiresAt: view.expiresAt.toISOString(),
});

const NO_VAULT = "No such vault that you can use.";

const oneUseTokenParams = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "id", in: "path" },
      description: "The vault's id.",
    }),
  tokenId: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "tokenId", in: "path" },
      description: "The one-use connect token's id, from its create or list.",
    }),
});

export const createOneUseConnectTokenRoute = v2Route({
  method: "post",
  path: "/vaults/{id}/connect-tokens",
  auth: "user",
  authOptions: VAULT_AUTH,
  idempotency: "refuse",
  summary: "Make a one-use connect token",
  description:
    "Makes a connect token that connects one agent to this vault and then stops, and returns it once. It also stops by itself after expiresInMinutes. The vault's standing connect token is not changed. Give the token to the place the new agent runs in: the agent's own access is made there.",
  request: {
    params: idParams("The vault's id."),
    body: {
      required: true,
      content: {
        "application/json": { schema: createOneUseConnectTokenBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "The new token, with the token itself shown once.",
      content: {
        "application/json": { schema: createdOneUseConnectTokenSchema },
      },
    },
    404: errorJson(NO_VAULT),
    409: errorJson(
      `${VAULT_NOT_MOVED} Or the vault has ${MAX_LIVE_ONE_USE_TOKENS} one-use connect tokens waiting already.`,
    ),
    503: errorJson(
      "This server cannot make a connect token: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
    ),
  },
});

export const listOneUseConnectTokensRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/connect-tokens",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List a vault's one-use connect tokens",
  description:
    "The vault's one-use connect tokens that still work: not used, not expired, not turned off. Newest first. Never a token itself.",
  request: { params: idParams("The vault's id."), query: pageQuerySchema },
  responses: {
    200: {
      description: "One page of one-use connect tokens.",
      content: {
        "application/json": { schema: pageSchema(oneUseConnectTokenSchema) },
      },
    },
    404: errorJson(NO_VAULT),
  },
});

export const deleteOneUseConnectTokenRoute = v2Route({
  method: "delete",
  path: "/vaults/{id}/connect-tokens/{tokenId}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Turn a one-use connect token off",
  description:
    "The token stops working at once. An agent it already connected stays connected. The vault's standing connect token is not changed.",
  request: { params: oneUseTokenParams },
  responses: {
    204: { description: "Turned off." },
    404: errorJson(
      "No such vault that you can use, or no such one-use connect token waiting on it.",
    ),
  },
});

export const getConnectTokenRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/connect-token",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read a vault's connect token",
  description:
    "Whether the vault's connect command works, when its token was made and when it last connected an agent. Never the token itself.",
  request: { params: idParams("The vault's id.") },
  responses: {
    200: {
      description: "The connect token's state.",
      content: { "application/json": { schema: connectTokenSchema } },
    },
    404: errorJson(NO_VAULT),
  },
});

export const createConnectTokenRoute = v2Route({
  method: "post",
  path: "/vaults/{id}/connect-token",
  auth: "user",
  authOptions: VAULT_AUTH,
  idempotency: "refuse",
  summary: "Make a vault's connect token",
  description:
    "Makes the vault's connect token and returns it once. A token made earlier stops at once. Agents already connected stay connected.",
  request: { params: idParams("The vault's id.") },
  responses: {
    201: {
      description: "The new connect token, with the token itself shown once.",
      content: { "application/json": { schema: createdConnectTokenSchema } },
    },
    404: errorJson(NO_VAULT),
    409: errorJson(
      "This vault is from before 3.0 and has not been moved yet. Make a new vault to connect a new agent.",
    ),
    503: errorJson(
      "This server cannot make a connect token: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
    ),
  },
});

export const deleteConnectTokenRoute = v2Route({
  method: "delete",
  path: "/vaults/{id}/connect-token",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Turn a vault's connect token off",
  description:
    "The vault's connect command stops working at once. Agents already connected stay connected.",
  request: { params: idParams("The vault's id.") },
  responses: {
    204: { description: "Turned off." },
    404: errorJson("No such vault that you can use, or its token is off."),
  },
});

/** Mounts the connect token routes on the `/v2` app. */
export const registerConnectTokenRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(createOneUseConnectTokenRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    // Fail closed: the token and its audit row commit together. The audit
    // row names the token by its id, never by its value.
    const made = await makeOneUseConnectToken(auth, id, body, (work) =>
      withAuditTx(work, (result) => ({
        organizationId: auth.organizationId,
        workspaceId: id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        service: AUDIT_SERVICES.CONNECT_TOKEN,
        source: AUDIT_SOURCE.API,
        metadata: {
          vaultId: id,
          connectTokenId: result.tokenId,
          connectTokenRowId: result.view.id,
          singleUse: true,
          expiresAt: result.view.expiresAt.toISOString(),
          name: result.view.name,
          provider: result.view.provider,
          viaKeyId: auth.keyId ?? null,
        },
      })),
    );
    return c.json(
      { ...oneUseToWire(made.view), connectToken: made.token },
      201,
    );
  });

  app.openapi(listOneUseConnectTokensRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const scope = {
      list: "one_use_connect_tokens",
      organizationId: auth.organizationId,
      filters: { vault: id },
    };
    const rows = await listOneUseConnectTokens(
      auth,
      id,
      pageArgs(query, scope),
    );
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(oneUseToWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(deleteOneUseConnectTokenRoute, async (c) => {
    const auth = c.get("auth");
    const { id, tokenId } = c.req.valid("param");
    await revokeOneUseConnectToken(auth, id, tokenId, (work) =>
      withAuditTx(work, (gone) => ({
        organizationId: auth.organizationId,
        workspaceId: id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        service: AUDIT_SERVICES.CONNECT_TOKEN,
        source: AUDIT_SOURCE.API,
        metadata: {
          vaultId: id,
          connectTokenId: gone.tokenId,
          connectTokenRowId: gone.id,
          singleUse: true,
          viaKeyId: auth.keyId ?? null,
        },
      })),
    );
    return c.body(null, 204);
  });

  app.openapi(getConnectTokenRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(toWire(await getConnectToken(c.get("auth"), id)), 200);
  });

  app.openapi(createConnectTokenRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    // Fail closed: the token and its audit row commit together. The audit
    // row names the token by its id, never by its value.
    const made = await rotateConnectToken(auth, id, (work) =>
      withAuditTx(work, (result) => ({
        organizationId: auth.organizationId,
        workspaceId: id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action:
          result.replacedTokenId === null
            ? AUDIT_ACTIONS.CREATE
            : AUDIT_ACTIONS.REGENERATE,
        service: AUDIT_SERVICES.CONNECT_TOKEN,
        source: AUDIT_SOURCE.API,
        metadata: {
          vaultId: id,
          connectTokenId: result.tokenId,
          replacedConnectTokenId: result.replacedTokenId,
          viaKeyId: auth.keyId ?? null,
        },
      })),
    );
    return c.json({ ...toWire(made.view), connectToken: made.token }, 201);
  });

  app.openapi(deleteConnectTokenRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    await revokeConnectToken(auth, id, (work) =>
      withAuditTx(work, (gone) => ({
        organizationId: auth.organizationId,
        workspaceId: id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        service: AUDIT_SERVICES.CONNECT_TOKEN,
        source: AUDIT_SOURCE.API,
        metadata: {
          vaultId: id,
          connectTokenId: gone.tokenId,
          viaKeyId: auth.keyId ?? null,
        },
      })),
    );
    return c.body(null, 204);
  });
};
