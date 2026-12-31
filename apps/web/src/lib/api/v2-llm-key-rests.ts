import type { z } from "zod";
import type { llmKeyRestSchema } from "@onecli/api/lib/openapi/llm-key-rests";
import { v2Delete, v2Get } from "./v2-client";

/**
 * `/v2/vaults/{id}/llm-key-rests`: which of a vault's LLM keys rest now,
 * and waking one. Ids and times only.
 */
export type LlmKeyRest = z.infer<typeof llmKeyRestSchema>;
export type LlmRestReason = LlmKeyRest["reason"];

const restsUrl = (vaultId: string) =>
  `/vaults/${encodeURIComponent(vaultId)}/llm-key-rests`;

export const getLlmKeyRests = async (vaultId: string): Promise<LlmKeyRest[]> =>
  (await v2Get<{ data: LlmKeyRest[] }>(restsUrl(vaultId))).data;

/** Ends a key's rest. A key that is not resting is fine (204). */
export const wakeLlmKey = (vaultId: string, serviceId: string): Promise<void> =>
  v2Delete(`${restsUrl(vaultId)}/${encodeURIComponent(serviceId)}`);
