import type { Context } from "hono";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../lib/credentials";
import {
  McpGrantRefused,
  redeemMcpAuthorizationCode,
  type McpCodeTrade,
} from "../services/mcp-authorization-service";
import { readMcpResource } from "./addresses";
import { oauthError, type OAuthErrorCode } from "./oauth-error";
import { sentTwice } from "./oauth-request";
import { isCodeVerifier } from "./pkce";

/**
 * Where a chat app trades its one-time code for a token (OAuth 2.1's token
 * endpoint). The app proves itself with the PKCE verifier alone: no app has
 * a secret here, so a client secret or an `Authorization` header is not
 * read. The token is an agent session's own, made by this call and shown
 * once. There is no refresh token: when the session ends, the person
 * connects the app again.
 */

const FORM = "application/x-www-form-urlencoded";

/** The parameters read. One sent twice is refused. */
const PARAMETERS = [
  "grant_type",
  "code",
  "code_verifier",
  "client_id",
  "redirect_uri",
  "resource",
] as const;

/** True for a body said to be a form, whatever follows the type's name. */
const isForm = (contentType: string | undefined): boolean =>
  contentType?.split(";", 1)[0]?.trim().toLowerCase() === FORM;

export type TokenRequestAnswer =
  | { ok: true; trade: McpCodeTrade }
  | { ok: false; error: OAuthErrorCode; description: string };

const refused = (
  error: OAuthErrorCode,
  description: string,
): TokenRequestAnswer => ({ ok: false, error, description });

/** What an app sends to trade its code, read from the form it posted. */
export const readTokenRequest = (form: URLSearchParams): TokenRequestAnswer => {
  const twice = sentTwice(form, PARAMETERS);
  if (twice) return refused("invalid_request", `Send ${twice} once.`);
  if (form.get("grant_type") !== "authorization_code") {
    return refused(
      "unsupported_grant_type",
      "Only grant_type=authorization_code is supported.",
    );
  }
  const code = form.get("code");
  const codeVerifier = form.get("code_verifier");
  const clientId = form.get("client_id");
  if (!code || !clientId) {
    return refused(
      "invalid_request",
      "Send code and client_id, as they were at sign-in.",
    );
  }
  if (!codeVerifier || !isCodeVerifier(codeVerifier)) {
    return refused("invalid_request", "Send the PKCE code_verifier.");
  }
  const named = form.get("resource");
  const resource = named === null ? null : readMcpResource(named);
  if (named !== null && resource === null) {
    return refused(
      "invalid_target",
      "resource is not an MCP address of this server.",
    );
  }
  return {
    ok: true,
    trade: {
      code,
      codeVerifier,
      clientId,
      redirectUri: form.get("redirect_uri"),
      resource,
    },
  };
};

export const token = async (c: Context) => {
  if (!isForm(c.req.header("content-type"))) {
    return oauthError(c, "invalid_request", `Post the request as ${FORM}.`);
  }
  const asked = readTokenRequest(new URLSearchParams(await c.req.text()));
  if (!asked.ok) return oauthError(c, asked.error, asked.description);
  if (!canHashCredentials()) {
    return oauthError(
      c,
      "temporarily_unavailable",
      CREDENTIAL_PEPPER_MISSING_MESSAGE,
      503,
    );
  }
  try {
    const made = await redeemMcpAuthorizationCode(asked.trade);
    c.header("Cache-Control", "no-store");
    return c.json(
      {
        access_token: made.token,
        token_type: "Bearer",
        // Left out for a session with no end: the token works until a
        // person ends it.
        ...(made.expiresInSeconds === null
          ? {}
          : { expires_in: made.expiresInSeconds }),
      },
      200,
    );
  } catch (err) {
    if (err instanceof McpGrantRefused) {
      return oauthError(c, err.error, err.message);
    }
    throw err;
  }
};
