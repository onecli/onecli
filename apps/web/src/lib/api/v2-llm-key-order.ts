import type { z } from "zod";
import type {
  llmKeyOrderSchema,
  llmKeyOrderServiceSchema,
} from "@onecli/api/lib/openapi/llm-key-order";
import { v2Delete, v2Get, v2Put } from "./v2-client";

/**
 * `/v2/vaults/{id}/llm-key-order`: the order the gateway tries a vault's
 * LLM keys in, per provider. Names and ids only.
 */
export type LlmKeyOrder = z.infer<typeof llmKeyOrderSchema>;
export type LlmKeyOrderService = z.infer<typeof llmKeyOrderServiceSchema>;
export type LlmOrderProvider = LlmKeyOrder["provider"];

const orderUrl = (vaultId: string) =>
  `/vaults/${encodeURIComponent(vaultId)}/llm-key-order`;

export const getLlmKeyOrder = async (vaultId: string): Promise<LlmKeyOrder[]> =>
  (await v2Get<{ data: LlmKeyOrder[] }>(orderUrl(vaultId))).data;

/** Saves the order. Every key of the provider, each once (409 when stale). */
export const putLlmKeyOrder = (
  vaultId: string,
  provider: LlmOrderProvider,
  serviceIds: string[],
): Promise<LlmKeyOrder> =>
  v2Put<LlmKeyOrder>(`${orderUrl(vaultId)}/${provider}`, { serviceIds });

/** Back to the default order. */
export const deleteLlmKeyOrder = (
  vaultId: string,
  provider: LlmOrderProvider,
): Promise<void> => v2Delete(`${orderUrl(vaultId)}/${provider}`);
