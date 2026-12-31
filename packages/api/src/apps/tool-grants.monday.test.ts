import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import {
  missingPermissionTools,
  reportedMissingPermissions,
  toolScopesOf,
  ungrantedTools,
  // The table is checked by what a grant can use. What is listed is
  // checked apart, at the end: monday's tools share one address.
  unusableTools,
} from "./tool-grants";

// The scopes as monday returns them in the token answer: one `scope`
// string, joined by commas (its example shows spaces), split by the exchange.
const ASKED = [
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
];

/** The scope monday's reference gives for each tool's query or mutation. */
const TOOL_OF: Record<string, string> = {
  "boards:read": "query_boards",
  "users:read": "query_users",
  "docs:read": "query_docs",
  "updates:read": "query_updates",
  "workspaces:read": "query_workspaces",
  "boards:write": "mutate_boards",
  "docs:write": "mutate_docs",
  "updates:write": "mutate_updates",
  "webhooks:write": "manage_webhooks",
  "notifications:write": "send_notifications",
};

/** Asked for, but no tool is for it. */
const NO_TOOL = ASKED.filter((scope) => !(scope in TOOL_OF));

const toolsOf = (category: "read" | "write") =>
  (getAppPermissionDefinition("monday")?.groups ?? [])
    .filter((group) => group.category === category)
    .flatMap((group) => group.tools.map((tool) => tool.id));

const READS = toolsOf("read");
const WRITES = toolsOf("write");
const ALL = [...READS, ...WRITES];

const without = (...scopes: string[]) =>
  ASKED.filter((s) => !scopes.includes(s));

/** The tools a grant leaves usable, sorted. */
const usable = (scopes: string[]) => {
  const out = unusableTools("monday", scopes);
  return ALL.filter((tool) => !out.has(tool)).sort();
};

describe("monday.com, by the scope its reference gives each query and mutation", () => {
  it("leaves every tool when the grant holds all the app asks for", () => {
    expect(unusableTools("monday", ASKED).size).toBe(0);
  });

  it("concludes nothing from a grant that is not known", () => {
    expect(unusableTools("monday", []).size).toBe(0);
    expect(unusableTools("monday", null).size).toBe(0);
    expect(unusableTools("monday", undefined).size).toBe(0);
  });

  it.each(Object.entries(TOOL_OF))(
    "without %s alone: only %s is hidden",
    (scope, tool) => {
      expect([...unusableTools("monday", without(scope))]).toEqual([tool]);
      expect(usable(without(scope))).toEqual(
        ALL.filter((t) => t !== tool).sort(),
      );
    },
  );

  it.each(NO_TOOL)("without %s alone: nothing is hidden", (scope) => {
    expect(unusableTools("monday", without(scope)).size).toBe(0);
  });

  it("only the read scopes: every read, no write", () => {
    expect(usable(ASKED.filter((s) => s.endsWith(":read")))).toEqual(
      [...READS].sort(),
    );
  });

  it("only the write scopes: every write, no read, since a write scope is not said to read", () => {
    expect(usable(ASKED.filter((s) => s.endsWith(":write")))).toEqual(
      [...WRITES].sort(),
    );
  });

  it("only Boards to view: boards and nothing else", () => {
    expect(usable(["me:read", "boards:read"])).toEqual(["query_boards"]);
  });

  it("nothing but the profile: no tool", () => {
    expect(usable(["me:read"])).toEqual([]);
  });

  it("reads a grant stored as one entry, joined by commas or spaces", () => {
    expect(unusableTools("monday", [ASKED.join(",")]).size).toBe(0);
    expect(unusableTools("monday", [ASKED.join(" ")]).size).toBe(0);
    expect(usable(["me:read,boards:read,boards:write"])).toEqual(
      ["mutate_boards", "query_boards"].sort(),
    );
  });

  it("gives every tool of the catalog a scope, and names no other tool", () => {
    expect(Object.keys(toolScopesOf("monday")?.tools ?? {}).sort()).toEqual(
      [...ALL].sort(),
    );
    expect(Object.values(TOOL_OF).sort()).toEqual([...ALL].sort());
  });

  // monday's pages: "Required scope: `boards:create` or `boards:write`",
  // "`boards:write` or `items:update`", and the same for docs and updates.
  it("uses the scopes the app asks for, and the narrower ones monday gives beside a write", () => {
    const narrower = /^(boards|items|docs|updates):(create|update|delete)$/;
    for (const needs of Object.values(toolScopesOf("monday")?.tools ?? {}))
      for (const scope of "all" in needs ? needs.all.flat() : needs)
        expect(ASKED.includes(scope) || narrower.test(scope), scope).toBe(true);
  });

  it.each([
    ["boards:create", "mutate_boards"],
    ["items:update", "mutate_boards"],
    ["docs:delete", "mutate_docs"],
    ["updates:create", "mutate_updates"],
  ])(
    "an app set up with %s in place of the write scope keeps %s",
    (scope, tool) => {
      const group = `${tool === "mutate_boards" ? "boards" : scope.split(":")[0]}:write`;
      expect(
        unusableTools("monday", [...without(group), scope]).has(tool),
      ).toBe(false);
      expect(unusableTools("monday", without(group)).has(tool)).toBe(true);
    },
  );
});

