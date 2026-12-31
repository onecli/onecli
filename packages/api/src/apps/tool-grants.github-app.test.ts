import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import { missingPermissions } from "./missing-permissions";
import { getApp } from "./registry";
import {
  missingPermissionTools,
  reportedMissingPermissions,
  ungrantedTools,
  toolScopesOf,
} from "./tool-grants";

const APP = "github-app";

// The grant as the exchange stores it: the `permissions` object of GitHub's
// installation token answer, one `name:level` per entry.
const FULL = [
  "contents:write",
  "pull_requests:write",
  "issues:write",
  "actions:write",
  "checks:write",
  "statuses:write",
  "discussions:write",
  "repository_projects:write",
  "metadata:read",
];

const toolsOf = (category: "read" | "write") =>
  (getAppPermissionDefinition(APP)?.groups ?? [])
    .filter((group) => group.category === category)
    .flatMap((group) => group.tools.map((tool) => tool.id));

const READS = toolsOf("read");
const WRITES = toolsOf("write");

/** The full grant without one permission. */
const without = (name: string) =>
  FULL.filter((scope) => !scope.startsWith(`${name}:`));

/** The full grant with one permission held for reading only. */
const readOnly = (name: string) => [...without(name), `${name}:read`];

const hidden = (scopes: string[]) => [...ungrantedTools(APP, scopes)].sort();

describe("the GitHub App's own description of a full grant", () => {
  it("expects every permission it describes, in the form GitHub returns", () => {
    const method = getApp(APP)?.connectionMethod;
    expect(method?.type).toBe("oauth");
    if (method?.type !== "oauth") return;
    expect(method.expectedScopes).toEqual(FULL);
    expect(method.permissions?.map((p) => p.scope)).toEqual(FULL);
    expect(method.defaultScopes).toBeUndefined();
  });

  it("reports nothing missing for a full grant, or one that is not known", () => {
    expect(missingPermissions(APP, FULL)).toEqual([]);
    expect(missingPermissions(APP, [])).toEqual([]);
    expect(reportedMissingPermissions(APP, FULL)).toEqual([]);
    expect(reportedMissingPermissions(APP, [])).toEqual([]);
  });

  it("reports a permission held at a lower level, by its own name", () => {
    expect(reportedMissingPermissions(APP, readOnly("contents"))).toEqual([
      {
        scope: "contents:write",
        name: "Repository contents",
        description: "Code, commits, and branches",
      },
    ]);
  });

  it.each([
    "actions",
    "checks",
    "statuses",
    "discussions",
    "repository_projects",
  ])("says nothing of %s, which no tool waits on", (name) => {
    // Nothing is ticked when connecting, so there is nothing to add here.
    expect(reportedMissingPermissions(APP, without(name))).toEqual([]);
    expect(reportedMissingPermissions(APP, readOnly(name))).toEqual([]);
    expect(ungrantedTools(APP, without(name)).size).toBe(0);
  });

  it("says nothing of a customer's own app that holds a higher level", () => {
    const scopes = [
      ...without("repository_projects"),
      "repository_projects:admin",
    ];
    expect(reportedMissingPermissions(APP, scopes)).toEqual([]);
  });
});

