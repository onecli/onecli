import { describe, expect, it, vi } from "vitest";

vi.mock("@onecli/db", () => ({ db: {} }));

import {
  NO_ACCESS_PROFILE,
  principalsForVault,
  type PrincipalSet,
} from "./principal-set";

const principals: PrincipalSet = { userIds: ["u1"], groupIds: ["g1"] };
const NO_ACCESS: PrincipalSet = {
  userIds: [],
  groupIds: [],
  profileId: NO_ACCESS_PROFILE,
};

describe("principalsForVault", () => {
  it("adds the vault's profile for an agent session on the vault", () => {
    expect(principalsForVault(principals, "p1")).toEqual({
      userIds: ["u1"],
      groupIds: ["g1"],
      profileId: "p1",
    });
  });

  it("drops every user and group for a vault with no link or a broken one", () => {
    expect(principalsForVault(principals, NO_ACCESS_PROFILE)).toEqual(
      NO_ACCESS,
    );
  });
});
