import type { AppDefinition } from "./types";

export const monday: AppDefinition = {
  id: "monday",
  setupGuideUrl: "https://onecli.sh/docs/integrations/monday",
  name: "monday.com",
  apiDocsUrl: "https://developer.monday.com/api-reference/docs/basics",
  icon: "/icons/monday.svg",
  description: "Boards, items, docs, and workspace management.",
  connectNote: {
    text: "Only a monday.com account admin can install OneCLI.",
    fallback: "Not an admin? Ask yours to install it from the marketplace.",
    link: {
      // Mintlify derives the anchor from the heading "If you’re not a
      // Monday.com admin", keeping its curly apostrophe and splitting on the
      // dot, so this is the id the live page actually has.
      url: "https://onecli.sh/docs/integrations/monday#if-you’re-not-a-monday-com-admin",
      label: "How to get it installed",
    },
  },
  connectionMethod: {
    type: "oauth",
    // No `scope` is sent on authorize, so monday grants the full list ticked
    // on the app in its Developer Center (OAuth & Permissions). Keep this list
    // identical to that page, or every connection reads as "Missing
    // permissions" for the scopes only listed here.
    expectedScopes: [
      "me:read",
      "account:read",
      "boards:read",
      "boards:write",
      "docs:read",
      "docs:write",
      "updates:read",
      "updates:write",
      "workspaces:read",
      "workspaces:write",
      "users:read",
      "teams:read",
      "tags:read",
      "webhooks:write",
      "notifications:write",
      "assets:read",
    ],
    permissions: [
      {
        scope: "me:read",
        name: "Profile",
        description: "Your name, email, and avatar",
        access: "read",
      },
      {
        scope: "account:read",
        name: "Account",
        description: "Account info and settings",
        access: "read",
      },
      {
        scope: "boards:read",
        name: "Read boards",
        description: "View boards, items, and columns",
        access: "read",
      },
      {
        scope: "boards:write",
        name: "Write boards",
        description: "Create and modify boards, items, and columns",
        access: "write",
      },
      {
        scope: "docs:read",
        name: "Read docs",
        description: "View documents",
        access: "read",
      },
      {
        scope: "docs:write",
        name: "Write docs",
        description: "Create and edit documents",
        access: "write",
      },
      {
        scope: "updates:read",
        name: "Read updates",
        description: "View comments and updates",
        access: "read",
      },
      {
        scope: "updates:write",
        name: "Write updates",
        description: "Post comments and updates",
        access: "write",
      },
      {
        scope: "workspaces:read",
        name: "Read workspaces",
        description: "View workspaces",
        access: "read",
      },
      {
        scope: "workspaces:write",
        name: "Write workspaces",
        description: "Create and modify workspaces",
        access: "write",
      },
      {
        scope: "users:read",
        name: "Users",
        description: "View user profiles",
        access: "read",
      },
      {
        scope: "teams:read",
        name: "Teams",
        description: "View team info",
        access: "read",
      },
      {
        scope: "tags:read",
        name: "Tags",
        description: "View account tags",
        access: "read",
      },
      {
        scope: "assets:read",
        name: "Assets",
        description: "View file assets",
        access: "read",
      },
      {
        scope: "webhooks:write",
        name: "Webhooks",
        description: "Manage webhook configurations",
        access: "write",
      },
      {
        scope: "notifications:write",
        name: "Notifications",
        description: "Send user notifications",
        access: "write",
      },
    ],
    // Each query and mutation names the scope of its own resource, and a
    // write scope is not said to read: boards, items and columns are all
    // under the boards pair. A mutation also works with the narrower scope
    // for what it does (`boards:create`, `items:update`), for an app set up
    // with those.
    toolScopes: {
      tools: {
        query_boards: ["boards:read"],
        query_users: ["users:read"],
        query_docs: ["docs:read"],
        query_updates: ["updates:read"],
        query_workspaces: ["workspaces:read"],
        mutate_boards: [
          "boards:write",
          "boards:create",
          "boards:update",
          "boards:delete",
          "items:create",
          "items:update",
          "items:delete",
        ],
        mutate_docs: [
          "docs:write",
          "docs:create",
          "docs:update",
          "docs:delete",
        ],
        mutate_updates: [
          "updates:write",
          "updates:create",
          "updates:update",
          "updates:delete",
        ],
        manage_webhooks: ["webhooks:write"],
        send_notifications: ["notifications:write"],
      },
    },
    buildAuthUrl: ({ appCredentials, redirectUri, state }) => {
      if (!appCredentials.clientId) {
        throw new Error("Monday.com OAuth client ID not configured");
      }
      const url = new URL("https://auth.monday.com/oauth2/authorize");
      url.searchParams.set("client_id", appCredentials.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("state", state);
      // monday only lets an account use an app once an account admin has
      // installed it. This sends an admin whose account lacks OneCLI to the
      // install page first, then straight back to authorize — no marketplace
      // detour. Non-admins still need their admin (see connectNote).
      url.searchParams.set("force_install_if_needed", "true");
      return url.toString();
    },
    exchangeCode: async ({ appCredentials, callbackParams, redirectUri }) => {
      if (callbackParams.error) {
        throw new Error(
          `Monday.com authorization error: ${callbackParams.error} (${callbackParams.error_description ?? "no description"})`,
        );
      }

      if (!callbackParams.code) {
        throw new Error("Monday.com callback missing authorization code");
      }
      if (!appCredentials.clientId || !appCredentials.clientSecret) {
        throw new Error("Monday.com OAuth credentials not configured");
      }

      const tokenRes = await fetch("https://auth.monday.com/oauth2/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: appCredentials.clientId,
          client_secret: appCredentials.clientSecret,
          code: callbackParams.code,
          redirect_uri: redirectUri,
        }),
      });

      if (!tokenRes.ok) {
        const errorBody = await tokenRes.text();
        throw new Error(
          `Monday.com token exchange failed: ${tokenRes.status} ${tokenRes.statusText} (${errorBody})`,
        );
      }

      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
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

      const credentials: Record<string, unknown> = {
        access_token: tokenData.access_token,
        token_type: tokenData.token_type ?? "Bearer",
      };

      // monday documents the granted `scope` as comma-separated (its own
      // example shows spaces), so accept either.
      const scopes = tokenData.scope?.split(/[\s,]+/).filter(Boolean) ?? [];

      const metadata: Record<string, unknown> = {};
      try {
        const userRes = await fetch("https://api.monday.com/v2", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenData.access_token}`,
          },
          body: JSON.stringify({
            query:
              "{ me { id name email photo_original account { id name } } }",
          }),
        });

        if (userRes.ok) {
          const body = (await userRes.json()) as {
            data?: {
              me?: {
                id?: number;
                name?: string;
                email?: string;
                photo_original?: string;
                account?: { id?: string | number; name?: string };
              };
            };
          };
          const me = body.data?.me;
          if (me) {
            metadata.username = me.email;
            metadata.name = me.name;
            metadata.avatarUrl = me.photo_original;
            metadata.mondayUserId = me.id;
            // One address can be in several monday accounts, and a token is
            // for one of them.
            if (me.account?.id) metadata.workspaceId = String(me.account.id);
            if (me.account?.name) metadata.workspaceName = me.account.name;
          }
        }
      } catch {
        // User info fetch failed — continue without metadata
      }

      return { credentials, scopes, metadata };
    },
  },
  configurable: {
    hint: "Create an app in the Monday.com Developer Center.",
    fields: [
      {
        name: "clientId",
        label: "Client ID",
        placeholder: "32e8...",
      },
      {
        name: "clientSecret",
        label: "Client Secret",
        placeholder: "0ffb...",
        secret: true,
      },
    ],
    envDefaults: {
      clientId: "MONDAY_CLIENT_ID",
      clientSecret: "MONDAY_CLIENT_SECRET",
    },
  },
};
