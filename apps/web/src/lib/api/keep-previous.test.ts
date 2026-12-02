import { describe, expect, it } from "vitest";
import { keepPreviousWithin } from "./keep-previous";
import { queryKeysFor } from "./keys";

const orgA = queryKeysFor({ organizationId: "org-a" });
const orgB = queryKeysFor({ organizationId: "org-b" });
const ROWS = { data: [{ id: "v1", name: "Org A's vault" }], nextCursor: null };

describe("keepPreviousWithin", () => {
  it("keeps the last page of the same organization while the next loads", () => {
    const keep = keepPreviousWithin(orgA.v2.root());
    expect(keep(ROWS, { queryKey: orgA.v2.vaults.list("eng", null) })).toEqual(
      ROWS,
    );
  });

  it("never shows another organization's rows while this one's load", () => {
    // The sidebar outlives a switch from org A to org B: its list's last
    // answer is org A's, and must not stand in for org B's.
    const keep = keepPreviousWithin(orgB.v2.root());
    expect(
      keep(ROWS, { queryKey: orgA.v2.vaults.list("", null) }),
    ).toBeUndefined();
  });

  it("keeps nothing on the first read", () => {
    expect(keepPreviousWithin(orgA.v2.root())(undefined, undefined)).toBe(
      undefined,
    );
  });

  it("matches the whole root, not a prefix of the organization's id", () => {
    const keep = keepPreviousWithin(
      queryKeysFor({ organizationId: "org" }).v2.root(),
    );
    expect(
      keep(ROWS, { queryKey: orgA.v2.vaults.list("", null) }),
    ).toBeUndefined();
  });
});
