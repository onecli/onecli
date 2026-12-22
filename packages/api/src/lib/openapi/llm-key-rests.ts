import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  LLM_REST_REASONS,
  changedNothing,
  wakeLlmKey,
} from "../gateway-llm-rests";
import {
  getLlmKeyRests,
  vaultLlmKey,
} from "../../services/llm-key-rest-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditFirst,
} from "../../services/audit-service";
import { v2Route } from "./route";
import { errorJson, idParams } from "./errors";
import { llmProviderSchema } from "./llm-key-order";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/vaults/{id}/llm-key-rests`: which of a vault's LLM keys rest now,
 * and waking one. A key the provider refused rests for a while, and
 * requests that name no key go to the next key in the order until it
 * wakes. The gateway keeps each rest, so both routes ask it, and answer
 * 503 when it cannot be asked. Ids and times only, never a value.
 */

const reasonSchema = z.enum(LLM_REST_REASONS).nullable().openapi({
  description:
    "Why it rests. plan_limit_reached: a subscription's usage limit was reached, until the time the provider gave. rate_limited: an API key hit its rate limit. key_refused: the provider refused the key or its sign-in (expired or revoked). no_credit: an API key is out of credit. null: not known.",
});

export const llmKeyRestSchema = z
  .object({
    serviceId: z.string().openapi({ description: "The service's id." }),
    provider: llmProviderSchema,
    until: z.string().openapi({
      description:
        "ISO 8601. When it wakes by itself and requests get it again.",
    }),
    reason: reasonSchema,
  })
  .openapi("LlmKeyRest");

const restParams = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "id", in: "path" },
      description: "The vault's id.",
    }),
  serviceId: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "serviceId", in: "path" },
      description: "The LLM key's service id.",
    }),
});

export const getLlmKeyRestsRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/llm-key-rests",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read which of a vault's LLM keys rest",
  description:
    "The vault's LLM keys that rest now, its own and shared ones, in the order they are tried. A key rests only where it has somewhere to move: two or more keys of its provider are turned on. A shared key's rest is the same in every vault it is shared with.",
  request: { params: idParams("The vault's id.") },
  responses: {
    200: {
      description: "The resting keys. Empty: none rests.",
      content: {
        "application/json": {
          schema: z.object({ data: z.array(llmKeyRestSchema) }),
        },
      },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
    503: errorJson("The gateway could not be asked. Try again in a moment."),
  },
});

export const wakeLlmKeyRoute = v2Route({
  method: "delete",
  path: "/vaults/{id}/llm-key-rests/{serviceId}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Wake a resting LLM key",
  description:
    "Ends the key's rest: the next request that reaches its place in the order gets it again. If the provider still refuses it, it rests again. Fine when it is not resting. A shared key wakes in every vault. Audited as an update of the key.",
  request: { params: restParams },
  responses: {
    204: { description: "Awake." },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault, or no such LLM key in its order."),
    503: errorJson(
      "The gateway could not be asked, or did not confirm the wake. The key may still rest. Read the rests again.",
    ),
  },
});

export const registerLlmKeyRestRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(getLlmKeyRestsRoute, async (c) => {
    const { id } = c.req.valid("param");
    const rests = await getLlmKeyRests(c.get("auth"), id);
    return c.json(
      {
        data: rests.map((rest) => ({
          serviceId: rest.serviceId,
          provider: rest.provider,
          until: rest.until.toISOString(),
          reason: rest.reason,
        })),
      },
      200,
    );
  });

  app.openapi(wakeLlmKeyRoute, async (c) => {
    const auth = c.get("auth");
    const { id, serviceId } = c.req.valid("param");
    const service = await vaultLlmKey(auth, id, serviceId);
    // The gateway's change cannot share a transaction with its row, so the
    // row comes first and a wake never runs without it. One the gateway
    // never took is followed by a failure row.
    await withAuditFirst(
      {
        organizationId: auth.organizationId,
        workspaceId: id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId: service.id,
          vaultId: id,
          name: service.name,
          woken: true,
        },
      },
      () => wakeLlmKey(auth.organizationId, service.id),
      { failClosed: true, changedNothing },
    );
    return c.body(null, 204);
  });
};
