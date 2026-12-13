import { describe, expect, it } from "vitest";
import type { Me } from "@/lib/api/me";
import { mayAlwaysAllow } from "./use-can-always-allow";

type Org = Me["organizations"][number];

const meWith = (role: Org["role"]): Pick<Me, "organizations"> => ({
  organizations: [
    { id: "org1", name: "One", role } as Org,
    { id: "org2", name: "Two", role: "owner" } as Org,
  ],
});

describe("mayAlwaysAllow", () => {
  it.each([
    ["owner", true],
    ["admin", true],
    ["member", false],
  ] as const)("a person who is %s here: %s", (role, may) => {
    expect(mayAlwaysAllow(meWith(role), "org1")).toBe(may);
  });

  it("reads the role in this organization, not in another", () => {
    expect(mayAlwaysAllow(meWith("member"), "org2")).toBe(true);
  });

  it("is false while the person or the organization is not known", () => {
    expect(mayAlwaysAllow(undefined, "org1")).toBe(false);
    expect(mayAlwaysAllow(meWith("owner"), undefined)).toBe(false);
    expect(mayAlwaysAllow(meWith("owner"), "org3")).toBe(false);
  });
});
