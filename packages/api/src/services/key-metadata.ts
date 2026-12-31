import { Prisma } from "@onecli/db";
import { chatgptClaimsOf } from "../lib/chatgpt-claims";
import {
  detectAnthropicAuthMode,
  parseOpenaiOAuthJson,
} from "../validations/secret";
import type { OpenaiOAuthJson } from "../validations/secret";

/**
 * A key's `metadata`, written again whole with each new value (a create,
 * a new value, a restore), so nothing an old value or source left behind
 * outlives it. A sign-in's refresh job writes its own on top
 * (`private/llm/oauth-refresh.ts`).
 */

/**
 * The ChatGPT account and plan a pasted sign-in is for, which the Codex stub
 * names (`lib/codex-stubs.ts`). The account is the one Codex had selected,
 * and with none selected the one its id token was issued for.
 */
const chatgptAccountOf = ({ tokens }: OpenaiOAuthJson) => {
  const claims = chatgptClaimsOf(tokens.id_token);
  // The parser checks the two tokens it needs, not this one.
  const selected =
    typeof tokens.account_id === "string" ? tokens.account_id : "";
  return {
    accountId: selected || claims.accountId,
    planType: claims.planType,
  };
};

/** The metadata of a pasted value: for an LLM key, how it authenticates. */
export const valueMetadata = (
  type: string,
  value: string,
): Prisma.InputJsonObject | typeof Prisma.JsonNull => {
  if (type === "anthropic") {
    return { authMode: detectAnthropicAuthMode(value) ?? "api-key" };
  }
  if (type === "openai") {
    const signIn = parseOpenaiOAuthJson(value);
    return signIn
      ? { authMode: "oauth", ...chatgptAccountOf(signIn) }
      : { authMode: "api-key" };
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
