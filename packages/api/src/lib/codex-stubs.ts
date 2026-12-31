import { CHATGPT_AUTH_CLAIM } from "./chatgpt-claims";

const ONECLI_MANAGED = "onecli-managed";

const base64Url = (text: string) => Buffer.from(text).toString("base64url");

/** What the stub says of the ChatGPT account behind it, when it is known. */
export interface CodexStubAccount {
  accountId?: string;
  planType?: string;
}

/**
 * A made-up id token for Codex to read its account from: Codex decodes the
 * claims and never checks the signature. A claim left undefined is not in
 * the token.
 */
const idTokenFor = ({ accountId, planType }: CodexStubAccount) =>
  [
    base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" })),
    base64Url(
      JSON.stringify({
        sub: ONECLI_MANAGED,
        email: "onecli@onecli.sh",
        exp: 4102444800,
        iat: 1735689600,
        [CHATGPT_AUTH_CLAIM]: {
          chatgpt_plan_type: planType,
          chatgpt_user_id: ONECLI_MANAGED,
          chatgpt_account_id: accountId,
        },
      }),
    ),
    base64Url(`${ONECLI_MANAGED}-signature`),
  ].join(".");

/**
 * The `~/.codex/auth.json` of a ChatGPT sign-in with no credential in it: the
 * gateway puts the real token on each call.
 *
 * The account id and the plan are real, and neither is a credential. Codex
 * 0.156 and later looks the account id up among the accounts the real token
 * can use, and refuses every turn when it is not there. With no id it skips
 * that check, and the gateway still names the account on each call. So an
 * unknown account is left out, never made up. Codex also turns features on
 * and off by the plan (image generation is one), so an unknown plan is left
 * out too.
 *
 * Codex refreshes a sign-in whose `last_refresh` is old, which the
 * placeholder tokens cannot do, so it is stamped on every call.
 */
export const buildCodexOAuthStub = (account: CodexStubAccount) =>
  JSON.stringify(
    {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: idTokenFor(account),
        access_token: ONECLI_MANAGED,
        refresh_token: ONECLI_MANAGED,
        account_id: account.accountId,
      },
      last_refresh: new Date().toISOString(),
    },
    null,
    2,
  );

export const CODEX_APIKEY_STUB = JSON.stringify(
  {
    auth_mode: "apikey",
    OPENAI_API_KEY: ONECLI_MANAGED,
  },
  null,
  2,
);
