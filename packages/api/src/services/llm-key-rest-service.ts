import { readLlmRests, wakeLlmKey } from "../lib/gateway-llm-rests";
import type { LlmRestReason } from "../lib/gateway-llm-rests";
import { ownerOrgId } from "../lib/ciphertext-owners";
import type { OwnerScope } from "../lib/ciphertext-owners";
import { ServiceError } from "./errors";
import { LLM_ORDER_PROVIDERS, getLlmKeyOrder } from "./llm-key-order-service";
import type {
  LlmKeyOrderServiceView,
  LlmKeyOrderView,
  LlmOrderProvider,
} from "./llm-key-order-service";
import type { VaultCaller } from "./vault-service";

/**
 * Which of a vault's LLM keys rest now, and waking one. A key the provider
 * refused (its plan's limit reached, rate limited, its sign-in refused,
 * out of credit) rests: requests that name no key start past it, at the
 * next key in the order, until it wakes. The gateway decides and keeps
 * each rest (`gateway-llm-rests.ts`), and this reads it for the keys of
 * the vault's order only.
 *
 * A rest is the key's, not the vault's: a shared key that rests does so in
 * every vault it is shared with, and waking it wakes it everywhere.
 */

export interface LlmKeyRestView {
  serviceId: string;
  provider: LlmOrderProvider;
  until: Date;
  reason: LlmRestReason | null;
}

/**
 * The keys whose rest means something: the turned-on keys of a provider
 * with two or more of them. A key on its own is sent whatever its rest,
 * and a key turned off is not sent at all.
 */
const keysThatMove = (order: LlmKeyOrderView): LlmKeyOrderServiceView[] => {
  const on = order.services.filter((service) => service.enabled);
  return on.length >= 2 ? on : [];
};

/** The vault's resting LLM keys, in the order's order. */
export const getLlmKeyRests = async (
  caller: VaultCaller,
  vaultId: string,
): Promise<LlmKeyRestView[]> => {
  const orders = await getLlmKeyOrder(caller, vaultId);
  const keys = orders.flatMap((order) =>
    keysThatMove(order).map((service) => ({
      provider: order.provider,
      serviceId: service.id,
    })),
  );
  const rests = await readLlmRests(
    caller.organizationId,
    keys.map((key) => key.serviceId),
  );
  return keys.flatMap((key) => {
    const rest = rests.get(key.serviceId);
    return rest ? [{ ...key, until: rest.wakesAt, reason: rest.reason }] : [];
  });
};

/**
 * One of the vault's LLM keys, by service id, for a wake: NOT_FOUND unless
 * it is in the vault's order. The caller wakes it (`wakeLlmKey`) once its
 * audit row is written: the gateway's change cannot share the transaction.
 */
export const vaultLlmKey = async (
  caller: VaultCaller,
  vaultId: string,
  serviceId: string,
): Promise<LlmKeyOrderServiceView> => {
  const orders = await getLlmKeyOrder(caller, vaultId);
  const service = orders
    .flatMap((order) => order.services)
    .find((key) => key.id === serviceId);
  if (!service) {
    throw new ServiceError("NOT_FOUND", "No such LLM key in this vault.");
  }
  return service;
};

/**
 * A new credential deserves a try: a key a person gave a new value (sent,
 * read from a source, or an earlier version put back) wakes if it rests.
 * `owner` is where the key lives, its organization found only for an LLM
 * key. Never fails the write it follows: the rest ends on its own, and a
 * gateway out of reach is logged by the door.
 */
export const wakeAfterNewValue = async (
  owner: OwnerScope,
  secretId: string,
  type: string,
): Promise<void> => {
  if (!LLM_ORDER_PROVIDERS.some((provider) => provider === type)) return;
  await ownerOrgId(owner)
    .then((organizationId) => wakeLlmKey(organizationId, secretId))
    .catch(() => undefined);
};
