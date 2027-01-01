import { z } from "zod";
import type { AppDefinition } from "./types";

const SCOPES = ["tasks:read", "tasks:write"];
const tokenSchema = z.object({
  access_token: z.string().trim().min(1),
  token_type: z.string().optional(),
  refresh_token: z.string().optional(),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
});

export const ticktick: AppDefinition = {
  id: "ticktick",
  name: "TickTick",
  apiDocsUrl: "https://developer.ticktick.com/api#/openapi",
  icon: "/icons/ticktick.svg",
  description: "Manage tasks and projects in TickTick.",
  connectionMethod: {
    type: "oauth",
    defaultScopes: SCOPES,
    permissions: [
      {
        scope: "tasks:read",
        name: "Read tasks and projects",
        description: "List and inspect tasks and projects",
        access: "read",
      },
      {
        scope: "tasks:write",
        name: "Manage tasks and projects",
        description: "Create, update, complete, and delete tasks and projects",
        access: "write",
      },
    ],
    toolScopes: { read: ["tasks:read"], write: ["tasks:write"] },
    buildAuthUrl: ({ appCredentials, redirectUri, scopes, state }) => {
      if (!appCredentials.clientId) {
        throw new Error("TickTick OAuth client ID not configured");
      }
      const url = new URL("https://ticktick.com/oauth/authorize");
      url.searchParams.set("client_id", appCredentials.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", scopes.join(" "));
      url.searchParams.set("state", state);
      return url.toString();
    },
    exchangeCode: async ({ appCredentials, callbackParams, redirectUri }) => {
      if (callbackParams.error || !callbackParams.code) {
        throw new Error(
          "TickTick callback did not return an authorization code",
        );
      }
      const { clientId, clientSecret } = appCredentials;
      if (!clientId || !clientSecret) {
        throw new Error("TickTick OAuth client credentials not configured");
      }

      const basic = Buffer.from(`${clientId}:${clientSecret}`).toString(
        "base64",
      );
      const response = await fetch("https://ticktick.com/oauth/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          code: callbackParams.code,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
          scope: SCOPES.join(" "),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        throw new Error(`TickTick token exchange failed: ${response.status}`);
      }
      const token = tokenSchema.safeParse(
        await response.json().catch(() => null),
      );
      if (!token.success) throw new Error("Invalid TickTick token response");

      const { access_token, token_type, refresh_token, expires_in, scope } =
        token.data;
      const scopes = scope?.split(/\s+/).filter(Boolean) ?? [...SCOPES];

      if (scopes.includes("tasks:read")) {
        // The projects endpoint checks the read grant and has no account identity.
        const probe = await fetch("https://api.ticktick.com/open/v1/project", {
          headers: { Authorization: `Bearer ${access_token}` },
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        }).catch(() => null);
        void probe?.body?.cancel().catch(() => {});
        if (probe?.status === 401) {
          throw new Error("TickTick rejected the access token");
        }
      }

      return {
        credentials: {
          access_token,
          token_type,
          refresh_token,
          expires_at: expires_in
            ? Math.floor(Date.now() / 1000) + expires_in
            : undefined,
        },
        scopes,
      };
    },
  },
  configurable: {
    hint: "Register an OAuth application in the TickTick Developer Center.",
    fields: [
      {
        name: "clientId",
        label: "Client ID",
        placeholder: "Enter TickTick client ID",
      },
      {
        name: "clientSecret",
        label: "Client Secret",
        placeholder: "Enter TickTick client secret",
        secret: true,
      },
    ],
    envDefaults: {
      clientId: "TICKTICK_CLIENT_ID",
      clientSecret: "TICKTICK_CLIENT_SECRET",
    },
  },
};
