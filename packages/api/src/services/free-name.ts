import {
  detectAnthropicAuthMode,
  detectOpenaiAuthMode,
} from "../validations/secret";

/**
 * The names an LLM key goes by when it is sent without one, by the kind of
 * key it is: an API key by its provider's ("Anthropic API key"), a
 * subscription's credential by the account it signs in as ("Claude
 * account": a sign-in, a pasted `claude setup-token` token, a Codex
 * auth.json). After it, in brackets, what the provider says of the key
 * (`llmKeyLabel`): "Claude account (ada@example.com)".
 */
export const LLM_KEY_NAMES = {
  anthropic: { apiKey: "Anthropic API key", account: "Claude account" },
  openai: { apiKey: "OpenAI API key", account: "ChatGPT account" },
} as const;

/**
 * The name an LLM key sent without one starts from: its kind
 * (`LLM_KEY_NAMES`), and `label` after it when there is one.
 */
export const llmKeyName = (
  provider: keyof typeof LLM_KEY_NAMES,
  value: string,
  label: string | null = null,
): string => {
  const key = value.trim();
  const account =
    provider === "anthropic"
      ? detectAnthropicAuthMode(key) === "oauth"
      : detectOpenaiAuthMode(key) === "oauth";
  const kind = LLM_KEY_NAMES[provider][account ? "account" : "apiKey"];
  return label === null ? kind : `${kind} (${label})`;
};
