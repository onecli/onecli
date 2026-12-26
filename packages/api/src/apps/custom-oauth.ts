import { z } from "zod";
import { isBareHostname } from "../lib/connection-display";
import { pkceChallenge, pkceVerifier } from "./oauth/pkce";
import type { AppDefinition } from "./types";

// A bring-your-own OAuth 2.0 authorization-code app for any API OneCLI has no
// built-in app for (Box, Intercom, ...). Everything provider-specific comes
// from the app config: the two endpoints, the API hosts the token is sent to,
// the scopes, and the client. The connection stores the token endpoint and
// the hosts it was minted for, so the gateway refreshes at that endpoint and
// injects `Authorization: Bearer` only on those hosts. Saving a new config
// disconnects existing accounts, so a connection never outlives the config
// its hosts and endpoint came from.

export const CUSTOM_OAUTH_PROVIDER = "custom-oauth";

/** Upper bound on a reported access-token lifetime: one year. */
const MAX_ACCESS_TOKEN_SECONDS = 365 * 24 * 60 * 60;
const MAX_API_HOSTS = 20;

/** The error codes RFC 6749 section 5.2 defines for a token request. A code
 *  outside this list is the provider's own text and is never shown. */
const TOKEN_ERROR_CODES = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
]);

const tokenSchema = z.object({
  access_token: z.string().trim().min(1),
  refresh_token: z.string().trim().min(1).optional(),
  // Some token endpoints send the lifetime as a numeric string.
  expires_in: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_ACCESS_TOKEN_SECONDS)
    .optional(),
  // The gateway injects the token as `Bearer`; any other type would not work.
  token_type: z
    .string()
    .regex(/^bearer$/i)
    .optional(),
  scope: z.string().optional(),
});

/** A host the token may be sent to or fetched from: a public DNS name, never
 *  an IP literal, `localhost` or another single-label name. */
const isPublicHostname = (host: string): boolean =>
  isBareHostname(host) && /\.[a-z][a-z0-9-]*$/.test(host);

/** A configured endpoint: an `https` URL on a public host, with no
 *  credentials, port or fragment. Returns the URL as given (query kept). */
export const endpointUrl = (raw: unknown, what: string): URL => {
  const invalid = () => new Error(`Invalid ${what}`);
  if (typeof raw !== "string") throw invalid();
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw invalid();
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !isPublicHostname(url.hostname)
  ) {
    throw invalid();
  }
  return url;
};

/** The API hosts from the config: bare public hostnames separated by commas
 *  or whitespace, lowercased and deduplicated. */
export const apiHosts = (raw: unknown): string[] => {
  const invalid = () => new Error("Invalid API hosts");
  if (typeof raw !== "string") throw invalid();
  const hosts = [
    ...new Set(
      raw
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean),
    ),
  ];
  if (
    hosts.length === 0 ||
    hosts.length > MAX_API_HOSTS ||
    !hosts.every(isPublicHostname)
  ) {
    throw invalid();
  }
  return hosts;
};

/** The scopes from the config, separated by commas or whitespace. */
const configuredScopes = (raw: unknown): string[] =>
  typeof raw === "string" ? raw.split(/[\s,]+/).filter(Boolean) : [];

const requireClient = (appCredentials: Record<string, string>) => {
  if (!appCredentials.clientId || !appCredentials.clientSecret) {
    throw new Error("Custom OAuth app credentials not configured");
  }
};

