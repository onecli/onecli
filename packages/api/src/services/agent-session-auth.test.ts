import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.CREDENTIAL_PEPPER_SECRET =
    "pepper-for-the-session-token-check-0123456789abcd";
  delete process.env.CREDENTIAL_PEPPER_SECRET_OLD;
});

const { findUnique, compared } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  compared: vi.fn(),
}));

vi.mock("@onecli/db", () => ({
  db: { agentSession: { findUnique } },
}));

vi.mock("../lib/credentials", async (original) => {
  const real = await original<typeof import("../lib/credentials")>();
  return {
    ...real,
    matchCredential: (token: string, storedHash: string) => {
      compared(storedHash);
      return real.matchCredential(token, storedHash);
    },
  };
});

vi.mock("../providers/access-check", () => ({
  canUseVault: vi.fn(),
  roleOf: vi.fn(),
  usableVaultsWhere: vi.fn(),
}));

import { hashCredential, makeCredential } from "../lib/credentials";
import { agentSessionTokenStanding } from "./agent-session-auth";

beforeEach(() => {
  findUnique.mockReset();
  compared.mockReset();
});

describe("a session token whose id or secret is wrong", () => {
  it("an id no session has is still compared, against a hash no token has", async () => {
    const { token } = makeCredential("agentSession");
    findUnique.mockResolvedValue(null);

    expect(await agentSessionTokenStanding(token)).toBeNull();
    // The same work as a wrong secret: one compare, so the time taken
    // does not say whether the id exists.
    expect(compared).toHaveBeenCalledTimes(1);
    expect(compared).toHaveBeenCalledWith("0".repeat(64));
  });

  it("a wrong secret for a real id is compared once and says nothing of the session", async () => {
    const real = makeCredential("agentSession");
    const guess = makeCredential("agentSession");
    findUnique.mockResolvedValue({
      id: "s1",
      tokenId: real.tokenId,
      organizationId: "o1",
      vaultId: "v1",
      secretHash: hashCredential(real.token),
      expiresAt: null,
      // An ended session: a wrong secret must not learn that either.
      endedAt: new Date(),
      startedByUserId: "u1",
    });

    expect(await agentSessionTokenStanding(guess.token)).toBeNull();
    expect(compared).toHaveBeenCalledTimes(1);
  });

  it("the real token of an ended session is told it is over", async () => {
    const real = makeCredential("agentSession");
    findUnique.mockResolvedValue({
      id: "s1",
      tokenId: real.tokenId,
      organizationId: "o1",
      vaultId: "v1",
      secretHash: hashCredential(real.token),
      expiresAt: null,
      endedAt: new Date(),
      startedByUserId: "u1",
    });

    expect(await agentSessionTokenStanding(real.token)).toEqual({
      is: "over",
    });
  });
});
