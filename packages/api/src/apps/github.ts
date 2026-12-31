import { completeCodeExchange } from "./oauth/code-exchange";
import { NO_PERMISSION } from "./tool-scopes";
import type { AppDefinition } from "./types";

export const github: AppDefinition = {
  id: "github",
  setupGuideUrl: "https://onecli.sh/docs/integrations/github",
  name: "GitHub",
  icon: "/icons/github.svg",
  apiDocsUrl: "https://docs.github.com/en/rest",
  darkIcon: "/icons/github-light.svg",
  description: "Repositories, issues, pull requests, and GitHub Actions.",
  connectionMethod: {
    type: "oauth",
    defaultScopes: [
      "repo",
      "user",
      "gist",
      "notifications",
      "project",
      "codespace",
      "workflow",
    ],
    permissions: [
      {
        scope: "repo",
        name: "Repositories",
        description: "Code, issues, and pull requests",
        access: "write",
      },
      {
        scope: "user",
        name: "Profile",
        description: "Email, name, and avatar",
        access: "read",
      },
      {
        scope: "gist",
        name: "Gists",
        description: "Create and manage gists",
        access: "write",
      },
      {
        scope: "notifications",
        name: "Notifications",
        description: "View notifications",
        access: "read",
      },
      {
        scope: "project",
        name: "Projects",
        description: "Manage project boards",
        access: "write",
      },
      {
        scope: "codespace",
        name: "Codespaces",
        description: "Create and manage",
        access: "write",
      },
      {
        scope: "workflow",
        name: "Actions",
        description: "Update workflow files",
        access: "write",
      },
    ],
    // Of the scopes asked, only `repo` writes to a repository: the others
    // are for gists, projects, codespaces, the profile and notifications.
    // `public_repo` is not asked for, and writes to public repositories, so
    // a grant cut down to it keeps the writes. A push is to a gist too,
    // which `gist` writes. Reads need nothing, since any token reads what
    // is public. A GraphQL mutation can be for any of them, so any keeps it.
    toolScopes: {
      read: NO_PERMISSION,
      write: ["repo", "public_repo"],
      tools: {
        git_push: ["repo", "public_repo", "gist"],
        graphql_mutation: [
          "repo",
          "public_repo",
          "user",
          "gist",
          "notifications",
          "project",
          "codespace",
          "workflow",
        ],
      },
    },
    buildAuthUrl: ({ appCredentials, redirectUri, scopes, state }) => {
      const url = new URL("https://github.com/login/oauth/authorize");
      url.searchParams.set("client_id", appCredentials.clientId!);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("scope", scopes.join(" "));
      url.searchParams.set("state", state);
      url.searchParams.set("prompt", "select_account");
      return url.toString();
    },
    exchangeCode: async ({ appCredentials, callbackParams, redirectUri }) => {
      const tokenRes = await fetch(
        "https://github.com/login/oauth/access_token",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client_id: appCredentials.clientId!,
            client_secret: appCredentials.clientSecret!,
            code: callbackParams.code!,
            redirect_uri: redirectUri,
          }),
        },
      );

      if (!tokenRes.ok) {
        throw new Error(
          `GitHub token exchange failed: ${tokenRes.status} ${tokenRes.statusText}`,
        );
      }

      return completeCodeExchange(
        tokenRes,
        "https://api.github.com/user",
        (user: { login?: string; name?: string; avatar_url?: string }) => ({
          username: user.login,
          name: user.name,
          avatarUrl: user.avatar_url,
        }),
      );
    },
  },
  configurable: {
    hint: "Create an OAuth App under GitHub Developer Settings.",
    fields: [
      {
        name: "clientId",
        label: "Client ID",
        placeholder: "Ov23li...",
      },
      {
        name: "clientSecret",
        label: "Client Secret",
        placeholder: "secret_...",
        secret: true,
      },
    ],
    envDefaults: {
      clientId: "GITHUB_CLIENT_ID",
      clientSecret: "GITHUB_CLIENT_SECRET",
    },
  },
};
