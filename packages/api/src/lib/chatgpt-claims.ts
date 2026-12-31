import { z } from "zod";
import { jwtPayloadOf } from "./jwt-payload";

/** The claim an OpenAI id token keeps its ChatGPT account in. */
export const CHATGPT_AUTH_CLAIM = "https://api.openai.com/auth";

const textOrNull = z.string().min(1).nullable().catch(null);

const authClaimSchema = z.object({
  chatgpt_account_id: textOrNull,
  chatgpt_plan_type: textOrNull,
});

/** Null for what the token does not say. */
export interface ChatgptClaims {
  accountId: string | null;
  planType: string | null;
}

/**
 * The ChatGPT account and plan an OpenAI id token names, unverified, as
 * `jwtPayloadOf` reads it. Takes whatever a pasted sign-in held in the
 * token's place, and never throws.
 */
export const chatgptClaimsOf = (idToken: unknown): ChatgptClaims => {
  const auth = authClaimSchema.safeParse(
    jwtPayloadOf(idToken)?.[CHATGPT_AUTH_CLAIM],
  );
  return {
    accountId: auth.data?.chatgpt_account_id ?? null,
    planType: auth.data?.chatgpt_plan_type ?? null,
  };
};
