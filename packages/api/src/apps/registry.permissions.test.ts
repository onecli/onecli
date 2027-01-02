import { describe, expect, it } from "vitest";
import { keyPermissionsOf } from "./key-permissions";
import {
  describeScopes,
  keyGrantOf,
  permissionsOf,
  scopeCovers,
} from "./missing-permissions";
import { getApps } from "./registry";
import { toolClassesOf } from "./tool-classes";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";
import type { Needs } from "./tool-scopes";

// Every app, held to one contract: what it says of its permissions is enough
// to list only the tools a connection can use. A new app that sets up half
// of it fails here, with its name.

/**
 * Apps that say nothing of what a connection may do, so all their tools are
 * always listed. Before adding one, look in its API reference:
 * - a sign-in: which scopes the grant can come back with. Ask for them
 *   (`defaultScopes`), or name them when they are set on the app at the
 *   provider (`expectedScopes`);
 * - a key: a call that says what the key may do. That is its `grant`.
 */
const SAYS_NOTHING = [
  // Signed in to, and neither asks for scopes nor names what it expects.
  "notion",
  "supabase",
  // Given a key, or account details, and not asked what they may do.
  "affinity",
  "apollo-io",
  "aws-role",
  // Launchpad issues one token for the account and takes no scopes.
  "basecamp",
  "circleback",
  "clay",
  "context-dev",
  "coralogix",
  "datadog",
  "docker",
  "dripify",
  "fireflies",
  "flyio",
  "granola",
  "heyreach",
  "jfrog-artifactory",
  "mongodb-atlas",
  "postgres",
  "posthog",
  "pylon",
  "snowflake",
  "stripe",
  "tavily",
  "timeless",
  "vercel",
  "vertex-ai",
];

/** Scopes for signing in itself (`oauth` is HubSpot's): no permission a
 *  person would miss. */
const SIGN_IN_SCOPES = [
  "openid",
  "email",
  "profile",
  "offline_access",
  "oauth",
];

/** Scopes asked for and not described: a grant without one is not reported.
 *  From before this test. A new app describes all it asks for. */
const NOT_DESCRIBED: Readonly<Record<string, readonly string[]>> = {
  bitbucket: ["pullrequest", "project"],
  confluence: ["read:space:confluence", "read:content:confluence"],
};

/** Apps whose documentation gives no address for a key's permissions. */
const NO_PAGE = ["navan"];

/** Permissions set on the app at its provider that no tool here waits on, so
 *  a connection without one is told nothing of it. */
const NO_TOOL_WAITS: Readonly<Record<string, readonly string[]>> = {
  attio: ["call_recording:read", "file:read-write", "meeting:read-write"],
  "github-app": ["metadata:read"],
  monday: [
    "account:read",
    "assets:read",
    "me:read",
    "tags:read",
    "teams:read",
    "workspaces:write",
  ],
};

const everything = () => true;
const reporting = getApps()
  .map((app) => app.id)
  .filter((id) => describeScopes(id, everything).length > 0);

/** A grant that is known, and holds nothing an agent could use. */
const emptyGrant = (id: string) => [keyGrantOf(id)?.checked ?? "openid"];

describe("what every app says of its permissions", () => {
  it("is something, or the app is listed as saying nothing", () => {
    const silent = getApps()
      .map((app) => app.id)
      .filter((id) => !reporting.includes(id));
    expect(silent.sort()).toEqual([...SAYS_NOTHING].sort());
  });

  it.each(reporting)("%s: a grant of nothing loses tools", (id) => {
    expect(ungrantedTools(id, emptyGrant(id)).size).toBeGreaterThan(0);
  });

  it("describes every scope a sign-in asks for", () => {
    for (const { id, connectionMethod: method } of getApps()) {
      if (method.type !== "oauth") continue;
      const described = new Set(permissionsOf(id).map((p) => p.scope));
      const asked = [
        ...(method.defaultScopes ?? []),
        ...(method.expectedScopes ?? []),
      ];
      expect(
        asked.filter(
          (scope) => !described.has(scope) && !SIGN_IN_SCOPES.includes(scope),
        ),
        id,
      ).toEqual(NOT_DESCRIBED[id] ?? []);
    }
  });

  // Only an app's first way to connect is read (`keyGrantOf`,
  // `toolScopesOf`): said on another one, it would be ignored.
  it("is on the app's first way to connect", () => {
    for (const { id, additionalMethods = [] } of getApps())
      for (const method of additionalMethods) {
        expect(method, id).not.toHaveProperty("grant");
        expect(method, id).not.toHaveProperty("toolScopes");
      }
  });
});