export const customOauth: AppDefinition = {
  id: CUSTOM_OAUTH_PROVIDER,
  name: "Custom OAuth app",
  icon: "/icons/custom-oauth.svg",
  description:
    "Any API that uses standard OAuth 2.0 sign-in, with your own OAuth app.",
  connectionMethod: {
    type: "oauth",
    buildAuthUrl: async ({ appCredentials, redirectUri, state }) => {
      requireClient(appCredentials);
      apiHosts(appCredentials.apiHosts);
      endpointUrl(appCredentials.tokenUrl, "token URL");
      const url = endpointUrl(
        appCredentials.authorizationUrl,
        "authorization URL",
      );
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", appCredentials.clientId!);
      url.searchParams.set("redirect_uri", redirectUri);
      const scopes = configuredScopes(appCredentials.scopes);
      if (scopes.length > 0) url.searchParams.set("scope", scopes.join(" "));
      url.searchParams.set("state", state);
      // PKCE (RFC 7636). An authorization server without it ignores both
      // parameters (RFC 6749 section 3.1).
      url.searchParams.set(
        "code_challenge",
        await pkceChallenge(await pkceVerifier(state)),
      );
      url.searchParams.set("code_challenge_method", "S256");
      return url.toString();
    },
    exchangeCode: async ({
      appCredentials,
      callbackParams,
      redirectUri,
      safeFetch,
    }) => {
      if (callbackParams.error) {
        throw new Error("Authorization was denied or failed");
      }
      if (!callbackParams.code || !callbackParams.state) {
        throw new Error("Callback missing authorization code");
      }
      requireClient(appCredentials);
      const hosts = apiHosts(appCredentials.apiHosts);
      const tokenUrl = endpointUrl(appCredentials.tokenUrl, "token URL");

      // The guarded fetcher: a token URL whose host resolves to a private
      // address is refused, the connection goes to the address that was
      // checked, and a redirect is not followed.
      if (!safeFetch) throw new Error("Token exchange needs the guarded fetch");
      const tokenRes = await safeFetch(tokenUrl.toString(), undefined, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: callbackParams.code,
          redirect_uri: redirectUri,
          client_id: appCredentials.clientId!,
          client_secret: appCredentials.clientSecret!,
          code_verifier: await pkceVerifier(callbackParams.state),
        }),
      });
      // The reason is one of the fetcher's own fixed sentences.
      if (!tokenRes.ok) {
        throw new Error(`Token exchange failed: ${tokenRes.reason}`);
      }
      let body: unknown = null;
      try {
        body = JSON.parse(tokenRes.body);
      } catch {
        // Not JSON: handled below as an error status or an invalid response.
      }
      if (tokenRes.status < 200 || tokenRes.status >= 300) {
        // A standard RFC 6749 error code helps fix a misconfigured app; any
        // other text in the body is the provider's and is not repeated.
        const code = z.object({ error: z.string() }).safeParse(body);
        const known =
          code.success && TOKEN_ERROR_CODES.has(code.data.error)
            ? ` ${code.data.error}`
            : "";
        throw new Error(`Token exchange failed: ${tokenRes.status}${known}`);
      }
      const parsed = tokenSchema.safeParse(body);
      if (!parsed.success) {
        throw new Error(
          "Invalid token response: access token, refresh token, or token metadata",
        );
      }
      const token = parsed.data;

      const credentials: Record<string, unknown> = {
        access_token: token.access_token,
        token_type: "Bearer",
        // The gateway refreshes here (`TokenEndpoint::Declared`) and injects
        // only on these hosts (`credential_host_gate`).
        token_url: tokenUrl.toString(),
        api_hosts: hosts,
      };
      if (token.refresh_token) credentials.refresh_token = token.refresh_token;
      if (token.expires_in) {
        credentials.expires_at =
          Math.floor(Date.now() / 1000) + token.expires_in;
      }

      return {
        credentials,
        scopes:
          token.scope?.split(/[\s,]+/).filter(Boolean) ??
          configuredScopes(appCredentials.scopes),
        // Non-secret: picks the connection for a host before decryption, and
        // tells the user where the token works. No account name, email or
        // username: the label is the user's, so two accounts stay two.
        metadata: { api_hosts: hosts },
      };
    },
  },
  labelHint: 'e.g. "Box"',
  configurable: {
    hint: "Register an OAuth app with the provider, using the redirect URI shown here, then enter its endpoints and client.",
    fields: [
      {
        name: "authorizationUrl",
        label: "Authorization URL",
        description:
          "Where users sign in and grant access. Extra parameters, such as prompt=consent, can go in its query",
        placeholder: "https://account.box.com/api/oauth2/authorize",
      },
      {
        name: "tokenUrl",
        label: "Token URL",
        description: "Where codes and refresh tokens are exchanged for tokens",
        placeholder: "https://api.box.com/oauth2/token",
      },
      {
        name: "apiHosts",
        label: "API hosts",
        description:
          "The hosts that receive the access token, separated by commas",
        placeholder: "api.box.com, upload.box.com",
      },
      {
        name: "scopes",
        label: "Scopes",
        description:
          "The scopes to request, separated by spaces. Leave empty for a provider that grants its default access",
        placeholder: "root_readwrite",
        optional: true,
      },
      {
        name: "clientId",
        label: "Client ID",
        placeholder: "your-oauth-client-id",
      },
      {
        name: "clientSecret",
        label: "Client Secret",
        placeholder: "your-oauth-client-secret",
        secret: true,
      },
    ],
  },
};
