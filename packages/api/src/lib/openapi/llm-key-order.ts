import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  LLM_ORDER_PROVIDERS,
  getLlmKeyOrder,
  replaceLlmKeyOrderInTx,
  resetLlmKeyOrderInTx,
} from "../../services/llm-key-order-service";
import type { LlmOrderProvider } from "../../services/llm-key-order-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../../services/audit-service";
import type { AuditParams } from "../../services/audit-service";
import { assertVaultAccess } from "../../services/vault-service";
import { v2Route } from "./route";
import { errorJson, idParams } from "./errors";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/vaults/{id}/llm-key-order`: the order a vault's LLM keys are tried
 * in, and its writes. A request that names no key gets the first key that
 * is not resting, and the gateway moves on down the list when a key is
 * refused. Names and ids only, never a value.
 */

export const llmProviderSchema = z.enum(LLM_ORDER_PROVIDERS).openapi({
  description: "The provider. anthropic only for now.",
});

export const llmKeyOrderServiceSchema = z
  .object({
    id: z.string().openapi({ description: "The service's id." }),
    name: z.string(),
    plan: z.enum(["subscription", "api_key"]).openapi({
      description:
        "subscription: a Claude plan signed in with OAuth. api_key: a paid API key.",
    }),
    shared: z.boolean().openapi({
      description: "true: an organization key shared with this vault.",
    }),
    enabled: z.boolean().openapi({
      description: "false: turned off. It keeps its place, and is skipped.",
    }),
  })
  .openapi("LlmKeyOrderService");

export const llmKeyOrderSchema = z
  .object({
    provider: llmProviderSchema,
    custom: z.boolean().openapi({
      description:
        "true: the vault has a saved order. false: the default order (subscriptions first, then API keys, the vault's own before shared ones).",
    }),
    services: z.array(llmKeyOrderServiceSchema).openapi({
      description: "The provider's keys in this vault, first tried first.",
    }),
  })
  .openapi("LlmKeyOrder");

const providerParams = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "id", in: "path" },
      description: "The vault's id.",
    }),
  provider: llmProviderSchema.openapi({
    param: { name: "provider", in: "path" },
  }),
});

const putBodySchema = z
  .object({
    serviceIds: z
      .array(z.string().min(1).max(64))
      .min(1)
      // No count of its own: the list is exactly the vault's keys, as many
      // as it has, and the server's body limit bounds what is read.
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "Each service may appear once.",
        params: { issue: "duplicate_service" },
      })
      .openapi({
        description:
          "Every key of the provider in this vault, each once, first tried first.",
      }),
  })
  .openapi("LlmKeyOrderWrite");

export const getLlmKeyOrderRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/llm-key-order",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read the order of a vault's LLM keys",
  description:
    "The order the gateway tries a vault's LLM keys in, per provider, for a request that names no key. Every provider is listed, with no keys or more.",
  request: { params: idParams("The vault's id.") },
  responses: {
    200: {
      description: "The order, one entry per provider.",
      content: {
        "application/json": {
          schema: z.object({ data: z.array(llmKeyOrderSchema) }),
        },
      },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const putLlmKeyOrderRoute = v2Route({
  method: "put",
  path: "/vaults/{id}/llm-key-order/{provider}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Set the order of a vault's LLM keys",
  description:
    "Saves the order of one provider's keys in the vault. The list must hold every key of that provider in the vault, each once. Audited as an update of the vault.",
  request: {
    params: providerParams,
    body: {
      required: true,
      content: { "application/json": { schema: putBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The provider's order after the write.",
      content: { "application/json": { schema: llmKeyOrderSchema } },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
    409: errorJson(
      "The list is not the vault's keys of this provider: a key was added or removed. Read the order again.",
    ),
    422: errorJson(
      "An empty list, a service listed twice, or no such provider.",
    ),
  },
});

export const deleteLlmKeyOrderRoute = v2Route({
  method: "delete",
  path: "/vaults/{id}/llm-key-order/{provider}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Go back to the default order",
  description:
    "Drops the vault's saved order for one provider: subscriptions first, then API keys, the vault's own before shared ones. Audited as an update of the vault.",
  request: { params: providerParams },
  responses: {
    204: { description: "Back to the default order." },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
    422: errorJson("No such provider."),
  },
});

export const registerLlmKeyOrderRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(getLlmKeyOrderRoute, async (c) => {
    const { id } = c.req.valid("param");
    const data = await getLlmKeyOrder(c.get("auth"), id);
    return c.json({ data }, 200);
  });

  app.openapi(putLlmKeyOrderRoute, async (c) => {
    const auth = c.get("auth");
    const { id, provider } = c.req.valid("param");
    const { serviceIds } = c.req.valid("json");
    await assertVaultAccess(auth, id);
    const order = await withAuditTx(
      (tx) =>
        replaceLlmKeyOrderInTx(
          tx,
          auth.organizationId,
          id,
          provider,
          serviceIds,
        ),
      () => auditOf(auth, id, provider, serviceIds),
    );
    return c.json(order, 200);
  });

  app.openapi(deleteLlmKeyOrderRoute, async (c) => {
    const auth = c.get("auth");
    const { id, provider } = c.req.valid("param");
    await assertVaultAccess(auth, id);
    // Nothing saved: nothing changes, so nothing is recorded or flushed.
    await withAuditTx(
      (tx) => resetLlmKeyOrderInTx(tx, auth.organizationId, id, provider),
      (cleared) => (cleared === 0 ? null : auditOf(auth, id, provider, null)),
    );
    return c.body(null, 204);
  });
};

/** One audit row per write. Ids only. */
const auditOf = (
  auth: { organizationId: string; userId: string; userEmail: string },
  vaultId: string,
  provider: LlmOrderProvider,
  serviceIds: string[] | null,
): AuditParams => ({
  organizationId: auth.organizationId,
  workspaceId: vaultId,
  userId: auth.userId,
  userEmail: auth.userEmail,
  action: AUDIT_ACTIONS.UPDATE,
  resource: AUDIT_RESOURCES.WORKSPACE,
  source: AUDIT_SOURCE.API,
  metadata: { setting: "llm-key-order", provider, serviceIds },
});
