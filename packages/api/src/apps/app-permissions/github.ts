import type { AppPermissionDefinition, AppTool, AppToolGroup } from "./types";

const githubGroups: AppToolGroup[] = [
  {
    category: "read",
    tools: [
      {
        id: "git_clone",
        name: "Git clone / pull",
        description:
          "Clone or pull repository contents via git over HTTPS, download Git LFS files and check their locks",
        hostPattern: "github.com",
        pathPattern: "/*/*/git-upload-pack",
        aliasPatterns: [
          "/*/*/info/lfs/objects/batch",
          "/*/*/info/lfs/locks/verify",
        ],
        method: "POST",
        lfsOps: "download",
      },
      {
        id: "get_repo",
        name: "Read repository",
        description: "Get repository details, files, and metadata",
        hostPattern: "api.github.com",
        pathPattern: "/repos/*/*",
        method: "GET",
      },
      {
        id: "get_current_user",
        name: "Get authenticated user",
        description:
          "Get the profile of the currently authenticated user (token validation)",
        hostPattern: "api.github.com",
        pathPattern: "/user",
        method: "GET",
      },
      {
        id: "list_repos",
        name: "List repositories",
        description: "List repositories for the authenticated user",
        hostPattern: "api.github.com",
        pathPattern: "/user/repos",
        method: "GET",
      },
      {
        id: "list_pulls",
        name: "List pull requests",
        description: "List pull requests in a repository",
        hostPattern: "api.github.com",
        pathPattern: "/repos/*/*/pulls",
        method: "GET",
      },
      {
        id: "list_issues",
        name: "List issues",
        description: "List issues in a repository",
        hostPattern: "api.github.com",
        pathPattern: "/repos/*/*/issues",
        method: "GET",
      },
      {
        id: "search",
        name: "Search",
        description:
          "Search issues, pull requests, code, repositories, and users",
        hostPattern: "api.github.com",
        pathPattern: "/search/*",
        method: "GET",
      },
      {
        id: "graphql_query",
        name: "GraphQL API (queries)",
        description:
          "Read-only GraphQL queries (how the gh CLI lists issues, PRs, and repos). Anything that isn't clearly a pure query counts as a mutation.",
        hostPattern: "api.github.com",
        pathPattern: "/graphql",
        method: "POST",
        graphqlOps: "query",
      },
      {
        id: "read_raw_content",
        name: "Read raw file content",
        description: "Fetch raw file contents from raw.githubusercontent.com",
        hostPattern: "raw.githubusercontent.com",
        pathPattern: "/*",
        method: "GET",
      },
    ],
  },
  {
    category: "write",
    tools: [
      {
        id: "git_push",
        name: "Git push",
        description:
          "Push commits to a repository via git over HTTPS, upload Git LFS files, and lock or unlock them",
        hostPattern: "github.com",
        pathPattern: "/*/*/git-receive-pack",
        aliasPatterns: [
          "/*/*/info/lfs/objects/batch",
          "/*/*/info/lfs/locks",
          "/*/*/info/lfs/locks/*/unlock",
        ],
        method: "POST",
        lfsOps: "upload",
      },
      {
        id: "create_pull",
        name: "Create pull request",
        description: "Create a new pull request",
        hostPattern: "api.github.com",
        pathPattern: "/repos/*/*/pulls",
        method: "POST",
      },
      {
        id: "create_comment",
        name: "Create comment",
        description: "Comment on an issue or pull request",
        hostPattern: "api.github.com",
        pathPattern: "/repos/*/*/issues/*/comments",
        method: "POST",
      },
      {
        id: "create_issue",
        name: "Create issue",
        description: "Create a new issue in a repository",
        hostPattern: "api.github.com",
        pathPattern: "/repos/*/*/issues",
        method: "POST",
      },
      {
        id: "update_issue",
        name: "Update issue",
        description:
          "Edit, close, or reopen an issue, or edit an issue comment",
        hostPattern: "api.github.com",
        pathPattern: "/repos/*/*/issues/*",
        method: "PATCH",
      },
      {
        id: "update_pull",
        name: "Update pull request",
        description:
          "Edit, close, or reopen a pull request, or edit a review comment",
        hostPattern: "api.github.com",
        pathPattern: "/repos/*/*/pulls/*",
        method: "PATCH",
      },
      {
        id: "graphql_mutation",
        name: "GraphQL API (mutations)",
        description:
          "GraphQL writes (how the gh CLI creates issues, PRs, and comments). Blocking this blocks every GraphQL request that isn't a pure query.",
        hostPattern: "api.github.com",
        pathPattern: "/graphql",
        method: "POST",
        graphqlOps: "mutation",
      },
      {
        id: "delete_branch",
        name: "Delete branch",
        description: "Delete a git branch reference",
        hostPattern: "api.github.com",
        pathPattern: "/repos/*/*/git/refs/*",
        method: "DELETE",
      },
      {
        id: "upload_release_asset",
        name: "Upload release asset",
        description: "Attach a file to a release (how gh release upload works)",
        hostPattern: "uploads.github.com",
        pathPattern: "/repos/*/*/releases/*/assets",
        method: "POST",
      },
    ],
  },
];

/**
 * A gist is a git repository on its own host: `gist.github.com/<id>.git`, or
 * `gist.github.com/<user>/<id>.git`. Only a person's own account reaches
 * gists (a GitHub App has none, and the gateway injects no App token there),
 * so only the personal app's git tools cover them.
 */
const GIST_HOST = "gist.github.com";

/** The git tools, by the pack service each one names. */
const GIT_PACK_SERVICES: ReadonlyMap<string, string> = new Map([
  ["git_clone", "git-upload-pack"],
  ["git_push", "git-receive-pack"],
]);

const withGists = (tool: AppTool): AppTool => {
  const service = GIT_PACK_SERVICES.get(tool.id);
  if (!service) return tool;
  return {
    ...tool,
    hostAliasPatterns: [GIST_HOST],
    aliasPatterns: [...(tool.aliasPatterns ?? []), `/*/${service}`],
  };
};

// Other reads stay on Always allow: the one GET family that returns a secret
// (secret scanning alerts) is held by the gateway whatever a grant allows
// (`catalog-unlisted-reads.test.ts`).
export const githubPermissions: AppPermissionDefinition = {
  provider: "github",
  unlistedReads: "allow",
  groups: githubGroups.map((group) => ({
    ...group,
    tools: group.tools.map(withGists),
  })),
};

export const githubAppPermissions: AppPermissionDefinition = {
  provider: "github-app",
  unlistedReads: "allow",
  groups: githubGroups,
};
