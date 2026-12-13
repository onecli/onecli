import {
  detectAnthropicAuthMode,
  detectOpenaiAuthMode,
} from "../validations/secret";

/**
 * Picks a name for a service the caller sent without one: `base`, else
 * `base 2`, `base 3` and so on, the first that is not `taken`. `taken` holds
 * the names already in use that start with `base`, read under the lock the
 * create holds, so two creates cannot pick the same one.
 */
export const firstFreeName = (
  base: string,
  taken: ReadonlySet<string>,
): string => {
  if (!taken.has(base)) return base;
  // Ends: `taken` is finite, so some number is free.
  for (let n = 2; ; n += 1) {
    const name = `${base} ${n}`;
    if (!taken.has(name)) return name;
  }
};

/**
 * The names an LLM key goes by when it is sent without one, by the kind of
 * key it is: an API key by its provider's ("Anthropic API key"), a
 * subscription's credential by the account it signs in as ("Claude
 * account": a sign-in, a pasted `claude setup-token` token, a Codex
 * auth.json). Never anything read from the key itself: a name is listed to
 * agents and written to the audit log.
 */
export const LLM_KEY_NAMES = {
  anthropic: { apiKey: "Anthropic API key", account: "Claude account" },
  openai: { apiKey: "OpenAI API key", account: "ChatGPT account" },
} as const;

/** The name an LLM key sent without one starts from (`LLM_KEY_NAMES`). */
export const llmKeyName = (
  provider: keyof typeof LLM_KEY_NAMES,
  value: string,
): string => {
  const key = value.trim();
  const account =
    provider === "anthropic"
      ? detectAnthropicAuthMode(key) === "oauth"
      : detectOpenaiAuthMode(key) === "oauth";
  return LLM_KEY_NAMES[provider][account ? "account" : "apiKey"];
};
