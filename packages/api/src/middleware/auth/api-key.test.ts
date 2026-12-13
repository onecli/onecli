import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A bearer shaped like an agent session's token or a vault's connect token is
 * never a person's key. It is refused from its shape alone, before any
 * lookup: no key table is read with it.
 */

const lookups = vi.hoisted(() => ({
  managingKey: vi.fn(async (): Promise<null> => null),
  workspace: vi.fn(async (): Promise<null> => null),
}));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    workspace: { findUnique: lookups.workspace, findFirst: lookups.workspace },
  },
}));

vi.mock("../../services/managing-key-service", () => ({
  authenticateManagingKey: lookups.managingKey,
  defaultWorkspaceIn: async () => null,
}));

import { authenticateApiKey } from "./api-key";

const ID = "a".repeat(12);
const SECRET = "A".repeat(43);

/** Read only for an auth key, which no case here sends. */
const address = () => "203.0.113.7";

const request = (token: string) =>
  new Request("http://api.test/v1/agents", {
    headers: { authorization: `Bearer ${token}`, "x-workspace-id": "w1" },
  });

describe("a bearer that is not a person's key", () => {
  beforeEach(() => {
    for (const lookup of Object.values(lookups)) lookup.mockClear();
  });

  it("an agent session's token is refused with no lookup at all", async () => {
    for (const requireWorkspace of [true, false]) {
      expect(
        await authenticateApiKey(
          request(`oc_agent_${ID}_${SECRET}`),
          requireWorkspace,
          address,
        ),
      ).toBe("invalid-key");
    }
    expect(lookups.managingKey).not.toHaveBeenCalled();
    expect(lookups.workspace).not.toHaveBeenCalled();
  });

  it("a vault's connect token is refused with no lookup at all", async () => {
    expect(
      await authenticateApiKey(
        request(`oc_connect_${ID}_${SECRET}`),
        true,
        address,
      ),
    ).toBe("invalid-key");
    expect(lookups.managingKey).not.toHaveBeenCalled();
    expect(lookups.workspace).not.toHaveBeenCalled();
  });

  it("an older key of a person does reach the key lookup", async () => {
    const older = `oc_${"ab".repeat(32)}`;
    expect(await authenticateApiKey(request(older), true, address)).toBe(
      "invalid-key",
    );
    expect(lookups.managingKey).toHaveBeenCalledTimes(1);
  });
});
