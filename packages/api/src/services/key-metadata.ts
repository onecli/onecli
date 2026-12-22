import { Prisma } from "@onecli/db";
import {
  detectAnthropicAuthMode,
  detectOpenaiAuthMode,
  parseOpenaiOAuthJson,
  readChatgptPlanType,
} from "../validations/secret";

/**
 * A key's `metadata`, written again whole with each new value (a create,
 * a new value, a restore), so nothing an old value or source left behind
 * outlives it. A sign-in's refresh job writes its own on top
 * (`private/llm/oauth-refresh.ts`).
 */

/** The metadata of a pasted value: for an LLM key, how it authenticates. */
export const valueMetadata = (
  type: string,
  value: string,
): Prisma.InputJsonObject | typeof Prisma.JsonNull => {
  if (type === "anthropic") {
    return { authMode: detectAnthropicAuthMode(value) ?? "api-key" };
  }
  if (type === "openai") {
    const authMode = detectOpenaiAuthMode(value);
    const parsed = authMode === "oauth" ? parseOpenaiOAuthJson(value) : null;
    return {
      authMode,
      ...(parsed && {
        accountId: parsed.tokens.account_id ?? null,
        planType: readChatgptPlanType(parsed.tokens.id_token),
      }),
    };
  }
  return Prisma.JsonNull;
};

/**
 * The metadata of a key read from a source: the names it was picked by,
 * and for an LLM key, that it is an API key (there is no value here to
 * tell a sign-in by).
 */
export const sourceMetadata = (
  type: string,
  label: string[] | null,
): Prisma.InputJsonObject | typeof Prisma.JsonNull => {
  const meta: Prisma.InputJsonObject = {
    ...((type === "anthropic" || type === "openai") && { authMode: "api-key" }),
    ...(label && { sourceLabel: label }),
  };
  return Object.keys(meta).length > 0 ? meta : Prisma.JsonNull;
};
