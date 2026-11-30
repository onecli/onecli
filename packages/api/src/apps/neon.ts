import type { AppDefinition } from "./types";
import { pkceChallenge, pkceVerifier } from "./oauth/pkce";

// Neon's OAuth server (oauth2.neon.tech) is an OpenID Connect provider that
// requires PKCE (S256) on the authorization code grant, and only issues a
// refresh token when both `offline` and `offline_access` are requested.
// Project and organization access use Neon's predefined `urn:neoncloud:*`
// scopes; custom scopes are rejected with `invalid_scope`.
// https://neon.com/docs/guides/oauth-integration
const NEON_SCOPES = [
  "openid",
  "offline",
  "offline_access",
  "urn:neoncloud:projects:create",
  "urn:neoncloud:projects:read",
  "urn:neoncloud:projects:update",
  "urn:neoncloud:projects:delete",
  "urn:neoncloud:orgs:read",
];

export const neon: AppDefinition = {
  id: "neon",
  name: "Neon",
  apiDocsUrl:
    "https://api-docs.neon.tech/reference/getting-started-with-neon-api",
  icon: "/icons/neon.svg",
  description:
    "Serverless Postgres projects, branches, databases, and computes.",
  connectionMethod: {
    type: "oauth",
    defaultScopes: NEON_SCOPES,
    permissions: [
      {
        scope: "urn:neoncloud:projects:read",
        name: "Projects",
        description:
          "View projects, branches, databases, roles, computes, and operations",
        access: "read",
      },
      {
        scope: "urn:neoncloud:orgs:read",
        name: "Organizations",
        description: "View organizations and their members",
        access: "read",
      },
      {
        scope: "urn:neoncloud:projects:create",
        name: "Create projects",
        description: "Create projects, branches, databases, and roles",
        access: "write",
      },
      {
        scope: "urn:neoncloud:projects:update",
        name: "Update projects",
        description: "Modify project settings, branches, and computes",
        access: "write",
      },
      {
        scope: "urn:neoncloud:projects:delete",
        name: "Delete projects",
        description: "Delete projects, branches, databases, and roles",
        access: "write",
      },
    ],
    buildAuthUrl: async ({ appCredentials, redirectUri, scopes, state }) => {
      if (!appCredentials.clientId) {
        throw new Error("Neon OAuth client ID not configured");
      }

      const challenge = await pkceChallenge(await pkceVerifier(state));

      const url = new URL("https://oauth2.neon.tech/oauth2/auth");
      url.searchParams.set("client_id", appCredentials.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", scopes.join(" "));
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      return url.toString();
    },
    exchangeCode: async ({ appCredentials, callbackParams, redirectUri }) => {
      if (callbackParams.error) {
        throw new Error(
          `Neon authorization error: ${callbackParams.error} (${callbackParams.error_description ?? "no description"})`,
        );
      }
      if (!callbackParams.code) {
        throw new Error("Neon callback missing authorization code");
      }
      if (!callbackParams.state) {
        throw new Error("Neon callback missing state parameter");
      }
      if (!appCredentials.clientId || !appCredentials.clientSecret) {
        throw new Error("Neon OAuth credentials not configured");
      }

      // Client credentials ride in the form body (`client_secret_post`), as
      // Neon's docs and reference app do. Hydra enforces each client's
      // registered auth method, so Basic auth would fail with
      // `invalid_client` for a client registered for `client_secret_post`.
      const tokenRes = await fetch("https://oauth2.neon.tech/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: callbackParams.code,
          redirect_uri: redirectUri,
          client_id: appCredentials.clientId,
          client_secret: appCredentials.clientSecret,
          code_verifier: await pkceVerifier(callbackParams.state),
        }),
      });

      if (!tokenRes.ok) {
        throw new Error(
          `Neon token exchange failed: ${tokenRes.status} ${tokenRes.statusText}`,
        );
      }

      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        token_type?: string;
        scope?: string;
        error?: string;
        error_description?: string;
      };

      if (tokenData.error || !tokenData.access_token) {
        throw new Error(
          tokenData.error_description ?? "Failed to exchange code for token",
        );
      }

      const expiresAt = tokenData.expires_in
        ? Math.floor(Date.now() / 1000) + tokenData.expires_in
        : undefined;

      const credentials: Record<string, unknown> = {
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token,
        token_type: tokenData.token_type,
        expires_at: expiresAt,
      };

      // Hydra echoes the granted scopes (space-separated, RFC 6749).
      const granted = tokenData.scope?.split(" ").filter(Boolean) ?? [];
      const scopes = granted.length > 0 ? granted : NEON_SCOPES;

      const metadata: Record<string, unknown> = {};
      try {
        const userRes = await fetch(
          "https://console.neon.tech/api/v2/users/me",
          {
            headers: {
              Authorization: `Bearer ${tokenData.access_token}`,
              Accept: "application/json",
            },
          },
        );

        if (userRes.ok) {
          const user = (await userRes.json()) as {
            id?: string;
            email?: string;
            login?: string;
            name?: string;
            last_name?: string;
            image?: string;
          };
          const fullName = [user.name, user.last_name]
            .filter(Boolean)
            .join(" ");
          metadata.username = user.email ?? user.login;
          metadata.name = fullName || user.email || user.login;
          if (user.email) metadata.email = user.email;
          if (user.image) metadata.avatarUrl = user.image;
          metadata.userId = user.id;
        }
      } catch {
        // User fetch failed — continue without metadata
      }

      return { credentials, scopes, metadata };
    },
  },
  configurable: {
    hint: "Neon issues OAuth apps to partners: ask your Neon point of contact for one registered with the Redirect URI below, client_secret_post auth, and the projects and orgs:read scopes.",
    fields: [
      {
        name: "clientId",
        label: "Client ID",
        placeholder: "your-neon-oauth-client-id",
      },
      {
        name: "clientSecret",
        label: "Client Secret",
        placeholder: "Neon OAuth client secret",
        secret: true,
      },
    ],
    envDefaults: {
      clientId: "NEON_CLIENT_ID",
      clientSecret: "NEON_CLIENT_SECRET",
    },
  },
};
