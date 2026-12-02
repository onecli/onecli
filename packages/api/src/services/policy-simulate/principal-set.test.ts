import { describe, expect, it, vi } from "vitest";

vi.mock("@onecli/db", () => ({ db: {} }));

import {
  NO_ACCESS_PROFILE,
  principalsForAgent,
  type PrincipalSet,
} from "./principal-set";

const principals: PrincipalSet = { userIds: ["u1"], groupIds: ["g1"] };
const NO_ACCESS: PrincipalSet = {
  userIds: [],
  groupIds: [],
  profileId: NO_ACCESS_PROFILE,
};

describe("principalsForAgent", () => {
  it("drops every user and group for an agent with no profile row", () => {
    expect(principalsForAgent(principals, new Map(), "a1")).toEqual(NO_ACCESS);
  });

  it("adds the profile for an agent on its vault's profile", () => {
    expect(
      principalsForAgent(principals, new Map([["a1", "p1"]]), "a1"),
    ).toEqual({ userIds: ["u1"], groupIds: ["g1"], profileId: "p1" });
  });

  it("drops every user and group for a broken link", () => {
    expect(
      principalsForAgent(
        principals,
        new Map([["a1", NO_ACCESS_PROFILE]]),
        "a1",
      ),
    ).toEqual(NO_ACCESS);
  });
});
