import { describe, expect, it } from "vitest";
import { queryKeysFor } from "./keys";

const queryKeys = queryKeysFor({ organizationId: "org-1" });

/**
 * The agents key hierarchy's one structural law: `agents.root()` is the ONE
 * sweep that reaches every agents key — including `forWorkspace`, which sits
 * deliberately OUTSIDE the URL-derived scope() prefix (the sidebar reads it).
 * PR #845's bug class was invalidating `agents.all()` and assuming it covered
 * the sidebar; these tests pin both sides of that line.
 */

const startsWith = (
  key: readonly unknown[],
  prefix: readonly unknown[],
): boolean => prefix.every((part, i) => key[i] === part);

describe("queryKeys.agents.root()", () => {
  it("prefixes EVERY agents key — the sweep mutations rely on", () => {
    const root = queryKeys.agents.root();
    for (const key of [
      queryKeys.agents.all(),
      queryKeys.agents.list(),
      queryKeys.agents.detail("ag-1"),
      queryKeys.agents.forWorkspace("ws-1"),
    ]) {
      expect(startsWith(key, root)).toBe(true);
      // A proper prefix — root() must stay broader than each concrete key.
      expect(key.length).toBeGreaterThan(root.length);
    }
  });

  it("is required because all() does NOT cover forWorkspace — the trap", () => {
    // The scoped sweep misses the sidebar's workspace-keyed list. If this
    // ever starts passing as a prefix, the deliberate split collapsed and
    // forWorkspace is back under the URL scope (see use-agents.ts on why it
    // must not be).
    expect(
      startsWith(queryKeys.agents.forWorkspace("ws-1"), queryKeys.agents.all()),
    ).toBe(false);
  });
});

describe("queryKeys.me()", () => {
  it("names no organization: one answer for every organization's pages", () => {
    // `GET /v2/me` is sent with no organization (`lib/api/me.ts`), so a
    // copy per organization would only go stale apart (a renamed or deleted
    // organization still listed in another's copy).
    expect(queryKeysFor({ organizationId: "org-1" }).me()).toEqual(["me"]);
    expect(queryKeysFor({ organizationId: "org-2" }).me()).toEqual(["me"]);
    expect(queryKeysFor({}).me()).toEqual(["me"]);
  });
});
