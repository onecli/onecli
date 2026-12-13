import { describe, expect, it } from "vitest";
import { pickDefaultOrg } from "./default-org-client";

const org = (id: string) => ({
  id,
  name: id,
  slug: id,
  role: "member" as const,
  logoUrl: null,
});

describe("pickDefaultOrg", () => {
  it("takes the cookie's org while it is one of the person's", () => {
    expect(pickDefaultOrg([org("a"), org("b")], "b")?.id).toBe("b");
  });

  it("ignores a cookie naming an org not in /v2/me (another account's, or left)", () => {
    expect(pickDefaultOrg([org("a"), org("b")], "z")?.id).toBe("a");
  });

  it("takes the oldest membership with no cookie", () => {
    expect(pickDefaultOrg([org("a"), org("b")], undefined)?.id).toBe("a");
  });

  it("is null with no active membership, whatever the cookie says", () => {
    expect(pickDefaultOrg([], "a")).toBeNull();
  });
});