describe("monday.com, what each missing permission would add", () => {
  it("each missing scope adds its own tool, and one no tool is for adds nothing", () => {
    const missing = missingPermissionTools(
      "monday",
      without("boards:read", "boards:write", "webhooks:write", "tags:read"),
    );
    // The sign-in sends no scope, so `tags:read` cannot be given there,
    // and no tool waits on it: it is not named.
    expect(missing.map((p) => [p.scope, p.name, p.tools])).toEqual([
      ["boards:read", "Read boards", ["query_boards"]],
      ["boards:write", "Write boards", ["mutate_boards"]],
      ["webhooks:write", "Webhooks", ["manage_webhooks"]],
    ]);
  });

  it.each(NO_TOOL)(
    "without %s alone: nothing is reported, since no tool waits on it",
    (scope) => {
      expect(missingPermissionTools("monday", without(scope))).toEqual([]);
      expect(reportedMissingPermissions("monday", without(scope))).toEqual([]);
    },
  );

  it("names no two missing permissions alike", () => {
    const names = reportedMissingPermissions("monday", ["me:read"]).map(
      (p) => p.name,
    );
    expect(new Set(names).size).toBe(names.length);
  });

  it("with only the profile given: each scope a tool waits on is named with its tool", () => {
    const missing = missingPermissionTools("monday", ["me:read"]);
    expect(missing.map((p) => p.scope).sort()).toEqual(
      Object.keys(TOOL_OF).sort(),
    );
    for (const { scope, tools } of missing) {
      expect(tools, scope).toEqual([TOOL_OF[scope]]);
    }
    // Every hidden tool is under one of them.
    const named = new Set(missing.flatMap((p) => p.tools));
    expect([...named].sort()).toEqual([...ALL].sort());
  });

  it("says nothing when nothing is missing or known", () => {
    expect(missingPermissionTools("monday", ASKED)).toEqual([]);
    expect(missingPermissionTools("monday", [])).toEqual([]);
  });
});

// Every query is one `POST /v2` to the gateway, and every mutation another:
// the strictest level set on one of them decides them all. So a tool the
// grant cannot use stays listed while one of its kind can be used, where
// its level can be read and changed.
describe("monday.com, what is left out of the list", () => {
  const unlisted = (scopes: string[]) =>
    [...ungrantedTools("monday", scopes)].sort();

  it("lists every query while one of them can be used", () => {
    expect(unlisted(["boards:read"])).toEqual([...toolsOf("write")].sort());
    // It is still named under the permission it waits on.
    const docs = missingPermissionTools("monday", ["boards:read"]).find(
      (permission) => permission.scope === "docs:read",
    );
    expect(docs?.tools).toEqual(["query_docs"]);
  });

  it("lists every mutation while one of them can be used", () => {
    expect(unlisted(["boards:write"])).toEqual([...toolsOf("read")].sort());
  });

  it("leaves out a whole kind when none of it can be used", () => {
    expect(unlisted(["me:read"])).toEqual(
      [...toolsOf("read"), ...toolsOf("write")].sort(),
    );
  });

  it("leaves nothing out for a full grant, or one that is not known", () => {
    expect(unlisted(ASKED)).toEqual([]);
    expect(unlisted([])).toEqual([]);
  });
});
