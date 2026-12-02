import { logger } from "../lib/logger";
import {
  detectAnthropicAuthMode,
  detectOpenaiAuthMode,
} from "../validations/secret";
import { ServiceError } from "./errors";

/**
 * Asks the provider whether an LLM API key works, before it is stored.
 * A key that the provider refuses is a mistake the person can fix now;
 * stored, it would only fail later, in an agent's request, where nobody
 * is looking. The cheapest call each provider has that needs a real key:
 * the model list. The key goes in the request only, never in a log.
 *
 * Only API keys are checked. A pasted sign-in credential (an Anthropic
 * `sk-ant-oat` token, an OpenAI Codex auth.json) is not a key the model
 * list takes, so it is never sent. Only a definite 401 or 403 refuses a
 * key: a provider that is down, slow, rate limited or out of reach (a
 * self-host with locked egress) says nothing about the key, so it is
 * stored and the gateway finds out on first use.
 */

const TIMEOUT_MS = 8_000;

const PROBES: Record<
  "anthropic" | "openai",
  {
    url: string;
    headers: (key: string) => Record<string, string>;
    name: string;
  }
> = {
  anthropic: {
    name: "Anthropic",
    url: "https://api.anthropic.com/v1/models?limit=1",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
  },
  openai: {
    name: "OpenAI",
    url: "https://api.openai.com/v1/models",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
};

export const refusedMessage = (provider: "anthropic" | "openai") =>
  `${PROBES[provider].name} refused this key. Check it and try again.`;

export type LlmKeyCheck = (
  provider: "anthropic" | "openai",
  key: string,
) => Promise<void>;

/** Throws UNPROCESSABLE when the provider refuses the key; anything else passes. */
export const probeLlmKey: LlmKeyCheck = async (provider, key) => {
  const probe = PROBES[provider];
  let res: Response;
  try {
    res = await fetch(probe.url, {
      headers: probe.headers(key),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn({ provider, error }, "llm key check: provider unreachable");
    return;
  }
  if (res.ok) return;
  if (res.status === 401 || res.status === 403) {
    throw new ServiceError("UNPROCESSABLE", refusedMessage(provider), [
      { field: "value", issue: "refused", message: refusedMessage(provider) },
    ]);
  }
  // 429, 5xx or anything else: the key may well be fine.
  logger.warn({ provider, status: res.status }, "llm key check: no verdict");
};

let check: LlmKeyCheck = probeLlmKey;

/** Test seam: a suite that plants fake keys passes `async () => {}`; null restores the probe. */
export const setLlmKeyCheck = (next: LlmKeyCheck | null) => {
  check = next ?? probeLlmKey;
};

/** A pasted sign-in credential rather than an API key. */
const isSignInCredential = (provider: "anthropic" | "openai", key: string) =>
  provider === "anthropic"
    ? detectAnthropicAuthMode(key) === "oauth"
    : detectOpenaiAuthMode(key) === "oauth";

export const assertLlmKeyWorks: LlmKeyCheck = async (provider, key) => {
  if (isSignInCredential(provider, key)) return;
  await check(provider, key);
};
