import { beforeEach, describe, expect, it } from "vitest";
import { queryKeysFor } from "./keys";

/**
 * The `/v2` keys are scoped by organization only: the URL's vault never
 * enters them, and each resource's `root()` prefixes every key of that
 * resource, so one invalidation sweeps it.
 */

const where: { org: string | undefined } = { org: "org-1" };

const startsWith = (
  key: readonly unknown[],
  prefix: readonly unknown[],
): boolean => prefix.every((part, i) => key[i] === part);

const k = () => queryKeysFor({ organizationId: where.org }).v2;

beforeEach(() => {
  where.org = "org-1";
});

describe("queryKeys.v2", () => {
  it("has the shapes the hooks read", () => {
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
    expect(k().services.list("v1")).toEqual([
      "v2",
      "org-1",
      "services",
      "list",
      "v1",
    ]);
    // Under the vaults' lists: a service that is added leaves it too.
    expect(k().services.requested("v1")).toEqual([
      "v2",
      "org-1",
      "services",
      "list",
      "requested",
      "v1",
    ]);
    expect(k().services.detail("svc-1")).toEqual([
      "v2",
      "org-1",
      "services",
      "detail",
      "svc-1",
    ]);
    expect(k().permissions.detail("svc-1")).toEqual([
      "v2",
      "org-1",
      "permissions",
      "detail",
      "svc-1",
    ]);
    expect(k().agentSessions.list("v1", "live", "", "c2")).toEqual([
      "v2",
      "org-1",
      "agent-sessions",
      "list",
      "v1",
      "live",
      "",
      "c2",
      // Whoever started it.
      null,
    ]);
    // What one identity started is its own list, under the same vault's.
    expect(k().agentSessions.list("v1", "live", "", null, "idn1")).toEqual([
      "v2",
      "org-1",
      "agent-sessions",
      "list",
      "v1",
      "live",
      "",
      null,
      "idn1",
    ]);
    expect(k().machines.list("v1", "c2")).toEqual([
      "v2",
      "org-1",
      "machines",
      "list",
      "v1",
      "c2",
    ]);
    expect(k().machines.authKeys("idn1")).toEqual([
      "v2",
      "org-1",
      "machines",
      "auth-keys",
      "idn1",
    ]);
    expect(k().agentSessions.detail("s1")).toEqual([
      "v2",
      "org-1",
      "agent-sessions",
      "detail",
      "s1",
    ]);
    // Under its vault's lists: a session write refreshes it with them.
    expect(k().agentSessions.ofService("v1", "svc-1")).toEqual([
      "v2",
      "org-1",
      "agent-sessions",
      "list",
      "v1",
      "service",
      "svc-1",
    ]);
  });

  it("off an organization's URL, keys to the no-scope fallback", () => {
    where.org = undefined;
    expect(k().root()).toEqual(["v2", "default"]);
  });

  it("splits by organization", () => {
    const one = k().vaults.list("", null);
    where.org = "org-2";
    expect(one).toEqual(["v2", "org-1", "vaults", "list", "", null]);
    expect(k().vaults.list("", null)).toEqual([
      "v2",
      "org-2",
      "vaults",
      "list",
      "",
      null,
    ]);
    where.org = undefined;
    expect(k().root()).toEqual(["v2", "default"]);
  });

  it("an organization read by name keys under that organization", () => {
    // The sidebar on `/account` (no organization in the address) reads
    // org-9's list: the same key as org-9's own pages.
    where.org = undefined;
    const named = k().vaults.list("", null, "org-9");
    where.org = "org-9";
    expect(named).toEqual(k().vaults.list("", null));
  });

  it("each resource root prefixes all its keys, and only its own", () => {
    // Every group of the object, and every key builder in it, called with
    // made-up arguments: a new group or a new key is walked with no list
    // to add it to.
    const groups = Object.entries(k()).flatMap(([name, group]) => {
      // `claim` has no root: its keys name the organization the person
      // picked, not the page's, and nothing sweeps them.
      if (typeof group === "function" || !("root" in group)) return [];
      const root: readonly unknown[] = group.root();
      const keys = Object.entries(group)
        .filter(([builder]) => builder !== "root")
        .map(([builder, build]): [string, readonly unknown[]] => [
          `${name}.${builder}`,
          // Two arguments: a third names another organization
          // (`vaults.list`), which has its own case above.
          Reflect.apply(build, group, ["a", "b"]),
        ]);
      return [{ name, root, keys }];
    });
    expect(groups.map((group) => group.name)).toEqual([
      "vaults",
      "services",
      "permissions",
      "apps",
      "apiKeys",
      "machines",
      "devices",
      "orgApps",
      "orgMcpApps",
      "sources",
      "activity",
      "usage",
      "approvals",
      "agentSessions",
    ]);
    for (const { name, root, keys } of groups) {
      expect(startsWith(root, k().root()), name).toBe(true);
      expect(keys.length, name).toBeGreaterThan(0);
      for (const [builder, key] of keys)
        expect(startsWith(key, root), builder).toBe(true);
      for (const other of groups) {
        if (other.name === name) continue;
        for (const [builder, key] of other.keys)
          expect(startsWith(key, root), `${builder} under ${name}`).toBe(false);
      }
    }
  });
});
