import { z } from "zod";
import { lookUpToken } from "./oauth/token-lookup";
import type { AppDefinition } from "./types";

const authorizedUserSchema = z.object({
  user: z.object({
    username: z.string(),
    email: z.string().optional(),
    profilePicture: z.string().optional(),
  }),
});

export const clickup: AppDefinition = {
  id: "clickup",
  name: "ClickUp",
  icon: "/icons/clickup.svg",
  apiDocsUrl: "https://developer.clickup.com/reference/getauthorizeduser",
  description: "Tasks, lists, spaces, and ClickUp Docs.",
  connectionMethod: {
    type: "oauth",
    buildAuthUrl: ({ appCredentials, redirectUri, state }) => {
      const url = new URL("https://app.clickup.com/api");
      url.searchParams.set("client_id", appCredentials.clientId!);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("state", state);
      return url.toString();
    },
    exchangeCode: async ({ appCredentials, callbackParams }) => {
      const tokenRes = await fetch(
        "https://api.clickup.com/api/v2/oauth/token",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: appCredentials.clientId!,
            client_secret: appCredentials.clientSecret!,
            code: callbackParams.code!,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        },
      );

      if (!tokenRes.ok) {
        throw new Error(
          `ClickUp token exchange failed: ${tokenRes.status} ${tokenRes.statusText}`,
        );
      }

      const tokenData = (await tokenRes.json().catch(() => {
        throw new Error("ClickUp token exchange returned invalid JSON");
      })) as {
        access_token?: string;
        token_type?: string;
        error?: string;
        error_description?: string;
      };

      if (tokenData.error || !tokenData.access_token) {
        throw new Error(
          tokenData.error_description ?? "Failed to exchange code for token",
        );
      }

      const answer = await lookUpToken(
        "clickup",
        "https://api.clickup.com/api/v2/user",
        authorizedUserSchema,
        {
          headers: { Authorization: `Bearer ${tokenData.access_token}` },
          redirect: "error",
        },
      );
      const user = answer?.user;
      const metadata = user && {
        username: user.email ?? user.username,
        name: user.username,
        ...(user.profilePicture ? { avatarUrl: user.profilePicture } : {}),
      };

      return {
        credentials: {
          access_token: tokenData.access_token,
          token_type: tokenData.token_type,
        },
        scopes: [],
        metadata,
      };
    },
  },
  configurable: {
    hint: "Create an OAuth app in ClickUp Developer Settings.",
    fields: [
      {
        name: "clientId",
        label: "Client ID",
        placeholder: "your-clickup-client-id",
      },
      {
        name: "clientSecret",
        label: "Client Secret",
        placeholder: "your-clickup-client-secret",
        secret: true,
      },
    ],
    envDefaults: {
      clientId: "CLICKUP_CLIENT_ID",
      clientSecret: "CLICKUP_CLIENT_SECRET",
    },
  },
};