describe("the rules an app gives for its tools", () => {
  const ruled = getApps()
    .map((app) => app.id)
    .filter((id) => toolScopesOf(id) !== undefined);

  it.each(ruled)("%s: name only tools the app has", (id) => {
    const known = toolClassesOf(id);
    for (const tool of Object.keys(toolScopesOf(id)?.tools ?? {}))
      expect(known.has(tool), tool).toBe(true);
  });

  // A tool that waits on a scope the app never asks for would be hidden from
  // every connection that lacks something else, with no way to add it.
  it.each(ruled)("%s: can all be met by what the app asks for", (id) => {
    const held = [
      ...emptyGrant(id),
      ...describeScopes(id, everything).map((p) => p.scope),
    ];
    const met = (needs: Needs) =>
      ("all" in needs ? needs.all : [needs]).every((anyOf) =>
        anyOf.some((wanted) =>
          held.some((scope) => scopeCovers(scope, wanted)),
        ),
      );
    const rules = toolScopesOf(id);
    for (const [tool, cls] of toolClassesOf(id)) {
      const needs = rules?.tools?.[tool] ?? rules?.[cls];
      if (needs) expect(met(needs), tool).toBe(true);
    }
  });

  // One no tool needs would be reported as missing, and adding it would
  // change nothing.
  it.each(ruled)("%s: need every permission the app describes", (id) => {
    const needed = missingPermissionTools(id, emptyGrant(id))
      .filter(({ tools }) => tools.length > 0)
      .map(({ scope }) => scope);
    const unneeded = describeScopes(id, (scope) => !needed.includes(scope));
    expect(unneeded.map(({ scope }) => scope).sort()).toEqual(
      NO_TOOL_WAITS[id] ?? [],
    );
  });
});

describe("an app whose key can be asked what it may do", () => {
  const asked = getApps().flatMap(({ id }) => {
    const grant = keyGrantOf(id);
    return grant ? [{ id, grant }] : [];
  });

  it("sends the person to an https page, or is listed as having none", () => {
    const pageless = asked.filter(({ grant }) => grant.page === null);
    expect(pageless.map(({ id }) => id)).toEqual(NO_PAGE);
    for (const { id } of asked) {
      if (NO_PAGE.includes(id)) continue;
      for (const user of [null, "dana"])
        expect(keyPermissionsOf(id, user)?.page, id).toMatch(/^https:\/\//);
    }
  });

  it.each(asked)("$id: has a mark that is no permission", ({ grant }) => {
    expect(grant.checked.trim()).not.toBe("");
    expect(grant.permissions.map((p) => p.scope)).not.toContain(grant.checked);
  });

  it.each(asked)("$id: brings only scopes a tool can use", ({ grant }) => {
    const described = new Set(grant.permissions.map((p) => p.scope));
    const { read, write, tools } = grant.toolScopes;
    const needed = new Set(
      [read, write, ...Object.values(tools ?? {})].flatMap((needs) =>
        needs === undefined ? [] : "all" in needs ? needs.all.flat() : needs,
      ),
    );
    for (const [scope, brought] of Object.entries(grant.includes ?? {})) {
      expect(described.has(scope), scope).toBe(true);
      for (const one of brought) expect(needed.has(one), one).toBe(true);
    }
  });

  // The connect keeps what `resolveConnect` says of a key as its grant.
  it("is every app that says it as the key connects", () => {
    for (const { id, connectionMethod: method } of getApps())
      if (method.type === "api_key" && method.resolveConnect)
        expect(method.grant, id).toBeDefined();
  });
});
