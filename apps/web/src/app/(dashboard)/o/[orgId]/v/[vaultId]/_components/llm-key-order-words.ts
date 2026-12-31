import type { LlmKeyOrderService } from "@/lib/api/v2-llm-key-order";
import { restUntilLabel } from "@/lib/screens/services/llm-rest-words";

/** How a key is named beside its place in the order. */
export const planWord = (plan: LlmKeyOrderService["plan"]): string =>
  plan === "subscription" ? "Subscription" : "API key";

/** What the line says about each key, after its plan. */
export const keyNotes = (service: LlmKeyOrderService): string[] => [
  planWord(service.plan),
  ...(service.shared ? ["shared"] : []),
  ...(service.enabled ? [] : ["off"]),
];

/** What the order line says after a key's name: "Subscription", or
 *  "Subscription, resting until 3:40 PM" while it rests. */
export const orderLineNote = (
  service: LlmKeyOrderService,
  restUntil: string | undefined,
  now?: Date,
): string =>
  restUntil
    ? `${planWord(service.plan)}, resting until ${restUntilLabel(restUntil, now)}`
    : planWord(service.plan);
