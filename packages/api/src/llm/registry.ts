import type { LlmProvider, LlmProviderId } from "./types";

/**
 * Every LLM provider whose keys the vault recognizes. THE one list — a
 * `Record` keyed by the id union, so adding a provider to `LlmProviderId`
 * without adding it here is a compile error, and everything else (query
 * filters, tie-break order) is derived from it rather than repeated beside it.
 */
export const LLM_PROVIDERS: Record<LlmProviderId, LlmProvider> = {
  anthropic: { id: "anthropic", label: "Anthropic", order: 0 },
  openai: { id: "openai", label: "OpenAI", order: 1 },
};

/** The secret types this registry can serve — derived, never hand-listed. */
export const LLM_PROVIDER_IDS = Object.keys(LLM_PROVIDERS) as LlmProviderId[];

/**
 * Is this secret type an LLM key?
 *
 * `Object.hasOwn`, not `in`: `in` walks the prototype chain, so `"toString"`,
 * `"constructor"` and `"__proto__"` would all answer true — and `llmProvider`
 * would then hand back `Object.prototype.constructor`.
 *
 * This asserts we have a provider entry, not merely that a secret is typed
 * (`type !== "generic"`), so a future typed secret can exist without
 * silently becoming one.
 */
export const isLlmProviderId = (type: string): type is LlmProviderId =>
  Object.hasOwn(LLM_PROVIDERS, type);

export const llmProvider = (id: LlmProviderId): LlmProvider =>
  LLM_PROVIDERS[id];
