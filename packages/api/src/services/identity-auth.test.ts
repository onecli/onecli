import { describe, expect, it } from "vitest";
import { deviceRights } from "./identity-auth";

// The database refuses these words on a device key
// (`identity-auth.pg.test.ts`). The code drops them as well.
describe("deviceRights", () => {
  it("keeps manage, and drops approve and any unknown word", () => {
    expect(deviceRights(["approve", "manage", "not-a-right"])).toEqual([
      "manage",
    ]);
    expect(deviceRights([])).toEqual([]);
  });
});
