import { z } from "zod";
import { idSchema, lookUpToken } from "./oauth/token-lookup";
import type { AppDefinition } from "./types";

// 37signals requires this on every API call. A missing User-Agent is a 400.
// https://github.com/basecamp/bc3-api#identifying-your-application
export const BASECAMP_USER_AGENT = "OneCLI (https://onecli.sh)";

const AUTHORIZE_URL = "https://launchpad.37signals.com/authorization/new";
const TOKEN_URL = "https://launchpad.37signals.com/authorization/token";
const AUTHORIZATION_URL = "https://launchpad.37signals.com/authorization.json";

const authorizationSchema = z.object({
  identity: z
    .object({
      first_name: z.string().optional(),
      last_name: z.string().optional(),
      email_address: z.string().optional(),
    })
    .optional(),
  accounts: z
    .array(
      z.object({
        product: z.string(),
        id: idSchema,
        name: z.string(),
        href: z.string(),
      }),
    )
    .optional(),
});

const tokenResponseSchema = z.object({
  access_token: z.string().optional(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  token_type: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

export const basecamp: AppDefinition = {
  id: "basecamp",
  setupGuideUrl: "https://onecli.sh/docs/integrations/basecamp",
  name: "Basecamp",
  apiDocsUrl: "https://github.com/basecamp/bc3-api",
  icon: "/icons/basecamp.svg",
  description: "Projects, to-dos, messages, and activity in Basecamp.",
  connectionMethod: {
    type: "oauth",
    // Launchpad does not take OAuth scopes. The current authorize URL uses
    // response_type=code. type=web_server is still accepted and not recommended.
    // https://github.com/basecamp/bc3-api/blob/master/sections/authentication.md
    buildAuthUrl: ({ appCredentials, redirectUri, state }) => {
      const url = new URL(AUTHORIZE_URL);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", appCredentials.clientId!);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("state", state);
      return url.toString();
    },
    exchangeCode: async ({ appCredentials, callbackParams, redirectUri }) => {
      const tokenRes = await fetch(TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "User-Agent": BASECAMP_USER_AGENT,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: appCredentials.clientId!,
          client_secret: appCredentials.clientSecret!,
          redirect_uri: redirectUri,
          code: callbackParams.code!,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });

      if (!tokenRes.ok) {
        throw new Error(
          `Basecamp token exchange failed: ${tokenRes.status} ${tokenRes.statusText}`,
        );
      }

      const parsedToken = tokenResponseSchema.safeParse(
        await tokenRes.json().catch(() => null),
      );
      if (!parsedToken.success) {
        throw new Error("Invalid Basecamp token response");
      }
      const tokenData = parsedToken.data;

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
        user_agent: BASECAMP_USER_AGENT,
      };

      const answer = await lookUpToken(
        "basecamp",
        AUTHORIZATION_URL,
        authorizationSchema,
        {
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            Accept: "application/json",
            "User-Agent": BASECAMP_USER_AGENT,
          },
          redirect: "error",
        },
      );
      const identity = answer?.identity;
      const name = [identity?.first_name, identity?.last_name]
        .filter(Boolean)
        .join(" ");
      const accounts = (answer?.accounts ?? [])
        .filter((account) => account.product === "bc3")
        .map((account) => ({
          id: account.id,
          name: account.name,
          href: account.href,
        }));
      const metadata =
        answer && (identity?.email_address || name || accounts.length > 0)
          ? {
              ...(identity?.email_address
                ? { username: identity.email_address }
                : {}),
              ...(name ? { name } : {}),
              accounts,
            }
          : undefined;

      return { credentials, scopes: [], metadata };
    },
  },
  configurable: {
    hint: "Register an OAuth app at launchpad.37signals.com/integrations.",
    fields: [
      {
        name: "clientId",
        label: "Client ID",
        placeholder: "your-basecamp-client-id",
      },
      {
        name: "clientSecret",
        label: "Client Secret",
        placeholder: "your-basecamp-client-secret",
        secret: true,
      },
    ],
    envDefaults: {
      clientId: "BASECAMP_CLIENT_ID",
      clientSecret: "BASECAMP_CLIENT_SECRET",
    },
  },
};