describe("GitHub App, by the permission GitHub's reference gives each write", () => {
  it("leaves every tool when the installation holds all the app asks for", () => {
    expect(ungrantedTools(APP, FULL).size).toBe(0);
  });

  it("concludes nothing from a grant that is not known", () => {
    expect(ungrantedTools(APP, []).size).toBe(0);
    expect(ungrantedTools(APP, null).size).toBe(0);
    expect(ungrantedTools(APP, undefined).size).toBe(0);
  });

  it("contents for reading only, or not at all: no push and no branch delete", () => {
    expect(hidden(readOnly("contents"))).toEqual(["delete_branch", "git_push"]);
    expect(hidden(without("contents"))).toEqual(["delete_branch", "git_push"]);
  });

  it("pull requests for reading only: none is created or edited, comments stay through issues", () => {
    expect(hidden(readOnly("pull_requests"))).toEqual([
      "create_pull",
      "update_pull",
    ]);
  });

  it("issues for reading only: none is created, comments and edits stay through pull requests", () => {
    expect(hidden(readOnly("issues"))).toEqual(["create_issue"]);
  });

  it("neither issues nor pull requests for writing: no comment and no edit", () => {
    const scopes = [
      ...without("issues").filter((s) => !s.startsWith("pull_requests:")),
      "issues:read",
      "pull_requests:read",
    ];
    expect(hidden(scopes)).toEqual([
      "create_comment",
      "create_issue",
      "create_pull",
      "update_issue",
      "update_pull",
    ]);
  });

  it("keeps every read whatever is missing, since a public repository needs no permission", () => {
    for (const scopes of [
      without("contents"),
      without("pull_requests"),
      without("issues"),
      ["metadata:read"],
      ["contents:read", "metadata:read"],
    ]) {
      const out = ungrantedTools(APP, scopes);
      for (const tool of READS) expect(out.has(tool), tool).toBe(false);
    }
  });

  // An installation of an app with organization permissions only, or with
  // metadata at another level, holds none of the expected entries as
  // written. Its reads work all the same.
  it.each([
    [["members:read"]],
    [["metadata:write", "contents:read"]],
    [["some_permission_github_adds:read"]],
  ])("keeps every read for a grant of %j", (scopes) => {
    const hidden = ungrantedTools(APP, scopes);
    expect(READS.filter((tool) => hidden.has(tool))).toEqual([]);
  });

  it("nothing for writing: every write is hidden", () => {
    const scopes = FULL.map((scope) => scope.replace(":write", ":read"));
    expect(hidden(scopes)).toEqual([...WRITES].sort());
  });

  it("one of the three for writing keeps GraphQL and the release upload", () => {
    const out = ungrantedTools(APP, ["issues:write", "metadata:read"]);
    expect(out.has("graphql_mutation")).toBe(false);
    expect(out.has("upload_release_asset")).toBe(false);
  });

  it("names only writes the catalog has, and leaves two to their class", () => {
    const listed = Object.keys(toolScopesOf(APP)?.tools ?? {});
    for (const tool of listed) expect(WRITES, tool).toContain(tool);
    expect(WRITES.filter((tool) => !listed.includes(tool)).sort()).toEqual([
      "graphql_mutation",
      "upload_release_asset",
    ]);
  });
});

describe("GitHub App, what each missing permission would add", () => {
  it("contents for writing adds the push and the branch delete", () => {
    const missing = missingPermissionTools(APP, readOnly("contents"));
    expect(missing.map((p) => p.scope)).toEqual(["contents:write"]);
    expect(missing[0]?.name).toBe("Repository contents");
    expect(missing[0]?.tools).toEqual(["git_push", "delete_branch"]);
  });

  it("a tool either of two permissions is enough for is under both", () => {
    const scopes = FULL.map((scope) => scope.replace(":write", ":read"));
    const missing = missingPermissionTools(APP, scopes);
    // With no write at all, any one of them brings back the two writes
    // that go by class, so each is named.
    expect(missing.map((p) => p.scope)).toEqual(
      FULL.filter((scope) => scope.endsWith(":write")),
    );
    expect(missing.find((p) => p.scope === "actions:write")?.tools).toEqual([
      "graphql_mutation",
      "upload_release_asset",
    ]);
    const of = (scope: string) =>
      missing.find((p) => p.scope === scope)?.tools ?? [];
    expect(of("pull_requests:write")).toContain("create_comment");
    expect(of("issues:write")).toContain("create_comment");
    expect(of("contents:write")).not.toContain("create_comment");
    // Every hidden tool is under one of them.
    const named = new Set(missing.flatMap((p) => p.tools));
    expect(hidden(scopes).filter((tool) => !named.has(tool))).toEqual([]);
  });

  it("says nothing when nothing is missing or known", () => {
    expect(missingPermissionTools(APP, FULL)).toEqual([]);
    expect(missingPermissionTools(APP, [])).toEqual([]);
  });
});
