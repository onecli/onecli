import { beforeEach, describe, expect, it } from "vitest";
import { queryKeysFor } from "./keys";

/**
 * The `/v2` keys are scoped by organization only: the URL's workspace never
 * enters them, and each resource's `root()` prefixes every key of that
 * resource, so one invalidation sweeps it.
 */

const where: { org: string | undefined; ws: string | undefined } = {
  org: "org-1",
  ws: "ws-1",
};

const startsWith = (
  key: readonly unknown[],
  prefix: readonly unknown[],
): boolean => prefix.every((part, i) => key[i] === part);

const k = () =>
  queryKeysFor({ organizationId: where.org, workspaceId: where.ws }).v2;

beforeEach(() => {
  where.org = "org-1";
  where.ws = "ws-1";
});

describe("queryKeys.v2", () => {
  it("has the shapes the later slices read", () => {
    expect(k().vaults.list("prod", null)).toEqual([
      "v2",
      "org-1",
      "vaults",
      "list",
      "prod",
      null,
    ]);
    expect(k().vaults.detail("v1")).toEqual([
      "v2",
      "org-1",
      "vaults",
      "detail",
      "v1",
    ]);
    expect(k().items.list("v1")).toEqual([
      "v2",
      "org-1",
      "items",
      "list",
      "v1",
    ]);
    expect(k().items.detail("i1")).toEqual([
      "v2",
      "org-1",
      "items",
      "detail",
      "i1",
    ]);
    expect(k().permissions.detail("i1")).toEqual([
      "v2",
      "org-1",
      "permissions",
      "detail",
      "i1",
    ]);
    expect(k().agents.list("v1", "", "c2")).toEqual([
      "v2",
      "org-1",
      "agents",
      "list",
      "v1",
      "",
      "c2",
    ]);
    expect(k().agents.detail("a1")).toEqual([
      "v2",
      "org-1",
      "agents",
      "detail",
      "a1",
    ]);
  });

  it("on an org URL, never carries the workspace", () => {
    const before = JSON.stringify(k().vaults.list("", null));
    where.ws = "ws-other";
    expect(JSON.stringify(k().vaults.list("", null))).toBe(before);
  });

  it("two /w/<id> pages in two organizations never share a key", () => {
    // /w/A (org X) then /w/B (org Y): no org in the path either time.
    where.org = undefined;
    where.ws = "ws-a";
    const a = k().root();
    where.ws = "ws-b";
    const b = k().root();
    expect(a).not.toEqual(b);
    expect(a).toEqual(["v2", "workspace:ws-a"]);
    // Neither collides with the no-scope fallback.
    where.ws = undefined;
    expect(k().root()).toEqual(["v2", "default"]);
  });

  it("splits by organization", () => {
    const one = k().vaults.list("", null);
    where.org = "org-2";
    expect(k().vaults.list("", null)).not.toEqual(one);
    where.org = undefined;
    expect(k().root()).toEqual(["v2", "workspace:ws-1"]);
  });

  it("an organization read by name keys under that organization", () => {
    // The sidebar on `/account` (no organization in the address) reads
    // org-9's list: the same key as org-9's own pages.
    where.org = undefined;
    where.ws = undefined;
    const named = k().vaults.list("", null, "org-9");
    where.org = "org-9";
    expect(named).toEqual(k().vaults.list("", null));
  });

  it("each resource root prefixes all its keys, and only its own", () => {
    const groups = {
      vaults: [
        k().vaults.list("q", "c"),
        k().vaults.detail("v1"),
        k().vaults.picker("q"),
      ],
      items: [k().items.lists(), k().items.list("v1"), k().items.detail("i1")],
      permissions: [k().permissions.detail("i1")],
      agents: [k().agents.list("v1", "q", null), k().agents.detail("a1")],
    } as const;
    for (const [name, keys] of Object.entries(groups)) {
      const root = k()[name as keyof typeof groups].root();
      for (const key of keys) {
        expect(startsWith(key, root)).toBe(true);
        expect(startsWith(key, k().root())).toBe(true);
      }
      for (const [other, otherKeys] of Object.entries(groups)) {
        if (other === name) continue;
        for (const key of otherKeys) expect(startsWith(key, root)).toBe(false);
      }
    }
  });
});
