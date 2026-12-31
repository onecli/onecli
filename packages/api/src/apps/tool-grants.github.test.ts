import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";

// The scopes as GitHub returns them in the token answer (`"scope":
// "repo,gist"`), one per entry once the exchange has split them.
const ASKED = [
  "repo",
  "user",
  "gist",
  "notifications",
  "project",
  "codespace",
  "workflow",
];

const toolsOf = (category: "read" | "write") =>
  (getAppPermissionDefinition("github")?.groups ?? [])
    .filter((group) => group.category === category)
    .flatMap((group) => group.tools.map((tool) => tool.id));

const READS = toolsOf("read");
const WRITES = toolsOf("write");
const ALL = [...READS, ...WRITES];

/** The writes that are a call on a repository: every one but GraphQL. */
const REPO_WRITES = WRITES.filter((tool) => tool !== "graphql_mutation");
/** Those of them that are never for a gist: every one but the push. */
const REPO_ONLY_WRITES = REPO_WRITES.filter((tool) => tool !== "git_push");

const without = (scope: string) => ASKED.filter((s) => s !== scope);

/** The tools a grant leaves usable, sorted. */
const usable = (scopes: string[]) => {
  const out = ungrantedTools("github", scopes);
  return ALL.filter((tool) => !out.has(tool)).sort();
};

describe("GitHub, by what its scopes page says each scope is for", () => {
  it("leaves every tool when the grant holds all the app asks for", () => {
    expect(ungrantedTools("github", ASKED).size).toBe(0);
  });

  it("concludes nothing from a grant that is not known", () => {
    expect(ungrantedTools("github", []).size).toBe(0);
    expect(ungrantedTools("github", null).size).toBe(0);
    expect(ungrantedTools("github", undefined).size).toBe(0);
  });

  it("without Repositories: no write to a repository, the reads, GraphQL and the push to a gist stay", () => {
    const out = ungrantedTools("github", without("repo"));
    expect([...out].sort()).toEqual([...REPO_ONLY_WRITES].sort());
    expect(usable(without("repo"))).toEqual(
      [...READS, "graphql_mutation", "git_push"].sort(),
    );
  });

  it.each([
    "user",
    "gist",
    "notifications",
    "project",
    "codespace",
    "workflow",
  ])(
    "without %s alone: nothing is hidden, since no tool is for it",
    (scope) => {
      expect(ungrantedTools("github", without(scope)).size).toBe(0);
    },
  );

  it("only Repositories: everything", () => {
    expect(ungrantedTools("github", ["repo"]).size).toBe(0);
  });

  it.each(["user", "notifications", "project", "codespace", "workflow"])(
    "only %s: the reads and GraphQL, no write to a repository",
    (scope) => {
      expect(usable([scope])).toEqual([...READS, "graphql_mutation"].sort());
    },
  );

  it("only gist: the push too, since the push tool is for gists as well", () => {
    expect(usable(["gist"])).toEqual(
      [...READS, "graphql_mutation", "git_push"].sort(),
    );
  });

  // GitHub: a token with no scope reads what is public.
  it("a scope the app does not ask for, alone: the reads and nothing else", () => {
    expect(usable(["read:user"])).toEqual([...READS].sort());
    expect(usable(["user:email"])).toEqual([...READS].sort());
  });

  // Not asked for, and GitHub gives it to a grant cut down from `repo`:
  // read and write on public repositories.
  it("public_repo in place of Repositories: every tool stays", () => {
    expect(ungrantedTools("github", ["public_repo", "user"]).size).toBe(0);
    expect(ungrantedTools("github", ["public_repo"]).size).toBe(0);
  });

  it("reads a grant stored as GitHub sends it, joined by commas", () => {
    expect(ungrantedTools("github", ["repo,gist"]).size).toBe(0);
    expect([...ungrantedTools("github", ["user,gist"])].sort()).toEqual(
      [...REPO_ONLY_WRITES].sort(),
    );
    expect([...ungrantedTools("github", ["user, project"])].sort()).toEqual(
      [...REPO_WRITES].sort(),
    );
  });

  it("names only tools the catalog has", () => {
    const known = new Set(ALL);
    expect(known.size).toBeGreaterThan(0);
    for (const tool of Object.keys(toolScopesOf("github")?.tools ?? {}))
      expect(known.has(tool), tool).toBe(true);
    expect(WRITES).toContain("graphql_mutation");
  });
});

describe("GitHub, what each missing permission would add", () => {
  it("Repositories adds the writes to a repository, the others add nothing", () => {
    const missing = missingPermissionTools("github", ["user", "project"]);
    expect(missing.map((p) => p.scope)).toEqual([
      "repo",
      "gist",
      "notifications",
      "codespace",
      "workflow",
    ]);
    expect(missing[0]?.name).toBe("Repositories");
    expect(missing[0]?.tools).toEqual(REPO_WRITES);
    expect(missing[1]?.tools).toEqual(["git_push"]);
    for (const permission of missing.slice(2))
      expect(permission.tools, permission.scope).toEqual([]);
  });

  it("with nothing asked for given: any one adds GraphQL, Gists the push too, Repositories every write", () => {
    const missing = missingPermissionTools("github", ["read:user"]);
    expect(missing.map((p) => p.scope)).toEqual(ASKED);
    for (const permission of missing) {
      expect(permission.tools, permission.scope).toEqual(
        permission.scope === "repo"
          ? WRITES
          : WRITES.filter(
              (tool) =>
                tool === "graphql_mutation" ||
                (tool === "git_push" && permission.scope === "gist"),
            ),
      );
    }
  });

  it("says nothing when nothing is missing or known", () => {
    expect(missingPermissionTools("github", ASKED)).toEqual([]);
    expect(missingPermissionTools("github", [])).toEqual([]);
  });
});
