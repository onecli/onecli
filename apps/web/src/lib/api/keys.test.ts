import { describe, expect, it } from "vitest";
import { queryKeysFor } from "./keys";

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

describe("queryKeys.signupClaim()", () => {
  it("names no organization, and takes nothing of the link", () => {
    // The claim page reads one link, before any sign-in. Its token is a
    // secret: the key has no place for it.
    expect(queryKeysFor({}).signupClaim()).toEqual(["signup-claim"]);
    expect(queryKeysFor({}).signupClaim).toHaveLength(0);
  });
});
