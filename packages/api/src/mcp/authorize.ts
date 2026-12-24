import type { Context } from "hono";
import { clientAddress } from "../lib/client-address";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../lib/credentials";
import { appOrigin } from "../lib/public-origins";
import {
  storeMcpAuthorization,
  type McpAuthorizationRequest,
} from "../services/mcp-authorization-service";
import { readMcpResource } from "./addresses";
import { isClientId, isReturnAddress } from "./client-document";
import { oauthError, type OAuthErrorCode } from "./oauth-error";
import { sentTwice } from "./oauth-request";
import { isCodeChallenge } from "./pkce";

/**
 * Where a chat app sends a person's browser to sign in (OAuth 2.1's
 * authorization endpoint). The request is checked for its shape, stored, and
 * the browser goes on to the dashboard page that shows it.
 *
 * Nothing is fetched here and nobody is sent to the app's return address
 * from here: both wait for a signed-in person, who is shown the request only
 * after the app's identity document vouched for that address. So a request
 * that is wrong is answered in place, never by a redirect.
 */

/** The parameters read. One sent twice is refused. */
const PARAMETERS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
] as const;

/** The longest `state` kept: the app's own value, sent back as it came. */
const MAX_STATE_LENGTH = 2048;

export type AuthorizeRequestAnswer =
  | { ok: true; request: McpAuthorizationRequest }
  | { ok: false; error: OAuthErrorCode; description: string };

const refused = (
  error: OAuthErrorCode,
  description: string,
): AuthorizeRequestAnswer => ({ ok: false, error, description });

/** What an app asks for, read from the address its browser was sent to. */
export const readAuthorizeRequest = (
  params: URLSearchParams,
): AuthorizeRequestAnswer => {
  const twice = sentTwice(params, PARAMETERS);
  if (twice) return refused("invalid_request", `Send ${twice} once.`);
  if (params.get("response_type") !== "code") {
    return refused(
      "unsupported_response_type",
      "Only response_type=code is supported.",
    );
  }
  const clientId = params.get("client_id") ?? "";
  if (!isClientId(clientId)) {
    return refused(
      "invalid_request",
      "client_id must be the https address of the app's identity document.",
    );
  }
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!isReturnAddress(redirectUri)) {
    return refused(
      "invalid_request",
      "redirect_uri must be an https address, or an http address on this computer.",
    );
  }
  const codeChallenge = params.get("code_challenge") ?? "";
  if (
    params.get("code_challenge_method") !== "S256" ||
    !isCodeChallenge(codeChallenge)
  ) {
    return refused(
      "invalid_request",
      "Send a PKCE code_challenge with code_challenge_method=S256.",
    );
  }
  const state = params.get("state");
  if (state !== null && state.length > MAX_STATE_LENGTH) {
    return refused("invalid_request", "state is too long.");
  }
  // An app that names no resource means the main address.
  const resource = params.get("resource");
  const endpoint =
    resource === null ? { vaultId: null } : readMcpResource(resource);
  if (!endpoint) {
    return refused(
      "invalid_target",
      "resource is not an MCP address of this server.",
    );
  }
  return {
    ok: true,
    request: {
      clientId,
      redirectUri,
      state,
      codeChallenge,
      resourceVaultId: endpoint.vaultId,
    },
  };
};

/** The dashboard page that shows one request to the person who decides. */
const consentPage = (requestId: string): string =>
  `${appOrigin()}/authorize/${requestId}`;

export const authorize = async (c: Context) => {
  const asked = readAuthorizeRequest(new URL(c.req.url).searchParams);
  if (!asked.ok) return oauthError(c, asked.error, asked.description);
  if (!canHashCredentials()) {
    return oauthError(
      c,
      "temporarily_unavailable",
      CREDENTIAL_PEPPER_MISSING_MESSAGE,
      503,
    );
  }
  const stored = await storeMcpAuthorization(asked.request, clientAddress(c));
  if ("retryAfterSeconds" in stored) {
    c.header("Retry-After", String(stored.retryAfterSeconds));
    return oauthError(
      c,
      "temporarily_unavailable",
      "Too many sign-ins were started from this network. Try again later.",
      429,
    );
  }
  c.header("Cache-Control", "no-store");
  return c.redirect(consentPage(stored.id), 302);
};
