/**
 * The LLM provider vocabulary (§3.10): which secret types are LLM keys, and
 * how two reachable keys tie-break.
 */

/**
 * A provider id. Deliberately the SAME string as `Secret.type`, so a granted
 * key names its own provider with no mapping table in between.
 */
export type LlmProviderId = "anthropic" | "openai";

/**
 * How a stored LLM credential authenticates, from `Secret.metadata.authMode`:
 * a Console API key, or the OAuth credential a subscription login produced.
 * Legacy rows with no metadata are `api-key`.
 */
export type LlmAuthMode = "api-key" | "oauth";

export interface LlmProvider {
  id: LlmProviderId;
  label: string;
  /**
   * Tie-break rank when an agent holds two granted keys AT THE SAME SCOPE.
   * Lower wins. A field rather than a separate ordered list, because the
   * `Record<LlmProviderId, LlmProvider>` registry makes this exhaustive by
   * construction — a parallel array would let a new provider be forgotten,
   * and a forgotten provider is invisible rather than merely mis-ranked.
   */
  order: number;
}
